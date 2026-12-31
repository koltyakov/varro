/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: This E2E callback updates protocol-shaped tool state owned by the controlled harness fixture. */
import { expect, test } from '@playwright/test';
import type { ServerEvent } from '../../src/shared/protocol';
import type { AssistantMessage, MessageEntry, Part, UserMessage } from '../../src/webview/types';
import { getE2EState, installPlaybackCapture, postWebviewMessage } from './helpers';

test('renders read, edit, and bash tool cards', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=tool-cards&expandedActivity=1');

  await expect(page.locator('.file-read-card')).toContainText('Read');
  await expect(page.locator('.file-read-card')).toContainText('index.ts');

  await expect(page.locator('.file-change-card').first()).toContainText('Edited');
  await expect(page.locator('.file-change-card').first()).toContainText('+1');
  await expect(page.locator('.file-change-card').first()).toContainText('-1');

  await page.locator('.tool-invocation-header').last().click();
  await expect(page.locator('.terminal-command-card')).toContainText('npm test');
  await expect(page.locator('.terminal-command-card')).toContainText('3 passed');
});

test('keeps wide and tall file artwork compact in read and edit cards', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 458, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=tool-cards&expandedActivity=1');
  await expect(page.locator('.file-change-card')).toHaveCount(4);
  await page.evaluate(() => {
    const harness = (
      window as typeof window & {
        __varroE2E: {
          getSessionMessages(sessionId: string): MessageEntry[];
          replayServerEvent(event: ServerEvent): void;
        };
      }
    ).__varroE2E;
    const message = harness
      .getSessionMessages('session-tool-cards')
      .find((entry) => entry.info.role === 'assistant');
    if (!message) throw new Error('Missing tool icon fixture');
    for (const part of message.parts) {
      if (
        part.type !== 'tool' ||
        part.state.status !== 'completed' ||
        (part.tool !== 'edit' && part.tool !== 'read')
      )
        continue;
      harness.replayServerEvent({
        type: 'message.part.updated',
        properties: {
          part: {
            ...part,
            state: {
              ...part.state,
              input: { ...part.state.input, file_path: '/workspace/varro/src/main.go' },
              metadata:
                part.tool === 'edit'
                  ? {
                      files: ['main.go', 'index.php', 'notes.md', 'app.c'].map((file) => ({
                        type: 'update',
                        relativePath: `src/${file}`,
                        additions: 1,
                        deletions: 1,
                      })),
                    }
                  : {},
            },
          },
        },
      });
    }
  });
  await expect(page.locator('.file-edit-path-link')).toHaveText([
    'src/main.go',
    'src/index.php',
    'src/notes.md',
    'src/app.c',
  ]);
  const labelOffsets = await page.locator('.file-edit-path-link').evaluateAll((links) =>
    links.map((link) => {
      const label = link.querySelector('.file-edit-path-text');
      const icon = link.querySelector('.file-edit-file-icon');
      if (!label || !icon) throw new Error('Missing file label or icon');
      if (Math.abs(icon.getBoundingClientRect().left - link.getBoundingClientRect().left) > 0.1)
        throw new Error('File artwork must align with the start of its column');
      return label.getBoundingClientRect().left - link.getBoundingClientRect().left;
    })
  );
  const toolOffset = await page
    .locator('.tool-invocation-header')
    .first()
    .evaluate((header) => {
      const icon = header.querySelector('.tool-call-icon');
      const title = header.querySelector('.tool-invocation-title');
      if (!icon || !title) throw new Error('Missing reference tool icon or title');
      return title.getBoundingClientRect().left - icon.getBoundingClientRect().left;
    });
  expect(new Set(labelOffsets)).toEqual(new Set([toolOffset]));
  const icons = page.locator('.file-edit-file-icon, .file-read-file-icon');
  await expect(icons).toHaveCount(5);
  const sizes = await icons.evaluateAll((elements) =>
    elements.map((icon) => {
      const box = icon.getBoundingClientRect();
      return { width: box.width, height: box.height };
    })
  );
  for (const size of sizes) {
    expect(size.width).toBeLessThanOrEqual(12 * 1.25);
    expect(size.height).toBeLessThanOrEqual(12 * 0.875);
  }
  await page.screenshot({ path: testInfo.outputPath('balanced-file-artwork-in-tools.png') });
});

