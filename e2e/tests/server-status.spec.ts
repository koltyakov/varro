/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: These E2E checks inspect controlled restart state exposed by the harness browser global. */
import { expect, test } from '@playwright/test';
import { getE2EState, postWebviewMessage } from './helpers';

test('shows restored chat while optional startup status never settles', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=mcp-pickers&startupBackgroundPending');
  await expect(page.getByLabel('Back to sessions')).toBeVisible();
  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeVisible();
  await expect(page.getByText('Restoring workspace', { exact: true })).toHaveCount(0);
  await expect
    .poll(() =>
      getE2EState(page, () => {
        const state = (window as Window & { __varroE2E?: { requests: Array<{ path: string }> } })
          .__varroE2E;
        return state?.requests.map((request) => request.path) ?? [];
      })
    )
    .toEqual(
      expect.arrayContaining([
        '/mcp',
        '/lsp',
        '/provider/auth',
        '/experimental/workspace/status',
        '/varro/session-trash',
      ])
    );
});

test('retries transient startup health without needing another server status event', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=blank&startupHealthRetry');
  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeVisible();
  await expect
    .poll(() =>
      getE2EState(page, () => {
        const state = (window as Window & { __varroE2E?: { requests: Array<{ path: string }> } })
          .__varroE2E;
        return state?.requests.filter((request) => request.path === '/global/health').length ?? 0;
      })
    )
    .toBe(2);
  await expect(page.getByText(/Failed to connect to OpenCode server/)).toHaveCount(0);
});

test('keeps failed essential catalogs gated and retries without restarting the server', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=blank&startupCatalogFailure');
  const error = page.locator('.chat-transport-notice.is-error');
  await expect(error).toContainText('Failed to load OpenCode startup data');
  await expect(error).toContainText('Could not load routing catalogs');
  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toHaveCount(0);
  await page.evaluate(() => {
    const url = new URL(window.location.href);
    url.searchParams.set('startupCatalogRecovered', '');
    window.history.replaceState(null, '', url);
  });
  await error.hover();
  await error.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeVisible();
  await expect(page.getByText(/Failed to load OpenCode startup data/)).toHaveCount(0);
  await expect
    .poll(() =>
      getE2EState(page, () => {
        const state = (window as Window & { __varroE2E?: { requests: Array<{ path: string }> } })
          .__varroE2E;
        return state?.requests.filter((request) => request.path === '/global/health').length ?? 0;
      })
    )
    .toBe(2);
});

test('finishes startup when catalog events supersede the first routing loads', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=blank&startupCatalogEvents');
  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeVisible();
  await expect(page.getByText(/Failed to load OpenCode startup data/)).toHaveCount(0);
  await expect
    .poll(() =>
      getE2EState(page, () => {
        const state = (window as Window & { __varroE2E?: { requests: Array<{ path: string }> } })
          .__varroE2E;
        return state?.requests.filter((request) => request.path === '/agent').length ?? 0;
      })
    )
    .toBeGreaterThanOrEqual(2);
});

test('offers a public model, lets users cancel account setup and opens the existing chat', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=free-model-setup');
  await expect(page.getByRole('heading', { name: 'OpenCode is ready' })).toBeVisible();
  await expect(page.getByText('Public Chat', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Connect my own account instead' }).click();
  await page.getByRole('button', { name: 'Use an API key' }).click();
  await expect(page.getByLabel('Search providers')).toBeVisible();
  await page.getByRole('option', { name: /OpenAI/i }).click();
  await expect(page.locator('input[type="password"]')).toHaveAccessibleName('OpenAI API key');
  await page.getByRole('button', { name: 'Back to providers' }).click();
  await expect(page.getByLabel('Search providers')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Sign in with ChatGPT' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Finish in your browser' })).toBeVisible();
  await page.getByRole('button', { name: 'Reopen sign-in page' }).click();
  await page.getByRole('button', { name: 'Paste a redirect URL' }).click();
  await expect(page.getByLabel('Browser redirect URL')).toBeVisible();
  await page.getByRole('button', { name: 'Choose another service' }).click();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'Start chatting for free' }).click();
  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeVisible();
  await expect(page.locator('.server-status-surface')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeVisible();
  await expect(page.getByRole('heading', { name: 'OpenCode is ready' })).toHaveCount(0);
});

test('offers provider setup only after empty provider reads are confirmed', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=no-providers');
  const banner = page.locator('.chat-provider-setup-banner');

  await expect(page.getByRole('heading', { name: 'Checking available models...' })).toBeVisible();
  await expect(banner).toHaveCount(0);
  await expect(page.locator('.models-panel')).toHaveCount(0);
  await expect(page.locator('.provider-connect-dialog')).toHaveCount(0);

  await expect(page.getByRole('heading', { name: 'Choose an AI service' })).toBeVisible();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('No providers connected');
  expect(
    await getE2EState(page, () => {
      const state = (window as Window & { __varroE2E?: { requests: Array<{ path: string }> } })
        .__varroE2E;
      return state?.requests.filter((request) => request.path === '/config/providers').length ?? 0;
    })
  ).toBeGreaterThanOrEqual(4);
  await expect(page.locator('.models-panel')).toHaveCount(0);
  await expect(page.locator('.server-status-surface')).toHaveCount(0);
  await expect(page.getByText('opencode auth login', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Provider setup docs/ })).toHaveCount(0);

  await banner.getByRole('button', { name: 'Connect provider', exact: true }).click();
  await page.getByRole('button', { name: 'Browse all providers' }).click();
  await expect(banner).toHaveCount(0);
  await expect(page.getByLabel('Search providers')).toBeVisible();
  await page
    .locator('.provider-connect-dialog')
    .getByRole('button', { name: 'Close', exact: true })
    .click();
  await expect(page.locator('.provider-connect-dialog')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Choose an AI service' })).toBeVisible();

  await expect
    .poll(() =>
      getE2EState(page, () => {
        const value = (
          window as Window & {
            __varroE2E?: {
              terminalCommands?: Array<{ command: string; title?: string }>;
              externalUrls?: string[];
            };
          }
        ).__varroE2E;
        return {
          terminal: value?.terminalCommands ?? [],
          urls: value?.externalUrls ?? [],
        };
      })
    )
    .toEqual({
      terminal: [],
      urls: [],
    });
});

