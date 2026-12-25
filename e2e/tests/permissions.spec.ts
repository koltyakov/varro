/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: These E2E callbacks inspect and mutate controlled permission fixtures exposed by the harness browser global. */
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type {
  OpenCodePermissionConfig,
  OpenCodeServerMemoryPermissions,
  PermissionRule,
} from '../../src/shared/opencode-types';
import type { WebviewMessage } from '../../src/shared/protocol';
import { getE2EState, getListDistanceFromBottom, postWebviewMessage } from './helpers';

async function showCommandPermission(page: Page, command: string) {
  await page.goto('/e2e/harness/index.html?scenario=restored-session');
  await expect(page.getByText('Review the refactor status', { exact: true })).toBeVisible();
  await postWebviewMessage(page, {
    type: 'server/event',
    payload: {
      type: 'permission.asked',
      properties: {
        id: 'permission-preview',
        sessionID: 'session-restored',
        permission: 'bash',
        title: 'Run tests',
        metadata: { command },
        patterns: [command],
        time: { created: Date.now() },
      },
    },
  });
  const preview = page.locator('.permission-command .permission-meta-value');
  const lines = () =>
    preview.evaluate((el) =>
      Math.round(el.clientHeight / Number.parseFloat(getComputedStyle(el).lineHeight))
    );
  const toggle = page.locator('.permission-command-toggle');
  await expect(toggle).toHaveText('Expand command');
  expect(await lines()).toBe(3);
  return { preview, lines, toggle };
}

test('only offers command expansion beyond three rendered lines and rechecks after resizing', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 740 });
  const command =
    'npm run test:e2e -- e2e/tests/permissions.spec.ts --project=chromium --workers=1 --reporter=list';
  const { preview, lines, toggle } = await showCommandPermission(page, command);
  await expect(preview).toHaveText(command);
  await toggle.click();
  await expect(toggle).toHaveText('Collapse command');
  expect(await lines()).toBeGreaterThan(3);
  await toggle.click();
  await expect(toggle).toHaveText('Expand command');
  await page.setViewportSize({ width: 740, height: 740 });
  await expect(toggle).toHaveCount(0);
  expect(await lines()).toBeLessThanOrEqual(3);
  await page.setViewportSize({ width: 320, height: 740 });
  await expect(toggle).toBeVisible();
  await expect(page.getByRole('button', { name: 'Allow once' })).toBeEnabled();
});

const longCommands = {
  'long file list': `npm run test:e2e -- --project=chromium ${Array.from(
    { length: 172 },
    (_, i) => `e2e/tests/permission-request-${i}.spec.ts`
  ).join(' ')}`,
  'unbroken argument': `printf '%s\\n' '${'0123456789abcdef'.repeat(512)}'`,
  'multiline script': [
    "node <<'NODE'",
    ...Array.from({ length: 175 }, (_, i) => `console.log(${i});`),
    'NODE',
  ].join('\n'),
};

