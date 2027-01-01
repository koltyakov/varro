/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- Playwright serializes these browser callbacks, which deliberately inject partial harness and server-event payloads across the page boundary. */
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { WebviewMessage } from '../../src/shared/protocol';
import { isNumber } from '../../src/shared/type-utils';
import {
  getListDistanceFromBottom,
  getScrollMetrics,
  getStickyMessageAlignment,
  getVisibleMessageAnchor,
  installOuterScrollSentinel,
  postWebviewMessage,
  sampleMessageTopAcrossFrames,
  scrollToBottom,
  waitForAnimationFrame,
  waitForAnimationFrames,
} from './helpers';
import { runDiffEditBurst } from './scroll-helpers';

type PartialDiffProbe = {
  gate: boolean;
  deferKeyScroll?: boolean;
  holdScrollAfter?: number;
  deliverHeldScroll?: () => void;
  pending: Map<string, () => void>;
  events: Array<{
    type: string;
    at: number;
    part?: string;
    trusted?: boolean;
    top: number;
    markerTop: number;
    precedingHold: number;
    precedingPreviews: number;
  }>;
  release: (step: number, file: number) => void;
  record: (type: string, part?: string, trusted?: boolean) => void;
};

type PartialDiffWindow = typeof window & { partialDiffProbe: PartialDiffProbe };

type LateDiffStepWindow = typeof window & {
  __sendToExtension: (message: WebviewMessage) => void;
  __varroE2E: {
    getSessionMessages: (sessionId: string) => Array<{ info: { id: string } }>;
    updateMessageInfo: (info: unknown) => void;
    updateMessagePart: (part: unknown) => void;
  };
  lateDiffStep: {
    pending: Array<() => void>;
    patchMessageId: string;
    release: () => void;
    addStep: (id: string, rowsDelayMs?: number) => void;
  };
};

type LiveEditDetailWindow = Omit<LateDiffStepWindow, 'lateDiffStep'> & {
  liveEditDetail: {
    pending: Map<string, Array<() => void>>;
    release: (id: string) => void;
    start: (id: string) => void;
    run: (id: string) => void;
    complete: (id: string) => void;
  };
};

/** Posts the host configuration update that toggles inline file diff previews. */
function setShowFileDiffs(page: Page, showFileDiffs: boolean) {
  return postWebviewMessage(page, {
    type: 'config/update',
    payload: {
      desktopSessionPaneSide: 'left',
      defaultPermissionMode: 'default',
      chatFontSize: 13,
      chatEditorFontSize: 12,
      chatFontFamily: 'default',
      showFileDiffs,
    },
  });
}

async function updateDiffPreview(
  page: Page,
  messageId: string,
  fileCount: number,
  completed = false
) {
  const patchText = [
    '*** Begin Patch',
    ...Array.from({ length: fileCount }, (_, index) =>
      [
        `*** Update File: src/async-report-${index}.ts`,
        '@@',
        `-export const value${index} = 'pending';`,
        `+export const value${index} = 'ready';`,
      ].join('\n')
    ),
    '*** End Patch',
  ].join('\n');
  await updateDiffPreviewWithPatch(page, messageId, patchText, completed);
}

async function updateExpandableDiffPreview(page: Page, messageId: string) {
  const patchText = [
    '*** Begin Patch',
    '*** Update File: src/expanded-report.ts',
    '@@',
    ...Array.from({ length: 30 }, (_, index) => `-export const oldValue${index} = ${index};`),
    ...Array.from({ length: 30 }, (_, index) => `+export const newValue${index} = ${index};`),
    '*** End Patch',
  ].join('\n');
  await updateDiffPreviewWithPatch(page, messageId, patchText);
}

function makeWideDiffPatch(lineCount: number) {
  return [
    '*** Begin Patch',
    '*** Update File: src/wide-report.ts',
    '@@',
    ...Array.from(
      { length: lineCount },
      (_, index) => `+export const value${index} = '${'wide content '.repeat(20)}';`
    ),
    '*** End Patch',
  ].join('\n');
}

async function updateDiffPreviewWithPatch(
  page: Page,
  messageId: string,
  patchText: string,
  completed = false
) {
  const partId = `${messageId}-patch`;

  await page.evaluate(
    ({ id, part, patch, complete }) => {
      const nextPart = {
        id: part,
        sessionID: 'session-diff-preview-large-transcript',
        messageID: id,
        type: 'tool' as const,
        callID: `${part}-call`,
        tool: 'apply_patch',
        state: {
          status: complete ? ('completed' as const) : ('running' as const),
          input: { patchText: patch },
          output: 'Done',
          title: 'apply_patch',
          metadata: {},
          time: { start: 1, end: complete ? 2 : undefined },
        },
      };
      const harnessWindow = window as typeof window & {
        __varroE2E?: { updateMessagePart?: (updatedPart: unknown) => void };
      };
      harnessWindow.__varroE2E?.updateMessagePart?.(nextPart);
      window.postMessage(
        {
          type: 'server/event',
          payload: {
            type: 'message.part.updated',
            properties: {
              part: nextPart,
            },
          },
        },
        '*'
      );
    },
    { id: messageId, part: partId, patch: patchText, complete: completed }
  );
}

async function installPartialDiffTail(
  page: Page,
  stepCount: number,
  edit: number | { filePath: string; after: string; added: string } = 1,
  filesPerStep = 3,
  withFileSummaries = false,
  stepText = 'Retained partial step'
) {
  await page.evaluate(
    ({ steps, change, files, summaries, text }) => {
      const sessionID = 'session-diff-preview-large-transcript';
      const host = window as PartialDiffWindow & {
        __sendToExtension: (message: WebviewMessage) => void;
        __varroE2E: {
          getSessionMessages: (id: string) => Array<{ info: Record<string, unknown> }>;
          updateMessageInfo: (info: Record<string, unknown>) => void;
          updateMessagePart: (part: unknown) => void;
        };
      };
      const list = document.querySelector<HTMLElement>('.interactive-list')!;
      const probe: PartialDiffProbe = {
        gate: false,
        pending: new Map(),
        events: [],
        release(step, file) {
          const key = `${step}/${file}`;
          const respond = this.pending.get(key);
          if (!respond) throw new Error(`Missing pending detail ${key}`);
          this.pending.delete(key);
          respond();
        },
        record(type, part, trusted) {
          const preceding = list.querySelector<HTMLElement>(
            '[data-msg-id="message-partial-diff-1"]'
          );
          const marker = list.querySelector('[data-msg-id="message-partial-diff-2"] p');
          this.events.push({
            type,
            at: performance.now(),
            part,
            trusted,
            top: list.scrollTop,
            markerTop: marker
              ? marker.getBoundingClientRect().top - list.getBoundingClientRect().top
              : 0,
            precedingHold: Number.parseFloat(preceding?.style.minHeight ?? '') || 0,
            precedingPreviews: preceding?.querySelectorAll('.file-change-inline-diffs').length ?? 0,
          });
        },
      };
      host.partialDiffProbe = probe;
      const details = new Map<string, { key: string; part: unknown }>();
      const originalSend = host.__sendToExtension;
      host.__sendToExtension = (rawMessage: unknown) => {
        const message = rawMessage as WebviewMessage;
        if (message.type !== 'api/request') return originalSend(message);
        const detail = details.get(message.payload.path);
        if (!detail) return originalSend(message);
        const respond = () =>
          window.postMessage(
            { type: 'api/response', payload: { id: message.payload.id, data: detail.part } },
            '*'
          );
        if (probe.gate) probe.pending.set(detail.key, respond);
        else respond();
      };
      window.addEventListener(
        'message',
        (event: MessageEvent<{ type?: string; payload?: { data?: { id?: string } } }>) => {
          if (probe.gate && event.data?.type === 'api/response') {
            const id = event.data.payload?.data?.id;
            if (id?.startsWith('message-partial-diff-')) probe.record('response', id);
          }
        },
        true
      );
      list.addEventListener(
        'wheel',
        (event) => {
          if (probe.gate) probe.record('wheel', undefined, event.isTrusted);
        },
        { capture: true, passive: true }
      );
      list.addEventListener('scroll', (event) => {
        if (probe.gate) probe.record('scroll', undefined, event.isTrusted);
      });
      const template = host.__varroE2E.getSessionMessages(sessionID).at(-1)!.info;
      const emit = (type: string, properties: Record<string, unknown>) =>
        window.postMessage({ type: 'server/event', payload: { type, properties } }, '*');
      for (let step = 0; step < steps; step++) {
        const messageID = `message-partial-diff-${step}`;
        const info = { ...template, id: messageID, time: { created: Date.now() + step } };
        host.__varroE2E.updateMessageInfo(info);
        emit('message.updated', { info });
        const parts: unknown[] = [
          {
            id: `${messageID}-text`,
            messageID,
            sessionID,
            type: 'text',
            text: steps === 1 ? text : `${text} ${step}.`,
          },
        ];
        for (let file = 0; file < files; file++) {
          const filePath = change.filePath ?? `src/partial-${step}-${file}.ts`;
          const { oldString, newString, additions, deletions } = change;
          const part = {
            id: `${messageID}-edit-${file}`,
            messageID,
            sessionID,
            type: 'tool',
            tool: 'edit',
            callID: `${messageID}-call-${file}`,
            state: {
              status: 'completed',
              input: { filePath, oldString, newString },
              output: 'Done',
              metadata: {},
              time: { start: 1, end: 2 },
            },
          };
          const deferred = `/partial-diff/${step}/${file}`;
          details.set(deferred, { key: `${step}/${file}`, part });
          parts.push({
            ...part,
            deferred,
            state: {
              ...part.state,
              input: {},
              deferredFiles: summaries
                ? [
                    {
                      path: filePath,
                      kind: 'edited',
                      dedupeKey: `edited:${filePath}`,
                      additions,
                      deletions,
                    },
                  ]
                : undefined,
              metadata: {
                files: [{ filePath, type: 'update', additions, deletions }],
              },
            },
          });
        }
        for (const part of parts) {
          host.__varroE2E.updateMessagePart(part);
          emit('message.part.updated', { part });
        }
      }
    },
    {
      steps: stepCount,
      change: isNumber(edit)
        ? {
            filePath: undefined,
            oldString: Array.from({ length: edit }, () => 'export const value = 0;').join('\n'),
            newString: Array.from({ length: edit }, () => 'export const value = 1;').join('\n'),
            additions: edit,
            deletions: edit,
          }
        : {
            filePath: edit.filePath,
            oldString: edit.after,
            newString: `${edit.after}\n${edit.added}`,
            additions: edit.added.split('\n').length,
            deletions: 0,
          },
      files: filesPerStep,
      summaries: withFileSummaries,
      text: stepText,
    }
  );
}

