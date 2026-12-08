import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { MessageEntry } from '../../src/webview/types';
import { installPlaybackCapture } from './helpers';
import {
  claudeAgentStep,
  claudeEdit,
  claudeRead,
  claudeShell,
  claudeSubagent,
  claudeWrite,
} from '../../src/webview/components/message-list/chat-files.test-utils';

const sessionId = 'session-search';
const created = 1_780_000_000_000;

function history(): MessageEntry[] {
  return Array.from({ length: 130 }, (_, index) => {
    const turn = index + 1;
    const userId = `prompt-${turn}`;
    const assistantId = `answer-${turn}`;
    return [
      {
        info: {
          id: userId,
          sessionID: sessionId,
          role: 'user' as const,
          agent: 'build',
          model: { providerID: 'test', modelID: 'test' },
          time: { created: created + turn * 10 },
        },
        parts: [
          {
            id: `text-${userId}`,
            messageID: userId,
            sessionID: sessionId,
            type: 'text' as const,
            text: turn === 4 ? 'Archival prompt needle' : `Question number ${turn}.`,
          },
        ],
      },
      {
        info: {
          id: assistantId,
          parentID: userId,
          sessionID: sessionId,
          role: 'assistant' as const,
          mode: 'build',
          agent: 'build',
          providerID: 'test',
          modelID: 'test',
          time: { created: created + turn * 10 + 1, completed: created + turn * 10 + 2 },
          finish: 'stop',
          path: { cwd: '/workspace', root: '/workspace' },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [
          {
            id: `text-${assistantId}`,
            messageID: assistantId,
            sessionID: sessionId,
            type: 'text' as const,
            text: `${turn === 6 ? 'Archival response needle' : `Response number ${turn}.`}\n\n${'A paragraph of response content that wraps naturally in narrow views. '.repeat(12)}`,
          },
        ],
      },
    ];
  }).flat();
}

async function loadSession(
  page: Page,
  initialMessages = history(),
  theme: 'dark' | 'light' = 'dark',
  /** Absolute paths that the editor reports as no longer existing. */
  missingPaths: readonly string[] = []
) {
  await installPlaybackCapture(page, {
    session: {
      id: sessionId,
      projectID: 'test',
      directory: '/workspace',
      title: 'Session search',
      version: '1',
      time: { created, updated: created },
    },
    initialMessages,
  });
  const missing = missingPaths.map((path) => `&missingPath=${encodeURIComponent(path)}`).join('');
  await page.goto(
    `/e2e/harness/index.html?scenario=session-playback&windowed=1&theme=${theme}${missing}`
  );
  await expect(page.locator(`[data-msg-id="${initialMessages.at(-1)!.info.id}"]`)).toBeVisible();
}

function mixedSearchHistory() {
  return history().filter(({ info }) =>
    info.role === 'user'
      ? info.id === 'prompt-1' || info.id === 'prompt-2'
      : Number(info.id.slice('answer-'.length)) <= 14
  );
}

for (const theme of ['dark', 'light'] as const) {
  test(`browses all prompts and jumps to unloaded history in the ${theme} theme`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 486, height: 850 });
    await loadSession(page, history(), theme);
    const latest = page.locator('[data-msg-id="answer-130"]');
    const before = await latest.evaluate((element) => element.getBoundingClientRect().top);
    await expect(page.locator('[data-msg-id="prompt-4"]')).toHaveCount(0);
    await page.locator('.rich-composer').first().focus();
    await page.keyboard.press('Meta+f');
    await page.getByRole('combobox').fill('archival');
    await expect(page.getByRole('option')).toHaveCount(2);
    const toggle = page.getByRole('button', { name: 'All prompts', exact: true });
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    const input = page.getByRole('combobox', { name: 'Search prompts', exact: true });
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('archival');
    await expect(page.getByRole('option')).toHaveCount(1);
    await page.getByRole('button', { name: 'Clear search' }).click();
    await expect(page.getByRole('option')).toHaveCount(130);
    await expect(
      page.getByRole('search', { name: 'Search this session' }).getByRole('status')
    ).toHaveText('130 prompts');
    await expect(page.getByRole('group', { name: 'Assistant responses' })).toHaveCount(0);
    await expect(page.getByRole('option').first()).toHaveAccessibleName(
      'Prompt: Question number 130.'
    );
    await expect(page.locator('.session-search-result mark')).toHaveCount(0);
    expect(await latest.evaluate((element) => element.getBoundingClientRect().top)).toBeCloseTo(
      before,
      0
    );
    await page.screenshot({ path: testInfo.outputPath(`all-prompts-${theme}.png`) });
    const oldPrompt = page.getByRole('option', {
      name: 'Prompt: Archival prompt needle',
      exact: true,
    });
    await oldPrompt.scrollIntoViewIfNeeded();
    const scrollTop = await page
      .locator('.session-search-results')
      .evaluate((element) => element.scrollTop);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Meta+f');
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(input).toHaveValue('');
    await expect
      .poll(() => page.locator('.session-search-results').evaluate((element) => element.scrollTop))
      .toBe(scrollTop);
    await oldPrompt.click();
    await expect(page.getByRole('search', { name: 'Search this session' })).toHaveCount(0);
    await expect(page.locator('[data-msg-id="prompt-4"]')).toBeVisible();
  });

  test(`search panel uses the shared divider and fades into chat in the ${theme} theme`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 520, height: 800 });
    await loadSession(page, history(), theme);
    await page.locator('.rich-composer').first().focus();
    await page.keyboard.press('Meta+f');
    await page.getByRole('combobox', { name: 'Search prompts and responses' }).fill('archival');
    await expect(page.getByRole('option')).toHaveCount(2);
    const panel = page.getByRole('search', { name: 'Search this session' });
    await expect(panel).toBeVisible();
    const appearance = await panel.evaluate((element) => {
      const style = getComputedStyle(element);
      const divider = document.querySelector('.chat-header')!;
      const inputFadeElement = document.querySelector(
        '.interactive-list-shell > .interactive-list-bottom-fade-wrap .interactive-list-bottom-fade-gradient'
      )!;
      const inputFade = getComputedStyle(inputFadeElement);
      const fadeElement = element.querySelector('.interactive-list-bottom-fade-wrap')!;
      const fade = getComputedStyle(fadeElement);
      const gradientElement = fadeElement.querySelector('.interactive-list-bottom-fade-gradient')!;
      const box = element.getBoundingClientRect();
      const fadeBox = fadeElement.getBoundingClientRect();
      const underneath = document.elementFromPoint(box.x + box.width / 2, box.bottom + 8);
      return {
        border: style.borderBottomColor,
        divider: getComputedStyle(divider).borderBottomColor,
        shadow: style.boxShadow,
        fade: getComputedStyle(gradientElement).backgroundImage,
        inputFade: inputFade.backgroundImage,
        gradientHeight: gradientElement.getBoundingClientRect().height,
        inputFadeHeight: inputFadeElement.getBoundingClientRect().height,
        hasSolidGap: fadeElement.querySelector('.chat-content-fade-solid-gap') !== null,
        fadeHeight: fadeBox.height,
        fadePointerEvents: fade.pointerEvents,
        fadeTop: fadeBox.top,
        panelBottom: box.bottom,
        mirrored: fade.transform,
        gradientTop: gradientElement.getBoundingClientRect().top,
        clipping: getComputedStyle(element.parentElement!).overflow,
        passesPointerThrough: !element.contains(underneath),
      };
    });
    expect(appearance.border).toBe(appearance.divider);
    expect(appearance.shadow).toBe('none');
    expect(appearance.fade).toBe(appearance.inputFade);
    expect(appearance.gradientHeight).toBe(appearance.inputFadeHeight * 2);
    expect(appearance.hasSolidGap).toBe(false);
    expect(appearance.fadeHeight).toBe(appearance.gradientHeight);
    expect(appearance.mirrored).toBe('matrix(-1, 0, 0, -1, 0, 0)');
    expect(appearance.gradientTop).toBeCloseTo(appearance.panelBottom, 2);
    expect(appearance.fadePointerEvents).toBe('none');
    expect(appearance.fadeTop).toBeCloseTo(appearance.panelBottom, 2);
    expect(appearance.clipping).toBe('clip');
    expect(appearance.passesPointerThrough).toBe(true);
    await expect(panel).toHaveCSS('border-top-width', '0px');
    await expect(panel).toHaveCSS('border-bottom-width', '1px');
    await page.screenshot({ path: testInfo.outputPath(`search-panel-${theme}.png`) });
  });
}