test('keeps compact tool card headers on the same geometry contract', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=tool-cards&expandedActivity=1');

  const headers = page.locator(
    '.file-read-card-header, .file-change-card-header, .tool-invocation-header'
  );
  await expect(headers).toHaveCount(7);
  const heights = await headers.evaluateAll((elements) =>
    elements.map((element) => element.getBoundingClientRect().height)
  );

  expect(heights).toHaveLength(7);
  expect(Math.max(...heights) - Math.min(...heights)).toBeLessThanOrEqual(1);

  const primaryText = page.locator(
    '.file-read-action-label, .file-read-target, .file-edit-action-label, .file-edit-path-link, .tool-invocation-title'
  );
  const fontWeights = await primaryText.evaluateAll((elements) =>
    elements.map((element) => getComputedStyle(element).fontWeight)
  );
  expect(new Set(fontWeights)).toEqual(new Set(['400']));

  const iconSizes = await page.locator('.tool-call-icon').evaluateAll((icons) =>
    icons.map((icon) => {
      const bounds = icon.getBoundingClientRect();
      return { width: bounds.width, height: bounds.height };
    })
  );
  expect(iconSizes).toEqual(Array.from({ length: 7 }, () => ({ width: 12, height: 12 })));
});

for (const width of [454, 800]) {
  test(`centers tool durations and diff counts across font metrics at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto('/e2e/harness/index.html?scenario=tool-cards&expandedActivity=1');
    await expect(page.locator('.file-edit-diff-stats')).toHaveCount(4);
    await page.evaluate(() => {
      const harness = (
        window as typeof window & {
          __varroE2E: {
            getSessionMessages(sessionId: string): MessageEntry[];
            replayServerEvent(event: ServerEvent): void;
          };
        }
      ).__varroE2E;
      const message = harness
        .getSessionMessages('session-tool-cards')
        .find((entry) => entry.info.role === 'assistant');
      if (!message) throw new Error('Tool metadata fixture is missing');
      for (const part of message.parts) {
        if (
          part.type !== 'tool' ||
          part.state.status !== 'completed' ||
          (part.tool !== 'read' && part.tool !== 'bash')
        ) {
          continue;
        }
        harness.replayServerEvent({
          type: 'message.part.updated',
          properties: {
            part: {
              ...part,
              state: {
                ...part.state,
                time: { ...part.state.time, end: part.state.time.start + 67_000 },
              },
            },
          },
        });
      }
    });
    const durations = page.locator('.tool-invocation-duration');
    await expect(durations).toHaveCount(2);
    await expect(durations).toHaveText(['1m 7s', '1m 7s']);
    const metadata = page.locator('.tool-invocation-duration, .file-edit-diff-stats > span');
    await expect(metadata).toHaveCount(10);
    const headers = page.locator(
      '.file-read-card-header, .file-change-card-header, .tool-invocation-header'
    );
    const originalHeights = await headers.evaluateAll((elements) =>
      elements.map((element) => element.getBoundingClientRect().height)
    );

    for (const fontFamily of ['var(--font-mono)', 'Arial, sans-serif', 'serif', 'monospace']) {
      const geometry = await metadata.evaluateAll(
        (elements, font) =>
          elements.map((element) => {
            if (!(element instanceof HTMLElement)) throw new Error('Expected tool metadata');
            element.style.fontFamily = font;
            const header = element.closest(
              '.file-read-card-header, .file-change-card-header, .tool-invocation-header'
            );
            if (!header) throw new Error('Expected a tool header');
            const textBox = element.getBoundingClientRect();
            const headerBox = header.getBoundingClientRect();
            const style = getComputedStyle(element);
            return {
              text: element.textContent,
              centerOffset:
                textBox.top + textBox.height / 2 - (headerBox.top + headerBox.height / 2),
              textHeight: textBox.height,
              lineHeight: Number.parseFloat(style.lineHeight),
              trim: style.getPropertyValue('text-box-trim'),
              edge: style.getPropertyValue('text-box-edge'),
              transform: style.transform,
            };
          }),
        fontFamily
      );
      for (const item of geometry) {
        const context = `${fontFamily}, ${item.text}`;
        expect(item.trim, context).toBe('trim-both');
        expect(item.edge, context).toBe('cap alphabetic');
        expect(item.transform, context).toBe('none');
        expect(Math.abs(item.centerOffset), context).toBeLessThan(0.1);
        expect(item.textHeight, context).toBeLessThan(item.lineHeight);
      }
      expect(
        await headers.evaluateAll((elements) =>
          elements.map((element) => element.getBoundingClientRect().height)
        ),
        fontFamily
      ).toEqual(originalHeights);
    }
  });
}

test('renders each completed file edit as a separate row', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=tool-cards&expandedActivity=1');

  const rows = page.locator('.file-change-card');
  await expect(rows).toHaveCount(4);
  await expect(rows.locator('.file-edit-path-link')).toHaveText([
    'src/index.ts',
    'src/format.ts',
    'src/state.ts',
    'src/types.ts',
  ]);
  await expect(page.locator('.file-edit-more-count')).toHaveCount(0);

  const rowList = page.locator('.file-change-card-list');
  const activityDetails = page.locator('.assistant-activity-details').filter({ has: rowList });
  const [rowGap, activityGap] = await Promise.all([
    rowList.evaluate((element) => getComputedStyle(element).gap),
    activityDetails.evaluate((element) => getComputedStyle(element).gap),
  ]);
  expect(rowGap).toBe(activityGap);
});

test('uses one bordered-block gap throughout compact file-edit stacks', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=tool-cards');
  await expect(page.locator('.assistant-message-flow')).toBeVisible();

  const gaps = await page.evaluate(() => {
    const host = document.querySelector('.assistant-message-flow');
    if (!(host instanceof HTMLElement)) throw new Error('Assistant flow is missing');
    const stack = document.createElement('div');
    stack.className = 'assistant-file-edit-stack';
    stack.style.position = 'absolute';
    stack.style.visibility = 'hidden';
    const blocks: HTMLDivElement[] = [];
    for (const className of [
      'file-change-card',
      'file-change-card',
      'file-change-truncated-summary',
      'file-change-card',
      'file-edit-error-detail',
      'file-change-card',
    ]) {
      const block = document.createElement('div');
      block.className = className;
      block.style.height = '20px';
      blocks.push(block);
    }
    const [first, second, note, third, detail, fourth] = blocks as [
      HTMLDivElement,
      HTMLDivElement,
      HTMLDivElement,
      HTMLDivElement,
      HTMLDivElement,
      HTMLDivElement,
    ];
    stack.append(first, second, note, third, detail, fourth);
    host.append(stack);
    const result = {
      bordered: second.getBoundingClientRect().top - first.getBoundingClientRect().bottom,
      borderedToNote: note.getBoundingClientRect().top - second.getBoundingClientRect().bottom,
      noteToBordered: third.getBoundingClientRect().top - note.getBoundingClientRect().bottom,
      borderedToDetail: detail.getBoundingClientRect().top - third.getBoundingClientRect().bottom,
      detailToBordered: fourth.getBoundingClientRect().top - detail.getBoundingClientRect().bottom,
    };
    stack.remove();
    return result;
  });

  // Collapsed edit cards, notes, and error details share the bordered-block rhythm.
  expect(gaps).toEqual({
    bordered: 9,
    borderedToNote: 9,
    noteToBordered: 9,
    borderedToDetail: 9,
    detailToBordered: 9,
  });
});

for (const theme of ['dark', 'light']) {
  for (const width of [340, 342]) {
    test(`${theme} fits the full Explored row at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(`/e2e/harness/index.html?scenario=tool-cards&fullActivity=1&theme=${theme}`);
      const summaries = page.locator('button.assistant-activity-summary');
      await expect(summaries).toHaveCount(3);
      for (const [index, files] of ['1 file', '2 files', '6 files'].entries()) {
        const summary = summaries.nth(index);
        await expect(summary.locator('.assistant-activity-summary-text')).toHaveAttribute(
          'aria-label',
          `Explored: ${files}, 5 thoughts, 11 searches, 1 edit, 42 commands, 1 skill, 5 actions, 9 tool calls`
        );
        // Narrow fonts leave room to write out the first count, which then has no icon.
        const counts = summary.locator('.assistant-activity-summary-item');
        await expect(counts).toHaveCount(8);
        await expect(
          counts.filter({
            has: page.locator('.assistant-activity-kind-icon, .assistant-activity-summary-noun'),
          })
        ).toHaveCount(8);
        const bounds = await summary.evaluate((button) => {
          const label = button.querySelector('.assistant-activity-summary-main')!;
          const last = label.querySelector('[data-kind="tools"]')!;
          const chevron = button
            .querySelector('.assistant-activity-chevron')!
            .getBoundingClientRect();
          return {
            available: label.clientWidth,
            required: label.scrollWidth,
            lastRight: last.getBoundingClientRect().right,
            labelRight: label.getBoundingClientRect().right,
            chevronLeft: chevron.left,
            chevronRight: chevron.right,
            groupRight: button.parentElement!.getBoundingClientRect().right,
          };
        });
        expect.soft(bounds.required, files).toBeLessThanOrEqual(bounds.available);
        expect.soft(bounds.lastRight, files).toBeLessThanOrEqual(bounds.labelRight);
        expect(bounds.labelRight).toBeLessThanOrEqual(bounds.chevronLeft);
        expect(bounds.chevronRight).toBeLessThanOrEqual(bounds.groupRight);
      }
    });
  }

  test(`${theme} shows a compact activity log and frames only opened tool details`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 496, height: 850 });
    await page.goto(`/e2e/harness/index.html?scenario=tool-cards&theme=${theme}`);
    const summary = page.locator('.assistant-activity-summary').first();
    await expect(summary).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('.assistant-activity-details')).toHaveCount(0);
    await page.evaluate(() => {
      const harness = (
        window as typeof window & {
          __varroE2E: {
            getSessionMessages: (sessionId: string) => MessageEntry[];
            replayServerEvent: (event: ServerEvent) => void;
          };
        }
      ).__varroE2E;
      const message = harness
        .getSessionMessages('session-tool-cards')
        .find((entry) => entry.info.role === 'assistant');
      if (!message) throw new Error('Activity metadata fixture is missing');
      const updateMessagePart = (part: Part) =>
        harness.replayServerEvent({
          type: 'message.part.updated',
          properties: { part },
        });
      for (const part of message.parts) {
        if (part.type !== 'tool' || part.state.status !== 'completed') continue;
        if (part.tool === 'grep') {
          updateMessagePart({
            ...part,
            state: { ...part.state, metadata: { ...part.state.metadata, matches: 2 } },
          });
        }
        if (part.tool !== 'read' && part.tool !== 'bash') continue;
        updateMessagePart({
          ...part,
          state: {
            ...part.state,
            time: { ...part.state.time, end: part.state.time.start + 4_000 },
          },
        });
      }
      for (const [index, text] of [
        '**Reviewing test results**\nThe command completed successfully.',
        '**Checking the final diff**',
      ].entries()) {
        updateMessagePart({
          id: `metadata-thought-${index}`,
          messageID: message.info.id,
          sessionID: message.info.sessionID,
          type: 'reasoning',
          text,
          time: { start: 0, end: index === 0 ? 6_000 : 12_000 },
        });
      }
    });
    await expect(summary).toContainText('2 thoughts');

    await summary.focus();
    await expect(summary).toBeFocused();
    await expect(summary).toHaveCSS('outline-style', 'none');
    await page.keyboard.press('Enter');
    await expect(summary).toHaveAttribute('aria-expanded', 'true');

    const details = page.locator('.assistant-activity-details').first();
    const cards = details.locator('.chat-tool-invocation-part');
    await expect(cards).toHaveCount(7);
    const rows = await cards.evaluateAll((elements) =>
      elements.map((element) => {
        const bounds = element.getBoundingClientRect();
        return {
          top: bounds.top,
          bottom: bounds.bottom,
          border: getComputedStyle(element).borderTopColor,
          connector: getComputedStyle(element, '::before').content,
        };
      })
    );
    for (const [index, row] of rows.entries()) {
      expect(row.border).toBe('rgba(0, 0, 0, 0)');
      expect(row.connector).toBe('none');
      if (index === 0) continue;
      const gap = row.top - rows[index - 1]!.bottom;
      expect(gap).toBeGreaterThanOrEqual(0);
      expect(gap).toBeLessThanOrEqual(2);
    }

    const metadataAlignment = await details
      .locator(
        '.tool-invocation-header, .thinking-header, .file-read-card-header, .file-change-card-header'
      )
      .evaluateAll((headers) =>
        headers.flatMap((header) => {
          const metadata = [
            ...header.querySelectorAll(
              '.tool-invocation-duration, .thinking-duration, .tool-invocation-search-count, .file-edit-diff-stats'
            ),
          ].at(-1);
          if (!metadata) return [];
          const bounds = metadata.getBoundingClientRect();
          const headerBounds = header.getBoundingClientRect();
          const chevron = header.querySelector('.tool-invocation-chevron, .thinking-chevron');
          return [
            {
              right: bounds.right,
              centerOffset:
                bounds.top + bounds.height / 2 - headerBounds.top - headerBounds.height / 2,
              chevronGap: chevron ? chevron.getBoundingClientRect().left - bounds.right : null,
            },
          ];
        })
      );
    expect(metadataAlignment.some((item) => item.chevronGap === null)).toBe(true);
    expect(metadataAlignment.some((item) => item.chevronGap !== null)).toBe(true);
    expect(
      Math.max(...metadataAlignment.map((item) => item.right)) -
        Math.min(...metadataAlignment.map((item) => item.right))
    ).toBeLessThanOrEqual(0.5);
    for (const item of metadataAlignment) {
      expect(Math.abs(item.centerOffset)).toBeLessThanOrEqual(0.5);
      if (item.chevronGap !== null) expect(item.chevronGap).toBeCloseTo(2, 1);
    }

    const command = cards.last();
    await command.locator('.tool-invocation-header').click();
    await expect(command.locator('.terminal-command-card')).toContainText('3 passed');
    await expect(command).not.toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
    await command.locator('.tool-invocation-header').click();
    await page.mouse.move(0, 0);
    const groupBounds = await page.locator('.assistant-activity-group').first().boundingBox();
    if (!groupBounds) throw new Error('Expanded activity group is missing');
    await page.screenshot({
      path: testInfo.outputPath('explored-activity.png'),
      animations: 'disabled',
      clip: { x: 0, y: groupBounds.y, width: 496, height: groupBounds.height },
    });

    await page.setViewportSize({ width: 280, height: 850 });
    const summaryText = summary.locator('.assistant-activity-summary-text');
    await expect(summaryText.locator('.assistant-activity-kind-icon')).not.toHaveCount(0);
    await expect
      .poll(() =>
        summary.evaluate((element) => {
          const label = element.querySelector('.assistant-activity-summary-main')!;
          const chevron = element.querySelector('.assistant-activity-chevron')!;
          return label.getBoundingClientRect().right <= chevron.getBoundingClientRect().left;
        })
      )
      .toBe(true);

    await summary.focus();
    await page.keyboard.press('Space');
    await expect(summary).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('.assistant-activity-details')).toHaveCount(0);
  });
}

