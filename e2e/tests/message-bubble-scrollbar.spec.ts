import { expect, test } from '@playwright/test';
import type { WebviewMessage } from '../../src/shared/protocol';
import type { MessageEntry, Session } from '../../src/webview/types';
import {
  getVisibleMessageAnchor,
  installPlaybackCapture,
  sampleMessageTopAcrossFrames,
  waitForAnimationFrames,
} from './helpers';

const session: Session = {
  id: 'session-prompt-preview',
  projectID: 'test',
  directory: '/workspace',
  title: 'Prompt previews',
  version: '1',
  time: { created: 1, updated: 1 },
};

function prompt(index: number, text: string, originSessionID?: string): MessageEntry {
  const id = `prompt-${index}`;
  return {
    info: {
      id,
      sessionID: session.id,
      originSessionID,
      role: 'user',
      delivery: 'queue',
      time: { created: index + 1 },
      agent: 'build',
      model: { providerID: 'openai', modelID: 'test' },
    },
    parts: [{ id: `text-${index}`, sessionID: session.id, messageID: id, type: 'text', text }],
  };
}

for (const width of [480, 1280]) {
  test(`long prompts expand in place with the standard bubble color at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const text = 'Check the reconnect flow. '.repeat(80) + '\nReport the result.';
    const initialMessages = Array.from({ length: 50 }, (_, index) =>
      prompt(index, index === 49 ? text : `Short prompt ${index}`)
    );
    await installPlaybackCapture(page, { session, initialMessages });
    await page.goto('/e2e/harness/index.html?scenario=session-playback');
    const card = page.locator('[data-msg-id="prompt-49"] .user-message-card');
    const previous = page.locator('[data-msg-id="prompt-48"] .user-message-card');
    const content = card.locator('.user-message-text-scroll');
    await expect(card.getByRole('button', { name: 'Show more', exact: true })).toBeInViewport();
    await expect(previous.locator('.prompt-actions')).toHaveCount(0);
    await expect(previous).toHaveCSS('padding-bottom', '12px');
    if (width === 1280) {
      await page.evaluate(() => {
        document.documentElement.style.setProperty(
          '--vscode-chat-requestBubbleBackground',
          '#263c58'
        );
      });
      await expect(previous).toHaveCSS('background-color', 'rgb(38, 60, 88)');
    }
    const color = await previous.evaluate((element) => getComputedStyle(element).backgroundColor);
    await expect(card).toHaveCSS('background-color', color);
    await expect(content).toHaveCSS('overflow-y', 'clip');
    expect(
      await content.evaluate(
        (element) => element.clientHeight / parseFloat(getComputedStyle(element).lineHeight)
      )
    ).toBeCloseTo(6, 1);
    const before = await card.boundingBox();
    await card.locator('.prompt-toggle').click();
    await expect(content).toHaveCSS('overflow-y', 'visible');
    await waitForAnimationFrames(page, 12);
    const after = await card.boundingBox();
    expect(Math.abs(after!.y - before!.y)).toBeLessThanOrEqual(1);
    expect(after!.width).toBeGreaterThan(before!.width);
    expect(
      await card.evaluate((element) =>
        Math.abs(element.parentElement!.clientWidth - element.getBoundingClientRect().width)
      )
    ).toBeLessThanOrEqual(1);
    await page.mouse.move(0, 0);
    await expect(card).toHaveCSS('background-color', color);
    await card.getByRole('button', { name: 'Show less', exact: true }).click();
    await expect(content).toHaveCSS('overflow-y', 'clip');
    await expect(page.locator('.inline-edit-composer-slot')).toHaveCount(0);
  });

  for (const target of ['input', 'sticky message']) {
    test(`${target} scrollbar matches chat width and stays dim at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(
        `/e2e/harness/index.html?scenario=${target === 'sticky message' ? 'sticky-preview' : 'tool-cards'}`
      );
      if (target === 'sticky message') {
        await page.locator('.interactive-list').evaluate((element) => {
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
      }
      const scrollArea = page
        .locator(target === 'input' ? '.rich-composer' : '.latest-user-message-sticky-text')
        .first();
      await expect(scrollArea).toBeVisible();
      const text = Array.from({ length: 50 }, (_, index) => `Prompt line ${index}`).join('\n');
      if (target === 'input') {
        await scrollArea.fill(text);
      }
      await page.mouse.move(0, 0);

      const scrollbars = await scrollArea.evaluate((element) => {
        const chat = document.querySelector('.interactive-list');
        if (!chat) throw new Error('Chat scroll container is missing');
        const areaTrack = getComputedStyle(element, '::-webkit-scrollbar');
        const chatTrack = getComputedStyle(chat, '::-webkit-scrollbar');
        const areaThumb = getComputedStyle(element, '::-webkit-scrollbar-thumb');
        const chatThumb = getComputedStyle(chat, '::-webkit-scrollbar-thumb');
        return {
          overflowing: element.scrollHeight > element.clientHeight,
          areaWidth: areaTrack.width,
          chatWidth: chatTrack.width,
          areaBorder: areaThumb.borderLeftWidth,
          chatBorder: chatThumb.borderLeftWidth,
          color: areaThumb.backgroundColor,
        };
      });

      expect(scrollbars.overflowing).toBe(true);
      expect(scrollbars.areaWidth).toBe('10px');
      expect(scrollbars.areaWidth).toBe(scrollbars.chatWidth);
      expect(scrollbars.areaBorder).toBe(scrollbars.chatBorder);
      expect(scrollbars.color).toMatch(/\/ 0\.1\)$/);

      await (
        target === 'sticky message' ? page.locator('.latest-user-message-sticky') : scrollArea
      ).hover();
      const hoverColor = await scrollArea.evaluate(
        (element) => getComputedStyle(element, '::-webkit-scrollbar-thumb').backgroundColor
      );
      expect(hoverColor).toMatch(/\/ 0\.16\)$/);
    });
  }
}