for (const destination of [
  { query: 'archival prompt', id: 'prompt-4', role: 'Prompt', shortcut: 'Meta+f' },
  { query: 'archival response', id: 'answer-6', role: 'Response', shortcut: 'Control+f' },
]) {
  test(`search navigates to an unloaded ${destination.role.toLowerCase()} without moving while typing`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setViewportSize({ width: 486, height: 850 });
    await loadSession(page);
    const list = page.locator('.interactive-list');
    const latest = page.locator('[data-msg-id="answer-130"]');
    await expect(latest).toBeVisible();
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect(page.locator(`[data-msg-id="${destination.id}"]`)).toHaveCount(0);
    const composer = page.locator('.rich-composer').first();
    await composer.focus();
    const before = await latest.evaluate((element) => element.getBoundingClientRect().top);
    const mountedBefore = await page.locator('[data-msg-id]').count();
    await page.keyboard.press(destination.shortcut);
    const input = page.getByRole('combobox', { name: 'Search prompts and responses' });
    await expect(input).toBeFocused();
    const panel = page.getByRole('search', { name: 'Search this session' });
    const panelBox = await panel.boundingBox();
    const shellBox = await page.locator('.interactive-list-shell').boundingBox();
    expect(panelBox!.width).toBeCloseTo(shellBox!.width, 0);
    expect(panelBox!.x).toBeCloseTo(shellBox!.x, 0);
    await input.fill(destination.query);
    const result = page.getByRole('option', { name: new RegExp(`^${destination.role}:`) });
    await expect(result).toHaveCount(1);
    await expect(page.locator('.session-search-status')).not.toContainText('Searching history');
    expect(await latest.evaluate((element) => element.getBoundingClientRect().top)).toBeCloseTo(
      before,
      0
    );
    expect(await page.locator('[data-msg-id]').count()).toBe(mountedBefore);
    if (destination.role === 'Response') {
      await input.press('ArrowDown');
      await input.press('Enter');
    } else {
      await result.click();
    }
    await expect(panel).toHaveCount(0);
    const target = page.locator(`[data-msg-id="${destination.id}"]`);
    await expect(target).toBeVisible();
    await expect(
      target
        .locator('.session-search-destination')
        .or(target.and(page.locator('.session-search-destination')))
    ).toBeVisible();
    const offset = () =>
      target
        .locator('.chat-turn-content')
        .first()
        .evaluate(
          (element) =>
            element.getBoundingClientRect().top -
            element.closest('.interactive-list')!.getBoundingClientRect().top
        );
    await expect.poll(offset).toBeCloseTo(8, 0);
    const arrived = await target.evaluate((element) => element.getBoundingClientRect().top);
    await page.waitForTimeout(1100);
    expect(await target.evaluate((element) => element.getBoundingClientRect().top)).toBeCloseTo(
      arrived,
      0
    );
    await expect(composer).toBeFocused();
    await page.keyboard.press(destination.shortcut);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(destination.query);
    await expect(result).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(page.locator('.session-search')).toHaveCount(0);
    await expect(composer).toBeFocused();
    expect(await target.evaluate((element) => element.getBoundingClientRect().top)).toBeCloseTo(
      arrived,
      0
    );
    await page.keyboard.press(destination.shortcut);
    await expect(input).toHaveValue(destination.query);
    const composerBox = await composer.boundingBox();
    await page.mouse.click(composerBox!.x + 20, composerBox!.y + composerBox!.height / 2);
    await expect(panel).toHaveCount(0);
    await expect(composer).toBeFocused();
    await page.keyboard.press(destination.shortcut);
    await expect(input).toHaveValue(destination.query);
    await page.keyboard.press('Escape');
    await expect(list).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test('groups prompt matches first with distinct full-width cards at narrow and wide sizes', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 486, height: 850 });
  await loadSession(page);
  await page.locator('.rich-composer').first().focus();
  await page.keyboard.press('Meta+f');
  await page.getByRole('combobox', { name: 'Search prompts and responses' }).fill('archival');
  const options = page.getByRole('option');
  await expect(options).toHaveCount(2);
  await expect(options.first()).toHaveClass(/is-prompt/);
  await expect(options.first()).toContainText('Archival prompt');
  await expect(options.last()).toContainText('Archival response');
  await expect(options.first()).toHaveAccessibleName(/^Prompt: /);
  await expect(options.last()).toHaveAccessibleName(/^Response: /);
  await expect(page.locator('.session-search-result .ui-icon')).toHaveCount(2);
  await expect(page.locator('.session-search-role')).toHaveCount(0);
  await expect(page.locator('.session-search-group')).toHaveText([
    'Your prompts1',
    'Assistant responses1',
  ]);
  const groupIconColors = await page
    .locator('.session-search-group-label .ui-icon')
    .evaluateAll((elements) => elements.map((element) => getComputedStyle(element).color));
  expect(groupIconColors).toHaveLength(2);
  expect(groupIconColors[0]).toBe(groupIconColors[1]);
  await expect(options.first()).toHaveCSS('border-width', '1px');
  await expect(options.first()).toHaveCSS('box-shadow', 'none');
  const backgrounds = await options.evaluateAll((elements) =>
    elements.map((element) => getComputedStyle(element).backgroundColor)
  );
  expect(backgrounds[0]).not.toBe(backgrounds[1]);
  const resultStyles = await options.evaluateAll((elements) =>
    elements.map((element) => {
      const style = getComputedStyle(element);
      return { radius: style.borderRadius, weight: style.fontWeight };
    })
  );
  expect(resultStyles[0]?.radius).not.toBe(resultStyles[1]?.radius);
  expect(resultStyles[0]?.weight).toBe('400');
  expect(resultStyles[1]?.weight).toBe('400');
  await options.last().hover();
  await expect(options.last()).toHaveAttribute('aria-selected', 'true');
  await expect(options.last().locator('.session-search-open-icon')).toHaveCSS('opacity', '1');
  await page.keyboard.press('ArrowUp');
  await expect(options.first()).toHaveAttribute('aria-selected', 'true');
  await expect(options.last().locator('.session-search-open-icon')).toHaveCSS('opacity', '0');
  await page.keyboard.press('ArrowDown');
  await expect(options.last()).toHaveAttribute('aria-selected', 'true');
  await expect(options.last()).toHaveCSS('border-width', '1px');
  await expect(options.last()).toHaveCSS('box-shadow', 'none');
  await page.keyboard.press('ArrowUp');
  await expect(options.first()).toHaveAttribute('aria-selected', 'true');
  await page.locator('.session-search-heading').hover();
  const panel = page.getByRole('search', { name: 'Search this session' });
  await expect(page.getByRole('button', { name: 'Close session search' })).toHaveCount(0);
  const clear = panel.getByRole('button', { name: 'Clear search' });
  await expect(clear).toHaveClass('session-list-search-clear');
  const clearBox = await clear.boundingBox();
  expect(clearBox!.width).toBe(20);
  expect(clearBox!.height).toBe(20);
  await panel.screenshot({ path: testInfo.outputPath('search-panel.png') });
  for (const width of [360, 760, 960, 970, 1280, 1440, 1673]) {
    await page.setViewportSize({ width, height: 850 });
    await expect
      .poll(async () => {
        const panelBox = await panel.boundingBox();
        const columnBox = await page.locator('.interactive-input-part').first().boundingBox();
        return Math.max(
          Math.abs(panelBox!.width - columnBox!.width),
          Math.abs(panelBox!.x - columnBox!.x)
        );
      })
      .toBeLessThan(1);
    const overflow = await panel.evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    expect(await panel.evaluate((element) => getComputedStyle(element).borderTopWidth)).toBe('0px');
    const panelBox = await panel.boundingBox();
    const shellBox = await page.locator('.interactive-list-shell').boundingBox();
    expect(panelBox!.y).toBeCloseTo(shellBox!.y, 0);
    const searchControlBox = await panel.locator('.session-search-controls').boundingBox();
    expect(searchControlBox!.height).toBe(30);
    if (width >= 1400) {
      const sessionsSearch = page.locator('.chat-session-sidebar .session-list-search-input');
      await expect(sessionsSearch).toBeVisible();
      const sessionsSearchBox = await sessionsSearch.boundingBox();
      expect(searchControlBox!.height).toBe(sessionsSearchBox!.height);
    }
  }
  await clear.click();
  await expect(page.getByRole('combobox', { name: 'Search prompts and responses' })).toHaveValue(
    ''
  );
  await expect(page.getByRole('combobox', { name: 'Search prompts and responses' })).toBeFocused();
  await expect(panel).toBeVisible();
  await expect(options).toHaveCount(0);
  await expect(clear).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
});

