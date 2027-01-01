import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { expect } from '@playwright/test';

async function surface(page, name) {
  let result;
  await expect
    .poll(
      async () => {
        for (const frame of page.frames()) {
          if (
            await frame
              .evaluate(
                (surfaceName) =>
                  window.__initialWebviewState?.webviewContext?.surface === surfaceName,
                name
              )
              .catch(() => false)
          ) {
            result = frame;
            return true;
          }
        }
        return false;
      },
      { timeout: 25000, message: `Find the actual Varro ${name}` }
    )
    .toBe(true);
  return result;
}

async function verifyModelCatalog(panel, edition) {
  const groups = panel.locator('.models-provider');
  await expect(groups.locator('.models-provider-name')).toHaveText(
    edition.providers.map((p) => p.name)
  );
  for (const [index, provider] of edition.providers.entries()) {
    const group = groups.nth(index);
    const enabled = provider.models.filter((model) => !model.hidden).length;
    const count = provider.catalogOnly
      ? `${provider.models.length} added`
      : `${enabled}/${provider.models.length}`;
    await expect(group.locator('.models-provider-count')).toHaveText(count);
    await expect(group.locator('.models-provider-hidden-marker')).toHaveCount(
      provider.hidden ? 1 : 0
    );
    await expect(group.getByRole('button', { name: 'Add models' })).toHaveCount(1);
    const rows = group.locator('.models-model-row');
    const expanded = !provider.hidden && enabled > 0;
    await expect(rows).toHaveCount(expanded ? provider.models.length : 0);
    if (!expanded) continue;
    for (const [rowIndex, model] of provider.models.entries()) {
      const row = rows.nth(rowIndex);
      await expect(row.getByRole('button')).toHaveAccessibleName(
        `Reorder model: ${model.displayName ?? model.name}`
      );
      await expect(row.getByRole('checkbox')).toBeChecked({ checked: !model.hidden });
      const context = model.context ?? provider.context;
      await expect(row.locator('.models-model-ctx')).toHaveText(
        context >= 1000000 ? `${(context / 1000000).toFixed(1)}M` : `${context / 1000}k`
      );
      await expect(row.locator('.models-model-renamed-marker')).toHaveCount(
        model.displayName ? 1 : 0
      );
      const routes = Object.entries(edition.routes)
        .filter(([, route]) => route === `${provider.id}/${model.id}`)
        .map(([purpose]) => purpose);
      await expect(row.locator('.models-route-tag-text')).toHaveText(routes);
      await expect(row.locator('.models-model-badges .model-capability-tag')).toHaveCount(
        (model.noVariants ? 3 : 4) + (model.audio ? 1 : 0) + (model.video ? 1 : 0)
      );
    }
  }
  await expect(panel.locator('.models-route-tag-approve.models-route-tag-overridden')).toHaveText(
    'approve'
  );
}