for (const source of ['user', 'agent']) {
  test(`${source} prompt keeps its expanded height across virtual remounts`, async ({ page }) => {
    await page.setViewportSize({ width: 483, height: 800 });
    const last = prompt(
      199,
      'Check the reconnect flow.\n'.repeat(12),
      source === 'agent' ? 'ses_sender' : undefined
    );
    const initialMessages = Array.from({ length: 199 }, (_, index) =>
      prompt(index, `Short prompt ${index}`)
    );
    await installPlaybackCapture(page, { session, initialMessages: [...initialMessages, last] });
    await page.goto('/e2e/harness/index.html?scenario=session-playback');
    const list = page.locator('.interactive-list');
    const row = list.locator(`[data-msg-id="${last.info.id}"]`);
    const card = row.locator('.user-message-card');
    const toggle = card.locator('.prompt-toggle');
    const checkToggle = async (label: string) => {
      await expect(toggle).toHaveAccessibleName(label);
      await expect(toggle).toBeInViewport();
      await expect(card.locator('.prompt-actions button')).toHaveCount(1);
      await expect(card).toHaveCSS('padding-bottom', '6px');
      await toggle.hover();
      await expect(toggle).toHaveCSS('text-decoration-line', 'none');
    };
    await checkToggle('Show more');
    await expect(card.locator('.session-sender')).toHaveCount(source === 'agent' ? 1 : 0);
    const anchor = await getVisibleMessageAnchor(list, last.info.id);
    const collapsed = await row.boundingBox();
    await toggle.click();
    for (const top of await sampleMessageTopAcrossFrames(list, anchor.id, 12)) {
      expect(top).not.toBeNull();
      expect(Math.abs(top! - anchor.top)).toBeLessThanOrEqual(1);
    }
    const expanded = await row.boundingBox();
    expect(expanded!.height).toBeGreaterThan(collapsed!.height);

    await list.press('Home');
    await expect(row).toHaveCount(0);
    await list.press('End');
    await checkToggle('Show less');
    expect((await row.boundingBox())!.height).toBe(expanded!.height);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect.poll(async () => (await row.boundingBox())?.height).toBe(collapsed!.height);
  });
}

test('reflows a wrapped prompt and shows entire fenced code after expansion', async ({ page }) => {
  await page.setViewportSize({ width: 380, height: 880 });
  const initialMessages = [
    prompt(1, 'Check the workspace after reconnecting. '.repeat(7)),
    prompt(2, '```ts\n' + 'const result = await read();\n'.repeat(25) + '```'),
  ];
  await installPlaybackCapture(page, { session, initialMessages });
  await page.goto('/e2e/harness/index.html?scenario=session-playback');
  const card = page.locator('[data-msg-id="prompt-1"] .user-message-card');
  const toggle = card.locator('.prompt-toggle');
  await expect(toggle).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 880 });
  await expect(toggle).toHaveCount(0);
  await expect(card).toHaveCSS('padding-bottom', '12px');
  await page.setViewportSize({ width: 380, height: 880 });
  await expect(toggle).toBeVisible();
  await expect(card).toHaveCSS('padding-bottom', '6px');
  const codeCard = page.locator('[data-msg-id="prompt-2"] .user-message-card');
  await codeCard.locator('.prompt-toggle').click();
  const code = codeCard.locator('pre.code-block');
  await expect(code).toHaveCSS('max-height', 'none');
  expect(
    await code.evaluate((element) => element.scrollHeight - element.clientHeight)
  ).toBeLessThanOrEqual(1);
});