test.describe('diff preview anchoring', () => {
  test('hiding a viewport full of previews keeps the running patch in view', async ({ page }) => {
    // The first cold harness load can take over 15 seconds on a busy worker.
    test.setTimeout(45_000);
    await page.setViewportSize({ width: 486, height: 808 });
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1&diffPreviewTurns=110&windowed=1'
    );
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible({ timeout: 30_000 });
    await expect(list).not.toHaveClass(/is-session-hydrating/);
    const id = 'message-diff-preview-assistant-109';
    const patch = [
      '*** Begin Patch',
      ...Array.from({ length: 12 }, (_, file) =>
        [
          `*** Add File: src/feature${file}.ts`,
          ...Array.from(
            { length: 18 },
            (_unused, line) => `+export const check${file}_${line} = ${line};`
          ),
        ].join('\n')
      ),
      '*** End Patch',
    ].join('\n');
    await updateDiffPreviewWithPatch(page, id, patch);
    const row = list.locator(`[data-msg-id="${id}"]`);
    await expect(row.locator('.diff-view-file')).toHaveCount(12);
    await list.press('End');
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    await list.hover({ position: { x: 6, y: 280 } });
    await page.mouse.wheel(0, -580);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(570);
    await waitForAnimationFrames(page, 25);
    const recording = await list.evaluateHandle((el, messageId) => {
      const sample = () => {
        const view = el.getBoundingClientRect();
        const patchRow = el.querySelector(`[data-msg-id="${messageId}"]`);
        const rect = patchRow?.getBoundingClientRect();
        return {
          previews: patchRow?.querySelectorAll('.diff-view-file').length,
          top: rect ? rect.top - view.top : null,
          bottom: rect ? rect.bottom - view.top : null,
          viewport: el.clientHeight,
          reserve:
            el.querySelector('.append-scroll-bottom-reserve')?.getBoundingClientRect().height ?? 0,
          scrollTop: el.scrollTop,
          height: el.scrollHeight,
        };
      };
      // Take the baseline before Playwright can post Hide, even on a busy renderer.
      const samples = [sample()];
      const record = async () => {
        let hidden = 0;
        for (let frame = 0; frame < 120 && hidden < 40; frame++) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
          const current = sample();
          samples.push(current);
          if (current.previews === 0) hidden++;
        }
        return samples;
      };
      return { done: record() };
    }, id);
    await setShowFileDiffs(page, false);
    const frames = await recording.evaluate((probe) => probe.done);
    await recording.dispose();
    expect(frames[0]?.previews).toBe(12);
    expect(frames[0]?.top).toBeLessThan(0);
    expect(frames[0]?.bottom).toBeGreaterThan(frames[0]!.viewport);
    expect(frames.filter((frame) => frame.previews === 0)).toHaveLength(40);
    expect(
      frames.find(
        (frame) =>
          frame.top === null ||
          frame.top >= frame.viewport ||
          frame.bottom === null ||
          frame.bottom <= 0
      )
    ).toBeUndefined();
    expect(frames.at(-1)?.reserve).toBe(0);
    // Clamping to the remaining content must not restore follow.
    await setShowFileDiffs(page, true);
    await expect(row.locator('.diff-view-file')).toHaveCount(12);
    await waitForAnimationFrames(page, 15);
    expect(await getListDistanceFromBottom(page)).toBeGreaterThan(580);
  });

  test('Show diffs keeps sibling rounding at the bottom when an empty step arrives', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 486, height: 900 });
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1&diffPreviewCompleted=1'
    );
    await expect(page.locator('.interactive-list')).toBeVisible();
    await setShowFileDiffs(page, false);
    await installPartialDiffTail(page, 4, 1, 1);
    await waitForAnimationFrames(page, 35);
    await page.evaluate(() => {
      (window as PartialDiffWindow).partialDiffProbe.gate = true;
    });
    await setShowFileDiffs(page, true);
    await expect
      .poll(() => page.evaluate(() => (window as PartialDiffWindow).partialDiffProbe.pending.size))
      .toBe(4);
    await waitForAnimationFrames(page, 15);
    const frames = await page.evaluate(async () => {
      const host = window as PartialDiffWindow & LateDiffStepWindow;
      const list = document.querySelector<HTMLElement>('.interactive-list')!;
      const source = host.__varroE2E
        .getSessionMessages('session-diff-preview-large-transcript')
        .at(-1)!.info;
      const info = { ...source, id: 'empty-next-step', time: { created: Date.now() } };
      host.__varroE2E.updateMessageInfo(info);
      window.postMessage(
        { type: 'server/event', payload: { type: 'message.updated', properties: { info } } },
        '*'
      );
      for (let i = 0; i < 4; i++) host.partialDiffProbe.release(i, 0);
      const result = [];
      let heightBeforeRounding: number | undefined;
      for (let i = 0; i < 15; i++) {
        await new Promise(requestAnimationFrame);
        result.push({
          gap: list.scrollHeight - list.clientHeight - list.scrollTop,
          previews: list.querySelectorAll(
            '[data-msg-id^="message-partial-diff-"] .file-change-inline-diffs'
          ).length,
          height: list.querySelector('[data-msg-id="empty-next-step"]')?.getBoundingClientRect()
            .height,
        });
        if (heightBeforeRounding === undefined && result.at(-1)!.previews === 4) {
          heightBeforeRounding = list.scrollHeight;
          // Fractional sibling reflow after the detail commit. Each natural height
          // just crosses an integer, leaving corrections for the next frame.
          const rows = list.querySelectorAll<HTMLElement>('[data-msg-id^="message-partial-diff-"]');
          for (const row of [...rows].slice(-2)) {
            const correction =
              parseFloat(row.style.getPropertyValue('--interactive-item-block-correction')) || 0;
            row.style.paddingTop = `${parseFloat(getComputedStyle(row).paddingTop) + correction + 0.125}px`;
          }
        }
      }
      return { samples: result, growth: list.scrollHeight - (heightBeforeRounding ?? 0) };
    });
    expect(frames.samples.at(-1)).toMatchObject({ previews: 4, height: 0 });
    expect(frames.growth).toBe(2);
    expect(
      frames.samples.filter((frame) => frame.previews > 0).every((frame) => frame.gap <= 1),
      JSON.stringify(frames)
    ).toBe(true);
  });

  test('keeps bottom follow through individually delayed sibling diff previews', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 486, height: 794 });
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1&diffPreviewCompleted=1'
    );
    await expect(page.locator('.interactive-list')).toBeVisible();
    await installPartialDiffTail(page, 4);
    await expect(
      page.locator('[data-msg-id="message-partial-diff-3"] .file-change-inline-diffs')
    ).toHaveCount(3);
    await waitForAnimationFrames(page, 30);
    const toggle = (showFileDiffs: boolean) => setShowFileDiffs(page, showFileDiffs);
    await toggle(false);
    await expect(page.locator('.file-change-inline-diffs')).toHaveCount(0);
    await waitForAnimationFrames(page, 30);
    await page.evaluate(() => {
      (window as PartialDiffWindow).partialDiffProbe.gate = true;
    });
    await toggle(true);
    await expect
      .poll(() => page.evaluate(() => (window as PartialDiffWindow).partialDiffProbe.pending.size))
      .toBe(12);
    await page.waitForTimeout(400);
    const samples = await page.evaluate(async () => {
      const probe = (window as PartialDiffWindow).partialDiffProbe;
      const list = document.querySelector<HTMLElement>('.interactive-list')!;
      const keys = [...probe.pending.keys()];
      keys.forEach((key, index) => {
        setTimeout(() => {
          const [step, file] = key.split('/').map(Number);
          probe.release(step!, file!);
        }, index * 40);
      });
      const result: Array<{ gap: number; previews: number; reserve: number }> = [];
      for (let frame = 0; frame < 90; frame++) {
        await new Promise(requestAnimationFrame);
        result.push({
          gap: list.scrollHeight - list.clientHeight - list.scrollTop,
          previews: list.querySelectorAll(
            '[data-msg-id^="message-partial-diff-"] .file-change-inline-diffs'
          ).length,
          reserve:
            list.querySelector<HTMLElement>('.append-scroll-bottom-reserve')?.offsetHeight ?? 0,
        });
      }
      return result;
    });
    await testInfo.attach('staggered-preview-follow', {
      body: JSON.stringify(samples),
      contentType: 'application/json',
    });
    expect(samples.some((sample) => sample.previews > 0 && sample.previews < 12)).toBe(true);
    expect(samples.at(-1)?.previews).toBe(12);
    expect(
      samples.every((sample) => sample.gap <= 1),
      JSON.stringify(samples)
    ).toBe(true);
    expect(samples.every((sample) => sample.reserve === 0)).toBe(true);
  });

  test('End stays at the physical bottom as cold diff rows rewrap after a resize', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 650, height: 794 });
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1&diffPreviewCompleted=1'
    );
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();
    // Prose now reflows inside the reservation. Give the loaded preview itself
    // an extra line at the narrow width so hydration still grows the range.
    await page.addStyleTag({
      content: `@media (max-width: 400px) {
        [data-msg-id^="message-partial-diff-"] .file-change-inline-diffs::after {
          content: "Additional narrow preview line";
          display: block;
        }
      }`,
    });
    await installPartialDiffTail(
      page,
      3,
      6,
      1,
      true,
      'This summary wraps onto additional lines in the narrow sidebar above the file diff for step'
    );
    const rows = list.locator('[data-msg-id^="message-partial-diff-"]');
    await expect(rows.locator('.file-change-inline-diffs')).toHaveCount(3);
    await waitForAnimationFrames(page, 30);
    await list.press('Home');
    await expect(rows).toHaveCount(0);
    await page.setViewportSize({ width: 360, height: 794 });
    await waitForAnimationFrames(page, 20);
    await page.evaluate(() => {
      (window as PartialDiffWindow).partialDiffProbe.gate = true;
    });
    await list.press('End');
    await expect
      .poll(() => page.evaluate(() => (window as PartialDiffWindow).partialDiffProbe.pending.size))
      .toBe(3);
    // Reproduce the one-pixel range clamp from a sibling's fractional height correction
    // while End is still recent. Only layout changes here, not the input destination.
    const clamp = await list.evaluate(async (element) => {
      const top = element.scrollTop;
      element.style.paddingBottom = `${Number.parseFloat(getComputedStyle(element).paddingBottom) - 1}px`;
      const delta = top - element.scrollTop;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      element.style.removeProperty('padding-bottom');
      return delta;
    });
    expect(clamp).toBe(1);
    await page.waitForTimeout(400);
    const result = await list.evaluate(async (element) => {
      const probe = (window as PartialDiffWindow).partialDiffProbe;
      const before = element.scrollHeight;
      const gaps: number[] = [];
      for (let step = 0; step < 3; step++) probe.release(step, 0);
      for (let frame = 0; frame < 24; frame++) {
        await new Promise(requestAnimationFrame);
        gaps.push(element.scrollHeight - element.clientHeight - element.scrollTop);
      }
      return { growth: element.scrollHeight - before, gaps };
    });
    await expect(rows.locator('.file-change-inline-diffs')).toHaveCount(3);
    expect(result.growth).toBeGreaterThan(1);
    expect(Math.max(...result.gaps), JSON.stringify(result)).toBeLessThanOrEqual(1);
  });

  for (const initialWidth of [430, 720]) {
    test(`AI-08 keeps the edit prose still on End after Home at ${initialWidth}px and return at 720px`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: initialWidth, height: 794 });
      await page.goto(
        '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1&diffPreviewCompleted=1'
      );
      const list = page.locator('.interactive-list');
      await expect(list).toBeVisible();
      // Seed 71bc96ef, checkpoint 65. Keep both paragraphs in the same message as the
      // completed +16 edit. Only the first paragraph rewraps in the original replay.
      await installPartialDiffTail(
        page,
        1,
        {
          filePath: 'packages/util/src/encode.test.ts',
          after: '  expect(sampledChecksum(mutated)).toBe(baseline)',
          added: Array.from(
            { length: 16 },
            (_, i) => `  expect(checksum("🚀${i}")).toBeDefined()`
          ).join('\n'),
        },
        1,
        true,
        [
          '**References confirmed:** `checksum("🚀")` = `kv4k6w` vs `gsh2dr` for equal-length replacement chars; the sampled literal shows only the 50% window (`1e3fmh9`) reacts to the astral content, and swapping rockets for `FFFD` pairs flips exactly that window (`1hjtopc`); the straddling rocket splits across the window edge (0xD83D outside, 0xDE80 first char inside) - all pinned deterministically.',
          "**Edit 1** - distinct gap, astral code-unit semantics (13 contiguous lines, inserted after the prior turn's test which stays untouched):",
        ].join('\n\n')
      );
      const row = list.locator('[data-msg-id="message-partial-diff-0"]');
      const preview = row.locator('.file-change-inline-diffs');
      await expect(preview).toBeVisible();
      await waitForAnimationFrames(page, 20);
      const initial = await row.evaluate((el) => ({
        height: el.getBoundingClientRect().height,
        prose: el.querySelector('p')!.getBoundingClientRect().height,
      }));
      await list.press('Home');
      await expect(row).toHaveCount(0);
      await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeLessThanOrEqual(1);
      if (initialWidth !== 720) await page.setViewportSize({ width: 720, height: 794 });
      await waitForAnimationFrames(page, 20);
      await expect(row).toHaveCount(0);
      await page.evaluate(() => {
        (window as PartialDiffWindow).partialDiffProbe.gate = true;
      });
      await list.press('End');
      await page.waitForFunction(() =>
        (window as PartialDiffWindow).partialDiffProbe.pending.has('0/0')
      );
      const result = await row.evaluate(async (el) => {
        const probe = (window as PartialDiffWindow).partialDiffProbe;
        const transcript = el.closest('.interactive-list')!;
        const marker = [...el.querySelectorAll('p')].find((p) => p.textContent?.includes('Edit 1'));
        if (!marker) throw new Error('Missing edit paragraph');
        const sample = () => {
          const rect = marker.getBoundingClientRect();
          const viewport = transcript.getBoundingClientRect();
          if (
            !el.isConnected ||
            !marker.isConnected ||
            !marker.contains(document.elementFromPoint(rect.left + 5, rect.top + 5)) ||
            rect.top < viewport.top ||
            rect.bottom > viewport.bottom ||
            !rect.height
          ) {
            throw new Error('Lost the visible edit paragraph');
          }
          return {
            top: rect.top - viewport.top,
            height: el.getBoundingClientRect().height,
            minHeight: getComputedStyle(el).minHeight,
            gap: transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop,
            loaded: !!el.querySelector('.file-change-inline-diffs'),
          };
        };
        const started = performance.now();
        const pending = [sample()];
        while (performance.now() - started < 400) {
          await new Promise(requestAnimationFrame);
          pending.push(sample());
        }
        const delay = performance.now() - started;
        probe.release(0, 0);
        const frames = [...pending];
        for (let frame = 0; frame < 30; frame++) {
          await new Promise(requestAnimationFrame);
          frames.push(sample());
        }
        const first = frames[0]!;
        return {
          first,
          last: frames.at(-1)!,
          delay,
          prose: el.querySelector('p')!.getBoundingClientRect().height,
          held: pending.every((f) => !f.loaded),
          drift: Math.max(...frames.map((f) => Math.abs(f.top - first.top))),
          maxGap: Math.max(...frames.map((f) => Math.abs(f.gap))),
        };
      });
      const evidence = JSON.stringify({ initial, result });
      await testInfo.attach('ai08-edit-remount', {
        body: evidence,
        contentType: 'application/json',
      });
      expect(result.delay).toBeGreaterThanOrEqual(350);
      expect(result.held, evidence).toBe(true);
      expect(result.last.loaded, evidence).toBe(true);
      if (initialWidth === 430) expect(result.prose, evidence).toBeLessThan(initial.prose);
      expect.soft(result.maxGap, evidence).toBeLessThanOrEqual(1);
      expect(result.drift, evidence).toBeLessThanOrEqual(2);
    });
  }

  for (const gesture of [
    'wheel',
    'wheel twice',
    'wheel before late siblings',
    'wheel before grouped late siblings',
    'wheel after partial response',
    'PageDown',
    'PageDown with deferred scroll delivery',
    'PageDown with final detail before scroll delivery',
    'ArrowDown twice',
    'ArrowDown twice with deferred scroll delivery',
  ]) {
    const partialOlderResponse = gesture === 'wheel after partial response';
    test(`preserves the native prose destination for ${gesture} while details are pending`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 486, height: 794 });
      const keyboard = gesture.startsWith('PageDown') || gesture.startsWith('ArrowDown');
      const repeatArrow = gesture.startsWith('ArrowDown');
      const finalDetail = gesture.includes('final detail');
      const deferredScroll = gesture.endsWith('scroll delivery');
      if (!deferredScroll) await page.clock.install();
      else
        await page.addInitScript(() => {
          // Deliver the native scroll event after already-queued frame callbacks.
          // The browser still owns the animation and the actual scroll coordinate.
          const add = EventTarget.prototype.addEventListener;
          EventTarget.prototype.addEventListener = function (type, listener, options) {
            if (
              type !== 'scroll' ||
              // oxlint-disable-next-line anti-slop/no-runtime-typeof -- EventTarget accepts function and object listeners; only defer its function overload.
              typeof listener !== 'function' ||
              !(this instanceof HTMLElement) ||
              (window as PartialDiffWindow).partialDiffProbe
            )
              return add.call(this, type, listener, options);
            return add.call(
              this,
              type,
              (event) => {
                const probe = (window as PartialDiffWindow).partialDiffProbe;
                if (this.matches('.interactive-list') && probe?.deferKeyScroll) {
                  const deliver = () => {
                    probe.record('deferred-scroll', undefined, event.isTrusted);
                    listener.call(this, event);
                  };
                  if (
                    probe.holdScrollAfter !== undefined &&
                    this.scrollTop >= probe.holdScrollAfter
                  )
                    probe.deliverHeldScroll = deliver;
                  else requestAnimationFrame(deliver);
                } else listener.call(this, event);
              },
              options
            );
          };
        });
      await page.goto(
        '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1&diffPreviewCompleted=1'
      );
      await expect(page.locator('.interactive-list')).toBeVisible();
      const stepCount = keyboard ? 9 : 4;
      const grouped = gesture === 'wheel before grouped late siblings';
      const lateSiblings = grouped || gesture === 'wheel before late siblings';
      await installPartialDiffTail(page, stepCount, lateSiblings ? 5 : 1, 3, grouped);
      const marker = page.locator('[data-msg-id="message-partial-diff-2"] p').first();
      const preceding = page.locator('[data-msg-id="message-partial-diff-1"]');
      await expect(
        page.locator('[data-msg-id="message-partial-diff-3"] .diff-view-file')
      ).toHaveCount(3);
      await waitForAnimationFrames(page, 20);
      const list = page.locator('.interactive-list');
      const box = await list.boundingBox();
      if (!box) throw new Error('Missing partial-response list');
      await page.mouse.move(box.x + box.width - 4, box.y + box.height / 2);
      if (deferredScroll) {
        // With the real clock the initial diff burst can still be following. Detach
        // before measuring so the next wheel aims at a stationary paragraph.
        await page.mouse.wheel(0, -32);
        await waitForAnimationFrames(page, 20);
      }
      const markerBox = await marker.boundingBox();
      if (!markerBox) throw new Error('Missing partial-response marker');
      await page.mouse.wheel(0, markerBox.y - box.y - 113);
      await waitForAnimationFrames(page, 30);
      const position = () =>
        marker.evaluate(
          (element) =>
            element.getBoundingClientRect().top -
            document.querySelector('.interactive-list')!.getBoundingClientRect().top
        );
      // The first large wheel can hydrate and round virtual rows. Correct that
      // setup drift natively before recording the destination under test.
      for (let attempt = 0; attempt < 2; attempt++) {
        const offset = (await position()) - 113;
        if (Math.abs(offset) <= 2) break;
        await page.mouse.wheel(0, offset);
        await waitForAnimationFrames(page, 20);
      }
      const before = await position();
      expect(Math.abs(before - 113)).toBeLessThanOrEqual(2);
      const showDiffs = (showFileDiffs: boolean) => setShowFileDiffs(page, showFileDiffs);
      await showDiffs(false);
      await waitForAnimationFrames(page, 30);
      expect(Math.abs((await position()) - before)).toBeLessThanOrEqual(2);
      const collapsedCardGaps = await page.evaluate(() =>
        [...document.querySelectorAll('.assistant-file-edit-stack')].flatMap((stack) => {
          const cards = [...stack.children].filter((element) =>
            element.matches('.file-change-card')
          );
          return cards
            .slice(1)
            .map(
              (card, index) =>
                card.getBoundingClientRect().top - cards[index]!.getBoundingClientRect().bottom
            );
        })
      );
      expect(collapsedCardGaps.length).toBeGreaterThan(0);
      expect(
        collapsedCardGaps.every((gap) => Math.abs(gap - 9) <= 0.1),
        `Collapsed edit-card gaps must match the 9 px bordered-card spacing: ${JSON.stringify(collapsedCardGaps)}`
      ).toBe(true);
      await page.evaluate(() => {
        (window as PartialDiffWindow).partialDiffProbe.gate = true;
      });
      await showDiffs(true);
      await expect
        .poll(() =>
          page.evaluate(() => (window as PartialDiffWindow).partialDiffProbe.pending.size)
        )
        .toBe(stepCount * 3);
      await expect(preceding.locator('.file-change-inline-diffs')).toHaveCount(0);
      if (finalDetail) {
        await page.evaluate(() => {
          const probe = (window as PartialDiffWindow).partialDiffProbe;
          for (const [key, respond] of probe.pending) {
            if (key === '1/2') continue;
            probe.pending.delete(key);
            respond();
          }
        });
        await expect(
          page.locator('[data-msg-id^="message-partial-diff-"] .file-change-inline-diffs')
        ).toHaveCount(stepCount * 3 - 1);
      }
      if (keyboard) {
        await marker.evaluate((element: HTMLElement) => {
          element.tabIndex = -1;
          element.focus({ preventScroll: true });
        });
        await expect(marker).toBeFocused();
        await page.evaluate(
          ({ defer, overlap }) => {
            const probe = (window as PartialDiffWindow).partialDiffProbe;
            probe.events.length = 0;
            probe.deferKeyScroll = defer;
            if (overlap) {
              const scrollport = document.querySelector<HTMLElement>('.interactive-list')!;
              // Coalesce the last few notifications until the single outstanding
              // preview above the reader has replaced its summary.
              probe.holdScrollAfter = scrollport.scrollTop + scrollport.clientHeight * 0.8;
              scrollport.addEventListener('scrollend', () => probe.record('scrollend'));
            }
          },
          { defer: deferredScroll, overlap: finalDetail }
        );
        if (repeatArrow) {
          await marker.evaluate((el) =>
            el.addEventListener('keydown', (event) => {
              if (event instanceof KeyboardEvent && event.key === 'ArrowDown')
                (window as PartialDiffWindow).partialDiffProbe.record(
                  event.repeat ? 'repeat-key' : 'first-key',
                  undefined,
                  event.isTrusted
                );
            })
          );
          await page.keyboard.down('ArrowDown');
          await waitForAnimationFrames(page, 2);
          await page.keyboard.down('ArrowDown');
          await page.keyboard.up('ArrowDown');
          expect(
            await page.evaluate(() =>
              (window as PartialDiffWindow).partialDiffProbe.events
                .filter((e) => e.trusted && e.type.endsWith('-key'))
                .map((e) => e.type)
            )
          ).toEqual(['first-key', 'repeat-key']);
        } else {
          await page.keyboard.press('PageDown');
        }
        if (finalDetail) {
          await page.waitForFunction(() => {
            const probe = (window as PartialDiffWindow).partialDiffProbe;
            // A rounding correction can fire scrollend mid-PageDown. Require the
            // latest scrollend to match the held destination.
            const end = probe.events.findLast((event) => event.type === 'scrollend');
            return (
              probe.deliverHeldScroll &&
              end?.top === document.querySelector('.interactive-list')!.scrollTop
            );
          });
        } else await waitForAnimationFrames(page, 30);
        const events = await page.evaluate(
          () => (window as PartialDiffWindow).partialDiffProbe.events
        );
        if (deferredScroll)
          expect(events.some((event) => event.type === 'deferred-scroll' && event.trusted)).toBe(
            true
          );
        const tops = events
          .filter((event) => event.type === 'scroll' && event.trusted)
          .map((event) => event.markerTop);
        expect(tops.length).toBeGreaterThan(1);
        expect(before - (await position()), JSON.stringify(tops)).toBeGreaterThan(
          repeatArrow ? 25 : box.height / 2
        );
        expect(tops.every((top, index) => !index || top <= tops[index - 1]! + 1)).toBe(true);
        const destination = await list.evaluate((element) => {
          const cutoff = element
            .querySelector('.latest-user-message-sticky-bottom-solid')!
            .getBoundingClientRect().bottom;
          const paragraph = [
            ...element.querySelectorAll('[data-msg-id^="message-partial-diff-"] p'),
          ].find((node) => node.getBoundingClientRect().top >= cutoff);
          if (
            !paragraph ||
            paragraph.getBoundingClientRect().bottom > element.getBoundingClientRect().bottom
          )
            throw new Error('Missing painted paragraph at the PageDown destination');
          return {
            id: paragraph.closest<HTMLElement>('[data-msg-id]')!.dataset.msgId!,
            top: paragraph.getBoundingClientRect().top,
          };
        });
        const samples = await page
          .locator(`[data-msg-id="${destination.id}"] p`)
          .first()
          .evaluate(
            async (paragraph, { steps, overlap }) => {
              const probe = (window as PartialDiffWindow).partialDiffProbe;
              if (overlap) {
                probe.release(1, 2);
                const pendingRow = document.querySelector<HTMLElement>(
                  '[data-msg-id="message-partial-diff-1"]'
                )!;
                for (let frame = 0; frame < 24 && pendingRow.style.minHeight; frame++) {
                  await new Promise(requestAnimationFrame);
                }
                if (
                  pendingRow.querySelectorAll('.file-change-inline-diffs').length !== 3 ||
                  pendingRow.style.minHeight
                )
                  throw new Error('Final preview has not committed before scroll delivery');
                probe.deferKeyScroll = false;
                probe.deliverHeldScroll!();
              } else {
                probe.deferKeyScroll = false;
                for (let row = 0; row < steps; row++) {
                  for (let file = 0; file < 3; file++) probe.release(row, file);
                }
              }
              const positions: number[] = [];
              for (let frame = 0; frame < 24; frame++) {
                await new Promise(requestAnimationFrame);
                positions.push(paragraph.getBoundingClientRect().top);
              }
              return positions;
            },
            { steps: stepCount, overlap: finalDetail }
          );
        await expect(preceding.locator('.file-change-inline-diffs')).toHaveCount(3);
        expect(
          samples.every((top) => Math.abs(top - destination.top) <= 2),
          JSON.stringify({ destination, samples })
        ).toBe(true);
        return;
      }
      // Freeze the next presentation callback, not response delivery or native input.
      // This makes the recorded response-between-frames ordering deterministic.
      const now = await page.evaluate(() => Date.now());
      await page.clock.pauseAt(now + 16);
      expect(Math.abs((await position()) - before)).toBeLessThanOrEqual(2);
      const inputScrollTop = await list.evaluate((element) => element.scrollTop);
      await page.evaluate(() => {
        (window as PartialDiffWindow).partialDiffProbe.events.length = 0;
      });
      if (partialOlderResponse) {
        await page.evaluate(() => (window as PartialDiffWindow).partialDiffProbe.release(0, 0));
        await expect(
          page.locator('[data-msg-id="message-partial-diff-0"] .file-change-inline-diffs')
        ).toHaveCount(1);
      }
      await page.mouse.wheel(0, -96);
      // Chromium can deliver the passive wheel before or after the compositor moves.
      // Wait for the trusted scroll in either case, while presentation is still frozen.
      await expect
        .poll(() =>
          page.evaluate(() => {
            const { events } = (window as PartialDiffWindow).partialDiffProbe;
            const wheel = events.findIndex((event) => event.type === 'wheel' && event.trusted);
            return (
              wheel >= 0 && events.slice(wheel + 1).some((e) => e.type === 'scroll' && e.trusted)
            );
          })
        )
        .toBe(true);
      await page.clock.runFor(17);
      if (gesture === 'wheel twice') {
        expect(Math.abs((await position()) - (before + 96))).toBeLessThanOrEqual(2);
        await page.mouse.wheel(0, 16);
        await expect
          .poll(() =>
            page.evaluate(
              () =>
                (window as PartialDiffWindow).partialDiffProbe.events.filter(
                  (event) => event.type === 'wheel' && event.trusted
                ).length
            )
          )
          .toBe(2);
        await page.clock.runFor(17);
      }
      const afterInput = await position();
      // Never add another 96 to the passive wheel listener's already-scrolled rectangle.
      const expectedTop = before + (gesture === 'wheel twice' ? 80 : 96);
      await page.evaluate(() => {
        (window as PartialDiffWindow).partialDiffProbe.record('after-input');
      });
      const samples = [afterInput];
      // Let the detached settle loop sleep before the first preview commits. Growth below
      // the selected prose doesn't move it; the three preceding siblings arrive separately.
      if (lateSiblings) await page.clock.runFor(700);
      for (const step of lateSiblings ? [3, 1, 0, 2] : [0, 1, 2, 3]) {
        for (let file = 0; file < 3; file++) {
          if (partialOlderResponse && step === 0 && file === 0) continue;
          await page.evaluate(
            ({ row, part }) => (window as PartialDiffWindow).partialDiffProbe.release(row, part),
            { row: step, part: file }
          );
          const previews = page.locator(
            `[data-msg-id="message-partial-diff-${step}"] .file-change-inline-diffs`
          );
          if (grouped) {
            // Confirm delivery while the clock is paused. The first two replies
            // for the preceding row must appear together on the next paint.
            await expect
              .poll(() =>
                page.evaluate(
                  () =>
                    (window as PartialDiffWindow).partialDiffProbe.events.findLast(
                      (event) => event.type === 'response'
                    )?.part
                )
              )
              .toBe(`message-partial-diff-${step}-edit-${file}`);
            await expect(previews).toHaveCount(step === 1 && file === 1 ? 0 : file);
          } else await expect(previews).toHaveCount(file + 1);
          if (lateSiblings) samples.push(await position());
          // Two separate detail deliveries can precede the next follow/measurement frame.
          if (!lateSiblings || step !== 1 || file !== 0) {
            await page.clock.runFor(17);
            if (grouped) await expect(previews).toHaveCount(file + 1);
          }
          samples.push(await position());
        }
      }
      await page.clock.runFor(300);
      samples.push(await position());
      const events = await page.evaluate(
        () => (window as PartialDiffWindow).partialDiffProbe.events
      );
      await test.info().attach('partial-response-input-order', {
        body: JSON.stringify(
          { partialOlderResponse, before, expectedTop, samples, events },
          null,
          2
        ),
        contentType: 'application/json',
      });
      const wheel = events.find((event) => event.type === 'wheel' && event.trusted);
      const wheelIndex = events.findIndex((event) => event === wheel);
      const inputIndex = events.findIndex((event) => event.type === 'after-input');
      if (gesture === 'wheel twice') {
        const wheels = events.filter((e) => e.type === 'wheel' && e.trusted);
        expect(wheels).toHaveLength(2);
        expect(wheels[1]!.at - wheels[0]!.at).toBeLessThan(180);
      }
      expect(wheel).toBeDefined();
      // Later hydration can compensate scrollTop. Check the first native movement,
      // then verify the painted paragraph after every response below.
      const scroll = events
        .slice(wheelIndex + 1, inputIndex)
        .find((event) => event.type === 'scroll' && event.trusted);
      expect(scroll).toBeDefined();
      expect(wheel!.top === inputScrollTop ? scroll!.top : wheel!.top).toBe(inputScrollTop - 96);
      expect(wheel!.precedingHold).toBeGreaterThan(0);
      expect(wheel!.precedingPreviews).toBe(0);
      expect(events.slice(0, wheelIndex).filter((event) => event.type === 'response')).toEqual(
        partialOlderResponse
          ? [expect.objectContaining({ part: 'message-partial-diff-0-edit-0' })]
          : []
      );
      const precedingResponses = events
        .map((event, index) => ({ event, index }))
        .filter(
          ({ event }) =>
            event.type === 'response' && event.part?.startsWith('message-partial-diff-1-')
        );
      expect(precedingResponses).toHaveLength(3);
      expect(precedingResponses.every(({ index }) => index > inputIndex)).toBe(true);
      expect(await preceding.evaluate((element) => element.style.minHeight)).toBe('');
      await page.clock.resume();
      if (partialOlderResponse) {
        await test.info().attach('partial-response-settled', {
          body: await page.screenshot(),
          contentType: 'image/png',
        });
      }
      expect(
        samples.every((top) => Math.abs(top - expectedTop) <= 2),
        JSON.stringify({ expectedTop, samples })
      ).toBe(true);
    });
  }

  for (const input of [
    { delay: 100, delta: -32 },
    { delay: 0, delta: -96 },
    { delay: 100, delta: -96 },
    { delay: 100, delta: -180 },
    { delay: 100, delta: -96, edge: 'overlay' },
    { delay: 100, delta: -96, edge: 'solid' },
  ]) {
    test(`preserves painted prose when the preceding visible diff tail is removed, wheel ${input.delta} after ${input.delay}ms${'edge' in input ? ` at the painted ${input.edge} edge` : ''}`, async ({
      page,
    }) => {
      const edge = 'edge' in input ? input.edge : undefined;
      const edgeSelector =
        edge === 'solid'
          ? '.latest-user-message-sticky-bottom-solid'
          : '.latest-user-message-sticky-overlay';
      await page.setViewportSize({ width: 486, height: 794 });
      await page.goto(
        '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1&diffPreviewCompleted=1'
      );
      await expect(page.locator('.interactive-list')).toBeVisible();
      await page.evaluate((extraTail) => {
        const sessionID = 'session-diff-preview-large-transcript';
        const host = window as typeof window & {
          __sendToExtension: (message: WebviewMessage) => void;
          diffTailPending: number;
          diffTailGate: boolean;
          releaseDiffTailResponses: () => void;
          __varroE2E: {
            getSessionMessages: (id: string) => Array<{ info: Record<string, unknown> }>;
            updateMessageInfo: (info: Record<string, unknown>) => void;
            updateMessagePart: (part: unknown) => void;
          };
        };
        const originalSend = host.__sendToExtension;
        const details = new Map<string, { part: unknown; delay: number }>();
        host.diffTailPending = 0;
        host.diffTailGate = false;
        const queuedResponses: Array<() => void> = [];
        host.releaseDiffTailResponses = () => {
          host.diffTailGate = false;
          for (const respond of queuedResponses.splice(0)) respond();
        };
        host.__sendToExtension = (rawMessage: unknown) => {
          const message = rawMessage as WebviewMessage;
          if (message.type !== 'api/request') return originalSend(message);
          const detail = details.get(message.payload.path);
          if (!detail) return originalSend(message);
          host.diffTailPending++;
          setTimeout(() => {
            const respond = () => {
              host.diffTailPending--;
              window.postMessage(
                {
                  type: 'api/response',
                  payload: { id: message.payload.id, data: detail.part },
                },
                '*'
              );
            };
            if (host.diffTailGate) queuedResponses.push(respond);
            else respond();
          }, detail.delay);
        };
        const template = host.__varroE2E.getSessionMessages(sessionID).at(-1)!.info;
        const emit = (type: string, properties: Record<string, unknown>) =>
          window.postMessage({ type: 'server/event', payload: { type, properties } }, '*');
        for (let step = 0; step < (extraTail ? 5 : 4); step++) {
          const messageID = `message-diff-tail-step-${step}`;
          const info = { ...template, id: messageID, time: { created: Date.now() + step } };
          host.__varroE2E.updateMessageInfo(info);
          emit('message.updated', { info });
          const text = {
            id: `${messageID}-text`,
            messageID,
            sessionID,
            type: 'text',
            text: `Retained step ${step}.`,
          };
          const patch = {
            id: `${messageID}-patch`,
            messageID,
            sessionID,
            type: 'tool',
            tool: 'apply_patch',
            callID: `${messageID}-call`,
            state: {
              status: 'completed',
              input: {
                patchText: [
                  '*** Begin Patch',
                  ...Array.from({ length: 3 }, (_, file) =>
                    [
                      `*** Update File: src/tail-${file}.ts`,
                      '@@',
                      '-export const oldValue = 0;',
                      '+export const newValue = 1;',
                    ].join('\n')
                  ),
                  '*** End Patch',
                ].join('\n'),
              },
              output: 'Done',
              metadata: {},
              time: { start: 1, end: 2 },
            },
          };
          const deferred = `/diff-tail/${step}`;
          details.set(deferred, { part: patch, delay: 350 + step * 35 });
          const summary = {
            ...patch,
            deferred,
            state: {
              ...patch.state,
              input: {},
              metadata: {
                files: Array.from({ length: 3 }, (_, file) => ({
                  filePath: `src/tail-${file}.ts`,
                  type: 'update',
                  additions: 1,
                  deletions: 1,
                })),
              },
            },
          };
          for (const part of [text, summary]) {
            host.__varroE2E.updateMessagePart(part);
            emit('message.part.updated', { part });
          }
        }
      }, !!edge);
      const marker = page.locator('[data-msg-id="message-diff-tail-step-2"] p').first();
      await expect(
        page.locator(`[data-msg-id="message-diff-tail-step-${edge ? 4 : 3}"] .diff-view-file`)
      ).toHaveCount(3);
      await waitForAnimationFrames(page, 20);
      const list = page.locator('.interactive-list');
      const box = await list.boundingBox();
      const markerBox = await marker.boundingBox();
      if (!box || !markerBox) throw new Error('Missing retained diff-tail marker');
      let targetTop = 113;
      if (edge) {
        const overlay = await page.locator(edgeSelector).boundingBox();
        if (!overlay) throw new Error('Missing sticky overlay edge');
        targetTop = Math.ceil(overlay.y + overlay.height - box.y) + 2;
      }
      await page.mouse.move(edge ? box.x + box.width - 4 : box.x + 8, box.y + box.height / 2);
      // While the tail settles, the calculated wheel can be zero or downward.
      // Only an actual upward movement hands the first Hide to the reader.
      const topBeforeWheel = await list.evaluate((element) => element.scrollTop);
      const setupWheel = Math.min(-16, markerBox.y - box.y - targetTop);
      await page.mouse.wheel(0, setupWheel);
      await waitForAnimationFrames(page, 30);
      if (edge) {
        // Native scrolling can first change the sticky prompt's measured height.
        // Establish the edge against that settled overlay, not its prior geometry.
        for (let attempt = 0; attempt < 2; attempt++) {
          const markerTop = await marker.evaluate((element) => element.getBoundingClientRect().top);
          const overlay = await page.locator(edgeSelector).boundingBox();
          if (!overlay) throw new Error('Missing sticky overlay after native scroll');
          const clearance = markerTop - overlay.y - overlay.height;
          if (clearance > 0 && clearance < 8) break;
          await page.mouse.wheel(0, clearance - 2);
          await waitForAnimationFrames(page, 20);
        }
      }
      const detachedTop = await list.evaluate((element) => element.scrollTop);
      expect(detachedTop).toBeLessThan(topBeforeWheel);
      const detachedGap = await getListDistanceFromBottom(page);
      // Outside the 10 px reattachment range even after sticky-edge positioning.
      expect(detachedGap).toBeGreaterThan(10);
      const previews = page.locator(
        '[data-msg-id="message-diff-tail-step-2"] .file-change-inline-diffs'
      );
      await expect(previews).toBeVisible();
      const before = await marker.evaluate((element) => element.getBoundingClientRect().top);
      expect(before - box.y).toBeGreaterThan(8);
      expect(before - box.y).toBeLessThan(box.height - 40);
      if (edge) {
        const overlay = await page.locator(edgeSelector).boundingBox();
        if (!overlay) throw new Error('Missing settled sticky overlay');
        const clearance = before - overlay.y - overlay.height;
        expect(clearance).toBeGreaterThan(0);
        expect(clearance).toBeLessThan(8);
        if (edge === 'solid') {
          const fade = await page.locator('.latest-user-message-sticky-bottom-fade').boundingBox();
          if (!fade) throw new Error('Missing translucent sticky fade');
          expect(before).toBeLessThan(fade.y + fade.height);
        }
        await test.info().attach('painted-sticky-edge', {
          body: JSON.stringify({ edge, before, overlay, clearance }),
          contentType: 'application/json',
        });
      }
      for (const [index, showFileDiffs] of [false, true, false, true].entries()) {
        if (index === 3) {
          await page.evaluate(() => {
            (window as typeof window & { diffTailGate: boolean }).diffTailGate = true;
          });
        }
        await setShowFileDiffs(page, showFileDiffs);
        let expectedTop = before;
        let trackedMarker = marker;
        let wheelEvidence: string | undefined;
        if (index === 3) {
          // A newer native destination must win while the same details are pending.
          if (input.delay > 0) await page.waitForTimeout(input.delay);
          expect(
            await page.evaluate(
              () => (window as typeof window & { diffTailPending: number }).diffTailPending
            )
          ).toBeGreaterThan(0);
          await expect(
            page.locator('[data-msg-id="message-diff-tail-step-1"] .file-change-inline-diffs')
          ).toHaveCount(0);
          await page.mouse.wheel(0, input.delta);
          await waitForAnimationFrames(page, 2);
          const nativeTop = await marker.evaluate((element) => element.getBoundingClientRect().top);
          expect(Math.abs(nativeTop - before + input.delta)).toBeLessThanOrEqual(2);
          const precedingMarker = page
            .locator('[data-msg-id="message-diff-tail-step-1"] p')
            .first();
          const visibility = await precedingMarker.evaluate((element) => {
            const listElement = document.querySelector('.interactive-list')!;
            const sticky = listElement.querySelector('.latest-user-message-sticky-overlay')!;
            return {
              precedingTop: element.getBoundingClientRect().top,
              stickyBottom: sticky.getBoundingClientRect().bottom,
            };
          });
          if (input.delta === -180) {
            // Once genuinely exposed, the earlier paragraph may own the new destination.
            expect(visibility.precedingTop).toBeGreaterThan(visibility.stickyBottom + 8);
            trackedMarker = precedingMarker;
          } else if (input.delta === -96) {
            expect(visibility.precedingTop).toBeLessThan(visibility.stickyBottom);
          }
          expectedTop = await trackedMarker.evaluate(
            (element) => element.getBoundingClientRect().top
          );
          wheelEvidence = JSON.stringify({ input, before, nativeTop, expectedTop, visibility });
        }
        const samples = await trackedMarker.evaluate(async (element, release) => {
          const tops: number[] = [element.getBoundingClientRect().top];
          if (release) {
            (
              window as typeof window & { releaseDiffTailResponses: () => void }
            ).releaseDiffTailResponses();
          }
          for (let frame = 0; frame < 60; frame++) {
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            tops.push(element.getBoundingClientRect().top);
          }
          return tops;
        }, index === 3);
        if (wheelEvidence) {
          await test.info().attach('pending-wheel-anchor', {
            body: wheelEvidence,
            contentType: 'application/json',
          });
        }
        expect(
          samples.every((top) => Math.abs(top - expectedTop) <= 2),
          JSON.stringify({ index, setupWheel, detachedGap, expectedTop, samples })
        ).toBe(true);
        if (showFileDiffs) await expect(previews).not.toHaveCount(0);
        else await expect(previews).toHaveCount(0);
      }
    });
  }

  test('detached diff hide reserves only the painted destination before returning to latest', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 486, height: 794 });
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1&diffPreviewCompleted=1'
    );
    await expect(page.locator('.interactive-list')).toBeVisible();
    await installPartialDiffTail(page, 4, 6);
    const list = page.locator('.interactive-list');
    const row = list.locator('[data-msg-id="message-partial-diff-3"]');
    const previews = row.locator('.diff-view-file');
    const setDiffs = (enabled: boolean) => setShowFileDiffs(page, enabled);
    const geometry = () =>
      list.evaluate((el) => ({
        lastBottom:
          el.querySelector('[data-msg-id="message-partial-diff-3"]')!.getBoundingClientRect()
            .bottom - el.getBoundingClientRect().top,
        bottom: el.scrollHeight - el.clientHeight - el.scrollTop,
        reserve:
          el.querySelector('.append-scroll-bottom-reserve')?.getBoundingClientRect().height ?? 0,
        client: el.clientHeight,
      }));
    await expect(previews).toHaveCount(3);
    let naturalTail = 0;
    for (const enabled of [false, true, false]) {
      await setDiffs(enabled);
      await expect(previews).toHaveCount(enabled ? 3 : 0);
      await waitForAnimationFrames(page, 40);
      if (!enabled) {
        const hidden = await geometry();
        naturalTail = hidden.client + hidden.bottom - hidden.lastBottom - hidden.reserve;
      }
    }
    await page.evaluate(() => {
      (window as PartialDiffWindow).partialDiffProbe.gate = true;
    });
    await setDiffs(true);
    await expect
      .poll(() =>
        page.evaluate(() => (window as PartialDiffWindow).partialDiffProbe.pending.has('3/2'))
      )
      .toBe(true);
    await page.evaluate(() => {
      const probe = (window as PartialDiffWindow).partialDiffProbe;
      for (const [key, send] of probe.pending) {
        if (key !== '3/2') {
          probe.pending.delete(key);
          send();
        }
      }
    });
    await expect(previews).toHaveCount(2);
    await waitForAnimationFrames(page, 30);
    await page.evaluate(() => {
      const probe = (window as PartialDiffWindow).partialDiffProbe;
      probe.gate = false;
      probe.release(3, 2);
    });
    await expect(previews).toHaveCount(3);
    await waitForAnimationFrames(page, 15);
    await expect.poll(async () => (await geometry()).bottom).toBeLessThanOrEqual(1);
    const marker = row.locator('p').first();
    const viewport = await list.boundingBox();
    if (!viewport) throw Error('Missing list');
    await page.mouse.move(viewport.x + 6, viewport.y + viewport.height / 2);
    await page.mouse.wheel(0, -160);
    await waitForAnimationFrames(page, 20);
    const before = await marker.evaluate((el) => el.getBoundingClientRect().top);
    expect(before).toBeGreaterThan(viewport.y);
    expect(before).toBeLessThan(viewport.y + viewport.height);
    expect((await geometry()).bottom).toBeGreaterThan(100);
    await setDiffs(false);
    await expect(previews).toHaveCount(0);
    await waitForAnimationFrames(page, 40);
    const detached = await geometry();
    expect(
      Math.abs((await marker.evaluate((el) => el.getBoundingClientRect().top)) - before)
    ).toBeLessThanOrEqual(2);
    // A deficit is necessary to keep this exact paragraph reachable, but must not extend the range beyond it.
    expect(detached.reserve).toBeGreaterThan(0);
    const button = page.getByRole('button', { name: 'Scroll to latest message' });
    if (await button.isVisible()) await button.click();
    else await list.press('End');
    await waitForAnimationFrames(page, 20);
    await expect(row).toBeInViewport();
    expect((await geometry()).bottom).toBeLessThanOrEqual(1);
    expect(detached.bottom).toBeLessThanOrEqual(2);
    expect(
      Math.abs(detached.reserve - (detached.client - detached.lastBottom - naturalTail))
    ).toBeLessThanOrEqual(2);
  });

  test('keeps the painted reading block fixed when hiding diffs above and below a detached reader', async ({
    page,
  }) => {
    // Beelink DIF-02 layout: eight settled steps, each a paragraph followed by one edit, toggled at
    // the bottom, then detached by one native wheel tick so previews sit above and below the reader.
    // Diff toggles keep the topmost fully painted prose block below the sticky gap. Later prose can
    // move by the height of a preview between it and that block; the block itself must not.
    await page.setViewportSize({ width: 486, height: 794 });
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1&diffPreviewCompleted=1'
    );
    await expect(page.locator('.interactive-list')).toBeVisible();
    await installPartialDiffTail(page, 8, 6, 1);
    const list = page.locator('.interactive-list');
    const tailPreviews = list.locator('[data-msg-id^="message-partial-diff-"] .diff-view-file');
    await expect(tailPreviews).toHaveCount(8);
    await waitForAnimationFrames(page, 20);
    for (const enabled of [false, true]) {
      await setShowFileDiffs(page, enabled);
      await expect(tailPreviews).toHaveCount(enabled ? 8 : 0);
      await waitForAnimationFrames(page, 40);
    }
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);

    const viewport = await list.boundingBox();
    if (!viewport) throw Error('Missing list');
    await page.mouse.move(viewport.x + 6, viewport.y + viewport.height / 2);
    await page.mouse.wheel(0, -120);
    await waitForAnimationFrames(page, 50);
    expect(await getListDistanceFromBottom(page)).toBeGreaterThan(60);

    for (const enabled of [false, true, false, true]) {
      // Marks the reading block by the documented rule and reports the previews around it.
      const before = await list.evaluate((el) => {
        const view = el.getBoundingClientRect();
        const solid = el.querySelector(
          '.latest-user-message-sticky-overlay .latest-user-message-sticky-bottom-solid'
        );
        const visibleTop = Math.max(
          view.top + 8,
          solid?.getBoundingClientRect().bottom ?? view.top
        );
        let reader: HTMLElement | null = null;
        let readerTop = Number.POSITIVE_INFINITY;
        for (const block of el.querySelectorAll<HTMLElement>(
          '[data-assistant-render-key] :is(p, h1, h2, h3, h4, h5, h6, pre, table, li), .user-message-card'
        )) {
          const rect = block.getBoundingClientRect();
          if (
            rect.top >= visibleTop &&
            rect.bottom <= view.bottom - 8 &&
            rect.height > 8 &&
            rect.top < readerTop
          ) {
            reader = block;
            readerTop = rect.top;
          }
        }
        if (!reader) throw Error('No painted reading block');
        el.querySelectorAll('[data-dif02-reader]').forEach((node) =>
          node.removeAttribute('data-dif02-reader')
        );
        reader.setAttribute('data-dif02-reader', '');
        const previews = [
          ...el.querySelectorAll(
            '[data-msg-id^="message-partial-diff-"] .file-change-inline-diffs'
          ),
        ].map((preview) => preview.getBoundingClientRect().top);
        return {
          top: readerTop - view.top,
          text: reader.textContent?.trim() ?? '',
          above: previews.filter((top) => top < readerTop).length,
          below: previews.filter((top) => top > readerTop).length,
        };
      });
      if (!enabled) {
        expect(before.above, before.text).toBeGreaterThan(0);
        expect(before.below, before.text).toBeGreaterThan(0);
      }
      const sampling = list.evaluate(async (el) => {
        const tops: Array<number | null> = [];
        for (let frame = 0; frame < 45; frame++) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          const reader = el.querySelector('[data-dif02-reader]');
          tops.push(
            reader?.isConnected
              ? reader.getBoundingClientRect().top - el.getBoundingClientRect().top
              : null
          );
        }
        return tops;
      });
      await setShowFileDiffs(page, enabled);
      const tops = await sampling;
      await expect(tailPreviews).toHaveCount(enabled ? 8 : 0);
      expect(
        tops.every((top) => top !== null && Math.abs(top - before.top) <= 2),
        `${enabled ? 'show' : 'hide'} "${before.text}" from ${before.top}: ${tops.join(',')}`
      ).toBe(true);
    }
  });

  for (const summaryKind of ['file list', 'partial patch'] as const) {
    test(`keeps the painted running diff through deferred completion hydration with a ${summaryKind}`, async ({
      page,
    }) => {
      await verifyDeferredCompletion(page, summaryKind);
    });
  }

  async function verifyDeferredCompletion(page: Page, summaryKind: 'file list' | 'partial patch') {
    await page.setViewportSize({ width: 486, height: 794 });
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1'
    );
    await expect(page.locator('.interactive-list')).toBeVisible();
    const id = 'message-diff-completion';
    await page.evaluate((messageID) => {
      const sessionID = 'session-diff-preview-large-transcript';
      const host = window as typeof window & {
        __varroE2E: {
          getSessionMessages: (id: string) => Array<{ info: Record<string, unknown> }>;
          updateMessageInfo: (info: Record<string, unknown>) => void;
          updateSessionStatus: (id: string, status: { type: 'busy' }) => void;
        };
      };
      const info = {
        ...host.__varroE2E.getSessionMessages(sessionID).at(-1)!.info,
        id: messageID,
        finish: undefined,
        time: { created: Date.now() },
      };
      host.__varroE2E.updateMessageInfo(info);
      host.__varroE2E.updateSessionStatus(sessionID, { type: 'busy' });
      for (const payload of [
        { type: 'message.updated', properties: { info } },
        { type: 'session.status', properties: { sessionID, status: { type: 'busy' } } },
      ])
        window.postMessage({ type: 'server/event', payload }, '*');
    }, id);
    if (summaryKind === 'file list') await updateDiffPreview(page, id, 2);
    else
      await updateDiffPreviewWithPatch(
        page,
        id,
        [
          '*** Begin Patch',
          ...[0, 1].map(
            (index) =>
              `*** Update File: /workspace/src/async-report-${index}.ts\n@@\n-before\n+ready\n+second\n+third`
          ),
          '*** End Patch',
        ].join('\n')
      );
    const row = page.locator(`[data-msg-id="${id}"]`);
    await expect(row.locator('.file-change-inline-diffs').last()).toContainText('ready');
    await waitForAnimationFrames(page, 30);
    const result = await page.evaluate(
      async ({ messageID, partial }) => {
        const host = window as typeof window & {
          __sendToExtension: (message: WebviewMessage) => void;
          __varroE2E: { updateMessagePart: (part: unknown) => void };
        };
        const selector = `[data-msg-id="${messageID}"] .file-change-inline-diffs`;
        const originalNode = [...document.querySelectorAll(selector)].at(-1)!;
        const original = host.__sendToExtension;
        const deferred = '/completion-diff-details';
        let responseAt = 0;
        const requests: string[] = [];
        const part = {
          id: `${messageID}-patch`,
          messageID,
          sessionID: 'session-diff-preview-large-transcript',
          type: 'tool',
          tool: 'apply_patch',
          callID: `${messageID}-patch-call`,
          state: {
            status: 'completed',
            input: {},
            output: 'Done',
            title: 'apply_patch',
            metadata: {
              files: [0, 1].map((index) => ({
                filePath: `src/async-report-${index}.ts`,
                type: 'update',
                additions: 1,
                deletions: 1,
              })),
            },
            deferredFiles: [0, 1].map((index) => ({
              kind: 'edited',
              path: `src/async-report-${index}.ts`,
              dedupeKey: `edited:src/async-report-${index}.ts`,
              additions: 1,
              deletions: 1,
            })),
            time: { start: 1, end: 2 },
          },
        };
        host.__sendToExtension = (rawMessage: unknown) => {
          const message = rawMessage as WebviewMessage;
          if (message.type !== 'api/request' || message.payload.path !== deferred)
            return original(message);
          requests.push(message.payload.path);
          setTimeout(() => {
            responseAt = performance.now();
            window.postMessage(
              {
                type: 'api/response',
                payload: {
                  id: message.payload.id,
                  data: {
                    ...part,
                    state: {
                      ...part.state,
                      deferredFiles: undefined,
                      input: {
                        patchText: [
                          '*** Begin Patch',
                          ...[0, 1].map(
                            (index) =>
                              `*** Update File: src/async-report-${index}.ts\n@@\n-export const value${index} = 'pending';\n+export const value${index} = 'confirmed';`
                          ),
                          '*** End Patch',
                        ].join('\n'),
                      },
                    },
                  },
                },
              },
              '*'
            );
          }, 450);
        };
        const summary = {
          ...part,
          deferred,
          state: partial
            ? {
                ...part.state,
                deferredFiles: undefined,
                metadata: {
                  files: part.state.metadata.files.map((file) => ({
                    ...file,
                    patch: '@@ -1,1 +1,3 @@\n-before\n+rea',
                  })),
                },
              }
            : part.state,
        };
        host.__varroE2E.updateMessagePart(summary);
        const startedAt = performance.now();
        window.postMessage(
          {
            type: 'server/event',
            payload: { type: 'message.part.updated', properties: { part: summary } },
          },
          '*'
        );
        const frames: Array<{ sameNode: boolean; files: number; painted: boolean }> = [];
        const originalHeight = originalNode.getBoundingClientRect().height;
        const pendingHeights = [];
        while (performance.now() - startedAt < 750) {
          await new Promise(requestAnimationFrame);
          const rect = originalNode.getBoundingClientRect();
          if (!responseAt) pendingHeights.push(rect.height);
          const viewport = document.querySelector('.interactive-list')!.getBoundingClientRect();
          frames.push({
            sameNode:
              originalNode.isConnected &&
              [...document.querySelectorAll(selector)].includes(originalNode),
            files: originalNode.querySelectorAll('.diff-view-file').length,
            painted: rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom,
          });
        }
        host.__sendToExtension = original;
        return {
          frames,
          originalHeight,
          pendingHeights,
          delay: responseAt - startedAt,
          requests,
        };
      },
      { messageID: id, partial: summaryKind === 'partial patch' }
    );
    await test.info().attach('completion-diff-frames', {
      body: JSON.stringify(result),
      contentType: 'application/json',
    });
    expect(result.requests).toEqual(['/completion-diff-details']);
    expect(result.delay).toBeGreaterThanOrEqual(350);
    expect(Math.min(...result.pendingHeights)).toBe(result.originalHeight);
    expect(result.frames.length).toBeGreaterThan(10);
    expect(
      result.frames.every((frame) => frame.sameNode && frame.files === 2 && frame.painted)
    ).toBe(true);
    await expect(row.locator('.file-change-inline-diffs').last()).toContainText('confirmed');
  }

  test('keeps deferred diff row heights and anchors through wheel remounts and detached toggles', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 486, height: 794 });
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1&diffPreviewTurns=60&diffPreviewInline=0&diffPreviewCompleted=1'
    );
    await page.evaluate(() => {
      const host = window as typeof window & {
        __sendToExtension: (message: WebviewMessage) => void;
        __varroE2E: {
          updateMessagePart: (part: unknown) => void;
          updateMessageInfo: (info: Record<string, unknown>) => void;
          getSessionMessages: (id: string) => Array<{ info: Record<string, unknown> }>;
        };
      };
      const original = host.__sendToExtension;
      const details = new Map<string, unknown>();
      const template = host.__varroE2E
        .getSessionMessages('session-diff-preview-large-transcript')
        .at(-1)!.info;
      host.__sendToExtension = (rawMessage: unknown) => {
        const message = rawMessage as WebviewMessage;
        if (message.type !== 'api/request' || !details.has(message.payload.path))
          return original(message);
        const { id, path } = message.payload;
        setTimeout(
          () =>
            window.postMessage(
              { type: 'api/response', payload: { id, data: details.get(path) } },
              '*'
            ),
          30
        );
      };
      for (let index = 0; index < 60; index++) {
        const messageID = `message-wheel-diff-${index}`;
        const info = {
          ...template,
          id: messageID,
          time: { created: Date.now() + index, completed: Date.now() + index + 1 },
        };
        host.__varroE2E.updateMessageInfo(info);
        window.postMessage(
          { type: 'server/event', payload: { type: 'message.updated', properties: { info } } },
          '*'
        );
        const deferred = `/wheel-diff/${index}`;
        const files = Array.from({ length: 4 }, (_, file) => ({
          filePath: `src/row-${index}-${file}.ts`,
          type: 'update',
          additions: 20,
          deletions: 1,
        }));
        const part = {
          id: `${messageID}-patch`,
          sessionID: 'session-diff-preview-large-transcript',
          messageID,
          type: 'tool',
          tool: 'apply_patch',
          callID: `${messageID}-patch-call`,
          state: {
            status: 'completed',
            input: {},
            output: 'Done',
            title: 'Edit',
            metadata: { files },
            time: { start: 1, end: 2 },
          },
        };
        details.set(deferred, {
          ...part,
          state: {
            ...part.state,
            input: {
              patchText: [
                '*** Begin Patch',
                ...files.map((file) =>
                  [
                    `*** Update File: ${file.filePath}`,
                    '@@',
                    '-const oldValue = 0;',
                    ...Array.from({ length: 20 }, (_, line) => `+const value${line} = ${line};`),
                  ].join('\n')
                ),
                '*** End Patch',
              ].join('\n'),
            },
            metadata: {},
          },
        });
        host.__varroE2E.updateMessagePart({ ...part, deferred });
        window.postMessage(
          {
            type: 'server/event',
            payload: {
              type: 'message.part.updated',
              properties: { part: { ...part, deferred } },
            },
          },
          '*'
        );
      }
    });
    await expect(
      page.locator('[data-msg-id="message-wheel-diff-59"] .file-change-card')
    ).toHaveCount(4);
    await waitForAnimationFrames(page, 12);
    await setShowFileDiffs(page, true);
    await expect(page.locator('.diff-view-widget').first()).toBeAttached();
    await waitForAnimationFrames(page, 30);
    const tracker = await page.evaluateHandle(() => {
      const loadedHeights = new Map<string, number>();
      const violations: Array<{ id: string; expected: number; actual: number }> = [];
      let frame = 0;
      const sample = () => {
        for (const row of document.querySelectorAll<HTMLElement>('[data-msg-id]')) {
          const id = row.dataset.msgId!;
          const height = row.getBoundingClientRect().height;
          if (row.querySelector('.diff-view-widget')) loadedHeights.set(id, Math.ceil(height));
          else if (
            loadedHeights.has(id) &&
            row.querySelector('.file-change-card') &&
            Math.abs(height - loadedHeights.get(id)!) > 1
          )
            violations.push({ id, expected: loadedHeights.get(id)!, actual: height });
        }
        frame = requestAnimationFrame(sample);
      };
      sample();
      return {
        finish: () => {
          cancelAnimationFrame(frame);
          return { violations, measured: loadedHeights.size };
        },
      };
    });
    const bounds = await page.locator('.interactive-list').boundingBox();
    if (!bounds) throw new Error('Missing transcript');
    await page.mouse.move(bounds.x + 8, bounds.y + 150);
    for (const delta of [-96, -180, -420, -2400, -2400, 2400, 2400, 420, 180, 96]) {
      await page.mouse.wheel(0, delta);
      await waitForAnimationFrames(page, 12);
    }
    const result = await tracker.evaluate((value) => value.finish());
    await tracker.dispose();
    expect(result.measured).toBeGreaterThan(5);
    expect(result.violations).toEqual([]);

    await page.mouse.wheel(0, -96);
    await waitForAnimationFrames(page, 30);
    const list = page.locator('.interactive-list');
    const clipped = await getVisibleMessageAnchor(list);
    // Keep the retained card's start visible, so removing preview lines does not remove the marker.
    await page.mouse.wheel(0, clipped.top + 1);
    await waitForAnimationFrames(page, 30);
    const anchor = await getVisibleMessageAnchor(list);
    expect(Math.abs(anchor.top)).toBeLessThanOrEqual(2);
    expect(await page.locator('.diff-view-widget').count()).toBeGreaterThan(0);
    const positions = sampleMessageTopAcrossFrames(list, anchor.id, 24);
    await setShowFileDiffs(page, false);
    await expect(page.locator('.diff-view-widget')).toHaveCount(0);
    const samples = await positions;
    expect(samples.every((top) => top !== null && Math.abs(top - anchor.top) <= 1)).toBe(true);
    const preservedTop = (await getScrollMetrics(page, '.interactive-list')).scrollTop;
    await page.mouse.wheel(0, -96);
    await waitForAnimationFrames(page, 12);
    const movedTop = (await getScrollMetrics(page, '.interactive-list')).scrollTop;
    expect(movedTop).toBeLessThan(preservedTop - 2);
    await waitForAnimationFrames(page, 12);
    expect((await getScrollMetrics(page, '.interactive-list')).scrollTop).toBe(movedTop);
  });

  test('wheeling up over newly shown, never measured diff rows moves content only as far as the wheel', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 496, height: 900 });
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1&diffPreviewCompleted=1&diffPreviewInline=0'
    );
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();
    // Two lines of prose keep a loading row shorter than the 160px estimate but tall enough that
    // its correction does not always mount the row above, which would hide the double correction.
    await installPartialDiffTail(
      page,
      8,
      3,
      1,
      false,
      'The next edit adds the shared constants that all of the following files import from this module, step'
    );
    await waitForAnimationFrames(page, 20);
    // A reply longer than the overscan leaves the edit rows unmounted when previews are enabled.
    await page.evaluate(() => {
      const host = window as PartialDiffWindow & LateDiffStepWindow;
      const sessionID = 'session-diff-preview-large-transcript';
      const messageID = 'message-long-reply';
      const template = host.__varroE2E.getSessionMessages(sessionID).at(-1)!.info;
      const info = { ...template, id: messageID, time: { created: Date.now() + 1_000 } };
      const part = {
        id: `${messageID}-text`,
        messageID,
        sessionID,
        type: 'text',
        text: Array.from({ length: 130 }, (_, line) => `${line + 1}. Water the raised beds.`).join(
          '\n'
        ),
      };
      host.__varroE2E.updateMessageInfo(info);
      host.__varroE2E.updateMessagePart(part);
      for (const [type, properties] of [
        ['message.updated', { info }],
        ['message.part.updated', { part }],
      ])
        window.postMessage({ type: 'server/event', payload: { type, properties } }, '*');
      host.partialDiffProbe.gate = true;
    });
    const reply = page.locator('[data-msg-id="message-long-reply"]');
    await expect(reply).toBeVisible();
    await scrollToBottom(list);
    await waitForAnimationFrames(page, 30);
    await setShowFileDiffs(page, true);
    await waitForAnimationFrames(page, 30);
    await scrollToBottom(list);
    await waitForAnimationFrames(page, 30);
    const editRows = page.locator('[data-msg-id^="message-partial-diff-"]');
    await expect(editRows).toHaveCount(0);

    const box = await list.boundingBox();
    if (!box) throw new Error('Missing transcript');
    await page.mouse.move(box.x + 8, box.y + box.height / 2);
    const replyTop = async () => (await getVisibleMessageAnchor(list, 'message-long-reply')).top;
    while ((await replyTop()) < -2_000) {
      await page.mouse.wheel(0, -420);
      await waitForAnimationFrames(page, 6);
    }
    const movements: number[] = [];
    for (let notch = 0; notch < 14; notch++) {
      const before = await replyTop();
      await page.mouse.wheel(0, -120);
      await waitForAnimationFrames(page, 12);
      movements.push(Math.round((await replyTop()) - before));
    }
    expect(await editRows.count()).toBeGreaterThan(3);
    expect(movements).toEqual(movements.map(() => 120));
  });

  test('positions delayed diff hydration immediately after enabling previews', async ({ page }) => {
    await page.setViewportSize({ width: 486, height: 794 });
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1&diffPreviewTurns=60&diffPreviewInline=0&diffPreviewCompleted=1'
    );
    const id = 'message-diff-preview-assistant-59';
    await page.evaluate((messageId) => {
      const host = window as typeof window & {
        __sendToExtension: (message: WebviewMessage) => void;
        __varroE2E: { updateMessagePart: (part: unknown) => void };
        releaseDiffDetails?: () => void;
      };
      const original = host.__sendToExtension;
      const part = {
        id: `${messageId}-patch`,
        sessionID: 'session-diff-preview-large-transcript',
        messageID: messageId,
        type: 'tool',
        callID: `${messageId}-patch-call`,
        tool: 'apply_patch',
        deferred: '/deferred-diff',
        state: {
          status: 'completed',
          input: {},
          output: 'Done',
          title: 'apply_patch',
          metadata: {
            files: Array.from({ length: 12 }, (_, index) => ({
              filePath: `src/deferred-${index}.ts`,
              type: 'update',
              additions: 20,
              deletions: 1,
            })),
          },
          time: { start: 1, end: 2 },
        },
      };
      host.__sendToExtension = (rawMessage: unknown) => {
        const message = rawMessage as WebviewMessage;
        if (message.type !== 'api/request' || message.payload.path !== '/deferred-diff')
          return original(message);
        host.releaseDiffDetails = () =>
          window.postMessage(
            {
              type: 'api/response',
              payload: {
                id: message.payload.id,
                data: {
                  ...part,
                  deferred: undefined,
                  state: {
                    ...part.state,
                    input: {
                      patchText: [
                        '*** Begin Patch',
                        ...Array.from({ length: 12 }, (_, index) =>
                          [
                            `*** Update File: src/deferred-${index}.ts`,
                            '@@',
                            '-const oldValue = 0;',
                            ...Array.from(
                              { length: 20 },
                              (_line, line) => `+const newValue${line} = ${line};`
                            ),
                          ].join('\n')
                        ),
                        '*** End Patch',
                      ].join('\n'),
                    },
                    metadata: {},
                  },
                },
              },
            },
            '*'
          );
      };
      host.__varroE2E.updateMessagePart(part);
    }, id);
    await expect(page.locator(`[data-msg-id="${id}"] .file-change-card`)).toHaveCount(12);
    await waitForAnimationFrames(page, 12);
    await setShowFileDiffs(page, true);
    // Outlast the old two-stable-frame/12-frame settle while the request is still pending.
    await page.waitForTimeout(350);
    const samples = await page.evaluate(async () => {
      const host = window as typeof window & { releaseDiffDetails?: () => void };
      if (!host.releaseDiffDetails) throw new Error('Diff detail request did not start');
      const list = document.querySelector<HTMLElement>('.interactive-list')!;
      host.releaseDiffDetails();
      const frames: Array<{ diffs: number; gap: number; reserve: number }> = [];
      for (let i = 0; i < 60; i++) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        frames.push({
          diffs: list.querySelectorAll('.file-change-inline-diffs').length,
          gap: list.scrollHeight - list.clientHeight - list.scrollTop,
          reserve:
            list.querySelector<HTMLElement>('.append-scroll-bottom-reserve')?.offsetHeight ?? 0,
        });
      }
      return frames;
    });
    const hydrated = samples.filter((sample) => sample.diffs > 0);
    expect(hydrated.length).toBeGreaterThan(0);
    expect(
      hydrated.every((sample) => sample.gap <= 1 && sample.reserve === 0),
      JSON.stringify(samples)
    ).toBe(true);
    const row = page.locator(`[data-msg-id="${id}"]`);
    const loadedHeight = await row.evaluate((element) => element.getBoundingClientRect().height);
    const listBox = await page.locator('.interactive-list').boundingBox();
    if (!listBox) throw new Error('Missing transcript');
    await page.mouse.move(listBox.x + 8, listBox.y + 150);
    await page.mouse.wheel(0, -20_000);
    await expect(row).toHaveCount(0);
    await page.getByRole('button', { name: 'Scroll to latest message' }).click();
    await expect(row).toHaveCount(1);
    await waitForAnimationFrames(page, 12);
    await page.waitForTimeout(350);
    // The remounted summary must occupy the exact loaded height throughout the delayed request.
    expect(await row.evaluate((element) => element.getBoundingClientRect().height)).toBe(
      loadedHeight
    );
    await page.evaluate(() => {
      const host = window as typeof window & { releaseDiffDetails?: () => void };
      host.releaseDiffDetails?.();
    });
    await expect(row.locator('.diff-view-widget')).toHaveCount(1);
    await waitForAnimationFrames(page, 12);
    expect(await row.evaluate((element) => element.getBoundingClientRect().height)).toBe(
      loadedHeight
    );
  });

  for (const arrival of [
    'the step is easing in',
    'the step arrives just before them',
    'the step arrives just after them',
    'the rows of an earlier step arrive before them',
    'the step grows in the frame after them',
  ] as const) {
    test(`positions late diff details at the bottom when ${arrival}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: 486, height: 794 });
      await page.goto(
        '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1&diffPreviewTurns=60&diffPreviewInline=0&activeTurnCollapse=1'
      );
      await expect(page.locator('.interactive-list')).toBeVisible();
      await waitForAnimationFrames(page, 60);
      await page.evaluate(() => {
        const host = window as LateDiffStepWindow;
        const sessionID = 'session-diff-preview-large-transcript';
        const source = host.__varroE2E.getSessionMessages(sessionID).at(-1)!.info;
        const event = (type: string, properties: unknown) =>
          window.postMessage({ type: 'server/event', payload: { type, properties } }, '*');
        const addPart = (part: unknown) => {
          host.__varroE2E.updateMessagePart(part);
          event('message.part.updated', { part });
        };
        const patch = (n: number) => ({
          id: `late-patch-${n}`,
          sessionID,
          messageID: source.id,
          type: 'tool',
          callID: `late-patch-${n}`,
          tool: 'apply_patch',
          deferred: `/late-diff-${n}`,
          state: {
            status: 'completed',
            input: {},
            output: 'Done',
            title: 'apply_patch',
            metadata: {
              files: [{ filePath: `src/late-${n}.ts`, type: 'update', additions: 8, deletions: 1 }],
            },
            time: { start: 1, end: 2 },
          },
        });
        const pending: Array<() => void> = [];
        const original = host.__sendToExtension;
        host.__sendToExtension = (rawMessage: unknown) => {
          const message = rawMessage as WebviewMessage;
          const match =
            message.type === 'api/request' && /^\/late-diff-(\d)/.exec(message.payload.path);
          if (!match || message.type !== 'api/request') return original(message);
          const part = patch(Number(match[1]));
          pending.push(() =>
            window.postMessage(
              {
                type: 'api/response',
                payload: {
                  id: message.payload.id,
                  data: {
                    ...part,
                    deferred: undefined,
                    state: {
                      ...part.state,
                      input: {
                        patchText: [
                          '*** Begin Patch',
                          `*** Update File: src/late-${match[1]}.ts`,
                          '@@',
                          '-const value = 0;',
                          ...Array.from({ length: 8 }, (_, i) => `+const value${i} = ${i};`),
                          '*** End Patch',
                        ].join('\n'),
                      },
                      metadata: {},
                    },
                  },
                },
              },
              '*'
            )
          );
        };
        host.lateDiffStep = {
          pending,
          patchMessageId: source.id,
          release: () => pending.splice(0).forEach((deliver) => deliver()),
          addStep: (id, rowsDelayMs = 0) => {
            const info = { ...source, id, time: { created: Date.now() } };
            host.__varroE2E.updateMessageInfo(info);
            event('message.updated', { info });
            const addRows = () => {
              for (const n of [1, 2, 3])
                addPart({
                  id: `${id}-${n}`,
                  sessionID,
                  messageID: id,
                  type: 'tool',
                  callID: `${id}-${n}`,
                  tool: 'read',
                  state: {
                    status: 'completed',
                    input: { filePath: `src/read-${n}.ts` },
                    output: 'ok',
                    title: 'read',
                    metadata: {},
                    time: { start: 1, end: 2 },
                  },
                });
            };
            if (rowsDelayMs > 0) setTimeout(addRows, rowsDelayMs);
            else addRows();
          },
        };
        for (const n of [1, 2]) addPart(patch(n));
      });
      await waitForAnimationFrames(page, 20);
      await setShowFileDiffs(page, true);
      await expect
        .poll(() => page.evaluate(() => (window as LateDiffStepWindow).lateDiffStep.pending.length))
        .toBe(2);
      // The view change has settled, so only the pending details still own the bottom.
      await page.waitForTimeout(350);

      const result = await page.evaluate(async (order) => {
        const { addStep, patchMessageId, release } = (window as LateDiffStepWindow).lateDiffStep;
        const list = document.querySelector<HTMLElement>('.interactive-list')!;
        const read = () => ({
          top: list.scrollTop,
          bottom: list.scrollHeight - list.clientHeight,
          gap: list.scrollHeight - list.clientHeight - list.scrollTop,
          previews: list.querySelectorAll(
            `[data-msg-id="${patchMessageId}"] .file-change-inline-diffs`
          ).length,
          stepHeight:
            list.querySelector('[data-msg-id="late-step"]')?.getBoundingClientRect().height ?? 0,
        });
        // A late ResizeObserver reads each frame after its animation callbacks, just before paint.
        const probe = document.body.appendChild(document.createElement('div'));
        probe.style.cssText = 'position: fixed; width: 1px; height: 1px; visibility: hidden';
        let painted: (frame: ReturnType<typeof read>) => void = () => {};
        new ResizeObserver(() => painted(read())).observe(probe);
        await new Promise((resolve) => (painted = resolve));
        const nextPaint = () =>
          new Promise<ReturnType<typeof read>>((resolve) => {
            requestAnimationFrame(() => {
              painted = resolve;
              probe.style.width = probe.style.width === '1px' ? '2px' : '1px';
            });
          });
        const sample = async (count: number) => {
          const frames: Array<ReturnType<typeof read>> = [];
          for (let frame = 0; frame < count; frame++) {
            frames.push(await nextPaint());
          }
          return frames;
        };
        const before = read();
        let easing: Array<ReturnType<typeof read>> = [];
        if (
          order === 'the step is easing in' ||
          order === 'the rows of an earlier step arrive before them'
        ) {
          // The second case outlives the append transition while the details are still loading.
          addStep('late-step', order === 'the step is easing in' ? 0 : 400);
          while (easing.length < 120 && !easing.some((frame) => frame.gap > 1))
            easing = [...easing, ...(await sample(1))];
          release();
        } else if (order === 'the step grows in the frame after them') {
          // Rows reach the page at their own pace. Size the empty step directly to hit this frame.
          addStep('late-step', 60_000);
          await nextPaint();
          release();
          const landing: Array<ReturnType<typeof read>> = [];
          while (landing.length < 60 && landing.at(-1)?.previews !== 2)
            landing.push(await nextPaint());
          list.querySelector<HTMLElement>('[data-msg-id="late-step"]')!.style.paddingTop = '48px';
          return { before, easing, combined: [...landing, ...(await sample(60))] };
        } else if (order === 'the step arrives just before them') {
          addStep('late-step');
          release();
        } else {
          release();
          addStep('late-step');
        }
        return { before, easing, combined: await sample(60) };
      }, arrival);
      await testInfo.attach('late-details-with-step', {
        body: JSON.stringify(result),
        contentType: 'application/json',
      });

      expect(result.before).toMatchObject({ gap: 0, previews: 0 });
      // The two responses can reach separate frames. Place each before its first paint.
      const landed = result.combined.filter(
        (frame, index) => frame.previews > (result.combined[index - 1]?.previews ?? 0)
      );
      expect(
        landed.every((frame) => frame.gap <= 1),
        JSON.stringify(result.combined)
      ).toBe(true);
      const details = result.combined.filter((frame) => frame.previews === 2);
      const detailsBottom = details[0]!.bottom;
      expect(detailsBottom).toBeGreaterThan(result.before.bottom + 150);
      // Only growth after that may lag behind.
      expect(details.every((frame) => frame.top >= detailsBottom - 1)).toBe(true);
      expect(result.combined.at(-1)).toMatchObject({ gap: 0, previews: 2 });
      // The step's own rows still ease in, before or after the details.
      const frames = [result.before, ...result.easing, ...result.combined];
      const firstStepFrame = frames.findIndex((frame) => frame.stepHeight > 0);
      expect(firstStepFrame).toBeGreaterThan(0);
      const shown = frames[firstStepFrame]!;
      const previous = frames[firstStepFrame - 1]!;
      // On a busy machine the rows can share a frame with arriving details, which land at once.
      const sharedWithDetails = shown.previews > previous.previews;
      if (arrival !== 'the step arrives just before them') expect(sharedWithDetails).toBe(false);
      if (!sharedWithDetails) {
        const stepGrowth = shown.bottom - previous.bottom;
        expect(stepGrowth).toBeGreaterThan(20);
        // The first visible frame must not cover most of the distance at once.
        expect(shown.gap, JSON.stringify(frames)).toBeGreaterThan(stepGrowth / 2);
      }
      const tops = [...result.easing, ...result.combined].map((frame) => frame.top);
      expect(tops.every((top, index) => index === 0 || top >= tops[index - 1]!)).toBe(true);
    });
  }

  // A new edit at the bottom loads its full patch without a diff-view toggle owning the bottom.
  for (const arrival of [
    'shrinks on completion',
    'arrives completed',
    'loads before a running sibling completes',
  ] as const) {
    test(`lands a cold live edit detail at the bottom when the edit ${arrival}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: 486, height: 794 });
      await page.goto(
        '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1&diffPreviewTurns=60&activeTurnCollapse=1'
      );
      await expect(page.locator('.interactive-list')).toBeVisible();
      await waitForAnimationFrames(page, 60);
      const messageId = 'message-live-edit-step';
      const secondMessageId =
        arrival === 'loads before a running sibling completes' ? 'message-live-edit-two' : null;
      await page.evaluate((siblingId) => {
        const host = window as LiveEditDetailWindow;
        const sessionID = 'session-diff-preview-large-transcript';
        const source = host.__varroE2E.getSessionMessages(sessionID).at(-1)!.info;
        const event = (type: string, properties: unknown) =>
          window.postMessage({ type: 'server/event', payload: { type, properties } }, '*');
        const addPart = (part: unknown) => {
          host.__varroE2E.updateMessagePart(part);
          event('message.part.updated', { part });
        };
        const added = Array.from(
          { length: 8 },
          (_, line) =>
            `+  test('matches one Unicode character ${line}', () => expect(match(${line})).toBe(true));`
        );
        const patchText = [
          '*** Begin Patch',
          '*** Update File: src/util/wildcard.ts',
          '@@',
          "-  return new RegExp(pattern, ignoreCase ? 'si' : 's').test(normalized)",
          "+  return new RegExp(pattern, ignoreCase ? 'siu' : 'su').test(normalized)",
          '*** Update File: test/permission.test.ts',
          '@@',
          "-  test('matches file rules without case', () => {",
          ...added,
          '*** End Patch',
        ].join('\n');
        // Live tool events carry a bounded patch prefix. The full patch arrives as deferred detail.
        const patchFor = (id: string) =>
          id === siblingId
            ? patchText
                .replace('wildcard.ts', 'second.ts')
                .replace('permission.test.ts', 'second.test.ts')
            : patchText;
        const deferred = '/live-edit-detail/';
        const part = (id: string, status: 'running' | 'completed') => ({
          id: `${id}-patch`,
          sessionID,
          messageID: id,
          type: 'tool',
          callID: `${id}-patch`,
          tool: 'apply_patch',
          deferred: deferred + id,
          state: {
            status,
            input: { patchText: patchFor(id).split(added[1]!)[0] },
            title: 'apply_patch',
            metadata: {},
            time: status === 'completed' ? { start: 1, end: 2 } : { start: 1 },
            output:
              status === 'completed'
                ? 'Success. Updated the following files:\nM src/util/wildcard.ts'
                : undefined,
          },
        });
        const pending = new Map<string, Array<() => void>>();
        const original = host.__sendToExtension;
        host.__sendToExtension = (rawMessage: unknown) => {
          const message = rawMessage as WebviewMessage;
          if (message.type !== 'api/request' || !message.payload.path.startsWith(deferred))
            return original(message);
          const id = message.payload.path.slice(deferred.length);
          const completed = part(id, 'completed');
          const deliveries = pending.get(id) ?? [];
          pending.set(id, deliveries);
          deliveries.push(() =>
            window.postMessage(
              {
                type: 'api/response',
                payload: {
                  id: message.payload.id,
                  data: {
                    ...completed,
                    deferred: undefined,
                    state: { ...completed.state, input: { patchText: patchFor(id) } },
                  },
                },
              },
              '*'
            )
          );
        };
        host.liveEditDetail = {
          pending,
          release: (id) =>
            pending
              .get(id)!
              .splice(0)
              .forEach((deliver) => deliver()),
          start: (id) => {
            const info = { ...source, id, time: { created: Date.now() } };
            host.__varroE2E.updateMessageInfo(info);
            event('message.updated', { info });
            addPart({
              id: `${id}-text`,
              sessionID,
              messageID: id,
              type: 'text',
              text:
                id === siblingId ? 'Preparing the second patch.' : 'Updating the wildcard matcher.',
            });
          },
          run: (id) => addPart(part(id, 'running')),
          complete: (id) => addPart(part(id, 'completed')),
        };
      }, secondMessageId);
      const live = (step: 'start' | 'run' | 'complete') =>
        page.evaluate(
          ({ step: action, messageId: id }) =>
            (window as LiveEditDetailWindow).liveEditDetail[action](id),
          { step, messageId }
        );
      const settledAtBottom = async () => {
        await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
        await page.waitForTimeout(350);
        await waitForAnimationFrames(page, 4);
      };
      const row = page.locator(`[data-msg-id="${messageId}"]`);
      const rowHeight = () => row.evaluate((element) => element.getBoundingClientRect().height);
      await live('start');
      await settledAtBottom();
      await live(arrival === 'shrinks on completion' ? 'run' : 'complete');
      // The new edit requests its deferred detail, which stays pending through completion.
      await expect
        .poll(() =>
          page.evaluate(
            (id) => (window as LiveEditDetailWindow).liveEditDetail.pending.get(id)?.length,
            messageId
          )
        )
        .toBe(1);
      await expect(row.locator('.diff-view-file')).toHaveCount(2);
      await settledAtBottom();
      if (arrival === 'shrinks on completion') {
        const runningHeight = await rowHeight();
        // Completion drops the running card, so the row shrinks at the bottom of the transcript.
        await live('complete');
        await expect.poll(rowHeight).toBeLessThan(runningHeight - 20);
      }
      if (secondMessageId) {
        await page.evaluate((id) => {
          const edit = (window as LiveEditDetailWindow).liveEditDetail;
          edit.start(id);
          edit.run(id);
        }, secondMessageId);
        await expect(
          page.locator(`[data-msg-id="${secondMessageId}"] .diff-view-file`)
        ).toHaveCount(2);
        await settledAtBottom();
      }
      // Outlast the completion settle, so only the delayed detail still changes the row.
      await page.waitForTimeout(550);

      const result = await page.evaluate(
        async ({ id, siblingId }) => {
          const { release, complete } = (window as LiveEditDetailWindow).liveEditDetail;
          const list = document.querySelector<HTMLElement>('.interactive-list')!;
          const sibling = siblingId && list.querySelector(`[data-msg-id="${siblingId}"]`);
          const read = () => ({
            top: list.scrollTop,
            gap: list.scrollHeight - list.clientHeight - list.scrollTop,
            row: list.querySelector(`[data-msg-id="${id}"]`)?.getBoundingClientRect().height ?? 0,
            sibling: sibling ? sibling.getBoundingClientRect().height : 0,
            files: [...list.querySelectorAll(`[data-msg-id="${id}"] .diff-view-file`)].map((file) =>
              Math.round(file.getBoundingClientRect().height)
            ),
            reserve:
              list.querySelector<HTMLElement>('.append-scroll-bottom-reserve')?.offsetHeight ?? 0,
          });
          // A late ResizeObserver reads each frame after its animation callbacks, just before paint.
          const probe = document.body.appendChild(document.createElement('div'));
          probe.style.cssText = 'position: fixed; width: 1px; height: 1px; visibility: hidden';
          let painted: (frame: ReturnType<typeof read>) => void = () => {};
          new ResizeObserver(() => painted(read())).observe(probe);
          await new Promise((resolve) => (painted = resolve));
          const nextPaint = () =>
            new Promise<ReturnType<typeof read>>((resolve) => {
              requestAnimationFrame(() => {
                painted = resolve;
                probe.style.width = probe.style.width === '1px' ? '2px' : '1px';
              });
            });
          const before = await nextPaint();
          release(id);
          const frames: Array<ReturnType<typeof read>> = [];
          for (let frame = 0; frame < 60; frame++) frames.push(await nextPaint());
          const completion: typeof frames = [];
          if (siblingId) {
            complete(siblingId);
            for (let frame = 0; frame < 40; frame++) completion.push(await nextPaint());
            release(siblingId);
            for (let frame = 0; frame < 40; frame++) completion.push(await nextPaint());
          }
          return { before, frames, completion };
        },
        { id: messageId, siblingId: secondMessageId }
      );
      await testInfo.attach('live-edit-detail', {
        body: JSON.stringify(result),
        contentType: 'application/json',
      });

      expect(result.before.files, JSON.stringify(result.before)).toHaveLength(2);
      expect(result.before.gap).toBeLessThanOrEqual(1);
      // Only the truncated second file grows when the full patch arrives.
      const hydrated = result.frames.filter((frame) => frame.row > result.before.row + 20);
      expect(hydrated.length, JSON.stringify(result)).toBeGreaterThan(0);
      expect(hydrated[0]!.files[0]).toBe(result.before.files[0]);
      expect(hydrated[0]!.files[1]).toBeGreaterThan(result.before.files[1]! + 20);
      // DIF-01: the full patch lands at the new physical bottom in its first painted frame. Space
      // held for a completed running card must not hide part of that growth behind an eased follow.
      expect(
        hydrated.every((frame) => frame.gap <= 1 && frame.reserve === 0),
        JSON.stringify(result.frames)
      ).toBe(true);
      expect(result.frames.at(-1)!.gap).toBeLessThanOrEqual(1);
      if (secondMessageId) {
        // The other running card shrinks while its own details are still pending.
        // The first detail must not prevent that card from reserving its lost space.
        const pinned = result.frames.at(-1)!;
        const completed = result.completion[39]!;
        expect(completed.sibling).toBeLessThan(pinned.sibling - 20);
        expect(result.completion.at(-1)!.sibling).toBeGreaterThan(completed.sibling + 20);
        expect(
          result.completion.every((frame) => frame.top >= pinned.top - 1 && frame.gap <= 1),
          JSON.stringify(result.completion)
        ).toBe(true);
        expect(result.completion.at(-1)!.reserve).toBe(0);
      }
    });
  }

  for (const turnCount of [1, 60]) {
    for (const enabled of [false, true]) {
      test(`positions diff view immediately when ${enabled ? 'enabled' : 'disabled'} in ${turnCount} turns without trailing reserve`, async ({
        page,
      }) => {
        await page.setViewportSize({ width: 486, height: 794 });
        await page.goto(
          `/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1&diffPreviewTurns=${turnCount}&diffPreviewInline=0&diffPreviewCompleted=1`
        );
        const messageId = `message-diff-preview-assistant-${turnCount - 1}`;
        await updateDiffPreview(page, messageId, 12, true);
        await expect(page.locator(`[data-msg-id="${messageId}"] .file-change-card`)).toHaveCount(
          12
        );
        const setDiffView = async (showFileDiffs: boolean) => setShowFileDiffs(page, showFileDiffs);
        await setDiffView(!enabled);
        const preview = page.locator(`[data-msg-id="${messageId}"] .file-change-inline-diffs`);
        await expect(preview).toHaveCount(enabled ? 0 : 1);
        await expect
          .poll(() =>
            getScrollMetrics(page, '.interactive-list').then((value) => value.distanceFromBottom)
          )
          .toBeLessThanOrEqual(1);
        await page.waitForTimeout(1_000);
        await waitForAnimationFrames(page, 12);

        const samples = await page.evaluate(
          async ({ value, id }) => {
            const list = document.querySelector<HTMLElement>('.interactive-list')!;
            window.postMessage(
              {
                type: 'config/update',
                payload: {
                  desktopSessionPaneSide: 'left',
                  defaultPermissionMode: 'default',
                  chatFontSize: 13,
                  chatEditorFontSize: 12,
                  chatFontFamily: 'default',
                  showFileDiffs: value,
                },
              },
              '*'
            );
            const result: Array<{
              visible: boolean;
              distance: number;
              reserve: number;
              height: number;
            }> = [];
            for (let frame = 0; frame < 18; frame += 1) {
              await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
              result.push({
                visible: !!list.querySelector(`[data-msg-id="${id}"] .file-change-inline-diffs`),
                distance: list.scrollHeight - list.clientHeight - list.scrollTop,
                height: list.scrollHeight,
                reserve:
                  list.querySelector<HTMLElement>('.append-scroll-bottom-reserve')?.offsetHeight ??
                  0,
              });
            }
            return result;
          },
          { value: enabled, id: messageId }
        );
        const changed = samples.filter((sample) => sample.visible === enabled);
        expect(changed.length).toBeGreaterThan(0);
        expect(
          changed.every((sample) => sample.distance <= 1),
          JSON.stringify(samples)
        ).toBe(true);
        expect(
          changed.every((sample) => sample.reserve === 0),
          JSON.stringify(samples)
        ).toBe(true);
      });
    }
  }

  test('upward wheel wins when a focused diff blurs before its scroll event', async ({ page }) => {
    await page.setViewportSize({ width: 486, height: 794 });
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1'
    );
    const list = page.locator('.interactive-list');
    const messageId = 'message-diff-preview-assistant-59';
    await updateDiffPreviewWithPatch(page, messageId, makeWideDiffPatch(8));
    await expect
      .poll(() =>
        getScrollMetrics(page, '.interactive-list').then((value) => value.distanceFromBottom)
      )
      .toBeLessThanOrEqual(1);
    const diff = page.locator(`[data-msg-id="${messageId}"] .diff-view-lines`);
    // The diff mounts under the session loading cover, where focus() has no effect.
    await expect(diff).toBeVisible();
    await diff.focus();
    await expect(diff).toBeFocused();
    await waitForAnimationFrames(page, 4);
    const before = await getScrollMetrics(page, '.interactive-list');
    // Reproduce a blur from a reflow/remount before the browser reports native wheel movement.
    await diff.evaluate((element) => {
      window.addEventListener('wheel', () => element.blur(), { capture: true, once: true });
    });
    const bounds = await list.boundingBox();
    await page.mouse.move(bounds!.x + 4, bounds!.y + bounds!.height / 2);
    expect(
      await page.evaluate(
        ({ x, y }) => !!document.elementFromPoint(x, y)?.closest('.interactive-list'),
        { x: bounds!.x + 4, y: bounds!.y + bounds!.height / 2 }
      )
    ).toBe(true);
    await page.mouse.wheel(0, -96);
    await expect
      .poll(() => getScrollMetrics(page, '.interactive-list').then((value) => value.scrollTop))
      .toBeLessThan(before.scrollTop - 90);
    const anchor = await getVisibleMessageAnchor(list);
    const samples = await sampleMessageTopAcrossFrames(list, anchor.id, 24);
    expect(
      samples.every((top) => top !== null && Math.abs(top - anchor.top) < 1.5),
      JSON.stringify({ anchor, samples })
    ).toBe(true);
    expect((await getScrollMetrics(page, '.interactive-list')).distanceFromBottom).toBeGreaterThan(
      90
    );
  });

  for (const mode of ['continuous', 'toggle', 'detached'] as const) {
    const name =
      mode === 'continuous'
        ? 'keeps a twelve-edit same-file and multi-file burst painted and ordered'
        : `keeps ${mode === 'detached' ? 'a wheel-detached reader anchored' : 'bottom follow'} when toggling diffs during an edit burst`;
    test(name, async ({ page }) => {
      await page.setViewportSize({ width: 486, height: 794 });
      await page.goto(
        '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1'
      );
      const list = page.locator('.interactive-list');
      await expect(list).toBeVisible();
      await waitForAnimationFrames(page, 12);
      if (mode === 'detached') {
        await list.hover({ position: { x: 4, y: 120 } });
        await page.mouse.wheel(0, -180);
        await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThanOrEqual(179);
        await waitForAnimationFrames(page, 12);
      }
      const result = await runDiffEditBurst(list, mode !== 'continuous');
      await test.info().attach('rapid-diff-edit-frames', {
        body: JSON.stringify(result),
        contentType: 'application/json',
      });
      const { frames, updates } = result;
      expect(updates).toHaveLength(mode === 'continuous' ? 12 : 15);
      expect(updates.at(-1)!.at - updates[0]!.at).toBeLessThan(1000);
      expect(frames.every((frame) => frame.rows.length > 0 && !frame.duplicate)).toBe(true);
      if (mode !== 'continuous') {
        expect(frames[0]!.previews).toBeGreaterThan(0);
        expect(frames.some((frame) => frame.previews === 0)).toBe(true);
        expect(frames.at(-1)!.previews).toBeGreaterThan(0);
      }
      if (mode === 'detached') {
        // Hiding diffs can resize the clipped row. The first fully visible prompt must stay put.
        const prompt = frames[0]!.rows.find((row) => row.id.includes('-user-') && row.top >= 0)!;
        const drift = frames.filter(
          (frame) =>
            !frame.rows.some((row) => row.id === prompt.id && Math.abs(row.top - prompt.top) <= 1.5)
        );
        expect(drift.slice(0, 2), JSON.stringify(prompt)).toEqual([]);
        expect(frames.every((frame) => frame.gap > 1)).toBe(true);
        await page.mouse.wheel(0, 100_000);
      } else if (mode === 'toggle') {
        const tail = frames.filter((frame) => frame.at > updates.at(-1)!.at);
        expect(tail.at(-1)!.gap).toBeLessThanOrEqual(1);
        expect(tail.slice(1).every((frame, i) => frame.gap <= tail[i]!.gap + 1)).toBe(true);
      }
      const row = page.locator('[data-msg-id="message-diff-preview-burst"]');
      await expect(row.locator('.file-change-inline-diffs')).toHaveCount(4);
      // Equal consecutive file sets coalesce; adding a file starts the next ordered stack.
      await expect(row.locator('.file-change-inline-diffs')).toContainText([
        'burst-2',
        'burst-5',
        'burst-8',
        'burst-11',
      ]);
      await expect
        .poll(() =>
          getScrollMetrics(page, '.interactive-list').then((value) => value.distanceFromBottom)
        )
        .toBeLessThanOrEqual(1);
    });
  }

  for (const transition of ['completes', 'arrives'] as const) {
    test(`retains the same painted expanded diff when ${transition === 'completes' ? 'a second edit to the same file completes' : 'another edit to the same file arrives'}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 486, height: 794 });
      await page.goto(
        '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1'
      );
      const messageId = 'message-diff-preview-streaming-edits';
      const sendEdit = async (editIndex: number, completeEdit: boolean) => {
        await page.evaluate(
          ({ messageId: targetMessageId, editIndex: index, completed }) => {
            const sessionID = 'session-diff-preview-large-transcript';
            const harness = (
              window as typeof window & {
                __varroE2E: {
                  getSessionMessages: (id: string) => Array<{ info: Record<string, unknown> }>;
                  updateMessageInfo: (info: Record<string, unknown>) => void;
                  updateMessagePart: (part: unknown) => void;
                  updateSessionStatus: (id: string, status: { type: 'busy' }) => void;
                };
              }
            ).__varroE2E;
            const info = harness
              .getSessionMessages(sessionID)
              .find((entry) => entry.info.id === 'message-diff-preview-assistant-59')!.info;
            if (index === 0) {
              const activeInfo = {
                ...info,
                id: targetMessageId,
                finish: undefined,
                time: { created: Date.now() },
              };
              harness.updateMessageInfo(activeInfo);
              harness.updateSessionStatus(sessionID, { type: 'busy' });
              window.postMessage(
                {
                  type: 'server/event',
                  payload: {
                    type: 'message.updated',
                    properties: { info: activeInfo },
                  },
                },
                '*'
              );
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
            }
            const id = `${targetMessageId}-${index === 0 ? 'patch' : `edit-${index}`}`;
            const part = {
              id,
              sessionID,
              messageID: targetMessageId,
              type: 'tool',
              callID: `${id}-call`,
              tool: 'edit',
              state: {
                status: completed ? 'completed' : 'running',
                input: {
                  filePath: 'src/streaming-preview.css',
                  oldString: Array.from(
                    { length: 80 },
                    (_, i) => `.row-${i} { width: ${i}px; }`
                  ).join('\n'),
                  newString: Array.from(
                    { length: 80 },
                    (_, i) => `.row-${i} { width: ${i + index + 1}px; }`
                  ).join('\n'),
                },
                title: 'Edit preview',
                metadata: {},
                output: completed ? 'Updated' : undefined,
                time: completed ? { start: 2, end: 3 } : { start: 2 },
              },
            };
            harness.updateMessagePart(part);
            window.postMessage(
              {
                type: 'server/event',
                payload: {
                  type: 'message.part.updated',
                  properties: { part },
                },
              },
              '*'
            );
          },
          { messageId, editIndex, completed: completeEdit }
        );
      };
      await sendEdit(0, true);
      await sendEdit(1, false);
      await page.locator(`[data-msg-id="${messageId}"] .diff-view-toggle`).first().click();
      const overlay = page.locator('.diff-view-overlay');
      await expect(overlay).toBeVisible();
      await overlay.evaluate(async (element) => {
        await Promise.all(
          element.getAnimations({ subtree: true }).map((animation) => animation.finished)
        );
      });
      const lines = overlay.locator('.diff-view-overlay-lines');
      await lines.hover();
      await page.mouse.wheel(0, 240);
      await expect.poll(() => lines.evaluate((element) => element.scrollTop)).toBeGreaterThan(100);
      await waitForAnimationFrames(page, 6);

      const observation = await overlay.evaluateHandle((element) => {
        const viewport = element.querySelector<HTMLElement>('.diff-view-overlay-lines')!;
        const before = { top: element.getBoundingClientRect().top, scrollTop: viewport.scrollTop };
        const samples: Array<{
          same: boolean;
          connected: boolean;
          opacity: string;
          visible: boolean;
          top: number;
          scrollTop: number;
        }> = [];
        let removed = false;
        let animations = 0;
        let frame = 0;
        const observer = new MutationObserver((records) => {
          removed ||= records.some((record) =>
            Array.from(record.removedNodes).some(
              (node) => node === element || node.contains(element)
            )
          );
        });
        observer.observe(document.body, { childList: true, subtree: true });
        const onAnimation = (event: AnimationEvent) => {
          if (event.target instanceof Element && event.target.closest('.diff-view-overlay'))
            animations += 1;
        };
        document.addEventListener('animationstart', onAnimation, true);
        const sample = () => {
          samples.push({
            same: document.querySelector('.diff-view-overlay') === element,
            connected: element.isConnected,
            opacity: getComputedStyle(element).opacity,
            visible:
              getComputedStyle(element).visibility === 'visible' &&
              element.getBoundingClientRect().height > 0,
            top: element.getBoundingClientRect().top,
            scrollTop: viewport.scrollTop,
          });
          frame = requestAnimationFrame(sample);
        };
        sample();
        return {
          finish: () => {
            cancelAnimationFrame(frame);
            observer.disconnect();
            document.removeEventListener('animationstart', onAnimation, true);
            return {
              before,
              samples,
              removed,
              animations,
            };
          },
        };
      });
      if (transition === 'arrives') await sendEdit(2, false);
      await sendEdit(1, true);
      await waitForAnimationFrames(page, 20);
      const result = await observation.evaluate((tracker) => tracker.finish());
      await observation.dispose();
      await test.info().attach('portal-continuity', {
        body: JSON.stringify(result),
        contentType: 'application/json',
      });
      expect(result.removed, JSON.stringify(result)).toBe(false);
      expect(result.samples.length).toBeGreaterThan(10);
      expect(
        result.samples.every(
          (sample) =>
            sample.same &&
            sample.connected &&
            sample.visible &&
            sample.opacity === '1' &&
            Math.abs(sample.top - result.before.top) < 1 &&
            Math.abs(sample.scrollTop - result.before.scrollTop) < 1
        ),
        JSON.stringify(result)
      ).toBe(true);
      expect(result.animations).toBe(0);
      await page.getByRole('button', { name: 'Close expanded diff' }).click();
      await expect(page.locator(`[data-msg-id="${messageId}"] .diff-view-file`)).toHaveCount(1);
      await expect(
        page.locator(`[data-msg-id="${messageId}"] .diff-view-file`).last()
      ).toContainText(`width: ${transition === 'arrives' ? 3 : 2}px`);
    });
  }

  test('keeps a detached row anchored and its diff visible when the active turn completes', async ({
    page,
  }) => {
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&activeTurnCollapse=1&expandedActivity=1'
    );
    const list = page.locator('.interactive-list');
    const editMessageId = 'message-diff-preview-assistant-59';
    const anchorMessageId = 'message-diff-preview-active-step-5';
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect(page.locator(`[data-msg-id="${editMessageId}"] .diff-view-file`)).toBeVisible();
    expect(
      await page.locator(`[data-msg-id="${editMessageId}"]`).evaluate((row) => {
        return getComputedStyle(row).contain;
      })
    ).toBe('layout style');
    expect(
      await page
        .locator(`[data-msg-id="${editMessageId}"] .diff-view-lines-content`)
        .evaluate((element) => getComputedStyle(element).willChange)
    ).toContain('contents');
    const anchorRow = page.locator(`[data-msg-id="${anchorMessageId}"]`);
    await anchorRow.scrollIntoViewIfNeeded();
    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
      element.scrollTop = Math.max(0, element.scrollTop - 120);
      element.dispatchEvent(new Event('scroll'));
    });
    await page.waitForTimeout(300);
    await waitForAnimationFrames(page, 4);
    const before = await getVisibleMessageAnchor(list, anchorMessageId);
    const beforeMetrics = await getScrollMetrics(page, '.interactive-list');
    expect(beforeMetrics.distanceFromBottom).toBeGreaterThan(100);

    await page.evaluate(() => {
      const sessionId = 'session-diff-preview-large-transcript';
      const finalMessageId = 'message-diff-preview-active-step-7';
      const harnessWindow = window as typeof window & {
        __varroE2E?: {
          getSessionMessages?: (id: string) => Array<{ info: Record<string, unknown> }>;
          updateMessageInfo?: (info: Record<string, unknown>) => void;
          updateSessionStatus?: (id: string, status: { type: 'idle' }) => void;
        };
      };
      const info = harnessWindow.__varroE2E
        ?.getSessionMessages?.(sessionId)
        .find((message) => message.info.id === finalMessageId)?.info;
      if (!info) throw new Error('Active turn final assistant is missing');
      info.time = { ...(info.time as Record<string, unknown>), completed: Date.now() };
      harnessWindow.__varroE2E?.updateMessageInfo?.(info);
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

    const samples = await sampleMessageTopAcrossFrames(list, before.id, 10);
    expect(
      samples.every((top) => top !== null && Math.abs(top - before.top) < 1.5),
      JSON.stringify({ before, beforeMetrics, samples })
    ).toBe(true);
    expect(await list.locator('[data-msg-id]').count()).toBeLessThan(50);

    await scrollToBottom(list);
    await waitForAnimationFrames(page, 4);
    const summary = page.locator(`[data-msg-id="${editMessageId}"] .assistant-activity-summary`);
    await expect(page.locator(`[data-msg-id="${editMessageId}"] .diff-view-file`)).toBeVisible();
    expect((await getScrollMetrics(page, '.interactive-list')).distanceFromBottom).toBeLessThan(3);
    expect(await list.locator('[data-msg-id]').count()).toBeLessThan(50);

    const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
    await composer.fill('Make one more change');
    await page.getByLabel('Send (Enter)').click();

    await expect(page.locator('.chat-turn-user').last()).toContainText('Make one more change');
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(15);
    await expect(summary).toContainText('Explored: 1 file');
    await expect(summary).not.toContainText('edit');
    await expect(page.locator(`[data-msg-id="${editMessageId}"] .diff-view-file`)).toBeVisible();
  });

  test('centers the expanded diff without blocking the composer', async ({ page }) => {
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1'
    );
    const messageId = 'message-diff-preview-assistant-59';
    await updateExpandableDiffPreview(page, messageId);

    await page
      .locator(`[data-msg-id="${messageId}"] .diff-view-toggle`)
      .evaluate((button) => (button as HTMLButtonElement).click());

    const overlay = page.locator('.diff-view-overlay');
    await expect(overlay).toBeVisible();

    const layout = await overlay.evaluate((element) => {
      const overlayRect = element.getBoundingClientRect();
      const panelRect = element
        .querySelector<HTMLElement>('.diff-view-overlay-panel')!
        .getBoundingClientRect();
      const composerRect = document
        .querySelector<HTMLElement>('.chat-input-container')!
        .getBoundingClientRect();
      const list = element
        .closest<HTMLElement>('.interactive-list-shell')
        ?.querySelector<HTMLElement>(':scope > .interactive-list');

      return {
        centerDelta:
          panelRect.top + panelRect.height / 2 - (overlayRect.top + overlayRect.height / 2),
        leftEdgeDelta: panelRect.left - composerRect.left,
        rightEdgeDelta: panelRect.right - composerRect.right,
        listFilter: list ? getComputedStyle(list).filter : '',
        listOpacity: list ? getComputedStyle(list).opacity : '',
      };
    });

    expect(Math.abs(layout.centerDelta)).toBeLessThan(1);
    expect(Math.abs(layout.leftEdgeDelta)).toBeLessThan(1);
    expect(Math.abs(layout.rightEdgeDelta)).toBeLessThan(1);
    expect(layout.listFilter).toBe('blur(40px)');
    expect(layout.listOpacity).toBe('0.1');
    await expect(overlay.locator('.diff-view-overlay-title .diff-view-icon')).toBeVisible();

    const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
    await composer.click();
    await composer.fill('Continue while reviewing this diff');
    await expect(composer).toBeFocused();
    await expect(composer).toHaveText('Continue while reviewing this diff');
    await expect(overlay).toBeVisible();

    const overlayFilename = overlay.locator('.diff-view-overlay-filename');
    await overlayFilename.click();
    await expect(overlay).toBeVisible();

    const headerGap = await overlay.locator('.diff-view-overlay-header').evaluate((header) => {
      const filenameRect = header
        .querySelector<HTMLElement>('.diff-view-overlay-filename')!
        .getBoundingClientRect();
      const statsRect = header
        .querySelector<HTMLElement>('.diff-view-stats')!
        .getBoundingClientRect();
      return {
        x: (filenameRect.right + statsRect.left) / 2,
        y: filenameRect.top + filenameRect.height / 2,
        width: statsRect.left - filenameRect.right,
      };
    });
    expect(headerGap.width).toBeGreaterThan(20);
    await page.mouse.click(headerGap.x, headerGap.y);
    await expect(overlay).toHaveCount(0);
    await expect(page.locator('.interactive-list')).toHaveCSS('filter', 'none');

    await page
      .locator(`[data-msg-id="${messageId}"] .diff-view-toggle`)
      .evaluate((button) => (button as HTMLButtonElement).click());
    await expect(overlay).toBeVisible();
    await overlay.click({ position: { x: 2, y: 2 } });
    await expect(overlay).toHaveCount(0);
    await expect(page.locator('.interactive-list')).toHaveCSS('opacity', '1');
  });

  test('keeps visible content anchored while diff previews resize asynchronously', async ({
    page,
  }) => {
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1'
    );
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();

    await expect
      .poll(() => list.evaluate((element) => element.querySelectorAll('[data-msg-id]').length))
      .toBeLessThan(50);

    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true }));
      element.scrollTop = Math.floor((element.scrollHeight - element.clientHeight) * 0.55);
      element.dispatchEvent(new Event('scroll'));
    });
    await waitForAnimationFrames(page, 4);

    const before = await list.evaluate((element) => {
      const containerRect = element.getBoundingClientRect();
      const rows = [...element.querySelectorAll<HTMLElement>('[data-msg-id]')];
      const firstVisible = rows.find((row) => {
        const rect = row.getBoundingClientRect();
        return rect.bottom > containerRect.top && rect.top < containerRect.bottom;
      });
      const diffRowsAbove = rows.filter((row) => {
        const rect = row.getBoundingClientRect();
        return row.querySelector('.diff-view-widget') && rect.bottom <= containerRect.top;
      });
      const target = diffRowsAbove.at(-1);
      element.dataset.maxRenderedMessageRows = String(rows.length);
      const rowObserver = new MutationObserver((records) => {
        const addedRows = records.reduce((count, record) => {
          for (const node of record.addedNodes) {
            if (!(node instanceof Element)) continue;
            count += node.matches('[data-msg-id]') ? 1 : 0;
            count += node.querySelectorAll('[data-msg-id]').length;
          }
          return count;
        }, 0);
        element.dataset.maxRenderedMessageRows = String(
          Math.max(
            Number(element.dataset.maxRenderedMessageRows ?? 0),
            element.querySelectorAll('[data-msg-id]').length,
            addedRows
          )
        );
      });
      rowObserver.observe(element, { childList: true, subtree: true });

      return {
        anchorId: firstVisible?.dataset.msgId ?? '',
        anchorTop: firstVisible ? firstVisible.getBoundingClientRect().top - containerRect.top : 0,
        targetId: target?.dataset.msgId ?? '',
      };
    });

    expect(before.anchorId).not.toBe('');
    expect(before.targetId).not.toBe('');

    await list.dispatchEvent('wheel', { deltaY: -1 });
    await updateDiffPreview(page, before.targetId, 20);
    await expect(page.locator(`[data-msg-id="${before.targetId}"] .diff-view-file`)).toHaveCount(
      20
    );
    await waitForAnimationFrames(page, 4);

    const mountedResizeSamples = await sampleMessageTopAcrossFrames(list, before.anchorId, 4);
    expect(
      mountedResizeSamples.every((top) => top !== null && Math.abs(top - before.anchorTop) < 1.5),
      JSON.stringify({ before, mountedResizeSamples })
    ).toBe(true);

    const beforeOffscreenUpdate = {
      id: before.anchorId,
      top: mountedResizeSamples.at(-1)!,
    };
    await expect(page.locator('[data-msg-id="message-diff-preview-assistant-0"]')).toHaveCount(0);
    await list.dispatchEvent('wheel', { deltaY: -1 });
    await updateDiffPreview(page, 'message-diff-preview-assistant-0', 24);
    await waitForAnimationFrames(page, 4);

    const offscreenUpdateSamples = await sampleMessageTopAcrossFrames(
      list,
      beforeOffscreenUpdate.id,
      4
    );
    expect(
      offscreenUpdateSamples.every(
        (top) => top !== null && Math.abs(top - beforeOffscreenUpdate.top!) < 1.5
      ),
      JSON.stringify({ beforeOffscreenUpdate, offscreenUpdateSamples })
    ).toBe(true);
    expect(
      await list.evaluate((element) => Number(element.dataset.maxRenderedMessageRows ?? 0))
    ).toBeLessThan(50);
  });

  test('aligns the first changed diff row with the top of the preview', async ({ page }) => {
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1'
    );
    await expect(page.locator('.interactive-list')).toBeVisible();

    const messageId = 'message-diff-preview-assistant-59';
    await updateDiffPreviewWithPatch(
      page,
      messageId,
      [
        '*** Begin Patch',
        '*** Update File: src/aligned-report.ts',
        '@@ -10,7 +10,8 @@',
        ' context 1',
        ' context 2',
        ' context 3',
        ' context 4',
        ' context 5',
        ' context 6',
        ' context 7',
        '+changed row',
        '*** End Patch',
      ].join('\n')
    );

    const preview = page.locator(`[data-msg-id="${messageId}"] .diff-view-lines`);
    const firstChange = preview.locator('.diff-view-line-addition').first();
    await expect(firstChange).toContainText('changed row');

    const topOffset = await firstChange.evaluate((row) => {
      const viewport = row.closest<HTMLElement>('.diff-view-lines')!;
      return row.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    });
    expect(topOffset).toBeGreaterThanOrEqual(0);
    expect(topOffset).toBeLessThan(2);
  });

  test('opens the diff dialog without obscuring horizontal scrolling', async ({ page }) => {
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1'
    );
    await expect(page.locator('.interactive-list')).toBeVisible();

    const messageId = 'message-diff-preview-assistant-59';
    await updateDiffPreviewWithPatch(page, messageId, makeWideDiffPatch(8));

    const preview = page.locator(`[data-msg-id="${messageId}"] .diff-view-lines`);
    const toggle = page.locator(`[data-msg-id="${messageId}"] .diff-view-toggle`);
    await expect(preview).toHaveAttribute('aria-label', 'Changes in src/wide-report.ts');
    await expect(toggle).toHaveAttribute('title', 'Expand diff preview');

    const dimensions = await preview.evaluate((viewport) => {
      const viewportRect = viewport.getBoundingClientRect();
      const shell = viewport.closest<HTMLElement>('.diff-view-lines-shell')!;
      const rows = Array.from(viewport.querySelectorAll<HTMLElement>('.diff-view-line'));
      const visibleRows = rows.filter((row) => {
        const rect = row.getBoundingClientRect();
        return rect.top < viewportRect.bottom && rect.bottom > viewportRect.top;
      });
      const toggleButton = shell
        .closest<HTMLElement>('.diff-view-file')!
        .querySelector<HTMLElement>('.diff-view-toggle')!;
      const fadeHeight = Number.parseFloat(getComputedStyle(shell, '::after').height);

      return {
        clientHeight: viewport.clientHeight,
        fadeHeight,
        hasHorizontalScrollbar: !!shell.querySelector('.diff-view-scrollbar-horizontal'),
        rowHeight: rows[0]!.getBoundingClientRect().height,
        shellHeight: shell.getBoundingClientRect().height,
        toggleInHeader: toggleButton.parentElement?.classList.contains('diff-view-item-expandable'),
        visibleRowCount: visibleRows.length,
      };
    });

    expect(dimensions.visibleRowCount).toBe(6);
    expect(dimensions.clientHeight).toBeCloseTo(dimensions.rowHeight * 6, 0);
    expect(dimensions.hasHorizontalScrollbar).toBe(false);
    expect(dimensions.shellHeight).toBeCloseTo(dimensions.rowHeight * 6 + 1, 3);
    expect(dimensions.fadeHeight).toBeCloseTo(dimensions.rowHeight / 2, 0);
    expect(dimensions.toggleInHeader).toBe(true);

    await expect
      .poll(() => toggle.evaluate((button) => getComputedStyle(button).opacity))
      .toBe('0.35');

    const header = page.locator(`[data-msg-id="${messageId}"] .diff-view-item`);
    // Wait for layout stability so bottom-follow cannot move the header away from the pointer.
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    await header.hover({ position: { x: 4, y: 4 } });
    await expect
      .poll(() => toggle.evaluate((button) => getComputedStyle(button).opacity))
      .toBe('0.7');

    await toggle.hover();
    await expect
      .poll(() => toggle.evaluate((button) => getComputedStyle(button).opacity))
      .toBe('1');
    const headerTopBeforeExpansion = await header.evaluate(
      (element) => element.getBoundingClientRect().top
    );
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await waitForAnimationFrames(page, 4);
    const headerTopAfterExpansion = await header.evaluate(
      (element) => element.getBoundingClientRect().top
    );
    expect(Math.abs(headerTopAfterExpansion - headerTopBeforeExpansion)).toBeLessThan(2);

    const expandedPreview = page.locator('.diff-view-overlay-lines');
    await expect(expandedPreview).toBeVisible();
    const expandedLayout = await expandedPreview.evaluate((viewport) => {
      viewport.scrollLeft = viewport.scrollWidth;
      return {
        clientWidth: viewport.clientWidth,
        overflowX: getComputedStyle(viewport).overflowX,
        scrollLeft: viewport.scrollLeft,
        scrollWidth: viewport.scrollWidth,
      };
    });

    expect(expandedLayout.scrollWidth).toBeGreaterThan(expandedLayout.clientWidth);
    expect(expandedLayout.scrollLeft).toBeGreaterThan(0);
    expect(expandedLayout.overflowX).toBe('auto');

    await page.waitForTimeout(300);
    const list = page.locator('.interactive-list');
    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true }));
      element.scrollTop = Math.max(0, element.scrollHeight - element.clientHeight - 400);
      element.dispatchEvent(new Event('scroll'));
    });
    await waitForAnimationFrames(page, 3);
    const expandedOverlayAnchor = await getVisibleMessageAnchor(list);
    expect((await getScrollMetrics(page, '.interactive-list')).distanceFromBottom).toBeGreaterThan(
      200
    );

    await updateDiffPreviewWithPatch(page, messageId, makeWideDiffPatch(30));
    const expandedOverlaySamples = await sampleMessageTopAcrossFrames(
      list,
      expandedOverlayAnchor.id,
      4
    );

    const expandedMetrics = await getScrollMetrics(page, '.interactive-list');
    expect(
      expandedOverlaySamples.every(
        (top) => top !== null && Math.abs(top - expandedOverlayAnchor.top) < 1.5
      ),
      JSON.stringify({ expandedOverlayAnchor, expandedOverlaySamples })
    ).toBe(true);
    expect(expandedMetrics.distanceFromBottom).toBeGreaterThan(200);
    await expect(page.locator('.jump-to-latest-button')).toHaveCount(0);

    await page.locator('.diff-view-overlay-close').click();
    await expect(page.locator('.diff-view-overlay')).toHaveCount(0);
    const jumpToLatest = page.locator('.jump-to-latest-button');
    await expect(jumpToLatest).toBeVisible();
    await jumpToLatest.click();
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(3);

    const focusPreview = page.locator(
      '[data-msg-id="message-diff-preview-assistant-58"] .diff-view-lines'
    );
    await focusPreview.focus();
    await expect(focusPreview).toBeFocused();
    await waitForAnimationFrames(page, 2);
    const focusedAnchor = await getVisibleMessageAnchor(list);

    await updateDiffPreview(page, messageId, 12);
    const focusedSamples = await sampleMessageTopAcrossFrames(list, focusedAnchor.id, 4);

    const focusedMetrics = await getScrollMetrics(page, '.interactive-list');
    expect(
      focusedSamples.every((top) => top !== null && Math.abs(top - focusedAnchor.top) < 1.5),
      JSON.stringify({ focusedAnchor, focusedSamples })
    ).toBe(true);
    expect(focusedMetrics.distanceFromBottom).toBeGreaterThan(200);

    await page.locator('[contenteditable="true"]').focus();
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(3);
  });

  test('keeps a focused diff header fixed when it is expanded after scrolling', async ({
    page,
  }) => {
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1'
    );
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();

    const messageId = 'message-diff-preview-assistant-30';
    await updateExpandableDiffPreview(page, messageId);
    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true }));
      element.scrollTop = Math.floor((element.scrollHeight - element.clientHeight) * 0.5);
      element.dispatchEvent(new Event('scroll'));
    });
    await waitForAnimationFrames(page, 4);

    const toggle = page.locator(`[data-msg-id="${messageId}"] .diff-view-toggle`);
    const header = page.locator(`[data-msg-id="${messageId}"] .diff-view-item`);
    await expect(toggle).toBeAttached();
    await toggle.scrollIntoViewIfNeeded();
    await toggle.focus();

    await list.evaluate((element) => {
      element.scrollTop += 100;
      element.dispatchEvent(new Event('scroll'));
    });
    await waitForAnimationFrames(page, 2);
    const headerTopBeforeExpansion = await header.evaluate((element) => {
      const scrollList = element.closest<HTMLElement>('.interactive-list')!;
      return element.getBoundingClientRect().top - scrollList.getBoundingClientRect().top;
    });

    await toggle.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await page.waitForTimeout(300);
    await waitForAnimationFrames(page, 4);

    const headerTopAfterExpansion = await header.evaluate((element) => {
      const scrollList = element.closest<HTMLElement>('.interactive-list')!;
      return element.getBoundingClientRect().top - scrollList.getBoundingClientRect().top;
    });
    expect(Math.abs(headerTopAfterExpansion - headerTopBeforeExpansion)).toBeLessThan(2);
  });

  for (const [target, distance] of [
    ['header', 0],
    ['header', 40],
    ['preview', 0],
    ['preview', 40],
  ] as const) {
    test(`keeps the reader ${distance}px above bottom when expanding the diff via its ${target} hides composer panels`, async ({
      page,
    }) => {
      await page.goto(
        '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1'
      );
      const list = page.locator('.interactive-list');
      await expect(list).toBeVisible();
      const messageId = 'message-diff-preview-assistant-59';
      await updateExpandableDiffPreview(page, messageId);
      const toggle = list.locator(`[data-msg-id="${messageId}"] .diff-view-toggle`);
      await expect(toggle).toBeVisible();
      await postWebviewMessage(page, {
        type: 'server/event',
        payload: {
          type: 'todo.updated',
          properties: {
            sessionID: 'session-diff-preview-large-transcript',
            todos: [
              { content: 'Inspect the report', status: 'completed', priority: 'high' },
              { content: 'Update the report', status: 'in_progress', priority: 'high' },
              { content: 'Check the results', status: 'pending', priority: 'medium' },
            ],
          },
        },
      });
      const todos = page.getByRole('button', { name: /Todos/i });
      await expect(todos).toBeVisible();
      if ((await todos.getAttribute('aria-expanded')) === 'false') await todos.click();
      await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);
      await waitForAnimationFrames(page, 6);
      if (distance) {
        await list.hover();
        await page.mouse.wheel(0, -distance);
        await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(20);
        await waitForAnimationFrames(page, 6);
      } else {
        // End at the limit changes the input epoch without firing a scroll event.
        await list.press('End');
      }
      const before = await getScrollMetrics(page, '.interactive-list');
      expect(Math.abs(before.distanceFromBottom - distance)).toBeLessThan(2);
      const anchor = await getVisibleMessageAnchor(list);
      const probe = await list.evaluateHandle((element, id) => {
        const samples: number[] = [];
        // Run after the list's resize correction, before paint. rAF sees the native clamp.
        const observer = new ResizeObserver(() => {
          const row = element.querySelector(`[data-msg-id="${id}"]`)!;
          samples.push(row.getBoundingClientRect().top - element.getBoundingClientRect().top);
        });
        observer.observe(element);
        observer.observe(element.querySelector('.interactive-list-track')!);
        return { observer, samples };
      }, anchor.id);
      if (target === 'preview')
        await list.locator(`[data-msg-id="${messageId}"] .diff-view-lines`).click();
      else await toggle.click();
      const close = page.getByRole('button', { name: 'Close expanded diff' });
      await expect(close).toBeVisible();
      const opened = await getScrollMetrics(page, '.interactive-list');
      expect(opened.clientHeight).toBeGreaterThan(before.clientHeight + distance);
      await close.click();
      await expect(close).toBeHidden();
      await waitForAnimationFrames(page, 6);
      const after = await getScrollMetrics(page, '.interactive-list');
      expect(after.clientHeight).toBe(before.clientHeight);
      expect(Math.abs(after.distanceFromBottom - before.distanceFromBottom)).toBeLessThan(1.5);
      // The diff deliberately disengages follow. Subsequent output must leave the reader here.
      await updateDiffPreview(page, messageId, 12);
      await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(distance + 100);
      await waitForAnimationFrames(page, 10);
      const positions = await probe.evaluate(({ observer, samples }) => {
        observer.disconnect();
        return samples;
      });
      expect(positions.length).toBeGreaterThanOrEqual(3);
      expect(
        positions.every((top) => Math.abs(top - anchor.top) < 1.5),
        JSON.stringify(positions)
      ).toBe(true);
    });
  }

  test('stops following the bottom when an expanded diff is collapsed', async ({ page }) => {
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1'
    );
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();

    const messageId = 'message-diff-preview-assistant-59';
    await updateExpandableDiffPreview(page, messageId);
    const toggle = page.locator(`[data-msg-id="${messageId}"] .diff-view-toggle`);
    await expect(toggle).toBeAttached();

    await scrollToBottom(list);
    await waitForAnimationFrames(page, 3);

    await toggle.evaluate((button) => (button as HTMLButtonElement).click());
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await waitForAnimationFrames(page, 4);
    await scrollToBottom(list);
    await waitForAnimationFrames(page, 3);

    await toggle.evaluate((button) => {
      const measure = button.getBoundingClientRect.bind(button);
      button.getBoundingClientRect = () => {
        const rect = measure();
        return button.getAttribute('aria-expanded') === 'false'
          ? new DOMRect(rect.x, rect.y - 800, rect.width, rect.height)
          : rect;
      };
    });

    const collapseDistances = await toggle.evaluate(async (button) => {
      const scrollList = button.closest<HTMLElement>('.interactive-list')!;
      const sample = () => scrollList.scrollHeight - scrollList.clientHeight - scrollList.scrollTop;
      (button as HTMLButtonElement).click();
      const distances = [sample()];
      for (let index = 0; index < 6; index += 1) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        distances.push(sample());
      }
      return distances;
    });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');

    expect(Math.max(...collapseDistances)).toBeLessThan(3);

    await page.waitForTimeout(300);
    const detachedAnchor = await getVisibleMessageAnchor(list);
    await updateDiffPreview(page, messageId, 12);
    const detachedSamples = await sampleMessageTopAcrossFrames(list, detachedAnchor.id, 4);

    const detachedMetrics = await getScrollMetrics(page, '.interactive-list');
    expect(
      detachedSamples.every((top) => top !== null && Math.abs(top - detachedAnchor.top) < 1.5),
      JSON.stringify({ detachedAnchor, detachedSamples })
    ).toBe(true);
    expect(detachedMetrics.distanceFromBottom).toBeGreaterThan(200);
  });

  test('does not reattach to bottom after a zero-delta layout scroll event', async ({ page }) => {
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1'
    );
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();

    await expect(page.locator('[data-msg-id="message-diff-preview-assistant-59"]')).toBeAttached();
    await expect
      .poll(() =>
        getScrollMetrics(page, '.interactive-list').then(
          (metrics) => metrics.scrollHeight - metrics.clientHeight
        )
      )
      .toBeGreaterThan(1_000);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(3);

    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -8, bubbles: true }));
      element.scrollTop = Math.max(0, element.scrollTop - 8);
    });
    await waitForAnimationFrames(page, 3);

    const detachedDistance = (await getScrollMetrics(page, '.interactive-list')).distanceFromBottom;
    expect(detachedDistance).toBeGreaterThan(3);
    expect(detachedDistance).toBeLessThan(15);

    await list.evaluate((element) => {
      element.dispatchEvent(new Event('scroll'));
    });
    await waitForAnimationFrames(page, 3);

    const afterDistance = (await getScrollMetrics(page, '.interactive-list')).distanceFromBottom;
    expect(afterDistance).toBeGreaterThan(3);
    expect(afterDistance).toBeLessThan(15);
  });

  test('never resumes bottom follow while scrolling through stale diff heights', async ({
    page,
  }) => {
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1'
    );
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();

    for (let index = 20; index < 46; index += 1) {
      await updateDiffPreview(page, `message-diff-preview-assistant-${index}`, 8);
    }
    await waitForAnimationFrames(page, 5);

    await scrollToBottom(list);
    await waitForAnimationFrames(page, 3);

    const box = await list.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);

    const distances: number[] = [];
    for (let index = 0; index < 36; index += 1) {
      await page.mouse.wheel(0, -240);
      await waitForAnimationFrames(page, 2);
      distances.push((await getScrollMetrics(page, '.interactive-list')).distanceFromBottom);
    }

    const detachedIndex = distances.findIndex((distance) => distance > 100);
    expect(detachedIndex).toBeGreaterThanOrEqual(0);
    for (const distance of distances.slice(detachedIndex)) {
      expect(distance).toBeGreaterThan(50);
    }
  });

  test('keeps the visible message anchored when older diff history loads', async ({ page }) => {
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&windowed=1&deferHistory=1&expandedActivity=1&messagePageSize=50'
    );
    const list = page.locator('.interactive-list');
    const historyBanner = page.locator('.message-history-banner');
    await expect(list).toBeVisible();
    await expect(page.locator('[data-msg-id="message-diff-preview-user-0"]')).toHaveCount(0);
    await expect(historyBanner).toBeVisible();
    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
      element.scrollTop = 0;
      element.dispatchEvent(new Event('scroll'));
    });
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

    for (let index = 36; index < 45; index += 1) {
      await updateDiffPreview(page, `message-diff-preview-assistant-${index}`, 12);
    }
    await waitForAnimationFrames(page, 4);

    await page.locator('.chat-main-column-shell').evaluate(async (shell) => {
      shell.style.maxWidth = 'none';
      for (let frame = 0; frame <= 8; frame += 1) {
        shell.style.width = `${760 - frame * 30}px`;
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
    });
    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -1000, bubbles: true }));
      element.scrollTop = 0;
      element.dispatchEvent(new Event('scroll'));
    });
    await expect(historyBanner).toHaveClass(/is-loading/);
    const anchor = await getVisibleMessageAnchor(list);
    expect(anchor.id).toBe('message-diff-preview-user-35');

    const released = await page.evaluate(() => {
      const harness = window as Window & {
        __varroE2E?: { releaseNextHistoryRequest?: () => boolean };
      };
      return harness.__varroE2E?.releaseNextHistoryRequest?.() ?? false;
    });
    expect(released).toBe(true);

    const anchorSamples = await sampleMessageTopAcrossFrames(list, anchor.id, 8);
    expect(
      anchorSamples.every((top) => top !== null && Math.abs(top - anchor.top) < 1.5),
      JSON.stringify({ anchor, anchorSamples })
    ).toBe(true);

    await expect
      .poll(() =>
        list.evaluate((element) => {
          const loadedOlderRow = element.querySelector(
            '[data-msg-id="message-diff-preview-user-10"]'
          );
          const topSpacerHeight =
            element.querySelector<HTMLElement>('.virtual-spacer-top')?.getBoundingClientRect()
              .height ?? 0;
          return !!loadedOlderRow || topSpacerHeight > 100;
        })
      )
      .toBe(true);

    const boundary = page.locator('[data-msg-id="message-diff-preview-user-35"]');
    await expect(boundary).toBeAttached();
    expect((await getScrollMetrics(page, '.interactive-list')).distanceFromBottom).toBeGreaterThan(
      100
    );
  });

  test('loads and navigates to an unloaded sticky boundary prompt after a width change', async ({
    page,
  }) => {
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&windowed=1&boundarySticky=1&expandedActivity=1&messagePageSize=50'
    );
    const list = page.locator('.interactive-list');
    const targetRow = page.locator('[data-msg-id="message-diff-preview-user-35"]');
    const targetCard = targetRow.locator('.user-message-card');
    const sticky = page.locator('.latest-user-message-sticky');
    await expect(list).toBeVisible();
    await expect(targetRow).toHaveCount(0);

    // Detach with the keyboard. An upward wheel here would load the target before the click.
    await list.press('PageUp');
    await list.evaluate((element) => {
      element.scrollTop = 80;
      element.dispatchEvent(new Event('scroll'));
    });

    await expect(sticky).toContainText('Review asynchronous report change 35.');
    await page.locator('.chat-main-column-shell').evaluate(async (shell) => {
      shell.style.maxWidth = 'none';
      for (let frame = 0; frame <= 12; frame += 1) {
        shell.style.width = `${760 - frame * 20}px`;
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
    });
    const outerScrollTop = await installOuterScrollSentinel(page);
    // Initial history is needed to discover the boundary. Hold only the subsequent
    // request so feedback can be observed while pending, after the click returns.
    await expect(targetRow).toHaveCount(0);
    await page.evaluate(() => {
      const url = new URL(location.href);
      url.searchParams.set('deferHistory', '1');
      history.replaceState(null, '', url);
    });
    await sticky.evaluate((card) => (card as HTMLElement).click());
    await expect
      .poll(() =>
        page.evaluate(() => {
          const host = window as typeof window & {
            __varroE2E: { pendingHistoryRequestCount(): number };
          };
          return host.__varroE2E.pendingHistoryRequestCount();
        })
      )
      .toBeGreaterThan(0);
    await expect(sticky.locator('.latest-user-message-sticky-spinner')).toBeVisible();
    await expect(sticky.locator('.latest-user-message-sticky-loading')).not.toContainText(
      'Loading…'
    );
    await page.evaluate(() => {
      const host = window as typeof window & { __varroE2E: { releaseHistoryRequests(): void } };
      host.__varroE2E.releaseHistoryRequests();
    });

    await expect(targetCard).toBeAttached();
    await expect
      .poll(() =>
        getStickyMessageAlignment(targetCard).then((geometry) => Math.abs(geometry.delta))
      )
      .toBeLessThanOrEqual(1);
    expect(await page.locator('#root').evaluate((root) => root.scrollTop)).toBe(outerScrollTop);
  });

  test('navigates after loading assistant-heavy paginated history', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=assistant-heavy-history&windowed=1');
    const list = page.locator('.interactive-list');
    const sticky = page.locator('.latest-user-message-sticky');
    const targetRow = page.locator('[data-msg-id="message-assistant-heavy-target"]');
    const targetCard = targetRow.locator('.user-message-card');
    await expect(list).toBeVisible();
    await expect(targetRow).toHaveCount(0);

    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
      element.scrollTop = 32;
      element.dispatchEvent(new Event('scroll'));
    });
    await expect(sticky).toContainText('Apply the needed fixes/improvements');
    const outerScrollTop = await installOuterScrollSentinel(page);
    await sticky.evaluate((card) => (card as HTMLElement).click());

    await expect(targetCard).toBeAttached();
    await page.waitForTimeout(500);
    await expect(targetCard).toBeAttached();
    await expect
      .poll(() =>
        getStickyMessageAlignment(targetCard).then((geometry) => Math.abs(geometry.delta))
      )
      .toBeLessThanOrEqual(1);
    expect(await page.locator('#root').evaluate((root) => root.scrollTop)).toBe(outerScrollTop);
  });
});

test.describe('sticky preview overlap', () => {
  test('hides immediately when next user message reaches the painted sticky overlay', async ({
    page,
  }) => {
    await page.goto('/e2e/harness/index.html?scenario=sticky-preview');
    const list = page.locator('.interactive-list');
    const sticky = page.locator('.latest-user-message-sticky');

    await list.evaluate((element) => {
      element.scrollTop = element.scrollHeight / 2;
      element.dispatchEvent(new Event('scroll'));
    });
    await waitForAnimationFrame(page);
    await expect(sticky).toBeVisible();

    const overlapDetected = await list.evaluate((element) => {
      const stickyEl = document.querySelector('.latest-user-message-sticky-overlay');
      const nextPrompt = document.querySelector(
        '[data-msg-id="message-sticky-user-2"] .user-message-card'
      );
      if (!stickyEl || !nextPrompt) return false;

      const step = 5;
      for (let i = 0; i < 600; i++) {
        element.scrollTop += step;
        element.dispatchEvent(new Event('scroll'));

        const currentStickyEl = document.querySelector('.latest-user-message-sticky-overlay');
        const currentPromptEl = document.querySelector(
          '[data-msg-id="message-sticky-user-2"] .user-message-card'
        );
        if (!currentStickyEl || !currentPromptEl) break;

        const currentStickyBottom = currentStickyEl.getBoundingClientRect().bottom;
        const currentPromptTop = currentPromptEl.getBoundingClientRect().top;
        if (currentPromptTop < currentStickyBottom) {
          return true;
        }
      }
      return false;
    });

    expect(overlapDetected).toBe(false);
  });

  test('sticky hides when scrolling back up toward its source message', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=sticky-preview');
    const list = page.locator('.interactive-list');
    const sticky = page.locator('.latest-user-message-sticky');

    await list.evaluate((element) => {
      element.scrollTop = element.scrollHeight / 2;
      element.dispatchEvent(new Event('scroll'));
    });
    await waitForAnimationFrame(page);
    await expect(sticky).toBeVisible();

    await list.evaluate((element) => {
      element.scrollTop = 0;
      element.dispatchEvent(new Event('scroll'));
    });
    await waitForAnimationFrame(page);
    await waitForAnimationFrame(page);

    await expect(sticky).not.toBeVisible();
  });
});
