import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type {
  DictationRecordingState,
  DictationStatus,
  ExtensionMessage,
  WebviewMessage,
} from '../../src/shared/protocol';
import { postWebviewMessage, waitForHarnessStartup } from './helpers';

interface DictationHarnessWindow extends Window {
  dictationActions?: string[];
  dictationPhrase?: (text: string) => void;
  dictationState?: DictationRecordingState;
  __varroE2E?: { requests: Array<{ path: string }> };
}

for (const provider of ['handy', 'hex'] as const) {
  for (const width of [360, 900]) {
    test(`${provider} button precedes Attach and preserves composer focus at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto('/e2e/harness/index.html?scenario=blank');
      await waitForHarnessStartup(page);
      const composer = page.getByRole('textbox', { name: 'Message composer' }).first();
      await expect(composer).toBeVisible();
      await expect(page.locator('.toolbar-dictation-button')).toHaveCount(0);

      await page.evaluate((chosenProvider) => {
        // SAFETY: The isolated E2E harness installs the typed bridge and request ledger.
        const harness = window as DictationHarnessWindow;
        const originalSend = harness.__sendToExtension;
        harness.dictationActions = [];
        harness.dictationState = 'idle';
        harness.__sendToExtension = (message) => {
          // SAFETY: The composer sends protocol messages through this isolated harness bridge.
          const request = message as WebviewMessage;
          if (request.type !== 'dictation/request') return originalSend?.(message);
          harness.dictationActions?.push(request.payload.action);
          if (request.payload.action === 'start') harness.dictationState = 'recording';
          else if (request.payload.action === 'stop') harness.dictationState = 'processing';
          else if (request.payload.action !== 'status') harness.dictationState = 'idle';
          window.dispatchEvent(
            new MessageEvent('message', {
              data: {
                type: 'dictation/result',
                payload: {
                  requestId: request.payload.requestId,
                  available: true,
                  running: true,
                  provider: chosenProvider,
                  state: harness.dictationState,
                },
              },
            })
          );
        };
        window.dispatchEvent(new Event('focus'));
      }, provider);

      const mic = page.locator('.toolbar-dictation-button');
      const attach = page.getByRole('button', { name: 'Attach files' });
      await expect(mic).toBeEnabled();
      await expect(mic).toHaveAttribute(
        'aria-label',
        `Start ${provider === 'hex' ? 'Hex' : 'Handy'} dictation`
      );
      const micBox = await mic.boundingBox();
      const attachBox = await attach.boundingBox();
      expect(micBox).not.toBeNull();
      expect(attachBox).not.toBeNull();
      expect(micBox!.x + micBox!.width).toBeLessThanOrEqual(attachBox!.x);
      expect(Math.abs(micBox!.y - attachBox!.y)).toBeLessThan(1);

      const send = page.getByRole('button', { name: 'Send (Enter)', exact: true });
      const sendBox = await send.boundingBox();
      expect(sendBox).not.toBeNull();
      expect(attachBox!.x - micBox!.x - micBox!.width).toBeCloseTo(3, 1);
      expect(sendBox!.x - attachBox!.x - attachBox!.width).toBeCloseTo(9, 1);
      for (const button of [mic, attach, send]) {
        const buttonBox = await button.boundingBox();
        const iconBox = await button.locator('.ui-icon, svg').boundingBox();
        expect(buttonBox).not.toBeNull();
        expect(iconBox).not.toBeNull();
        expect(iconBox!.width).toBe(15);
        expect(iconBox!.height).toBe(15);
        const opticalOffset = button === mic ? -0.5 : 0;
        expect(iconBox!.x + iconBox!.width / 2).toBeCloseTo(
          buttonBox!.x + buttonBox!.width / 2 + opticalOffset,
          2
        );
        expect(iconBox!.y + iconBox!.height / 2).toBeCloseTo(
          buttonBox!.y + buttonBox!.height / 2,
          2
        );
      }

      const idleCaretColor = await composer.evaluate(
        (element) => getComputedStyle(element).caretColor
      );
      const dictationRow = page.locator('.composer-dictation-row');
      await expect(dictationRow).toHaveCount(0);
      await page.evaluate(() => {
        // A theme may map chart-orange to red. It must not recolor the caret.
        document.documentElement.style.setProperty('--vscode-charts-orange', '#f14c4c');
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              type: 'files/dropped',
              payload: [
                { path: '/workspace/composer.css', relativePath: 'composer.css', type: 'file' },
              ],
            },
          })
        );
      });
      const attachment = page.locator('.chat-attachment-chip').filter({ hasText: 'composer.css' });
      await expect(attachment).toBeVisible();
      await composer.fill('Existing draft. ');
      await composer.press('ArrowLeft');
      const cursorOffset = await composer.evaluate(() => window.getSelection()?.anchorOffset);
      const frame = page.locator('.chat-input-container').first();
      await expect(composer).toBeFocused();
      // Focus animates the frame border. Capture its settled color, not an
      // intermediate oklab value that cannot be restored after dictation ends.
      await frame.evaluate(async (element) => {
        await Promise.all(element.getAnimations().map((animation) => animation.finished));
      });
      const idleFrameBox = await frame.boundingBox();
      const idleComposerBox = await composer.boundingBox();
      const idleAttachmentBox = await attachment.boundingBox();
      const idleBorderColor = await frame.evaluate(
        (element) => getComputedStyle(element).borderTopColor
      );
      const idleBackground = await frame.evaluate(
        (element) => getComputedStyle(element).backgroundImage
      );
      await mic.click();
      await expect(mic).toHaveAttribute('aria-pressed', 'true');
      await expect(dictationRow.getByRole('status')).toHaveText(
        'Dictation on. Click Done when finished.'
      );
      await expect(dictationRow.getByRole('img', { name: '1 attachment' })).toBeVisible();
      await expect(attachment).toBeHidden();
      expect(await frame.boundingBox()).toEqual(idleFrameBox);
      const composerBox = await composer.boundingBox();
      expect(Math.abs(composerBox!.y - idleComposerBox!.y)).toBeLessThan(0.5);
      await expectEvenRowInsets(page);
      await expect(composer).toHaveAttribute(
        'aria-placeholder',
        'Speak, then click Done to insert your text'
      );
      const dictationColor = 'rgb(255, 165, 0)';
      const recordingColor = await dictationRow
        .locator('.composer-dictation-dot')
        .evaluate((element) => getComputedStyle(element).backgroundColor);
      expect(recordingColor).not.toBe(dictationColor);
      await expect(composer).toHaveCSS('caret-color', dictationColor);
      await expect(frame).toHaveCSS('border-top-color', 'rgb(241, 76, 76)');
      await expect(frame).not.toHaveCSS('background-image', idleBackground);
      expect(dictationColor).not.toBe(idleCaretColor);
      await expect(composer).toBeFocused();
      await expect(composer).toHaveText('Existing draft.');
      expect(await composer.evaluate(() => window.getSelection()?.anchorOffset)).toBe(cursorOffset);
      await mic.click();
      await expect(mic).toHaveAttribute('aria-pressed', 'false');
      await expect(mic).toBeEnabled();
      await expect(dictationRow).toHaveCount(0);
      expect(await frame.boundingBox()).toEqual(idleFrameBox);
      expect(await attachment.boundingBox()).toEqual(idleAttachmentBox);
      await expect(composer).toHaveCSS('caret-color', idleCaretColor);
      await expect(frame).toHaveCSS('border-top-color', idleBorderColor);
      await expect(frame).toHaveCSS('background-image', idleBackground);
      await expect(composer).toBeFocused();
      await page.keyboard.insertText('Dictated words');
      await expect(composer).toContainText('Dictated words');

      await mic.click();
      await mic.click({ button: 'right' });
      await expect(mic).toHaveAttribute('aria-pressed', 'false');
      await expect(dictationRow).toHaveCount(0);
      for (const name of ['Done', 'Cancel']) {
        await mic.click();
        await dictationRow.getByRole('button', { name }).click();
        await expect(dictationRow).toHaveCount(0);
        await expect(attachment).toBeVisible();
        await expect(composer).toBeFocused();
      }
      await expect(composer).toHaveCSS('caret-color', idleCaretColor);
      const result = await page.evaluate(() => {
        // SAFETY: These ledgers belong to the isolated test page, not a live session.
        const harness = window as DictationHarnessWindow;
        return {
          actions: harness.dictationActions,
          sends: harness.__varroE2E?.requests.filter((request) =>
            request.path.includes('/prompt_async')
          ).length,
        };
      });
      expect(result.actions).toEqual([
        'status',
        'start',
        'stop',
        'start',
        'cancel',
        'start',
        'stop',
        'start',
        'cancel',
      ]);
      expect(result.sends).toBe(0);
    });
  }
}

/** The row's last button sits as far from the frame as Send does. */
async function expectEvenRowInsets(page: Page) {
  const insets = await page
    .locator('.chat-input-container')
    .first()
    .evaluate((frame) => {
      const outer = frame.getBoundingClientRect();
      const done = frame.querySelector('.composer-dictation-done')!.getBoundingClientRect();
      // The narrowest toolbar drops Send to keep an active mic.
      const send = frame.querySelector('.toolbar-send-controls')?.getBoundingClientRect();
      // Measured from inside the 1px border.
      return {
        top: done.top - outer.top - 1,
        right: outer.right - done.right - 1,
        send: send && outer.right - send.right - 1,
      };
    });
  expect(insets.top).toBeCloseTo(8, 1);
  expect(insets.right).toBeCloseTo(8, 1);
  if (insets.send !== undefined) expect(insets.right).toBeCloseTo(insets.send, 1);
}

async function openDictationComposer(
  page: Page,
  dictation: Omit<DictationStatus, 'available'>,
  theme = 'dark'
) {
  await page.setViewportSize({ width: 440, height: 800 });
  await page.goto(`/e2e/harness/index.html?scenario=blank&theme=${theme}`);
  await waitForHarnessStartup(page);
  await page.evaluate((result) => {
    // SAFETY: The isolated E2E harness installs the typed bridge.
    const harness = window as DictationHarnessWindow;
    const originalSend = harness.__sendToExtension;
    harness.__sendToExtension = (message) => {
      // SAFETY: The composer sends protocol messages through this isolated harness bridge.
      const request = message as WebviewMessage;
      if (request.type !== 'dictation/request') return originalSend?.(message);
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'dictation/result',
            payload: {
              requestId: request.payload.requestId,
              available: true,
              provider: 'handy',
              ...result,
            },
          },
        })
      );
    };
    window.dispatchEvent(new Event('focus'));
  }, dictation);
  await expect(page.locator('.toolbar-dictation-button')).toBeVisible();

  // The default harness provider has no icon, so pick a model whose provider does.
  await page.locator('.model-picker-btn').click();
  await page.locator('.dropdown-item').filter({ hasText: 'GPT-4.1 mini' }).click();
  await expect(page.locator('.model-picker-btn .provider-icon')).toBeVisible();
}

test('a disabled Hex mic explains the missing permission', async ({ page }) => {
  const reason = 'Turn on Hex in System Settings → Privacy & Security → Accessibility.';
  await openDictationComposer(page, {
    provider: 'hex',
    running: false,
    state: 'idle',
    disabledReason: reason,
  });
  const mic = page.locator('.toolbar-dictation-button');
  await expect(mic).toBeDisabled();
  await mic.hover();
  const tooltip = page.getByRole('tooltip');
  await expect(tooltip).toHaveText(reason);
  await expect(tooltip).toBeInViewport({ ratio: 1 });
  await expect(mic).toHaveAccessibleDescription(reason);
});

for (const theme of ['dark', 'light'] as const) {
  for (const width of [300, 460, 900]) {
    test(`a failed start explains itself above a ${width}px ${theme} composer`, async ({
      page,
    }, testInfo) => {
      await openDictationComposer(page, { provider: 'hex', running: true, state: 'idle' }, theme);
      await page.setViewportSize({ width, height: 640 });
      await page.evaluate(() => {
        // SAFETY: The isolated harness owns the message bridge. No real microphone is opened.
        const harness = window as DictationHarnessWindow;
        const send = harness.__sendToExtension;
        harness.dictationActions = [];
        harness.__sendToExtension = (message) => {
          // SAFETY: The composer sends typed messages through this harness bridge.
          const request = message as WebviewMessage;
          if (request.type !== 'dictation/request') return send?.(message);
          const { action, requestId } = request.payload;
          harness.dictationActions?.push(action);
          const payload: DictationStatus & { requestId: string } = {
            requestId,
            available: true,
            running: true,
            provider: 'hex',
            state: 'idle',
          };
          if (action === 'start')
            payload.error = 'Hex start failed: Unsupported Hex microphone sample rate.';
          window.dispatchEvent(
            new MessageEvent('message', { data: { type: 'dictation/result', payload } })
          );
        };
      });
      const composer = page.getByRole('textbox', { name: 'Message composer' }).first();
      const frame = page.locator('.chat-input-container').first();
      const mic = page.locator('.toolbar-dictation-button');
      const notice = page.locator('.composer-notice');
      await composer.fill('Existing draft');
      const idle = await frame.boundingBox();

      await mic.click();
      await expect(notice.getByRole('status')).toHaveText(
        "Varro can't record from this microphone. Choose another one in Hex."
      );
      await expect(page.locator('.session-action-feedback')).toHaveCount(0);
      expect(await frame.boundingBox()).toEqual(idle);
      const layout = await notice.evaluate((element) => {
        const text = element.querySelector('.composer-notice-text')!;
        const row = element.querySelector('.composer-notice-row')!;
        return {
          clipped: text.scrollHeight > text.clientHeight || text.scrollWidth > text.clientWidth,
          overflows: row.scrollWidth > row.clientWidth,
          detailBelowTitle:
            element.querySelector('.composer-notice-detail')!.getBoundingClientRect().top >=
            element.querySelector('.composer-notice-title')!.getBoundingClientRect().bottom - 1,
        };
      });
      expect(layout.clipped).toBe(false);
      expect(layout.overflows).toBe(false);
      expect(layout.detailBelowTitle).toBe(true);
      await page.screenshot({ path: testInfo.outputPath('notice.png') });

      await expect(notice.getByRole('button')).toHaveCount(1);
      await notice.getByRole('button', { name: 'Dismiss message' }).click();
      await expect(notice).toHaveCount(0);
      await expect(composer).toBeFocused();
      await mic.click();
      await expect(notice).toBeVisible();
      await page.keyboard.type('!');
      await expect(notice).toHaveCount(0);
      await expect(composer).toContainText('!');
      const starts = await page.evaluate(() => {
        // SAFETY: This ledger belongs to the isolated test page.
        const harness = window as DictationHarnessWindow;
        return harness.dictationActions?.filter((action) => action === 'start').length;
      });
      expect(starts).toBe(2);
      await mic.click();
      await expect(notice).toBeVisible();
      await expect(notice).toHaveCount(0, { timeout: 7_000 });
    });
  }
}

test('focusing a second window does not show its recording row or interrupt the first', async ({
  page,
}) => {
  const other = await page.context().newPage();
  for (const view of [page, other]) {
    await openDictationComposer(view, { provider: 'hex', running: true, state: 'idle' });
    await view.evaluate(() => {
      // SAFETY: Both isolated pages share this simulated desktop capture. Only
      // the page that started it knows its own request ID.
      const harness = window as DictationHarnessWindow;
      const send = harness.__sendToExtension;
      let recordingId: string | undefined;
      harness.__sendToExtension = (message) => {
        // SAFETY: The test harness receives typed messages from the composer.
        const request = message as WebviewMessage;
        if (request.type !== 'dictation/request') return send?.(message);
        const { action, requestId } = request.payload;
        if (action === 'start') {
          recordingId = requestId;
          localStorage.setItem('test:hex', 'recording');
        } else if (action !== 'status') {
          recordingId = undefined;
          localStorage.removeItem('test:hex');
        }
        const state = localStorage.getItem('test:hex') ? 'recording' : 'idle';
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              type: 'dictation/result',
              payload: {
                requestId,
                recordingId,
                state,
                available: true,
                running: true,
                provider: 'hex',
              },
            },
          })
        );
      };
    });
  }
  const mic = page.locator('.toolbar-dictation-button');
  const otherMic = other.locator('.toolbar-dictation-button');
  await page.bringToFront();
  await mic.click();
  await expect(page.locator('.composer-dictation-row')).toBeVisible();
  await other.bringToFront();
  await other.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(otherMic).toHaveAttribute('aria-pressed', 'false');
  await expect(other.locator('.composer-dictation-row')).toHaveCount(0);
  await expect(other.locator('.chat-input-container[data-dictation-requested="true"]')).toHaveCount(
    0
  );
  await page.bringToFront();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(mic).toHaveAttribute('aria-pressed', 'true');
  await mic.click();
  await expect(page.locator('.composer-dictation-row')).toHaveCount(0);
});

for (const { width, files } of [
  { width: 440, files: 6 },
  { width: 300, files: 2 },
  { width: 240, files: 2 },
]) {
  test(`the recording row replaces ${files} attachments at ${width}px without moving the chat`, async ({
    page,
  }) => {
    await openDictationComposer(page, { provider: 'wispr', running: true, state: 'recording' });
    await page.setViewportSize({ width, height: 800 });
    const row = page.locator('.composer-dictation-row');
    const mic = page.locator('.toolbar-dictation-button');
    const frame = page.locator('.chat-input-container').first();
    const report = (state: DictationRecordingState) =>
      page.evaluate((next) => {
        // SAFETY: The isolated harness owns the simulated recording state.
        const harness = window as DictationHarnessWindow;
        harness.__sendToExtension = (message) => {
          // SAFETY: The composer sends typed messages through this harness bridge.
          const request = message as WebviewMessage;
          if (request.type !== 'dictation/request') return;
          if (request.payload.action !== 'status')
            harness.dictationState = request.payload.action === 'start' ? 'recording' : 'idle';
          window.dispatchEvent(
            new MessageEvent('message', {
              data: {
                type: 'dictation/result',
                payload: {
                  requestId: request.payload.requestId,
                  available: true,
                  running: true,
                  provider: 'wispr',
                  state: harness.dictationState,
                },
              },
            })
          );
        };
        harness.dictationState = next;
        window.dispatchEvent(new Event('focus'));
      }, state);
    await report('idle');
    await expect(row).toHaveCount(0);
    await page.evaluate((count) => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'files/dropped',
            payload: Array.from({ length: count }, (_, index) => ({
              path: `/workspace/attached-file-${index}.css`,
              relativePath: `attached-file-${index}.css`,
              type: 'file',
            })),
          },
        })
      );
    }, files);
    await expect(page.locator('.chat-attachment-chip')).toHaveCount(files);
    // The narrowest composer hides an idle mic, so start from a wider one.
    if (width < 300) await page.setViewportSize({ width: 300, height: 800 });
    await expect(mic).toBeVisible();
    const idle = await frame.boundingBox();
    await mic.click();
    await expect(row).toBeVisible();
    expect(await frame.boundingBox()).toEqual(idle);
    if (width < 300) await page.setViewportSize({ width, height: 800 });
    await expect(row.getByRole('button')).toHaveText(['Done']);
    await expectEvenRowInsets(page);
    const overflow = await row
      .locator('.composer-dictation-info')
      .evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(overflow).toBe(0);
    await row.getByRole('button', { name: 'Done' }).click();
    await expect(row).toHaveCount(0);
    await expect(page.locator('.chat-attachment-chip').first()).toBeVisible();
    if (width >= 300) expect(await frame.boundingBox()).toEqual(idle);
  });
}

test('Hex inserts paused phrases at the caret, drains on finish and protects manual edits', async ({
  page,
}) => {
  await openDictationComposer(page, { provider: 'hex', running: true, state: 'idle' });
  await page.evaluate(() => {
    // SAFETY: The isolated harness owns the message bridge. No real microphone is opened.
    const harness = window as DictationHarnessWindow;
    const send = harness.__sendToExtension;
    const post = (data: ExtensionMessage) =>
      window.dispatchEvent(new MessageEvent('message', { data }));
    let recordingId: string | undefined;
    harness.dictationActions = [];
    harness.__sendToExtension = (message) => {
      // SAFETY: The harness receives typed messages from the composer.
      const request = message as WebviewMessage;
      if (request.type !== 'dictation/request') return send?.(message);
      const { action, requestId } = request.payload;
      harness.dictationActions?.push(action);
      if (action === 'start') {
        recordingId = requestId;
        harness.dictationPhrase = (text) =>
          post({ type: 'dictation/phrase', payload: { recordingId: requestId, text } });
      } else if (action !== 'status') {
        if (!recordingId || request.payload.recordingId !== recordingId)
          throw new Error('Wrong recording');
        if (action === 'stop') harness.dictationPhrase?.('last');
        recordingId = undefined;
      }
      post({
        type: 'dictation/result',
        payload: {
          requestId,
          recordingId,
          available: true,
          running: true,
          provider: 'hex',
          state: recordingId ? 'recording' : 'idle',
        },
      });
    };
  });
  const phrase = (text: string) =>
    page.evaluate((value) => {
      // SAFETY: Only this isolated test creates the simulated recording.
      (window as DictationHarnessWindow).dictationPhrase?.(value);
    }, text);
  const composer = page.getByRole('textbox', { name: 'Message composer' }).first();
  const mic = page.locator('.toolbar-dictation-button');
  await composer.fill('Before after');
  await composer.press('End');
  for (let i = 0; i < 5; i++) await composer.press('ArrowLeft');
  await mic.click();
  await phrase('first');
  await expect(composer).toHaveText('Before first after');
  await expect(mic).toHaveAttribute('aria-pressed', 'true');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await phrase('second');
  await expect(composer).toHaveText('Before first second after');
  await mic.click();
  await expect(composer).toHaveText('Before first second last after');
  await expect(mic).toHaveAttribute('aria-pressed', 'false');
  await expect(composer).toBeFocused();
  await mic.click();
  await phrase('remove');
  await expect(composer).toContainText('remove');
  await mic.click({ button: 'right' });
  await expect(composer).toHaveText('Before first second last after');
  await mic.click();
  await phrase('keep');
  await expect(composer).toContainText('keep');
  await page.keyboard.insertText('!');
  await expect(mic).toHaveAttribute('aria-pressed', 'false');
  await phrase('late');
  await expect(composer).toHaveText('Before first second last keep! after');
  const result = await page.evaluate(() => {
    // SAFETY: The harness logs requests to the fake extension.
    const harness = window as DictationHarnessWindow;
    return {
      actions: harness.dictationActions,
      sent: harness.__varroE2E?.requests.some((request) => request.path.includes('/prompt_async')),
    };
  });
  expect(result.actions?.filter((action) => action !== 'status')).toEqual([
    'start',
    'stop',
    'start',
    'cancel',
    'start',
    'cancel',
  ]);
  expect(result.sent).toBe(false);
});

async function narrowToolbar(page: Page) {
  const layouts = [];
  for (let width = 440; width >= 240; width -= 4) {
    await page.setViewportSize({ width, height: 800 });
    await expect
      .poll(
        () =>
          page.locator('.toolbar-main').evaluate((toolbar) => {
            const pickers = toolbar.querySelectorAll('.toolbar-left .toolbar-picker');
            const lastPicker = pickers[pickers.length - 1]!.getBoundingClientRect();
            const right = toolbar.querySelector('.toolbar-right')!;
            return right.getBoundingClientRect().left - lastPicker.right;
          }),
        { message: `gap after the pickers at ${width}px` }
      )
      // The 6px row gap, less the fitter's 1px tolerance and subpixel rounding.
      .toBeGreaterThanOrEqual(4);
    layouts.push(
      await page.locator('.toolbar-main').evaluate((toolbar) => {
        const name = toolbar.querySelector<HTMLElement>('.model-name-text')!;
        const labels = toolbar.querySelector<HTMLElement>('.toolbar-left')!.innerText;
        return {
          agentLabel: labels.includes('Build'),
          reasoningLabel: labels.includes('Default'),
          providerIcon: toolbar.querySelector('.model-picker-btn .provider-icon') !== null,
          truncated: name.scrollWidth > name.clientWidth,
          mic: toolbar.querySelector('.toolbar-dictation-button') !== null,
          attach: toolbar.querySelector('.toolbar-attach-button') !== null,
        };
      })
    );
  }
  return layouts;
}

test('narrowing compacts labels, provider icon, model name, mic, then attachments', async ({
  page,
}) => {
  await openDictationComposer(page, { running: true, state: 'idle' });
  const layouts = await narrowToolbar(page);

  const firstIndexes = [
    layouts.findIndex((layout) => !layout.agentLabel),
    layouts.findIndex((layout) => !layout.reasoningLabel),
    layouts.findIndex((layout) => !layout.providerIcon),
    layouts.findIndex((layout) => layout.truncated),
    layouts.findIndex((layout) => !layout.mic),
    layouts.findIndex((layout) => !layout.attach),
  ];
  expect(firstIndexes[0]).toBeGreaterThan(0);
  for (let index = 1; index < firstIndexes.length; index += 1) {
    expect(firstIndexes[index], JSON.stringify(firstIndexes)).toBeGreaterThan(
      firstIndexes[index - 1]!
    );
  }
});

test('narrowing hides a mic whose app is not running before compacting labels', async ({
  page,
}) => {
  await openDictationComposer(page, { running: false, state: 'idle' });
  const layouts = await narrowToolbar(page);

  const firstWithoutMic = layouts.findIndex((layout) => !layout.mic);
  expect(firstWithoutMic).toBeGreaterThan(0);
  expect(layouts[firstWithoutMic]).toMatchObject({
    agentLabel: true,
    reasoningLabel: true,
    providerIcon: true,
    truncated: false,
    attach: true,
  });

  await page.setViewportSize({ width: 440, height: 800 });
  await expect(page.locator('.toolbar-dictation-button')).toBeVisible();
});

test('narrowing keeps a recording mic so it can be stopped', async ({ page }) => {
  await openDictationComposer(page, { running: true, state: 'recording' });
  const layouts = await narrowToolbar(page);

  expect(layouts.every((layout) => layout.mic)).toBe(true);
  expect(layouts.at(-1)?.attach).toBe(false);
});

test('the keyboard shortcut waits until settings no longer cover the composer', async ({
  page,
}) => {
  await openDictationComposer(page, { running: true, state: 'recording' });
  await page.evaluate(() => {
    // SAFETY: The isolated harness bridge is replaced only on this test page.
    const harness = window as DictationHarnessWindow;
    const send = harness.__sendToExtension;
    harness.dictationActions = [];
    harness.__sendToExtension = (message) => {
      // SAFETY: The composer sends protocol messages through this isolated harness bridge.
      const request = message as WebviewMessage;
      if (request.type !== 'dictation/request') return send?.(message);
      const { action, requestId } = request.payload;
      if (action !== 'status') harness.dictationActions?.push(action);
      const result: ExtensionMessage = {
        type: 'dictation/result',
        payload: {
          requestId,
          available: true,
          running: true,
          provider: 'handy',
          state: action === 'start' ? 'recording' : 'idle',
        },
      };
      window.dispatchEvent(new MessageEvent('message', { data: result }));
    };
    window.dispatchEvent(new Event('focus'));
  });
  const actions = () =>
    // SAFETY: The ledger belongs to this isolated test page.
    page.evaluate(() => (window as DictationHarnessWindow).dictationActions);
  const toggle = () => postWebviewMessage(page, { type: 'command/toggle-dictation' });
  const row = page.locator('.composer-dictation-row');
  await expect(row).toHaveCount(0);

  await postWebviewMessage(page, { type: 'command/open-mcp-settings' });
  await expect(page.locator('.mcp-settings-panel')).toBeVisible();
  await toggle();
  await page.keyboard.press('Escape');
  await expect(page.locator('.mcp-settings-panel')).toHaveCount(0);
  expect(await actions()).toEqual([]);

  await toggle();
  await expect(row).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message composer' }).first()).toBeFocused();
  await toggle();
  await expect(row).toHaveCount(0);
  expect(await actions()).toEqual(['start', 'stop']);
});