test('keeps a single attachment strip above the prompt through expansion', async ({ page }) => {
  await page.setViewportSize({ width: 476, height: 880 });
  const message = prompt(
    1,
    'Check @reconnect.ts when the connection drops.\n' +
      'Test reconnecting.\n'.repeat(8) +
      'Compare [Terminal selection].'
  );
  for (const [index, text] of [
    'reconnect.ts',
    '[Active file: chat.ts]',
    '[Selection from terminal zsh]\n```text\nnpm test\n```',
  ].entries()) {
    message.parts.push({
      type: 'text',
      id: `part-${index}`,
      sessionID: session.id,
      messageID: message.info.id,
      text,
    });
  }
  await installPlaybackCapture(page, { session, initialMessages: [message] });
  await page.goto('/e2e/harness/index.html?scenario=session-playback');
  const card = page.locator('[data-msg-id="prompt-1"] .user-message-card');
  const rail = card.locator('.message-attachments-leading');
  await expect(card.locator('.prompt-toggle')).toBeVisible();
  const original = await rail.elementHandle();
  for (const step of [0, 1, 2]) {
    if (step) await card.locator('.prompt-toggle').click();
    await expect(card.locator('.prompt-toggle')).toHaveAttribute(
      'aria-expanded',
      String(step === 1)
    );
    await expect(card.locator('.message-file-attachments')).toHaveCount(1);
    await expect(rail.locator('.message-attachment-chip')).toHaveCount(step === 1 ? 1 : 2);
    await expect(rail).not.toContainText('reconnect');
    await expect(rail).toContainText('chat');
    await expect(card.locator('[data-copy-marker="@reconnect.ts"]')).toBeVisible();
    expect(await rail.evaluate((el, prev) => el === prev, original)).toBe(true);
    const box = await rail.boundingBox();
    expect(box!.y + box!.height).toBeLessThanOrEqual((await card.boundingBox())!.y);
  }
});

test('shows chips on their own with an image or whitespace and no user prose', async ({ page }) => {
  const messages = [prompt(1, '@annotation-1234abcd.txt '), prompt(2, '   ')];
  for (const [index, message] of messages.entries()) {
    const ids = { sessionID: session.id, messageID: message.info.id };
    message.parts.push({
      ...ids,
      type: 'file',
      id: `note-${index}`,
      filename: 'annotation-1234abcd.txt',
      mime: 'text/plain',
      url: 'data:text/plain;base64,bm90ZXM=',
      annotation: { selectedText: 'Retry', note: 'Use a timeout' },
    });
    if (index === 0)
      message.parts.push({
        ...ids,
        id: 'img',
        type: 'file',
        filename: 'Image 1',
        mime: 'image/png',
        url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
      });
  }
  await installPlaybackCapture(page, { session, initialMessages: messages });
  await page.goto('/e2e/harness/index.html?scenario=session-playback');
  for (const message of messages) {
    const card = page.locator(`[data-msg-id="${message.info.id}"] .user-message-card`);
    await expect(card).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(card.locator('.user-message-image-text-bubble, .prompt-actions')).toHaveCount(0);
    await expect(card.locator('.message-attachment-chip, .inline-chip')).toHaveCount(1);
  }
  await expect(page.locator('[data-msg-id="prompt-1"] .user-message-image-tile')).toBeVisible();
  await expect(page.locator('[data-msg-id="prompt-2"] .user-message-text-scroll')).toHaveCount(0);
  await expect(
    page.locator('[data-msg-id="prompt-2"] .message-attachments-standalone')
  ).toBeVisible();
});

