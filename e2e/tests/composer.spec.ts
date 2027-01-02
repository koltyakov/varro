/* oxlint-disable anti-slop/no-unknown-parameters -- Browser callbacks intercept synthetic composer messages whose payload is intentionally opaque until forwarded. */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Assertions access composer hooks and protocol-shaped fixtures installed by the controlled E2E harness. */
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type * as WebviewState from '../../src/webview/lib/state';
import {
  getScrollMetrics,
  postWebviewMessage,
  scrollToBottom,
  waitForAnimationFrames,
  waitForHarnessStartup,
} from './helpers';

async function delayPromptRequest(page: Page, delayMs: number) {
  await page.evaluate((delay) => {
    const harness = window as Window & {
      __sendToExtension?: (message: unknown) => void | Promise<void>;
    };
    const originalSend = harness.__sendToExtension;
    harness.__sendToExtension = async (message) => {
      const request = message as { type?: string; payload?: { path?: string } };
      if (
        request.type === 'api/request' &&
        request.payload?.path &&
        new URL(request.payload.path, 'http://varro.test').pathname.endsWith('/prompt_async')
      ) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      await originalSend?.(message);
    };
  }, delayMs);
}

test('creates a session and sends a prompt through the mocked bridge', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=blank');

  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await expect(composer).toBeVisible();
  await composer.click();
  await composer.fill('Add a smoke test for the sidebar');
  await expect(composer).toHaveText('Add a smoke test for the sidebar');

  const sendButton = page.getByLabel('Send (Enter)');
  await expect(sendButton).toBeEnabled();
  await sendButton.click();

  await expect
    .poll(() =>
      page.evaluate(() => {
        const value = (
          window as Window & {
            __varroE2E?: { requests: Array<{ path: string }> };
          }
        ).__varroE2E;
        return (
          value?.requests.filter((request) =>
            new URL(request.path, 'http://varro.test').pathname.endsWith('/prompt_async')
          ).length || 0
        );
      })
    )
    .toBe(1);

  await expect(
    page
      .getByRole('log', { name: 'Chat messages' })
      .getByText('Add a smoke test for the sidebar', { exact: true })
  ).toBeVisible();
  await expect(page.locator('.chat-turn-assistant').last()).toContainText(
    'Mock assistant response for:'
  );
  await expect(page.locator('.chat-turn-assistant').last()).toContainText(
    'Add a smoke test for the sidebar'
  );
});

test('preserves multiline native text insertion through send', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=blank');
  await waitForHarnessStartup(page);
  const composer = page.getByRole('textbox', { name: 'Message composer' }).first();
  await composer.click();
  const prompt = 'first line\nsecond line\n\nlast line';
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Input.insertText', { text: prompt });
    await composer.press('Enter');
    await expect
      .poll(() =>
        page.evaluate(() => {
          const harness = window as Window & {
            __varroE2E?: {
              requests: Array<{
                path: string;
                body?: { parts?: Array<{ type: string; text?: string }> };
              }>;
            };
          };
          return harness.__varroE2E?.requests
            .findLast((request) =>
              new URL(request.path, 'http://varro.test').pathname.endsWith('/prompt_async')
            )
            ?.body?.parts?.find((part) => part.type === 'text')?.text;
        })
      )
      .toBe(prompt);
  } finally {
    await cdp.detach();
  }
});

test('pastes an absolute path as immediately editable text without command suggestions', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=blank&unbundled=1');
  await waitForHarnessStartup(page);
  const composer = page.getByRole('textbox', { name: 'Message composer' }).first();
  await composer.click();
  await page.evaluate(async () => {
    const path = '/src/webview/lib/state.ts';
    const { setState } = (await import(path)) as typeof WebviewState;
    setState((draft) => {
      draft.commands = [
        {
          name: 'inspect-launch-services',
          description: 'Inspect /usr/libexec/lsd',
          template: 'Inspect launch services',
          source: 'skill',
        },
      ];
    });
  });
  const pastedPath = '/usr/libexec/lsd';
  const immediateText = await composer.evaluate((editor, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', text);
    editor.dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData })
    );
    return editor.textContent;
  }, pastedPath);
  expect(immediateText).toBe(pastedPath);
  await expect(page.locator('.composer-completion-menu')).toHaveCount(0);
  await page.keyboard.type(' inspect this');
  await expect(composer).toHaveText(`${pastedPath} inspect this`);
  await composer.press('Enter');
  await expect(page.locator('.chat-turn-assistant').last()).toContainText(
    `Mock assistant response for: ${pastedPath} inspect this`
  );
});

for (const dropCompositionEnd of [false, true]) {
  test(`continues typing and sends accented text after ${dropCompositionEnd ? 'a dropped' : 'a normal'} compositionend`, async ({
    page,
  }) => {
    await page.goto('/e2e/harness/index.html?scenario=blank');
    const composer = page.getByRole('textbox', { name: 'Message composer' }).first();
    await composer.fill('caf');
    await composer.press('End');
    if (dropCompositionEnd) {
      await composer.evaluate((editor) => {
        editor.addEventListener('compositionend', (event) => event.stopImmediatePropagation(), {
          once: true,
          capture: true,
        });
      });
    }
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', {
      text: 'é',
      selectionStart: 1,
      selectionEnd: 1,
    });
    await expect(composer).toHaveText('café');
    await cdp.send('Input.insertText', { text: 'é' });
    await page.keyboard.type(' noir');
    await expect(composer).toHaveText('café noir');
    await composer.press('Enter');
    await expect(page.locator('.chat-turn-assistant').last()).toContainText(
      'Mock assistant response for: café noir'
    );
    await expect(composer).toBeEmpty();
    await cdp.detach();
  });
}

test('hides the placeholder behind uncommitted text and restores it on withdrawal', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=blank');
  const composer = page.getByRole('textbox', { name: 'Message composer' }).first();
  await composer.click();
  const cdp = await page.context().newCDPSession(page);
  const compose = (text: string) =>
    cdp.send('Input.imeSetComposition', {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  const placeholder = () =>
    composer.evaluate((editor) => getComputedStyle(editor, '::before').content);
  expect(await placeholder()).not.toBe('none');

  for (const words of ["Let's", "Let's test"]) {
    await compose(words);
    await expect(composer).toHaveText(words);
    expect(await placeholder()).toBe('none');
  }
  await compose('');
  await expect(composer).toBeEmpty();
  expect(await placeholder()).not.toBe('none');
  await cdp.detach();
});

test('keeps a typed URL linked across dots and preserves its icon', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=blank');
  const composer = page.locator('.rich-composer').first();
  await composer.click();
  await page.keyboard.type('https://test');
  const url = composer.locator('.composer-external-link');
  await expect(url).toHaveText('https://test');

  for (const suffix of ['.', 'ok', '.', 'com', '/path', '?', 'q=one', '&', 'page=2']) {
    await page.keyboard.type(suffix);
    const text = await composer.innerText();
    await expect(url).toHaveText(text.replace(/[.?]$/, ''));
    await expect(url.locator('.composer-external-link-icon')).toBeVisible();
    await expect(composer).toBeFocused();
  }
  await expect(composer).toHaveText('https://test.ok.com/path?q=one&page=2');
  await page.keyboard.type(' done');
  await expect(url).toHaveText('https://test.ok.com/path?q=one&page=2');
  await expect(composer).toHaveText('https://test.ok.com/path?q=one&page=2 done');
});

test('keeps URL boundaries editable in the composer', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=blank');

  const composer = page.locator('.rich-composer').first();
  await composer.fill('https://iconoir.com');
  const url = composer.locator('.composer-external-link');
  await expect(url).toHaveText('https://iconoir.com');

  await url.click();
  await page.keyboard.press('End');
  await page.keyboard.type(" what's this");

  await expect(composer).toHaveText("https://iconoir.com what's this");
  await expect(url).toHaveText('https://iconoir.com');
  await expect(composer).toBeFocused();

  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Backspace');
  await page.keyboard.type('plain follow-up');

  await expect(composer).toHaveText('plain follow-up');
  await expect(composer.locator('.composer-external-link')).toHaveCount(0);
  await expect(composer).toBeFocused();
});

