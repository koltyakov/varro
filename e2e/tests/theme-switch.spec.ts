import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { postWebviewMessage } from './helpers';

for (const themeId of ['Dark+', 'Default Dark+', 'Dark Modern', 'Visual Studio Dark']) {
  test(`${themeId} darkens the composer and toolbar controls`, async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=blank&theme=dark');
    const composer = page.locator('.chat-input-container').first();
    await expect(composer).toBeVisible();
    const background = await composer.evaluate(
      (element) => getComputedStyle(element).backgroundImage
    );
    const picker = composer.getByRole('button', { name: 'Select agent', exact: true });
    await expect(picker).toBeVisible();
    const pickerBackground = await picker.evaluate(
      (element) => getComputedStyle(element).backgroundColor
    );

    await page.evaluate((id) => {
      document.body.dataset.vscodeThemeId = id;
    }, themeId);

    await expect(composer).not.toHaveCSS('background-image', background);
    await expect(picker).not.toHaveCSS('background-color', pickerBackground);
    await page.evaluate(() => {
      document.body.dataset.vscodeThemeId = '';
    });
    await expect(composer).toHaveCSS('background-image', background);
    await expect(picker).toHaveCSS('background-color', pickerBackground);
  });
}

for (const theme of ['dark', 'light']) {
  test(`${theme} composer uses the chat foreground when input foreground differs`, async ({
    page,
  }) => {
    await page.goto(`/e2e/harness/index.html?scenario=blank&theme=${theme}`);
    const composer = page.locator('.rich-composer').first();
    await expect(composer).toBeVisible();
    await page.evaluate(() => {
      document.body.style.setProperty('--color-vscode-input-fg', 'rgb(255, 0, 255)');
    });
    await composer.fill('Readable prompt text');
    const foreground = await composer.evaluate((element) => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--color-vscode-fg)';
      element.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });

    expect(foreground).not.toBe('rgb(255, 0, 255)');
    await expect(composer).toHaveCSS('color', foreground);
  });

  test(`${theme} completion selection keeps readable text`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 500, height: 800 });
    await page.goto(`/e2e/harness/index.html?scenario=slash-commands&theme=${theme}`);
    await page.evaluate(() => {
      document.body.style.setProperty('--vscode-list-activeSelectionForeground', '#ffffff');
    });
    const composer = page.locator('.rich-composer').first();
    await composer.fill('/');
    const selected = page.locator('.composer-completion-item.selected .composer-completion-title');
    const unselected = page
      .locator('.composer-completion-item:not(.selected) .composer-completion-title')
      .first();
    await expect(selected).toBeVisible();
    const foreground = await unselected.evaluate((element) => getComputedStyle(element).color);
    expect(foreground).not.toBe('rgb(255, 255, 255)');
    await expect(selected).toHaveCSS('color', foreground, { timeout: 1000 });
    await page.locator('.composer-completion-popup').evaluate(async (element) => {
      await Promise.all(element.getAnimations().map((animation) => animation.finished));
    });
    await page.screenshot({ path: testInfo.outputPath('completion-selection.png') });
  });
}

