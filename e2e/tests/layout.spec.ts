/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type -- Layout scenarios bridge synthetic browser messages and variant-specific message-part records through page.evaluate. */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Assertions access DOM nodes and protocol-shaped fixtures established by each controlled layout scenario. */
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import type { ExtensionMessage, ServerEvent } from '../../src/shared/protocol';
import type { MessageEntry } from '../../src/webview/types';
import {
  getE2EState,
  getListDistanceFromBottom,
  getStickyMessageAlignment,
  getVisibleMessageAnchor,
  installOuterScrollSentinel,
  postWebviewMessage,
  sampleMessageTopAcrossFrames,
  scrollToBottom,
  waitForAnimationFrames,
} from './helpers';

type StickyAppendObservation = {
  frames: number;
  sawSource: boolean;
  intrusions: Array<{
    frame: number;
    stickyId: string | null;
    sourceId: string | null;
    overlayBottom: number;
    sourceTop: number;
    sourceBottom: number;
  }>;
  done: boolean;
};

test('switches full-screen layouts without a capped or squeezed transcript frame', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 900 });
  await page.goto('/e2e/harness/index.html?scenario=large-transcript');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
  await page.evaluate(() => {
    const samples: Array<{ viewport: number; root: number; chat: number }> = [];
    (
      window as typeof window & { fullscreenLayoutSamples?: typeof samples }
    ).fullscreenLayoutSamples = samples;
    const sample = () => {
      samples.push({
        viewport: window.innerWidth,
        root: document.getElementById('root')!.getBoundingClientRect().width,
        chat: document.querySelector('.interactive-list')!.getBoundingClientRect().width,
      });
    };
    window.addEventListener('resize', sample);
    const observer = new ResizeObserver(sample);
    observer.observe(document.getElementById('root')!);
    observer.observe(document.querySelector('.interactive-list')!);
  });
  for (const width of [1670, 486, 1280, 1670, 486]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.locator('#root')).toHaveCSS('max-width', 'none');
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
    await expect(page.locator('.chat-session-sidebar')).toBeVisible({ visible: width >= 1400 });
  }
  const samples = await page.evaluate(
    () =>
      (
        window as typeof window & {
          fullscreenLayoutSamples?: Array<{ viewport: number; root: number; chat: number }>;
        }
      ).fullscreenLayoutSamples ?? []
  );
  expect(samples.length).toBeGreaterThan(5);
  expect(
    samples.every((s) => Math.abs(s.root - s.viewport) <= 1 && s.chat >= 480),
    JSON.stringify(samples)
  ).toBe(true);
});

test('chat width presets keep the header, messages and composer aligned', async ({ page }) => {
  await page.setViewportSize({ width: 1668, height: 900 });
  await page.goto('/e2e/harness/index.html?scenario=large-transcript');
  const track = page.locator('.interactive-list-track');
  const composer = page.locator('.chat-main-column-shell .interactive-input-part');
  const header = page.locator('.chat-header-chat-desktop .chat-header-inner');
  const sidebar = page.locator('.chat-session-sidebar');
  await expect(track).toHaveCSS('width', '880px');
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
  for (const [chatMaxWidth, width] of [
    ['wide', 960],
    ['narrow', 800],
    ['extraWide', 1120],
    ['standard', 880],
  ] as const) {
    await postWebviewMessage(page, {
      type: 'config/update',
      payload: {
        chatMaxWidth,
        desktopSessionPaneSide: 'right',
        defaultPermissionMode: 'default',
        chatFontSize: 13,
        chatEditorFontSize: 12,
        chatFontFamily: 'default',
      },
    });
    for (const column of [header, track, composer]) {
      await expect(column).toHaveCSS('width', `${width}px`);
      expect((await column.boundingBox())?.x).toBe((1668 - 420 - width) / 2);
    }
    await expect(sidebar).toHaveCSS('width', '420px');
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
  }
  await page.setViewportSize({ width: 486, height: 900 });
  await expect(sidebar).toBeHidden();
  const available = await page.locator('.chat-main-shell').evaluate((shell) => shell.clientWidth);
  expect(available).toBeGreaterThan(480);
  await expect(composer).toHaveCSS('width', `${available}px`);
});

test('Extra Wide leaves the turn indicators outside the answer at tight desktop widths', async ({
  page,
}) => {
  await page.addInitScript(() => {
    (window as Window & { varroInitialStateOverrides?: unknown }).varroInitialStateOverrides = {
      chatMaxWidth: 'extraWide',
      desktopSessionPaneSide: 'right',
    };
  });
  await page.setViewportSize({ width: 1132, height: 900 });
  await page.goto('/e2e/harness/index.html?scenario=sticky-preview');
  const rail = page.locator('.turn-navigation');
  await expect(rail).toBeVisible();
  for (const width of [1132, 1100, 1400, 1552, 1668]) {
    await page.setViewportSize({ width, height: 900 });
    const shell = page.locator('.chat-main-shell');
    const available = await shell.evaluate((element) => element.clientWidth);
    const track = page.locator('.interactive-list-track');
    const header = page.locator(
      '.chat-header-chat-layout:visible, .chat-header-chat-desktop:visible'
    );
    const composer = page.locator('.composer-bottom-slot .interactive-input-part');
    const bounds = (await track.boundingBox())!;
    const dots = (await rail.boundingBox())!;
    expect(bounds.x - (dots.x + dots.width)).toBeGreaterThanOrEqual(8);
    expect(bounds.width).toBe(Math.min(available - 64, 1120));
    for (const column of [header.locator('.chat-header-inner'), composer]) {
      const box = (await column.boundingBox())!;
      expect(box.x).toBeCloseTo(bounds.x, 0);
      expect(box.width).toBe(bounds.width);
    }
  }
});

test('resets padding injected by legacy webview hosts', async ({ page }) => {
  await page.setViewportSize({ width: 480, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=blank&legacy-host-padding');
  await expect(page.locator('.interactive-session')).toBeVisible();

  const layout = await page.evaluate(() => {
    const root = document.getElementById('root');
    if (!root) throw new Error('Root is missing');
    const bodyStyles = getComputedStyle(document.body);
    const rootBox = root.getBoundingClientRect();
    return {
      bodyPaddingLeft: bodyStyles.paddingLeft,
      bodyPaddingRight: bodyStyles.paddingRight,
      rootLeft: rootBox.left,
    };
  });

  expect(layout).toEqual({
    bodyPaddingLeft: '0px',
    bodyPaddingRight: '0px',
    rootLeft: 0,
  });
});

test('bounds active tools and moves completed tools into Explored without collapse animation', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=tool-cards&activeTray=1');
  const tray = page.locator('.assistant-active-activity-tray');
  await expect(tray.locator('.assistant-active-activity-item')).toHaveCount(1);
  const trayItems = tray.locator('.assistant-active-activity-items');
  await trayItems.evaluate(async (element) => {
    await Promise.all(
      [...element.querySelectorAll<HTMLElement>('.assistant-active-activity-item')].flatMap(
        (item) => item.getAnimations().map((animation) => animation.finished)
      )
    );
  });
  await expect
    .poll(() =>
      trayItems.evaluate(
        (element) => element.scrollHeight - element.clientHeight - element.scrollTop
      )
    )
    .toBeLessThanOrEqual(1);

  const trayGeometry = await trayItems.evaluate((element) => {
    const viewport = element.getBoundingClientRect();
    const visibleItems = [
      ...element.querySelectorAll<HTMLElement>('.assistant-active-activity-item'),
    ]
      .filter((item) => {
        const bounds = item.getBoundingClientRect();
        return bounds.bottom > viewport.top + 1 && bounds.top < viewport.bottom - 1;
      })
      .map((item) => item.dataset.activityPartId);
    return {
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
      itemHeight: element
        .querySelector<HTMLElement>('.assistant-active-activity-item')!
        .getBoundingClientRect().height,
      scrollbarWidth: getComputedStyle(element).scrollbarWidth,
      visibleItems,
    };
  });
  expect(trayGeometry.visibleItems).toHaveLength(1);
  expect(trayGeometry.scrollHeight).toBe(trayGeometry.clientHeight);
  expect(Math.abs(trayGeometry.clientHeight - trayGeometry.itemHeight)).toBeLessThanOrEqual(1);
  expect(trayGeometry.scrollbarWidth).toBe('none');

  const activeSpacing = await tray.evaluate((element) => {
    const summary = element.querySelector<HTMLElement>('.assistant-activity-summary')!;
    const viewport = element.querySelector<HTMLElement>('.assistant-active-activity-items')!;
    const items = [...element.querySelectorAll<HTMLElement>('.assistant-active-activity-item')];
    viewport.scrollTop = 0;
    const summaryBox = summary.getBoundingClientRect();
    const firstBoxBeforeExit = items[0]!
      .querySelector<HTMLElement>('.chat-tool-invocation-part, .chat-thinking-box')!
      .getBoundingClientRect();
    return {
      summaryToFirst: firstBoxBeforeExit.top - summaryBox.bottom,
    };
  });
  expect(activeSpacing.summaryToFirst).toBeGreaterThanOrEqual(10);
  expect(activeSpacing.summaryToFirst).toBeLessThanOrEqual(14);

  await page.goto(
    '/e2e/harness/index.html?scenario=tool-cards&activeTray=1&activeTrayCount=1&activeTrayPrefix=1'
  );
  const transitionTray = page.locator('.assistant-active-activity-tray');
  const completedItem = transitionTray.locator('[data-activity-part-id="tool-active-0"]');
  const placeholder = transitionTray.locator('.assistant-activity-summary-placeholder');
  const prefixCodeBlock = page.locator('.interactive-result-code-block');
  await expect(placeholder).toHaveText('Exploring');
  await expect(transitionTray.locator('button.assistant-activity-summary')).toHaveCount(0);
  await expect(prefixCodeBlock).toBeVisible();
  expect(
    await transitionTray.evaluate(
      (element, codeBlock) => {
        return (
          element.getBoundingClientRect().top -
          (codeBlock as HTMLElement).getBoundingClientRect().bottom
        );
      },
      await prefixCodeBlock.elementHandle()
    )
  ).toBeCloseTo(12, 0);
  await completedItem.evaluate(async (element) => {
    await Promise.all(element.getAnimations().map((animation) => animation.finished));
  });
  // Establish the pinned baseline before completing the tool. Viewport easing can
  // outlast its CSS entrance, and waiting also consumes the tool's preview deadline.
  await page.locator('.interactive-list').evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    element.dispatchEvent(new Event('scroll'));
  });
  const placeholderTop = (await placeholder.boundingBox())!.y;
  const loadingRow = page.locator('.interactive-loading-row');
  const loadingIndicator = loadingRow.locator('.loading-indicator');
  await expect(loadingIndicator).toBeHidden();
  const loadingTopBefore = await loadingRow.evaluate((element) => {
    const container = element.closest<HTMLElement>('.interactive-list')!;
    return element.getBoundingClientRect().top - container.getBoundingClientRect().top;
  });
  const transition = await completedItem.evaluate(async (element, initialLoadingTop) => {
    const harnessWindow = window as typeof window & {
      __varroE2E?: {
        getSessionMessages?: (id: string) => Array<{ parts: Array<Record<string, unknown>> }>;
        updateMessagePart?: (part: Record<string, unknown>) => void;
      };
    };
    const part = harnessWindow.__varroE2E
      ?.getSessionMessages?.('session-tool-cards')
      .flatMap((message) => message.parts)
      .find((candidate) => candidate.id === 'tool-active-0');
    if (!part) throw new Error('Active tool fixture is missing');
    const previousState = part.state as Record<string, unknown>;
    part.state = {
      status: 'completed',
      input: previousState.input,
      output: 'Found matches',
      title: 'Search 0',
      metadata: {},
      time: { start: Date.now() - 1_000, end: Date.now() },
    };
    harnessWindow.__varroE2E?.updateMessagePart?.(part);
    window.postMessage(
      {
        type: 'server/event',
        payload: { type: 'message.part.updated', properties: { part } },
      },
      '*'
    );

    const summary = document.querySelector<HTMLElement>('.assistant-activity-summary');
    if (!summary) throw new Error('Explored summary is missing while the tool exits');
    const summaryMask = document.querySelector<HTMLElement>('.assistant-active-activity-summary');
    if (!summaryMask) throw new Error('Explored transition mask is missing');
    const activityTray = element.closest<HTMLElement>('.assistant-active-activity-tray')!;
    const summaryTop = summary.getBoundingClientRect().top;
    const summaryMaskWidth = summaryMask.getBoundingClientRect().width;
    const summaryMaskBackground = getComputedStyle(summaryMask).backgroundColor;
    const trayWidth = activityTray.getBoundingClientRect().width;
    const trayGap = getComputedStyle(activityTray).rowGap;
    const samples: number[] = [];
    const summaryTops = [summaryTop];
    const getLoadingTop = () => {
      const loading = document.querySelector<HTMLElement>('.interactive-loading-row');
      const container = loading?.closest<HTMLElement>('.interactive-list');
      return loading && container
        ? loading.getBoundingClientRect().top - container.getBoundingClientRect().top
        : null;
    };
    samples.push(element.getBoundingClientRect().height);
    const loadingTops = [initialLoadingTop, getLoadingTop()].filter(
      (top): top is number => top !== null
    );
    let summaryMissingFrames = 0;
    let framesAfterRemoval = 0;
    let sawExitAnimation = false;
    for (let frame = 0; frame < 180 && framesAfterRemoval < 4; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      sawExitAnimation ||=
        element.classList.contains('is-exiting') ||
        element
          .getAnimations()
          .some(
            (animation) =>
              animation instanceof CSSAnimation &&
              animation.animationName === 'assistant-active-activity-out'
          );
      samples.push(element.isConnected ? element.getBoundingClientRect().height : 0);
      const currentSummary = document.querySelector<HTMLElement>('.assistant-activity-summary');
      if (currentSummary) summaryTops.push(currentSummary.getBoundingClientRect().top);
      else summaryMissingFrames += 1;
      const loadingTop = getLoadingTop();
      if (loadingTop !== null) loadingTops.push(loadingTop);
      if (!element.isConnected) framesAfterRemoval += 1;
    }
    return {
      heights: samples,
      itemWasRemoved: !element.isConnected,
      loadingTops,
      sawExitAnimation,
      summaryMaskBackground,
      summaryMaskWidth,
      summaryMissingFrames,
      summaryTop,
      summaryTops,
      trayGap,
      trayWidth,
    };
  }, loadingTopBefore);
  expect(transition.heights[0]).toBeGreaterThan(0);
  expect(
    transition.heights.every(
      (height, index) => index === 0 || height <= transition.heights[index - 1]! + 1
    )
  ).toBe(true);
  expect(transition.heights.at(-1)).toBeLessThan(transition.heights[0]! - 5);
  expect(transition.itemWasRemoved).toBe(true);
  await expect(loadingIndicator).toBeVisible();
  expect(transition.sawExitAnimation).toBe(false);
  expect(
    transition.heights.every(
      (height) => height === 0 || Math.abs(height - transition.heights[0]!) <= 1
    )
  ).toBe(true);
  expect(Math.abs(transition.summaryTop - placeholderTop)).toBeLessThanOrEqual(1);
  expect(transition.summaryMissingFrames).toBe(0);
  expect(
    Math.max(...transition.summaryTops) - Math.min(...transition.summaryTops),
    JSON.stringify(transition.summaryTops)
  ).toBeLessThanOrEqual(0.5);
  expect(transition.summaryMaskBackground).not.toBe('rgba(0, 0, 0, 0)');
  expect(Math.abs(transition.summaryMaskWidth - transition.trayWidth)).toBeLessThanOrEqual(1);
  expect(transition.trayGap).toBe('0px');
  expect(
    transition.loadingTops.every(
      (top, index) => index === 0 || top <= transition.loadingTops[index - 1]! + 1
    ),
    JSON.stringify({ loadingTopBefore, samples: transition.loadingTops })
  ).toBe(true);
  expect(Math.abs(transition.loadingTops[1]! - transition.loadingTops[0]!)).toBeLessThanOrEqual(
    1.5
  );
  expect(
    transition.loadingTops.filter(
      (top, index) => index > 0 && transition.loadingTops[index - 1]! - top > 1
    ).length
  ).toBeLessThanOrEqual(1);
  expect(transition.loadingTops.at(-1)).toBeLessThan(loadingTopBefore - 5);
  await expect(page.locator('.activity-exit-bottom-reserve')).toHaveCount(0);
  await expect(page.locator('.append-scroll-bottom-reserve')).toBeVisible();

  const summary = page.locator('.assistant-activity-summary');
  await expect(summary).toContainText('Explored: 1 search');
  expect(Math.abs((await summary.boundingBox())!.y - transition.summaryTop)).toBeLessThanOrEqual(1);
  const finalSummaryBox = (await summary.boundingBox())!;
  const finalLoadingBox = (await loadingRow.locator('.loading-verb').boundingBox())!;
  const settledGap = finalLoadingBox.y - (finalSummaryBox.y + finalSummaryBox.height);
  expect(settledGap).toBeGreaterThanOrEqual(10);
  expect(settledGap).toBeLessThanOrEqual(14.5);
});

test('keeps active-tray wheel input local before outer transcript movement', async ({ page }) => {
  await page.setViewportSize({ width: 480, height: 320 });
  await page.goto('/e2e/harness/index.html?scenario=tool-cards&activeTray=1');
  // An expanded item normally lifts the tray's cap and scroller; force both back so the
  // nested-scroller wheel ownership in MessageList is still exercised.
  await page.addStyleTag({
    content:
      '.assistant-active-activity-items { max-height: 40px !important; overflow-y: auto !important; }',
  });
  const list = page.locator('.interactive-list');
  const trayItems = page.locator('.assistant-active-activity-items');
  await expect(trayItems.locator('.assistant-active-activity-item')).toHaveCount(1);
  await trayItems.evaluate(async (element) => {
    await Promise.all(
      [...element.querySelectorAll<HTMLElement>('.assistant-active-activity-item')].flatMap(
        (item) => item.getAnimations().map((animation) => animation.finished)
      )
    );
  });

  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  const header = trayItems.locator('.tool-invocation-header');
  const trayTop = await trayItems.evaluate((element) => element.getBoundingClientRect().top);
  await header.click();
  await expect(header).toHaveAttribute('aria-expanded', 'true');
  await expect(trayItems.locator('.tool-invocation-detail')).toBeAttached();
  const expandedTop = await trayItems.evaluate(async (element) => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    );
    return element.getBoundingClientRect().top;
  });
  expect(Math.abs(expandedTop - trayTop)).toBeLessThanOrEqual(1);
  await trayItems.evaluate((element) => {
    // Exercise an unrelated mutation after scrolling inside the expanded item.
    element.scrollTop = element.scrollHeight;
    element.firstElementChild!.classList.add('nested-scroll-regression');
  });
  await expect
    .poll(() =>
      trayItems.evaluate(
        (element) => element.scrollHeight - element.clientHeight - element.scrollTop
      )
    )
    .toBeLessThanOrEqual(1);

  await trayItems.hover();
  const initial = await page.evaluate(() => {
    const transcript = document.querySelector<HTMLElement>('.interactive-list')!;
    const tray = document.querySelector<HTMLElement>('.assistant-active-activity-items')!;
    return {
      transcriptTop: transcript.scrollTop,
      transcriptMax: transcript.scrollHeight - transcript.clientHeight,
      trayTop: tray.scrollTop,
      trayMax: tray.scrollHeight - tray.clientHeight,
    };
  });
  expect(initial.transcriptMax).toBeGreaterThan(0);
  expect(initial.trayMax).toBeGreaterThan(0);
  expect(initial.trayTop).toBeGreaterThan(0);

  await page.mouse.wheel(0, -96);
  await expect
    .poll(() => trayItems.evaluate((element) => element.scrollTop))
    .toBeLessThan(initial.trayTop);
  expect(await list.evaluate((element) => element.scrollTop)).toBe(initial.transcriptTop);

  const trayTopAfterNestedWheel = await trayItems.evaluate((element) => element.scrollTop);
  const listBox = await list.boundingBox();
  if (!listBox) throw new Error('Transcript bounds are unavailable');
  await page.mouse.move(listBox.x + listBox.width - 3, listBox.y + listBox.height / 2);
  const outerDelta = initial.transcriptTop > 1 ? -96 : 96;
  await page.mouse.wheel(0, outerDelta);
  await expect
    .poll(() => list.evaluate((element) => element.scrollTop))
    .not.toBe(initial.transcriptTop);
  expect(await trayItems.evaluate((element) => element.scrollTop)).toBe(trayTopAfterNestedWheel);

  const outerDestination = await list.evaluate((element) => element.scrollTop);
  await page.waitForTimeout(250);
  expect(await list.evaluate((element) => element.scrollTop)).toBe(outerDestination);
});