test('keeps the caret after text typed before a pasted URL that wraps', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 360, height: 600 });
  await page.goto('/e2e/harness/index.html?scenario=blank');
  await waitForHarnessStartup(page);
  const composer = page.locator('.rich-composer').first();
  const href = 'https://github.com/koltyakov/varro/discussions/42';
  await composer.click();
  await composer.evaluate((editor, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', text);
    editor.dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData })
    );
  }, href);
  const url = composer.locator('.composer-external-link');
  await expect(url).toHaveText(href);
  await composer.evaluate((editor) => {
    window.getSelection()?.collapse(editor, 0);
  });
  await page.keyboard.type('When I pasted ');
  await expect(composer).toHaveText(`When I pasted ${href}`);
  await expect(url).toHaveText(href);
  await composer.evaluate((editor) => {
    editor.style.setProperty('caret-animation', 'manual');
    editor.style.setProperty('caret-color', 'rgb(255, 0, 255)');
  });
  const hidden = await composer.screenshot({
    caret: 'hide',
    animations: 'disabled',
    scale: 'css',
    path: testInfo.outputPath('caret-hidden.png'),
  });
  const visible = await composer.screenshot({
    caret: 'initial',
    animations: 'disabled',
    scale: 'css',
    path: testInfo.outputPath('caret-before-url.png'),
  });
  const position = await composer.evaluate((editor) => {
    const selection = window.getSelection()!;
    const caret = selection.getRangeAt(0).getBoundingClientRect();
    const prefix = document.createRange();
    prefix.selectNodeContents(editor);
    prefix.setEnd(selection.focusNode!, selection.focusOffset);
    const lastCharacter = document.createRange();
    lastCharacter.setStart(selection.focusNode!, selection.focusOffset - 1);
    lastCharacter.setEnd(selection.focusNode!, selection.focusOffset);
    const typed = lastCharacter.getBoundingClientRect();
    const editorRect = editor.getBoundingClientRect();
    return {
      prefix: prefix.toString(),
      caret: { top: caret.top, left: caret.left, height: caret.height },
      typed: { top: typed.top, right: typed.right },
      urlTop: editor.querySelector('.link-leading-label')!.getBoundingClientRect().top,
      // Playwright rounds element screenshot clips outward to whole pixels.
      imageOrigin: {
        top: Math.floor(editorRect.top + 1e-3),
        left: Math.floor(editorRect.left + 1e-3),
      },
    };
  });
  expect(position.prefix).toBe('When I pasted ');
  expect(position.caret.height).toBeGreaterThan(0);
  expect(position.caret.top).toBeCloseTo(position.typed.top, 0);
  expect(position.caret.left).toBeCloseTo(position.typed.right, 0);
  expect(position.urlTop).toBeGreaterThan(position.typed.top);
  // Range geometry is correct even with the bug. Check the painted caret too.
  const pixels = await page.evaluate(
    async (images) => {
      const decoded = await Promise.all(
        images.map(async (encoded) => {
          const image = new Image();
          image.src = `data:image/png;base64,${encoded}`;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = image.width;
          canvas.height = image.height;
          const context = canvas.getContext('2d');
          if (!context) throw new Error('Canvas context unavailable');
          context.drawImage(image, 0, 0);
          return context.getImageData(0, 0, image.width, image.height);
        })
      );
      const baseline = decoded[0]!;
      const image = decoded[1]!;
      if (image.width !== baseline.width || image.height !== baseline.height)
        throw new Error('Composer dimensions changed');
      const changed: Array<{ x: number; y: number }> = [];
      for (let index = 0; index < image.data.length; index += 4) {
        // Isolate the deliberately magenta caret from unrelated text antialiasing
        // or background changes between the two screenshots.
        const isCaret =
          image.data[index]! > image.data[index + 1]! + 32 &&
          image.data[index + 2]! > image.data[index + 1]! + 32;
        if (
          isCaret &&
          [0, 1, 2, 3].some(
            (channel) => image.data[index + channel] !== baseline.data[index + channel]
          )
        )
          changed.push({ x: (index / 4) % image.width, y: Math.floor(index / 4 / image.width) });
      }
      return changed;
    },
    [hidden.toString('base64'), visible.toString('base64')]
  );
  await testInfo.attach('caret-geometry', {
    body: JSON.stringify({ position, pixels }),
    contentType: 'application/json',
  });
  expect(pixels.length).toBeGreaterThan(0);
  for (const pixel of pixels) {
    expect(Math.abs(pixel.x + position.imageOrigin.left - position.caret.left)).toBeLessThan(2);
    expect(pixel.y + position.imageOrigin.top).toBeGreaterThanOrEqual(position.caret.top - 1);
    expect(pixel.y + position.imageOrigin.top).toBeLessThan(
      position.caret.top + position.caret.height + 1
    );
  }
});

for (const platform of [
  {
    name: 'macOS',
    agentPlatform: 'Macintosh; Intel Mac OS X 10_15_7',
    lineStart: 'Meta+ArrowLeft',
  },
  { name: 'Windows', agentPlatform: 'Windows NT 10.0; Win64; x64', lineStart: 'Home' },
  { name: 'Linux', agentPlatform: 'X11; Linux x86_64', lineStart: 'Home' },
]) {
  test.describe(`composer line navigation on ${platform.name}`, () => {
    test.use({
      userAgent: `Mozilla/5.0 (${platform.agentPlatform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36`,
    });

    test('skips URL icons when moving or selecting to the start of a line', async ({ page }) => {
      await page.goto('/e2e/harness/index.html?scenario=blank');

      const composer = page.locator('.rich-composer').first();
      const href = 'https://github.com/koltyakov/varro/issues/36';
      for (const prefix of ['', 'Previous line\n']) {
        await composer.fill('');
        await composer.evaluate((editor, text) => {
          const clipboardData = new DataTransfer();
          clipboardData.setData('text/plain', text);
          editor.dispatchEvent(
            new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData })
          );
        }, `${prefix}${href}`);
        const url = composer.locator('.composer-external-link');
        await expect(url).toHaveText(href);
        for (const shortcut of [platform.lineStart, `Shift+${platform.lineStart}`]) {
          await url.evaluate((element) => {
            const range = document.createRange();
            range.selectNodeContents(element);
            range.collapse(false);
            const selection = window.getSelection();
            selection?.removeAllRanges();
            selection?.addRange(range);
          });
          await composer.press(shortcut);
          await expect
            .poll(() =>
              url.evaluate((element) => {
                const selection = window.getSelection();
                return {
                  atTextStart:
                    selection?.focusNode ===
                      element.querySelector('.link-leading-label')?.firstChild &&
                    selection?.focusOffset === 0,
                  selectedText: selection?.toString(),
                };
              })
            )
            .toEqual({ atTextStart: true, selectedText: shortcut.includes('Shift') ? href : '' });
        }
        await composer.press('ArrowLeft');
        await composer.press(platform.lineStart);
        await page.keyboard.type('See ');
        await expect(composer).toHaveText(`${prefix.replaceAll('\n', '')}See ${href}`);
        await expect(url).toHaveText(href);
      }
    });

    test('keeps line-start selection on the current visual line of a wrapped URL', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 360, height: 600 });
      await page.goto('/e2e/harness/index.html?scenario=blank');

      const composer = page.locator('.rich-composer').first();
      const href = `https://github.com/koltyakov/varro/issues/36?details=${'abcdefghij'.repeat(12)}`;
      await composer.fill(href);
      const url = composer.locator('.composer-external-link');
      await expect(url).toHaveText(href);
      const endTop = await url.evaluate((element) => {
        const text = element.lastChild!;
        const range = document.createRange();
        range.setStart(text, text.textContent!.length);
        range.collapse(true);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        return range.getBoundingClientRect().top;
      });

      await composer.press(`Shift+${platform.lineStart}`);
      const position = await url.evaluate((element) => {
        const selection = window.getSelection()!;
        const caret = document.createRange();
        caret.setStart(selection.focusNode!, selection.focusOffset);
        // Measure the next character: a collapsed range at a soft wrap can report
        // the preceding line even when the caret has downstream affinity.
        caret.setEnd(selection.focusNode!, selection.focusOffset + 1);
        return {
          top: caret.getBoundingClientRect().top,
          firstLineTop: element.querySelector('.link-leading-label')!.getBoundingClientRect().top,
          selectedText: selection.toString(),
        };
      });
      expect(position.top).toBeCloseTo(endTop, 0);
      expect(position.top).toBeGreaterThan(position.firstLineTop);
      expect(position.selectedText.length).toBeGreaterThan(0);
      expect(position.selectedText.length).toBeLessThan(href.length);
      expect(href.endsWith(position.selectedText)).toBe(true);
    });

    test('leaves other platform, word, and document navigation shortcuts native', async ({
      page,
    }) => {
      await page.goto('/e2e/harness/index.html?scenario=blank');
      const composer = page.locator('.rich-composer').first();
      await composer.fill('https://github.com/koltyakov/varro/issues/36');
      await expect(composer.locator('.composer-external-link')).toHaveCount(1);

      const otherPlatform =
        platform.name === 'macOS' ? { key: 'Home' } : { key: 'ArrowLeft', metaKey: true };
      const shortcuts = [
        otherPlatform,
        { ...otherPlatform, shiftKey: true },
        { key: 'Home', ctrlKey: true },
        { key: 'Home', ctrlKey: true, shiftKey: true },
        { key: 'ArrowLeft', ctrlKey: true },
        { key: 'ArrowLeft', ctrlKey: true, shiftKey: true },
        { key: 'ArrowLeft', altKey: true },
        { key: 'ArrowLeft', altKey: true, shiftKey: true },
        { key: 'ArrowLeft', metaKey: true, altKey: true },
        { key: 'Home', altKey: true },
        { key: 'End' },
        { key: 'End', shiftKey: true },
      ] satisfies KeyboardEventInit[];
      const prevented = await composer.evaluate(
        (editor, keys) =>
          keys.map((key) => {
            const event = new KeyboardEvent('keydown', { ...key, bubbles: true, cancelable: true });
            editor.dispatchEvent(event);
            return event.defaultPrevented;
          }),
        shortcuts
      );
      expect(prevented).toEqual(shortcuts.map(() => false));
    });
  });
}

