import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type {
  DictationProvider,
  ExtensionMessage,
  WebviewMessage,
} from '../../src/shared/protocol';
import { postWebviewMessage, waitForHarnessStartup } from './helpers';
import { answerSideQuestion, captureSideQuestions, sidePanel } from './side-question-fixture';

type DictationWindow = Omit<Window, '__sendToExtension'> & {
  __sendToExtension?: (message: WebviewMessage) => void;
  dictationActions?: string[];
  dictationPhrase?: (text: string) => void;
  dictationRunning?: boolean;
};

const chatInput = (page: Page) => page.getByRole('textbox', { name: 'Message composer' });
const chatRow = (page: Page) => page.locator('.composer-dictation-row');
const sideInput = (page: Page) => sidePanel(page).getByRole('textbox');
const sideFrame = (page: Page) => sidePanel(page).locator('.chat-input-container');
const sideMic = (page: Page) => sidePanel(page).locator('.toolbar-dictation-button');
const finish = (page: Page) => sidePanel(page).getByRole('button', { name: 'Finish dictation' });
const cancel = (page: Page) => sidePanel(page).getByRole('button', { name: 'Cancel dictation' });
const toggle = (page: Page) => postWebviewMessage(page, { type: 'command/toggle-dictation' });
const probe = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('focus')));
const phrase = (page: Page, text: string) =>
  page.evaluate((value) => {
    // SAFETY: Only this isolated page simulates the recording.
    (window as DictationWindow).dictationPhrase?.(value);
  }, text);
/** Everything that was sent to the dictation app, without status checks. */
const actions = (page: Page) =>
  page.evaluate(() =>
    // SAFETY: The ledger belongs to this isolated page.
    (window as DictationWindow).dictationActions?.filter((action) => action !== 'status')
  );

/** One dictation app for the whole view, like the extension host. No real microphone is opened. */
async function openSideQuestion(
  page: Page,
  provider: DictationProvider,
  { width = 440, theme = 'dark', running = true } = {}
) {
  await page.setViewportSize({ width, height: 720 });
  await page.goto(`/e2e/harness/index.html?scenario=restored-session&theme=${theme}`);
  await waitForHarnessStartup(page);
  await captureSideQuestions(page);
  await page.evaluate(
    ({ name, isRunning }) => {
      // SAFETY: The isolated harness owns this bridge.
      const host = window as DictationWindow;
      const send = host.__sendToExtension;
      const post = (data: ExtensionMessage) =>
        window.dispatchEvent(new MessageEvent('message', { data }));
      let recording: string | undefined;
      host.dictationActions = [];
      host.dictationRunning = isRunning;
      host.__sendToExtension = (message) => {
        if (message.type !== 'dictation/request') return send?.(message);
        const { action, requestId } = message.payload;
        host.dictationActions?.push(action);
        if (action === 'start') {
          recording = requestId;
          host.dictationPhrase = (text) =>
            post({ type: 'dictation/phrase', payload: { recordingId: requestId, text } });
        } else if (action !== 'status') recording = undefined;
        post({
          type: 'dictation/result',
          payload: {
            requestId,
            recordingId: name === 'hex' ? recording : undefined,
            available: true,
            running: !!host.dictationRunning,
            provider: name,
            state: recording ? 'recording' : 'idle',
          },
        });
      };
    },
    { name: provider, isRunning: running }
  );
  await probe(page);
  await chatInput(page).fill('/btw Why did that fail?');
  await chatInput(page).press('Enter');
  await answerSideQuestion(page);
  await expect(sideInput(page)).toBeFocused();
}

for (const provider of ['hex', 'handy', 'wispr'] as const) {
  test(`${provider} records into the side question and never lights up the chat input`, async ({
    page,
  }) => {
    await openSideQuestion(page, provider);
    const idle = await sideFrame(page).boundingBox();
    await sideMic(page).click();
    await expect(finish(page)).toBeVisible();
    await expect(cancel(page)).toHaveCount(provider === 'wispr' ? 0 : 1);
    await expect(sideMic(page)).toHaveCount(0);
    await expect(sideFrame(page)).toHaveAttribute('data-dictation-requested', 'true');
    await expect(sideInput(page)).toHaveAttribute('aria-placeholder', 'Listening…');
    await expect(sideInput(page)).toBeFocused();
    await expect(page.getByRole('button', { name: 'Finish and polish with AI' })).toHaveCount(0);
    expect(await sideFrame(page).boundingBox()).toEqual(idle);
    // Both inputs ask for the state of the same app.
    await probe(page);
    await expect(finish(page)).toBeVisible();
    await expect(chatRow(page)).toHaveCount(0);

    await finish(page).click();
    await expect(sideMic(page)).toBeEnabled();
    await expect(sideInput(page)).toBeFocused();
    await expect(chatRow(page)).toHaveCount(0);
    expect(await sideFrame(page).boundingBox()).toEqual(idle);
    expect(await actions(page)).toEqual(['start', 'stop']);
  });
}