test('prevents selection from starting on expandable tool headers', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=tool-cards&expandedActivity=1');

  const expandableHeaders = page.locator(
    '.file-change-card-header.is-expandable, .tool-invocation-header:not(:disabled)'
  );
  await expect(expandableHeaders).not.toHaveCount(0);

  for (const header of await expandableHeaders.all()) {
    await expect(header).toHaveCSS('user-select', 'none');
  }
});

test('renders search tool details in the same framed card as other tool details', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=tool-cards&expandedActivity=1');

  const searchTool = page
    .locator('.chat-tool-invocation-part')
    .filter({ hasText: 'Search: --color-vscode-input-border' });
  await expect
    .poll(() =>
      searchTool
        .locator('.tool-invocation-header')
        .evaluate((header) => getComputedStyle(header).columnGap)
    )
    .toBe('6px');
  await searchTool.locator('.tool-invocation-header').click();

  const card = searchTool.locator('.structured-tool-card');
  await expect(card).toContainText('pattern');
  await expect(card).toContainText('path');
  await expect(card).toContainText('results');
  await expect(card).toContainText('session-list.css:413');
  // The unframed generic body must not also render the output.
  await expect(searchTool.locator('.tool-invocation-output')).toHaveCount(0);
  await expect(searchTool.locator('.tool-invocation-input')).toHaveCount(0);
});