test('paints reference icons when selection starts at the first visible character', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=session-search');

  const composer = page.locator('.rich-composer').first();
  await composer.fill('session:session-search-beta https://iconoir.com');
  const references = [
    {
      locator: composer.locator('.composer-session-reference'),
      startSelector: '.inline-chip-label',
    },
    {
      locator: composer.locator('.composer-external-link'),
      startSelector: '.link-leading-label',
    },
  ];

  for (const reference of references) {
    await reference.locator.evaluate((element, startSelector) => {
      const startNode = element.querySelector(startSelector)?.firstChild;
      if (!startNode) throw new Error('Expected visible reference label');
      const range = document.createRange();
      range.setStart(startNode, 0);
      range.setEnd(element, element.childNodes.length);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }, reference.startSelector);

    const iconWrapper = reference.locator.locator('.inline-chip-icon-wrap');
    await expect(iconWrapper).toHaveCSS('user-select', 'none');
    await expect(iconWrapper).toHaveClass(/selection-crossed/);
    await expect(reference.locator).toHaveClass(/selection-end-crossed/);
    const selectionLayer = await iconWrapper.evaluate((element) => {
      const layer = getComputedStyle(element, '::before');
      return {
        bottom: layer.bottom,
        height: layer.height,
        left: layer.left,
        lineHeight: getComputedStyle(element.closest('.rich-composer')!).lineHeight,
        right: layer.right,
        top: layer.top,
        transform: layer.transform,
      };
    });
    expect(selectionLayer.top).toBe('0px');
    expect(selectionLayer.bottom).toBe('0px');
    expect(selectionLayer.left).toBe('-2px');
    expect(selectionLayer.right).toBe('-4px');
    expect(selectionLayer.transform).toBe('none');
    expect(
      Math.abs(parseFloat(selectionLayer.height) - parseFloat(selectionLayer.lineHeight))
    ).toBeLessThan(0.1);

    const trailingLayer = await reference.locator.evaluate((element) => {
      const layer = getComputedStyle(element, '::after');
      return {
        display: layer.display,
        height: layer.height,
        marginRight: layer.marginRight,
        verticalAlign: layer.verticalAlign,
        width: layer.width,
      };
    });
    expect(trailingLayer).toMatchObject({
      display: 'inline-block',
      marginRight: '-3px',
      verticalAlign: 'top',
      width: '3px',
    });
    expect(
      Math.abs(parseFloat(trailingLayer.height) - parseFloat(selectionLayer.lineHeight))
    ).toBeLessThan(0.1);
  }
});

test('keeps punctuation beside a session reference at line breaks', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=session-search');

  const composer = page.locator('.rich-composer').first();
  await composer.fill('You can queue messages. session:session-search-beta; reference context');
  await expect(composer.locator('.composer-session-reference')).toHaveText('Beta rollout notes');
  await page.evaluate(() => document.fonts.ready);

  const { lineCounts, misplaced } = await composer.evaluate((editor) => {
    const reference = editor.querySelector('.composer-session-reference')!;
    const title = reference.querySelector('.inline-chip-label')!.firstChild as Text;
    const after = reference.nextSibling as Text;
    const mark = after.data.indexOf(';');
    const box = (node: Text, start: number) => {
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + 1);
      return range.getBoundingClientRect();
    };
    const heights = new Set<number>();
    const failures: number[] = [];
    // Sweep every width so the title lands exactly at the edge whatever the platform font.
    for (let width = 120; width <= 460; width++) {
      editor.style.width = `${width}px`;
      heights.add(
        Math.round(box(after, after.length - 1).top - editor.getBoundingClientRect().top)
      );
      if (Math.abs(box(title, title.length - 1).top - box(after, mark).top) > 2)
        failures.push(width);
    }
    return { lineCounts: heights.size, misplaced: failures };
  });
  expect(lineCounts).toBeGreaterThan(2);
  expect(misplaced).toEqual([]);
});

test('stops word navigation at the end of a session reference', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=session-search');

  const composer = page.locator('.rich-composer').first();
  await composer.fill('session:session-search-beta after');
  const reference = composer.locator('.composer-session-reference');
  await expect(reference).toHaveText('Beta rollout notes');
  const wordRight = process.platform === 'darwin' ? 'Alt+ArrowRight' : 'Control+ArrowRight';

  for (const [shortcut, selected] of [
    [wordRight, ''],
    [`Shift+${wordRight}`, 'notes'],
  ] as const) {
    await reference.locator('.inline-chip-label').evaluate((label) => {
      window.getSelection()?.collapse(label.firstChild, 'Beta rollout '.length);
    });
    await composer.press(shortcut);
    const position = await reference.evaluate((element) => {
      const selection = window.getSelection()!;
      return {
        afterReference: selection.focusNode === element.nextSibling && selection.focusOffset === 1,
        selected: selection.toString().replace(/\u2060/g, ''),
      };
    });
    expect(position).toEqual({ afterReference: true, selected });
  }
});

test('replaces a selected session reference when pasting', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=session-search');

  const composer = page.locator('.rich-composer').first();
  await composer.fill('before session:session-search-beta after');
  const reference = composer.locator('.composer-session-reference');
  await expect(reference).toHaveText('Beta rollout notes');

  await reference.locator('.inline-chip-label').evaluate((label) => {
    const range = document.createRange();
    range.selectNodeContents(label);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  });
  await composer.evaluate((editor) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', 'replacement');
    editor.dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData })
    );
  });

  await expect(composer).toHaveText('before replacement after');
  await expect(composer.locator('.composer-session-reference')).toHaveCount(0);
});

