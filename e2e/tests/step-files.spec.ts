import { expect, test, type Page } from '@playwright/test';
import type { MessageEntry, Part } from '../../src/webview/types';
import { installPlaybackCapture } from './helpers';

const SESSION_ID = 'step-files';
const CREATED = 1_780_000_000_000;
const ROOT = '/workspace';

function patch(file: string, removed: string, added: string[]) {
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -1,2 +1,${1 + added.length} @@`,
    ' export const first = 1;',
    `-${removed}`,
    ...added.map((line) => `+${line}`),
    '',
  ].join('\n');
}

function capture(options: { busy: boolean }) {
  const assistant = (id: string, offset: number, completed: boolean) => ({
    id,
    sessionID: SESSION_ID,
    role: 'assistant' as const,
    parentID: 'user-1',
    time: completed
      ? { created: CREATED + offset, completed: CREATED + offset + 1 }
      : { created: CREATED + offset },
    providerID: 'claude-agent',
    modelID: 'opus',
    mode: 'build',
    agent: 'build',
    path: { cwd: ROOT, root: ROOT },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    finish: completed ? 'tool-calls' : undefined,
  });
  const text = (messageID: string, value: string): Part => ({
    id: `${messageID}-text`,
    messageID,
    sessionID: SESSION_ID,
    type: 'text',
    text: value,
  });
  const time = { start: CREATED + 2, end: CREATED + 3 };
  const parts: Part[] = [
    text('assistant-1', 'I will update the server and its tests.'),
    {
      id: 'shell-1',
      messageID: 'assistant-1',
      sessionID: SESSION_ID,
      type: 'tool',
      callID: 'shell-1',
      tool: 'bash',
      state: {
        status: 'completed',
        input: { command: "python3 - <<'EOF'\n# edits src/server.ts and src/server.test.ts\nEOF" },
        output: '',
        title: '',
        metadata: { exit: 0 },
        time,
      },
    },
    {
      id: 'assistant-1:step-files',
      messageID: 'assistant-1',
      sessionID: SESSION_ID,
      type: 'tool',
      callID: 'assistant-1:step-files',
      tool: 'varro_step_files',
      state: {
        status: 'completed',
        input: {},
        output: '',
        title: '',
        metadata: {
          stepFiles: {
            // The extension sends paths only; the harness serves these details from the part route.
            matched: [
              {
                path: `${ROOT}/src/server.ts`,
                status: 'edited',
                additions: 2,
                deletions: 1,
                patch: patch('src/server.ts', 'const managed = false;', [
                  'const managed = true;',
                  'const followed = true;',
                ]),
              },
              {
                path: `${ROOT}/src/server.test.ts`,
                status: 'edited',
                additions: 1,
                deletions: 1,
                patch: patch('src/server.test.ts', "it('starts');", ["it('follows');"]),
              },
            ],
            others: [
              {
                path: `${ROOT}/docs/usage.md`,
                status: 'edited',
                additions: 1,
                deletions: 0,
                patch: patch('docs/usage.md', 'Old.', ['Old.', 'New.']),
              },
            ],
            otherCount: 3,
            snapshot: { projectID: 'project', checkout: ROOT, start: 'a', end: 'b' },
          },
        },
        time,
      },
    },
  ];
  const messages: MessageEntry[] = [
    {
      info: {
        id: 'user-1',
        sessionID: SESSION_ID,
        role: 'user',
        time: { created: CREATED },
        agent: 'build',
        model: { providerID: 'claude-agent', modelID: 'opus' },
      },
      parts: [text('user-1', 'Keep following the server after another window takes over')],
    },
    { info: assistant('assistant-1', 1, !options.busy), parts },
  ];
  if (!options.busy)
    messages.push({
      info: { ...assistant('assistant-2', 5, true), finish: 'stop' },
      parts: [text('assistant-2', 'Done. Both test files pass.')],
    });
  return {
    session: {
      id: SESSION_ID,
      projectID: 'project',
      directory: ROOT,
      title: 'Step files',
      version: '2',
      time: { created: CREATED, updated: CREATED },
    },
    initialMessages: messages,
    status: options.busy ? { type: 'busy' as const } : { type: 'idle' as const },
  };
}

async function open(page: Page, busy: boolean) {
  await page.setViewportSize({ width: 480, height: 900 });
  await installPlaybackCapture(page, capture({ busy }));
  await page.goto('/e2e/harness/index.html?scenario=session-playback&deferParts=0');
  await expect(page.locator('[data-msg-id="assistant-1"]')).toBeVisible();
}

async function screenshot(page: Page, name: string) {
  const directory = process.env.VARRO_STEP_FILES_SCREENSHOTS;
  if (!directory) return;
  // Let disclosure fade-ins reach their final frame.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const started = performance.now();
        const tick = () =>
          performance.now() - started > 300 ? resolve() : requestAnimationFrame(tick);
        requestAnimationFrame(tick);
      })
  );
  await page.screenshot({ path: `${directory}/${name}.png` });
}

test('recorded shell-step files collapse into Explored and expand like edit rows', async ({
  page,
}) => {
  await open(page, false);
  const summary = page.locator('.assistant-activity-summary').first();
  await expect(summary.locator('.assistant-activity-summary-text')).toHaveAttribute(
    'aria-label',
    'Explored: 2 edits, 1 command'
  );
  await screenshot(page, 'collapsed');

  await summary.click();
  const details = page.locator('.assistant-activity-details');
  // Counts arrive with the deferred details, for every mounted row.
  await expect(details.locator('.file-change-card-header')).toHaveText([
    /Edited:.*src\/server\.ts.*\+2-1/,
    /Edited:.*src\/server\.test\.ts.*\+1-1/,
  ]);

  const others = details.getByRole('button', { name: '3 other files changed during this step' });
  await expect(others).toHaveAttribute('aria-expanded', 'false');
  await others.click();

  await expect(details.locator('.step-other-files-detail .file-change-card-header')).toHaveText([
    /Edited:.*docs\/usage\.md.*\+1-0/,
  ]);
  await expect(details.locator('.step-other-files-unlisted')).toHaveText(
    '2 more files are not listed.'
  );
  await screenshot(page, 'expanded');

});

test('a running step keeps its recorded edits inline with diffs', async ({ page }) => {
  await open(page, true);
  await page.evaluate(() =>
    window.postMessage(
      {
        type: 'config/update',
        payload: {
          desktopSessionPaneSide: 'left',
          defaultPermissionMode: 'default',
          chatFontSize: 13,
          chatEditorFontSize: 12,
          chatFontFamily: 'default',
          showFileDiffs: true,
        },
      },
      '*'
    )
  );
  await expect(page.locator('.diff-view-file')).toHaveCount(2);
  await expect(page.locator('.diff-view-file').first()).toContainText('const followed = true;');
  // The unexplained changes stay a closed, separate row below the edits.
  await expect(
    page.getByRole('button', { name: '3 other files changed during this step' })
  ).toHaveAttribute('aria-expanded', 'false');
  await screenshot(page, 'inline');
});
