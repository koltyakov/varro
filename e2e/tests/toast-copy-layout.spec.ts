import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { readClipboardText, waitForHarnessStartup, waitForNoticeEntrance } from './helpers';

async function openBlankChat(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto('/e2e/harness/index.html?scenario=blank&unbundled=1');
  // Navigation finishes while Vite is still loading the webview. Wait for the composer
  // to mount and startup to finish before writing errors into the shared app state.
  await page.getByRole('textbox', { name: 'Message composer' }).waitFor();
  await waitForHarnessStartup(page);
}

for (const width of [280, 320]) {
  test(`anchored warning stays above the composer at ${width}px`, async ({ page }) => {
    await openBlankChat(page, width);
    const composer = page.locator('.chat-input-container');
    await expect(composer).toBeVisible();
    await page.evaluate(async () => {
      const path = '/src/webview/components/chat/SessionActionFeedback.tsx';
      // SAFETY: Vite serves this feedback module from the isolated E2E harness.
      const { showSessionActionFeedback } = (await import(path)) as {
        showSessionActionFeedback(message: string, kind: 'warning', anchor: HTMLElement): void;
      };
      const anchor = document.querySelector<HTMLElement>('.chat-input-container');
      if (!anchor) throw new Error('Expected composer frame');
      showSessionActionFeedback('Text-only side questions', 'warning', anchor);
    });

    const feedback = composer.locator('.session-action-feedback.is-input-anchored');
    await expect(feedback).toBeVisible();
    await expect(feedback.locator('.session-action-feedback-message')).toHaveText(
      'Text-only side questions'
    );
    await expect(feedback).toHaveCSS('position', 'absolute');
    // Measure the final gap, not the toast's translated entrance position.
    await feedback.evaluate(async (element) => {
      await Promise.all(element.getAnimations().map((animation) => animation.finished));
    });
    const feedbackBox = await feedback.boundingBox();
    const composerBox = await composer.boundingBox();
    expect(feedbackBox).not.toBeNull();
    expect(composerBox).not.toBeNull();
    expect(composerBox!.y - feedbackBox!.y - feedbackBox!.height).toBeCloseTo(8, 0);
    expect(feedbackBox!.x).toBeGreaterThanOrEqual(0);
    expect(feedbackBox!.x + feedbackBox!.width).toBeLessThanOrEqual(width);
  });
}

async function showError(page: Page, message: string) {
  await page.evaluate(async (nextMessage) => {
    const path = '/src/webview/lib/state.ts';
    // SAFETY: Vite serves this state module from the isolated E2E harness.
    const { setError, setErrorRetry } = (await import(path)) as {
      setError(value: string): void;
      setErrorRetry(action: (() => void) | null): void;
    };
    setError(nextMessage);
    setErrorRetry(() => {});
  }, message);
}