test('turns a terminal paste into a chip without painting the raw output first', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=blank');
  await waitForHarnessStartup(page);
  const composer = page.locator('.rich-composer').first();
  await composer.fill('Explain ');
  // Deliver the match after three frames, before the 150 ms plain-text fallback
  // even when the host takes longer than that to schedule the frames.
  const now = new Date();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(new Date(now.getTime() + 1_000));
  const sampling = composer.evaluate(async (editor) => {
    const harness = window as Window & {
      __sendToExtension?: (message: unknown) => void | Promise<void>;
    };
    const originalSend = harness.__sendToExtension;
    let requestId: number | undefined;
    harness.__sendToExtension = (message) => {
      const request = message as { type?: string; payload?: { id: number; path: string } };
      if (
        request.type === 'api/request' &&
        request.payload?.path === '/varro/copied-selection/match'
      ) {
        requestId = request.payload.id;
        return;
      }
      return originalSend?.(message);
    };
    const text = Array.from({ length: 40 }, (_, index) => `terminal output ${index}`).join('\n');
    const read = () => ({
      text: editor.textContent ?? '',
      height: editor.getBoundingClientRect().height,
    });
    const frames = [read()];
    try {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', text);
      editor.dispatchEvent(
        new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData })
      );
      frames.push(read());
      for (let frame = 0; frame < 3; frame++) {
        await new Promise(requestAnimationFrame);
        frames.push(read());
      }
      if (requestId === undefined) throw new Error('Expected copied-selection lookup');
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'api/response',
            payload: {
              id: requestId,
              data: {
                type: 'terminal',
                selection: { text, terminalName: 'zsh' },
              },
            },
          },
        })
      );
      await new Promise(requestAnimationFrame);
      frames.push(read());
      return frames;
    } finally {
      harness.__sendToExtension = originalSend;
    }
  });
  const [samples] = await Promise.all([
    sampling,
    expect(composer.locator('[data-pending-paste]'))
      .toBeAttached()
      .then(() => page.clock.runFor(80)),
  ]);
  await expect(composer.locator('[data-chip-type="mention-terminal"]')).toContainText('40 lines');
  expect(samples.every((sample) => !sample.text.includes('terminal output'))).toBe(true);
  expect(Math.max(...samples.map((sample) => sample.height)) - samples[0]!.height).toBeLessThan(8);
});

test('collapses a long rich-text paste with an @name into one text chip', async ({ page }) => {
  await page.setViewportSize({ width: 460, height: 650 });
  await page.goto('/e2e/harness/index.html?scenario=blank');
  const composer = page.locator('.rich-composer').first();
  await composer.focus();
  await composer.evaluate((editor) => {
    const clipboardData = new DataTransfer();
    const text =
      'Hello @Alex,\nFrom: Review Team <reviews@example.org>\nSubject: Follow-up\n\n' +
      'Meeting notes and action items\nOwner: @Project_Team\nDue: 1/11\n\n'.repeat(24) +
      'Join at https://example.org/meeting\nContact: team@example.org\n';
    clipboardData.setData('text/plain', text);
    clipboardData.setData('text/html', `<pre>${text}</pre>`);
    editor.dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData })
    );
  });
  const chip = composer.locator('[data-chip-type="mention-file"]');
  await expect(chip).toHaveCount(1);
  await expect(composer).not.toContainText('Meeting notes');
  await chip.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Expand to Text' }).click();
  await expect(composer).toContainText('Contact: team@example.org');
  const start = process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home';
  await composer.press(start);
  await composer.press(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End');
  await expect.poll(() => composer.evaluate((editor) => editor.scrollTop)).toBeGreaterThan(0);
  await composer.press(start);
  await waitForAnimationFrames(page, 4);
  // Native Control+Home scrolls only until the caret shows, so a few pixels can stay hidden above it.
  const firstLineVisible = await composer.evaluate(
    (editor) => editor.scrollTop < parseFloat(getComputedStyle(editor).lineHeight) / 2
  );
  expect(firstLineVisible).toBe(true);
  await page.keyboard.type('Start: ');
  await expect(composer).toContainText('Start: Hello @Alex');
});

test('scrolls a multiline inline paste to keep the caret visible', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=blank');

  const composer = page.locator('.rich-composer').first();
  const pastedText = Array.from({ length: 24 }, (_, index) => `Pasted line ${index + 1}`).join(
    '\n'
  );
  await composer.focus();
  await composer.evaluate((editor, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', text);
    editor.dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData })
    );
  }, pastedText);

  await expect(composer).toContainText('Pasted line 24');
  await expect(composer.locator('br')).toHaveCount(23);
  await expect
    .poll(() =>
      composer.evaluate((editor) => {
        const selection = window.getSelection();
        const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
        if (!range || !editor.contains(range.startContainer)) {
          return { scrolled: false, caretVisible: false };
        }
        const editorRect = editor.getBoundingClientRect();
        const caretRect = range.getBoundingClientRect();
        return {
          scrolled: editor.scrollTop > 0,
          caretVisible:
            caretRect.top >= editorRect.top - 0.5 && caretRect.bottom <= editorRect.bottom + 0.5,
        };
      })
    )
    .toEqual({ scrolled: true, caretVisible: true });
});

test('undoes deleted decorated composer text without duplication', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=session-search');

  const composer = page.locator('.rich-composer').first();
  const original = 'session:session-search-beta session:session-search-beta\nhttps://iconoir.com';
  await composer.fill(original);
  await expect(composer.locator('.composer-session-reference')).toHaveCount(2);
  await expect(composer.locator('.composer-external-link')).toHaveCount(1);

  await composer
    .locator('.composer-session-reference')
    .first()
    .locator('.inline-chip-label')
    .evaluate((label) => {
      const range = document.createRange();
      range.selectNodeContents(label);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
  await composer.press('Backspace');
  await expect(composer.locator('.composer-session-reference')).toHaveCount(1);
  await composer.press('ControlOrMeta+z');

  await expect(composer.locator('.composer-session-reference')).toHaveCount(2);
  await expect(composer.locator('.composer-external-link')).toHaveCount(1);
  // Playwright ignores U+200B in text matches, but not the joining spacer after a title.
  await expect(composer).toContainText(/Beta rollout notes\u2060 Beta rollout notes/);
  await expect(composer).toContainText('https://iconoir.com');
});

test('undoes select-all deletion without duplicating plain text', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=blank');

  const composer = page.locator('.rich-composer').first();
  await composer.click();
  await page.keyboard.type('123');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Backspace');
  await expect(composer).toHaveText('');
  await page.keyboard.press('ControlOrMeta+z');

  await expect(composer).toHaveText('123');
  await expect
    .poll(() =>
      composer.evaluate((editor) => {
        const selection = window.getSelection();
        if (!selection?.anchorNode) return -1;
        const range = document.createRange();
        range.selectNodeContents(editor);
        range.setEnd(selection.anchorNode, selection.anchorOffset);
        return range.toString().length;
      })
    )
    .toBe(3);
});

test('ellipsizes the composer placeholder at narrow widths', async ({ page }) => {
  await page.setViewportSize({ width: 220, height: 320 });
  await page.goto('/e2e/harness/index.html?scenario=blank');

  const composer = page.locator('.rich-composer[data-empty="true"]').first();
  await expect(composer).toBeVisible();
  const placeholderStyle = await composer.evaluate((element) => {
    const style = getComputedStyle(element, '::before');
    return {
      overflow: style.overflow,
      textOverflow: style.textOverflow,
      whiteSpace: style.whiteSpace,
    };
  });
  expect(placeholderStyle).toEqual({
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  });
});