for (const theme of ['dark', 'light'] as const) {
  test(`${theme} chat typography keeps main metrics and readable metadata`, async ({ page }) => {
    await page.goto(`/e2e/harness/index.html?scenario=blank&theme=${theme}`);
    const session = page.locator('.interactive-session');
    await expect(session).toBeVisible();
    await session.evaluate((element) => {
      const probe = document.createElement('div');
      probe.dataset.typographyProbe = 'true';
      probe.innerHTML = `
        <div class="rendered-markdown"><h2>Heading</h2><p>Body <code>inline</code></p></div>
        <button class="assistant-activity-summary"><span class="assistant-activity-summary-counts">3 files</span></button>
        <div class="chat-tool-invocation-part"><span class="tool-invocation-title">Tool title</span><span class="tool-invocation-activity-age">21s</span></div>
      `;
      element.append(probe);
    });

    const metrics = await page.evaluate(() => {
      function rgb(value: string): [number, number, number] {
        const hex = /^#([\da-f]{6})$/i.exec(value);
        const digits = hex?.[1];
        if (digits) {
          return [
            Number.parseInt(digits.slice(0, 2), 16),
            Number.parseInt(digits.slice(2, 4), 16),
            Number.parseInt(digits.slice(4, 6), 16),
          ];
        }
        const srgb = /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/.exec(value);
        if (srgb) {
          return [Number(srgb[1]) * 255, Number(srgb[2]) * 255, Number(srgb[3]) * 255];
        }
        const channels = value
          .match(/[\d.]+/g)
          ?.slice(0, 3)
          .map(Number);
        if (!channels || channels.length !== 3) throw new Error(`Unsupported color: ${value}`);
        // SAFETY: The length check above establishes the RGB tuple shape.
        return channels as [number, number, number];
      }
      function luminance([r, g, b]: [number, number, number]): number {
        const channel = (value: number) => {
          const srgb = value / 255;
          return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
      }
      function contrast(foreground: string, background: string): number {
        const fg = luminance(rgb(foreground));
        const bg = luminance(rgb(background));
        return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
      }
      const bodyBackground = getComputedStyle(document.body).backgroundColor;
      const style = (selector: string, pseudo?: string) => {
        const element = document.querySelector<HTMLElement>(selector);
        if (!element) throw new Error(`Missing typography probe: ${selector}`);
        return getComputedStyle(element, pseudo);
      };
      const sessionStyle = style('.interactive-session');
      const markdownStyle = style('[data-typography-probe] .rendered-markdown');
      const codeStyle = style('[data-typography-probe] code');
      const composerStyle = style('.rich-composer');
      const placeholder = style('.rich-composer[data-empty="true"]', '::before');
      const inputBackground = composerStyle.getPropertyValue('--color-vscode-input-bg').trim();
      const toolTitleStyle = style('[data-typography-probe] .tool-invocation-title');
      return {
        isLinux: /Linux/.test(navigator.userAgent),
        sessionFontSize: sessionStyle.fontSize,
        markdownFontSize: markdownStyle.fontSize,
        markdownFontWeight: markdownStyle.fontWeight,
        markdownLineHeight: markdownStyle.lineHeight,
        composerFontWeight: composerStyle.fontWeight,
        placeholderOpacity: placeholder.opacity,
        toolTitleFontWeight: toolTitleStyle.fontWeight,
        codeBorderStyle: codeStyle.borderStyle,
        codeColor: codeStyle.color,
        contrasts: [
          contrast(composerStyle.color, inputBackground),
          contrast(placeholder.color, inputBackground),
          contrast(style('.assistant-activity-summary-counts').color, bodyBackground),
          contrast(style('.tool-invocation-activity-age').color, bodyBackground),
        ],
      };
    });

    expect(metrics.sessionFontSize).toBe('13px');
    expect(metrics.markdownFontSize).toBe(metrics.isLinux ? '13px' : '13.5px');
    expect(metrics.markdownFontWeight).toBe('400');
    expect(metrics.markdownLineHeight).toBe(metrics.isLinux ? '21.45px' : '22.275px');
    expect(metrics.composerFontWeight).toBe('400');
    expect(metrics.placeholderOpacity).toBe('1');
    expect(metrics.toolTitleFontWeight).toBe('400');
    expect(metrics.codeBorderStyle).toBe('solid');
    expect(metrics.codeColor).toBe(theme === 'dark' ? 'rgb(215, 186, 125)' : 'rgb(163, 21, 21)');
    for (const ratio of metrics.contrasts) {
      expect(ratio, JSON.stringify(metrics)).toBeGreaterThanOrEqual(4.5);
    }
  });
}

for (const [platform, userAgent, offset] of [
  ['Linux', 'Mozilla/5.0 (X11; Linux x86_64)', 0],
  ['macOS', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 0.5],
  ['Windows', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 0.5],
] as const) {
  test.describe(`${platform} chat font sizing`, () => {
    test.use({ userAgent });

    test('preserves default and custom sizes with the platform prose offset', async ({ page }) => {
      await page.goto('/e2e/harness/index.html?scenario=blank');
      const session = page.locator('.interactive-session');
      await expect(session).toBeVisible();
      await session.evaluate((element) => {
        const probe = document.createElement('div');
        probe.dataset.typographyProbe = 'true';
        probe.className = 'rendered-markdown';
        probe.textContent = 'Message text';
        element.append(probe);
      });
      const markdown = page.locator('[data-typography-probe]');
      await expect(markdown).toHaveCSS('font-size', `${13 + offset}px`);

      for (const chatFontSize of [17, 15.5]) {
        await postWebviewMessage(page, {
          type: 'config/update',
          payload: {
            desktopSessionPaneSide: 'left',
            defaultPermissionMode: 'default',
            chatFontSize,
            chatEditorFontSize: 12,
            chatFontFamily: 'default',
          },
        });
        await expect(session).toHaveCSS('font-size', `${chatFontSize}px`);
        await expect(markdown).toHaveCSS('font-size', `${chatFontSize + offset}px`);
      }
    });
  });
}

test('initial load uses the dark theme from the harness', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=blank');

  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeVisible();
  await expect(page.locator('body')).toHaveClass(/\bvscode-dark\b/);
});