test('shows the active tool at full opacity with a fixed gap and no entrance animation', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=tool-cards&activeTray=1&activeTrayCount=1');
  const activeTool = page.locator('.assistant-active-activity-item .chat-tool-invocation-part');
  await expect(activeTool).toBeVisible();
  const frames = await activeTool.evaluate(async (element) => {
    const item = element.closest<HTMLElement>('.assistant-active-activity-item');
    const summary = document.querySelector<HTMLElement>('.assistant-activity-summary');
    if (!item || !summary) throw new Error('Active tool geometry is missing');
    const samples: Array<{ gap: number; opacity: string; animation: string; height: number }> = [];
    for (let frame = 0; frame < 20; frame += 1) {
      const style = getComputedStyle(item);
      samples.push({
        gap: element.getBoundingClientRect().top - summary.getBoundingClientRect().bottom,
        opacity: style.opacity,
        animation: style.animationName,
        height: item.getBoundingClientRect().height,
      });
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    return samples;
  });
  for (const sample of frames) {
    expect(sample.gap).toBeCloseTo(12, 0);
    expect(sample.opacity).toBe('1');
    expect(sample.animation).toBe('none');
    expect(sample.height).toBe(frames[0]!.height);
  }
});

test('keeps a cross-message active tool adjacent to Explored after entrance', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=tool-cards');
  const summary = page.locator('.assistant-activity-summary').last();
  await expect(summary).toContainText('Explored');

  await page.evaluate(() => {
    const sessionId = 'session-tool-cards';
    const harnessWindow = window as typeof window & {
      __varroE2E?: {
        getSessionMessages?: (id: string) => Array<{ info: Record<string, unknown> }>;
        updateMessageInfo?: (info: Record<string, unknown>) => void;
        updateMessagePart?: (part: Record<string, unknown>) => void;
        updateSessionStatus?: (id: string, status: { type: 'busy' }) => void;
      };
    };
    const original = harnessWindow.__varroE2E
      ?.getSessionMessages?.(sessionId)
      .find((message) => message.info.role === 'assistant');
    if (!original) throw new Error('Cross-message activity fixture is missing');
    const info = {
      ...original.info,
      id: 'message-cross-message-active-tool',
      time: { created: Date.now() },
    };
    const part = {
      id: 'tool-cross-message-active',
      sessionID: sessionId,
      messageID: info.id,
      type: 'tool' as const,
      callID: 'tool-cross-message-active-call',
      tool: 'grep',
      state: {
        status: 'running' as const,
        input: { pattern: 'cross-message activity', path: 'src' },
        title: 'Search cross-message activity',
        time: { start: Date.now() },
      },
    };
    harnessWindow.__varroE2E?.updateMessageInfo?.(info);
    harnessWindow.__varroE2E?.updateMessagePart?.(part);
    harnessWindow.__varroE2E?.updateSessionStatus?.(sessionId, { type: 'busy' });
    for (const [type, properties] of [
      ['message.updated', { info }],
      ['message.part.updated', { part }],
      ['session.status', { sessionID: sessionId, status: { type: 'busy' } }],
    ] as const) {
      window.postMessage({ type: 'server/event', payload: { type, properties } }, '*');
    }
  });

  const row = page.locator('[data-msg-id="message-cross-message-active-tool"]');
  const tray = row.locator('.assistant-active-activity-tray');
  const activeTool = tray.locator('.chat-tool-invocation-part');
  await expect(activeTool).toBeVisible();
  await expect(row).not.toHaveClass(/interactive-item-entering/);
  await expect(tray).not.toHaveClass(/has-active-summary/);
  await expect(row.locator('.assistant-activity-summary')).toHaveCount(0);

  const geometry = await activeTool.evaluate(
    async (element, summaryElement) => {
      const rowElement = element.closest<HTMLElement>('.interactive-item-container');
      const shell = element.closest<HTMLElement>('.assistant-turn-content');
      const trayElement = element.closest<HTMLElement>('.assistant-active-activity-tray');
      if (!summaryElement || !rowElement || !shell || !trayElement) {
        throw new Error('Cross-message activity geometry is missing');
      }
      const entranceAnimationNames = new Set([
        'streamed-message-row-in',
        'assistant-active-activity-in',
        'assistant-active-activity-row-in',
        'assistant-active-activity-shell-in',
      ]);
      await Promise.allSettled(
        rowElement
          .getAnimations({ subtree: true })
          .filter(
            (animation): animation is CSSAnimation =>
              animation instanceof CSSAnimation &&
              entranceAnimationNames.has(animation.animationName)
          )
          .map((animation) => animation.finished)
      );
      if (!element.isConnected) throw new Error('Cross-message active tool was removed');
      const summaryRow = (summaryElement as HTMLElement).closest<HTMLElement>(
        '.interactive-item-container'
      );
      return {
        gap:
          element.getBoundingClientRect().top -
          (summaryElement as HTMLElement).getBoundingClientRect().bottom,
        sourceRowCorrection: Number.parseFloat(
          summaryRow?.style.getPropertyValue('--interactive-item-block-correction') || '0'
        ),
        trayIsOnlyChild: trayElement.parentElement?.children.length === 1,
      };
    },
    await summary.elementHandle()
  );

  expect(geometry.trayIsOnlyChild).toBe(true);
  expect(geometry.sourceRowCorrection).toBeGreaterThanOrEqual(0);
  expect(geometry.sourceRowCorrection).toBeLessThan(1);
  expect(geometry.gap - geometry.sourceRowCorrection).toBeCloseTo(12, 0);
});

test('keeps streamed response text fixed when it follows Explored', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=tool-cards');
  const summary = page.locator('.assistant-activity-summary').first();
  await expect(summary).toContainText('Explored');
  await page.addStyleTag({
    content: '.assistant-activity-group-settling { animation: none !important; }',
  });
  const appendedInfo = await page.evaluate(() => {
    const harnessWindow = window as typeof window & {
      __varroE2E?: {
        getSessionMessages?: (id: string) => Array<{ info: Record<string, unknown> }>;
        updateMessageInfo?: (info: Record<string, unknown>) => void;
        updateMessagePart?: (part: Record<string, unknown>) => void;
      };
    };
    const original = harnessWindow.__varroE2E
      ?.getSessionMessages?.('session-tool-cards')
      .find((message) => message.info.role === 'assistant');
    if (!original) throw new Error('Tool-card assistant fixture is missing');
    const info = {
      ...original.info,
      id: 'message-streamed-after-explored',
      time: { created: Date.now() },
    };
    const part = {
      id: 'text-streamed-after-explored',
      sessionID: 'session-tool-cards',
      messageID: info.id,
      type: 'text',
      text: '',
    };
    const streamedText = 'Streamed response after Explored.';
    harnessWindow.__varroE2E?.updateMessageInfo?.(info);
    harnessWindow.__varroE2E?.updateMessagePart?.(part);
    window.postMessage(
      { type: 'server/event', payload: { type: 'message.updated', properties: { info } } },
      '*'
    );
    window.postMessage(
      { type: 'server/event', payload: { type: 'message.part.updated', properties: { part } } },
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
            delta: streamedText,
          },
        },
      },
      '*'
    );
    harnessWindow.__varroE2E?.updateMessagePart?.({ ...part, text: streamedText });
    return info;
  });

  const response = page.getByText('Streamed response after Explored.', { exact: true });
  await expect(response).toBeVisible();
  const row = page.locator('[data-msg-id="message-streamed-after-explored"]');
  await expect(row).not.toHaveClass(/interactive-item-render-empty/);
  const samples = await response.evaluate(async (element, info) => {
    if (!element.closest('.interactive-item-container')) {
      throw new Error('Streamed response row is missing');
    }
    const measure = () => {
      const currentRow = document.querySelector<HTMLElement>(
        '[data-msg-id="message-streamed-after-explored"]'
      );
      const currentSummary = [
        ...document.querySelectorAll<HTMLElement>('.assistant-activity-summary'),
      ].at(-1);
      if (!currentRow || !currentSummary) throw new Error('Streamed response geometry is missing');
      const current = currentRow.querySelector<HTMLElement>('.rendered-markdown p');
      if (!current) throw new Error('Streamed response content is missing');
      const box = current.getBoundingClientRect();
      const sourceRowCorrection = Number.parseFloat(
        currentSummary
          .closest<HTMLElement>('.interactive-item-container')
          ?.style.getPropertyValue('--interactive-item-block-correction') || '0'
      );
      return {
        top: box.top,
        gap: box.top - currentSummary.getBoundingClientRect().bottom - sourceRowCorrection,
      };
    };
    const collectedSamples = [measure()];
    const part = {
      id: 'text-streamed-after-explored-followup',
      sessionID: 'session-tool-cards',
      messageID: info.id,
      type: 'text',
      text: '',
    };
    const streamedText = 'Following streamed block.';
    const harnessWindow = window as typeof window & {
      __varroE2E?: { updateMessagePart?: (part: Record<string, unknown>) => void };
    };
    harnessWindow.__varroE2E?.updateMessagePart?.(part);
    window.postMessage(
      { type: 'server/event', payload: { type: 'message.part.updated', properties: { part } } },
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
            delta: streamedText,
          },
        },
      },
      '*'
    );
    harnessWindow.__varroE2E?.updateMessagePart?.({ ...part, text: streamedText });
    for (let frame = 0; frame < 30; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      collectedSamples.push(measure());
    }
    return collectedSamples;
  }, appendedInfo);

  const tops = samples.map((sample) => sample.top);
  const gaps = samples.map((sample) => sample.gap);
  expect(Math.max(...tops) - Math.min(...tops), JSON.stringify(samples)).toBeLessThanOrEqual(0.5);
  expect(Math.max(...gaps) - Math.min(...gaps), JSON.stringify(samples)).toBeLessThanOrEqual(0.5);
  for (const gap of gaps) expect(gap).toBeCloseTo(12, 0);
});

test('keeps queued sibling tools hidden while the visible tool is expanded or collapsed', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=tool-cards&activeTray=1&activeTrayCount=3');
  const items = page.locator('.assistant-active-activity-item');
  await expect(items).toHaveCount(1);
  const firstItem = items.first();
  const firstHeader = firstItem.locator('.tool-invocation-header');
  await firstHeader.click();
  await expect(firstItem.locator('.tool-invocation-chevron')).toHaveClass(/expanded/);

  const visiblePartIds = () =>
    items.evaluateAll((elements) =>
      elements
        .filter((element) => element.getClientRects().length > 0)
        .map((element) => element.getAttribute('data-activity-part-id'))
    );
  await expect.poll(visiblePartIds).toEqual(['tool-active-0']);

  await firstHeader.click();
  await expect(firstItem.locator('.tool-invocation-chevron')).not.toHaveClass(/expanded/);
  await expect.poll(visiblePartIds).toEqual(['tool-active-0']);
});

for (const delayedDelivery of [false, true]) {
  test(`keeps active tools outside an expanded Explored group${delayedDelivery ? ' with delayed event delivery' : ''}`, async ({
    page,
  }) => {
    if (delayedDelivery) {
      await page.route('**/__delayed_tool_delivery', async (route) => {
        // Real delivery can lag independently of the paused application clock.
        await new Promise((resolve) => setTimeout(resolve, 300));
        await route.fulfill({ body: '' });
      });
      await page.addInitScript(() => {
        let delayed = false;
        window.addEventListener(
          'message',
          (event: MessageEvent<ExtensionMessage>) => {
            const message = event.data;
            if (
              delayed ||
              message?.type !== 'server/event' ||
              message.payload.type !== 'message.part.updated' ||
              message.payload.properties?.part.id !== 'tool-expanded-running'
            )
              return;
            delayed = true;
            event.stopImmediatePropagation();
            void fetch('/__delayed_tool_delivery').then(() => window.postMessage(message, '*'));
          },
          true
        );
      });
    }
    await page.clock.install();
    await page.clock.pauseAt(new Date('2030-01-01T00:00:00Z'));
    await page.goto('/e2e/harness/index.html?scenario=tool-cards&compactToolOutput=1');
    const summaries = page.locator('.assistant-activity-summary');
    // Initial positioning needs animation frames before it reveals hydrated history.
    await expect(summaries.last()).toBeAttached();
    await page.clock.runFor(200);
    await expect(summaries.last()).toBeVisible();
    await page.evaluate(() => {
      const sessionId = 'session-tool-cards';
      const harnessWindow = window as typeof window & {
        __varroE2E?: {
          getSessionMessages?: (id: string) => Array<{ info: Record<string, unknown> }>;
          updateMessageInfo?: (info: Record<string, unknown>) => void;
          updateSessionStatus?: (id: string, status: { type: 'busy' }) => void;
        };
      };
      const assistant = harnessWindow.__varroE2E
        ?.getSessionMessages?.(sessionId)
        .find((message) => message.info.id === 'message-tool-cards-assistant');
      if (!assistant) throw new Error('Expanded activity fixture is missing');
      const info = { ...assistant.info, time: { created: Date.now() } };
      harnessWindow.__varroE2E?.updateMessageInfo?.(info);
      harnessWindow.__varroE2E?.updateSessionStatus?.(sessionId, { type: 'busy' });
      for (const [type, properties] of [
        ['message.updated', { info }],
        ['session.status', { sessionID: sessionId, status: { type: 'busy' } }],
      ] as const) {
        window.postMessage({ type: 'server/event', payload: { type, properties } }, '*');
      }
    });

    await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
    await expect(summaries).toHaveCount(2);
    const summary = summaries.last();
    await summary.click();
    await expect(summary).toHaveAttribute('aria-expanded', 'true');
    const details = page.locator('.assistant-activity-detail');
    const initialDetailCount = await details.count();
    const initialSummary = await summary.textContent();

    await page.evaluate(() => {
      const sessionId = 'session-tool-cards';
      const messageId = 'message-tool-cards-assistant';
      const harnessWindow = window as typeof window & {
        __varroE2E?: {
          updateMessagePart?: (part: Record<string, unknown>) => void;
        };
      };
      const part = {
        id: 'tool-expanded-running',
        sessionID: sessionId,
        messageID: messageId,
        type: 'tool' as const,
        callID: 'tool-expanded-running-call',
        tool: 'grep',
        state: {
          status: 'running' as const,
          input: { pattern: 'expanded activity', path: 'src' },
          title: 'Search expanded activity',
          time: { start: Date.now() },
        },
      };
      harnessWindow.__varroE2E?.updateMessagePart?.(part);
      return new Promise<void>((resolve) => {
        // Receipt confirms delivery; the frame-sized bridge batch is drained below.
        const onDelivered = (event: MessageEvent<ExtensionMessage>) => {
          const message = event.data;
          if (
            message?.type !== 'server/event' ||
            message.payload.type !== 'message.part.updated' ||
            message.payload.properties?.part.id !== part.id
          )
            return;
          window.removeEventListener('message', onDelivered);
          resolve();
        };
        window.addEventListener('message', onDelivered);
        window.postMessage(
          { type: 'server/event', payload: { type: 'message.part.updated', properties: { part } } },
          '*'
        );
      });
    });

    await expect(details).toHaveCount(initialDetailCount);
    await expect(summary).toHaveText(initialSummary || '');
    await page.clock.runFor(16);
    await page.clock.fastForward(500);
    const activeItem = page.locator('[data-activity-part-id="tool-expanded-running"]');
    await expect(page.locator('.assistant-active-activity-tray')).toHaveCount(1);
    await expect(activeItem).toBeVisible();
    await expect(
      activeItem.locator('xpath=ancestor::*[contains(@class, "assistant-activity-details")]')
    ).toHaveCount(0);
  });
}

test('toggles Explored from the full disclosure hit area', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=tool-cards');
  const summary = page.locator('.assistant-activity-summary').last();
  // The loading cover hides the mounted row, and a press would land on the list behind it.
  await expect(summary).toBeVisible();
  await expect(summary).toHaveAttribute('aria-expanded', 'false');

  const collapsedBox = await summary.boundingBox();
  if (!collapsedBox) throw new Error('Explored summary is not visible');
  await page.mouse.move(
    collapsedBox.x + collapsedBox.width - 2,
    collapsedBox.y + collapsedBox.height + 4
  );
  await page.mouse.down();
  await expect(summary).toHaveAttribute('aria-expanded', 'true');
  await page.evaluate(() => {
    const harnessWindow = window as typeof window & {
      __varroE2E?: {
        getSessionMessages?: (id: string) => Array<{ parts: Array<Record<string, unknown>> }>;
        updateMessagePart?: (part: Record<string, unknown>) => void;
      };
    };
    const part = harnessWindow.__varroE2E
      ?.getSessionMessages?.('session-tool-cards')
      .flatMap((message) => message.parts)
      .find((candidate) => candidate.id === 'tool-read-1');
    if (!part) throw new Error('Streaming activity fixture is missing');
    const state = part.state as Record<string, unknown>;
    harnessWindow.__varroE2E?.updateMessagePart?.({
      ...part,
      state: { ...state, output: `${String(state.output)}\nstreamed update` },
    });
  });
  await page.mouse.up();
  await expect(summary).toHaveAttribute('aria-expanded', 'true');

  const expandedBox = await summary.boundingBox();
  if (!expandedBox) throw new Error('Expanded Explored summary is not visible');
  await page.mouse.click(expandedBox.x + expandedBox.width - 2, expandedBox.y - 4);
  await expect(summary).toHaveAttribute('aria-expanded', 'false');
});

test('hides the loading indicator while an apply_patch tool is shown inline', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=diff-preview-large-transcript');
  await page.evaluate(() => {
    const sessionId = 'session-diff-preview-large-transcript';
    const harnessWindow = window as typeof window & {
      __varroE2E?: {
        getSessionMessages?: (id: string) => Array<{ info: Record<string, unknown> }>;
        updateMessageInfo?: (info: Record<string, unknown>) => void;
        updateSessionStatus?: (id: string, status: { type: 'busy' }) => void;
      };
    };
    const assistant = harnessWindow.__varroE2E
      ?.getSessionMessages?.(sessionId)
      .find((message) => message.info.id === 'message-diff-preview-assistant-59');
    if (!assistant) throw new Error('Inline apply_patch fixture is missing');
    const info = { ...assistant.info, time: { created: Date.now() } };
    harnessWindow.__varroE2E?.updateMessageInfo?.(info);
    harnessWindow.__varroE2E?.updateSessionStatus?.(sessionId, { type: 'busy' });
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
        payload: {
          type: 'session.status',
          properties: { sessionID: sessionId, status: { type: 'busy' } },
        },
      },
      '*'
    );
  });

  const latestRow = page.locator('[data-msg-id="message-diff-preview-assistant-59"]');
  await expect(latestRow.locator('.chat-tool-invocation-part.file-change-card')).toBeVisible();
  await expect(page.locator('.interactive-loading-row .loading-indicator')).toBeHidden();
});