export async function playTour({
  edition,
  page,
  workspace,
  shot,
  still,
  checkNarrowWidth,
  runCommand,
}) {
  // Overlap pointer travel with the preceding pause.
  const hold = (ms) => wait(Math.max(0, ms - edition.cursorMs));
  let view = await surface(page, 'sidebar');
  // The side panel stays available after the main chat moves to an editor.
  const sidebarView = view;
  const composer = () => view.getByRole('textbox', { name: 'Message composer' }).first();
  const followup = () => view.getByRole('button', { name: edition.followup.title, exact: true });
  const modelName = ({ providerID, modelID }) =>
    edition.providers.find((p) => p.id === providerID).models.find((m) => m.id === modelID).name;
  const opening = modelName(edition.openingModel);
  const release = modelName(edition.releaseModel);
  const picker = view.locator('.model-picker-btn');
  const panel = view.locator('.models-panel');
  const session = view.locator('.session-item').filter({ hasText: edition.title });
  // Widen or restore the sidebar with its own title button, so the viewer sees
  // what changes the layout.
  async function setWide(wide) {
    // VS Code renders this toggle action as a checkbox, so match its label.
    const label = wide ? 'Maximize Secondary Side Bar' : 'Restore Secondary Side Bar';
    await page.locator(`.part.auxiliarybar [aria-label^="${label}"]`).first().click();
    const width = expect.poll(() => view.evaluate(() => innerWidth));
    if (wide) await width.toBeGreaterThan(edition.sidebarMaxWidthPx + 300);
    else {
      await width.toBeLessThanOrEqual(edition.sidebarMaxWidthPx);
      await checkNarrowWidth();
    }
  }
  // Click the composer's last line just past its inline chips: clear of popups
  // anchored on the right, and of chips, which open their source when clicked.
  async function clickComposerInput() {
    const box = await composer().boundingBox();
    const x = await composer().evaluate((editor) => {
      const left = editor.getBoundingClientRect().left;
      const ends = [...editor.querySelectorAll('[contenteditable="false"]')].map(
        (chip) => chip.getBoundingClientRect().right - left
      );
      return Math.max(8, ...ends) + 16;
    });
    await composer().click({ position: { x, y: box.height - 10 } });
  }
  // Hides the transcript in stills, so popups show over a plain background and
  // their rounded corners pick up no stray pixels.
  const hideTranscript = '.interactive-list-shell { visibility: hidden !important; }';
  // Paste the Browser Bridge access panel as an image attachment.
  async function pasteImage() {
    const bytes = await readFile(path.join(workspace, '.demo/browser-bridge.png'));
    await composer().evaluate((editor, image) => {
      const transfer = new DataTransfer();
      transfer.items.add(
        new File([Uint8Array.from(atob(image), (c) => c.charCodeAt(0))], 'browser-bridge.png', {
          type: 'image/png',
        })
      );
      editor.dispatchEvent(
        new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer })
      );
    }, bytes.toString('base64'));
    await expect(
      view
        .locator('.inline-chip, .chat-attachment-chip')
        .filter({ hasText: /image|browser-bridge/i })
        .first()
    ).toBeVisible();
  }
  // Types a short mention prefix like a user would, lets the lookup list show
  // its matches, then accepts the highlighted match or clicks the right one.
  async function mention(before, query, title, chip) {
    await composer().press('End');
    await page.keyboard.type(`${before}${query}`, { delay: 45 });
    const option = view.locator('.composer-completion-item').filter({ hasText: title }).first();
    await option.waitFor();
    await hold(900);
    if ((await option.getAttribute('class')).split(' ').includes('selected'))
      await pressKey(composer(), 'Enter', '⏎ Enter');
    else await option.click();
    await expect(composer().locator(`[data-chip-type="${chip}"]`)).toBeVisible();
  }
  // Caption meaningful key presses such as Enter and Esc. Plain typing is
  // self-explanatory and stays uncaptioned.
  async function pressKey(target, key, label) {
    // VS Code enforces Trusted Types, which rejects Playwright's HTML overlays,
    // so build the keycap with DOM calls. It shows during the pointer delay
    // before the key acts and fades shortly after.
    await page.evaluate(
      ({ text, right }) => {
        const keycap = document.createElement('div');
        keycap.textContent = text;
        Object.assign(keycap.style, {
          position: 'fixed',
          right: `${right}px`,
          bottom: '150px',
          transform: 'translateX(50%)',
          zIndex: '2147483647',
          padding: '6px 14px',
          border: '1px solid rgba(255, 255, 255, 0.45)',
          borderRadius: '8px',
          background: 'rgba(24, 24, 24, 0.92)',
          color: '#fff',
          font: '600 16px -apple-system, BlinkMacSystemFont, sans-serif',
          boxShadow: '0 6px 18px rgba(0, 0, 0, 0.45)',
          pointerEvents: 'none',
        });
        document.body.append(keycap);
        setTimeout(() => keycap.remove(), 1200);
      },
      { text: label, right: edition.sidebarMaxWidthPx / 2 }
    );
    await target.press(key);
  }
  // A fresh profile may open the new-session composer rather than Recent.
  if (!(await session.isVisible())) {
    const back = view.getByLabel('Back to sessions');
    await Promise.race([session.waitFor(), back.waitFor()]);
    if (!(await session.isVisible())) await back.click();
  }
  await session.click();
  await expect(view.locator('.chat-header-title-text').first()).toHaveText(edition.title);
  await expect(view.locator('.chat-turn-user').first()).toContainText(edition.openingQuestion);
  await expect(view.locator('.chat-turn-assistant').first().locator('p').first()).toBeInViewport();
  const mode = view.locator('.permission-mode-button');
  await expect(mode).toHaveAttribute('data-permission-mode', 'auto');
  await expect(picker).toContainText(opening);
  await shot('configure-models', 2.4, async () => {
    await picker.click();
    const manage = view.getByRole('button', { name: 'Manage models' });
    await manage.hover();
    await hold(900);
    await manage.click();
    await expect(panel.getByRole('checkbox', { name: /Auto-approve decisions/ })).toBeChecked();
    await expect(panel.getByRole('button', { name: 'TypeSafe Jev' })).toBeInViewport();
    await verifyModelCatalog(panel, edition);
    // Show the per-model routing menu rather than resting on a badge tooltip.
    await hold(800);
    await panel.locator('.models-model-row').filter({ hasText: opening }).first().click({
      button: 'right',
    });
    const menu = view.locator('.models-context-menu').first();
    await expect(menu).toBeVisible();
    await hold(edition.readPauseMs + 600);
    await pressKey(page.keyboard, 'Escape', 'Esc');
    await expect(menu).toBeHidden();
    // The Escape that closes the menu currently also leaves the panel. Press
    // again only if it stayed, so a second Escape never leaves the chat too.
    await wait(400);
    if (await panel.isVisible()) {
      await hold(500);
      await pressKey(page.keyboard, 'Escape', 'Esc');
    }
    await expect(panel).toBeHidden();
  });
  await expect(picker).toContainText(opening);
  await shot('02-ask-about-the-tab', 2.4, async () => {
    const activeFile = view
      .locator('.chat-attachment-chip')
      .filter({ hasText: 'browser.md' })
      .first();
    await activeFile.hover();
    await hold(edition.readPauseMs);
    await composer().pressSequentially(edition.prompt, { delay: 0 });
    await pasteImage();
    await hold(edition.readPauseMs);
  });
  await shot('03-watch-the-fix', 2.2, async () => {
    await pressKey(composer(), 'Enter', '⏎ Enter');
    await expect(view.locator('.tool-invocation-task').first()).toBeVisible();
    const badge = view.locator('.tool-invocation-task .tool-invocation-agent').first();
    await expect(badge).toBeInViewport();
    const offsets = await badge.evaluate((element) => {
      const center = (box) => box.top + box.height / 2;
      const textCenter = (selector, container) => {
        const range = document.createRange();
        range.selectNodeContents(container.querySelector(selector));
        return center(range.getBoundingClientRect());
      };
      const row = center(element.closest('button').getBoundingClientRect());
      const title = textCenter('.tool-invocation-title-text', element.parentElement);
      const name = textCenter('.tool-invocation-agent-name', element);
      const icon = center(
        element.querySelector('.tool-invocation-agent-icon').getBoundingClientRect()
      );
      return [title - name, row - name, row - icon];
    });
    for (const offset of offsets) expect(Math.abs(offset)).toBeLessThanOrEqual(1);
    // Watch the rest of the turn stream in the full window, then go back.
    await setWide(true);
    await expect(view.getByRole('cell', { name: 'My open tab', exact: true })).toBeVisible({
      timeout: 12000,
    });
    await expect(view.locator('[data-local-image] img')).toBeVisible();
    await followup().waitFor({ timeout: 12000 });
    await expect(view.locator('.latest-user-message-sticky-overlay').first()).toBeInViewport();
    await hold(edition.readPauseMs);
    await setWide(false);
  });
  await shot('04-one-click-follow-up', 2, async () => {
    // Turn off the auto-attached guide so later turns go without it.
    const guide = view
      .locator('.chat-attachment-chip')
      .filter({ has: view.getByRole('button', { name: 'Keep browser.md attached' }) });
    await guide.click();
    await expect(guide).toHaveAttribute('aria-pressed', 'false');
    await hold(edition.readPauseMs);
    await followup().hover();
    await hold(1200);
    await followup().click();
    await view.getByText(edition.followupReply, { exact: true }).last().waitFor();
    await hold(edition.readPauseMs);
  });
  await shot('06-provider-limits', 1.6, async () => {
    await view.locator('.toolbar-limit-chip').click();
    const popup = view.locator('.provider-limit-popup');
    await popup.waitFor();
    // Frame the popup with the whole composer beside it, inside the panel, and
    // hide the transcript behind it so only the popup and composer show.
    const [panelBox, popupBox] = await Promise.all(
      [view.locator('body'), popup].map((target) => target.boundingBox())
    );
    const top = popupBox.y - 12;
    await still('limits', {
      clip: {
        x: panelBox.x,
        y: top,
        width: panelBox.width,
        height: panelBox.y + panelBox.height - top,
      },
      style: hideTranscript,
    });
    await hold(1600);
    // Dismiss by clicking into the composer, where the pointer goes next.
    await clickComposerInput();
    await expect(popup).toBeHidden();
  });
  await shot('switch-to-astra', 1.6, async () => {
    await picker.click();
    const option = view.getByRole('button', { name: release, exact: true });
    await option.hover();
    await hold(edition.readPauseMs);
    await option.click();
    await expect(picker).toContainText(release);
    const level = view.getByLabel('Thinking level');
    if ((await level.innerText()) !== 'High') {
      await level.click();
      await view.getByRole('button', { name: 'High', exact: true }).click();
    }
    await expect(level).toHaveText('High');
    await hold(edition.readPauseMs);
  });
  await shot('compose-with-context', 2.4, async () => {
    await composer().click();
    await mention('Ask ', '@rev', 'review', 'mention-agent');
    await mention(' to draft a ', '$rel', 'release-note', 'mention-skill');
    await mention(' ', '@brow', 'docs/browser.md', 'mention-file');
    await mention(' ', '&Brow', 'Browser quickstart notes', 'mention-session');
    await hold(edition.readPauseMs);
  });
  // Clear drafts between shots so nothing the viewer just saw vanishes on camera.
  await composer().fill('');
  await shot('annotate-an-answer', 2.2, async () => {
    const paragraph = view
      .locator('.chat-turn-assistant p')
      .filter({ hasText: edition.followupReply })
      .last();
    await paragraph.scrollIntoViewIfNeeded();
    const sentence = edition.followupReply.split('. ')[0] + '.';
    const points = await paragraph.evaluate((element, length) => {
      const range = document.createRange();
      range.setStart(element.firstChild, 0);
      range.setEnd(element.firstChild, length);
      const rects = [...range.getClientRects()];
      const first = rects[0],
        last = rects.at(-1),
        box = element.getBoundingClientRect();
      return {
        x1: first.left - box.left,
        y1: first.top + first.height / 2 - box.top,
        x2: last.right - box.left,
        y2: last.top + last.height / 2 - box.top,
      };
    }, sentence.length);
    const box = await paragraph.boundingBox();
    await page.mouse.move(box.x + points.x1, box.y + points.y1);
    await page.mouse.down();
    // One stepped move: the pointer overlay waits before every input action.
    await page.mouse.move(box.x + points.x2, box.y + points.y2, { steps: 8 });
    await page.mouse.up();
    expect(await view.evaluate(() => getSelection().toString())).toBe(sentence);
    await hold(edition.selectionPauseMs);
    // Open the menu where the drag ended, so the pointer does not travel back.
    await paragraph.click({ button: 'right', position: { x: points.x2 - 6, y: points.y2 } });
    const annotate = view.getByRole('menuitem', { name: 'Annotate', exact: true });
    await annotate.hover();
    await hold(400);
    await annotate.click();
    const dialog = view.getByRole('dialog', { name: 'Annotate selected text' });
    await dialog
      .getByLabel('Annotation', { exact: true })
      .pressSequentially('Keep this example in the docs.', { delay: 18 });
    await hold(edition.readPauseMs);
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(composer()).toContainText('Keep this example in the docs.');
    await hold(edition.readPauseMs);
  });
  await shot('05-context-window', 1.6, async () => {
    await view.getByLabel(/Context usage/).click();
    const popup = view.getByText('Context Window', { exact: true });
    await popup.waitFor();
    await still('context', { locator: view.locator('.context-popup'), style: hideTranscript });
    await hold(1600);
    // Dismiss by clicking into the composer, where the pointer goes next.
    await clickComposerInput();
    await expect(popup).toBeHidden();
  });
  await shot('approvals-and-survey', 2.4, async () => {
    // Send the release request with the saved annotation, so it never vanishes.
    await composer().evaluate((editor) => {
      editor.focus();
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    });
    await page.keyboard.type(edition.releasePrompt);
    await expect(composer()).toContainText('Keep this example in the docs.');
    await pressKey(composer(), 'Enter', '⏎ Enter');
    await expect(view.locator('.chat-turn-user').last()).toContainText(edition.releasePrompt);
    const allow = view.getByRole('button', { name: 'Allow once', exact: true });
    await allow.waitFor();
    await hold(edition.readPauseMs);
    await allow.click();
    await view
      .getByText(/Read the updated browser guide/)
      .last()
      .waitFor();
    const choice = view.getByRole('radio', { name: /New users/ });
    await choice.waitFor();
    await hold(edition.readPauseMs);
    await choice.click();
    await hold(edition.readPauseMs);
    await view.getByRole('button', { name: 'Submit' }).click();
    await view.getByText(edition.releaseReply, { exact: true }).last().waitFor();
    await hold(edition.readPauseMs);
  });
  await shot('full-access', 1.8, async () => {
    await expect(mode).toHaveAttribute('data-permission-mode', 'auto');
    await mode.click();
    await still('permissions', {
      locator: view.locator('.permission-mode-popover'),
      style: hideTranscript,
    });
    const full = view.locator('[data-permission-mode-option="full"]');
    await full.hover();
    await hold(edition.readPauseMs);
    await full.click();
    await expect(mode).toHaveAttribute('data-permission-mode', 'full');
    await hold(edition.readPauseMs);
    await composer().pressSequentially(edition.savePrompt, { delay: 18 });
    await hold(1200);
    await pressKey(composer(), 'Enter', '⏎ Enter');
  });
  await shot('collapse-the-todos', 1.8, async () => {
    const toggle = view.locator('.todo-block-header');
    await toggle.waitFor();
    if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
    await expect(view.locator('.todo-block-list')).toContainText('Save the release note');
    await hold(edition.readPauseMs);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toContainText('Save the release note');
    await hold(edition.readPauseMs);
  });
  await shot('queue-and-steer', 2.4, async () => {
    const queue = view.getByRole('list', { name: 'Queued messages' });
    for (const text of [edition.queuedPrompt, edition.steerPrompt]) {
      await composer().pressSequentially(text, { delay: 18 });
      if (text === edition.queuedPrompt) {
        // Show the busy send options once, then pick the same Queue default.
        await view.getByRole('button', { name: 'More send options' }).click();
        const queueOption = view.locator('.busy-menu').getByRole('button', { name: /^Queue/ });
        await queueOption.hover();
        await hold(edition.readPauseMs);
        await queueOption.click();
      } else {
        await expect(view.getByLabel('Add to queue (Enter)')).toBeVisible();
        await pressKey(composer(), 'Enter', '⏎ Enter');
      }
      await expect(queue).toContainText(text);
      await hold(1000);
    }
    const item = queue.getByRole('listitem').filter({ hasText: edition.steerPrompt });
    await item.hover();
    const steer = item.getByRole('button', { name: 'Send as Steer' });
    await steer.hover();
    await hold(edition.readPauseMs);
    await steer.click();
    await expect(item).toHaveCount(0);
    await expect(view.getByText(edition.steerPrompt, { exact: true }).last()).toBeVisible();
    await expect(view.locator('.chat-turn-assistant').last()).toContainText('Two files changed');
    await expect(queue.getByRole('listitem')).toHaveCount(0);
    const note = await readFile(path.join(workspace, 'RELEASE-NOTE.md'), 'utf8');
    expect(note).toBe(`# Browser choice\n\n${edition.releaseReply}\n`);
    await hold(edition.readPauseMs);
  });
  await shot('07-room-to-review', 1.4, async () => {
    // Stay narrow: the wide layout is shown once, on the first answer. F7 only
    // turns file diffs on, so repeat it if a key press is dropped.
    const diff = view.locator('.diff-view-file').first();
    await expect(async () => {
      await page.keyboard.press('F7');
      await expect(diff).toBeAttached({ timeout: 1000 });
    }).toPass();
    // The guide edit belongs to the first prompt after the seeded exchange.
    await diff.scrollIntoViewIfNeeded();
    await expect(diff).toBeInViewport();
    await hold(1200);
  });
  await shot('08-sessions', 2, async () => {
    await view.getByLabel('Back to sessions').click();
    await view.locator('.session-item').filter({ hasText: 'Check worker capabilities' }).waitFor();
    // Show a row's hover state, which adds its model details.
    await view.locator('.session-item').filter({ hasText: edition.richTitle }).hover();
    await wait(300);
    await expect(view.getByText(/Unsupported demo request/)).toHaveCount(0);
    const list = await view.locator('body').boundingBox();
    await still('sessions', { clip: { ...list, height: 386 } });
    await hold(1700);
    await session.click({ button: 'right' });
    await hold(1200);
    await view.getByText('Open in Editor', { exact: true }).click();
    view = await surface(page, 'editor');
    await expect(view.locator('.chat-turn-assistant').last()).toContainText('Two files changed');
    await hold(edition.readPauseMs);
  });
  await shot('rich-answers', 1.6, async () => {
    // With the main chat in an editor, the side panel opens another session
    // whose answer renders a Mermaid diagram and math.
    await sidebarView.locator('.session-item').filter({ hasText: edition.richTitle }).click();
    await expect(sidebarView.locator('.mermaid-diagram svg').first()).toBeVisible({
      timeout: 12000,
    });
    await expect(sidebarView.locator('.katex-display').first()).toBeVisible();
    await hold(edition.readPauseMs + 1200);
  });
  // Give the report table the full window. The commit shot does not need the sidebar.
  const sidebar = page.locator('.part.auxiliarybar');
  await page.keyboard.press('F8');
  await expect(sidebar).toBeHidden();
  await shot('09-usage-report', 1.4, async () => {
    await runCommand('Varro: Usage Stats');
    await expect
      .poll(
        async () => {
          for (const frame of page.frames())
            if (
              await frame
                .locator('h1')
                .filter({ hasText: /usage/i })
                .isVisible()
                .catch(() => false)
            )
              return true;
          return false;
        },
        { timeout: 12000 }
      )
      .toBe(true);
    await hold(2000);
  });
  await shot('10-draft-the-commit', 1.4, async () => {
    await page.keyboard.press('F10');
    const wand = page.getByRole('button', { name: /Varro: Generate Commit Message/i });
    await wand.waitFor();
    await wand.hover();
    await hold(edition.readPauseMs);
    await wand.click();
    await page
      .locator('.scm-view')
      .getByText(edition.commitSubject, { exact: true })
      .first()
      .hover();
    await hold(2600);
  });

  // README stills that need a taller window or content outside the story.
  await page.keyboard.press('F8');
  await expect(page.locator('.part.auxiliarybar')).toBeVisible();
  view = sidebarView;
  // The whole model catalog: grow the window by whatever the list overflows.
  await picker.click();
  await view.getByRole('button', { name: 'Manage models' }).click();
  await expect(panel).toBeVisible();
  const overflow = await panel.evaluate((element) => {
    const scroller = [element, ...element.querySelectorAll('*')].find(
      (node) =>
        node.scrollHeight > node.clientHeight + 1 &&
        /auto|scroll/.test(getComputedStyle(node).overflowY)
    );
    return scroller ? scroller.scrollHeight - scroller.clientHeight : 0;
  });
  await still('providers', {
    height: edition.window.height + overflow + 24,
    // Start at the webview edge, clear of the workbench focus border.
    measure: async () => {
      const [body, models] = await Promise.all(
        [view.locator('body'), panel].map((target) => target.boundingBox())
      );
      return { x: body.x, y: models.y, width: body.width, height: models.height };
    },
  });
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  // A finished session that shows many chat features at once, with a draft
  // that mixes text, an image and inline context.
  await writeFile(path.join(workspace, '.demo/features-session'), '');
  await view.getByLabel('Back to sessions').click();
  await view.locator('.session-item').filter({ hasText: 'OpenCode Features Test' }).click();
  await expect(view.locator('.chat-turn-assistant').last()).toContainText(
    'Verified no diff remains.'
  );
  await composer().click();
  await page.keyboard.type('You can queue messages. ');
  await pasteImage();
  await mention(' ', '&Brow', 'Browser quickstart notes', 'mention-session');
  // Accepting a mention adds a space. Remove it so the punctuation follows the title.
  await composer().press('Backspace');
  await mention('; reference context easily ', '@comp', 'compose.yaml', 'mention-file');
  const thumbnails = view.locator('.user-message-image-tile .chat-image-img');
  await still('chat', {
    locator: view.locator('body'),
    height: edition.window.height + 340,
    prepare: async () => {
      await expect(thumbnails).toHaveCount(2);
      await expect
        .poll(() =>
          thumbnails.evaluateAll((images) =>
            images.every(
              (image) =>
                // Deferred thumbnails show an SVG placeholder first.
                !image.src.startsWith('data:image/svg+xml') &&
                image.complete &&
                image.naturalWidth > 0
            )
          )
        )
        .toBe(true);
    },
  });
}