test('theme=light query renders the light VSCode variables', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=blank&theme=light');

  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeVisible();
  await expect(page.locator('body')).toHaveClass(/\bvscode-light\b/);

  const editorBackground = await page.evaluate(() =>
    getComputedStyle(document.body).getPropertyValue('--vscode-editor-background').trim()
  );
  expect(editorBackground).toBe('#ffffff');
});

test('theme=high-contrast query renders the high-contrast VSCode variables', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=blank&theme=high-contrast');

  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeVisible();

  const values = await page.evaluate(() => {
    const styles = getComputedStyle(document.body);
    return {
      editorBackground: styles.getPropertyValue('--vscode-editor-background').trim(),
      contrastBorder: styles.getPropertyValue('--vscode-contrastBorder').trim(),
    };
  });
  expect(values.editorBackground).toBe('#000000');
  expect(values.contrastBorder).toBe('#ffffff');
});

for (const { theme, foreground, sidebar, border } of [
  { theme: 'dark', foreground: '#cccccc', sidebar: '#181818', border: '#2c2c2c' },
  { theme: 'light', foreground: '#3b3b3b', sidebar: '#f8f8f8', border: '#dadada' },
  { theme: 'high-contrast', foreground: '#ffffff', sidebar: '#000000', border: '#1c1c1c' },
  { theme: 'high-contrast-light', foreground: '#000000', sidebar: '#ffffff', border: '#e3e3e3' },
]) {
  test(`${theme} tool and thinking cards share one border in every state`, async ({ page }) => {
    await page.goto(`/e2e/harness/index.html?scenario=blank&theme=${theme}`);
    await expect(page.locator('.interactive-session')).toBeVisible();

    const borders = await page.evaluate(
      (colors) => {
        const root = document.documentElement.style;
        root.setProperty('--vscode-sideBar-foreground', colors.foreground);
        root.setProperty('--vscode-sideBar-background', colors.sidebar);

        const host = document.createElement('div');
        const chevron = '<span class="tool-invocation-chevron expanded"></span>';
        host.innerHTML = `
          <div data-card="collapsed" class="chat-tool-invocation-part"></div>
          <div data-card="expanded" class="chat-tool-invocation-part">${chevron}</div>
          <div data-card="thinking" class="chat-thinking-box"></div>
          <div data-card="task" class="chat-tool-invocation-part tool-invocation-task"></div>
          <div data-card="accent" style="border: 1px solid color-mix(in srgb, var(--color-vscode-accent) 32%, transparent)"></div>
          <div class="assistant-activity-details"><div class="assistant-activity-detail">
            <div data-card="activityTool" class="chat-tool-invocation-part"></div>
            <div data-card="activityThinking" class="chat-thinking-box"></div>
          </div></div>
        `;
        document.querySelector('.interactive-session')!.append(host);

        const context = document.createElement('canvas').getContext('2d')!;
        return Object.fromEntries(
          [...host.querySelectorAll<HTMLElement>('[data-card]')].map((card) => {
            context.clearRect(0, 0, 1, 1);
            context.fillStyle = getComputedStyle(card).borderTopColor;
            context.fillRect(0, 0, 1, 1);
            const [r = 0, g = 0, b = 0, alpha = 0] = context.getImageData(0, 0, 1, 1).data;
            const hex = [r, g, b].map((value) => value.toString(16).padStart(2, '0')).join('');
            return [card.dataset.card, alpha === 0 ? 'transparent' : `#${hex}/${alpha}`];
          })
        );
      },
      { foreground, sidebar }
    );

    expect(borders).toEqual({
      collapsed: `${border}/255`,
      expanded: `${border}/255`,
      thinking: `${border}/255`,
      task: borders.accent,
      accent: expect.not.stringMatching(/\/255$/),
      activityTool: 'transparent',
      activityThinking: 'transparent',
    });
  });
}

