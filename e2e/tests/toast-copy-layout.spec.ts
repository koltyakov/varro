import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { waitForHarnessStartup } from './helpers';

async function openBlankChat(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto('/e2e/harness/index.html?scenario=blank');
  // Navigation finishes while Vite is still loading the webview. Wait for the composer
  // to mount and startup to finish before writing errors into the shared app state.
  await page.getByRole('textbox', { name: 'Message composer' }).waitFor();
  await waitForHarnessStartup(page);
}

for (const width of [280, 320]) {
  test(`vision warning stays above the composer at ${width}px`, async ({ page }) => {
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
      showSessionActionFeedback(
        'Image attached; use a vision-capable model or vision subagent to send it',
        'warning',
        anchor
      );
    });

    const feedback = composer.locator('.session-action-feedback.is-input-anchored');
    await expect(feedback).toBeVisible();
    await expect(feedback.locator('.session-action-feedback-message')).toHaveText(
      'Use vision model'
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
    expect(feedbackBox!.y + feedbackBox!.height).toBeLessThanOrEqual(composerBox!.y - 24);
    expect(feedbackBox!.x).toBeGreaterThanOrEqual(0);
    expect(feedbackBox!.x + feedbackBox!.width).toBeLessThanOrEqual(width);
  });

  for (const retry of [false, true]) {
    test(`compact toast copy fits at ${width}px with retry=${retry}`, async ({ page }) => {
      await openBlankChat(page, width);

      const messages = [
        'Permission automation ownership changed',
        'Failed to respond to permission',
        'Failed to update permissions',
        'Wait for the permission mode update to finish before forking',
        'Select a model before compacting the session',
        'This conversation is unavailable on the connected OpenCode server.',
        'Init is only available for blank sessions',
        'Problems context is disabled in settings',
        'Problems already added to context',
        'PDFs must be valid and total 20 MiB or less',
        'PDFs must total 20 MiB or less',
        'Table attachment timed out. Try selecting it again.',
        'Wait for pending image pastes to finish',
        'Image attached; use a vision-capable model or vision subagent to send it',
        'This paste remains inline. Text attachments support 64 KB per paste and 256 KB per draft.',
      ];
      for (const message of messages) {
        await page.evaluate(
          async ({ message: nextMessage, retry: withRetry }) => {
            const path = '/src/webview/lib/state.ts';
            // SAFETY: Vite serves this state module from the isolated E2E harness.
            const { setError, setErrorRetry } = (await import(path)) as {
              setError(value: string): void;
              setErrorRetry(action: (() => void) | null): void;
            };
            setError(nextMessage);
            setErrorRetry(withRetry ? () => {} : null);
          },
          { message, retry }
        );

        const text = page.locator('.session-action-feedback-message');
        await expect(text).toHaveAttribute('title', message);
        const geometry = await text.evaluate((element) => ({
          client: element.clientWidth,
          scroll: element.scrollWidth,
        }));
        expect.soft(geometry.scroll, message).toBeLessThanOrEqual(geometry.client);
      }
    });
  }
}

for (const width of [280, 320, 1280]) {
  test(`error details disclose the full message at ${width}px`, async ({ page }) => {
    await openBlankChat(page, width);
    const message = [
      'Unexpected server error: the provider returned HTTP 500 after 3 retries.',
      'Check the API key, base URL, and model configuration, then try again.',
      '',
      `Request ID: ${'req_'.padEnd(120, '0123456789')}`,
      ...Array.from({ length: 12 }, (_, index) => `  at frame ${index} (provider.ts:${index})`),
    ].join('\n');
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

    const feedback = page.locator('.session-action-feedback.is-error');
    await expect(feedback).toBeVisible();
    await feedback.evaluate(async (element) => {
      await Promise.all(element.getAnimations().map((animation) => animation.finished));
    });
    const collapsedBox = await feedback.boundingBox();
    expect(collapsedBox!.width).toBeLessThanOrEqual(width > 600 ? 420 : width);
    const toggle = feedback.locator('.session-action-feedback-toggle');
    await expect(toggle).toHaveAttribute('aria-label', 'Show error details');
    await toggle.focus();
    await page.keyboard.press('Enter');

    await expect(feedback).toHaveClass(/is-expanded/);
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const detail = feedback.locator('.session-action-feedback-detail');
    await expect(detail).toHaveText(message, { useInnerText: true });
    await expect(feedback.getByRole('button', { name: 'Copy error' })).toBeVisible();

    const box = await feedback.boundingBox();
    expect(box).not.toBeNull();
    // The card keeps the toast's top anchor and stays inside the viewport.
    expect(box!.y).toBeCloseTo(collapsedBox!.y, 0);
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    expect(box!.width).toBeLessThanOrEqual(width > 600 ? 520 : width);
    const geometry = await detail.evaluate((element) => ({
      clientWidth: element.clientWidth,
      scrollWidth: element.scrollWidth,
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
    }));
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth);
    expect(geometry.scrollHeight).toBeGreaterThan(geometry.clientHeight);

    // Focus uses the button background, never an outline.
    const focusOutline = await page.evaluate(() => {
      const active = document.activeElement;
      return active ? getComputedStyle(active).outlineStyle : null;
    });
    expect(focusOutline).toBe('none');

    await page.keyboard.press('Escape');
    await expect(feedback).not.toHaveClass(/is-expanded/);
    await expect(detail).toHaveCount(0);
    await expect(toggle).toHaveAttribute('aria-label', 'Show error details');
    await expect(toggle).toBeFocused();
  });
}
