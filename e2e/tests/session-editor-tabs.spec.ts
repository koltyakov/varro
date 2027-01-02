import { expect, test, type Frame, type Locator } from '@playwright/test';
import type { ExtensionMessage } from '../../src/shared/protocol';

const themes = [
  {
    name: 'Dark Modern',
    kind: 'dark',
    sidebar: '#181818',
    foreground: '#cccccc',
    selection: 'rgb(55, 55, 61)',
    focused: 'rgb(4, 57, 94)',
    accent: 'rgb(77, 170, 252)',
  },
  {
    name: 'Light Modern',
    kind: 'light',
    sidebar: '#f8f8f8',
    foreground: '#3b3b3b',
    selection: 'rgb(228, 230, 241)',
    focused: 'rgb(232, 232, 232)',
    accent: 'rgb(0, 95, 184)',
  },
  {
    name: 'Solarized Dark',
    kind: 'dark',
    sidebar: '#00212b',
    foreground: '#c3d6d5',
    selection: 'rgba(0, 68, 84, 0.533)',
    focused: 'rgb(0, 90, 111)',
    accent: 'rgb(93, 213, 193)',
  },
  {
    name: 'Dark High Contrast',
    kind: 'high-contrast',
    sidebar: '#000000',
    foreground: '#ffffff',
    selection: null,
    focused: null,
    accent: 'rgb(243, 133, 24)',
  },
  {
    name: 'Light High Contrast',
    kind: 'high-contrast-light',
    sidebar: '#ffffff',
    foreground: '#000000',
    selection: null,
    focused: null,
    accent: 'rgb(15, 74, 133)',
  },
];

const running = 'session-running';
const other = 'session-completed';
const background = 'session-plan-filter';

async function publishTabs(frame: Frame, activeSessionId?: string) {
  await frame.evaluate((message) => window.postMessage(message, '*'), {
    type: 'editor-tabs/state',
    payload: {
      open: true,
      sessionIds: [running, other],
      openSessionIds: [running, other, background],
      activeSessionId,
    },
  } satisfies ExtensionMessage);
}

async function expectTabInStats(row: Locator) {
  const layout = await row.evaluate((item) => {
    const stats = item.querySelector('.session-item-stats-meta')!;
    const text = stats.querySelector('.session-item-stats-text')!.getBoundingClientRect();
    const icon = stats.querySelector('.session-item-editor-tab svg')!;
    const mark = icon.getBoundingClientRect();
    const line = stats.getBoundingClientRect();
    const age = item.querySelector('.session-item-age')!.getBoundingClientRect();
    const box = item.getBoundingClientRect();
    return {
      size: [mark.width, mark.height],
      monochrome: getComputedStyle(icon).color === getComputedStyle(stats).color,
      gap: mark.left - text.right,
      aligned: Math.abs(mark.top + mark.height / 2 - (line.top + line.height / 2)) < 1,
      fits: mark.right <= line.right && item.scrollWidth <= item.clientWidth,
      ageCentered: Math.abs(age.top + age.height / 2 - (box.top + box.height / 2)) < 1,
    };
  });
  expect(layout.gap).toBeGreaterThanOrEqual(0);
  expect(layout.gap).toBeLessThan(12);
  expect(layout).toMatchObject({
    size: [12, 12],
    monochrome: true,
    aligned: true,
    fits: true,
    ageCentered: true,
  });
}

for (const theme of themes) {
  test(`embedded session list: ${theme.name} marks the active chat in the statistics`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1450, height: 1000 });
    await page.goto(`/e2e/harness/index.html?scenario=sticky-preview&theme=${theme.kind}`);
    if (theme.selection) {
      await page.evaluate((accent) => {
        document.documentElement.style.setProperty('--vscode-textLink-foreground', accent);
      }, theme.accent);
    }
    const active = page.locator('.session-item.active');
    await expect(active.locator('.session-item-main')).toHaveAttribute('aria-current', 'page');
    const icon = active.getByRole('img', { name: 'Active chat' });
    await expect(icon.locator('path').last()).toHaveAttribute('fill', 'currentColor');
    await expectTabInStats(active);
    await expect(active.locator('.session-item-title')).toHaveCSS('font-weight', '600');
    if (!theme.selection) {
      await expect(active).toHaveCSS('box-shadow', /0px 0px 0px 1px inset/);
    }
  });
}