test('recovers when the webview reloads while startup is still in progress', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=dispose-during-start&holdStartup');

  await expect(page.getByText('Connecting to OpenCode...', { exact: true })).toBeVisible();

  await page.reload();

  await expect(page.getByText('Connecting to OpenCode...', { exact: true })).toBeVisible();
  await page.evaluate(() => {
    const harness = (window as Window & { __varroE2E?: { releaseStartup?: () => void } })
      .__varroE2E;
    if (!harness?.releaseStartup) throw new Error('Startup release gate was not installed');
    harness.releaseStartup();
  });
  await expect(
    page.getByLabel('Back to sessions').locator('..').getByText('Startup handoff')
  ).toBeVisible();
  await expect(
    page.getByText('Startup completed without losing the restored session.', { exact: true })
  ).toBeVisible();
  await expect(page.getByText('OpenCode is unavailable', { exact: true })).toHaveCount(0);
});

test('recovers when the first startup connection attempt loses the race', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=startup-race');

  await expect
    .poll(() =>
      page.evaluate(() => {
        const value = (
          window as Window & {
            __varroE2E?: { requests: Array<{ method: string; path: string }> };
          }
        ).__varroE2E;
        return (
          value?.requests.filter(
            (request) => request.method === 'GET' && request.path === '/global/health'
          ).length || 0
        );
      })
    )
    .toBe(2);

  await expect
    .poll(() =>
      page.evaluate(() => {
        const value = (
          window as Window & {
            __varroE2E?: { requests: Array<{ method: string; path: string }> };
          }
        ).__varroE2E;
        return (value?.requests || []).map((request) => `${request.method} ${request.path}`);
      })
    )
    .toEqual(
      expect.arrayContaining([
        'GET /global/health',
        'GET /session?limit=100',
        'GET /agent',
        'GET /config/providers',
      ])
    );

  await expect(page.getByText('Failed to connect to OpenCode server', { exact: true })).toHaveCount(
    0
  );
  await expect(page.getByLabel('Back to sessions')).toBeVisible();
  await expect(
    page.getByLabel('Back to sessions').locator('..').getByText('Startup race recovery')
  ).toBeVisible();
  await expect(
    page.getByText('The second startup attempt connected and restored the session state.', {
      exact: true,
    })
  ).toBeVisible();
});

test('preserves composer input when startup recovers after a race', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=startup-race');

  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await expect(composer).toBeVisible();

  await expect(
    page.getByText('The second startup attempt connected and restored the session state.', {
      exact: true,
    })
  ).toBeVisible();

  await composer.fill('Keep this draft through startup recovery');
  await expect(composer).toHaveText('Keep this draft through startup recovery');

  await postWebviewMessage(page, {
    type: 'server/status',
    payload: { state: 'running', url: 'mock://opencode', eventStream: 'healthy' },
  });

  await expect(composer).toHaveText('Keep this draft through startup recovery');
  await expect(composer).toBeEditable();
});

test('keeps the transcript while OpenCode recovers, then names OpenCode if it cannot', async ({
  page,
}) => {
  await page.setViewportSize({ width: 430, height: 520 });
  await page.goto('/e2e/harness/index.html?scenario=mcp-pickers');
  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await expect(composer).toBeVisible();

  // A short outage keeps the chat on screen, without letting it be used.
  await postWebviewMessage(page, { type: 'server/status', payload: { state: 'starting' } });
  await expect(composer).toBeVisible();
  await expect(page.locator('[inert]')).toHaveCount(1);
  await page.screenshot({ path: test.info().outputPath('recovering.png') });

  await postWebviewMessage(page, {
    type: 'server/status',
    payload: {
      state: 'error',
      message:
        'OpenCode server stopped unexpectedly (code 134): panic(main thread): Segmentation fault at address 0x0. Varro restarted it 3 times.',
      detail: { kind: 'server-crashed', retrying: true },
    },
  });
  await expect(page.getByRole('heading', { name: 'OpenCode stopped' })).toBeVisible();
  await expect(page.getByText('Trying to restart automatically')).toBeVisible();
  await expect(page.getByText(/Segmentation fault at address 0x0/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Show Output' })).toBeInViewport();
  await page.screenshot({ path: test.info().outputPath('crashed.png') });

  // Waiting for another window replaces every field of the previous status.
  await postWebviewMessage(page, {
    type: 'server/status',
    payload: { state: 'starting', waitingForWindow: true },
  });
  await expect(page.getByText('Waiting for another window')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'OpenCode stopped' })).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('waiting.png') });

  await postWebviewMessage(page, {
    type: 'server/status',
    payload: { state: 'running', url: 'mock://opencode', eventStream: 'healthy' },
  });
  await expect(composer).toBeVisible();
  await expect(page.locator('[inert]')).toHaveCount(0);
});
