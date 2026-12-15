/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: This E2E callback invokes the provider hook installed by the controlled harness fixture. */
import { expect, test } from '@playwright/test';
import type { ServerEvent, WebviewMessage } from '../../src/shared/protocol';

import { installPlaybackCapture, postWebviewMessage } from './helpers';
import { appendDeltaToRapidStreaming } from './scroll-helpers';

for (const ending of ['activity', 'prompt'] as const) {
  test(`keeps quota reset controls one transcript gap below the last ${ending}`, async ({
    page,
  }) => {
    const sessionId = 'session-quota-reset';
    const directory = '/workspace/varro';
    const model = { providerID: 'copilot', modelID: 'gpt-5-mini' };
    // Local noon keeps the one-hour reset on the same day, so the copy has no date prefix.
    const now = new Date(2026, 0, 15, 12).getTime();
    const assistant = {
      parentID: 'prompt',
      sessionID: sessionId,
      role: 'assistant' as const,
      ...model,
      agent: 'build',
      mode: 'build',
      time: { created: now },
      path: { cwd: directory, root: directory },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    await page.clock.install({ time: now });
    await installPlaybackCapture(page, {
      session: {
        id: sessionId,
        directory,
        projectID: 'test',
        title: 'Quota reset',
        version: '1',
        time: { created: now, updated: now },
      },
      status: { type: 'busy' },
      initialMessages: [
        {
          info: {
            id: 'prompt',
            sessionID: sessionId,
            role: 'user',
            model,
            agent: 'build',
            time: { created: now },
          },
          parts: [
            {
              id: 'text',
              sessionID: sessionId,
              messageID: 'prompt',
              type: 'text',
              text: 'Continue',
            },
          ],
        },
        ...(ending === 'activity'
          ? [
              {
                info: {
                  ...assistant,
                  id: 'work',
                  finish: 'tool-calls',
                  time: { created: now, completed: now },
                },
                parts: [
                  {
                    id: 'thought',
                    sessionID: sessionId,
                    messageID: 'work',
                    type: 'reasoning',
                    text: 'Check the migration tests.',
                    time: { start: now, end: now },
                  },
                ],
              },
            ]
          : []),
      ],
    });
    await page.goto('/e2e/harness/index.html?scenario=session-playback');
    const log = page.getByRole('log');
    const footer = log.getByRole('region', { name: 'Quota reset' });
    await expect(log.locator('.interactive-loading-row')).toBeAttached();
    await page.evaluate(
      (info) => {
        const harness = (
          window as Window & { __varroE2E?: { replayServerEvent(event: ServerEvent): void } }
        ).__varroE2E;
        if (!harness) throw new Error('Missing E2E harness');
        harness.replayServerEvent({ type: 'message.updated', properties: { info } });
        harness.replayServerEvent({
          type: 'session.status',
          properties: { sessionID: info.sessionID, status: { type: 'idle' } },
        });
      },
      {
        ...assistant,
        id: 'failed',
        error: {
          name: 'APIError',
          data: { statusCode: 429, message: "You've hit your 5-hour limit. Retry in 45s." },
        },
      }
    );
    await expect(log.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
    await postWebviewMessage(page, { type: 'quota-continuations/sync', payload: [] });
    await expect(footer).toHaveCount(0);

    const resetAt = now + 3_600_000;
    await postWebviewMessage(page, {
      type: 'provider-limit/updated',
      payload: {
        directory,
        status: {
          ...model,
          status: 'available',
          source: 'provider',
          checkedAt: await page.evaluate(() => Date.now()),
          windows: [
            {
              id: 'five_hour',
              label: '5-hour limit',
              unit: 'messages',
              remaining: 0,
              limit: 100,
              resetAt,
            },
          ],
        },
      },
    });
    const schedule = footer.getByRole('button', { name: 'Continue after reset' });
    await expect(schedule).toBeVisible();
    const lastBlock = log
      .locator(ending === 'activity' ? '.assistant-activity-summary' : '.user-message-card')
      .last();
    await expect(lastBlock).toBeVisible();
    const bottom = await lastBlock.evaluate((el) => el.getBoundingClientRect().bottom);
    const gap = (await footer.evaluate((el) => el.getBoundingClientRect().top)) - bottom;
    expect(gap).toBeGreaterThanOrEqual(10);
    expect(gap).toBeLessThanOrEqual(14);
    await expect(log.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
    await expect(page.locator('.interactive-input-part .chat-usage-limit-banner')).toHaveCount(0);
    await postWebviewMessage(page, {
      type: 'provider-limit/updated',
      payload: {
        directory,
        status: {
          ...model,
          status: 'error',
          source: 'provider',
          checkedAt: now + 20_000,
          note: 'Offline',
        },
      },
    });
    await page.clock.fastForward(20_000);
    await expect(schedule).toBeVisible();
    await expect(footer.locator('.chat-usage-limit-copy')).toHaveText(/^5-hour limit resets at /);
    await expect(footer.locator('details')).toHaveCount(0);
    const alternatives = footer.locator('.chat-usage-limit-alternatives button');
    for (const viewportWidth of [880, 480, 320, 240]) {
      await page.setViewportSize({ width: viewportWidth, height: 640 });
      await expect(footer.getByRole('button', { name: 'Try again' })).toBeInViewport();
      const [switchButton, retryButton] = await alternatives.evaluateAll((buttons) =>
        buttons.map((button) => {
          const { width, y } = button.getBoundingClientRect();
          return { width, y };
        })
      );
      expect(switchButton!.width).toBeCloseTo(retryButton!.width, 0);
      if (viewportWidth >= 320) expect(switchButton!.y).toBe(retryButton!.y);
    }

    await postWebviewMessage(page, {
      type: 'quota-continuations/sync',
      payload: [{ sessionId, messageId: 'failed', model, agent: 'build', directory, resetAt }],
    });
    await expect(footer.getByRole('button', { name: 'Cancel' })).toBeVisible();
  });
}

test('scheduling and canceling a quota reset keep a long transcript in place', async ({ page }) => {
  const now = Date.now();
  const sessionID = 'quota-scroll';
  const directory = '/workspace/varro';
  const model = { providerID: 'copilot', modelID: 'gpt-5-mini' };
  const reset = new Date(now + 3_600_000).toISOString();
  await page.setViewportSize({ width: 500, height: 720 });
  await installPlaybackCapture(page, {
    session: {
      id: sessionID,
      directory,
      projectID: 'test',
      title: 'Quota scroll',
      version: '1',
      time: { created: now, updated: now },
    },
    initialMessages: [
      {
        info: {
          id: 'prompt',
          role: 'user',
          sessionID,
          agent: 'build',
          model,
          time: { created: now },
        },
        parts: [
          {
            id: 'request',
            messageID: 'prompt',
            sessionID,
            type: 'text',
            text: 'Review my changes.',
          },
        ],
      },
      {
        info: {
          id: 'reply',
          parentID: 'prompt',
          role: 'assistant',
          sessionID,
          agent: 'build',
          mode: 'build',
          ...model,
          path: { cwd: directory, root: directory },
          cost: 0,
          tokens: { input: 20, output: 400, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: now, completed: now },
          error: {
            name: 'APIError',
            data: { statusCode: 429, message: `5-hour limit reached. Resets at ${reset}.` },
          },
        },
        parts: [
          {
            id: 'review',
            messageID: 'reply',
            sessionID,
            type: 'text',
            text: Array.from({ length: 50 }, (_, i) => `Finding ${i + 1}`).join('\n\n'),
          },
        ],
      },
    ],
  });
  await page.goto('/e2e/harness/index.html?scenario=session-playback');
  const log = page.getByRole('log');
  const footer = log.getByRole('region', { name: 'Quota reset' });
  await expect(footer).toBeVisible();
  await page.evaluate(() => {
    const host = window as { __sendToExtension?: (message: WebviewMessage) => void };
    const send = host.__sendToExtension;
    host.__sendToExtension = (message) => {
      if (message.type !== 'quota-continuation/update') return send?.(message);
      window.postMessage(
        {
          type: 'quota-continuations/sync',
          payload: message.payload.resetAt === null ? [] : [message.payload],
        },
        '*'
      );
    };
  });
  await postWebviewMessage(page, { type: 'quota-continuations/sync', payload: [] });
  const schedule = footer.getByRole('button', { name: 'Continue after reset' });
  const cancel = footer.getByRole('button', { name: 'Cancel' });
  const bottomGap = () => log.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  const geometry = () => log.evaluate((el) => ({ top: el.scrollTop, height: el.scrollHeight }));
  for (const width of [500, 320]) {
    await page.setViewportSize({ width, height: 720 });
    await expect.poll(bottomGap).toBeLessThanOrEqual(1);
    if (width === 320) {
      await page.mouse.move(150, 300);
      await page.mouse.wheel(0, -32);
      await expect.poll(bottomGap).toBeGreaterThanOrEqual(30);
    }
    await expect(schedule).toBeInViewport({ ratio: 1 });
    const before = await geometry();
    expect(before.top).toBeGreaterThan(100);
    await schedule.click();
    await expect(cancel).toBeInViewport({ ratio: 1 });
    await expect(schedule).toHaveCount(0);
    expect(await geometry()).toEqual(before);
    await cancel.click();
    await expect(schedule).toBeVisible();
    expect(await geometry()).toEqual(before);
  }
});

test('shows usage-limit retry state and lets the user switch providers', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=usage-limit');

  await expect(page.locator('.chat-usage-limit-title')).toHaveText('GPT-4.1 · Usage limit reached');
  await expect(page.locator('.chat-usage-limit-meta')).toContainText(
    /Retrying (in \d+:\d{2}|now) · Attempt 2/
  );
  await expect(page.getByRole('button', { name: 'Continue', exact: true })).toHaveCount(0);
  await expect(page.locator('.chat-usage-limit-message')).toContainText('429 usage limit reached');
  await expect(page.locator('.toolbar-limit-chip')).toContainText('0%');

  await page.getByRole('button', { name: 'Switch provider' }).click();
  const providerHeaders = page.locator('.model-picker-menu .dropdown-group-header');
  await expect(providerHeaders.filter({ hasText: /^OpenAI/ })).toHaveCount(0);
  await expect(providerHeaders.filter({ hasText: /^OpenCode Go/ })).toBeVisible();
  await expect(providerHeaders.getByText('OpenCode Go', { exact: true })).toBeVisible();
  await expect(page.getByText('Go Plan', { exact: true })).toBeVisible();
  await expect(page.getByText('Go Build', { exact: true })).toBeVisible();
  await page.getByText('Go Plan', { exact: true }).click();

  await expect(page.getByLabel('OpenCode Go / Go Plan')).toBeVisible();
});

test('stops retrying a usage-limited session', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=usage-limit');

  await page.getByRole('button', { name: 'Stop retrying' }).click();

  const abortRequest = await page.evaluate(() => {
    const value = (
      window as Window & {
        __varroE2E?: { requests: Array<{ method: string; path: string }> };
      }
    ).__varroE2E;
    return (
      value?.requests.find((request) => {
        const url = new URL(request.path, 'http://varro.test');
        return (
          request.method === 'POST' &&
          url.pathname.endsWith('/abort') &&
          url.searchParams.get('directory') === '/workspace/varro'
        );
      }) || null
    );
  });

  expect(abortRequest).toMatchObject({ method: 'POST' });
});

test('keeps the manually selected provider model as the default after reload', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=usage-limit');

  await page.getByRole('button', { name: 'Switch provider' }).click();
  await page.getByText('Go Plan', { exact: true }).click();
  await expect(page.getByLabel('OpenCode Go / Go Plan')).toBeVisible();

  await page.reload();

  await expect(page.getByLabel('OpenCode Go / Go Plan')).toBeVisible();
});