test('the shortcut starts and finishes a recording that inserts phrases at the caret', async ({
  page,
}) => {
  await openSideQuestion(page, 'hex');
  await sideInput(page).fill('Before after');
  await sideInput(page).press('End');
  for (let i = 0; i < 5; i++) await sideInput(page).press('ArrowLeft');
  await toggle(page);
  await expect(finish(page)).toBeVisible();
  await phrase(page, 'first');
  await phrase(page, 'second');
  await expect(sideInput(page)).toHaveText('Before first second after');
  await toggle(page);
  await expect(sideMic(page)).toBeVisible();
  await expect(chatInput(page)).toHaveText('');

  await toggle(page);
  await expect(finish(page)).toBeVisible();
  await phrase(page, 'remove');
  await expect(sideInput(page)).toContainText('remove');
  await cancel(page).click();
  await expect(sideInput(page)).toHaveText('Before first second after');

  await toggle(page);
  await expect(finish(page)).toBeVisible();
  await phrase(page, 'keep');
  await expect(sideInput(page)).toContainText('keep');
  await page.keyboard.insertText('!');
  await expect(sideMic(page)).toBeVisible();
  await phrase(page, 'late');
  await expect(sideInput(page)).toHaveText('Before first second keep! after');
  expect(await actions(page)).toEqual(['start', 'stop', 'start', 'cancel', 'start', 'cancel']);
});

test('beside the chat, the shortcut follows the focus and stops either recording', async ({
  page,
}) => {
  await openSideQuestion(page, 'handy', { width: 1300 });
  const chatMic = page.locator('.chat-main-column-shell .toolbar-dictation-button');
  await toggle(page);
  await expect(finish(page)).toBeVisible();
  await expect(chatMic).toBeDisabled();
  await expect(chatMic).toHaveAttribute('aria-description', 'Handy is recording in another input.');
  await chatInput(page).focus();
  await toggle(page);
  await expect(finish(page)).toHaveCount(0);
  await expect(chatRow(page)).toHaveCount(0);
  await expect(chatMic).toBeEnabled();
  // Handy pastes into the focused input, so the text still lands where the recording started.
  await expect(sideInput(page)).toBeFocused();

  await chatInput(page).focus();
  await toggle(page);
  await expect(chatRow(page)).toBeVisible();
  await expect(finish(page)).toHaveCount(0);
  await expect(sideMic(page)).toHaveCount(0);
  await chatRow(page).getByRole('button', { name: 'Done' }).click();
  await expect(sideMic(page)).toBeVisible();
  expect(await actions(page)).toEqual(['start', 'stop', 'start', 'stop']);
});

test('a dictation app that is not running leaves no mic, and the shortcut says why', async ({
  page,
}) => {
  await openSideQuestion(page, 'hex', { running: false });
  // The chat input still shows its disabled mic.
  await expect(page.locator('.toolbar-dictation-button')).toHaveCount(1);
  await expect(sideMic(page)).toHaveCount(0);
  await toggle(page);
  await expect(sideFrame(page).getByRole('status')).toHaveText('Open Hex to dictate');
  await expect(page.locator('.composer-notice')).toHaveCount(0);
  expect(await actions(page)).toEqual([]);

  await page.evaluate(() => {
    // SAFETY: The isolated harness owns this flag.
    (window as DictationWindow).dictationRunning = true;
  });
  await probe(page);
  await expect(sideMic(page)).toBeEnabled();
});

for (const button of ['Minimize', 'Close side question']) {
  test(`${button} discards a recording that has nowhere to go`, async ({ page }) => {
    await openSideQuestion(page, 'handy');
    await sideMic(page).click();
    await expect(finish(page)).toBeVisible();
    await sidePanel(page).getByRole('button', { name: button, exact: true }).click();
    await expect(sidePanel(page)).toHaveCount(0);
    await probe(page);
    await expect(chatRow(page)).toHaveCount(0);
    expect(await actions(page)).toEqual(['start', 'cancel']);
  });
}

test('the shortcut waits while settings cover the side question', async ({ page }) => {
  await openSideQuestion(page, 'handy');
  await postWebviewMessage(page, { type: 'command/open-mcp-settings' });
  await expect(page.locator('.mcp-settings-panel')).toBeVisible();
  await toggle(page);
  expect(await actions(page)).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(page.locator('.mcp-settings-panel')).toHaveCount(0);
  await toggle(page);
  await expect(finish(page)).toBeVisible();
});

for (const { width, theme } of [
  { width: 440, theme: 'dark' },
  { width: 440, theme: 'light' },
  { width: 300, theme: 'dark' },
]) {
  test(`the controls fit one line at ${width}px in a ${theme} theme`, async ({
    page,
  }, testInfo) => {
    await openSideQuestion(page, 'hex', { width, theme });
    await page.screenshot({ path: testInfo.outputPath('ready.png') });
    await sideMic(page).click();
    await expect(sidePanel(page).locator('.composer-dictation-dot')).toBeVisible();
    await expect(sidePanel(page).locator('.composer-dictation-time')).toBeVisible({
      visible: width > 300,
    });
    await phrase(page, 'Can we add a test for the missing');
    await expect(finish(page)).toBeInViewport({ ratio: 1 });
    expect(
      await sideFrame(page).evaluate((element) => element.scrollWidth <= element.clientWidth)
    ).toBe(true);
    await page.mouse.move(1, 1);
    await page.screenshot({ path: testInfo.outputPath('recording.png'), animations: 'disabled' });
  });
}