test('shows todos and queues follow-up messages while a session is busy', async ({ page }) => {
  await page.setViewportSize({ width: 500, height: 493 });
  await page.goto('/e2e/harness/index.html?scenario=todo-queue&queuedSteerHandoff=1');

  await expect(page.getByRole('button', { name: /Todos/i })).toBeVisible();
  await expect(page.locator('.todo-block-item-text')).toContainText([
    'Add queue coverage for busy sessions',
    'Confirm todos stay visible above the composer',
  ]);

  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.fill('Queue the follow-up after the current response finishes');
  await page.getByLabel('Add to queue (Enter)').click();

  const queueList = page.getByRole('list', { name: 'Queued messages' });
  await expect(queueList).toBeVisible();
  await expect(queueList.getByRole('listitem')).toContainText(
    'Queue the follow-up after the current response finishes'
  );

  await page.getByRole('button', { name: /Todos/i }).click();
  const queueGeometry = await page.evaluate(() => {
    const queue = document.querySelector('.chat-queue-container')?.getBoundingClientRect();
    const row = document.querySelector('.chat-queue-item')?.getBoundingClientRect();
    const todo = document.querySelector('.todo-block')?.getBoundingClientRect();
    return {
      queueWidth: queue?.width ?? 0,
      queueHeight: queue?.height ?? 0,
      rowHeight: row?.height ?? 0,
      todoWidth: todo?.width ?? 0,
      todoHeight: todo?.height ?? 0,
    };
  });
  expect(Math.abs(queueGeometry.queueWidth - queueGeometry.todoWidth)).toBeLessThanOrEqual(1);
  expect(queueGeometry.rowHeight).toBe(28);
  // A collapsed todo card matches the single-row queue card, borders included.
  expect(queueGeometry.queueHeight).toBe(30);
  expect(queueGeometry.todoHeight).toBe(queueGeometry.queueHeight);

  const queueControls = queueList.getByRole('listitem').locator('.chat-queue-control');
  await expect(queueControls).toHaveCount(5);
  const controlSizes = await queueControls.evaluateAll((controls) =>
    controls.map((control) => {
      const rect = control.getBoundingClientRect();
      return { width: rect.width, height: rect.height };
    })
  );
  expect(controlSizes).toEqual(Array.from({ length: 5 }, () => ({ width: 24, height: 24 })));
  const iconSizes = await queueControls.locator('svg, .ui-icon').evaluateAll((icons) =>
    icons.map((icon) => {
      const rect = icon.getBoundingClientRect();
      return { width: rect.width, height: rect.height };
    })
  );
  expect(iconSizes).toEqual([
    { width: 10, height: 10 },
    { width: 16, height: 16 },
    { width: 14, height: 14 },
    { width: 14, height: 14 },
    { width: 14, height: 14 },
  ]);

  const steerButton = page.getByRole('button', { name: 'Send as Steer' });
  await expect(steerButton).toHaveText('');
  await expect(steerButton).toBeVisible();
  await page.evaluate((promptText) => {
    const harness = window as Window & { queuedSteerTopSamples?: number[] };
    harness.queuedSteerTopSamples = [];
    const sample = () => {
      const card = [...document.querySelectorAll<HTMLElement>('.chat-turn-user')].find((row) =>
        row.textContent?.includes(promptText)
      );
      if (card) harness.queuedSteerTopSamples?.push(card.getBoundingClientRect().top);
      if ((harness.queuedSteerTopSamples?.length ?? 0) < 20) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  }, 'Queue the follow-up after the current response finishes');
  await steerButton.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('list', { name: 'Queued messages' })).toHaveCount(0);
  await expect(page.locator('.chat-turn-user').last()).toContainText(
    'Queue the follow-up after the current response finishes'
  );
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as Window & { queuedSteerTopSamples?: number[] }).queuedSteerTopSamples?.length ??
          0
      )
    )
    .toBe(20);
  const topSamples = await page.evaluate(
    () => (window as Window & { queuedSteerTopSamples?: number[] }).queuedSteerTopSamples ?? []
  );
  expect(
    topSamples.every((top, index) => index === 0 || top <= topSamples[index - 1]! + 0.5),
    JSON.stringify(topSamples)
  ).toBe(true);
});

test('keeps an optimistic steer visible through canonical parts and stale history handoff', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=todo-queue&stalePromptSync=1');
  const text = 'Keep this steer visible while history catches up';
  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.fill(text);
  await page.getByLabel('Add to queue (Enter)').click();

  await page.evaluate((promptText) => {
    const harness = window as Window & { optimisticMessageSamples?: number[] };
    harness.optimisticMessageSamples = [];
    const sample = () => {
      const visibleCount = [...document.querySelectorAll<HTMLElement>('.chat-turn-user')].filter(
        (row) => row.textContent?.includes(promptText)
      ).length;
      harness.optimisticMessageSamples?.push(visibleCount);
      if ((harness.optimisticMessageSamples?.length ?? 0) < 50) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  }, text);

  const steerButton = page.getByRole('button', { name: 'Send as Steer' });
  await steerButton.focus();
  await page.keyboard.press('Enter');
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as Window & { optimisticMessageSamples?: number[] }).optimisticMessageSamples
            ?.length ?? 0
      )
    )
    .toBe(50);

  const samples = await page.evaluate(
    () =>
      (window as Window & { optimisticMessageSamples?: number[] }).optimisticMessageSamples ?? []
  );
  const firstVisible = samples.findIndex((count) => count > 0);
  expect(firstVisible).toBeGreaterThanOrEqual(0);
  expect(
    samples.slice(firstVisible).every((count) => count === 1),
    JSON.stringify(samples)
  ).toBe(true);
  await expect(page.getByText(text, { exact: true })).toHaveCount(1);
});

test('keeps pre-input panels visible and in place for model and MCP pickers', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=todo-queue&mcp=1');

  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.fill('Keep this queued while choosing a model');
  await page.getByLabel('Add to queue (Enter)').click();

  const queue = page.locator('.chat-queue-container');
  const todo = page.locator('.todo-block:not(.changed-files-block)');
  const inputShell = page.locator('.chat-input-shell');
  await expect(queue).toBeVisible();
  await expect(todo).toBeVisible();

  const before = await page.evaluate(() => ({
    inputTop: document.querySelector('.chat-input-shell')?.getBoundingClientRect().top ?? 0,
    queueHeight:
      document.querySelector('.chat-queue-container')?.getBoundingClientRect().height ?? 0,
    todoHeight:
      document.querySelector('.todo-block:not(.changed-files-block)')?.getBoundingClientRect()
        .height ?? 0,
  }));

  await page.locator('.model-picker-btn').click();
  await expect(page.locator('.dropdown-menu')).toBeVisible();
  await expect(queue).toBeVisible();
  await expect(todo).toBeVisible();
  await expect(queue).toHaveCount(1);
  await expect(todo).toHaveCount(1);

  const after = await page.evaluate(() => ({
    inputTop: document.querySelector('.chat-input-shell')?.getBoundingClientRect().top ?? 0,
    queueHeight:
      document.querySelector('.chat-queue-container')?.getBoundingClientRect().height ?? 0,
    todoHeight:
      document.querySelector('.todo-block:not(.changed-files-block)')?.getBoundingClientRect()
        .height ?? 0,
  }));

  expect(before.queueHeight).toBeGreaterThan(0);
  expect(before.todoHeight).toBeGreaterThan(0);
  expect(after.inputTop).toBeCloseTo(before.inputTop, 2);
  expect(after.queueHeight).toBeCloseTo(before.queueHeight, 2);
  expect(after.todoHeight).toBeCloseTo(before.todoHeight, 2);
  await expect(inputShell).toBeVisible();

  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /MCPs? enabled/i }).click();
  await expect(page.locator('.mcp-picker-menu')).toBeVisible();
  // The MCP popup floats above its toolbar count, so the panels stay visible and in place.
  await expect(queue).toBeVisible();
  await expect(todo).toBeVisible();
  await expect(queue).toHaveCount(1);
  await expect(todo).toHaveCount(1);

  const mcpAfter = await page.evaluate(() => ({
    inputTop: document.querySelector('.chat-input-shell')?.getBoundingClientRect().top ?? 0,
    queueHeight:
      document.querySelector('.chat-queue-container')?.getBoundingClientRect().height ?? 0,
    todoHeight:
      document.querySelector('.todo-block:not(.changed-files-block)')?.getBoundingClientRect()
        .height ?? 0,
  }));

  expect(mcpAfter.inputTop).toBeCloseTo(before.inputTop, 2);
  expect(mcpAfter.queueHeight).toBeCloseTo(before.queueHeight, 2);
  expect(mcpAfter.todoHeight).toBeCloseTo(before.todoHeight, 2);
  await expect(inputShell).toBeVisible();
});

test('keeps pre-input panel space reserved while the @ selector is open', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=todo-queue');

  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.fill('Keep this queued while choosing a file');
  await page.getByLabel('Add to queue (Enter)').click();

  const queue = page.locator('.chat-queue-container');
  const todo = page.locator('.todo-block:not(.changed-files-block)');
  const inputShell = page.locator('.chat-input-shell');
  await expect(queue).toBeVisible();
  await expect(todo).toBeVisible();

  const before = await page.evaluate(() => ({
    inputTop: document.querySelector('.chat-input-shell')?.getBoundingClientRect().top ?? 0,
    queueHeight:
      document.querySelector('.chat-queue-container')?.getBoundingClientRect().height ?? 0,
    todoHeight:
      document.querySelector('.todo-block:not(.changed-files-block)')?.getBoundingClientRect()
        .height ?? 0,
  }));

  await composer.fill('@');
  await expect(page.locator('.composer-completion-menu')).toBeVisible();
  await expect(queue).toBeHidden();
  await expect(todo).toBeHidden();
  await expect(queue).toHaveCount(1);
  await expect(todo).toHaveCount(1);

  const whileOpen = await page.evaluate(() => ({
    inputTop: document.querySelector('.chat-input-shell')?.getBoundingClientRect().top ?? 0,
    queueHeight:
      document.querySelector('.chat-queue-container')?.getBoundingClientRect().height ?? 0,
    todoHeight:
      document.querySelector('.todo-block:not(.changed-files-block)')?.getBoundingClientRect()
        .height ?? 0,
  }));

  expect(before.queueHeight).toBeGreaterThan(0);
  expect(before.todoHeight).toBeGreaterThan(0);
  expect(whileOpen.inputTop).toBeCloseTo(before.inputTop, 2);
  expect(whileOpen.queueHeight).toBeCloseTo(before.queueHeight, 2);
  expect(whileOpen.todoHeight).toBeCloseTo(before.todoHeight, 2);
  await expect(inputShell).toBeVisible();

  await composer.fill('');
  await expect(page.locator('.composer-completion-menu')).toHaveCount(0);
  await expect(queue).toBeVisible();
  await expect(todo).toBeVisible();
});