test('keeps tool detail text smaller while preserving editor font scaling', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=tool-cards&expandedActivity=1');

  const tools = [
    page
      .locator('.chat-tool-invocation-part')
      .filter({ hasText: 'Search: --color-vscode-input-border' }),
    page.locator('.chat-tool-invocation-part').last(),
  ];

  for (const tool of tools) {
    await tool.locator('.tool-invocation-header').click();
    const detail = tool.locator('.tool-invocation-detail');
    const text = detail.locator(
      '.structured-tool-label, .structured-tool-value, .terminal-command-text'
    );
    await expect(text).not.toHaveCount(0);

    for (const editorFontSize of [12, 16]) {
      await tool.evaluate((element, size) => {
        if (!(element instanceof HTMLElement)) throw new Error('Expected a tool card');
        element.style.setProperty('--varro-chat-editor-font-size', `${size}px`);
      }, editorFontSize);

      await expect(detail).toHaveCSS('font-size', `${editorFontSize - 1}px`);
      for (const element of await text.all()) {
        await expect(element).toHaveCSS('font-size', `${editorFontSize - 1}px`);
      }
      await expect(tool.locator('.tool-invocation-header')).toHaveCSS('font-size', '12.5px');
    }
  }
});

test('fills expanded details with terminal and structured cards', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=tool-cards&expandedActivity=1');

  const tools = [
    page
      .locator('.chat-tool-invocation-part')
      .filter({ hasText: 'Search: --color-vscode-input-border' }),
    page.locator('.chat-tool-invocation-part').last(),
  ];

  for (const tool of tools) {
    await tool.locator('.tool-invocation-header').click();
    const detail = tool.locator('.tool-invocation-detail');
    const card = detail.locator('.structured-tool-card, .terminal-command-card');

    await expect(detail).toHaveCSS('padding', '0px');
    await expect(card).toHaveCSS('border-radius', '0px');
    await expect
      .poll(() =>
        card.evaluate((element) => {
          const cardBounds = element.getBoundingClientRect();
          const detailBounds = element.parentElement!.getBoundingClientRect();
          return {
            left: Math.abs(cardBounds.left - detailBounds.left),
            right: Math.abs(cardBounds.right - detailBounds.right),
            bottom: Math.abs(cardBounds.bottom - detailBounds.bottom),
          };
        })
      )
      .toEqual({ left: 0, right: 0, bottom: 0 });
  }
});