for (const width of [320, 380]) {
  for (const [kind, command] of Object.entries(longCommands)) {
    test(`keeps permission actions in view at ${width}px: ${kind}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 680 });
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      const { preview, lines, toggle } = await showCommandPermission(page, command);
      const actions = page.locator('.permission-prompt-actions');
      const copy = page.locator('.permission-command .tool-copy-button');
      await expect(preview).toHaveCSS('-webkit-line-clamp', '3');
      await expect(preview).toHaveCSS('text-overflow', 'ellipsis');
      await toggle.click();
      await expect(toggle).toHaveText('Collapse command');
      await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
      await expect(actions).toBeInViewport({ ratio: 1 });
      await expect(preview).toBeInViewport({ ratio: 1 });
      const size = await preview.evaluate((el) => ({
        height: el.clientHeight,
        fullHeight: el.scrollHeight,
        horizontalOverflow: el.scrollWidth - el.clientWidth,
        top: el.scrollTop,
      }));
      expect(size.height).toBe(250);
      expect(size.fullHeight).toBeGreaterThan(size.height);
      expect(size.horizontalOverflow).toBe(0);
      expect(size.top).toBe(0);
      // A locator hover can scroll the transcript to reposition the target.
      const box = (await preview.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, size.fullHeight);
      await expect
        .poll(() => preview.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
        .toBeLessThanOrEqual(1);
      expect(await getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
      await expect(actions).toBeInViewport({ ratio: 1 });
      await expect(toggle).toBeInViewport({ ratio: 1 });
      await expect(copy).toBeInViewport({ ratio: 1 });
      await toggle.click();
      await expect(toggle).toHaveText('Expand command');
      expect(await lines()).toBe(3);
      expect(await preview.evaluate((el) => el.scrollTop)).toBe(0);
      await copy.click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(command);
      await toggle.click();
      await expect(toggle).toHaveText('Collapse command');
      expect(await preview.evaluate((el) => el.scrollTop)).toBe(0);
    });
  }
}

test('renders a child permission in its active parent and completes child work after manual approval', async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.goto('/e2e/harness/index.html?scenario=subagent-permissions');

  await expect(
    page.locator('.interactive-session > .chat-header .chat-header-title-text')
  ).toHaveText('Parent permission orchestration');
  await expect(page.locator('.permission-prompt-text')).toHaveText('Run command');
  await expect(page.locator('.permission-meta-value')).toHaveText(
    'npm run test:e2e -- child-verification'
  );
  await expect(page.getByLabel('Send (Enter)')).toBeDisabled();
  await page.getByRole('button', { name: 'Allow once' }).click();

  await expect(page.locator('.permission-prompt')).toHaveCount(0);
  await expect
    .poll(() =>
      getE2EState(page, () => {
        const state = (
          window as Window & {
            __varroE2E?: {
              permissionResponses: Array<{
                sessionId: string;
                permissionId: string;
                response: string;
              }>;
              getSessionMessages?: (sessionId: string) => Array<{
                info: { time: { completed?: number } };
                parts: Array<{ id: string; type: string; state?: { status: string } }>;
              }>;
            };
          }
        ).__varroE2E;
        const child = state?.getSessionMessages?.('session-child-permissions')[1];
        return {
          response: state?.permissionResponses[0] || null,
          completed: child?.info.time.completed !== undefined,
          toolStatus: child?.parts.find((part) => part.id === 'tool-child-permission-1')?.state
            ?.status,
        };
      })
    )
    .toEqual({
      response: {
        sessionId: 'session-child-permissions',
        permissionId: 'permission-child-verification',
        response: 'once',
      },
      completed: true,
      toolStatus: 'completed',
    });
  await page.getByLabel('Back to sessions').click();
  await expect(
    page
      .locator('.session-item')
      .filter({ hasText: 'Parent permission orchestration' })
      .locator('.session-item-indicator.is-running')
  ).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('responds to a pending permission request', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=pending-permission');

  await expect(page.getByText('Permission Required')).toBeVisible();
  await expect(page.locator('.permission-prompt-text')).toHaveText('Run command');
  await expect(page.locator('.permission-meta-value')).toHaveText('npm test');
  await page.getByRole('button', { name: 'Allow always' }).click();
  await page.getByRole('menuitem', { name: /Until server restart/ }).click();

  await expect(page.locator('.permission-prompt')).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const value = (
          window as Window & {
            __varroE2E?: { permissionResponses: Array<{ response: string }> };
          }
        ).__varroE2E;
        return value?.permissionResponses[0]?.response || null;
      })
    )
    .toBe('always');
});

test('rejects a pending permission request', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=pending-permission');

  await expect(page.getByText('Permission Required')).toBeVisible();
  await expect(page.locator('.permission-prompt-text')).toHaveText('Run command');
  await expect(page.locator('.permission-meta-value')).toHaveText('npm test');
  await page.getByRole('button', { name: 'Reject', exact: true }).click();

  await expect(page.locator('.permission-prompt')).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const value = (
          window as Window & {
            __varroE2E?: { permissionResponses: Array<{ response: string }> };
          }
        ).__varroE2E;
        return value?.permissionResponses[0]?.response || null;
      })
    )
    .toBe('reject');
});

test('restores a linked permission to full flow after its tool starts compacting', async ({
  page,
}) => {
  await page.setViewportSize({ width: 504, height: 900 });
  await page.goto('/e2e/harness/index.html?scenario=returning-linked-permission');

  await expect(page.getByText('Allow access to the temporary sandbox?')).toBeVisible();
  await expect(page.locator('.assistant-active-activity-item')).toBeVisible();
  const blockedTool = page
    .locator('.tool-invocation-header')
    .filter({ hasText: 'Remove temporary sandbox' });
  await expect(blockedTool).toBeVisible();
  await expect(blockedTool.locator('.tool-call-wait-icon.tool-status-pending')).toBeVisible();
  await expect(blockedTool.locator('.tool-call-spinner')).toHaveCount(0);
  expect(
    await blockedTool.evaluate((tool) => {
      const prompt = document.querySelector('.permission-prompt');
      return (
        !!prompt && !!(tool.compareDocumentPosition(prompt) & Node.DOCUMENT_POSITION_FOLLOWING)
      );
    })
  ).toBe(true);
  await page.waitForTimeout(2_100);
  await page.getByRole('button', { name: 'Allow once' }).click();
  await expect(page.locator('.permission-prompt-text')).toHaveText('Run command');
  await expect(page.locator('.permission-meta-value')).toHaveText('rm -rf /tmp/varro-sandbox');
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

  const geometry = await page.locator('.permission-prompt').evaluate((prompt) => {
    const promptRect = prompt.getBoundingClientRect();
    const messageList = document.querySelector<HTMLElement>('.interactive-list');
    const listRect = messageList?.getBoundingClientRect();
    const actionsRect = prompt
      .querySelector<HTMLElement>('.permission-prompt-actions')
      ?.getBoundingClientRect();
    return {
      actionCount: prompt.querySelectorAll('.permission-prompt-actions button').length,
      promptHeight: promptRect.height,
      promptFullyVisible:
        !!listRect && promptRect.top >= listRect.top && promptRect.bottom <= listRect.bottom,
      actionsFullyVisible:
        !!listRect &&
        !!actionsRect &&
        actionsRect.top >= listRect.top &&
        actionsRect.bottom <= listRect.bottom,
    };
  });

  expect(geometry.actionCount).toBe(4);
  expect(geometry.promptHeight).toBeGreaterThan(100);
  expect(geometry.promptFullyVisible).toBe(true);
  expect(geometry.actionsFullyVisible).toBe(true);
});

test('keeps a linked permission visible when its tool row is hidden in chat', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=hidden-linked-permission');

  await expect(page.getByText('Permission Required')).toBeVisible();
  await expect(page.locator('.permission-prompt-text')).toHaveText('Run command');
  await expect(page.locator('.permission-meta-value')).toHaveText('npm test');
  await expect(page.locator('.tool-invocation-title')).toHaveCount(0);

  await page.getByRole('button', { name: 'Allow once' }).click();

  await expect(page.locator('.permission-prompt')).toHaveCount(0);
  await expect
    .poll(() =>
      getE2EState(page, () => {
        const value = (
          window as Window & {
            __varroE2E?: {
              permissionResponses: Array<{
                sessionId: string;
                permissionId: string;
                response: string;
              }>;
            };
          }
        ).__varroE2E;
        return value?.permissionResponses[0] || null;
      })
    )
    .toEqual({
      sessionId: 'session-hidden-linked-permission',
      permissionId: 'permission-hidden-linked-1',
      response: 'once',
    });
});

test('recovers a permission prompt when the live permission event is missed', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=missed-permission-event');

  await expect(page.getByText('Permission Required')).toBeVisible();
  await expect(page.locator('.permission-prompt-text')).toHaveText('Run command');
  await expect(page.locator('.permission-meta-value')).toHaveText('npm test');
  await expect(page.locator('.tool-invocation-title')).toHaveText('Run command');
  await expect(page.locator('.tool-call-wait-icon.tool-status-pending')).toBeVisible();
});

test('default permissions defer to OpenCode and surface its bash request', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=blank');

  await expect(page.getByRole('button', { name: 'Default permissions' })).toBeVisible();
  await expect(page.locator('.model-name-text')).toContainText('GPT-5 mini');

  await page.getByLabel('Select agent').click();
  await page.getByRole('button', { name: /Plan Draft implementation plans/i }).click();
  await expect(page.getByLabel('Select agent')).toContainText('Plan');

  await page.getByLabel('GitHub Copilot / GPT-5 mini').click();
  await page.getByRole('button', { name: 'GLM 5.1', exact: true }).click();
  await expect(page.locator('.model-name-text')).toContainText('GLM 5.1');

  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.fill(
    'In default permissions mode, get opencode version using bash by running opencode --version.'
  );
  await page.getByLabel('Send (Enter)').click();

  await expect(page.getByText('Permission Required')).toBeVisible();
  await expect(page.locator('.permission-prompt-text')).toHaveText('Run command');
  await expect(page.getByText('opencode --version', { exact: true })).toBeVisible();

  await expect
    .poll(() =>
      getE2EState(page, () => {
        const value = (
          window as Window & {
            __varroE2E?: { requests: Array<{ method: string; path: string; body?: unknown }> };
          }
        ).__varroE2E;
        const createRequest = value?.requests.find(
          (request) =>
            request.method === 'POST' &&
            new URL(request.path, 'http://varro.test').pathname === '/session'
        );
        return createRequest?.body || null;
      })
    )
    .toBeTruthy();

  const permissionCreateBody = await getE2EState(page, () => {
    const value = (
      window as Window & {
        __varroE2E?: { requests: Array<{ method: string; path: string; body?: unknown }> };
      }
    ).__varroE2E;
    return value?.requests.find(
      (request) =>
        request.method === 'POST' &&
        new URL(request.path, 'http://varro.test').pathname === '/session'
    )?.body as
      | { permission?: Array<{ permission: string; action: string; pattern: string }> }
      | undefined;
  });

  expect(permissionCreateBody?.permission).toBeUndefined();

  const promptBody = await getE2EState(page, () => {
    const value = (
      window as Window & {
        __varroE2E?: { requests: Array<{ path: string; body?: unknown }> };
      }
    ).__varroE2E;
    return value?.requests.find((request) =>
      new URL(request.path, 'http://varro.test').pathname.endsWith('/prompt_async')
    )?.body as { agent?: string; model?: { providerID: string; modelID: string } } | undefined;
  });

  expect(promptBody).toMatchObject({
    agent: 'plan',
    model: { providerID: 'z-ai', modelID: 'glm-5.1' },
  });
});

test('keeps a grouped permission prompt visible after a one-time approval', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=grouped-permissions');

  await expect(page.getByText('Permission Required')).toBeVisible();
  await expect(page.locator('.permission-prompt-text')).toHaveText('Run command');
  await expect(page.locator('.permission-meta-value')).toHaveText('npm test');
  await expect(page.locator('.permission-prompt-count')).toContainText('2');

  await page.getByRole('button', { name: 'Allow once' }).click();

  await expect(page.locator('.permission-prompt-text')).toHaveText('Run command');
  await expect(page.locator('.permission-meta-value')).toHaveText('npm test');
  await expect(page.locator('.permission-prompt-count')).toHaveCount(0);
  await expect
    .poll(() =>
      getE2EState(page, () => {
        const value = (
          window as Window & {
            __varroE2E?: {
              permissionResponses: Array<{ permissionId: string; response: string }>;
            };
          }
        ).__varroE2E;
        return (value?.permissionResponses || []).map(({ permissionId, response }) => ({
          permissionId,
          response,
        }));
      })
    )
    .toEqual([{ permissionId: 'permission-group-1', response: 'once' }]);
});

test('keeps grouped permission prompts bundled when rejecting them', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=grouped-permissions');

  await expect(page.locator('.permission-prompt-count')).toContainText('2');
  await page.getByRole('button', { name: 'Reject', exact: true }).click();

  await expect(page.locator('.permission-prompt')).toHaveCount(0);
  await expect
    .poll(() =>
      getE2EState(page, () => {
        const value = (
          window as Window & {
            __varroE2E?: {
              permissionResponses: Array<{ permissionId: string; response: string }>;
            };
          }
        ).__varroE2E;
        return (value?.permissionResponses || []).map(({ permissionId, response }) => ({
          permissionId,
          response,
        }));
      })
    )
    .toEqual([
      { permissionId: 'permission-group-1', response: 'reject' },
      { permissionId: 'permission-group-2', response: 'reject' },
    ]);
});

test('clears every covered grouped permission after allowing always', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=grouped-permissions');

  await expect(page.locator('.permission-prompt-count')).toContainText('2');
  await page.getByRole('button', { name: 'Allow always' }).click();
  await page.getByRole('menuitem', { name: /Until server restart/ }).click();

  await expect(page.locator('.permission-prompt')).toHaveCount(0);
  await expect
    .poll(() =>
      getE2EState(page, () => {
        const value = (
          window as Window & {
            __varroE2E?: {
              permissionResponses: Array<{ permissionId: string; response: string }>;
              getPendingPermissions?: () => unknown[];
            };
          }
        ).__varroE2E;
        return {
          pending: value?.getPendingPermissions?.().length ?? -1,
          responses: (value?.permissionResponses || []).map(({ permissionId, response }) => ({
            permissionId,
            response,
          })),
        };
      })
    )
    .toEqual({
      pending: 0,
      responses: [{ permissionId: 'permission-group-1', response: 'always' }],
    });
});

test('offers always-allow scopes without a default approval', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=pending-permission');

  await expect(page.getByRole('button', { name: 'Allow always' })).toBeVisible();
  await page.getByRole('button', { name: 'Allow always' }).click();

  const menu = page.getByRole('menu', { name: 'Always allow scope' });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem')).toHaveText([
    /For this session/,
    /Until server restart/,
    /For this project/,
  ]);
  const projectScope = menu.getByRole('menuitem', { name: /For this project/ });
  const restingBackground = await projectScope.evaluate(
    (element) => getComputedStyle(element).backgroundColor
  );
  await projectScope.hover();
  await expect
    .poll(() => projectScope.evaluate((element) => getComputedStyle(element).backgroundColor))
    .not.toBe(restingBackground);
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Allow always' })).toBeFocused();
  await expect(page.locator('.permission-prompt')).toHaveCount(1);
  await page.getByRole('button', { name: 'Allow always' }).click();
  await page.locator('.permission-prompt-label').click();
  await expect(menu).toHaveCount(0);
  await expect(page.locator('.permission-prompt')).toHaveCount(1);
});

test('shows distinct permission requests one at a time', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=sequential-permissions');

  await expect(page.locator('.permission-prompt')).toHaveCount(1);
  await expect(page.locator('.permission-prompt-step')).toHaveText('1 / 2');
  await expect(page.locator('.permission-prompt-text')).toHaveText('Run command');
  await expect(page.locator('.permission-meta-value')).toHaveText('npm test');

  await page.getByRole('button', { name: 'Allow once' }).click();

  await expect(page.locator('.permission-prompt')).toHaveCount(1);
  await expect(page.locator('.permission-prompt-step')).toHaveText('2 / 2');
  await expect(page.locator('.permission-prompt-text')).toHaveText('Run command');
  await expect(page.locator('.permission-meta-value')).toHaveText('npm run build');
  await page.getByRole('button', { name: 'Reject', exact: true }).click();

  await expect(page.locator('.permission-prompt')).toHaveCount(0);
  await expect
    .poll(() =>
      getE2EState(page, () => {
        const value = (
          window as Window & {
            __varroE2E?: {
              permissionResponses: Array<{ permissionId: string; response: string }>;
            };
          }
        ).__varroE2E;
        return (value?.permissionResponses || []).map(({ permissionId, response }) => ({
          permissionId,
          response,
        }));
      })
    )
    .toEqual([
      { permissionId: 'permission-sequence-1', response: 'once' },
      { permissionId: 'permission-sequence-2', response: 'reject' },
    ]);
});

test('keeps full permission labels and wraps to two rows when narrow', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=pending-permission');
  await expect(page.getByRole('button', { name: 'Allow once' })).toBeVisible();

  for (const width of [900, 400, 340, 339, 300, 260, 200]) {
    await page.setViewportSize({ width, height: 600 });
    const layout = await page.locator('.permission-prompt-actions').evaluate((actions) => {
      const bounds = actions.getBoundingClientRect();
      const buttons = [...actions.querySelectorAll('button')].map((button) =>
        button.getBoundingClientRect()
      );
      const labels = [...actions.querySelectorAll<HTMLElement>('.permission-action-label')];
      const chevron = actions.querySelector('.permission-always-chevron')!.getBoundingClientRect();
      const always = document.createRange();
      always.selectNodeContents(labels[1]!);
      return {
        labels: labels.map((label) => label.textContent),
        fits: labels.every((label) => label.scrollWidth <= label.clientWidth),
        contained: buttons.every(
          (button) => button.left >= bounds.left - 1 && button.right <= bounds.right + 1
        ),
        chevronHasSpace: chevron.left - always.getBoundingClientRect().right >= 2,
        rows: new Set(buttons.map((button) => Math.round(button.top))).size,
      };
    });
    expect(layout, `Viewport width: ${width}`).toEqual({
      labels: ['Allow once', 'Allow always', 'Reject'],
      fits: true,
      contained: true,
      chevronHasSpace: true,
      rows: width >= 340 ? 1 : width >= 260 ? 2 : 3,
    });
  }
});

test('right-aligns the two actions when a native permission has no savable pattern', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=pending-permission');
  await expect(page.getByRole('button', { name: 'Allow once' })).toBeVisible();
  await page.evaluate(() =>
    window.postMessage(
      {
        type: 'server/status',
        payload: { state: 'running', url: 'mock://opencode', apiVersion: 2 },
      },
      '*'
    )
  );
  await expect(page.getByRole('button', { name: 'Allow always' })).toHaveCount(0);
  for (const width of [500, 400, 260]) {
    await page.setViewportSize({ width, height: 700 });
    const gap = await page.locator('.permission-reject-split').evaluate((reject) => {
      const row = reject.parentElement!;
      return (
        row.getBoundingClientRect().right -
        reject.getBoundingClientRect().right -
        parseFloat(getComputedStyle(row).paddingRight)
      );
    });
    expect(Math.abs(gap), `Viewport width: ${width}`).toBeLessThan(1);
  }
});

/** Answers the permission settings requests that the shared harness does not serve. */
async function serveProjectRules(page: Page) {
  await page.evaluate(() => {
    let projectRules: PermissionRule[] = [
      { permission: 'bash', pattern: 'git status*', action: 'allow' },
    ];
    const send = window.__sendToExtension;
    window.__sendToExtension = (message) => {
      const request = message as WebviewMessage;
      if (request.type !== 'api/request') return send?.(message);
      const { id, path, body } = request.payload;
      const respond = (
        data: PermissionRule[] | OpenCodeServerMemoryPermissions | OpenCodePermissionConfig
      ) => window.postMessage({ type: 'api/response', payload: { id, data } }, '*');
      if (path.startsWith('/varro/permission/session-rules')) return respond([]);
      if (path.startsWith('/varro/permission/server-memory'))
        return respond({ supported: true, rules: [] });
      if (!path.startsWith('/varro/opencode-config/permissions')) return send?.(message);
      const saved = body as { rules: PermissionRule[] } | undefined;
      if (saved) projectRules = saved.rules;
      return respond({
        targetPath: '/workspace/varro/opencode.json',
        inheritedSources: [],
        effectiveRules: [],
        projectRules,
      });
    };
  });
}

test('holds unsaved permission rules until they are saved or discarded', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=restored-session');
  const composer = page.locator('.rich-composer').first();
  await expect(composer).toBeVisible();
  await serveProjectRules(page);
  await page.locator('.permission-mode-button').hover();
  await page.getByLabel('Configure permissions').click({ force: true });
  const panel = page.locator('.permission-settings-panel');
  const pattern = panel.getByLabel('Pattern', { exact: true });
  const bar = panel.locator('.permission-settings-footer');
  await expect(pattern).toHaveValue('git status*');
  await expect(bar).toHaveCount(0);

  // The chat behind the panel must be out of reach for the pointer, Tab, and screen readers.
  await expect(composer).toBeHidden();
  for (let step = 0; step < 25; step += 1) {
    await page.keyboard.press('Tab');
    const outside = await page.evaluate(() => {
      const active = document.activeElement;
      return Boolean(
        active && active !== document.body && !active.closest('.permission-settings-panel')
      );
    });
    expect(outside, `Tab stop ${step + 1}`).toBe(false);
  }

  await pattern.fill('git diff*');
  await expect(bar).toContainText('1 unsaved change');
  await expect(bar).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  const dialog = page.getByRole('alertdialog', { name: 'Save permission changes?' });
  await expect(dialog.getByRole('button', { name: 'Save changes' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(panel).toBeVisible();
  await expect(pattern).toHaveValue('git diff*');

  await panel.getByRole('button', { name: 'Back' }).click();
  await dialog.getByRole('button', { name: 'Discard' }).click();
  await expect(panel).toHaveCount(0);
  await expect(composer).toBeVisible();

  await page.locator('.permission-mode-button').hover();
  await page.getByLabel('Configure permissions').click({ force: true });
  await expect(pattern).toHaveValue('git status*');
  await pattern.fill('git log*');
  await bar.getByRole('button', { name: 'Save changes' }).click();
  await expect(bar).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
});

test('gives primary buttons a visible edge in high contrast', async ({ page }) => {
  for (const theme of ['high-contrast', 'high-contrast-light']) {
    await page.goto(`/e2e/harness/index.html?scenario=pending-permission&theme=${theme}`);
    const primary = page.getByRole('button', { name: 'Allow once' });
    await expect(primary).toBeVisible();
    const edge = await primary.evaluate((button) => {
      const style = getComputedStyle(button);
      const probe = document.createElement('i');
      probe.style.color = 'var(--vscode-contrastBorder)';
      document.body.append(probe);
      const expected = getComputedStyle(probe).color;
      probe.remove();
      return { width: style.borderTopWidth, matches: style.borderTopColor === expected };
    });
    expect(edge, theme).toEqual({ width: '1px', matches: true });
  }
});