test('centers queued message labels without font-specific offsets', async ({ page }) => {
  await page.setViewportSize({ width: 500, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=todo-queue');

  const text = 'Test with OpenCode v2, it can make a difference. '.repeat(4);
  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.fill(text);
  await page.getByLabel('Add to queue (Enter)').click();

  const row = page.getByRole('list', { name: 'Queued messages' }).getByRole('listitem');
  const label = row.locator('.chat-queue-label');
  await expect(label).toHaveText(text.trim());
  await expect(label).toHaveCSS('text-overflow', 'ellipsis');
  await expect(label).toHaveCSS('white-space', 'nowrap');

  for (const fontFamily of ['system-ui', 'Arial, sans-serif', 'monospace']) {
    const geometry = await row.evaluate((element, font) => {
      element.style.fontFamily = font;
      const labelElement = element.querySelector<HTMLElement>('.chat-queue-label');
      const handle = element.querySelector('.chat-queue-drag-handle');
      if (!labelElement || !handle) throw new Error('Queued message label or handle is missing');
      const rowBox = element.getBoundingClientRect();
      const labelBox = labelElement.getBoundingClientRect();
      const handleBox = handle.getBoundingClientRect();
      return {
        rowHeight: rowBox.height,
        rowCenter: rowBox.top + rowBox.height / 2,
        labelCenter: labelBox.top + labelBox.height / 2,
        handleCenter: handleBox.top + handleBox.height / 2,
        truncated: labelElement.scrollWidth > labelElement.clientWidth,
      };
    }, fontFamily);

    expect(geometry.rowHeight).toBe(28);
    expect(Math.abs(geometry.labelCenter - geometry.rowCenter), fontFamily).toBeLessThanOrEqual(
      0.5
    );
    expect(Math.abs(geometry.labelCenter - geometry.handleCenter), fontFamily).toBeLessThanOrEqual(
      0.5
    );
    expect(geometry.truncated, fontFamily).toBe(true);
  }
});

test('switching sessions saves edits to a paused message without another Cmd+S', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=session-search');
  await waitForHarnessStartup(page);
  const open = (sessionId: string) =>
    postWebviewMessage(page, { type: 'command/open-session', payload: { sessionId } });
  await open('session-search-alpha');
  const composer = page.getByRole('textbox', { name: 'Message composer' });
  await composer.fill('Draft for later');
  await composer.press('Meta+s');
  const row = page.locator('.chat-queue-item.is-paused');
  await row.hover();
  await row.getByRole('button', { name: 'Edit queued message' }).click();
  await expect(composer).toHaveText('Draft for later');
  await composer.fill('Revised draft for later');
  await open('session-search-beta');
  await expect(page.locator('.chat-header-session-title:visible')).toContainText(
    'Beta rollout notes'
  );
  await expect(composer).toHaveText('');
  await expect(row).toHaveCount(0);
  await open('session-search-alpha');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Revised draft for later');
  await row.hover();
  await row.getByRole('button', { name: 'Edit queued message' }).click();
  await expect(composer).toHaveText('Revised draft for later');
});

test('reorders and edits queued follow-up messages in place', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=todo-queue');

  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  for (const text of ['First follow-up', 'Second follow-up', 'Third follow-up']) {
    await composer.fill(text);
    await page.getByLabel('Add to queue (Enter)').click();
  }

  const queueList = page.getByRole('list', { name: 'Queued messages' });
  const labels = queueList.locator('.chat-queue-label');
  await expect(labels).toHaveText(['First follow-up', 'Second follow-up', 'Third follow-up']);
  const rows = queueList.getByRole('listitem');
  const firstActions = rows.first().locator('.chat-queue-actions');
  const secondActions = rows.nth(1).locator('.chat-queue-actions');
  await expect(firstActions).toHaveCSS('position', 'absolute');
  await expect(firstActions).toHaveCSS('opacity', '0');
  await expect(secondActions).toHaveCSS('opacity', '0');
  await rows.first().hover();
  await expect(firstActions).toHaveCSS('opacity', '1');
  await rows.nth(1).hover();
  await expect(secondActions).toHaveCSS('opacity', '1');
  await expect(firstActions).toHaveCSS('opacity', '0');

  await queueList
    .getByRole('button', { name: 'Reorder queued message: First follow-up' })
    .dragTo(queueList.getByRole('listitem').nth(1));

  await expect(labels).toHaveText(['Second follow-up', 'First follow-up', 'Third follow-up']);
  await expect(page.locator('.chat-drop-overlay')).toHaveCount(0);

  await queueList
    .getByRole('listitem')
    .nth(1)
    .getByRole('button', { name: 'Edit queued message' })
    .click();
  await expect(queueList.getByRole('listitem')).toHaveCount(3);
  const editingRow = queueList.getByRole('listitem').nth(1);
  await expect(editingRow).toHaveClass(/is-editing/);
  await expect(editingRow).toContainText('Editing');
  await expect(editingRow).toHaveCSS('border-color', 'rgba(0, 0, 0, 0)');
  await expect(editingRow).toHaveCSS('border-radius', '0px');
  await expect(editingRow.locator('[aria-label="Send as Steer"]')).toBeHidden();
  await expect(editingRow.locator('[aria-label="Remove from queue"]')).toBeHidden();
  const cancelEditButton = editingRow.getByRole('button', { name: 'Cancel queued message edit' });
  await expect(cancelEditButton).toBeVisible();
  await expect(cancelEditButton).toHaveCSS('color', 'rgb(0, 127, 212)');
  await expect(
    editingRow.getByRole('button', { name: 'Reorder queued message: First follow-up' })
  ).toHaveCSS('visibility', 'visible');
  await composer.fill('First follow-up edited');
  await page.getByLabel('Add to queue (Enter)').click();

  await expect(labels).toHaveText([
    'Second follow-up',
    'First follow-up edited',
    'Third follow-up',
  ]);
  await expect(queueList.locator('.chat-queue-item.is-editing')).toHaveCount(0);

  const editedRow = queueList.getByRole('listitem').nth(1);
  await editedRow.hover();
  await editedRow.getByRole('button', { name: 'Edit queued message' }).click();
  await composer.fill('Discard this edit');
  await queueList.getByRole('button', { name: 'Cancel queued message edit' }).click();

  await expect(composer).toHaveText('');
  await expect(labels).toHaveText([
    'Second follow-up',
    'First follow-up edited',
    'Third follow-up',
  ]);
  await expect(queueList.locator('.chat-queue-item.is-editing')).toHaveCount(0);
});

test('removes queued follow-up messages before sending them', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=todo-queue');

  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.fill('Queue this and then remove it');
  await page.getByLabel('Add to queue (Enter)').click();

  const queueList = page.getByRole('list', { name: 'Queued messages' });
  await expect(queueList.getByRole('listitem')).toContainText('Queue this and then remove it');

  await queueList.getByRole('listitem').hover();
  await page.getByRole('button', { name: 'Remove from queue' }).click();
  await expect(queueList.getByRole('listitem')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send as Steer' })).toHaveCount(0);
});

