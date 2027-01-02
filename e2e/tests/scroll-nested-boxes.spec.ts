import { expect, test } from '@playwright/test';

const BOXES = [
  {
    name: 'active activity',
    html: (marker: string) =>
      `<div class="box assistant-active-activity-items" ${marker && 'data-scrollable'}>CONTENT</div>`,
  },
  {
    name: 'thinking',
    html: (marker: string) =>
      `<div class="chat-thinking-box"><div class="box thinking-content ${marker && 'has-more-above'}">CONTENT</div></div>`,
  },
  {
    name: 'expanded permission command',
    html: (marker: string) =>
      `<div class="permission-command permission-command-expanded"><span class="box permission-meta-value ${marker && 'is-scrollable'}">CONTENT</span></div>`,
  },
];

for (const { name, html } of BOXES) {
  for (const overflows of [false, true]) {
    test(`a wheel over the ${name} box ${overflows ? 'stays in it while it overflows' : 'scrolls the chat when everything fits'}`, async ({
      page,
    }) => {
      const content = `<div style="flex:none;height:${overflows ? 900 : 40}px">Text</div>`;
      // Load the webview cascade without the app, so only the browser decides what scrolls.
      await page.route('/nested-boxes.html', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `<!doctype html>
            <link rel="stylesheet" href="/src/webview/index.css">
            <div class="interactive-list" style="height:400px">
              ${html(overflows ? 'marked' : '').replace('CONTENT', content)}
              <div style="height:2000px"></div>
            </div>`,
        })
      );
      await page.goto('/nested-boxes.html');
      const box = page.locator('.box');
      const list = page.locator('.interactive-list');
      await box.evaluate((element) => (element.scrollTop = element.scrollHeight));
      await box.hover({ position: { x: 10, y: 10 } });
      await page.mouse.wheel(0, 120);

      if (!overflows) {
        await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
        return;
      }
      // Scrolling back proves that the box received the wheel after the first one had its effect.
      await page.mouse.wheel(0, -60);
      const end = await box.evaluate((element) => element.scrollHeight - element.clientHeight);
      await expect.poll(() => box.evaluate((element) => element.scrollTop)).toBeLessThan(end);
      expect(await list.evaluate((element) => element.scrollTop)).toBe(0);
    });
  }
}