test('keeps the compact file-change-to-next-block gap consistent', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 1600 });
  await page.goto(
    '/e2e/harness/index.html?scenario=diff-preview-large-transcript&multiFileDiff=1&spacingBoundary=1'
  );

  const row = page.locator('[data-msg-id="message-diff-preview-assistant-59"]');
  await row.locator('.assistant-activity-summary').click();
  const details = row.locator('.assistant-activity-detail');
  const lastFileChange = details.first().locator('.file-change-card-list .file-change-card').last();
  const nextBlock = details.last().locator('.chat-tool-invocation-part');
  await expect(lastFileChange).toBeVisible();
  await expect(nextBlock).toBeVisible();
  expect(
    await nextBlock.evaluate(
      (element, fileChange) => {
        return (
          element.getBoundingClientRect().top -
          (fileChange as HTMLElement).getBoundingClientRect().bottom
        );
      },
      await lastFileChange.elementHandle()
    )
  ).toBeCloseTo(2, 0);
});

test('keeps inline edits separated from a following Explored summary', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 1000 });
  await page.goto('/e2e/harness/index.html?scenario=tool-cards&activeTray=1&activeTrayCount=1');
  const row = page.locator('[data-msg-id="message-tool-cards-assistant"]');
  await expect(row.locator('.assistant-active-activity-tray')).toBeVisible();
  await page.evaluate(() => {
    const messageID = 'message-tool-cards-assistant';
    const postEvent = (type: string, properties: Record<string, unknown>) => {
      window.postMessage({ type: 'server/event', payload: { type, properties } }, '*');
    };
    for (const [index, relativePath] of ['src/first.ts', 'src/second.ts'].entries()) {
      postEvent('message.part.updated', {
        part: {
          id: `tool-edit-explored-${index}`,
          sessionID: 'session-tool-cards',
          messageID,
          type: 'tool',
          callID: `tool-edit-explored-${index}-call`,
          tool: 'edit',
          state: {
            status: 'completed',
            input: {
              file_path: `/workspace/${relativePath}`,
              old_string: 'before',
              new_string: 'after',
            },
            output: `Updated /workspace/${relativePath}`,
            title: 'Edit file',
            metadata: {
              files: [{ type: 'update', relativePath, additions: 1, deletions: 1 }],
            },
            time: { start: Date.now() + index, end: Date.now() + index + 1 },
          },
        },
      });
    }
    postEvent('message.part.updated', {
      part: {
        id: 'tool-read-after-edits',
        sessionID: 'session-tool-cards',
        messageID,
        type: 'tool',
        callID: 'tool-read-after-edits-call',
        tool: 'read',
        state: {
          status: 'completed',
          input: { file_path: '/workspace/src/after-edits.ts' },
          output: 'export const afterEdits = true;',
          title: 'Read after edits',
          metadata: {},
          time: { start: Date.now() + 3, end: Date.now() + 4 },
        },
      },
    });
  });

  const editStack = row.locator('.assistant-file-edit-stack').last();
  const edits = editStack.locator('.file-change-card');
  // The active tray also has a temporary summary before the read joins its final flow item.
  const summary = row.locator('.assistant-message-flow-item .assistant-activity-summary').last();
  await expect(edits).toHaveCount(2);
  await expect(edits.locator('.file-edit-path-link')).toHaveText(['src/first.ts', 'src/second.ts']);
  await expect(row.locator('[data-activity-part-id="tool-read-after-edits"]')).toHaveCount(0);
  await expect(summary).toContainText('Explored');
  await summary.evaluate(async (element) => {
    const item = element.closest('.assistant-message-flow-item');
    if (!item) throw new Error('Explored flow item is missing');
    await Promise.allSettled(
      item.getAnimations({ subtree: true }).map((animation) => animation.finished)
    );
  });

  expect(
    await summary.evaluate(
      (element, lastEdit) =>
        element.getBoundingClientRect().top -
        (lastEdit as HTMLElement).getBoundingClientRect().bottom,
      await edits.last().elementHandle()
    )
  ).toBe(16);
});

test('tightens only bordered activity boundaries', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 1600 });
  await page.goto('/e2e/harness/index.html?scenario=tool-cards');
  const summary = page.locator('.assistant-activity-summary').first();
  await expect(summary).toContainText('Explored');
  await page.evaluate(() => {
    window.postMessage(
      {
        type: 'server/event',
        payload: {
          type: 'message.part.updated',
          properties: {
            part: {
              id: 'tool-task-spacing-second',
              sessionID: 'session-tool-cards',
              messageID: 'message-tool-cards-assistant',
              type: 'tool',
              callID: 'tool-task-spacing-second-call',
              tool: 'task',
              state: {
                status: 'completed',
                input: { description: 'Verify bordered spacing' },
                output: 'Verified',
                title: 'Verify bordered spacing',
                metadata: {},
                time: { start: Date.now(), end: Date.now() + 1 },
              },
            },
          },
        },
      },
      '*'
    );
    window.postMessage(
      {
        type: 'server/event',
        payload: {
          type: 'message.part.updated',
          properties: {
            part: {
              id: 'tool-task-spacing',
              sessionID: 'session-tool-cards',
              messageID: 'message-tool-cards-assistant',
              type: 'tool',
              callID: 'tool-task-spacing-call',
              tool: 'task',
              state: {
                status: 'completed',
                input: { description: 'Verify activity spacing' },
                output: 'Verified',
                title: 'Verify activity spacing',
                metadata: {},
                time: { start: Date.now(), end: Date.now() + 1 },
              },
            },
          },
        },
      },
      '*'
    );
    window.postMessage(
      {
        type: 'server/event',
        payload: {
          type: 'message.part.updated',
          properties: {
            part: {
              id: 'tool-read-spacing',
              sessionID: 'session-tool-cards',
              messageID: 'message-tool-cards-assistant',
              type: 'tool',
              callID: 'tool-read-spacing-call',
              tool: 'read',
              state: {
                status: 'completed',
                input: { file_path: '/workspace/spacing.ts' },
                output: 'export const spacing = 16;',
                title: 'Read spacing fixture',
                metadata: {},
                time: { start: Date.now(), end: Date.now() + 1 },
              },
            },
          },
        },
      },
      '*'
    );
    window.postMessage(
      {
        type: 'server/event',
        payload: {
          type: 'message.part.updated',
          properties: {
            part: {
              id: 'text-spacing-boundary',
              sessionID: 'session-tool-cards',
              messageID: 'message-tool-cards-assistant',
              type: 'text',
              text: 'Spacing prose boundary.',
            },
          },
        },
      },
      '*'
    );
    window.postMessage(
      {
        type: 'server/event',
        payload: {
          type: 'message.part.updated',
          properties: {
            part: {
              id: 'tool-task-spacing-followup',
              sessionID: 'session-tool-cards',
              messageID: 'message-tool-cards-assistant',
              type: 'tool',
              callID: 'tool-task-spacing-followup-call',
              tool: 'task',
              state: {
                status: 'completed',
                input: { description: 'Verify prose spacing' },
                output: 'Verified',
                title: 'Verify prose spacing',
                metadata: {},
                time: { start: Date.now(), end: Date.now() + 1 },
              },
            },
          },
        },
      },
      '*'
    );
  });
  const taskCard = page.locator('.tool-invocation-task').first();
  const secondTaskCard = page
    .locator('.tool-invocation-task')
    .filter({ hasText: 'Verify activity spacing' });
  await expect(taskCard).toBeVisible();
  await expect(secondTaskCard).toBeVisible();
  const trailingSummary = page.locator('.assistant-activity-summary').nth(1);
  await expect(trailingSummary).toContainText('Explored');
  await trailingSummary.evaluate(async (element) => {
    const item = element.closest('.assistant-message-flow-item');
    if (!item) throw new Error('Activity flow item is missing');
    await Promise.all(item.getAnimations({ subtree: true }).map((animation) => animation.finished));
  });
  const collapsedGap = await summary.evaluate((element) => {
    const card = document.querySelector<HTMLElement>('.tool-invocation-task');
    if (!card) throw new Error('Task card is missing');
    return card.getBoundingClientRect().top - element.getBoundingClientRect().bottom;
  });
  const incomingGap = await trailingSummary.evaluate((element) => {
    const card = [...document.querySelectorAll<HTMLElement>('.tool-invocation-task')].find((item) =>
      item.textContent?.includes('Verify activity spacing')
    );
    if (!card) throw new Error('Task card is missing');
    return element.getBoundingClientRect().top - card.getBoundingClientRect().bottom;
  });
  const prose = page.getByText('Spacing prose boundary.', { exact: true });
  const followingTask = page
    .locator('.tool-invocation-task')
    .filter({ hasText: 'Verify prose spacing' });
  await expect(prose).toBeVisible();
  await expect(followingTask).toBeVisible();
  const borderedGap = await secondTaskCard.evaluate((element) => {
    const flowItem = element.closest('.assistant-message-flow-item');
    const previous =
      flowItem?.previousElementSibling?.querySelector<HTMLElement>('.tool-invocation-task');
    if (!previous) throw new Error('Preceding bordered card is missing');
    return element.getBoundingClientRect().top - previous.getBoundingClientRect().bottom;
  });
  const proseGaps = await prose.evaluate((element) => {
    const summaries = document.querySelectorAll<HTMLElement>('.assistant-activity-summary');
    const card = [...document.querySelectorAll<HTMLElement>('.tool-invocation-task')].find((item) =>
      item.textContent?.includes('Verify prose spacing')
    );
    const precedingSummary = summaries[1];
    if (!precedingSummary || !card) throw new Error('Prose boundary fixtures are missing');
    const proseBox = element.getBoundingClientRect();
    return {
      summaryToProse: proseBox.top - precedingSummary.getBoundingClientRect().bottom,
      proseToEvent: card.getBoundingClientRect().top - proseBox.bottom,
    };
  });
  await page.evaluate(() => {
    const harnessWindow = window as typeof window & {
      __varroE2E?: {
        getSessionMessages?: (id: string) => Array<{ info: Record<string, unknown> }>;
      };
    };
    const original = harnessWindow.__varroE2E
      ?.getSessionMessages?.('session-tool-cards')
      .find((message) => message.info.role === 'assistant');
    if (!original) throw new Error('Tool-card assistant fixture is missing');
    const postEvent = (type: string, properties: Record<string, unknown>) => {
      window.postMessage({ type: 'server/event', payload: { type, properties } }, '*');
    };
    const proseInfo = {
      ...original.info,
      id: 'message-spacing-prose-followup',
      time: { created: Date.now(), completed: Date.now() + 1 },
    };
    postEvent('message.updated', { info: proseInfo });
    postEvent('message.part.updated', {
      part: {
        id: 'text-spacing-followup',
        sessionID: 'session-tool-cards',
        messageID: proseInfo.id,
        type: 'text',
        text: 'Cross-message prose boundary.',
      },
    });
    postEvent('message.updated', {
      info: {
        ...original.info,
        id: 'message-spacing-empty-followup',
        time: { created: Date.now() + 2, completed: Date.now() + 3 },
      },
    });
    const activityInfo = {
      ...original.info,
      id: 'message-spacing-activity-followup',
      time: { created: Date.now() + 4, completed: Date.now() + 5 },
    };
    postEvent('message.updated', { info: activityInfo });
    postEvent('message.part.updated', {
      part: {
        id: 'tool-spacing-followup',
        sessionID: 'session-tool-cards',
        messageID: activityInfo.id,
        type: 'tool',
        callID: 'tool-spacing-followup-call',
        tool: 'read',
        state: {
          status: 'completed',
          input: { file_path: '/workspace/cross-message-spacing.ts' },
          output: 'export const spacing = 16;',
          title: 'Read cross-message spacing fixture',
          metadata: {},
          time: { start: Date.now(), end: Date.now() + 1 },
        },
      },
    });
    postEvent('message.updated', {
      info: {
        ...original.info,
        id: 'message-spacing-empty-activity-followup',
        time: { created: Date.now() + 6, completed: Date.now() + 7 },
      },
    });
    const continuedActivityInfo = {
      ...original.info,
      id: 'message-spacing-continued-activity-followup',
      time: { created: Date.now() + 8, completed: Date.now() + 9 },
    };
    postEvent('message.updated', { info: continuedActivityInfo });
    postEvent('message.part.updated', {
      part: {
        id: 'tool-spacing-continued-followup',
        sessionID: 'session-tool-cards',
        messageID: continuedActivityInfo.id,
        type: 'tool',
        callID: 'tool-spacing-continued-followup-call',
        tool: 'read',
        state: {
          status: 'completed',
          input: { file_path: '/workspace/continued-spacing.ts' },
          output: 'export const continuedSpacing = 12;',
          title: 'Read continued spacing fixture',
          metadata: {},
          time: { start: Date.now(), end: Date.now() + 1 },
        },
      },
    });
    const thinkingInfo = {
      ...original.info,
      id: 'message-spacing-thinking-followup',
      time: { created: Date.now() + 10, completed: Date.now() + 11 },
    };
    postEvent('message.updated', { info: thinkingInfo });
    postEvent('message.part.updated', {
      part: {
        id: 'reasoning-spacing-followup',
        sessionID: 'session-tool-cards',
        messageID: thinkingInfo.id,
        type: 'reasoning',
        text: '**Inspecting CSS tools**\nChecking the spacing between activity rows.',
        time: { start: Date.now(), end: Date.now() + 1 },
      },
    });
  });
  const crossMessageProse = page.getByText('Cross-message prose boundary.', { exact: true });
  const crossMessageSummary = page.locator('.assistant-activity-summary').last();
  await expect(crossMessageProse).toBeVisible();
  await expect(crossMessageSummary).toContainText('Explored: 2 files');
  await page
    .locator(
      '[data-msg-id="message-spacing-prose-followup"], [data-msg-id="message-spacing-activity-followup"], [data-msg-id="message-spacing-continued-activity-followup"]'
    )
    .evaluateAll(async (rows) => {
      await Promise.allSettled(
        rows
          .flatMap((row) => row.getAnimations({ subtree: true }))
          .map((animation) => animation.finished)
      );
    });
  const crossMessageGaps = await crossMessageProse.evaluate((element) => {
    const precedingCard = [...document.querySelectorAll<HTMLElement>('.tool-invocation-task')].find(
      (item) => item.textContent?.includes('Verify prose spacing')
    );
    const followingSummary = document.querySelector<HTMLElement>(
      '[data-msg-id="message-spacing-activity-followup"] .assistant-activity-summary'
    );
    if (!precedingCard || !followingSummary) {
      throw new Error('Cross-message spacing fixtures are missing');
    }
    const precedingRow = precedingCard.closest<HTMLElement>('.interactive-item-container');
    const proseRow = element.closest<HTMLElement>('.interactive-item-container');
    if (!precedingRow || !proseRow) throw new Error('Spacing row is missing');
    const proseBox = element.getBoundingClientRect();
    return {
      eventToProse: proseBox.top - precedingCard.getBoundingClientRect().bottom,
      eventToProseRowCorrection:
        Number.parseFloat(
          getComputedStyle(precedingRow).getPropertyValue('--interactive-item-block-correction')
        ) || 0,
      proseToSummary: followingSummary.getBoundingClientRect().top - proseBox.bottom,
      proseToSummaryRowCorrection:
        Number.parseFloat(
          getComputedStyle(proseRow).getPropertyValue('--interactive-item-block-correction')
        ) || 0,
    };
  });
  await page.addStyleTag({
    content: '.assistant-activity-group-settling { animation: none !important; }',
  });
  const continuedActivityRow = page.locator(
    '[data-msg-id="message-spacing-continued-activity-followup"]'
  );
  await expect(continuedActivityRow).toHaveClass(/interactive-item-render-empty/);
  const collapsedActivityRowHeight = await continuedActivityRow.evaluate(
    (element) => element.getBoundingClientRect().height
  );
  expect(collapsedActivityRowHeight).toBe(0);

  await crossMessageSummary.click();
  await expect(continuedActivityRow).toHaveClass(/interactive-response-continues-activity-group/);
  const firstCrossMessageDetail = page.locator(
    '[data-msg-id="message-spacing-activity-followup"] .assistant-activity-detail .chat-tool-invocation-part'
  );
  const continuedCrossMessageDetail = page.locator(
    '[data-msg-id="message-spacing-continued-activity-followup"] .assistant-activity-detail .chat-tool-invocation-part'
  );
  await expect(firstCrossMessageDetail).toBeVisible();
  await expect(continuedCrossMessageDetail).toBeVisible();
  const continuedActivityGeometry = await continuedCrossMessageDetail.evaluate((element) => {
    const previous = document.querySelector<HTMLElement>(
      '[data-msg-id="message-spacing-activity-followup"] .assistant-activity-detail .chat-tool-invocation-part'
    );
    if (!previous) throw new Error('Previous cross-message activity detail is missing');
    return {
      gap: element.getBoundingClientRect().top - previous.getBoundingClientRect().bottom,
      previousRowClass: previous.closest('.interactive-item-container')?.className,
      currentRowClass: element.closest('.interactive-item-container')?.className,
    };
  });
  const thinkingDetail = page.locator(
    '[data-msg-id="message-spacing-thinking-followup"] .chat-thinking-box'
  );
  await expect(thinkingDetail).toBeVisible();
  const thinkingGap = await thinkingDetail.evaluate((element) => {
    const previous = document.querySelector<HTMLElement>(
      '[data-msg-id="message-spacing-continued-activity-followup"] .chat-tool-invocation-part'
    );
    if (!previous) throw new Error('Previous thinking activity detail is missing');
    return element.getBoundingClientRect().top - previous.getBoundingClientRect().bottom;
  });

  await summary.click();
  const firstDetail = page.locator('.assistant-activity-detail .chat-tool-invocation-part').first();
  await expect(firstDetail).toBeVisible();
  const expandedGap = await summary.evaluate((element) => {
    const card = document.querySelector<HTMLElement>(
      '.assistant-activity-detail .chat-tool-invocation-part'
    );
    if (!card) throw new Error('Expanded detail card is missing');
    return card.getBoundingClientRect().top - element.getBoundingClientRect().bottom;
  });

  expect(incomingGap).toBe(16);
  expect(collapsedGap).toBe(12);
  expect(borderedGap).toBe(9);
  expect(expandedGap).toBe(8);
  expect(proseGaps).toEqual({ summaryToProse: 12, proseToEvent: 12 });
  expect(crossMessageGaps.eventToProse - crossMessageGaps.eventToProseRowCorrection).toBeCloseTo(
    12,
    0
  );
  expect(
    crossMessageGaps.proseToSummary - crossMessageGaps.proseToSummaryRowCorrection
  ).toBeCloseTo(12, 0);
  expect(continuedActivityGeometry.currentRowClass).toContain(
    'interactive-item-follows-bordered-block'
  );
  expect(continuedActivityGeometry.gap).toBeCloseTo(2, 0);
  expect(thinkingGap).toBeCloseTo(2, 0);
});