test('supports escape in the provider switcher', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=usage-limit');

  await page.getByRole('button', { name: 'Switch provider' }).click();
  await expect(page.getByText('Go Plan', { exact: true })).toBeVisible();
  const picker = page.locator('.dropdown-menu').first();
  await picker.press('Escape');
  await expect(page.getByText('Go Plan', { exact: true })).toHaveCount(0);
});

test('opens manage models from the picker and filters the model catalog', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=blank');

  await page.getByLabel('GitHub Copilot / GPT-5 mini').click();
  await expect(page.getByRole('button', { name: 'Manage models', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Manage models', exact: true }).click();

  await expect(page.getByText('Models', { exact: true })).toBeVisible();
  const filter = page.getByLabel('Filter providers or models');
  await filter.fill('openai');
  await expect(page.getByText('OpenAI', { exact: true })).toBeVisible();
  await expect(page.getByText('GPT-4.1', { exact: true })).toBeVisible();
  await expect(page.getByText('GitHub Copilot', { exact: true })).toHaveCount(0);
});

test('uses the connected OpenCode version in the model assignment menu', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=blank');
  await page.getByLabel('GitHub Copilot / GPT-5 mini').click();
  await page.getByRole('button', { name: 'Manage models', exact: true }).click();
  const row = page.locator('.models-model-row').filter({ hasText: 'GPT-4.1' }).first();
  await row.click({ button: 'right' });
  const small = page.getByRole('button', { name: 'Use as small model', exact: true });
  const title = page.getByRole('button', { name: 'Use for session titles', exact: true });
  for (const apiVersion of [1, 2, 1] as const) {
    await postWebviewMessage(page, {
      type: 'server/status',
      payload: { state: 'running', url: 'mock://opencode', apiVersion },
    });
    await expect(apiVersion === 1 ? small : title).toBeVisible();
    await expect(apiVersion === 1 ? title : small).toHaveCount(0);
  }
});

test('returns to the same draft when the Models module cannot load', async ({ page }, testInfo) => {
  let failedImports = 0;
  await page.route('**/src/webview/components/ModelsPanel.tsx*', (route) => {
    failedImports += 1;
    return route.abort('failed');
  });
  await page.goto('/e2e/harness/index.html?scenario=blank');
  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.fill('Keep my unsent draft');
  await page.getByLabel('GitHub Copilot / GPT-5 mini').click();
  expect(failedImports).toBe(0);
  await page.getByRole('button', { name: 'Manage models', exact: true }).click();

  const errorPanel = page.getByRole('region', { name: 'Models', exact: true });
  await expect(errorPanel.getByRole('alert')).toContainText('Models could not load');
  await expect(errorPanel).toContainText('updated or reinstalled');
  await expect(errorPanel.getByRole('button', { name: 'Reload sidebar' })).toBeVisible();
  await expect(errorPanel.getByRole('heading', { name: 'Models could not load' })).toBeVisible();
  const actions = errorPanel.locator('.settings-panel-error-actions');
  await expect(actions.getByRole('button').first()).toHaveText('Reload sidebar');
  for (const viewport of [
    { width: 496, height: 981 },
    { width: 320, height: 640 },
    { width: 240, height: 360 },
  ]) {
    await page.setViewportSize(viewport);
    await expect(actions.getByRole('button', { name: 'Back to chat' })).toBeInViewport();
    await expect(actions.getByRole('button', { name: 'Reload sidebar' })).toBeInViewport();
    const labelOffsets = await actions.getByRole('button').evaluateAll((buttons) =>
      buttons.map((button) => {
        const bounds = button.getBoundingClientRect();
        const label = button.querySelector('span')!.getBoundingClientRect();
        return Math.abs(label.y + label.height / 2 - (bounds.y + bounds.height / 2));
      })
    );
    for (const offset of labelOffsets) expect(offset).toBeLessThanOrEqual(0.5);
    const heading = errorPanel.getByRole('heading', { name: 'Models could not load' });
    const icon = await heading.locator('.settings-panel-error-icon').boundingBox();
    const title = await heading.locator('span:not(.ui-icon)').boundingBox();
    expect(icon).not.toBeNull();
    expect(title).not.toBeNull();
    expect(icon!.x + icon!.width).toBeLessThan(title!.x);
    expect(
      Math.abs(icon!.y + icon!.height / 2 - (title!.y + title!.height / 2))
    ).toBeLessThanOrEqual(0.5);
    const card = errorPanel.locator('.settings-panel-error-card');
    const bounds = await card.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(viewport.width);
    await page.screenshot({ path: testInfo.outputPath(`models-error-${viewport.width}.png`) });
  }
  expect(failedImports).toBe(1);
  await expect(page.getByText('Something went wrong', { exact: true })).toHaveCount(0);
  await errorPanel.getByRole('button', { name: 'Back to chat' }).click();

  await expect(composer).toBeVisible();
  await expect(composer).toHaveText('Keep my unsent draft');
  await composer.fill('I can still edit this draft');

  await page.getByLabel('GitHub Copilot / GPT-5 mini').click();
  await page.getByRole('button', { name: 'Manage models', exact: true }).click();
  await expect(errorPanel.getByRole('alert')).toContainText('Models could not load');
  await errorPanel.getByRole('button', { name: 'Back to chat' }).click();
  await expect(composer).toHaveText('I can still edit this draft');
});

test('refreshes global vision tags and offers the same vision menu without a project agent', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=blank');
  await expect(page.getByLabel('GitHub Copilot / GPT-5 mini')).toBeVisible();
  await page.evaluate(() => {
    // SAFETY: This isolated harness exposes the typed bridge hook and the test-owned refresh hook.
    const target = window as {
      __sendToExtension?: (message: WebviewMessage) => void;
      setGlobalVisionForTest?: () => void;
    };
    const previous = target.__sendToExtension;
    let visionAssigned = false;
    target.__sendToExtension = (message) => {
      if (
        message.type === 'api/request' &&
        message.payload.method === 'GET' &&
        message.payload.path === '/varro/opencode-config'
      ) {
        queueMicrotask(() =>
          window.postMessage(
            {
              type: 'api/response',
              payload: {
                id: message.payload.id,
                data: {
                  smallModel: { providerID: 'copilot', modelID: 'gpt-5-mini' },
                  agentModels: visionAssigned
                    ? { vision: { providerID: 'openai', modelID: 'gpt-4.1' } }
                    : {},
                  commitMessageModel: null,
                  autoApproveModel: null,
                },
              },
            },
            '*'
          )
        );
        return;
      }
      previous?.(message);
    };
    target.setGlobalVisionForTest = () => {
      visionAssigned = true;
      window.postMessage({ type: 'providers/refresh' }, '*');
    };
  });
  await page.getByLabel('GitHub Copilot / GPT-5 mini').click();
  await page.getByRole('button', { name: 'Manage models', exact: true }).click();
  await expect(page.getByLabel('Small model', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Agent model: vision', { exact: true })).toHaveCount(0);
  await page.evaluate(() => {
    // SAFETY: The test installed this hook before opening Models.
    const target = window as { setGlobalVisionForTest?: () => void };
    target.setGlobalVisionForTest?.();
  });
  await expect(page.getByLabel('Agent model: vision', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Small model', { exact: true })).toBeVisible();
  const visionRow = page
    .locator('.models-model-row')
    .filter({ has: page.getByText('GPT-4.1', { exact: true }) });
  await visionRow.click({ button: 'right' });
  const assigned = page.getByRole('button', { name: "Don't use for vision agent", exact: true });
  await expect(assigned).toBeEnabled();
  await expect(assigned).toHaveAttribute('title', 'Global vision agent model');
  await page.getByLabel('Filter providers or models').click();
  const textRow = page.locator('.models-model-row').filter({ hasText: 'GPT-5 mini' });
  await textRow.click({ button: 'right' });
  await expect(
    page.getByRole('button', { name: 'Use for vision agent', exact: true })
  ).toBeDisabled();
  const smallColor = await page
    .getByLabel('Small model', { exact: true })
    .evaluate((chip) => getComputedStyle(chip).color);
  await postWebviewMessage(page, {
    type: 'server/status',
    payload: { state: 'running', url: 'mock://opencode', apiVersion: 2 },
  });
  await expect(page.getByLabel('Agent model: title', { exact: true })).toHaveCSS(
    'color',
    smallColor
  );
  await expect(page.getByLabel('Agent model: vision', { exact: true })).not.toHaveCSS(
    'color',
    smallColor
  );
});

test('keeps a running chat out of the model dialog backdrop', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
  await page.evaluate(() => {
    localStorage.setItem(
      'varro.addedModels',
      JSON.stringify(['openai:*', 'openai:gpt-4.1', 'openai:gpt-4.1-mini'])
    );
  });
  await page.reload();

  const workspace = page.locator('.chat-workspace');
  await expect(workspace).toBeVisible();
  await page.getByLabel('GitHub Copilot / GPT-5 mini').click();
  await page.getByRole('button', { name: 'Manage models', exact: true }).click();

  await expect(page.getByText('Models', { exact: true })).toBeVisible();
  await expect(workspace).toHaveCSS('visibility', 'hidden');

  const openAIProvider = page.locator('.models-provider').filter({ hasText: 'OpenAI' });
  await openAIProvider.getByRole('button', { name: 'Add models' }).click();

  const overlay = page.locator('.provider-connect-overlay');
  await expect(overlay).toBeVisible();
  await expect(overlay).toHaveCSS('backdrop-filter', 'blur(2px)');

  const streamedText = 'Updated while the Models panel was open.';
  await appendDeltaToRapidStreaming(page, ` ${streamedText}`);
  await expect(workspace).toContainText(streamedText);
  await expect(workspace).toHaveCSS('visibility', 'hidden');

  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Back', exact: true }).click();

  await expect(workspace).toBeVisible();
  await expect(workspace).toContainText(streamedText);
});

test('keeps provider headers equal without shrinking Add models', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=blank');
  await page.evaluate(() => {
    localStorage.setItem('varro.addedModels', JSON.stringify(['openai:*']));
    localStorage.setItem(
      'varro.removedModels',
      JSON.stringify(['openai:gpt-4.1', 'openai:gpt-4.1-mini'])
    );
    localStorage.setItem('varro.hiddenProviders', JSON.stringify(['copilot']));
  });
  await page.reload();
  await page.getByLabel('Z.ai / GLM 5.1').click();
  await page.getByRole('button', { name: 'Manage models', exact: true }).click();

  const catalogHeader = page.locator('.models-provider-header').filter({ hasText: 'OpenAI' });
  const hiddenHeader = page
    .locator('.models-provider-header')
    .filter({ hasText: 'GitHub Copilot' });
  await expect(catalogHeader.getByRole('button', { name: 'Add models' })).toBeVisible();
  await expect(hiddenHeader.locator('.models-provider-hidden-marker')).toBeVisible();
  await expect(hiddenHeader.getByRole('button', { name: 'Add models' })).toHaveCount(0);

  for (const width of [480, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(catalogHeader).toHaveCSS('height', '32px');
    await expect(hiddenHeader).toHaveCSS('height', '32px');
    await expect(catalogHeader.getByRole('button', { name: 'Add models' })).toHaveCSS(
      'height',
      '20px'
    );
  }
});

test('centers model route tags within their fixed height', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=blank&commitModel=1');

  await page.getByLabel('GitHub Copilot / GPT-5 mini').click();
  await page.getByRole('button', { name: 'Manage models', exact: true }).click();

  const tag = page.getByLabel('Commit message model', { exact: true });
  await expect(tag).toBeVisible();
  // Exercise a real row remount instead of appending a probe that refresh can discard.
  const filter = page.getByLabel('Filter providers or models');
  await filter.fill('gpt-4.1');
  await expect(tag).toHaveCount(0);
  await filter.clear();

  await expect(tag).toHaveText('commit');
  await expect(tag).toHaveCSS('height', '16px');
  await expect(tag).toHaveCSS('line-height', '14px');
  await expect(tag).toHaveCSS('align-items', 'center');
});

test('prevents text selection across model rows', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=blank');

  await page.getByLabel('GitHub Copilot / GPT-5 mini').click();
  await page.getByRole('button', { name: 'Manage models', exact: true }).click();

  const modelNames = page.locator('.models-model-name');
  await expect(modelNames.first()).toBeVisible();
  await expect(page.locator('.models-model-row').first()).toHaveCSS('user-select', 'none');

  // Resolve live rows during the gesture; the catalog refresh can replace earlier measurements.
  await modelNames.nth(0).dragTo(modelNames.nth(1));

  expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('');
});