test('plain and image prompt right edges align with the composer through desktop scrollbar gutters', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1673, height: 1307 });
  await page.goto('/e2e/harness/index.html?scenario=mixed-image-tiles');
  await expect(page.locator('.user-message-image-text-bubble')).toBeVisible();
  for (const width of [1673, 1280, 980, 970, 960, 486]) {
    await page.setViewportSize({ width, height: 1307 });
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const composer = document.querySelector('.chat-input-shell')!.getBoundingClientRect();
          const image = document
            .querySelector('.user-message-image-text-bubble')!
            .getBoundingClientRect();
          const track = document.querySelector('.interactive-list-track')!;
          const row = document
            .querySelector('.user-message-image-text-bubble')!
            .closest('.interactive-item-container')!
            .getBoundingClientRect();
          const plain = [...document.querySelectorAll('.chat-turn-user .user-message-card')]
            .findLast((element) => !element.querySelector('.user-message-image-text-bubble'))!
            .getBoundingClientRect();
          return Math.max(
            Math.abs(composer.right - image.right),
            Math.abs(composer.right - plain.right),
            Math.abs(composer.left - row.left),
            Math.abs(composer.right - row.right),
            Math.max(0, track.scrollWidth - track.clientWidth)
          );
        })
      )
      .toBeLessThanOrEqual(1);
  }
});

test('grows to the available chat height with square top corners', async ({ page }) => {
  await page.setViewportSize({ width: 520, height: 1250 });
  await loadSession(page);
  await page.locator('.rich-composer').first().focus();
  await page.keyboard.press('Meta+f');
  await page.getByRole('combobox', { name: 'Search prompts and responses' }).fill('number');
  await expect(page.getByRole('option')).toHaveCount(200);
  const panel = page.getByRole('search', { name: 'Search this session' });
  const corners = await panel.evaluate((element) => {
    const style = getComputedStyle(element);
    return [style.borderTopLeftRadius, style.borderTopRightRadius];
  });
  expect(corners).toEqual(['0px', '0px']);
  for (const height of [1250, 700]) {
    await page.setViewportSize({ width: 520, height });
    await expect
      .poll(async () => {
        const panelBox = await panel.boundingBox();
        const chatBox = await page.locator('.interactive-list-shell').boundingBox();
        return Math.abs(panelBox!.height - chatBox!.height);
      })
      .toBeLessThan(1);
    expect(
      await page
        .locator('.session-search-results')
        .evaluate((element) => element.scrollHeight > element.clientHeight)
    ).toBe(true);
    await expect(panel.getByRole('combobox')).toBeVisible();
    await expect(panel.locator('.session-search-footer')).toBeVisible();
  }
});

test('keeps role headings visible and keyboard targets unobscured while scrolling results', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 520, height: 800 });
  await loadSession(page, mixedSearchHistory());
  await page.locator('.rich-composer').first().focus();
  await page.keyboard.press('Meta+f');
  const input = page.getByRole('combobox', { name: 'Search prompts and responses' });
  await input.fill('number');
  await expect(page.getByRole('option')).toHaveCount(15);
  const results = page.getByRole('listbox', { name: 'Matching messages' });
  const promptHeader = page
    .getByRole('group', { name: 'Your prompts' })
    .locator('.session-search-group');
  const responseHeader = page
    .getByRole('group', { name: 'Assistant responses' })
    .locator('.session-search-group');
  await expect(promptHeader).toBeVisible();
  await page
    .getByRole('search', { name: 'Search this session' })
    .screenshot({ path: testInfo.outputPath('search-results-dense.png') });
  await input.press('ArrowUp');
  const selected = page.getByRole('option', { selected: true });
  await expect(selected).toHaveAccessibleName(/^Response: /);
  await expect
    .poll(async () => {
      const header = await responseHeader.boundingBox();
      const list = await results.boundingBox();
      return Math.abs(header!.y - list!.y);
    })
    .toBeLessThan(1);
  const headerBox = await responseHeader.boundingBox();
  const selectedBox = await selected.boundingBox();
  expect(selectedBox!.y).toBeGreaterThanOrEqual(headerBox!.y + headerBox!.height);
  await expect(results).toHaveAttribute('id', (await input.getAttribute('aria-controls')) ?? '');
  expect(await selected.getAttribute('id')).toBe(await input.getAttribute('aria-activedescendant'));
  await input.press('ArrowDown');
  await expect(selected).toHaveAccessibleName(/^Prompt: /);
  await expect
    .poll(async () => {
      const header = await promptHeader.boundingBox();
      const list = await results.boundingBox();
      return Math.abs(header!.y - list!.y);
    })
    .toBeLessThan(1);
});