test('keeps Explored spacing consistent beside user blocks', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 1000 });
  await page.goto('/e2e/harness/index.html?scenario=tool-cards');
  const summary = page.locator('.assistant-activity-summary');
  await expect(summary).toContainText('Explored');
  await page.addStyleTag({ content: '.assistant-dialog-summary { display: none !important; }' });
  await page.getByRole('textbox', { name: 'Message composer' }).fill('Spacing user boundary.');
  await page.getByRole('button', { name: 'Send (Enter)' }).click();
  const followingUser = page
    .getByText('Spacing user boundary.', { exact: true })
    .and(page.locator('.user-message-text'));
  await expect(followingUser).toBeVisible();
  const followingUserRow = page.locator('.interactive-request').filter({ has: followingUser });
  await expect(followingUserRow).not.toHaveClass(/interactive-item-entering/);
  const gaps = await summary.evaluate((element) => {
    const precedingUser = document.querySelector<HTMLElement>(
      '[data-msg-id="message-tool-cards-user"] .user-message-card'
    );
    const nextUser = [...document.querySelectorAll<HTMLElement>('.user-message-card')].find(
      (card) => card.textContent?.includes('Spacing user boundary.')
    );
    if (!precedingUser || !nextUser) {
      throw new Error('Explored user-boundary fixtures are missing');
    }
    return {
      userToSummary:
        element.getBoundingClientRect().top - precedingUser.getBoundingClientRect().bottom,
      summaryToUser: nextUser.getBoundingClientRect().top - element.getBoundingClientRect().bottom,
    };
  });
  // A response directly under a user bubble gets 4px more than the canonical 12px row gap.
  expect(gaps.userToSummary).toBeCloseTo(16, 0);
  expect(gaps.summaryToUser).toBeCloseTo(12, 0);

  await page.keyboard.down('Alt');
  const precedingTimestamp = page.locator(
    '[data-msg-id="message-tool-cards-user"] .message-sent-time'
  );
  await expect(precedingTimestamp).toBeVisible();
  const revealedGeometry = await precedingTimestamp.evaluate((element) => {
    const precedingUser = document.querySelector<HTMLElement>(
      '[data-msg-id="message-tool-cards-user"] .user-message-card'
    );
    const activitySummary = document.querySelector<HTMLElement>('.assistant-activity-summary');
    if (!precedingUser || !activitySummary) {
      throw new Error('Revealed timestamp boundary fixtures are missing');
    }
    const userBox = precedingUser.getBoundingClientRect();
    const timestampBox = element.getBoundingClientRect();
    const summaryBox = activitySummary.getBoundingClientRect();
    const activityGroup = activitySummary.closest<HTMLElement>('.assistant-activity-group');
    if (!activityGroup) throw new Error('Explored activity group is missing');
    return {
      userToSummary: summaryBox.top - userBox.bottom,
      timestampGap: timestampBox.top - userBox.bottom,
      timestampOverlap: timestampBox.bottom - summaryBox.top,
      timestampZIndex: Number(getComputedStyle(element).zIndex),
      activityGroupZIndex: Number(getComputedStyle(activityGroup).zIndex),
    };
  });
  await page.keyboard.up('Alt');
  expect(revealedGeometry.userToSummary).toBeCloseTo(16, 0);
  expect(revealedGeometry.timestampGap).toBeCloseTo(2, 0);
  expect(revealedGeometry.timestampOverlap).toBeCloseTo(-2, 0);
  expect(revealedGeometry.timestampZIndex).toBeGreaterThan(revealedGeometry.activityGroupZIndex);
});

test('keeps revealed timestamps above Explored in virtualized rows', async ({ page }) => {
  await page.setViewportSize({ width: 410, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=tool-cards-large-transcript');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);

  const userRow = page.locator('[data-msg-id="message-tool-cards-user-69"]');
  const timestamp = userRow.locator('.message-sent-time');
  await page.keyboard.down('Alt');
  await expect(timestamp).toBeVisible();
  const stacking = await timestamp.evaluate((element) => {
    const row = element.closest<HTMLElement>('.interactive-item-container');
    const followingActivity = row?.nextElementSibling?.querySelector<HTMLElement>(
      '.assistant-activity-group'
    );
    if (!row || !followingActivity) throw new Error('Virtualized timestamp fixtures are missing');
    return {
      rowContain: getComputedStyle(row).contain,
      rowZIndex: Number(getComputedStyle(row).zIndex),
      activityZIndex: Number(getComputedStyle(followingActivity).zIndex),
      extendsPastRow: element.getBoundingClientRect().bottom > row.getBoundingClientRect().bottom,
    };
  });
  await page.keyboard.up('Alt');

  expect(stacking.extendsPastRow).toBe(true);
  expect(stacking.rowContain).not.toContain('paint');
  expect(stacking.rowZIndex).toBeGreaterThan(stacking.activityZIndex);
});

test('reveals user and sticky message timestamps on hover', async ({ page }) => {
  await page.setViewportSize({ width: 486, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=sticky-preview');

  const userTurn = page.locator('.chat-turn-user').last();
  const userTimestamp = userTurn.locator(':scope > .message-sent-time');
  await expect(userTimestamp).toHaveCSS('opacity', '0');
  await expect(userTimestamp).toHaveCSS('filter', 'blur(3px)');
  await expect(userTimestamp).toHaveCSS('transition-duration', '0.12s, 0.12s');
  await userTurn.locator(':scope > .user-message-card').hover();
  await expect(userTimestamp).toHaveCSS('opacity', '1');
  await expect(userTimestamp).toHaveCSS('filter', 'blur(0px)');

  const list = page.locator('.interactive-list');
  await scrollToBottom(list);
  await page.getByRole('textbox', { name: 'Message composer' }).hover();

  const sticky = page.locator('.latest-user-message-sticky');
  const stickyTimestamp = page.locator('.latest-user-message-sticky-time');
  await expect(sticky).toBeVisible();
  await expect(stickyTimestamp).toHaveCSS('opacity', '0');
  await expect(stickyTimestamp).toHaveCSS('filter', 'blur(3px)');
  await expect(stickyTimestamp).toHaveCSS('transition-duration', '0.12s, 0.12s');
  await sticky.hover();
  await expect(stickyTimestamp).toHaveCSS('opacity', '1');
  await expect(stickyTimestamp).toHaveCSS('filter', 'blur(0px)');

  await page.getByRole('textbox', { name: 'Message composer' }).hover();
  const workedSummary = page.locator('.assistant-dialog-summary').last();
  const completedTime = workedSummary.locator('.assistant-dialog-summary-completed-time');
  const tokenBudget = workedSummary.locator('.assistant-dialog-summary-token-budget');
  await expect(workedSummary.getByLabel('Worked for', { exact: true })).toBeVisible();
  await expect(tokenBudget).not.toHaveCSS('display', 'none');
  await expect(completedTime).toHaveCSS('opacity', '0');
  await expect(completedTime).toHaveCSS('filter', 'blur(2px)');
  await expect(completedTime).toHaveCSS('transition-duration', '0.12s, 0.12s');
  await workedSummary.hover();
  await expect(completedTime).toHaveCSS('opacity', '1');
  await expect(completedTime).toHaveCSS('filter', 'blur(0px)');
  const promptMessageId = await workedSummary.getAttribute('data-prompt-msg-id');
  expect(promptMessageId).not.toBeNull();
  const matchingSticky = page.locator(
    `.latest-user-message-sticky-overlay[data-sticky-msg-id="${promptMessageId}"]`
  );
  const promptTimestamp = (await matchingSticky.count())
    ? stickyTimestamp
    : page.locator(`[data-msg-id="${promptMessageId}"] .message-sent-time`);
  await expect(promptTimestamp).toHaveCSS('opacity', '1');

  const promptCard = page.locator(`[data-msg-id="${promptMessageId}"] .user-message-card`);
  await expect(promptCard).toBeInViewport();
  await page.getByRole('textbox', { name: 'Message composer' }).hover();
  await expect(completedTime).toHaveCSS('opacity', '0');
  await expect(completedTime).toHaveCSS('filter', 'blur(2px)');
  await promptCard.hover();
  await expect(completedTime).toHaveCSS('opacity', '1');
  await expect(completedTime).toHaveCSS('filter', 'blur(0px)');
  const timeChipStyle = await completedTime.evaluate((element) => {
    const summary = element.closest<HTMLElement>('.assistant-dialog-summary');
    const content = summary?.querySelector<HTMLElement>('.assistant-dialog-summary-content');
    const fork = summary?.querySelector<HTMLElement>('.assistant-dialog-summary-fork');
    if (!summary || !content || !fork) throw new Error('Worked time chip fixtures are missing');
    const chipStyle = getComputedStyle(element);
    const forkStyle = getComputedStyle(fork);
    const timeText = element.querySelector<HTMLElement>(
      '.assistant-dialog-summary-completed-time-text'
    );
    if (!timeText) throw new Error('Worked time text is missing');
    return {
      left: element.getBoundingClientRect().left - summary.getBoundingClientRect().left,
      top: element.getBoundingClientRect().top - content.getBoundingClientRect().top,
      height: element.getBoundingClientRect().height,
      backgroundColor: chipStyle.backgroundColor,
      forkBackgroundColor: forkStyle.backgroundColor,
      color: chipStyle.color,
      forkColor: forkStyle.color,
      borderColor: chipStyle.borderBottomColor,
      forkBorderColor: forkStyle.borderBottomColor,
      borderTopWidth: chipStyle.borderTopWidth,
      borderRadius: chipStyle.borderBottomLeftRadius,
      boxShadow: chipStyle.boxShadow,
      forkBoxShadow: forkStyle.boxShadow,
      paddingLeft: chipStyle.paddingLeft,
      paddingRight: chipStyle.paddingRight,
      textCenter:
        timeText.getBoundingClientRect().top +
        timeText.getBoundingClientRect().height / 2 -
        element.getBoundingClientRect().top,
      bottomPadding:
        element.getBoundingClientRect().bottom - timeText.getBoundingClientRect().bottom,
      forkRadius: forkStyle.borderTopLeftRadius,
    };
  });
  expect(timeChipStyle.left).toBeCloseTo(5, 0);
  expect(timeChipStyle.top).toBeCloseTo(3, 0);
  expect(timeChipStyle.height).toBeCloseTo(18, 0);
  expect(timeChipStyle.backgroundColor).toBe(timeChipStyle.forkBackgroundColor);
  expect(timeChipStyle.color).toBe(timeChipStyle.forkColor);
  expect(timeChipStyle.borderColor).toBe(timeChipStyle.forkBorderColor);
  expect(timeChipStyle.boxShadow).toBe(timeChipStyle.forkBoxShadow);
  expect(timeChipStyle.textCenter).toBeCloseTo(timeChipStyle.height / 2, 0);
  expect(timeChipStyle.borderTopWidth).toBe('1px');
  expect(timeChipStyle.borderRadius).toBe(timeChipStyle.forkRadius);
  expect(timeChipStyle.paddingLeft).toBe('5px');
  expect(timeChipStyle.paddingRight).toBe(timeChipStyle.paddingLeft);
  expect(timeChipStyle.bottomPadding).toBeCloseTo(3, 0);
  expect(timeChipStyle.bottomPadding).toBeLessThan(Number.parseFloat(timeChipStyle.paddingLeft));

  await page.getByRole('textbox', { name: 'Message composer' }).hover();
  await expect(completedTime).toHaveCSS('opacity', '0');
  await page.keyboard.down('Alt');
  await expect(completedTime).toHaveCSS('opacity', '1');
  await expect(completedTime).toHaveCSS('filter', 'blur(0px)');
  await expect(completedTime).toHaveCSS('transition-duration', '0s');
  await expect(stickyTimestamp).toHaveCSS('transition-duration', '0s');
  await page.keyboard.up('Alt');
  await expect(completedTime).toHaveCSS('opacity', '0');
  await expect(completedTime).toHaveCSS('transition-duration', '0.12s, 0.12s');

  await page.setViewportSize({ width: 410, height: 800 });
  await expect(tokenBudget).not.toHaveCSS('display', 'none');
  await page.setViewportSize({ width: 310, height: 800 });
  await expect(tokenBudget).toHaveCSS('display', 'none');
});

test('hides generation speed before input and output tokens in narrow summaries', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=sticky-preview&generationTiming=1');
  const summary = page.locator('.assistant-dialog-summary').last();
  await expect(summary).toBeVisible();
  const tokens = summary.locator('.assistant-dialog-summary-token-budget');
  const speed = summary.locator('.assistant-dialog-summary-tps');
  await expect(tokens).toBeVisible();
  await expect(speed).toBeVisible();

  await page.setViewportSize({ width: 410, height: 800 });
  await expect(speed).toHaveCSS('display', 'none');
  await expect(tokens).toBeVisible();

  await page.setViewportSize({ width: 310, height: 800 });
  await expect(speed).toHaveCSS('display', 'none');
  await expect(tokens).toHaveCSS('display', 'none');
  await expect(summary.getByLabel('Worked for', { exact: true })).toBeVisible();
  await expect(summary).toHaveCSS('height', '24px');

  await page.setViewportSize({ width: 486, height: 800 });
  await expect(tokens).toBeVisible();
  await expect(speed).toBeVisible();
});

test('matches the visual incoming Thinking gap to markdown', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 1000 });
  await page.goto('/e2e/harness/index.html?scenario=tool-cards');
  await page.addStyleTag({
    content: '.assistant-active-activity-item.is-entering { animation: none !important; }',
  });
  await expect(page.locator('.assistant-activity-summary')).toHaveCount(1);
  await page.evaluate(() => {
    const harnessWindow = window as typeof window & {
      __varroE2E?: {
        getSessionMessages?: (id: string) => Array<{ info: Record<string, unknown> }>;
        updateMessageInfo?: (info: Record<string, unknown>) => void;
        updateSessionStatus?: (id: string, status: { type: 'busy' }) => void;
      };
    };
    const assistant = harnessWindow.__varroE2E
      ?.getSessionMessages?.('session-tool-cards')
      .find((message) => message.info.role === 'assistant');
    if (!assistant) throw new Error('Tool-card assistant fixture is missing');
    const postEvent = (type: string, properties: Record<string, unknown>) => {
      window.postMessage({ type: 'server/event', payload: { type, properties } }, '*');
    };
    harnessWindow.__varroE2E?.updateSessionStatus?.('session-tool-cards', { type: 'busy' });
    const updatedInfo = { ...assistant.info, time: { created: Date.now() } };
    harnessWindow.__varroE2E?.updateMessageInfo?.(updatedInfo);
    postEvent('message.updated', {
      info: updatedInfo,
    });
    postEvent('session.status', { sessionID: 'session-tool-cards', status: { type: 'busy' } });
    postEvent('message.part.updated', {
      part: {
        id: 'text-thinking-spacing',
        sessionID: 'session-tool-cards',
        messageID: assistant.info.id,
        type: 'text',
        text: 'Thinking spacing reference.',
      },
    });
    postEvent('message.part.updated', {
      part: {
        id: 'tool-thinking-spacing',
        sessionID: 'session-tool-cards',
        messageID: assistant.info.id,
        type: 'tool',
        callID: 'tool-thinking-spacing-call',
        tool: 'grep',
        state: {
          status: 'completed',
          input: { pattern: 'spacing', path: 'src' },
          output: 'src/spacing.ts:1:export const spacing = true;',
          title: 'Search thinking spacing fixture',
          metadata: {},
          time: { start: Date.now() - 2, end: Date.now() - 1 },
        },
      },
    });
    postEvent('message.part.updated', {
      part: {
        id: 'reasoning-thinking-spacing',
        sessionID: 'session-tool-cards',
        messageID: assistant.info.id,
        type: 'reasoning',
        text: [
          'Examining',
          ...Array.from(
            { length: 24 },
            (_, index) => `Detailed reasoning line ${index + 1} keeps the active card overheight.`
          ),
        ].join('\n\n'),
        time: { start: Date.now() },
      },
    });
  });

  const summaries = page.locator('.assistant-activity-summary');
  const markdown = page.getByText('Thinking spacing reference.', { exact: true });
  const thinkingBox = page.locator('.assistant-active-activity-item .chat-thinking-box');
  await expect(summaries).toHaveCount(3);
  await expect(markdown).toBeVisible();
  await expect(thinkingBox.locator('.thinking-label-text')).toContainText(
    'Examining Detailed reasoning line 1 keeps the active card overheight.'
  );
  await thinkingBox.locator('.thinking-header').click();
  await expect(thinkingBox.locator('.thinking-header')).toHaveAttribute('aria-expanded', 'true');
  await expect(thinkingBox.locator('.thinking-label-text')).toHaveText('Reasoning');
  const gaps = await thinkingBox.evaluate(async (element) => {
    const activitySummaries = document.querySelectorAll<HTMLElement>('.assistant-activity-summary');
    const reference = document.querySelector<HTMLElement>(
      '.assistant-message-flow-item .rendered-markdown'
    );
    const tray = element.closest<HTMLElement>('.assistant-active-activity-tray');
    const viewport = tray?.querySelector<HTMLElement>('.assistant-active-activity-items');
    const thinkingViewport = element.querySelector<HTMLElement>('.thinking-content');
    const lastThinkingParagraph = [
      ...(thinkingViewport?.querySelectorAll<HTMLElement>('.thinking-text p') ?? []),
    ].at(-1);
    if (
      !activitySummaries[1] ||
      !activitySummaries[2] ||
      !reference ||
      !tray ||
      !viewport ||
      !thinkingViewport ||
      !lastThinkingParagraph
    ) {
      throw new Error('Thinking spacing fixtures are missing');
    }
    const samples: Array<{ boxTop: number; scrollTop: number; trayTop: number }> = [];
    for (let frame = 0; frame < 30 && element.isConnected; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      samples.push({
        boxTop: element.getBoundingClientRect().top,
        scrollTop: viewport.scrollTop,
        trayTop: viewport.getBoundingClientRect().top,
      });
    }
    return {
      boxTop: element.getBoundingClientRect().top,
      clientHeight: viewport.clientHeight,
      markdown:
        reference.getBoundingClientRect().top - activitySummaries[1].getBoundingClientRect().bottom,
      scrollHeight: viewport.scrollHeight,
      scrollTop: viewport.scrollTop,
      thinkingClientHeight: thinkingViewport.clientHeight,
      thinkingLastMarginBottom: Number.parseFloat(
        getComputedStyle(lastThinkingParagraph).marginBottom
      ),
      thinkingScrollHeight: thinkingViewport.scrollHeight,
      samples,
      thinking:
        element.getBoundingClientRect().top - activitySummaries[2].getBoundingClientRect().bottom,
      trayTop: viewport.getBoundingClientRect().top,
    };
  });
  expect(gaps.thinking).toBeCloseTo(gaps.markdown, 0);
  expect(gaps.scrollHeight).toBe(gaps.clientHeight);
  expect(gaps.thinkingScrollHeight).toBeGreaterThan(gaps.thinkingClientHeight);
  expect(gaps.thinkingLastMarginBottom).toBe(0);
  expect(gaps.scrollTop).toBe(0);
  expect(gaps.boxTop).toBeGreaterThanOrEqual(gaps.trayTop - 0.5);
  expect(gaps.samples.length).toBeGreaterThan(0);
  expect(gaps.samples.every((sample) => sample.scrollTop === 0)).toBe(true);
  expect(gaps.samples.every((sample) => sample.boxTop >= sample.trayTop - 0.5)).toBe(true);
});

