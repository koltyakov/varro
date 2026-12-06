import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as hold } from 'node:timers/promises';
import { expect } from '@playwright/test';
import edition from './edition.json' with { type: 'json' };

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

async function verifyModelCatalog(panel) {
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
        model.noVariants ? 3 : 4
      );
    }
  }
  await expect(panel.locator('.models-route-tag-approve.models-route-tag-overridden')).toHaveText(
    'approve'
  );
}

export async function playTour({ page, workspace, shot, checkNarrowWidth, runCommand }) {
  let view = await surface(page, 'sidebar');
  const composer = () => view.getByRole('textbox', { name: 'Message composer' }).first();
  const followup = () => view.getByRole('button', { name: edition.followup.title, exact: true });
  const model = edition.providers
    .find((p) => p.id === edition.selected.providerID)
    .models.find((m) => m.id === edition.selected.modelID);
  const picker = view.locator('.model-picker-btn');
  const panel = view.locator('.models-panel');
  const session = view.locator('.session-item').filter({ hasText: edition.title });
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
  const initialMode = view.locator('.permission-mode-button');
  await initialMode.click();
  await view.locator('[data-permission-mode-option="auto"]').click();
  await expect(initialMode).toHaveAttribute('data-permission-mode', 'auto');
  await shot('configure-models', true, async () => {
    await picker.click();
    const manage = view.getByRole('button', { name: 'Manage models' });
    await manage.hover();
    await hold(900);
    await manage.click();
    await expect(panel.getByRole('checkbox', { name: /Auto-approve decisions/ })).toBeChecked();
    await expect(panel.getByRole('button', { name: 'TypeSafe Jev' })).toBeInViewport();
    await verifyModelCatalog(panel);
    await hold(3400);
    const lastProvider = panel.locator('.models-provider-header').last();
    await lastProvider.scrollIntoViewIfNeeded();
    await expect(lastProvider).toBeInViewport({ ratio: 1 });
    await hold(edition.readPauseMs);
    await panel.getByRole('button', { name: 'Back', exact: true }).click();
  });
  await shot('01-pick-a-model', true, async () => {
    await hold(600);
    await picker.click();
    await view.getByLabel('Search models').waitFor();
    for (const provider of edition.providers) {
      const items = view.locator(`.model-picker-item[data-provider-id="${provider.id}"]`);
      const ids = await items.evaluateAll((buttons) => buttons.map((b) => b.dataset.modelId));
      const visible = provider.models.filter((entry) => !provider.hidden && !entry.hidden);
      expect(new Set(ids)).toEqual(new Set(visible.map((entry) => entry.id)));
    }
    await hold(edition.readPauseMs);
    await view
      .locator(
        `.model-picker-item[data-provider-id="${edition.selected.providerID}"][data-model-id="${model.id}"]`
      )
      .first()
      .click();
    await expect(picker).toContainText(model.name);
    await hold(edition.readPauseMs);
  });
  await shot('02-ask-about-the-tab', true, async () => {
    const activeFile = view
      .locator('.chat-attachment-chip')
      .filter({ hasText: 'browser.md' })
      .first();
    await activeFile.hover();
    await hold(edition.readPauseMs);
    await composer().pressSequentially(edition.prompt, { delay: 23 });
    const bytes = await readFile(
      path.resolve(workspace, '../browser-bridge/packages/extension/assets/icon-128.png')
    );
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
    await hold(edition.readPauseMs);
  });
  await shot('connected-mcps', true, async () => {
    const count = view.getByRole('button', { name: '2 of 4 MCPs enabled' });
    await count.click();
    for (const name of ['browser-bridge', 'control']) {
      const row = view.locator('.mcp-picker-server-line').filter({ hasText: name });
      await expect(row.getByRole('button')).toHaveAttribute('aria-pressed', 'true');
      await expect(row.locator('.status-connected .mcp-status-dot')).toBeInViewport();
    }
    await expect(view.locator('.mcp-status-tag.status-disabled')).toHaveCount(2);
    await hold(3000);
    await count.click();
    await hold(700);
  });
  await shot('03-watch-the-fix', true, async () => {
    await view.getByLabel('Send (Enter)').click();
    await expect(view.locator('.tool-invocation-task').first()).toBeVisible();
    const badge = view.locator('.tool-invocation-task .tool-invocation-agent').first();
    await expect(badge).toBeInViewport();
    const offsets = await badge.evaluate((element) => {
      const center = (box) => box.top + box.height / 2;
      const textCenter = (container) => {
        const node = [...container.childNodes].find(
          (child) => child.nodeType === Node.TEXT_NODE && child.textContent.trim()
        );
        const range = document.createRange();
        range.selectNodeContents(node);
        return center(range.getBoundingClientRect());
      };
      const row = center(element.closest('button').getBoundingClientRect());
      const title = textCenter(element.parentElement);
      const name = textCenter(element);
      const icon = center(
        element.querySelector('.tool-invocation-agent-icon').getBoundingClientRect()
      );
      return [title - name, row - name, row - icon];
    });
    for (const offset of offsets) expect(Math.abs(offset)).toBeLessThanOrEqual(1);
    await expect(view.getByRole('cell', { name: 'My open tab', exact: true })).toBeVisible({
      timeout: 12000,
    });
    await expect(view.locator('[data-local-image] img')).toBeVisible();
    await followup().waitFor({ timeout: 12000 });
    await expect(view.locator('.latest-user-message-sticky-overlay').first()).toBeInViewport();
    await hold(edition.readPauseMs);
  });
  await shot('04-one-click-follow-up', true, async () => {
    await followup().hover();
    await hold(1200);
    await followup().click();
    await view.getByText(edition.followupReply, { exact: true }).last().waitFor();
    await hold(edition.readPauseMs);
  });
  await shot('compose-with-context', false, async () => {
    await composer().pressSequentially('Ask @review to draft a $[release-note] ', { delay: 45 });
    await expect(composer().locator('[data-chip-type="mention-agent"]')).toBeVisible();
    await expect(composer().locator('[data-chip-type="mention-skill"]')).toBeVisible();
    for (const [query, title, chip] of [
      ['@docs/browser', 'docs/browser.md', 'mention-file'],
      ['&Browser', 'Browser quickstart notes', 'mention-session'],
    ]) {
      await composer().press('End');
      await page.keyboard.type(` ${query}`, { delay: 45 });
      const option = view.locator('.composer-completion-item').filter({ hasText: title }).first();
      await option.waitFor();
      await hold(1200);
      await option.click();
      await expect(composer().locator(`[data-chip-type="${chip}"]`)).toBeVisible();
    }
    await hold(edition.readPauseMs);
    await composer().fill('');
  });
  await shot('annotate-an-answer', false, async () => {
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
    for (let step = 1; step <= 20; step++) {
      await page.mouse.move(
        box.x + points.x1 + ((points.x2 - points.x1) * step) / 20,
        box.y + points.y1 + ((points.y2 - points.y1) * step) / 20
      );
      await hold(35);
    }
    await page.mouse.up();
    expect(await view.evaluate(() => getSelection().toString())).toBe(sentence);
    await hold(edition.selectionPauseMs);
    await paragraph.click({ button: 'right', position: { x: points.x1 + 6, y: points.y1 } });
    const annotate = view.getByRole('menuitem', { name: 'Annotate', exact: true });
    await annotate.hover();
    await hold(1300);
    await annotate.click();
    const dialog = view.getByRole('dialog', { name: 'Annotate selected text' });
    await dialog
      .getByLabel('Annotation', { exact: true })
      .pressSequentially('Keep this example in the docs.', { delay: 38 });
    await hold(edition.readPauseMs);
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(composer()).toContainText('Keep this example in the docs.');
    await hold(edition.readPauseMs);
    await composer().fill('');
  });
  await shot('05-context-window', false, async () => {
    await view.getByLabel(/Context usage/).click();
    await view.getByText('Context Window', { exact: true }).waitFor();
    await hold(1600);
    await view.getByLabel(/Context usage/).click();
  });
  await shot('approvals-and-survey', false, async () => {
    await view.locator('.permission-mode-button').click();
    await hold(1200);
    await view.locator('[data-permission-mode-option="auto"]').click();
    await composer().fill(edition.releasePrompt);
    await composer().press('Enter');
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
  await shot('full-access', false, async () => {
    const mode = view.locator('.permission-mode-button');
    await mode.click();
    const full = view.getByText('Full access', { exact: true }).last();
    await full.hover();
    await hold(edition.readPauseMs);
    await full.click();
    await expect(mode).toHaveAccessibleName('Full access permissions');
    await composer().pressSequentially(edition.savePrompt, { delay: 38 });
    await hold(1200);
    await composer().press('Enter');
  });
  await shot('collapse-the-todos', false, async () => {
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
  await shot('queue-and-steer', false, async () => {
    const queue = view.getByRole('list', { name: 'Queued messages' });
    for (const text of [edition.queuedPrompt, edition.steerPrompt]) {
      await composer().pressSequentially(text, { delay: 36 });
      await view.getByLabel('Add to queue (Enter)').click();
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
  await shot('06-provider-limits', false, async () => {
    await view.locator('.toolbar-limit-chip').click();
    await view.locator('.provider-limit-popup').waitFor();
    await hold(1600);
    await view.locator('.toolbar-limit-chip').click();
  });
  await shot('07-room-to-review', false, async () => {
    await page.keyboard.press('F6');
    await expect.poll(() => view.evaluate(() => innerWidth)).toBeGreaterThan(1000);
    await page.keyboard.press('F7');
    // The guide edit belongs to the first prompt after the seeded exchange.
    await view.locator('.turn-navigation-marker').nth(1).click();
    const diff = view.locator('.diff-view-file').first();
    await diff.scrollIntoViewIfNeeded();
    await expect(diff).toBeInViewport();
    await hold(1200);
    await page.keyboard.press('F6');
    await expect
      .poll(() => view.evaluate(() => innerWidth))
      .toBeLessThanOrEqual(edition.sidebarMaxWidthPx);
    await checkNarrowWidth();
  });
  await shot('08-sessions', false, async () => {
    await view.getByLabel('Back to sessions').click();
    await view.locator('.session-item').filter({ hasText: 'Check worker capabilities' }).waitFor();
    await hold(1700);
    await session.click({ button: 'right' });
    await hold(1200);
    await view.getByText('Open in Editor', { exact: true }).click();
    view = await surface(page, 'editor');
    await expect(view.locator('.chat-turn-assistant').last()).toContainText('Two files changed');
    await hold(edition.readPauseMs);
  });
  await shot('09-usage-report', false, async () => {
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
  await shot('10-draft-the-commit', false, async () => {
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
}