test('preserves completed todos against stale native todo update events', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=todo-completion');

  const todoButton = page.getByRole('button', { name: /Todos/i });
  await expect(todoButton).toBeVisible();
  await expect(todoButton).toContainText('1/1');
  await todoButton.click();
  await expect(page.locator('.todo-block-item.status-completed')).toContainText(
    'Patch stale incremental message equivalence and add regression coverage'
  );

  await postWebviewMessage(page, {
    type: 'server/event',
    payload: {
      type: 'todo.updated',
      properties: {
        sessionID: 'session-todo-completion',
        todos: [
          {
            content: 'Patch stale incremental message equivalence and add regression coverage',
            status: 'in_progress',
            priority: 'high',
          },
        ],
      },
    },
  });

  await expect(todoButton).toContainText('1/1');
  await expect(page.locator('.todo-block-item.status-completed')).toContainText(
    'Patch stale incremental message equivalence and add regression coverage'
  );

  await postWebviewMessage(page, {
    type: 'server/event',
    payload: {
      type: 'todo.updated',
      properties: {
        sessionID: 'session-todo-completion',
        todos: [
          {
            content: 'Patch stale incremental message equivalence and add regression coverage',
            status: 'completed',
            priority: 'high',
          },
        ],
        info: {
          sessionID: 'session-todo-completion',
        },
      },
    },
  });

  await expect(todoButton).toContainText('1/1');
  await expect(page.locator('.todo-block-item.status-completed')).toContainText(
    'Patch stale incremental message equivalence and add regression coverage'
  );
});

test('attaches files from @ search using the tmp workspace fixture', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=file-search');

  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.click();
  await composer.fill('@sticky');

  await expect(page.getByText('src/components/StickyHeader.tsx')).toBeVisible();
  await page.keyboard.press('Enter');

  await expect(page.getByTitle('src/components/StickyHeader.tsx')).toContainText(
    'StickyHeader.tsx'
  );

  await composer.fill('@queue');
  await expect(page.getByText('tests/e2e/queue.spec.ts')).toBeVisible();
  await page.keyboard.press('Enter');

  await expect(page.getByTitle('tests/e2e/queue.spec.ts')).toContainText('queue.spec.ts');
});

test('sending from mid transcript snaps back to bottom and keeps following new turns', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=large-transcript');

  const list = page.locator('.interactive-list');
  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  const sendButton = page.getByLabel('Send (Enter)');

  await expect(list).toBeVisible();
  await expect(composer).toBeVisible();

  await expect
    .poll(async () => (await getScrollMetrics(page, '.interactive-list')).distanceFromBottom)
    .toBeLessThanOrEqual(15);
  await waitForAnimationFrames(page, 3);

  const bottomScrollTop = await list.evaluate((element) => element.scrollTop);

  await list.evaluate((element) => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true }));
    element.scrollTop = Math.max(0, Math.floor(element.scrollHeight / 2));
    element.dispatchEvent(new Event('scroll'));
  });

  await expect
    .poll(async () => await list.evaluate((element) => element.scrollTop))
    .toBeLessThan(bottomScrollTop - 500);

  await composer.fill('First follow mode regression check');
  await sendButton.click();

  await expect(
    list.locator('.user-message-text').filter({ hasText: /^First follow mode regression check$/ })
  ).toBeVisible();
  await expect(page.locator('.chat-turn-assistant').last()).toContainText(
    'Mock assistant response for: First follow mode regression check'
  );
  await expect
    .poll(async () => (await getScrollMetrics(page, '.interactive-list')).distanceFromBottom)
    .toBeLessThanOrEqual(15);

  await composer.fill('Second follow mode regression check');
  await sendButton.click();

  await expect(
    list.locator('.user-message-text').filter({ hasText: /^Second follow mode regression check$/ })
  ).toBeVisible();
  await expect(page.locator('.chat-turn-assistant').last()).toContainText(
    'Mock assistant response for: Second follow mode regression check'
  );
  await expect
    .poll(async () => (await getScrollMetrics(page, '.interactive-list')).distanceFromBottom)
    .toBeLessThanOrEqual(15);
});

test('keeps existing transcript context visible while placing a new turn', async ({ page }) => {
  await page.setViewportSize({ width: 504, height: 1272 });
  await page.goto('/e2e/harness/index.html?scenario=new-turn-placement');

  const list = page.locator('.interactive-list');
  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  const previousResponse = page.locator('[data-msg-id="message-new-turn-placement-assistant"]');
  await expect(list.locator('[data-msg-id]')).toHaveCount(2);
  await expect(previousResponse).toBeInViewport();
  await expect
    .poll(async () => (await getScrollMetrics(page, '.interactive-list')).distanceFromBottom)
    .toBeLessThanOrEqual(2);

  await composer.fill('Test message');
  await delayPromptRequest(page, 2_000);
  await page.evaluate(() => {
    const samples: number[] = [];
    let frames = 0;
    const sample = () => {
      const cards = document.querySelectorAll<HTMLElement>('.user-message-card');
      const card = cards.item(cards.length - 1);
      const container = card?.closest<HTMLElement>('.interactive-list');
      if (card && container && cards.length > 1) {
        samples.push(card.getBoundingClientRect().top - container.getBoundingClientRect().top);
      }
      frames += 1;
      if (frames < 90) requestAnimationFrame(sample);
    };
    Object.assign(window, { newTurnTopSamples: samples });
    requestAnimationFrame(sample);
  });
  await page.getByLabel('Send (Enter)').click();

  const newTurn = page.locator('.user-message-card').filter({ hasText: 'Test message' });
  await expect(newTurn).toBeVisible();
  await waitForAnimationFrames(page, 70);

  const placement = await list.evaluate((element) => ({
    clientHeight: element.clientHeight,
    samples:
      (
        window as Window & {
          newTurnTopSamples?: number[];
        }
      ).newTurnTopSamples ?? [],
  }));
  expect(placement.samples.length).toBeGreaterThan(1);
  expect(Math.min(...placement.samples)).toBeGreaterThan(placement.clientHeight / 2);
  await expect(previousResponse).toBeInViewport();

  await expect(page.locator('.append-scroll-bottom-reserve')).toHaveCount(0);
  await expect
    .poll(async () => (await getScrollMetrics(page, '.interactive-list')).distanceFromBottom)
    .toBeLessThanOrEqual(2);
});