for (const elapsedSeconds of [59, 60]) {
  test(`keeps loading text and timer fixed through every ellipsis phase at ${elapsedSeconds}s`, async ({
    page,
  }) => {
    const startedAt = new Date('2030-01-01T00:00:00Z');
    await page.clock.setFixedTime(startedAt);
    await page.setViewportSize({ width: 494, height: 800 });
    await page.goto('/e2e/harness/index.html?scenario=large-transcript&activeReasoningEntrance=1');
    await page.evaluate(() => {
      // SAFETY: This isolated harness exposes the fixture's message store and event transport.
      const harness = (
        window as typeof window & {
          __varroE2E: {
            getSessionMessages(id: string): MessageEntry[];
            replayServerEvent(event: ServerEvent): void;
          };
        }
      ).__varroE2E;
      const completed = harness
        .getSessionMessages('session-large-transcript')
        .flatMap((message) => message.parts)
        .find((part) => part.id === 'reasoning-bottom-follow-completed');
      if (completed?.type !== 'reasoning') throw new Error('Missing completed reasoning fixture');
      harness.replayServerEvent({
        type: 'message.part.updated',
        properties: { part: { ...completed, time: { start: Date.now() - 1, end: Date.now() } } },
      });
    });
    const loading = page.locator('.interactive-loading-row .loading-indicator');
    await expect(loading).toBeVisible();
    const dots = loading.locator('.chat-animated-ellipsis');
    await expect(dots).toHaveCSS('margin-left', '1px');
    expect(
      await dots.evaluate(
        (element) =>
          element.getBoundingClientRect().width / parseFloat(getComputedStyle(element).fontSize)
      )
    ).toBeCloseTo(1);
    await page.clock.setFixedTime(new Date(startedAt.getTime() + elapsedSeconds * 1000));
    const elapsedLabel = loading.locator('.loading-elapsed');
    if (elapsedSeconds < 60) {
      await expect(elapsedLabel).toHaveCount(0);
    } else {
      await expect(elapsedLabel).toHaveText('1m 00s');
      const gap = await elapsedLabel.evaluate(
        (element) =>
          element.getBoundingClientRect().left -
          element.previousElementSibling!.getBoundingClientRect().right
      );
      expect(gap).toBeCloseTo(6);
    }
    const samples = await loading.evaluate(async (element) => {
      const verb = element.querySelector('.loading-verb')!;
      const ellipsis = verb.querySelector('.chat-animated-ellipsis')!;
      const row = element.closest('.interactive-loading-row')!;
      const text = [...verb.childNodes].find(
        (node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim()
      );
      if (!text) throw new Error('Missing loading label text');
      const range = document.createRange();
      range.selectNodeContents(text);
      const result: Array<{
        dots: string;
        textTop: number;
        timerTop: number | null;
        labelHeight: number;
      }> = [];
      for (let frame = 0; frame < 90; frame += 1) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const rowTop = row.getBoundingClientRect().top;
        const timer = element.querySelector('.loading-elapsed');
        result.push({
          dots: getComputedStyle(ellipsis, '::after').content,
          textTop: range.getBoundingClientRect().top - rowTop,
          timerTop: timer ? timer.getBoundingClientRect().top - rowTop : null,
          labelHeight: verb.getBoundingClientRect().height,
        });
      }
      return result;
    });
    expect(new Set(samples.map((sample) => sample.dots)).size).toBe(4);
    for (const key of ['textTop', 'timerTop', 'labelHeight'] as const) {
      const values = samples.flatMap((sample) => (sample[key] === null ? [] : [sample[key]]));
      if (!values.length) continue;
      expect(
        Math.max(...values) - Math.min(...values),
        JSON.stringify({ key, samples })
      ).toBeLessThan(0.1);
    }
  });
}

test('collapses the hidden loading slot while an active tool is visible', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=tool-cards&activeTray=1&activeTrayCount=1');

  const activeTool = page.locator('.assistant-active-activity-item .chat-tool-invocation-part');
  const loading = page.locator('.interactive-loading-row .loading-indicator');
  await expect(activeTool).toBeVisible();
  await expect(loading).toBeHidden();
  await activeTool.evaluate(async (element) => {
    const item = element.closest('.assistant-active-activity-item');
    const row = element.closest('.interactive-item-container');
    await Promise.all(
      [...(item?.getAnimations() ?? []), ...(row?.getAnimations() ?? [])].map(
        (animation) => animation.finished
      )
    );
  });
  const measureGap = () =>
    activeTool.evaluate((element) => {
      const loadingVerb = document.querySelector<HTMLElement>(
        '.interactive-loading-row .loading-verb'
      );
      if (!loadingVerb) throw new Error('Thinking indicator is missing');
      return loadingVerb.getBoundingClientRect().top - element.getBoundingClientRect().bottom;
    });
  const toolGap = await measureGap();
  await expect(page.locator('.interactive-loading-row')).toHaveClass(/is-collapsed/);
  expect(
    await page.locator('.interactive-loading-row').evaluate((element) => element.clientHeight)
  ).toBe(0);
  const loadingSlotStyle = await page.locator('.interactive-loading-row').evaluate((element) => {
    const style = getComputedStyle(element);
    return { flexShrink: style.flexShrink, minHeight: style.minHeight };
  });
  expect(loadingSlotStyle).toEqual({ flexShrink: '0', minHeight: '0px' });

  await page.evaluate(() => {
    const harnessWindow = window as typeof window & {
      __varroE2E?: {
        getSessionMessages?: (id: string) => Array<{ info: Record<string, unknown> }>;
      };
    };
    const original = harnessWindow.__varroE2E
      ?.getSessionMessages?.('session-tool-cards')
      .find((message) => message.info.role === 'assistant');
    if (!original) throw new Error('Tool-card assistant fixture is missing');
    window.postMessage(
      {
        type: 'server/event',
        payload: {
          type: 'message.updated',
          properties: {
            info: {
              ...original.info,
              id: 'message-tool-cards-empty-assistant',
              time: { created: Date.now() },
            },
          },
        },
      },
      '*'
    );
  });

  const emptyRow = page.locator('[data-msg-id="message-tool-cards-empty-assistant"]');
  await expect(emptyRow).toBeAttached();
  await expect(emptyRow).toHaveClass(/interactive-item-render-empty/);
  expect((await emptyRow.boundingBox())?.height).toBe(0);
  expect(await measureGap()).toBe(toolGap);
});

test('keeps a debounced trailing tool row at zero height until the tool is visible', async ({
  page,
}) => {
  await page.clock.install();
  await page.clock.pauseAt(new Date('2030-01-01T00:00:00Z'));
  // Tools already running when a chat opens show at once, so the tool must arrive afterwards.
  await page.goto(
    '/e2e/harness/index.html?scenario=tool-cards-large-transcript&activeTray=1&activeTrayIndex=69&activeTrayCount=0'
  );
  const row = page.locator('[data-msg-id="message-tool-cards-assistant-69"]');
  const activeItem = page.locator('[data-activity-part-id="message-tool-cards-assistant-69-tool"]');
  await expect(row).toBeAttached();
  await page.clock.runFor(1_000);
  await expect(page.getByLabel('Loading messages')).toHaveCount(0);

  await page.evaluate(async () => {
    const delivered = new Promise((resolve) =>
      window.addEventListener('message', resolve, { once: true })
    );
    window.postMessage(
      {
        type: 'server/event',
        payload: {
          type: 'message.part.updated',
          properties: {
            part: {
              id: 'message-tool-cards-assistant-69-tool',
              sessionID: 'session-tool-cards-large-transcript',
              messageID: 'message-tool-cards-assistant-69',
              type: 'tool',
              callID: 'message-tool-cards-assistant-69-tool-call',
              tool: 'grep',
              state: {
                status: 'running',
                input: { pattern: 'virtualized-activity', path: 'src/webview' },
                title: 'Search virtualized activity',
                time: { start: Date.now() },
              },
            },
          },
        },
      },
      '*'
    );
    await delivered;
  });

  // Event batching adds a few frames to the 100 ms display delay.
  await page.clock.runFor(100);
  await expect(row).toHaveClass(/interactive-item-render-empty/);
  expect((await row.boundingBox())?.height).toBe(0);
  await expect(activeItem).toHaveCount(0);

  await page.clock.runFor(100);
  await expect(row).not.toHaveClass(/interactive-item-render-empty/);
  await expect(activeItem).toHaveCount(1);
  expect((await row.boundingBox())?.height).toBeGreaterThan(0);
});