async function softPanelBorder(page: Page) {
  return page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.color = 'color-mix(in srgb, var(--color-vscode-fg) 8%, transparent)';
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
}

for (const theme of ['high-contrast', 'high-contrast-light']) {
  test(`${theme} keeps todo and queue borders subtle`, async ({ page }) => {
    await page.goto(`/e2e/harness/index.html?scenario=todo-queue&theme=${theme}`);
    const todo = page.locator('.todo-block').first();
    await expect(todo).toBeVisible();
    await page.getByRole('textbox', { name: 'Message composer' }).fill('Check the changes');
    await page.getByLabel('Add to queue (Enter)').click();
    const queue = page.locator('.chat-queue-container').first();
    await expect(queue).toBeVisible();

    const soft = await softPanelBorder(page);
    for (const panel of [todo, todo.locator('.todo-block-list'), queue]) {
      await expect(panel).toHaveCSS('border-top-width', '1px');
      await expect(panel).toHaveCSS('border-top-color', soft);
    }
  });

  test(`${theme} only outlines expanded activity rows and softens their dividers`, async ({
    page,
  }) => {
    await page.goto(
      `/e2e/harness/index.html?scenario=tool-cards-large-transcript&theme=${theme}&expandedActivity=1`
    );
    const activity = page.locator('.assistant-activity-details');
    const thinking = activity.locator('.chat-thinking-box').last();
    const tool = activity
      .locator('.chat-tool-invocation-part')
      .filter({ hasText: 'npm run test' })
      .last();
    await expect(thinking).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
    await expect(tool).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
    const soft = await softPanelBorder(page);
    await thinking.locator('.thinking-header').click();
    await expect(thinking).toHaveCSS('border-top-color', soft);
    await tool.locator('.tool-invocation-header').click();
    await expect(tool).toHaveCSS('border-top-color', soft);
    const detail = tool.locator('.tool-invocation-detail');
    await expect(detail).toHaveCSS('border-top-width', '1px');
    await expect(detail).toHaveCSS('border-top-color', soft);
  });
}

test('theme/update message switches body to light theme', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=blank');

  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeVisible();

  await postWebviewMessage(page, { type: 'theme/update', payload: { theme: 'light' } });

  await expect(page.locator('body')).toHaveClass(/\bvscode-light\b/);
  await expect(page.locator('body')).not.toHaveClass(/\bvscode-dark\b/);
  await expect.poll(() => page.evaluate(() => document.body.dataset.vscodeThemeKind)).toBe('light');
});