// Windows uses normal line height for Segoe UI labels, which makes the chips shorter.
for (const labelLineHeight of ['inherit', 'normal']) {
  test(`keeps visible mentions inline and clipped attachments above image tiles with ${labelLineHeight} label line height`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 440, height: 850 });
    const text =
      'Read @notes.txt first.\n' +
      'Check the reconnect flow.\n'.repeat(12) +
      'Explain [Terminal selection] and [Image 1].';
    const message = prompt(1, text);
    const ids = { sessionID: session.id, messageID: message.info.id };
    message.parts.push(
      {
        ...ids,
        id: 'terminal',
        type: 'text',
        text: '[Selection from terminal zsh]\n```text\nnpm test\nfailed output\n```',
      },
      {
        ...ids,
        id: 'notes',
        type: 'file',
        filename: 'notes.txt',
        mime: 'text/plain',
        url: 'data:text/plain;base64,bm90ZXM=',
      },
      {
        ...ids,
        id: 'image',
        type: 'file',
        filename: 'Image 1',
        mime: 'image/png',
        url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
      }
    );
    await installPlaybackCapture(page, { session, initialMessages: [message] });
    await page.goto('/e2e/harness/index.html?scenario=session-playback');
    await page.addStyleTag({
      content: `:root { --varro-attachment-label-line-height: ${labelLineHeight} !important; }`,
    });
    const card = page.locator('[data-msg-id="prompt-1"] .user-message-card');
    const bubble = card.locator('.user-message-image-text-bubble');
    const rail = card.locator('.message-attachments-leading');
    const tile = card.locator('.user-message-image-tile');
    const terminal = rail.getByRole('button', { name: /zsh/ });
    const notes = bubble.getByRole('button', { name: 'notes.txt', exact: true });
    const checkOrder = async (expanded = false) => {
      await expect(notes).toBeVisible();
      await expect(card).toHaveCSS('padding-bottom', '0px');
      await expect(bubble).toHaveCSS('padding-bottom', '6px');
      await expect(bubble.locator('.prompt-actions button')).toHaveCount(1);
      const image = await tile.boundingBox();
      expect(image!.y + image!.height).toBeLessThanOrEqual((await bubble.boundingBox())!.y);
      if (expanded) {
        await expect(rail).toHaveCount(0);
        return;
      }
      await expect(card.locator('.message-file-attachments')).toHaveCount(1);
      await expect(rail.locator('.message-attachment-chip')).toHaveCount(1);
      await expect(terminal).toBeVisible();
      const strip = await rail.boundingBox();
      expect(strip!.y + strip!.height).toBeLessThanOrEqual(image!.y);
    };
    await checkOrder();
    const opened: string[] = [];
    await page.exposeFunction('recordOpen', (value: string) => opened.push(value));
    await page.evaluate(() => {
      // SAFETY: The callback is installed in this isolated playback page.
      const host = window as typeof window & {
        recordOpen(text: string): Promise<void>;
      };
      const send = host.__sendToExtension;
      host.__sendToExtension = (event) => {
        // SAFETY: The harness accepts typed webview messages.
        const request = event as WebviewMessage;
        if (request.type === 'vscode/open-text') void host.recordOpen(request.payload.content);
        else send?.(event);
      };
    });
    await tile.click();
    await expect(page.locator('.chat-image-preview-overlay')).toBeVisible();
    await page.keyboard.press('Escape');
    await notes.click();
    await terminal.click();
    await expect.poll(() => opened).toEqual(['notes', 'npm test\nfailed output']);
    const before = await bubble.boundingBox();
    await bubble.locator('.prompt-toggle').press('Enter');
    await waitForAnimationFrames(page, 12);
    await checkOrder(true);
    const after = await bubble.boundingBox();
    expect(Math.abs(after!.y - before!.y)).toBeLessThanOrEqual(1);
    expect(after!.width).toBeGreaterThan(before!.width);
    await expect(tile).toBeVisible();
    await bubble.locator('[data-copy-marker="[Terminal selection]"]').click();
    await expect
      .poll(() => opened)
      .toEqual(['notes', 'npm test\nfailed output', 'npm test\nfailed output']);
    await bubble.locator('[data-copy-marker="[Image 1]"]').click();
    await expect(page.locator('.chat-image-preview-overlay')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.inline-edit-composer-slot')).toHaveCount(0);
    await bubble.locator('.prompt-toggle').click();
    await checkOrder();
    await bubble.locator('.user-message-text-scroll').click();
    const editor = page.locator('.inline-edit-composer-slot');
    await expect(editor).toBeVisible();
    await expect(editor).toContainText('Explain');
    await expect(editor).toContainText('notes.txt');
    await expect(editor).toContainText('zsh');
    await expect(editor).toContainText('Image 1');
  });
}