test('image previews reserve stable 16:9 frames before loading', async ({ page }) => {
  await page.setViewportSize({ width: 486, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=blank');
  await expect(page.locator('.interactive-session')).toBeVisible();

  await page.locator('.interactive-session').evaluate((root) => {
    for (const isCarousel of [false, true]) {
      const figure = document.createElement('figure');
      figure.className = `chat-image-figure${isCarousel ? ' message-image-carousel-figure' : ''}`;
      const button = document.createElement('button');
      button.className = `chat-image-preview-trigger${isCarousel ? ' message-image-carousel-preview-trigger' : ''}`;
      const image = document.createElement('img');
      image.className = 'chat-image-img';
      button.append(image);
      figure.append(button);
      root.append(figure);
    }
  });

  const triggers = page.locator('.chat-image-preview-trigger');
  const measureFrames = () =>
    triggers.evaluateAll((elements) =>
      elements.map((element) => {
        const box = element.getBoundingClientRect();
        return { width: box.width, height: box.height };
      })
    );
  const beforeLoad = await measureFrames();
  expect(beforeLoad).toHaveLength(2);
  for (const frame of beforeLoad) {
    expect(frame.width / frame.height).toBeCloseTo(16 / 9, 2);
  }

  await triggers.locator('img').evaluateAll((images: HTMLImageElement[]) =>
    Promise.all(
      images.map((image) => {
        image.src =
          'data:image/svg+xml,' +
          encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="482" height="485"/>');
        return image.decode();
      })
    )
  );
  expect(await measureFrames()).toEqual(beforeLoad);
  const imageBoxes = await triggers.locator('img').evaluateAll((images) =>
    images.map((image) => {
      const box = image.getBoundingClientRect();
      return { width: box.width, height: box.height };
    })
  );
  expect(imageBoxes).toEqual(beforeLoad);

  await page.setViewportSize({ width: 1000, height: 800 });
  await expect.poll(async () => (await measureFrames())[0]?.width ?? 0).toBeGreaterThan(498);
  const resizedFrames = await measureFrames();
  const resizedFrame = resizedFrames[0];
  if (!resizedFrame) throw new Error('Image preview frame is missing');
  expect(resizedFrame.width).toBeGreaterThan(498);
  expect(resizedFrame.width / resizedFrame.height).toBeCloseTo(16 / 9, 2);
});

test('multi-image messages use one normalized responsive width', async ({ page }) => {
  await page.setViewportSize({ width: 552, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=blank');
  await expect(page.locator('.interactive-session')).toBeVisible();

  await page.locator('.interactive-session').evaluate((root) => {
    for (const text of ['Short', 'A longer message with image attachment chips']) {
      const turn = document.createElement('div');
      turn.className = 'chat-turn chat-turn-user';
      const card = document.createElement('div');
      card.className = 'value chat-turn-content chat-turn-card user-message-card';
      const content = document.createElement('div');
      content.className = 'rendered-markdown user-message-content-has-image';
      const message = document.createElement('p');
      message.className = 'user-message-text';
      message.textContent = text;
      const carousel = document.createElement('div');
      carousel.className = 'message-image-carousel';
      carousel.innerHTML = `
        <div class="message-image-carousel-frame">
          <div class="message-image-carousel-slide">
            <figure class="chat-image-figure message-image-carousel-figure">
              <button class="chat-image-preview-trigger message-image-carousel-preview-trigger">
                <img class="chat-image-img" />
              </button>
              <figcaption class="chat-image-caption message-image-carousel-caption-row">
                1 / 2 · Image 1 · image/png
              </figcaption>
            </figure>
          </div>
        </div>`;
      content.append(message, carousel);
      card.append(content);
      turn.append(card);
      root.append(turn);
    }
  });

  const cards = page.locator('.user-message-card:has(.message-image-carousel)');
  const frames = cards.locator('.message-image-carousel-preview-trigger');
  const cardWidths = await cards.evaluateAll((elements) =>
    elements.map((element) => element.getBoundingClientRect().width)
  );
  const frameWidths = await frames.evaluateAll((elements) =>
    elements.map((element) => element.getBoundingClientRect().width)
  );

  expect(cardWidths).toHaveLength(2);
  expect(frameWidths).toHaveLength(2);
  expect(cardWidths[0]).toBeCloseTo(cardWidths[1]!, 1);
  expect(frameWidths[0]).toBeCloseTo(frameWidths[1]!, 1);
});

test('many mixed-message image tiles shrink into one visible row', async ({ page }) => {
  await page.setViewportSize({ width: 486, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=blank');
  await expect(page.locator('.interactive-session')).toBeVisible();

  await page.locator('.interactive-session').evaluate((root) => {
    const turn = document.createElement('div');
    turn.className = 'chat-turn chat-turn-user';
    const card = document.createElement('div');
    card.className = 'value chat-turn-content chat-turn-card user-message-card';
    card.style.width = '350px';
    const content = document.createElement('div');
    content.className = 'rendered-markdown user-message-content-has-image';
    const leading = document.createElement('div');
    leading.className = 'user-message-leading-content';
    const tiles = document.createElement('div');
    tiles.className = 'user-message-image-tiles';
    for (let index = 0; index < 7; index += 1) {
      const tile = document.createElement('button');
      tile.className = 'user-message-image-tile';
      tiles.append(tile);
    }
    const bubble = document.createElement('div');
    bubble.className = 'user-message-image-text-bubble';
    bubble.textContent = 'Seven images';
    leading.append(tiles);
    content.append(leading, bubble);
    card.append(content);
    turn.append(card);
    root.append(turn);
  });

  const tileRow = page.locator('.user-message-image-tiles');
  const boxes = await tileRow.locator('.user-message-image-tile').evaluateAll((tiles) =>
    tiles.map((tile) => {
      const box = tile.getBoundingClientRect();
      return {
        left: box.left,
        top: box.top,
        right: box.right,
        width: box.width,
        height: box.height,
      };
    })
  );
  const rowBox = await tileRow.boundingBox();
  if (!rowBox) throw new Error('Image tile row is missing');

  expect(boxes).toHaveLength(7);
  expect(new Set(boxes.map((box) => box.top)).size).toBe(1);
  expect(boxes.every((box) => box.width < 72 && box.width >= 36)).toBe(true);
  expect(boxes.every((box) => Math.abs(box.width - box.height) < 0.5)).toBe(true);
  expect(boxes[0]!.left).toBeGreaterThanOrEqual(rowBox.x);
  expect(boxes[6]!.right).toBeLessThanOrEqual(rowBox.x + rowBox.width);
});

async function revealMixedImageTileRow(page: Page): Promise<Locator> {
  const row = page.locator('.interactive-request').filter({ hasText: 'Ten image tiles' }).last();
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await expect(row).toBeVisible();
  return row;
}

for (const singleImage of [false, true]) {
  test(`image prompt bubbles stay right-aligned on every resize frame, singleImage=${singleImage}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 486, height: 900 });
    await page.goto(
      `/e2e/harness/index.html?scenario=mixed-image-tiles${singleImage ? '&singleImage' : ''}`
    );
    const row = page.locator('[data-msg-id="message-mixed-image-tiles-user"]');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect(row).toBeVisible();
    await expect(page.locator('#root')).toHaveCSS('max-width', 'none');
    await row.evaluate((element) => {
      const samples: Array<{
        viewport: number;
        rootWidth: number;
        rowRight: number;
        bubbleRight: number;
      }> = [];
      const testWindow = window as typeof window & { imagePromptResizeSamples?: typeof samples };
      testWindow.imagePromptResizeSamples = samples;
      const sample = () => {
        const bubble = element.querySelector('.user-message-image-text-bubble')!;
        samples.push({
          viewport: window.innerWidth,
          rootWidth: document.getElementById('root')!.getBoundingClientRect().width,
          rowRight: element.getBoundingClientRect().right,
          bubbleRight: bubble.getBoundingClientRect().right,
        });
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });

    for (const width of [700, 950, 980, 1280, 1670, 1280, 980, 970, 960, 700, 486]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(async () => {
        for (let frame = 0; frame < 16; frame += 1) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        }
      });
    }

    const samples = await page.evaluate(
      () =>
        (
          window as typeof window & {
            imagePromptResizeSamples?: Array<{
              viewport: number;
              rootWidth: number;
              rowRight: number;
              bubbleRight: number;
            }>;
          }
        ).imagePromptResizeSamples ?? []
    );
    expect(samples.length).toBeGreaterThan(100);
    const misaligned = samples.filter(
      (sample) =>
        Math.abs(sample.viewport - sample.rootWidth) > 1 ||
        Math.abs(sample.rowRight - sample.bubbleRight) > 1
    );
    expect(misaligned).toEqual([]);
  });
}

test('keeps the sticky prompt opaque with a fading bottom edge through resize', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 486, height: 900 });
  await page.goto('/e2e/harness/index.html?scenario=sticky-preview');
  await page.locator('.interactive-list').evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    element.dispatchEvent(new Event('scroll'));
  });
  const overlay = page.locator('.latest-user-message-sticky-overlay');
  await expect(overlay).toBeVisible();
  for (const width of [1670, 486, 1280, 486]) {
    await page.setViewportSize({ width, height: 900 });
    const backgrounds = await overlay.evaluate((element) => {
      const background = getComputedStyle(
        element.querySelector('.latest-user-message-sticky-shell')!
      ).backgroundColor;
      return {
        expected: background,
        overlay: getComputedStyle(element).backgroundImage,
        overlayColor: getComputedStyle(element).backgroundColor,
        solid: getComputedStyle(element.querySelector('.latest-user-message-sticky-bottom-solid')!)
          .backgroundColor,
        tail: getComputedStyle(element.querySelector('.latest-user-message-sticky-bottom-fade')!)
          .backgroundColor,
        tailHeight: element
          .querySelector('.latest-user-message-sticky-bottom-fade')!
          .getBoundingClientRect().height,
      };
    });
    expect(backgrounds.solid).toBe(backgrounds.expected);
    expect(backgrounds.solid).not.toMatch(/rgba\(/);
    expect(backgrounds.tailHeight).toBeGreaterThan(0);
    expect(backgrounds.overlay).toBe(
      `linear-gradient(${backgrounds.expected} calc(100% - ${backgrounds.tailHeight}px), rgba(0, 0, 0, 0))`
    );
    expect(backgrounds.overlayColor).toBe('rgba(0, 0, 0, 0)');
    expect(backgrounds.tail).toBe('rgba(0, 0, 0, 0)');
  }
  await testInfo.attach('sticky-prompt-fade.png', {
    body: await overlay.screenshot({ path: testInfo.outputPath('sticky-prompt-fade.png') }),
    contentType: 'image/png',
  });
});

test('dot hover highlights the visible text bubble of an image prompt', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.goto('/e2e/harness/index.html?scenario=mixed-image-tiles');
  const row = await revealMixedImageTileRow(page);
  const bubble = row.locator('.user-message-image-text-bubble');
  const wrapper = row.locator('.user-message-card');
  const dot = page.getByRole('button', { name: /^Go to turn \d+: Ten image tiles/ });
  await page.mouse.move(600, 0);
  const restingBorder = await bubble.evaluate((element) => getComputedStyle(element).borderColor);
  const restingBox = await bubble.boundingBox();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await dot.hover();
    await expect(row).toHaveClass(/interactive-item-turn-hovered/);
    await expect
      .poll(() => bubble.evaluate((element) => getComputedStyle(element).borderColor))
      .not.toBe(restingBorder);
    expect(await wrapper.evaluate((element) => getComputedStyle(element).boxShadow)).toBe('none');
    expect(await bubble.boundingBox()).toEqual(restingBox);
    await page.mouse.move(600, 0);
    await expect
      .poll(() => bubble.evaluate((element) => getComputedStyle(element).borderColor))
      .toBe(restingBorder);
  }
  await bubble.hover();
  await expect(dot).toHaveClass(/is-hovered/);
});

test('anchors prompt numbers to the text bubble below image attachments', async ({ page }) => {
  await page.setViewportSize({ width: 486, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=mixed-image-tiles');

  const row = await revealMixedImageTileRow(page);
  await page.keyboard.down('Alt');
  const badge = row.locator('.prompt-number-badge');
  await expect(badge).toBeVisible();

  const geometry = await badge.evaluate((element) => {
    const bubble = element.closest('.user-message-image-text-bubble');
    if (!bubble) throw new Error('Prompt number is not anchored to the image message text bubble');
    const badgeBox = element.getBoundingClientRect();
    const bubbleBox = bubble.getBoundingClientRect();
    return {
      leftOffset: badgeBox.left - bubbleBox.left,
      topOffset: badgeBox.top - bubbleBox.top,
    };
  });
  await page.keyboard.up('Alt');

  expect(geometry.leftOffset).toBeCloseTo(1, 0);
  expect(geometry.topOffset).toBeCloseTo(-3, 0);
});

test('overflowing mixed-message image tiles navigate from controls on the left', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=mixed-image-tiles');

  const row = await revealMixedImageTileRow(page);
  const scroller = row.locator('.user-message-image-tiles');
  const previous = row.getByLabel('Previous attached images');
  const next = row.getByLabel('Next attached images');
  const tiles = scroller.locator('.user-message-image-tile');
  await expect(row).toBeVisible();
  await expect(tiles).toHaveCount(10);
  await expect(previous).toBeVisible();
  await expect(previous).toBeDisabled();
  await expect(next).toBeEnabled();
  expect(await scroller.evaluate((element) => element.scrollLeft)).toBe(0);

  await next.click();
  await expect.poll(() => scroller.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  await expect(previous).toBeEnabled();
  await expect
    .poll(() =>
      tiles.last().evaluate((tile) => {
        const tileBox = tile.getBoundingClientRect();
        const scrollerBox = tile.parentElement!.getBoundingClientRect();
        return tileBox.right <= scrollerBox.right + 1 && tileBox.left >= scrollerBox.left - 1;
      })
    )
    .toBe(true);
});

test('horizontal wheel input stays within overflowing mixed-message image tiles', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=mixed-image-tiles');

  const list = page.locator('.interactive-list');
  const row = await revealMixedImageTileRow(page);
  const scroller = row.getByRole('group', { name: 'Attached images' });
  await expect(row).toBeVisible();
  const listScrollTop = await list.evaluate((element) => element.scrollTop);
  const box = await scroller.boundingBox();
  if (!box) throw new Error('Image tile scroller is missing');

  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(160, 0);

  await expect.poll(() => scroller.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  expect(await list.evaluate((element) => element.scrollTop)).toBe(listScrollTop);

  const markerTop = await row.evaluate((element) => element.getBoundingClientRect().top);
  await page.setViewportSize({ width: 430, height: 800 });
  const resizedBox = await scroller.boundingBox();
  if (!resizedBox) throw new Error('Resized image tile scroller is missing');
  await page.mouse.move(resizedBox.x + resizedBox.width / 2, resizedBox.y + resizedBox.height / 2);
  await page.mouse.wheel(-160, 0);
  await expect
    .poll(() => row.evaluate((element) => element.getBoundingClientRect().top))
    .toBeCloseTo(markerTop, 0);
});

test('the first image message does not overlap the sticky prompt', async ({ page }) => {
  await page.setViewportSize({ width: 486, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=sticky-preview');
  await page.addStyleTag({
    content:
      '.interactive-item-entering.measured-entrance-active { animation-play-state: paused !important; }',
  });
  const list = page.locator('.interactive-list');
  await scrollToBottom(list);
  await expect(page.locator('.latest-user-message-sticky')).toBeVisible();

  await page.getByLabel('GitHub Copilot / GPT-5 mini').click();
  await page.getByText('GPT-4.1', { exact: true }).click();
  await expect(page.getByLabel('OpenAI / GPT-4.1')).toBeVisible();

  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.click();
  await composer.evaluate((node) => {
    const file = new File(
      ['<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"/>'],
      'message.svg',
      { type: 'image/svg+xml' }
    );
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);
    const event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, 'clipboardData', { value: dataTransfer });
    node.dispatchEvent(event);
  });
  await expect(page.locator('.chat-attachment-chip').filter({ hasText: 'Image' })).toBeVisible();

  await composer.fill('Image message appears immediately');
  await page.evaluate(() => {
    const bridgeWindow = window as Window & {
      __sendToExtension?: (message: unknown) => void | Promise<void>;
    };
    const sendToExtension = bridgeWindow.__sendToExtension;
    if (!sendToExtension) throw new Error('Extension bridge is missing');
    bridgeWindow.__sendToExtension = (message) => {
      const request = message as { type?: string; payload?: { path?: string } };
      if (request.type === 'api/request' && request.payload?.path?.includes('/prompt_async'))
        return;
      return sendToExtension(message);
    };
  });
  await page.keyboard.press('Enter');

  const row = page
    .locator('.interactive-request')
    .filter({ hasText: 'Image message appears immediately' })
    .last();
  const imageTile = row.locator('.user-message-image-tile');
  const previewSize = await imageTile.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return { width: box.width, height: box.height };
  });
  expect(previewSize).toEqual({ width: 72, height: 72 });
  const textBubble = row.locator('.user-message-image-text-bubble');
  const timestamp = row.locator('.message-sent-time');
  const restingBubbleBorder = await textBubble.evaluate(
    (element) => getComputedStyle(element).borderColor
  );
  await imageTile.hover();
  await expect
    .poll(() =>
      row.locator('.user-message-card').evaluate((element) => getComputedStyle(element).borderWidth)
    )
    .toBe('0px');
  await expect
    .poll(() => textBubble.evaluate((element) => getComputedStyle(element).borderColor))
    .toBe(restingBubbleBorder);
  await page.waitForTimeout(350);
  await expect(timestamp).not.toHaveClass(/is-visible/);

  await textBubble.hover();
  await expect
    .poll(() => textBubble.evaluate((element) => getComputedStyle(element).borderColor))
    .not.toBe(restingBubbleBorder);
  await expect(timestamp).toHaveClass(/is-visible/);

  await imageTile.click();
  const overlay = page.locator('.chat-image-preview-overlay');
  const closeButton = page.locator('.chat-image-preview-close');
  await expect(overlay).toBeVisible();
  const closeAlignment = await closeButton.evaluate((button) => {
    const buttonBox = button.getBoundingClientRect();
    const iconBox = button.querySelector('.ui-icon')!.getBoundingClientRect();
    return {
      horizontal: Math.abs(
        buttonBox.left + buttonBox.width / 2 - (iconBox.left + iconBox.width / 2)
      ),
      vertical: Math.abs(buttonBox.top + buttonBox.height / 2 - (iconBox.top + iconBox.height / 2)),
    };
  });
  expect(closeAlignment.horizontal).toBeLessThan(0.5);
  expect(closeAlignment.vertical).toBeLessThan(0.5);
  await expect(page.locator('.interactive-list')).not.toHaveClass(/editing-message/);
  await overlay.click({ position: { x: 8, y: 80 } });
  await expect(overlay).toHaveCount(0);
  await expect(page.locator('.interactive-list')).not.toHaveClass(/editing-message/);
  await expect(row).not.toHaveClass(/interactive-item-entering/);
  await expect
    .poll(() =>
      row.evaluate((element) => {
        const sticky = document.querySelector<HTMLElement>('.latest-user-message-sticky-overlay');
        const prompt = element.querySelector<HTMLElement>('.user-message-card');
        if (!sticky || !prompt) return 0;
        const stickyBox = sticky.getBoundingClientRect();
        return stickyBox.bottom - prompt.getBoundingClientRect().top;
      })
    )
    .toBeLessThanOrEqual(0);
});

test('sticky preview hides before the next prompt can overlap it', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=sticky-preview');

  const list = page.locator('.interactive-list');
  const sticky = page.locator('.latest-user-message-sticky');
  const nextPrompt = page.locator('[data-msg-id="message-sticky-user-2"] .user-message-card');

  await list.evaluate((element) => {
    const nextPromptElement = element.querySelector(
      '[data-msg-id="message-sticky-user-2"] .user-message-card'
    );
    if (!nextPromptElement) throw new Error('Next prompt is not mounted');
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
    element.scrollTop +=
      nextPromptElement.getBoundingClientRect().top -
      element.getBoundingClientRect().top -
      element.clientHeight -
      20;
    element.dispatchEvent(new Event('scroll'));
  });

  await expect(sticky).toBeVisible();
  await expect(sticky).toContainText('keep this prompt visible while the answer scrolls');
  const textClip = sticky.locator('.latest-user-message-sticky-text-clip');
  await expect(textClip).toHaveClass(/has-more-below/);
  const overflowFade = await textClip.evaluate((element) => {
    const text = element.querySelector('.latest-user-message-sticky-text');
    return {
      maskImage: text ? getComputedStyle(text).maskImage : 'none',
      overlayContent: getComputedStyle(element, '::after').content,
    };
  });
  expect(overflowFade.maskImage).not.toBe('none');
  expect(overflowFade.overlayContent).toBe('none');

  const resizeSamples = await page.locator('.chat-main-column-shell').evaluate(async (shell) => {
    const samples: Array<{
      stickyVisible: boolean;
      stickyBottom: number | null;
      lastStickyBottom: number;
      nextPromptTop: number;
    }> = [];
    let lastStickyBottom = Number.NEGATIVE_INFINITY;
    shell.style.maxWidth = 'none';
    for (let frame = 0; frame <= 20; frame += 1) {
      shell.style.width = `${760 - frame * 7}px`;
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const stickyElement = document.querySelector<HTMLElement>(
        '.latest-user-message-sticky-overlay'
      );
      const nextPromptElement = document.querySelector<HTMLElement>(
        '[data-msg-id="message-sticky-user-2"] .user-message-card'
      );
      if (!nextPromptElement) throw new Error('Next prompt is missing during resize');
      const stickyBottom = stickyElement?.getBoundingClientRect().bottom ?? null;
      if (stickyBottom !== null) lastStickyBottom = stickyBottom;
      samples.push({
        stickyVisible: stickyElement !== null,
        stickyBottom,
        lastStickyBottom,
        nextPromptTop: nextPromptElement.getBoundingClientRect().top,
      });
    }
    return samples;
  });
  await page.waitForTimeout(120);
  const firstHiddenResizeFrame = resizeSamples.findIndex((sample) => !sample.stickyVisible);
  if (firstHiddenResizeFrame >= 0) {
    expect(
      resizeSamples.slice(firstHiddenResizeFrame).every((sample) => !sample.stickyVisible),
      JSON.stringify(resizeSamples)
    ).toBe(true);
    const hiddenSample = resizeSamples[firstHiddenResizeFrame]!;
    expect(hiddenSample.nextPromptTop, JSON.stringify(resizeSamples)).toBeLessThanOrEqual(
      hiddenSample.lastStickyBottom
    );
  }
  for (const sample of resizeSamples.filter((entry) => entry.stickyVisible)) {
    expect(sample.nextPromptTop, JSON.stringify(resizeSamples)).toBeGreaterThanOrEqual(
      sample.stickyBottom!
    );
  }

  const gaps = await getE2EState(page, () => {
    const header = document.querySelector(
      '.interactive-session > .chat-header'
    ) as HTMLElement | null;
    const stickyElement = document.querySelector(
      '.latest-user-message-sticky-overlay'
    ) as HTMLElement | null;
    const nextPromptElement = document.querySelector(
      '[data-msg-id="message-sticky-user-2"] .user-message-card'
    ) as HTMLElement | null;
    if (!header || !stickyElement || !nextPromptElement) return null;
    const headerBox = header.getBoundingClientRect();
    const stickyBox = stickyElement.getBoundingClientRect();
    const promptBox = nextPromptElement.getBoundingClientRect();
    return {
      headerGap: stickyBox.top - headerBox.bottom,
      promptGap: promptBox.top - stickyBox.bottom,
    };
  });

  if (gaps) {
    expect(gaps.headerGap).toBeGreaterThanOrEqual(0);
    expect(gaps.promptGap).toBeGreaterThanOrEqual(0);
  }

  await scrollToBottom(list);

  await expect(sticky).toBeVisible();
  await expect(nextPrompt).toBeVisible();
});

test('model picker does not paint behind the sticky prompt', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=sticky-preview');

  const list = page.locator('.interactive-list');
  const sticky = page.locator('.latest-user-message-sticky');
  await list.evaluate((element) => {
    const nextPrompt = element.querySelector(
      '[data-msg-id="message-sticky-user-2"] .user-message-card'
    );
    if (!nextPrompt) throw new Error('Next prompt is not mounted');
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
    element.scrollTop +=
      nextPrompt.getBoundingClientRect().top -
      element.getBoundingClientRect().top -
      element.clientHeight -
      20;
    element.dispatchEvent(new Event('scroll'));
  });
  await expect(sticky).toBeVisible();

  await page.locator('.model-picker-btn').click();
  const menu = page.locator('.dropdown-menu');
  await expect(menu).toBeVisible();

  const paintOrder = await page.evaluate(() => {
    const menuElement = document.querySelector<HTMLElement>('.dropdown-menu');
    const stickyElement = document.querySelector<HTMLElement>('.latest-user-message-sticky');
    if (!menuElement || !stickyElement) throw new Error('Layered surfaces are missing');

    const menuBox = menuElement.getBoundingClientRect();
    const stickyBox = stickyElement.getBoundingClientRect();
    const overlapLeft = Math.max(menuBox.left, stickyBox.left);
    const overlapRight = Math.min(menuBox.right, stickyBox.right);
    const overlapTop = Math.max(menuBox.top, stickyBox.top);
    const overlapBottom = Math.min(menuBox.bottom, stickyBox.bottom);
    const overlapWidth = overlapRight - overlapLeft;
    const overlapHeight = overlapBottom - overlapTop;
    const surfacesOverlap = overlapWidth > 0 && overlapHeight > 0;
    const topElement = surfacesOverlap
      ? document.elementFromPoint(overlapLeft + overlapWidth / 2, overlapTop + overlapHeight / 2)
      : null;

    return {
      dropdownIsNotObscured: !surfacesOverlap || !!topElement?.closest('.dropdown-menu'),
    };
  });

  expect(paintOrder.dropdownIsNotObscured).toBe(true);
});

test('sticky preview follows live prompt geometry when the assistant row grows', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=sticky-preview');

  const list = page.locator('.interactive-list');
  const sticky = page.locator('.latest-user-message-sticky');
  const nextPrompt = page.locator('[data-msg-id="message-sticky-user-2"] .user-message-card');

  await page.locator('[data-msg-id="message-sticky-assistant-2"]').evaluate((row) => {
    row.setAttribute('style', 'padding-bottom: 600px');
  });
  await list.evaluate((element) => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
    element.scrollTop = Math.max(0, element.scrollTop - 100);
    element.dispatchEvent(new Event('scroll'));
  });
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
  await list.evaluate((element) => {
    const prompt = element.querySelector(
      '[data-msg-id="message-sticky-user-2"] .user-message-card'
    );
    if (!prompt) throw new Error('Next prompt is not mounted');
    element.scrollTop +=
      prompt.getBoundingClientRect().top - element.getBoundingClientRect().top - 70;
    element.dispatchEvent(new Event('scroll'));
  });
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  await expect
    .poll(() =>
      nextPrompt.evaluate((prompt) => {
        const scrollList = prompt.closest('.interactive-list');
        if (!scrollList) throw new Error('Message list is missing');
        return prompt.getBoundingClientRect().top - scrollList.getBoundingClientRect().top;
      })
    )
    .toBeCloseTo(70, 0);
  await expect(sticky).toHaveCount(0);

  await page.locator('[data-msg-id="message-sticky-assistant-1"]').evaluate((row) => {
    row.setAttribute('style', 'padding-bottom: 700px');
  });
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );

  const promptTop = await nextPrompt.evaluate((prompt) => {
    const scrollList = prompt.closest('.interactive-list');
    if (!scrollList) throw new Error('Message list is missing');
    return prompt.getBoundingClientRect().top - scrollList.getBoundingClientRect().top;
  });
  expect(promptTop).toBeGreaterThan(600);
  await expect(sticky).toBeVisible();
  await expect(sticky).toContainText('keep this prompt visible while the answer scrolls');
});

test('turn navigation marks the user prompt it navigates to as active', async ({ page }) => {
  await page.setViewportSize({ width: 1099, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=sticky-preview');

  const list = page.locator('.interactive-list');
  const rail = page.locator('.turn-navigation');
  const markers = page.locator('.turn-navigation-marker');
  const secondPrompt = page.locator('[data-msg-id="message-sticky-user-2"] .user-message-card');
  await expect(markers).toHaveCount(2);
  await expect(rail).toBeHidden();

  await page.setViewportSize({ width: 1100, height: 800 });
  await expect(rail).toBeVisible();
  const railClearance = await rail.evaluate((element) => {
    const shell = element.closest<HTMLElement>('.interactive-list-shell');
    const track = shell?.querySelector<HTMLElement>('.interactive-list-track');
    if (!shell || !track) throw new Error('Message list geometry is missing');
    const shellBounds = shell.getBoundingClientRect();
    const trackBounds = track.getBoundingClientRect();
    const railBounds = element.getBoundingClientRect();
    const dotRadius = 3.5;
    const dotCenter = railBounds.left + railBounds.width / 2;
    return {
      railInset: railBounds.left - shellBounds.left,
      edgeGap: dotCenter - dotRadius - shellBounds.left,
      accentGap: trackBounds.left - dotCenter - dotRadius,
    };
  });
  expect(railClearance.railInset).toBeCloseTo(8, 0);
  expect(railClearance.accentGap).toBeGreaterThanOrEqual(railClearance.edgeGap - 1);

  await list.evaluate((element) => {
    const firstAssistant = element.querySelector<HTMLElement>(
      '[data-msg-id="message-sticky-assistant-1"] .chat-turn-content'
    );
    if (!firstAssistant) throw new Error('First assistant bubble is missing');
    element.scrollTop +=
      firstAssistant.getBoundingClientRect().top - element.getBoundingClientRect().top - 12;
    element.dispatchEvent(new Event('scroll'));
  });
  await expect(markers.nth(0)).toHaveAttribute('aria-current', 'step');

  await markers.nth(1).click();

  await expect(secondPrompt).toBeInViewport();
  await expect(markers.nth(1)).toHaveAttribute('aria-current', 'step');
  await expect(markers.nth(0)).not.toHaveAttribute('aria-current', 'step');
});

test('virtualized sticky preview remains visible through active tool layout changes', async ({
  page,
}) => {
  // The 720-frame observation alone exceeds 30 seconds below 24 fps.
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 482, height: 1006 });
  await page.goto(
    '/e2e/harness/index.html?scenario=sticky-preview-large-transcript&longActiveTurn=1'
  );

  const sticky = page.locator('.latest-user-message-sticky');
  const source = page.locator('[data-msg-id="message-sticky-large-user-2"] .user-message-card');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await expect(source).toBeAttached();
  expect(
    await source.evaluate((element) => {
      const list = element.closest<HTMLElement>('.interactive-list');
      if (!list) throw new Error('Message list is missing');
      return element.getBoundingClientRect().bottom - list.getBoundingClientRect().top;
    })
  ).toBeLessThanOrEqual(0);
  await expect(sticky).toBeVisible();
  await expect(sticky).toContainText('Run a variety of virtualization verifications');
  const stickyText = await sticky.textContent();

  const samples = await page
    .locator('.interactive-list')
    .evaluate(async (_element, expectedText) => {
      const sessionID = 'session-sticky-preview-large';
      const messageID = 'sticky-live-assistant';
      const reasoning = {
        id: 'sticky-live-reasoning',
        sessionID,
        messageID,
        type: 'reasoning' as const,
        text: '',
        time: { start: Date.now() },
      };
      const tool = {
        id: 'sticky-live-tool',
        sessionID,
        messageID,
        type: 'tool' as const,
        callID: 'sticky-live-tool-call',
        tool: 'bash',
        state: {
          status: 'running' as const,
          input: { command: 'npm run verification' },
          title: 'npm run verification',
          time: { start: Date.now() },
        },
      };
      const postEvent = (type: string, properties: Record<string, unknown>) => {
        window.postMessage({ type: 'server/event', payload: { type, properties } }, '*');
      };
      postEvent('session.status', { sessionID, status: { type: 'busy' } });
      postEvent('message.updated', {
        info: {
          id: messageID,
          sessionID,
          role: 'assistant',
          parentID: 'message-sticky-large-user-2',
          time: { created: Date.now() },
          modelID: 'model-test',
          providerID: 'provider-test',
          mode: 'primary',
          path: { cwd: '/workspace', root: '/workspace' },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      });
      postEvent('message.part.updated', { part: reasoning });
      postEvent('message.part.delta', {
        sessionID,
        messageID,
        partID: reasoning.id,
        field: 'text',
        delta: 'Analyzing the virtualized transcript.',
      });

      const result: Array<string | null> = [];
      for (let frame = 0; frame < 720; frame += 1) {
        if (frame === 180) postEvent('message.part.updated', { part: tool });
        if (frame === 360) {
          postEvent('message.part.updated', {
            part: { ...reasoning, time: { ...reasoning.time, end: Date.now() } },
          });
        }
        if (frame === 540) {
          postEvent('message.part.updated', {
            part: {
              ...tool,
              state: {
                status: 'completed',
                input: tool.state.input,
                output: 'Passed',
                title: tool.state.title,
                metadata: {},
                time: { start: tool.state.time.start, end: Date.now() },
              },
            },
          });
        }
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const current = document.querySelector<HTMLElement>('.latest-user-message-sticky');
        result.push(
          current?.textContent?.includes(expectedText || '') ? current.textContent : null
        );
      }
      return result;
    }, stickyText);

  expect(
    samples.every((sample) => sample !== null),
    JSON.stringify(samples)
  ).toBe(true);
  await expect(sticky).toBeVisible();
});

test('virtualized append hides the sticky before its source enters the overlay', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 800 });
  await page.goto(
    '/e2e/harness/index.html?scenario=sticky-preview-large-transcript&longActiveTurn=1'
  );

  const sticky = page.locator('.latest-user-message-sticky-overlay');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await expect(sticky).toBeVisible();

  const prompt =
    'Keep this appended prompt clear of its sticky copy while a long virtualized assistant response begins streaming below it and moves the viewport.';
  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.fill(prompt);
  await page.evaluate(() => {
    const bridgeWindow = window as Window & {
      __sendToExtension?: (message: unknown) => void | Promise<void>;
    };
    const sendToExtension = bridgeWindow.__sendToExtension;
    if (!sendToExtension) throw new Error('Extension bridge is missing');
    bridgeWindow.__sendToExtension = (message) => {
      const request = message as { type?: string; payload?: { path?: string } };
      if (request.type === 'api/request' && request.payload?.path?.includes('/prompt_async')) {
        return;
      }
      return sendToExtension(message);
    };
  });
  await page.evaluate((expectedPrompt) => {
    const result: StickyAppendObservation = {
      frames: 0,
      sawSource: false,
      intrusions: [],
      done: false,
    };
    const sample = () => {
      result.frames += 1;
      const source = [...document.querySelectorAll<HTMLElement>('.user-message-card')].find(
        (element) => element.textContent?.includes(expectedPrompt)
      );
      result.sawSource ||= !!source;
      const overlay = document.querySelector<HTMLElement>('.latest-user-message-sticky-overlay');
      if (source && overlay) {
        const sourceRect = source.getBoundingClientRect();
        const overlayBottom = overlay.getBoundingClientRect().bottom;
        if (sourceRect.top < overlayBottom && sourceRect.bottom > overlayBottom) {
          result.intrusions.push({
            frame: result.frames,
            stickyId: overlay.getAttribute('data-sticky-msg-id'),
            sourceId: source.closest('[data-msg-id]')?.getAttribute('data-msg-id') ?? null,
            overlayBottom,
            sourceTop: sourceRect.top,
            sourceBottom: sourceRect.bottom,
          });
        }
      }
      if (result.frames >= 360) {
        result.done = true;
        return;
      }
      requestAnimationFrame(sample);
    };
    Object.assign(window, { stickyAppendObservation: result });
    requestAnimationFrame(sample);
  }, prompt);

  await page.keyboard.press('Enter');
  const source = page.locator('.user-message-card').filter({ hasText: prompt });
  await expect(source).toBeAttached();
  await source.evaluate((element) => {
    const sessionID = 'session-sticky-preview-large';
    const parentID = element.closest('[data-msg-id]')?.getAttribute('data-msg-id');
    if (!parentID) throw new Error('Optimistic prompt message ID is missing');
    const messageID = 'sticky-append-live-assistant';
    const postEvent = (type: string, properties: Record<string, unknown>) => {
      window.postMessage({ type: 'server/event', payload: { type, properties } }, '*');
    };
    postEvent('session.status', { sessionID, status: { type: 'busy' } });
    postEvent('message.updated', {
      info: {
        id: messageID,
        sessionID,
        role: 'assistant',
        parentID,
        time: { created: Date.now() },
        modelID: 'model-test',
        providerID: 'provider-test',
        mode: 'primary',
        path: { cwd: '/workspace', root: '/workspace' },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    });
    postEvent('message.part.updated', {
      part: {
        id: `${messageID}-text`,
        sessionID,
        messageID,
        type: 'text',
        text: '1. Streaming content starts extending the response.',
      },
    });
  });
  await page.waitForTimeout(300);
  await expect(sticky).toBeVisible();
  await page.evaluate(async () => {
    const sessionID = 'session-sticky-preview-large';
    const messageID = 'sticky-append-live-assistant';
    for (let sectionCount = 2; sectionCount <= 60; sectionCount += 1) {
      window.postMessage(
        {
          type: 'server/event',
          payload: {
            type: 'message.part.updated',
            properties: {
              part: {
                id: `${messageID}-text`,
                sessionID,
                messageID,
                type: 'text',
                text: Array.from(
                  { length: sectionCount },
                  (_, index) =>
                    `${String(index + 1)}. Streaming content keeps extending the response.`
                ).join('\n'),
              },
            },
          },
        },
        '*'
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  });
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as Window & {
              stickyAppendObservation?: StickyAppendObservation;
            }
          ).stickyAppendObservation?.done ?? false
      )
    )
    .toBe(true);
  const observation = await page.evaluate(
    () =>
      (
        window as Window & {
          stickyAppendObservation?: StickyAppendObservation;
        }
      ).stickyAppendObservation
  );

  expect(observation?.sawSource, JSON.stringify(observation)).toBe(true);
  expect(observation?.intrusions, JSON.stringify(observation)).toEqual([]);
});

test('first image prompt keeps its sticky preview until the source clears the overlay', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=sticky-preview-first-image&windowed=1');

  const list = page.locator('.interactive-list');
  const sticky = page.locator('.latest-user-message-sticky');
  await expect(sticky).toBeVisible();

  const result = await list.evaluate(async (element) => {
    const sourceSelector = '[data-msg-id="message-sticky-first-image-user"] .user-message-card';
    let sawSticky = false;
    let maxVisibleSourceHeight = 0;
    let maxSourceBeyondOverlay = 0;
    let lastStickyTop = 0;
    let lastStickyBottom = 0;
    for (let frame = 0; frame < 1_000; frame += 1) {
      const source = document.querySelector<HTMLElement>(sourceSelector);
      const listTop = element.getBoundingClientRect().top;
      const nearSource = !!source && source.getBoundingClientRect().bottom > listTop - 300;
      const delta = nearSource ? 2 : 80;
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -delta, bubbles: true }));
      element.scrollTop = Math.max(0, element.scrollTop - delta);
      element.dispatchEvent(new Event('scroll'));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

      const overlay = document.querySelector<HTMLElement>('.latest-user-message-sticky-overlay');
      const currentSource = document.querySelector<HTMLElement>(sourceSelector);
      if (overlay?.textContent?.includes('Sticky message overlap with message containing image')) {
        sawSticky = true;
        lastStickyTop =
          document
            .querySelector<HTMLElement>('.latest-user-message-sticky')
            ?.getBoundingClientRect().top ?? 0;
        lastStickyBottom = overlay.getBoundingClientRect().bottom;
      }
      if (!sawSticky) continue;
      if (sawSticky && !overlay && !currentSource) {
        return {
          hidden: true,
          seamless: false,
          reason: 'sticky hidden before source mounted',
          maxVisibleSourceHeight,
          maxSourceBeyondOverlay,
          sawSticky,
          scrollTop: element.scrollTop,
        };
      }
      if (!currentSource) continue;

      const sourceRect = currentSource.getBoundingClientRect();
      if (!overlay) {
        return {
          hidden: true,
          seamless: sourceRect.bottom >= lastStickyBottom - 4,
          reason:
            sourceRect.bottom >= lastStickyBottom - 4
              ? 'source cleared overlay'
              : 'sticky hidden before source cleared overlay',
          maxVisibleSourceHeight,
          maxSourceBeyondOverlay,
          sawSticky,
          scrollTop: element.scrollTop,
        };
      }
      if (sourceRect.bottom > listTop) {
        maxVisibleSourceHeight = Math.max(maxVisibleSourceHeight, sourceRect.bottom - listTop);
      }
      maxSourceBeyondOverlay = Math.max(
        maxSourceBeyondOverlay,
        sourceRect.bottom - overlay.getBoundingClientRect().bottom
      );
    }

    return {
      hidden: !document.querySelector('.latest-user-message-sticky-overlay'),
      seamless: false,
      maxVisibleSourceHeight,
      maxSourceBeyondOverlay,
      sawSticky,
      scrollTop: element.scrollTop,
      sourceTop: document.querySelector<HTMLElement>(sourceSelector)?.getBoundingClientRect().top,
      lastStickyTop,
      lastStickyBottom,
    };
  });

  expect(result.sawSticky, JSON.stringify(result)).toBe(true);
  expect(result.seamless, JSON.stringify(result)).toBe(true);
  expect(result.hidden, JSON.stringify(result)).toBe(true);
  expect(result.maxVisibleSourceHeight, JSON.stringify(result)).toBeGreaterThan(0);
  expect(result.maxSourceBeyondOverlay, JSON.stringify(result)).toBeLessThanOrEqual(0);
});

test('image sticky remains stable for a fractional upward wheel at its source boundary', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=sticky-preview-first-image&windowed=1');

  const list = page.locator('.interactive-list');
  const sticky = page.locator('.latest-user-message-sticky');
  await expect(sticky).toContainText('A later image prompt');

  const result = await list.evaluate(async (element) => {
    const sourceSelector = '[data-msg-id="message-sticky-later-image-user"] .user-message-card';
    for (let frame = 0; frame < 200; frame += 1) {
      const source = document.querySelector<HTMLElement>(sourceSelector);
      const listTop = element.getBoundingClientRect().top;
      if (source && source.getBoundingClientRect().bottom <= listTop) {
        const targetBottom = listTop - 0.5;
        element.scrollTop += source.getBoundingClientRect().bottom - targetBottom;
        element.dispatchEvent(new Event('scroll'));
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        let settledSource = document.querySelector<HTMLElement>(sourceSelector);
        if (!settledSource) continue;
        element.scrollTop += settledSource.getBoundingClientRect().bottom - targetBottom;
        element.dispatchEvent(new Event('scroll'));
        settledSource = document.querySelector<HTMLElement>(sourceSelector);
        if (!settledSource) continue;
        const boundaryBottom = listTop - 0.25;
        settledSource.style.transform = `translateY(${
          boundaryBottom - settledSource.getBoundingClientRect().bottom
        }px)`;
        const sourceBottomBefore = settledSource.getBoundingClientRect().bottom;
        const delta = 0.75;
        element.dispatchEvent(new WheelEvent('wheel', { deltaY: -delta, bubbles: true }));
        element.scrollTop = Math.max(0, element.scrollTop - delta);
        element.dispatchEvent(new Event('scroll'));
        let stickyVisibleFrames = 0;
        for (let settleFrame = 0; settleFrame < 6; settleFrame += 1) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          if (document.querySelector('.latest-user-message-sticky-overlay')) {
            stickyVisibleFrames += 1;
          }
        }
        return {
          boundaryBottom,
          projectedSourceBottom: sourceBottomBefore + delta,
          sourceBottomBefore,
          listTop,
          stickyVisible: !!document.querySelector('.latest-user-message-sticky-overlay'),
          stickyVisibleFrames,
        };
      }

      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -20, bubbles: true }));
      element.scrollTop = Math.max(0, element.scrollTop - 20);
      element.dispatchEvent(new Event('scroll'));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    return null;
  });

  expect(result).not.toBeNull();
  expect(result?.sourceBottomBefore).toBeCloseTo(
    result?.boundaryBottom ?? Number.POSITIVE_INFINITY,
    1
  );
  expect(result?.sourceBottomBefore).toBeLessThanOrEqual(result?.listTop ?? 0);
  expect(result?.projectedSourceBottom ?? Number.NEGATIVE_INFINITY).toBeGreaterThanOrEqual(
    (result?.listTop ?? Number.POSITIVE_INFINITY) - 0.5
  );
  expect(result?.stickyVisible, JSON.stringify(result)).toBe(true);
  expect(result?.stickyVisibleFrames, JSON.stringify(result)).toBe(6);
});

test('previous sticky returns during slow upward scrolling after the image prompt clears it', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=sticky-preview-first-image&windowed=1');

  const list = page.locator('.interactive-list');
  const sticky = page.locator('.latest-user-message-sticky');
  await expect(sticky).toContainText('A later image prompt');

  const result = await list.evaluate(async (element) => {
    const selector = '[data-msg-id="message-sticky-later-image-user"] .user-message-card';
    let source: HTMLElement | null = null;
    for (let frame = 0; frame < 200; frame += 1) {
      source = document.querySelector<HTMLElement>(selector);
      if (source) break;

      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -20, bubbles: true }));
      element.scrollTop = Math.max(0, element.scrollTop - 20);
      element.dispatchEvent(new Event('scroll'));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    if (!source) return null;

    const initialListRect = element.getBoundingClientRect();
    const overlay = document.querySelector<HTMLElement>('.latest-user-message-sticky-overlay');
    const stickyText = overlay?.querySelector<HTMLElement>('.latest-user-message-sticky-text');
    if (!overlay || !stickyText) return null;
    const textHeight = stickyText.getBoundingClientRect().height;
    const maximumTextHeight = Number.parseFloat(getComputedStyle(stickyText).maxHeight);
    const releaseTop =
      overlay.getBoundingClientRect().bottom -
      initialListRect.top +
      Math.max(0, maximumTextHeight - textHeight);

    element.scrollTop = Math.max(
      0,
      element.scrollTop + source.getBoundingClientRect().bottom - initialListRect.top + 4
    );
    element.dispatchEvent(new Event('scroll'));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

    let safeFrames = 0;
    let previousStickyFrames = 0;
    let missingPreviousStickyFrames = 0;
    let sourceTop = Number.NEGATIVE_INFINITY;
    for (let frame = 0; frame < 300; frame += 1) {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -4, bubbles: true }));
      element.scrollTop = Math.max(0, element.scrollTop - 4);
      element.dispatchEvent(new Event('scroll'));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

      const currentSource = document.querySelector<HTMLElement>(selector);
      if (!currentSource) return null;
      sourceTop = currentSource.getBoundingClientRect().top - element.getBoundingClientRect().top;
      if (sourceTop > releaseTop + 8) {
        safeFrames += 1;
        const visibleStickyText = document.querySelector<HTMLElement>(
          '.latest-user-message-sticky-overlay'
        )?.textContent;
        if (visibleStickyText?.includes('Sticky message overlap with message containing image')) {
          previousStickyFrames += 1;
        } else if (safeFrames > 2) {
          missingPreviousStickyFrames += 1;
        }
      }
      if (sourceTop >= releaseTop + 120) break;
    }

    return {
      missingPreviousStickyFrames,
      previousStickyFrames,
      releaseTop,
      safeFrames,
      sourceTop,
    };
  });

  expect(result).not.toBeNull();
  expect(result?.sourceTop).toBeGreaterThan((result?.releaseTop ?? 0) + 100);
  expect(result?.safeFrames).toBeGreaterThan(20);
  expect(result?.previousStickyFrames, JSON.stringify(result)).toBeGreaterThan(0);
  expect(result?.missingPreviousStickyFrames, JSON.stringify(result)).toBe(0);
  await expect(sticky).toBeVisible();
  await expect(sticky).toContainText('Sticky message overlap with message containing image');
});

test('sticky collision handoff does not blink across user message render variants', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=sticky-preview-render-variants');

  const list = page.locator('.interactive-list');
  const variants = ['plain', 'markdown', 'svg', 'terminal', 'selection', 'image', 'agent'];

  for (const variant of variants) {
    const messageId = `message-sticky-variant-${variant}-user`;
    const result = await list.evaluate(async (element, targetId) => {
      const selector = `[data-msg-id="${targetId}"] .user-message-card`;
      const source = document.querySelector<HTMLElement>(selector);
      if (!source) return { error: 'source missing' };

      element.scrollTop +=
        source.getBoundingClientRect().bottom - element.getBoundingClientRect().top + 8;
      element.dispatchEvent(new Event('scroll'));
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      );

      const initialOverlay = document.querySelector<HTMLElement>(
        `.latest-user-message-sticky-overlay[data-sticky-msg-id="${targetId}"]`
      );
      if (!initialOverlay) return { error: 'sticky missing' };

      let hidden = false;
      let reappeared = false;
      let prematureHide = false;
      let maxSourceBeyondOverlay = Number.NEGATIVE_INFINITY;
      let lastOverlayBottom = initialOverlay.getBoundingClientRect().bottom;
      const visibility: boolean[] = [];

      for (let frame = 0; frame < 160; frame += 1) {
        element.dispatchEvent(new WheelEvent('wheel', { deltaY: -4, bubbles: true }));
        element.scrollTop = Math.max(0, element.scrollTop - 4);
        element.dispatchEvent(new Event('scroll'));
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

        const currentSource = document.querySelector<HTMLElement>(selector);
        if (!currentSource) return { error: 'source unmounted' };
        const overlay = document.querySelector<HTMLElement>(
          `.latest-user-message-sticky-overlay[data-sticky-msg-id="${targetId}"]`
        );
        const sourceRect = currentSource.getBoundingClientRect();
        const isVisible = !!overlay;
        visibility.push(isVisible);

        if (overlay) {
          const overlayBottom = overlay.getBoundingClientRect().bottom;
          lastOverlayBottom = overlayBottom;
          maxSourceBeyondOverlay = Math.max(
            maxSourceBeyondOverlay,
            sourceRect.bottom - overlayBottom
          );
          if (hidden) reappeared = true;
        } else if (!hidden) {
          hidden = true;
          prematureHide = sourceRect.bottom < lastOverlayBottom - 1;
        }

        if (hidden && sourceRect.top > lastOverlayBottom + 8) break;
      }

      return {
        hidden,
        maxSourceBeyondOverlay,
        prematureHide,
        reappeared,
        transitions: visibility.reduce(
          (count, visible, index) =>
            index > 0 && visibility[index - 1] !== visible ? count + 1 : count,
          0
        ),
      };
    }, messageId);

    expect(result, variant).not.toHaveProperty('error');
    expect(result.hidden, JSON.stringify({ variant, result })).toBe(true);
    expect(result.prematureHide, JSON.stringify({ variant, result })).toBe(false);
    expect(result.reappeared, JSON.stringify({ variant, result })).toBe(false);
    expect(result.transitions, JSON.stringify({ variant, result })).toBe(1);
    expect(result.maxSourceBeyondOverlay, JSON.stringify({ variant, result })).toBeLessThanOrEqual(
      0
    );
  }
});

test('active streaming never covers the mounted first prompt with a sticky copy', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 800 });
  await page.goto(
    '/e2e/harness/index.html?scenario=sticky-preview-large-transcript&longActiveTurn=1'
  );

  const list = page.locator('.interactive-list');
  const firstPrompt = page.locator(
    '[data-msg-id="message-sticky-large-history-user"] .user-message-card'
  );
  await list.evaluate((element) => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
    element.scrollTop = 0;
    element.dispatchEvent(new Event('scroll'));
  });
  await expect(firstPrompt).toBeInViewport();
  await expect(page.locator('.latest-user-message-sticky-overlay')).toHaveCount(0);
  await page.waitForTimeout(600);

  const samples = await page.evaluate(async () => {
    const sessionID = 'session-sticky-preview-large';
    const messageID = 'message-sticky-first-prompt-live-assistant';
    const postEvent = (type: string, properties: Record<string, unknown>) => {
      window.postMessage({ type: 'server/event', payload: { type, properties } }, '*');
    };
    postEvent('session.status', { sessionID, status: { type: 'busy' } });
    postEvent('message.updated', {
      info: {
        id: messageID,
        sessionID,
        role: 'assistant',
        parentID: 'message-sticky-large-user-2',
        time: { created: Date.now() },
        modelID: 'model-test',
        providerID: 'provider-test',
        mode: 'primary',
        path: { cwd: '/workspace', root: '/workspace' },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    });
    postEvent('message.part.updated', {
      part: {
        id: `${messageID}-text`,
        sessionID,
        messageID,
        type: 'text',
        text: 'Streaming below the viewport must not cover the mounted first prompt.',
      },
    });

    const result: Array<{
      firstPromptBottom: number | null;
      listTop: number;
      stickyVisible: boolean;
    }> = [];
    for (let frame = 0; frame < 60; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const scrollList = document.querySelector<HTMLElement>('.interactive-list')!;
      const source = document.querySelector<HTMLElement>(
        '[data-msg-id="message-sticky-large-history-user"] .user-message-card'
      );
      result.push({
        firstPromptBottom: source?.getBoundingClientRect().bottom ?? null,
        listTop: scrollList.getBoundingClientRect().top,
        stickyVisible: !!document.querySelector('.latest-user-message-sticky-overlay'),
      });
    }
    return result;
  });

  expect(
    samples.some((sample) => sample.firstPromptBottom !== null),
    JSON.stringify(samples)
  ).toBe(true);
  expect(
    samples.every(
      (sample) =>
        sample.firstPromptBottom === null ||
        sample.firstPromptBottom <= sample.listTop ||
        !sample.stickyVisible
    ),
    JSON.stringify(samples)
  ).toBe(true);

  const slowApproach = await list.evaluate(async (element) => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: 300, bubbles: true }));
    element.scrollTop = 300;
    element.dispatchEvent(new Event('scroll'));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

    const result: Array<{
      firstPromptTop: number | null;
      listTop: number;
      scrollTop: number;
      stickyVisible: boolean;
    }> = [];
    for (let frame = 0; frame < 80; frame += 1) {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -4, bubbles: true }));
      element.scrollTop = Math.max(0, element.scrollTop - 4);
      element.dispatchEvent(new Event('scroll'));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const source = document.querySelector<HTMLElement>(
        '[data-msg-id="message-sticky-large-history-user"] .user-message-card'
      );
      result.push({
        firstPromptTop: source?.getBoundingClientRect().top ?? null,
        listTop: element.getBoundingClientRect().top,
        scrollTop: element.scrollTop,
        stickyVisible: !!document.querySelector('.latest-user-message-sticky-overlay'),
      });
      if (element.scrollTop === 0) break;
    }
    return result;
  });
  expect(slowApproach.at(-1)?.scrollTop, JSON.stringify(slowApproach)).toBe(0);
  expect(
    slowApproach.every(
      (sample) =>
        sample.firstPromptTop === null ||
        sample.firstPromptTop < sample.listTop ||
        !sample.stickyVisible
    ),
    JSON.stringify(slowApproach)
  ).toBe(true);
});

test('virtualized long sticky preview yields while scrolling at narrow width', async ({ page }) => {
  await page.setViewportSize({ width: 460, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=sticky-preview-large-transcript');

  const list = page.locator('.interactive-list');
  const nextPromptSelector = '[data-msg-id="message-sticky-large-user-2"] .user-message-card';
  const nextPrompt = page.locator(nextPromptSelector);
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await expect(nextPrompt).toBeAttached();

  await list.evaluate((element, selector) => {
    const prompt = element.querySelector(selector);
    if (!prompt) throw new Error('Next prompt is not mounted');
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
    element.scrollTop +=
      prompt.getBoundingClientRect().top -
      element.getBoundingClientRect().top -
      element.clientHeight -
      100;
    element.dispatchEvent(new Event('scroll'));
  }, nextPromptSelector);

  const result = await list.evaluate(async (element, selector) => {
    let sawSticky = false;
    let lastSafeGap: number | null = null;
    for (let frame = 0; frame < 1_000; frame += 1) {
      element.scrollTop += 4;
      element.dispatchEvent(new Event('scroll'));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

      const overlay = document.querySelector<HTMLElement>('.latest-user-message-sticky-overlay');
      const prompt = document.querySelector<HTMLElement>(selector);
      if (!prompt)
        return {
          overlap: true,
          stickyHidden: false,
          sawSticky,
          hideGapFromOverlay: null,
          reason: 'next prompt unmounted',
        };
      if (!overlay) {
        if (sawSticky) {
          return {
            overlap: false,
            stickyHidden: true,
            sawSticky,
            hideGapFromOverlay: lastSafeGap,
          };
        }
        continue;
      }
      sawSticky = true;

      const overlayBottom = overlay.getBoundingClientRect().bottom;
      const promptTop = prompt.getBoundingClientRect().top;
      const gap = promptTop - overlayBottom;
      if (promptTop < overlayBottom) {
        return {
          overlap: true,
          stickyHidden: false,
          sawSticky,
          hideGapFromOverlay: gap,
          overlayBottom,
          promptTop,
        };
      }
      lastSafeGap = gap;
    }
    return {
      overlap: false,
      stickyHidden: false,
      sawSticky,
      hideGapFromOverlay: null,
    };
  }, nextPromptSelector);

  expect(result.overlap, JSON.stringify(result)).toBe(false);
  expect(result.sawSticky, JSON.stringify(result)).toBe(true);
  expect(result.stickyHidden, JSON.stringify(result)).toBe(true);
  expect(result.hideGapFromOverlay, JSON.stringify(result)).not.toBeNull();
  expect(result.hideGapFromOverlay ?? Number.NEGATIVE_INFINITY).toBeGreaterThan(0);
  expect(result.hideGapFromOverlay ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(13);
  await expect(nextPrompt).toContainText('Continue if you have next steps');
});

test('sticky preview retains the real prompt across a synthetic compaction boundary', async ({
  page,
}) => {
  await page.setViewportSize({ width: 480, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=sticky-preview-large-transcript');

  const list = page.locator('.interactive-list');
  const compactionSelector = '[data-msg-id="message-sticky-large-compaction-user"]';
  await expect(page.locator(compactionSelector)).toBeAttached();
  await page.locator('[data-msg-id="message-sticky-large-assistant-1"]').evaluate((row) => {
    (row as HTMLElement).style.paddingBottom = '80px';
  });
  await list.evaluate((element, selector) => {
    const compaction = element.querySelector(selector);
    if (!compaction) throw new Error('Compaction boundary is not mounted');
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
    element.scrollTop +=
      compaction.getBoundingClientRect().top -
      element.getBoundingClientRect().top -
      element.clientHeight -
      100;
    element.dispatchEvent(new Event('scroll'));
  }, compactionSelector);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        )
      )
  );
  await expect(page.locator(compactionSelector)).toBeAttached();
  await list.evaluate(async (element, selector) => {
    let stableFrames = 0;
    for (let frame = 0; frame < 30; frame += 1) {
      const compaction = element.querySelector<HTMLElement>(selector);
      if (!compaction) throw new Error('Compaction boundary is not mounted');
      const delta =
        compaction.getBoundingClientRect().top - element.getBoundingClientRect().top - 140;
      if (Math.abs(delta) < 1) {
        stableFrames += 1;
        if (stableFrames >= 4) return;
      } else {
        stableFrames = 0;
        element.scrollTop += delta;
        element.dispatchEvent(new Event('scroll'));
      }
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
  }, compactionSelector);
  await expect(page.locator('.latest-user-message-sticky-overlay')).toBeVisible();
  const setupGeometry = await list.evaluate((element, selector) => {
    const compaction = document.querySelector<HTMLElement>(selector);
    const source = document.querySelector<HTMLElement>(
      '[data-msg-id="message-sticky-large-user-1"] .user-message-card'
    );
    const overlay = document.querySelector<HTMLElement>('.latest-user-message-sticky-overlay');
    const listTop = element.getBoundingClientRect().top;
    return {
      compactionTop: compaction ? compaction.getBoundingClientRect().top - listTop : null,
      sourceBottom: source ? source.getBoundingClientRect().bottom - listTop : null,
      stickyBottom: overlay ? overlay.getBoundingClientRect().bottom - listTop : null,
    };
  }, compactionSelector);
  expect(setupGeometry.stickyBottom, JSON.stringify(setupGeometry)).not.toBeNull();

  const result = await list.evaluate(async (element, selector) => {
    const initialOverlay = document.querySelector<HTMLElement>(
      '.latest-user-message-sticky-overlay'
    );
    const initialCompaction = document.querySelector<HTMLElement>(selector);
    let sawSticky = !!initialOverlay;
    const initialText = initialOverlay?.textContent;
    let lastSafeGap =
      initialOverlay && initialCompaction
        ? initialCompaction.getBoundingClientRect().top -
          initialOverlay.getBoundingClientRect().bottom
        : null;
    for (let frame = 0; frame < 100; frame += 1) {
      element.scrollTop += 32;
      element.dispatchEvent(new Event('scroll'));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

      const overlay = document.querySelector<HTMLElement>('.latest-user-message-sticky-overlay');
      const compaction = document.querySelector<HTMLElement>(selector);
      if (!compaction) return { overlap: true, sawSticky, lastSafeGap, reason: 'unmounted' };
      if (!overlay) {
        if (sawSticky)
          return { overlap: true, sawSticky, lastSafeGap, reason: 'sticky disappeared' };
        continue;
      }
      sawSticky = true;
      if (overlay.textContent !== initialText)
        return { overlap: true, sawSticky, lastSafeGap, reason: 'prompt changed' };
      const gap = compaction.getBoundingClientRect().top - overlay.getBoundingClientRect().bottom;
      if (compaction.getBoundingClientRect().bottom < element.getBoundingClientRect().top) {
        return { overlap: false, sawSticky, lastSafeGap, reason: 'compaction crossed' };
      }
      lastSafeGap = gap;
    }
    return { overlap: false, sawSticky, lastSafeGap, reason: 'sticky remained' };
  }, compactionSelector);

  expect(result.sawSticky, JSON.stringify(result)).toBe(true);
  expect(result.overlap, JSON.stringify(result)).toBe(false);
  expect(result.lastSafeGap, JSON.stringify(result)).not.toBeNull();
  expect(result.reason).toBe('compaction crossed');
});

test('sticky and visible-row geometry survive inline-file-change values and width reflow', async ({
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 900 });
  await page.goto('/e2e/harness/index.html?scenario=diff-preview-large-transcript&multiFileDiff=1');
  const list = page.locator('.interactive-list');
  await list.evaluate((element) => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
    element.scrollTop = element.scrollHeight * 0.55;
    element.dispatchEvent(new Event('scroll'));
  });
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
  const layouts = [
    { inline: true, width: 720 },
    { inline: false, width: 480 },
    { inline: true, width: 360 },
    { inline: false, width: 720 },
  ];
  for (const layout of layouts) {
    const samples = await list.evaluate(async (element, nextLayout) => {
      const initial = (
        window as Window & {
          __initialWebviewState?: {
            desktopSessionPaneSide?: 'left' | 'right';
            defaultPermissionMode?: 'default' | 'auto' | 'full';
          };
        }
      ).__initialWebviewState;
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'config/update',
            payload: {
              showFileDiffs: nextLayout.inline,
              showChangedFiles: false,
              desktopSessionPaneSide: initial?.desktopSessionPaneSide ?? 'right',
              defaultPermissionMode: initial?.defaultPermissionMode ?? 'auto',
            },
          },
        })
      );
      const shell = document.querySelector<HTMLElement>('.chat-main-column-shell');
      if (!shell) throw new Error('Chat shell is missing');
      shell.style.maxWidth = 'none';
      shell.style.width = `${nextLayout.width}px`;

      const result: Array<{
        stickyTop: number | null;
        collisionGap: number | null;
        mountedRows: number;
      }> = [];
      for (let frame = 0; frame < 12; frame += 1) {
        // The list restores its anchor in ResizeObserver, after animation callbacks and before paint.
        await new Promise<void>((resolve) => {
          const observer = new ResizeObserver(() => {
            observer.disconnect();
            resolve();
          });
          requestAnimationFrame(() => observer.observe(element));
        });
        const listRect = element.getBoundingClientRect();
        const overlay = document.querySelector<HTMLElement>('.latest-user-message-sticky-overlay');
        const nextPrompt = [...element.querySelectorAll<HTMLElement>('.user-message-card')].find(
          (candidate) => candidate.getBoundingClientRect().top > listRect.top
        );
        result.push({
          stickyTop: overlay ? overlay.getBoundingClientRect().top - listRect.top : null,
          collisionGap:
            overlay && nextPrompt
              ? nextPrompt.getBoundingClientRect().top - overlay.getBoundingClientRect().bottom
              : null,
          mountedRows: element.querySelectorAll('[data-msg-id]').length,
        });
      }
      return result;
    }, layout);

    for (const sample of samples) {
      if (sample.stickyTop !== null) {
        expect(Math.abs(sample.stickyTop), JSON.stringify({ layout, sample })).toBeLessThan(1);
      }
      if (sample.collisionGap !== null) {
        expect(sample.collisionGap, JSON.stringify({ layout, sample })).toBeGreaterThanOrEqual(-1);
      }
      expect(sample.mountedRows).toBeLessThan(120);
    }

    await page.waitForTimeout(180);
    const modeAnchor = await getVisibleMessageAnchor(list);
    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -32, bubbles: true }));
      element.scrollTop -= 32;
      element.dispatchEvent(new Event('scroll'));
    });
    const movementSamples = await sampleMessageTopAcrossFrames(list, modeAnchor.id, 6);
    for (const top of movementSamples) {
      expect(top, JSON.stringify({ layout, modeAnchor, movementSamples })).not.toBeNull();
      expect(
        Math.abs(top! - (modeAnchor.top + 32)),
        JSON.stringify({ layout, modeAnchor, movementSamples })
      ).toBeLessThan(2);
    }
  }
});

test('terminal attachment sticky preview navigates to its original message', async ({ page }) => {
  await page.setViewportSize({ width: 486, height: 1064 });
  await page.goto('/e2e/harness/index.html?scenario=sticky-preview-terminal-attachment&windowed=1');

  const list = page.locator('.interactive-list');
  const sticky = page.locator('.latest-user-message-sticky');
  const terminalCard = page.locator(
    '[data-msg-id="message-sticky-terminal-user"] .user-message-card'
  );
  const laterAssistant = page.locator('[data-msg-id="message-sticky-terminal-assistant-32"]');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await expect(page.locator('[data-msg-id="message-sticky-terminal-older-user"]')).toHaveCount(0);

  await expect(laterAssistant).toBeInViewport();
  await expect(sticky).toContainText('Terminal: zsh');
  const outerScrollTop = await installOuterScrollSentinel(page);

  const clickFrames = await sticky.evaluate(async (card) => {
    (card as HTMLElement).click();
    const samples: Array<{
      scrollTop: number;
      stickyVisible: boolean;
      targetTop: number | null;
      stickyGap: number;
    }> = [];
    for (let frame = 0; frame < 30; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const scrollList = document.querySelector<HTMLElement>('.interactive-list')!;
      const target = document.querySelector<HTMLElement>(
        '[data-msg-id="message-sticky-terminal-user"] .user-message-card'
      );
      const track = scrollList.querySelector<HTMLElement>('.interactive-list-track')!;
      samples.push({
        scrollTop: scrollList.scrollTop,
        stickyVisible: !!document.querySelector('.latest-user-message-sticky-overlay'),
        targetTop: target
          ? target.getBoundingClientRect().top - scrollList.getBoundingClientRect().top
          : null,
        stickyGap: Number.parseFloat(
          getComputedStyle(track).getPropertyValue('--latest-user-message-sticky-gap')
        ),
      });
    }
    return samples;
  });
  expect(
    clickFrames.every(
      ({ stickyVisible, targetTop, stickyGap }) =>
        !stickyVisible && targetTop !== null && Math.abs(targetTop - stickyGap) <= 1
    ),
    JSON.stringify(clickFrames)
  ).toBe(true);
  await expect
    .poll(() =>
      getStickyMessageAlignment(terminalCard).then((geometry) => Math.abs(geometry.delta))
    )
    .toBeLessThanOrEqual(1);
  expect(await page.locator('#root').evaluate((root) => root.scrollTop)).toBe(outerScrollTop);
  await expect(terminalCard).toBeInViewport();

  await terminalCard.evaluate((card) => (card as HTMLElement).click());
  await expect(list).toHaveClass(/editing-message/);
  const editedRow = page.locator('[data-msg-id="message-sticky-terminal-user"]');
  await expect(page.locator('.inline-edit-composer-slot .interactive-input-part')).toBeVisible();
  // Editing owns visibility after the aligned card is clicked; this is not a sticky-gap assertion.
  await expect
    .poll(() =>
      editedRow.evaluate((row) => {
        const scrollList = row.closest<HTMLElement>('.interactive-list')!;
        return row.getBoundingClientRect().top - scrollList.getBoundingClientRect().top;
      })
    )
    .toBeGreaterThanOrEqual(0);
});

test('a wheel landing back at the pre-End position restores the sticky prompt', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 1064 });
  await page.goto(
    '/e2e/harness/index.html?scenario=sticky-preview-terminal-attachment&windowed=1&deferHistory=1&messagePageSize=50'
  );
  const list = page.locator('.interactive-list');
  const sticky = page.locator('.latest-user-message-sticky-clickable');
  await expect(sticky).toContainText('Terminal: zsh');
  await list.focus();
  await list.evaluate((el) => {
    el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -420 }));
    el.scrollTop -= 420;
  });
  await waitForAnimationFrames(page, 4);
  await expect(sticky).toContainText('Terminal: zsh');

  // The wheel predicts a collision, but End runs before Chromium applies the delta.
  // Both writes share one scroll event at the last published position.
  const movement = await list.evaluate((el) => {
    const start = el.scrollTop;
    el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -420 }));
    el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'End' }));
    const end = el.scrollTop;
    el.scrollTop -= 420;
    return { down: end - start, net: el.scrollTop - start };
  });
  expect(movement).toEqual({ down: 420, net: 0 });
  await waitForAnimationFrames(page, 3);
  await expect(sticky).toContainText('Terminal: zsh');
});

test('loaded sticky navigation takes ownership from a pending history request', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 1064 });
  await page.goto(
    '/e2e/harness/index.html?scenario=sticky-preview-terminal-attachment&windowed=1&deferHistory=1&messagePageSize=50'
  );

  const list = page.locator('.interactive-list');
  const sticky = page.locator('.latest-user-message-sticky-clickable');
  const terminalCard = page.locator(
    '[data-msg-id="message-sticky-terminal-user"] .user-message-card'
  );
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await expect(sticky).toContainText('Terminal: zsh');
  await expect(list).toBeVisible();
  await expect.poll(() => getListDistanceFromBottom(page)).toBe(0);

  await list.focus();
  const box = await list.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  const pendingHistoryRequestCount = () =>
    page.evaluate(() => {
      const harness = window as typeof window & {
        __varroE2E?: { pendingHistoryRequestCount?: () => number };
      };
      return harness.__varroE2E?.pendingHistoryRequestCount?.() ?? 0;
    });
  // One step enters the prefetch range. Wait for its full movement before End.
  await page.mouse.wheel(0, -420);
  await expect.poll(() => getListDistanceFromBottom(page)).toBe(420);
  await expect.poll(pendingHistoryRequestCount).toBe(1);
  await list.press('End');
  await expect.poll(() => getListDistanceFromBottom(page)).toBe(0);
  await expect(sticky).toContainText('Terminal: zsh');
  const before = await list.evaluate((element) => element.scrollTop);
  await sticky.click();
  const after = await list.evaluate((element) => element.scrollTop);

  expect(after).not.toBe(before);
  await expect
    .poll(() =>
      getStickyMessageAlignment(terminalCard).then((geometry) => Math.abs(geometry.delta))
    )
    .toBeLessThanOrEqual(1);
  await expect(sticky).toHaveCount(0);

  await page.evaluate(() => {
    const harness = window as typeof window & {
      __varroE2E?: { releaseHistoryRequests?: () => void };
    };
    harness.__varroE2E?.releaseHistoryRequests?.();
  });
});