test('renders aborted and failed tool card states', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=tool-card-errors&expandedActivity=1');

  await expect(page.locator('.file-read-card')).toContainText('missing.ts');
  await expect(page.locator('.file-read-error-label.is-aborted')).toContainText('aborted');

  const bashTool = page.locator('.chat-tool-invocation-part').filter({ hasText: 'npm test' });
  await expect(bashTool).toContainText('failed');

  await bashTool.getByRole('button').click();
  await expect(page.locator('.tool-invocation-error')).toContainText(
    'Command failed with exit code 1'
  );
});

test('opens files and directories from tool cards', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=tool-open-actions&expandedActivity=1');

  await page.getByRole('link', { name: 'App.tsx' }).click();
  await page.getByRole('link', { name: 'src/components' }).click();

  await expect
    .poll(() =>
      getE2EState(page, () => {
        const value = (
          window as Window & {
            __varroE2E?: { openTargets?: Array<{ path: string; kind?: string; line?: number }> };
          }
        ).__varroE2E;
        return value?.openTargets || [];
      })
    )
    .toEqual([
      { path: '/workspace/varro/src/components/App.tsx', kind: 'file', line: 2 },
      { path: '/workspace/varro/src/components', kind: 'directory' },
    ]);
});

const singleLineValue = 'registry.example.test/team/service --region eu-west-1 --verbose';
for (const [place, row, tool, input, title] of [
  [
    'structured inputs',
    '.structured-tool-value-line',
    'custom_lookup',
    { query: singleLineValue },
    'Look up',
  ],
  ['the $ row', '.terminal-command-row-input', 'bash', { command: singleLineValue }, 'Run command'],
  [
    'the expanded command header',
    '.tool-invocation-header-shell',
    'bash',
    { command: singleLineValue },
    singleLineValue,
  ],
] as const) {
  test(`offers to open a single-line value only while it is cut off in ${place}`, async ({
    page,
  }) => {
    await page.goto('/e2e/harness/index.html?scenario=tool-cards&expandedActivity=1');
    const card = page.locator('.chat-tool-invocation-part').last();
    await expect(card).toContainText('Run command');
    await page.evaluate(
      (changes) => {
        const harness = (
          window as typeof window & {
            __varroE2E: {
              getSessionMessages(sessionId: string): MessageEntry[];
              replayServerEvent(event: ServerEvent): void;
            };
          }
        ).__varroE2E;
        const part = harness
          .getSessionMessages('session-tool-cards')
          .flatMap((entry) => entry.parts)
          .find((candidate) => candidate.id === 'tool-bash-1');
        if (part?.type !== 'tool' || part.state.status !== 'completed')
          throw new Error('Missing command fixture');
        harness.replayServerEvent({
          type: 'message.part.updated',
          properties: {
            part: {
              ...part,
              tool: changes.tool,
              state: { ...part.state, input: changes.input, title: changes.title },
            },
          },
        });
      },
      { tool, input, title }
    );
    await card.locator('.tool-invocation-header').click();
    const rowLocator = card.locator(row);
    await expect(rowLocator).toContainText(singleLineValue);
    await expect(rowLocator.locator('> .tool-copy-button')).toHaveCount(1);
    await expect(rowLocator.locator('> .tool-open-button')).toHaveCount(0);

    const sweeps = await card.evaluate(async (element, selector) => {
      if (!(element instanceof HTMLElement)) throw new Error('Expected a tool card');
      const line = element.querySelector(selector);
      if (!(line instanceof HTMLElement)) throw new Error('Expected a single-line row');
      const value = line.querySelector(
        '.structured-tool-value-single, .terminal-command-single-line, .tool-invocation-title'
      )!;
      let switches = 0;
      new MutationObserver((records) => {
        for (const node of records.flatMap((record) => [
          ...record.addedNodes,
          ...record.removedNodes,
        ]))
          if (node instanceof Element && node.classList.contains('tool-open-button')) switches += 1;
      }).observe(line, { childList: true });
      const at = async (width: number) => {
        element.style.width = `${width}px`;
        for (let frame = 0; frame < 3; frame += 1) await new Promise(requestAnimationFrame);
        return {
          width,
          open: line.querySelector('.tool-open-button') !== null,
          // Unlike its bounds, this ignores the transform of the card's opening animation.
          height: line.offsetHeight,
        };
      };
      const text = document.createRange();
      text.selectNodeContents(value);
      const { paddingLeft, paddingRight } = getComputedStyle(value);
      const spare =
        value.clientWidth -
        parseFloat(paddingLeft) -
        parseFloat(paddingRight) -
        text.getBoundingClientRect().width;
      const fitting = Math.ceil(element.getBoundingClientRect().width - spare);
      const widths = Array.from({ length: 45 }, (_, index) => fitting + 5 - index);
      const run = async (order: number[]) => {
        switches = 0;
        const steps = [];
        for (const width of order) steps.push(await at(width));
        return {
          switches,
          narrowestWithout: Math.min(
            ...steps.filter((step) => !step.open).map((step) => step.width)
          ),
          widestWith: Math.max(...steps.filter((step) => step.open).map((step) => step.width)),
          heights: new Set(steps.map((step) => step.height)).size,
        };
      };
      return { fitting, down: await run(widths), up: await run(widths.toReversed()) };
    }, row);

    // One switch per sweep, at the same width both ways: the open button's own width never counts.
    expect(sweeps.down).toMatchObject({ switches: 1, heights: 1 });
    expect(sweeps.down.widestWith).toBe(sweeps.down.narrowestWithout - 1);
    expect(sweeps.up).toEqual(sweeps.down);
    expect(Math.abs(sweeps.down.narrowestWithout - sweeps.fitting)).toBeLessThanOrEqual(1);
  });
}