test('keyboard navigation removes the highlight under a stationary mouse until the pointer moves', async ({
  page,
}) => {
  await page.setViewportSize({ width: 520, height: 800 });
  await loadSession(page, mixedSearchHistory());
  await page.locator('.rich-composer').first().focus();
  await page.keyboard.press('Meta+f');
  const input = page.getByRole('combobox', { name: 'Search prompts and responses' });
  await input.fill('number');
  await expect(page.getByRole('option')).toHaveCount(15);
  const responses = page.getByRole('group', { name: 'Assistant responses' }).getByRole('option');
  const hovered = responses.nth(1);
  const baseline = await hovered.evaluate((element) => ({
    background: getComputedStyle(element).backgroundColor,
    border: getComputedStyle(element).borderColor,
  }));
  await hovered.hover();
  await expect(hovered).toHaveAttribute('aria-selected', 'true');
  await input.press('ArrowUp');
  await expect(responses.first()).toHaveAttribute('aria-selected', 'true');
  expect(await hovered.evaluate((element) => element.matches(':hover'))).toBe(true);
  await expect(hovered).toHaveAttribute('aria-selected', 'false');
  await expect(hovered).toHaveCSS('background-color', baseline.background);
  await expect(hovered).toHaveCSS('border-color', baseline.border);
  await expect(hovered.locator('.session-search-open-icon')).toHaveCSS('opacity', '0');
  const box = await hovered.boundingBox();
  await page.mouse.move(box!.x + box!.width / 2 + 2, box!.y + box!.height / 2);
  await expect(hovered).toHaveAttribute('aria-selected', 'true');
  await expect(responses.first()).toHaveAttribute('aria-selected', 'false');
  for (let step = 0; step < 4; step += 1) await input.press('ArrowUp');
  await expect(page.getByRole('option').last()).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('option', { selected: true })).toHaveCount(1);
});