for (const theme of themes) {
  for (const viewport of [1020, 360]) {
    for (const sidebar of [406, 310]) {
      test(`session tabs: ${theme.name}, ${viewport}px viewport, ${sidebar}px sidebar`, async ({
        page,
      }, testInfo) => {
        await page.setViewportSize({ width: viewport, height: 740 });
        // VS Code gives the webview its own viewport. Match the preview's narrow-screen gutters.
        await page.route('**/session-host', (route) =>
          route.fulfill({
            contentType: 'text/html',
            body: `<style>body{margin:0}iframe{border:0;width:min(${sidebar}px, 100vw - 20px);height:100vh}</style>
            <iframe name="sidebar" src="/e2e/harness/index.html?scenario=status-filters&locationAlignment=1&theme=${theme.kind}"></iframe>`,
          })
        );
        await page.goto('/session-host');
        const frame = page.frame({ name: 'sidebar' })!;
        await frame.evaluate((palette) => {
          const root = document.documentElement.style;
          root.setProperty('--vscode-sideBar-background', palette.sidebar);
          root.setProperty('--vscode-sideBar-foreground', palette.foreground);
          if (palette.selection) {
            root.setProperty('--vscode-list-inactiveSelectionBackground', palette.selection);
            root.setProperty('--vscode-list-activeSelectionBackground', palette.focused);
            root.setProperty('--vscode-textLink-foreground', palette.accent);
          }
          document.getElementById('root')!.style.border = 'none';
        }, theme);
        const row = (id: string) => frame.locator(`.session-item[data-session-id="${id}"]`);
        const icon = (id: string) => row(id).locator('.session-item-editor-tab');
        const active = frame.locator('.session-item.active');
        await expect(row(running).locator('.session-item-stats-meta')).toContainText('5m 58s');
        await expect(frame.locator('.session-list-scroll').first()).toHaveCSS(
          'width',
          `${Math.min(sidebar, viewport - 20)}px`
        );
        const rows = frame.locator('.session-item[data-session-id]');
        const geometry = () =>
          rows.evaluateAll((items) =>
            items.map((item) => ({
              id: item.getAttribute('data-session-id'),
              height: item.getBoundingClientRect().height,
              width: item.getBoundingClientRect().width,
            }))
          );
        const before = await geometry();
        await publishTabs(frame, other);
        await expect(active).toHaveAttribute('data-session-id', other);
        await expect(active.locator('.session-item-title')).toHaveCSS('font-weight', '600');
        await expect(active.locator('.session-item-main')).toHaveAttribute('aria-current', 'page');
        if (theme.selection) await expect(active).toHaveCSS('background-color', theme.selection);
        else await expect(active).toHaveCSS('box-shadow', `${theme.accent} 0px 0px 0px 1px inset`);
        await expect(row(running).locator('.session-item-indicator.is-running')).toBeVisible();
        await expect(icon('session-attention')).toHaveCount(0);
        const timeOffset = await row('session-attention').evaluate((item) => {
          const rowBox = item.getBoundingClientRect();
          const age = item.querySelector('.session-item-age')!.getBoundingClientRect();
          return Math.abs(age.top + age.height / 2 - (rowBox.top + rowBox.height / 2));
        });
        expect(timeOffset).toBeLessThan(1);
        await expect(frame.locator('.session-item-editor-tab')).toHaveCount(3);
        for (const id of [running, other, background]) {
          await expect(icon(id).locator('path').last()).toHaveAttribute(
            'fill',
            id === background ? 'none' : 'currentColor'
          );
          await expectTabInStats(row(id));
        }
        expect(await geometry()).toEqual(before);
        await frame.locator('#root').screenshot({
          path: testInfo.outputPath(`${theme.name}-${viewport}-${sidebar}.png`),
        });
        await publishTabs(frame, running);
        await expect(active).toHaveAttribute('data-session-id', running);
        await active.locator('.session-item-stats-text').evaluate((stats) => {
          stats.prepend('A very long workspace folder name '.repeat(5));
        });
        await expectTabInStats(active);
        await expectTabInStats(row(other));
        await active.locator('.session-item-main').focus();
        if (theme.focused) await expect(active).toHaveCSS('background-color', theme.focused);
        await publishTabs(frame);
        await expect(active).toHaveCount(0);
        await expect(frame.locator('.session-item-editor-tab')).toHaveCount(3);
      });
    }
  }
}