for (const theme of ['dark', 'light']) {
  test(`counts running tools on the active tool card without clipping: ${theme}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 486, height: 800 });
    await page.goto(
      `/e2e/harness/index.html?scenario=tool-cards&activeTray=1&activeTrayCount=3&theme=${theme}`
    );
    const tray = page.locator('.assistant-active-activity-tray');
    const badge = tray.getByRole('img', { name: '3 tools running' });
    await expect(badge).toHaveText('3');
    await badge.scrollIntoViewIfNeeded();

    const geometry = await badge.evaluate((element) => {
      const trayElement = element.closest<HTMLElement>('.assistant-active-activity-tray')!;
      const box = element.getBoundingClientRect();
      const trayBox = trayElement.getBoundingClientRect();
      let clippedBottom = Infinity;
      let clippedRight = Infinity;
      for (let parent = trayElement.parentElement; parent; parent = parent.parentElement) {
        const { contain, overflowX, overflowY } = getComputedStyle(parent);
        const contained = /paint|content|strict/.test(contain);
        const parentBox = parent.getBoundingClientRect();
        if (contained || overflowY !== 'visible')
          clippedBottom = Math.min(clippedBottom, parentBox.bottom);
        if (contained || overflowX !== 'visible')
          clippedRight = Math.min(clippedRight, parentBox.right);
      }
      const height = trayBox.height;
      (element as HTMLElement).style.display = 'none';
      const heightWithoutBadge = trayElement.getBoundingClientRect().height;
      (element as HTMLElement).style.display = '';
      return {
        right: box.right - trayBox.right,
        bottom: box.bottom - trayBox.bottom,
        clearance: Math.min(clippedBottom - box.bottom, clippedRight - box.right),
        heightChange: height - heightWithoutBadge,
      };
    });
    expect(geometry.right).toBeCloseTo(4, 0);
    expect(geometry.bottom).toBeCloseTo(4, 0);
    expect(geometry.clearance).toBeGreaterThanOrEqual(0);
    expect(geometry.heightChange).toBe(0);
  });
}

test('keeps the running tool count whole in virtualized transcripts', async ({ page }) => {
  await page.setViewportSize({ width: 486, height: 600 });
  const sessionID = 'running-tool-count';
  const now = Date.now();
  const user = (id: string, created: number): MessageEntry<UserMessage> => ({
    info: {
      id,
      sessionID,
      role: 'user',
      time: { created },
      agent: 'build',
      model: { providerID: 'openai', modelID: 'gpt-5' },
    },
    parts: [{ id: `${id}-text`, messageID: id, sessionID, type: 'text', text: 'Run the checks.' }],
  });
  const assistant = (id: string, parentID: string, created: number): AssistantMessage => ({
    id,
    sessionID,
    role: 'assistant',
    parentID,
    time: { created },
    providerID: 'openai',
    modelID: 'gpt-5',
    mode: 'build',
    agent: 'build',
    path: { cwd: '/workspace', root: '/workspace' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  });
  const messages: MessageEntry[] = [];
  for (let turn = 0; turn < 60; turn += 1) {
    const created = now - 100_000 + turn * 1_000;
    const info = assistant(`answer-${turn}`, `prompt-${turn}`, created + 100);
    messages.push(user(`prompt-${turn}`, created), {
      info: { ...info, finish: 'stop', time: { created: created + 100, completed: created + 500 } },
      parts: [
        {
          id: `${info.id}-text`,
          messageID: info.id,
          sessionID,
          type: 'text',
          text: `Finished run ${turn}.`,
        },
      ],
    });
  }
  messages.push(user('prompt-live', now - 1_000), {
    info: assistant('answer-live', 'prompt-live', now - 900),
    parts: ['typecheck', 'test', 'lint'].map((name) => ({
      id: `tool-${name}`,
      messageID: 'answer-live',
      sessionID,
      type: 'tool',
      callID: `call-${name}`,
      tool: 'bash',
      state: {
        status: 'running',
        input: { command: `npm run ${name}` },
        title: name,
        time: { start: now },
      },
    })),
  });
  await installPlaybackCapture(page, {
    session: {
      id: sessionID,
      projectID: 'test',
      directory: '/workspace',
      title: 'Running tool count',
      version: '1',
      time: { created: now - 100_000, updated: now },
    },
    initialMessages: messages,
  });
  await page.goto('/e2e/harness/index.html?scenario=session-playback');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await postWebviewMessage(page, {
    type: 'server/event',
    payload: {
      type: 'session.status',
      properties: { sessionID, status: { type: 'busy' } },
    },
  });
  const badge = page.getByRole('img', { name: '3 tools running' });
  await expect(badge).toBeVisible();

  const geometry = await badge.evaluate((element) => {
    const row = element.closest<HTMLElement>('.interactive-item-container')!;
    const list = element.closest<HTMLElement>('.interactive-list')!;
    const right = element.getBoundingClientRect().right;
    return {
      rowOverhang: right - row.getBoundingClientRect().right,
      listClearance: list.getBoundingClientRect().left + list.clientWidth - right,
      rowContainment: getComputedStyle(row).contain,
    };
  });
  expect(geometry.rowOverhang).toBeGreaterThan(0);
  expect(geometry.listClearance).toBeGreaterThanOrEqual(0);
  // Paint containment would cut the overhang off at the row edge.
  expect(geometry.rowContainment).toBe('layout style');
});