test('lists chat files beside all prompts without overflowing narrow panels', async ({
  page,
}, testInfo) => {
  const turn = 131;
  const toolTime = created + turn * 10 + 1;
  const messages = [
    ...mixedSearchHistory(),
    {
      info: {
        id: 'files-prompt',
        sessionID: sessionId,
        role: 'user' as const,
        agent: 'build',
        model: { providerID: 'test', modelID: 'test' },
        time: { created: created + turn * 10 },
      },
      parts: [
        {
          id: 'files-prompt-text',
          messageID: 'files-prompt',
          sessionID: sessionId,
          type: 'text' as const,
          text: 'Check the attached file',
        },
        {
          id: 'files-prompt-attachment',
          messageID: 'files-prompt',
          sessionID: sessionId,
          type: 'text' as const,
          text: '[Attached file: src/webview/components/message-list/SessionSearch.tsx]',
        },
      ],
    },
    {
      info: {
        id: 'files-answer',
        parentID: 'files-prompt',
        sessionID: sessionId,
        role: 'assistant' as const,
        mode: 'build',
        agent: 'build',
        providerID: 'test',
        modelID: 'test',
        time: { created: toolTime, completed: toolTime + 2 },
        finish: 'stop',
        path: { cwd: '/workspace', root: '/workspace' },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [
        {
          id: 'files-answer-edit',
          messageID: 'files-answer',
          sessionID: sessionId,
          type: 'tool' as const,
          callID: 'files-answer-edit',
          tool: 'apply_patch',
          state: {
            status: 'completed' as const,
            input: {},
            output: 'Success',
            title: '',
            metadata: {
              files: [
                {
                  filePath:
                    '/workspace/src/a/deeply/nested/directory/structure/for/layout/checks/very-long-file-name-for-layout.ts',
                  type: 'update',
                  additions: 120,
                  deletions: 48,
                },
              ],
            },
            time: { start: toolTime, end: toolTime + 1 },
          },
        },
      ],
    },
  ];
  await page.setViewportSize({ width: 360, height: 800 });
  await loadSession(page, messages);
  await page.locator('.rich-composer').first().focus();
  await page.keyboard.press('Meta+f');
  const panel = page.getByRole('search', { name: 'Search this session' });
  const files = panel.getByRole('button', { name: 'Chat files', exact: true });
  const prompts = panel.getByRole('button', { name: 'All prompts', exact: true });
  for (const width of [360, 520]) {
    await page.setViewportSize({ width, height: 800 });
    const filesBox = (await files.boundingBox())!;
    const promptsBox = (await prompts.boundingBox())!;
    expect(filesBox.x + filesBox.width).toBeLessThanOrEqual(promptsBox.x);
    expect(Math.abs(filesBox.y - promptsBox.y)).toBeLessThan(1);
    expect(
      await panel
        .locator('.session-search-heading')
        .evaluate((element) => element.scrollWidth - element.clientWidth)
    ).toBeLessThanOrEqual(0);
  }
  await page.setViewportSize({ width: 360, height: 800 });
  await files.click();
  await expect(files).toHaveAttribute('aria-pressed', 'true');
  await expect(prompts).toHaveAttribute('aria-pressed', 'false');
  await expect(panel.getByRole('combobox', { name: 'Filter chat files' })).toBeFocused();
  await expect(panel.getByRole('option')).toHaveCount(2);
  await expect(panel.getByRole('option').first()).toHaveAccessibleName(
    'File: src/webview/components/message-list/SessionSearch.tsx'
  );
  await expect(panel.getByRole('option').last()).toHaveAccessibleName(
    /^File: .*very-long-file-name-for-layout\.ts, Modified, 120 lines added, 48 lines removed$/
  );
  await expect(panel.locator('.session-search-open-icon')).toHaveCount(0);
  await expect(panel.locator('.session-search-footer')).toContainText('Open file');
  for (const option of await panel.getByRole('option').all()) {
    expect(
      await option.evaluate((element) => element.scrollWidth - element.clientWidth)
    ).toBeLessThanOrEqual(0);
  }
  await panel.screenshot({ path: testInfo.outputPath('chat-files-narrow.png') });
  await panel.getByRole('combobox').fill('layout');
  await expect(panel.getByRole('option')).toHaveCount(1);
  await expect(panel.getByRole('group', { name: 'Touched files' })).toBeVisible();
  await expect(panel.getByRole('group', { name: 'Attached files' })).toHaveCount(0);
});

function chatFilesPrompt(id: string, turn: number, texts: string[]): MessageEntry {
  return {
    info: {
      id,
      sessionID: sessionId,
      role: 'user' as const,
      agent: 'build',
      model: { providerID: 'test', modelID: 'test' },
      time: { created: created + turn * 10 },
    },
    parts: texts.map((text, index) => ({
      id: `${id}-text-${index}`,
      messageID: id,
      sessionID: sessionId,
      type: 'text' as const,
      text,
    })),
  };
}

type ChatFilesTool = { tool: string; input?: Record<string, string>; output?: string } & (
  | { files: Array<Record<string, string | number>> }
  | { stepFiles: string[] }
  | { read: true }
);

function chatFilesAnswer(id: string, turn: number, tools: ChatFilesTool[]): MessageEntry {
  const start = created + turn * 10 + 1;
  return {
    info: {
      id,
      parentID: `${id}-parent`,
      sessionID: sessionId,
      role: 'assistant' as const,
      mode: 'build',
      agent: 'build',
      providerID: 'test',
      modelID: 'test',
      time: { created: start, completed: start + tools.length + 1 },
      finish: 'stop',
      path: { cwd: '/workspace', root: '/workspace' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: tools.map((item, index) => ({
      id: `${id}-tool-${index}`,
      messageID: id,
      sessionID: sessionId,
      type: 'tool' as const,
      callID: `${id}-tool-${index}`,
      tool: item.tool,
      state: {
        status: 'completed' as const,
        input: item.input ?? {},
        output: item.output ?? 'Success',
        title: '',
        metadata:
          'files' in item
            ? { files: item.files }
            : 'stepFiles' in item
              ? { stepFiles: { matched: item.stepFiles.map((path) => ({ path })) } }
              : {},
        time: { start: start + index, end: start + index + 1 },
      },
    })),
  };
}

function patch(files: Array<Record<string, string | number>>): ChatFilesTool {
  return { tool: 'apply_patch', files };
}

type ChatFilesCase = { messages: MessageEntry[]; files: number; missing?: string[] };

const chatFilesCases = {
  'many-files': {
    files: 15,
    missing: ['/workspace/src/reports/legacy-export.ts', '/workspace/test/reports/legacy.test.ts'],
    messages: [
      chatFilesPrompt('files-plan', 1, [
        'Plan the reporting release from these notes.',
        '[Attached file: docs/plan.md]',
        '[Attached file: docs/release-checklist.md]',
        '[Attached file: docs/test-matrix.md]',
        '[Attached file: notes/questions.md]',
      ]),
      chatFilesAnswer('files-work', 2, [
        // Reads are not changes, so this file is not listed.
        { tool: 'read', input: { filePath: '/workspace/src/reports/readme.ts' }, read: true },
        patch([
          { filePath: '/workspace/docs/plan.md', type: 'update', additions: 6, deletions: 2 },
          {
            filePath: '/workspace/src/reports/config.ts',
            type: 'update',
            additions: 12,
            deletions: 3,
          },
          {
            filePath: '/workspace/src/reports/service.ts',
            type: 'update',
            additions: 48,
            deletions: 17,
          },
          {
            filePath: '/workspace/src/reports/schema.ts',
            type: 'add',
            additions: 64,
            deletions: 0,
          },
          {
            filePath: '/workspace/src/reports/router.ts',
            type: 'update',
            additions: 9,
            deletions: 9,
          },
        ]),
        patch([
          { filePath: '/workspace/src/reports/legacy-export.ts', type: 'delete', deletions: 132 },
          {
            filePath: '/workspace/src/reports/client.ts',
            movePath: '/workspace/src/reports/api-client.ts',
            type: 'move',
          },
          {
            filePath: '/workspace/src/profile/config.ts',
            type: 'update',
            additions: 4,
            deletions: 1,
          },
          {
            filePath: '/workspace/src/profile/avatar.ts',
            type: 'add',
            additions: 27,
            deletions: 0,
          },
          {
            filePath: '/workspace/test/reports/service.test.ts',
            type: 'add',
            additions: 88,
            deletions: 0,
          },
          { filePath: '/workspace/test/reports/legacy.test.ts', type: 'delete', deletions: 41 },
        ]),
        { tool: 'varro_step_files', stepFiles: ['package-lock.json'] },
      ]),
    ],
  },
  deleted: {
    files: 2,
    missing: ['/workspace/src/legacy/old-report.ts'],
    messages: [
      chatFilesPrompt('files-prototype', 1, [
        'Compare against the old prototype.',
        '[Attached file: prototypes/missing-file.ts]',
      ]),
      chatFilesAnswer('files-cleanup', 2, [
        patch([{ filePath: '/workspace/src/legacy/old-report.ts', type: 'delete', deletions: 58 }]),
      ]),
    ],
  },
  // Files the chat wrote were moved or deleted afterwards, outside the chat.
  moved: {
    files: 6,
    missing: [
      '/workspace/docs/work/harness/agent-teams/party/objective.md',
      '/workspace/docs/work/harness/agent-teams/party/join-existing/objective.md',
    ],
    messages: [
      chatFilesPrompt('files-objectives', 1, [
        'Draft objectives for the agent teams work.',
        '[Attached file: docs/work/brief.md]',
      ]),
      chatFilesAnswer('files-objectives-draft', 2, [
        patch([
          {
            filePath: '/workspace/docs/work/harness/agent-teams/objective.md',
            type: 'add',
            additions: 53,
            deletions: 0,
          },
          {
            filePath: '/workspace/docs/work/harness/agent-teams/tiny-tickets/objective.md',
            type: 'add',
            additions: 53,
            deletions: 0,
          },
          {
            filePath: '/workspace/docs/work/harness/agent-teams/party/join-existing/objective.md',
            type: 'add',
            additions: 29,
            deletions: 0,
          },
          {
            filePath: '/workspace/docs/work/harness/agent-teams/party/objective.md',
            type: 'add',
            additions: 58,
            deletions: 0,
          },
        ]),
        patch([
          {
            filePath: '/workspace/docs/work/agent-teams/tiny-tickets/objective.md',
            type: 'update',
            additions: 12,
            deletions: 4,
          },
        ]),
      ]),
    ],
  },
  'outside-project': {
    files: 2,
    messages: [
      chatFilesPrompt('files-outside', 1, [
        'Use the release notes and my review notes.',
        '[Attached file: docs/release-notes.md]',
        '[Attached file: /Users/reviewer/Documents/notes/navigation-review.md]',
      ]),
    ],
  },
  folders: {
    files: 0,
    messages: [
      chatFilesPrompt('files-folders', 1, [
        'Look through these folders.',
        '[Attached file: src/]',
        '[Attached file: docs/]',
      ]),
    ],
  },
  images: {
    files: 2,
    messages: [
      chatFilesPrompt('files-images', 1, [
        'Match the design.',
        '[Attached file: design/brief.md]',
        '[Attached file: design/navigation.svg]',
      ]),
    ],
  },
} satisfies Record<string, ChatFilesCase>;
// A pasted image has no workspace path, so it is never a chat file.
chatFilesCases.images.messages[0]!.parts.push({
  id: 'files-images-pasted',
  messageID: 'files-images',
  sessionID: sessionId,
  type: 'file',
  mime: 'image/png',
  filename: 'Pasted image.png',
  url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
});

for (const [name, chatFilesCase] of Object.entries(chatFilesCases)) {
  const { messages, files: count } = chatFilesCase;
  const missingPaths = 'missing' in chatFilesCase ? chatFilesCase.missing : [];
  test(`shows chat files without shifting rows: ${name}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 860, height: 900 });
    await loadSession(page, messages, 'dark', missingPaths);
    await page.locator('.rich-composer').first().focus();
    await page.keyboard.press('Meta+f');
    const panel = page.getByRole('search', { name: 'Search this session' });
    await panel.getByRole('button', { name: 'Chat files', exact: true }).click();
    const options = panel.getByRole('option');
    await expect(options).toHaveCount(count);
    await expect(panel.getByRole('status')).toHaveText(`${count} file${count === 1 ? '' : 's'}`);
    // File rows have no open chevron, and no activity words such as "Attached" or "Read".
    await expect(panel.locator('.session-search-open-icon')).toHaveCount(0);
    await expect(panel.locator('.session-search-results')).not.toContainText(
      /Attached(?! files)|Read\b/
    );
    for (const option of await options.all()) {
      expect(
        await option.evaluate((element) => element.scrollWidth - element.clientWidth)
      ).toBeLessThanOrEqual(0);
    }
    // Let the panel settle on its first row rather than the pointer's starting position.
    await page.mouse.move(0, 0);

    if (name === 'many-files') {
      await expect(panel.getByRole('option', { name: /readme\.ts/ })).toHaveCount(0);
      await expect(options.first()).toHaveAccessibleName(
        'File: docs/plan.md, Modified, 6 lines added, 2 lines removed'
      );
      await expect(
        panel.getByRole('option', { name: /^File: package-lock\.json, / })
      ).toHaveAccessibleName('File: package-lock.json, Changed; how it changed was not recorded');
      await expect(panel.getByRole('option', { name: /api-client\.ts/ })).toHaveAccessibleName(
        'File: src/reports/api-client.ts, Renamed'
      );
    }

    if (name === 'deleted') {
      const missing = panel.getByRole('option', { name: /^File: prototypes\/missing-file\.ts/ });
      const known = panel.getByRole('option', { name: /^File: src\/legacy\/old-report\.ts/ });
      await expect(known.locator('.session-search-file-alert')).toBeVisible();
      await expect(known).toHaveAccessibleName(
        /Removed, 58 lines removed\. Deleted in this chat\./
      );
      // The editor reports the attachment gone as soon as files are listed.
      await expect(missing).toHaveClass(/is-missing/);
      await expect(missing).toHaveAccessibleName(
        'File: prototypes/missing-file.ts. prototypes/missing-file.ts no longer exists. It may have been moved or deleted.'
      );
      const before = await Promise.all((await options.all()).map((option) => option.boundingBox()));
      const slot = missing.locator('.session-search-file-slot');
      await expect(slot.locator('.file-type-icon')).toHaveCount(0);
      const slotBefore = await slot.boundingBox();
      await missing.click();
      await expect(missing).toHaveClass(/is-missing/);
      await expect(panel).toBeVisible();
      await expect(panel.getByRole('combobox', { name: 'Filter chat files' })).toBeFocused();
      await expect(panel.getByRole('alert')).toHaveCount(0);
      const alert = missing.locator('.session-search-file-alert');
      await expect(alert).toBeVisible();
      expect(await slot.boundingBox()).toEqual(slotBefore);
      const after = await Promise.all((await options.all()).map((option) => option.boundingBox()));
      expect(after).toEqual(before);
      const hint = 'Could not open prototypes/missing-file.ts. It may have been moved or deleted.';
      // The failed row reveals its hint until the pointer moves to another row.
      await expect(page.getByRole('tooltip')).toHaveText(hint);
      await known.locator('.session-search-file-name').hover();
      await expect(page.getByRole('tooltip')).toHaveCount(0);
      await panel.screenshot({ path: testInfo.outputPath('deleted.png') });
      // Hovering the icon itself shows the same hint.
      await alert.hover();
      await expect(page.getByRole('tooltip')).toHaveText(hint);
      await expect(page.locator('.themed-tooltip.visible')).toBeVisible();
      await captureWithTooltip(page, panel, testInfo.outputPath('deleted-hover.png'));
      // The keyboard reveals the hint of the selected row without hovering it.
      await page.mouse.move(0, 0);
      await panel.getByRole('combobox').press('ArrowDown');
      await expect(page.getByRole('tooltip')).toHaveText(
        'Deleted in this chat. src/legacy/old-report.ts may no longer exist.'
      );
      return;
    }

    if (name === 'moved') {
      const gone = 'no longer exists. It may have been moved or deleted.';
      // Files that are gone sort last in their group and are marked before anyone opens them.
      expect(
        await options.evaluateAll((items) => items.map((item) => item.getAttribute('aria-label')))
      ).toEqual([
        'File: docs/work/brief.md',
        'File: docs/work/agent-teams/tiny-tickets/objective.md, Modified, 12 lines added, 4 lines removed',
        'File: docs/work/harness/agent-teams/objective.md, Added, 53 lines added',
        'File: docs/work/harness/agent-teams/tiny-tickets/objective.md, Added, 53 lines added',
        `File: docs/work/harness/agent-teams/party/join-existing/objective.md, Added, 29 lines added. docs/work/harness/agent-teams/party/join-existing/objective.md ${gone}`,
        `File: docs/work/harness/agent-teams/party/objective.md, Added, 58 lines added. docs/work/harness/agent-teams/party/objective.md ${gone}`,
      ]);
      await expect(panel.locator('.session-search-file.is-missing')).toHaveCount(2);
      await expect(panel.locator('.session-search-file-alert')).toHaveCount(2);
      await panel.getByRole('combobox').fill('objectiv');
      await expect(options).toHaveCount(5);
      await panel.screenshot({ path: testInfo.outputPath('moved.png') });
      await options.last().locator('.session-search-file-alert').hover();
      await expect(page.getByRole('tooltip')).toHaveText(
        `docs/work/harness/agent-teams/party/objective.md ${gone}`
      );
      await captureWithTooltip(page, panel, testInfo.outputPath('moved-hover.png'));
      return;
    }

    if (name === 'outside-project') {
      const outside = panel.getByRole('option', { name: /navigation-review\.md/ });
      await expect(outside).toHaveAccessibleName(
        'File: navigation-review.md, outside project: /Users/reviewer/Documents/notes/navigation-review.md'
      );
      const chip = outside.locator('.session-search-file-chip');
      await expect(chip).toHaveText('Outside project');
      await expect(
        panel
          .getByRole('option', { name: /release-notes\.md/ })
          .locator('.session-search-file-chip')
      ).toHaveCount(0);
      await panel.screenshot({ path: testInfo.outputPath('outside-project.png') });
      await chip.hover();
      await expect(page.getByRole('tooltip')).toHaveText(
        '/Users/reviewer/Documents/notes/navigation-review.md'
      );
      await expect(page.locator('.themed-tooltip.visible')).toBeVisible();
      await captureWithTooltip(page, panel, testInfo.outputPath('outside-project-hover.png'));
      return;
    }

    await panel.screenshot({ path: testInfo.outputPath(`${name}.png`) });
  });
}

async function captureWithTooltip(page: Page, panel: ReturnType<Page['getByRole']>, path: string) {
  const panelBox = (await panel.boundingBox())!;
  const tipBox = (await page.locator('.themed-tooltip.visible').boundingBox())!;
  const x = Math.max(0, Math.min(panelBox.x, tipBox.x));
  const y = Math.max(0, Math.min(panelBox.y, tipBox.y));
  const right = Math.max(panelBox.x + panelBox.width, tipBox.x + tipBox.width);
  const bottom = Math.max(panelBox.y + panelBox.height, tipBox.y + tipBox.height);
  await page.screenshot({ path, clip: { x, y, width: right - x, height: bottom - y } });
}

for (const theme of ['dark', 'light'] as const) {
  test(`dims the transcript beneath search with a translucent overlay in the ${theme} theme`, async ({
    page,
  }, testInfo) => {
    const turn = 200;
    const table = [
      'Here is the release comparison you asked for.',
      '',
      '| Area | Before | After | Owner |',
      '| --- | --- | --- | --- |',
      ...Array.from(
        { length: 12 },
        (_, index) =>
          `| Report ${index + 1} | ${120 + index * 7} ms | ${80 + index * 5} ms | team-${index % 3} |`
      ),
    ].join('\n');
    const messages = [
      ...history().slice(0, 40),
      chatFilesPrompt('overlay-prompt', turn, ['Compare the report timings, archival edition.']),
      {
        ...chatFilesAnswer('overlay-answer', turn, []),
        parts: [
          {
            id: 'overlay-answer-text',
            messageID: 'overlay-answer',
            sessionID: sessionId,
            type: 'text' as const,
            text: table,
          },
        ],
      },
    ];
    await page.setViewportSize({ width: 860, height: 900 });
    await loadSession(page, messages, theme);
    const transcript = page.getByRole('log', { name: 'Chat messages' });
    await page.locator('.rich-composer').first().focus();
    await page.keyboard.press('Meta+f');
    const panel = page.getByRole('search', { name: 'Search this session' });
    const layer = page.locator('.session-search-layer');
    // The overlay is a wash of the chat's own surface: no filter, a translucent theme color.
    const overlay = () =>
      layer.evaluate((element) => {
        const channels = (value: string) => {
          const rgb = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(value);
          if (rgb) return [rgb[1], rgb[2], rgb[3]].map(Number).concat(Number(rgb[4] ?? 1));
          const srgb = /^color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\)$/.exec(value);
          if (!srgb) throw new Error(`Unexpected color ${value}`);
          return [srgb[1], srgb[2], srgb[3]]
            .map((channel) => Number(channel) * 255)
            .concat(Number(srgb[4] ?? 1));
        };
        const style = getComputedStyle(element, '::before');
        const [r, g, b, alpha] = channels(style.backgroundColor);
        const [sr, sg, sb] = channels(getComputedStyle(document.body).backgroundColor);
        return {
          content: style.content,
          filter: style.filter,
          backdropFilter: style.backdropFilter,
          inset: [style.top, style.right, style.bottom, style.left],
          matchesSurface: Math.max(Math.abs(r! - sr!), Math.abs(g! - sg!), Math.abs(b! - sb!)) <= 1,
          alpha: Math.round(alpha! * 100) / 100,
        };
      });
    const expected = {
      content: '""',
      filter: 'none',
      backdropFilter: 'none',
      inset: ['0px', '0px', '0px', '0px'],
      matchesSurface: true,
      alpha: 0.75,
    };
    await expect.poll(overlay).toEqual(expected);
    // The panel is not filtered, and the composer stays outside the overlay.
    expect(await panel.evaluate((element) => getComputedStyle(element).filter)).toBe('none');
    const layerBox = (await layer.boundingBox())!;
    const transcriptBox = (await transcript.boundingBox())!;
    const composerBox = (await page.locator('.rich-composer').first().boundingBox())!;
    // It covers the whole visible transcript.
    expect(layerBox.x).toBeLessThanOrEqual(transcriptBox.x + 1);
    expect(layerBox.y).toBeLessThanOrEqual(transcriptBox.y + 1);
    expect(layerBox.x + layerBox.width).toBeGreaterThanOrEqual(
      transcriptBox.x + transcriptBox.width - 1
    );
    expect(layerBox.y + layerBox.height).toBeGreaterThanOrEqual(
      transcriptBox.y + transcriptBox.height - 1
    );
    expect(composerBox.y).toBeGreaterThanOrEqual(layerBox.y + layerBox.height - 1);
    for (const mode of ['All prompts', 'Chat files', 'Chat files']) {
      await panel.getByRole('button', { name: mode, exact: true }).click();
      await expect.poll(overlay).toEqual(expected);
    }
    await panel.getByRole('combobox').fill('archival');
    await expect(panel.getByRole('option')).toHaveCount(3);
    const panelBox = (await panel.boundingBox())!;
    expect(panelBox.height).toBeLessThan(layerBox.height / 2);
    await page.mouse.move(0, 0);
    // Let the last toggle's hover background finish fading before capturing.
    await expect(panel.getByRole('button', { name: 'Chat files', exact: true })).toHaveCSS(
      'background-color',
      'rgba(0, 0, 0, 0)'
    );
    await page.screenshot({ path: testInfo.outputPath(`search-overlay-${theme}.png`) });
    // The pointer passes through the overlay: the transcript still scrolls beneath it.
    const scrollBefore = await transcript.evaluate((element) => element.scrollTop);
    await page.mouse.move(layerBox.x + layerBox.width / 2, panelBox.y + panelBox.height + 120);
    await page.mouse.wheel(0, -600);
    await expect
      .poll(() => transcript.evaluate((element) => element.scrollTop))
      .toBeLessThan(scrollBefore);
    await expect(panel).toBeVisible();
    // A click on the dimmed transcript still dismisses search and removes the overlay.
    await page.mouse.click(layerBox.x + layerBox.width / 2, panelBox.y + panelBox.height + 120);
    await expect(panel).toHaveCount(0);
    await expect(layer).toHaveCount(0);
  });
}

test('lists files changed by nested claude-agent subagents across paged histories', async ({
  page,
}, testInfo) => {
  const at = (offset: number) => created + offset;
  const child = (id: string, parentID: string, directory = '/workspace') => ({
    id,
    parentID,
    projectID: 'test',
    directory,
    title: id,
    version: '1',
    time: { created, updated: created },
  });
  const root = [
    chatFilesPrompt('root-prompt', 1, ['Ship the report', '[Attached file: docs/brief.md]']),
    claudeAgentStep(
      'root-step',
      sessionId,
      at(20),
      [
        claudeEdit('root-edit', '/workspace/tmp/capture.mjs', at(21), {
          additions: 5,
          deletions: 0,
        }),
        claudeSubagent('root-subagent', 'ses-child', at(22)),
      ],
      '/workspace'
    ),
  ];
  // Five steps, read two at a time: the oldest launches a nested subagent.
  const childSteps = [
    claudeAgentStep(
      'child-1',
      'ses-child',
      at(100),
      [
        claudeEdit('c1', '/workspace/src/report.ts', at(101), { additions: 4, deletions: 1 }),
        claudeSubagent('c1-sub', 'ses-grandchild', at(102)),
      ],
      '/workspace'
    ),
    claudeAgentStep(
      'child-2',
      'ses-child',
      at(110),
      [claudeRead('c2', '/workspace/src/read-only.ts', at(111))],
      '/workspace'
    ),
    claudeAgentStep(
      'child-3',
      'ses-child',
      at(120),
      [claudeWrite('c3', '/workspace/src/report.test.ts', at(121), false)],
      '/workspace'
    ),
    claudeAgentStep(
      'child-4',
      'ses-child',
      at(130),
      [claudeEdit('c4', '/workspace/src/report.ts', at(131), { additions: 2, deletions: 2 })],
      '/workspace'
    ),
    claudeAgentStep(
      'child-5',
      'ses-child',
      at(140),
      [claudeShell('c5', 'npm test', at(141))],
      '/workspace'
    ),
  ];
  await installPlaybackCapture(page, {
    session: {
      id: sessionId,
      projectID: 'test',
      directory: '/workspace',
      title: 'Session search',
      version: '1',
      time: { created, updated: created },
    },
    initialMessages: root,
    childSessions: [
      { session: child('ses-child', sessionId), status: { type: 'idle' }, messages: childSteps },
      {
        session: child('ses-grandchild', 'ses-child'),
        status: { type: 'idle' },
        messages: [
          claudeAgentStep(
            'grandchild-1',
            'ses-grandchild',
            at(200),
            [claudeEdit('g1', '/workspace/src/deep.ts', at(201), { additions: 9, deletions: 0 })],
            '/workspace'
          ),
        ],
      },
      // Listed under the chat but launched by no recorded call, and run in a nested folder.
      {
        session: child('ses-listed', sessionId, '/workspace/packages/app'),
        status: { type: 'idle' },
        messages: [
          claudeAgentStep(
            'listed-1',
            'ses-listed',
            at(300),
            [claudeEdit('l1', 'lib/app.ts', at(301), { additions: 1, deletions: 1 })],
            '/workspace/packages/app'
          ),
        ],
      },
      // Another chat's subagent is never this chat's.
      {
        session: child('ses-sibling', 'other-root'),
        status: { type: 'idle' },
        messages: [
          claudeAgentStep(
            'sibling-1',
            'ses-sibling',
            at(400),
            [
              claudeEdit('s1', '/workspace/src/sibling.ts', at(401), {
                additions: 1,
                deletions: 0,
              }),
            ],
            '/workspace'
          ),
        ],
      },
    ],
  });
  await page.setViewportSize({ width: 860, height: 900 });
  await page.goto(
    '/e2e/harness/index.html?scenario=session-playback&windowed=1&messagePageSize=2&theme=dark'
  );
  await expect(page.locator('[data-msg-id="root-prompt"]')).toBeVisible();
  await page.locator('.rich-composer').first().focus();
  await page.keyboard.press('Meta+f');
  const panel = page.getByRole('search', { name: 'Search this session' });
  await panel.getByRole('button', { name: 'Chat files', exact: true }).click();
  const options = panel.getByRole('option');
  await expect(options).toHaveCount(6);
  await expect(panel.getByRole('status')).toHaveText('6 files');
  expect(
    await options.evaluateAll((items) => items.map((item) => item.getAttribute('aria-label')))
  ).toEqual([
    'File: docs/brief.md',
    'File: packages/app/lib/app.ts, Modified, 1 line added, 1 line removed',
    'File: src/deep.ts, Modified, 9 lines added',
    'File: src/report.ts, Modified, 6 lines added, 3 lines removed',
    'File: src/report.test.ts, Added, 2 lines added',
    'File: tmp/capture.mjs, Modified, 5 lines added',
  ]);
  const historyReads = await page.evaluate(() =>
    // SAFETY: The e2e harness installs this request log before the webview mounts.
    (window as Window & { __varroE2E?: { requests: Array<{ path: string }> } })
      .__varroE2E!.requests.map(({ path }) =>
        /^\/session\/([^/?]+)\/message(?:\?(.*))?$/.exec(path)
      )
      .filter((match) => !!match)
      .map((match) => ({
        session: decodeURIComponent(match[1]!),
        before: new URLSearchParams(match[2] ?? '').get('before'),
      }))
  );
  // The child's five steps arrive in three pages; the other chat's subagent is never read.
  expect(historyReads.filter(({ session }) => session === 'ses-child')).toHaveLength(3);
  expect(
    historyReads.filter(({ session, before }) => session === 'ses-child' && before)
  ).toHaveLength(2);
  expect(historyReads.some(({ session }) => session === 'ses-sibling')).toBe(false);
  await page.mouse.move(0, 0);
  await panel.screenshot({ path: testInfo.outputPath('subagent-files.png') });
  // Child rows open their exact file like the chat's own.
  await options.nth(3).click();
  await expect(panel).toHaveCount(0);
  expect(
    await page.evaluate(() =>
      // SAFETY: The e2e harness records open requests on this window object.
      (
        window as Window & { __varroE2E?: { openTargets?: Array<{ path: string }> } }
      ).__varroE2E?.openTargets?.at(-1)
    )
  ).toMatchObject({ path: '/workspace/src/report.ts' });
});

test("leaves out changes a claude-agent subagent rewound, keeping the chat's and nested ones", async ({
  page,
}) => {
  const at = (offset: number) => created + offset;
  const session = (id: string, parentID?: string, revert?: string) => ({
    id,
    parentID,
    projectID: 'test',
    directory: '/workspace',
    title: id,
    version: '1',
    time: { created, updated: created },
    revert: revert ? { messageID: revert } : undefined,
  });
  await installPlaybackCapture(page, {
    session: session(sessionId),
    initialMessages: [
      chatFilesPrompt('root-prompt', 1, ['Ship the report']),
      claudeAgentStep(
        'root-step',
        sessionId,
        at(20),
        [
          claudeEdit('root-edit', '/workspace/src/report.ts', at(21), {
            additions: 5,
            deletions: 0,
          }),
          claudeSubagent('root-subagent', 'ses-child', at(22)),
        ],
        '/workspace'
      ),
    ],
    childSessions: [
      {
        // The subagent rewound its second step: its edit and new test file were rolled back.
        session: session('ses-child', sessionId, 'child-2'),
        status: { type: 'idle' },
        messages: [
          claudeAgentStep(
            'child-1',
            'ses-child',
            at(100),
            [
              claudeEdit('c1', '/workspace/src/report.ts', at(101), { additions: 4, deletions: 1 }),
              claudeSubagent('c1-sub', 'ses-grandchild', at(102)),
            ],
            '/workspace'
          ),
          claudeAgentStep(
            'child-2',
            'ses-child',
            at(110),
            [
              claudeEdit('c2', '/workspace/src/report.ts', at(111), { additions: 2, deletions: 2 }),
              claudeWrite('c3', '/workspace/src/report.test.ts', at(112), false),
              claudeSubagent('c2-sub', 'ses-rewound-grandchild', at(113)),
            ],
            '/workspace'
          ),
        ],
      },
      {
        session: session('ses-grandchild', 'ses-child'),
        status: { type: 'idle' },
        messages: [
          claudeAgentStep(
            'grandchild-1',
            'ses-grandchild',
            at(200),
            [claudeEdit('g1', '/workspace/src/deep.ts', at(201), { additions: 9, deletions: 0 })],
            '/workspace'
          ),
        ],
      },
      {
        // Launched only by the rewound step, so rolled back with it.
        session: session('ses-rewound-grandchild', 'ses-child'),
        status: { type: 'idle' },
        messages: [
          claudeAgentStep(
            'rewound-grandchild-1',
            'ses-rewound-grandchild',
            at(300),
            [claudeEdit('r1', '/workspace/src/undone.ts', at(301), { additions: 1, deletions: 0 })],
            '/workspace'
          ),
        ],
      },
    ],
  });
  await page.setViewportSize({ width: 860, height: 900 });
  await page.goto('/e2e/harness/index.html?scenario=session-playback&windowed=1&theme=dark');
  await expect(page.locator('[data-msg-id="root-prompt"]')).toBeVisible();
  await page.locator('.rich-composer').first().focus();
  await page.keyboard.press('Meta+f');
  const panel = page.getByRole('search', { name: 'Search this session' });
  await panel.getByRole('button', { name: 'Chat files', exact: true }).click();
  const options = panel.getByRole('option');
  await expect(options).toHaveCount(2);
  await expect(panel.getByRole('status')).toHaveText('2 files');
  expect(
    await options.evaluateAll((items) => items.map((item) => item.getAttribute('aria-label')))
  ).toEqual([
    'File: src/deep.ts, Modified, 9 lines added',
    'File: src/report.ts, Modified, 9 lines added, 1 line removed',
  ]);
});