test('keeps the sent card and previous Worked summary stable through Thinking', async ({
  page,
}) => {
  await page.setViewportSize({ width: 504, height: 792 });
  await page.goto('/e2e/harness/index.html?scenario=todo-completion');

  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  const text = 'Keep this message continuously visible';
  await expect(page.getByRole('button', { name: /Todos/i })).toContainText('1/1');
  await postWebviewMessage(page, {
    type: 'server/event',
    payload: {
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'message-todo-completion-final-text',
          sessionID: 'session-todo-completion',
          messageID: 'message-todo-completion-assistant',
          type: 'text',
          text: 'All completed work is verified.',
        },
      },
    },
  });
  await expect(
    page
      .locator('.trailing-assistant-summary-row .assistant-dialog-summary')
      .getByLabel('Worked for', { exact: true })
  ).toBeVisible();
  await expect(page.getByLabel('Stop')).toHaveCount(0);
  await expect(page.getByLabel('Send (Enter)')).toBeVisible();
  await delayPromptRequest(page, 2_000);
  await composer.fill(text);
  await page.evaluate((promptText) => {
    const harness = window as Window & {
      sentUserCardPaintSamples?: Array<{
        visibleRatio: number;
        thinking: boolean;
        top: number | null;
        managed: boolean;
      }>;
      previousWorkedSamples?: Array<{
        top: number | null;
        owner: 'trailing' | 'row' | null;
        count: number;
      }>;
    };
    const samples: Array<{
      visibleRatio: number;
      thinking: boolean;
      top: number | null;
      managed: boolean;
    }> = [];
    harness.sentUserCardPaintSamples = samples;
    const previousWorkedSamples: Array<{
      top: number | null;
      owner: 'trailing' | 'row' | null;
      count: number;
    }> = [];
    harness.previousWorkedSamples = previousWorkedSamples;
    let seen = false;
    let frames = 0;
    const sample = () => {
      const list = document.querySelector<HTMLElement>('.interactive-list');
      const rowSummary = document.querySelector<HTMLElement>(
        '[data-msg-id="message-todo-completion-assistant"] > .assistant-dialog-summary'
      );
      const trailingSummary = document.querySelector<HTMLElement>(
        '.trailing-assistant-summary-row .assistant-dialog-summary'
      );
      const workedSummaries = [rowSummary, trailingSummary].filter(
        (summary): summary is HTMLElement => !!summary?.querySelector('[aria-label="Worked for"]')
      );
      const workedSummary = workedSummaries[0];
      previousWorkedSamples.push({
        top:
          workedSummary && list
            ? workedSummary.getBoundingClientRect().top - list.getBoundingClientRect().top
            : null,
        owner:
          rowSummary === workedSummary
            ? 'row'
            : trailingSummary === workedSummary
              ? 'trailing'
              : null,
        count: workedSummaries.length,
      });

      const cards = [...document.querySelectorAll<HTMLElement>('.user-message-card')];
      const card = cards.findLast((candidate) => candidate.textContent?.includes(promptText));
      const row = card?.closest<HTMLElement>('[data-msg-id]');
      const container = card?.closest<HTMLElement>('.interactive-list');
      const thinking = !!document.querySelector('.interactive-loading-row .loading-indicator');
      if (card && row && container) {
        seen = true;
        const cardRect = card.getBoundingClientRect();
        const rowRect = row.getBoundingClientRect();
        const paintedHeight = Math.max(
          0,
          Math.min(cardRect.bottom, rowRect.bottom) - Math.max(cardRect.top, rowRect.top)
        );
        samples.push({
          visibleRatio: cardRect.height > 0 ? paintedHeight / cardRect.height : 0,
          thinking,
          top: cardRect.top - container.getBoundingClientRect().top,
          managed: container.classList.contains('managed-scroll-anchor'),
        });
      } else if (seen) {
        samples.push({ visibleRatio: 0, thinking, top: null, managed: false });
      }
      frames += 1;
      if (frames < 60) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  }, text);

  await page.getByLabel('Send (Enter)').click();
  await expect(
    page.getByText(text, { exact: true }).and(page.locator('.user-message-text'))
  ).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as Window & { sentUserCardPaintSamples?: unknown[] }).sentUserCardPaintSamples
            ?.length ?? 0
      )
    )
    .toBeGreaterThan(40);

  const samples = await page.evaluate(
    () =>
      (
        window as Window & {
          sentUserCardPaintSamples?: Array<{
            visibleRatio: number;
            thinking: boolean;
            top: number | null;
            managed: boolean;
          }>;
        }
      ).sentUserCardPaintSamples ?? []
  );
  expect(samples.some((sample) => sample.thinking)).toBe(true);
  expect(Math.min(...samples.map((sample) => sample.visibleRatio))).toBeGreaterThan(0.95);
  expect(samples.every((sample) => sample.managed)).toBe(true);
  const tops = samples.flatMap((sample) => (sample.top === null ? [] : [sample.top]));
  for (let index = 1; index < tops.length; index += 1) {
    expect(tops[index]!).toBeLessThanOrEqual(tops[index - 1]! + 0.5);
  }

  const workedSamples = await page.evaluate(
    () =>
      (
        window as Window & {
          previousWorkedSamples?: Array<{
            top: number | null;
            owner: 'trailing' | 'row' | null;
            count: number;
          }>;
        }
      ).previousWorkedSamples ?? []
  );
  expect(workedSamples.some((sample) => sample.owner === 'trailing')).toBe(true);
  expect(workedSamples.some((sample) => sample.owner === 'row')).toBe(true);
  expect(workedSamples.every((sample) => sample.count === 1 && sample.top !== null)).toBe(true);
  const workedTops = workedSamples.map((sample) => sample.top!);
  for (let index = 1; index < workedTops.length; index += 1) {
    expect(workedTops[index]!).toBeLessThanOrEqual(workedTops[index - 1]! + 0.5);
  }
});

test('keeps first-turn Thinking directly after the prompt', async ({ page }) => {
  await page.setViewportSize({ width: 504, height: 1272 });
  await page.goto('/e2e/harness/index.html?scenario=blank');

  const list = page.locator('.interactive-list');
  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.fill('First turn positioning');
  await delayPromptRequest(page, 1_000);
  await page.evaluate(() => {
    const gapSamples: number[] = [];
    const sample = () => {
      const prompt = document.querySelector<HTMLElement>('.user-message-card');
      const loading = document.querySelector<HTMLElement>(
        '.interactive-loading-row .loading-indicator'
      );
      if (prompt && loading) {
        const promptRect = prompt.getBoundingClientRect();
        const loadingRect = loading.getBoundingClientRect();
        gapSamples.push(loadingRect.top - promptRect.bottom);
      }
      requestAnimationFrame(sample);
    };
    Object.assign(window, { firstTurnThinkingGapSamples: gapSamples });
    requestAnimationFrame(sample);
  });
  await page.getByLabel('Send (Enter)').click();

  const newTurn = page.locator('.user-message-card').filter({ hasText: 'First turn positioning' });
  const loadingRow = page.locator('.interactive-loading-row');
  await expect(newTurn).toBeVisible();
  await expect(loadingRow.locator('.loading-indicator')).toBeVisible();
  await waitForAnimationFrames(page, 15);

  const geometry = await list.evaluate((element) => {
    const prompt = element.querySelector<HTMLElement>('.user-message-card');
    const loading = element.querySelector<HTMLElement>('.interactive-loading-row');
    const track = element.querySelector<HTMLElement>('.interactive-list-track');
    if (!prompt || !loading || !track) throw new Error('First-turn geometry is unavailable');
    const containerRect = element.getBoundingClientRect();
    const promptRect = prompt.getBoundingClientRect();
    const loadingRect = loading.getBoundingClientRect();
    const inset = Number.parseFloat(
      getComputedStyle(track).getPropertyValue('--latest-user-message-sticky-gap')
    );
    return {
      promptTop: promptRect.top - containerRect.top - inset,
      responseSpace: loadingRect.top - promptRect.bottom,
    };
  });

  expect(geometry.promptTop).toBeGreaterThanOrEqual(0);
  expect(geometry.promptTop).toBeLessThanOrEqual(16);
  expect(geometry.responseSpace).toBeGreaterThanOrEqual(0);
  expect(geometry.responseSpace).toBeLessThanOrEqual(40);
  const thinkingGapSamples = await page.evaluate(
    () =>
      (
        window as Window & {
          firstTurnThinkingGapSamples?: number[];
        }
      ).firstTurnThinkingGapSamples ?? []
  );
  expect(thinkingGapSamples.length).toBeGreaterThan(1);
  expect(Math.max(...thinkingGapSamples) - Math.min(...thinkingGapSamples)).toBeLessThanOrEqual(
    0.5
  );
});

test('yields send-triggered bottom follow to direct upward transcript input', async ({ page }) => {
  await page.setViewportSize({ width: 504, height: 1272 });
  await page.goto('/e2e/harness/index.html?scenario=new-turn-placement');

  const list = page.locator('.interactive-list');
  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await expect
    .poll(async () => (await getScrollMetrics(page, '.interactive-list')).distanceFromBottom)
    .toBeLessThanOrEqual(2);

  await composer.fill('Cancel placement with direct input');
  await delayPromptRequest(page, 1_000);
  await page.getByLabel('Send (Enter)').click();
  const newTurn = page
    .locator('.user-message-card')
    .filter({ hasText: 'Cancel placement with direct input' });
  await expect(newTurn).toBeVisible();

  await list.hover();
  await page.mouse.wheel(0, -160);
  await waitForAnimationFrames(page, 12);

  const offset = await newTurn.evaluate((element) => {
    const container = element.closest<HTMLElement>('.interactive-list');
    const track = element.closest<HTMLElement>('.interactive-list-track');
    if (!container || !track) throw new Error('New turn geometry is unavailable');
    const inset = Number.parseFloat(
      getComputedStyle(track).getPropertyValue('--latest-user-message-sticky-gap')
    );
    return element.getBoundingClientRect().top - container.getBoundingClientRect().top - inset;
  });
  expect(offset).toBeGreaterThan(40);
});

test('upward scroll disables follow until the list reaches bottom again', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=large-transcript');

  const list = page.locator('.interactive-list');

  await expect(list).toBeVisible();

  await expect
    .poll(async () => (await getScrollMetrics(page, '.interactive-list')).distanceFromBottom)
    .toBeLessThanOrEqual(15);

  const scrollTopBefore = await list.evaluate((element) => element.scrollTop);

  await list.hover();
  await page.mouse.wheel(0, -80);

  await expect
    .poll(async () => await list.evaluate((element) => element.scrollTop))
    .toBeLessThan(scrollTopBefore - 20);

  await scrollToBottom(list);

  await expect
    .poll(async () => (await getScrollMetrics(page, '.interactive-list')).distanceFromBottom)
    .toBeLessThanOrEqual(15);
});