test('a short error with Retry shows all its text at 280px', async ({ page }) => {
  await openBlankChat(page, 280);
  for (const message of [
    'Wait for the permission mode update to finish before forking',
    'This conversation is unavailable on the connected OpenCode server',
  ]) {
    await showError(page, message);
    const notice = page.locator('.chat-transport-notice.is-error');
    await expect(notice).toContainText(message.split(': ').at(-1)!);
    await expect(notice.getByRole('button', { name: 'Show details' })).toHaveCount(0);
    expect(await notice.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
  }
});

test('a sidebar error shows its whole title on one line, with the reason in the details', async ({
  page,
}) => {
  await openBlankChat(page, 300);
  const message =
    'Failed to restore OpenCode session: Failed to load restored conversation history';
  await showError(page, message);
  const notice = page.locator('.chat-transport-notice.is-error');
  const title = notice.locator('.chat-transport-title');
  expect((await title.boundingBox())!.height).toBeLessThan(20);
  expect(await title.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
  await notice.hover();
  await notice.getByRole('button', { name: 'Show details' }).click();
  await expect(notice.locator('.chat-transport-detail')).toHaveText(message);
});

for (const width of [280, 320, 1280]) {
  test(`error details show and copy the full message at ${width}px`, async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await openBlankChat(page, width);
    const detailText = [
      'the provider returned HTTP 500 after 3 retries.',
      'Check the API key, base URL, and model configuration, then try again.',
      '',
      `Request ID: ${'req_'.padEnd(120, '0123456789')}`,
      ...Array.from({ length: 16 }, (_, index) => `  at frame ${index} (provider.ts:${index})`),
    ].join('\n');
    const message = `Unexpected server error: ${detailText}`;
    await showError(page, message);

    const notice = page.locator('.chat-transport-notice.is-error');
    const card = page.locator('.chat-transport-card').filter({ has: notice });
    await expect(notice.locator('.chat-transport-title')).toContainText('Unexpected server error');
    await waitForNoticeEntrance(page);
    const collapsed = (await card.boundingBox())!;
    expect(collapsed.height).toBeLessThan(100);
    await notice.hover();
    await notice.getByRole('button', { name: 'Copy error' }).click();
    await expect(notice.getByRole('button', { name: 'Copied' })).toBeVisible();
    expect(await readClipboardText(page)).toBe(message);

    await notice.getByRole('button', { name: 'Show details' }).focus();
    await page.keyboard.press('Enter');
    await expect(notice).toHaveClass(/is-expanded/);
    const detail = notice.locator('.chat-transport-detail');
    await expect(detail).toHaveText(message, { useInnerText: true });
    await expect(detail).toHaveCSS('user-select', 'text');

    const box = (await card.boundingBox())!;
    // Opening details keeps the top in place and stays inside the view.
    expect(box.y).toBe(collapsed.y);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    const geometry = await detail.evaluate((element) => ({
      overflowsX: element.scrollWidth > element.clientWidth,
      scrollsY: element.scrollHeight > element.clientHeight,
    }));
    expect(geometry).toEqual({ overflowsX: false, scrollsY: true });
    // Whole lines only, so the edge never cuts through the text.
    expect((await detail.boundingBox())!.height % 17).toBeCloseTo(0, 1);

    await page.keyboard.press('Escape');
    await expect(notice).not.toHaveClass(/is-expanded/);
    await expect(notice.getByRole('button', { name: 'Show details' })).toBeFocused();
  });
}

test('expand, copy and Retry appear on hover without moving the close button', async ({ page }) => {
  await openBlankChat(page, 300);
  await showError(
    page,
    `Failed to restore OpenCode session: ${'Failed to load restored history. '.repeat(8)}`
  );
  await page.evaluate(async () => {
    const path = '/src/webview/lib/state.ts';
    // SAFETY: Vite serves this state module from the isolated E2E harness.
    const { setErrorRetry } = (await import(path)) as {
      setErrorRetry(retry: () => () => void): void;
    };
    setErrorRetry(() => () => {});
  });
  const notice = page.locator('.chat-transport-notice.is-error');
  const actions = notice.locator('.chat-transport-hover-actions');
  await page.mouse.move(150, 600);
  await waitForNoticeEntrance(page);
  await expect(actions).toHaveCSS('opacity', '0');
  await expect(notice.getByRole('button', { name: 'Dismiss error' })).toBeVisible();
  const close = notice.getByRole('button', { name: 'Dismiss error' });
  const box = await close.boundingBox();

  await notice.hover();
  await expect(actions).toHaveCSS('opacity', '1');
  expect(await close.boundingBox()).toEqual(box);
  expect(
    await notice
      .getByRole('button')
      .evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label')))
  ).toEqual(['Show details', 'Copy error', 'Retry', 'Dismiss error']);

  await notice.getByRole('button', { name: 'Show details' }).click();
  const details = (await notice.locator('.chat-transport-detail').boundingBox())!;
  const copy = (await notice.getByRole('button', { name: 'Copy error' }).boundingBox())!;
  expect(copy.y).toBeGreaterThanOrEqual(details.y + details.height);
  await notice.getByRole('button', { name: 'Hide details' }).click();

  await page.mouse.move(150, 600);
  await expect(actions).toHaveCSS('opacity', '0');
  await notice.getByRole('button', { name: 'Dismiss error' }).focus();
  await page.keyboard.press('Shift+Tab');
  await expect(actions).toHaveCSS('opacity', '1');
});

test('a message about an edited prompt stays clear of the header', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/e2e/harness/index.html?scenario=restored-session&unbundled=1');
  await page.locator('.user-message-card-editable').first().click();
  await expect(page.locator('.inline-edit-composer-slot')).toBeVisible();
  await page.evaluate(async () => {
    const path = '/src/webview/components/chat-input/ComposerNotice.tsx';
    // SAFETY: Vite serves this notice module from the isolated E2E harness.
    const { showComposerNotice } = (await import(path)) as {
      showComposerNotice(message: string): void;
    };
    showComposerNotice('This file type is not supported. Attach an image or text file.');
  });
  const pill = page.locator('.composer-notice').getByRole('status');
  await expect(pill).toBeVisible();
  await expect.poll(async () => (await pill.boundingBox())!.y).toBeGreaterThanOrEqual(43);
  // Playwright only clicks it when nothing else covers it.
  await pill.click();
  await expect(pill).toHaveCount(0);
});
