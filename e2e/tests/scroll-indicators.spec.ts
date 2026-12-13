import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  // Load the webview cascade without the app clock changing steps during a measurement.
  await page.route('/indicators.html', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html>
        <link rel="stylesheet" href="/src/webview/index.css">
        <div class="interactive-list-track virtualized">
          <div class="interactive-item-container interactive-response"></div>
        </div>`,
    })
  );
  await page.goto('/indicators.html');
});

test('off-core rows pause indicators and restore the stepped clock and independent shimmers', async ({
  page,
}) => {
  const states = await page.locator('.interactive-item-container').evaluate((row) => {
    row.innerHTML = `
      <span class="shimmer-progress">Working<span class="chat-animated-ellipsis"></span></span>
      <div class="chat-tool-invocation-part"><span class="shimmer-progress">Tool</span></div>
      <div class="manage-models-attention"><span class="shimmer-progress">Model</span></div>`;
    const indicators = row.querySelectorAll('.shimmer-progress, .chat-animated-ellipsis');
    const snapshot = () =>
      Array.from(indicators, (el) => {
        const dots = el.matches('.chat-animated-ellipsis');
        const style = getComputedStyle(el, dots ? '::after' : null);
        return `${style.animationName} ${style.animationPlayState}`;
      });
    const fallback = snapshot();
    document.documentElement.dataset.shimmerStep = '2';
    document.documentElement.dataset.ellipsisStep = '1';
    const stepped = snapshot();
    row.classList.add('interactive-item-off-core');
    const paused = snapshot();
    row.classList.remove('interactive-item-off-core');
    return { fallback, stepped, paused, resumed: snapshot() };
  });
  const animations = [
    'chat-thinking-shimmer',
    'ellipsis',
    'tool-activity-wave',
    'chat-thinking-shimmer',
  ];
  expect(states.fallback).toEqual(animations.map((name) => `${name} running`));
  expect(states.stepped).toEqual(['none running', 'none running', ...states.fallback.slice(2)]);
  expect(states.paused).toEqual(animations.map((name) => `${name} paused`));
  expect(states.resumed).toEqual(states.stepped);
});

test('crossing the core boundary does not restyle unrelated message descendants', async ({
  page,
}) => {
  await page.locator('.interactive-item-container').evaluate((row) => {
    document.documentElement.dataset.shimmerStep = '2';
    document.documentElement.dataset.ellipsisStep = '1';
    row.innerHTML =
      '<span class="shimmer-progress">Working</span>' + '<span>text</span>'.repeat(100);
    void row.getBoundingClientRect();
  });
  const cdp = await page.context().newCDPSession(page);
  const counts: number[] = [];
  cdp.on('Tracing.dataCollected', ({ value }) => {
    const events: Array<{ name?: string; args?: { elementCount?: number } }> = value;
    for (const event of events) {
      if (event.name === 'UpdateLayoutTree' && event.args?.elementCount !== undefined) {
        counts.push(event.args.elementCount);
      }
    }
  });
  const complete = new Promise<boolean>((resolve) =>
    cdp.once('Tracing.tracingComplete', (event) => resolve(!event.dataLossOccurred))
  );
  await cdp.send('Tracing.start', { categories: 'devtools.timeline' });
  try {
    await page.evaluate(() => {
      const row = document.querySelector('.interactive-item-container')!;
      for (const offCore of [true, false]) {
        row.classList.toggle('interactive-item-off-core', offCore);
        void row.getBoundingClientRect();
      }
    });
  } finally {
    await cdp.send('Tracing.end');
    expect(await complete).toBe(true);
    await cdp.detach();
  }
  // The shimmer must change on both passes. Neither pass should visit all 100 text spans.
  expect(counts.filter((count) => count > 0).length).toBeGreaterThanOrEqual(2);
  expect(Math.max(...counts)).toBeLessThan(10);
});
