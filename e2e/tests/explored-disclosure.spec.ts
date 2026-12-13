import { expect, test, type Page } from '@playwright/test';
import type { ServerEvent } from '../../src/shared/protocol';
import type { AssistantMessage, MessageEntry, Part } from '../../src/webview/types';
import { installPlaybackCapture, waitForAnimationFrames } from './helpers';

const sessionID = 'explored-disclosure';
const userID = 'explored-user';
const noticeID = 'explored-notice';
const created = 1_780_000_000_000;

const assistantInfo = (id: string, parentID: string, completed: boolean): AssistantMessage => {
  const info: AssistantMessage = {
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
  };
  if (completed) {
    info.time.completed = created + 1;
    info.finish = 'tool-calls';
  }
  return info;
};

const reasoning = (messageID: string, id: string, text: string): Part => ({
  id,
  messageID,
  sessionID,
  type: 'reasoning',
  text,
  time: { start: 1, end: 2 },
});

const tool = (
  messageID: string,
  id: string,
  name: 'read' | 'bash' | 'edit',
  input: Record<string, string>,
  title: string
): Part => ({
  id,
  messageID,
  sessionID,
  type: 'tool',
  tool: name,
  callID: id,
  state: {
    status: 'completed',
    input,
    output: 'ok',
    title,
    metadata: {},
    time: { start: 1, end: 2 },
  },
});

const read = (messageID: string, id: string, file: string) =>
  tool(messageID, id, 'read', { filePath: `/workspace/${file}` }, file);
const bash = (messageID: string, id: string, command: string) =>
  tool(messageID, id, 'bash', { command, description: command }, command);
const edit = (messageID: string, id: string, file: string) =>
  tool(
    messageID,
    id,
    'edit',
    { filePath: `/workspace/${file}`, oldString: 'a', newString: 'b\nc' },
    file
  );

/** Replays one assistant step as a single burst, optionally followed by more events. */
const stepEvents = (
  id: string,
  parentID: string,
  parts: Part[],
  after: ServerEvent[] = []
): ServerEvent[] => [
  { type: 'message.updated', properties: { info: assistantInfo(id, parentID, false) } },
  ...parts.map((part): ServerEvent => ({ type: 'message.part.updated', properties: { part } })),
  { type: 'message.updated', properties: { info: assistantInfo(id, parentID, true) } },
  ...after,
];

// A completed background shell arrives as a synthetic user message between continuation steps.
const noticeEvents: ServerEvent[] = [
  {
    type: 'message.updated',
    properties: {
      info: {
        id: noticeID,
        sessionID,
        role: 'user',
        time: { created: created + 5 },
        agent: 'build',
        model: { providerID: 'openai', modelID: 'gpt-5' },
      },
    },
  },
  {
    type: 'message.part.updated',
    properties: {
      part: {
        id: 'explored-notice-text',
        messageID: noticeID,
        sessionID,
        type: 'text',
        synthetic: true,
        text: '<background-result kind="shell" id="bg" state="completed" command="node ../controls.cjs plain">\nDone\n</background-result>',
      },
    },
  },
];

async function replay(page: Page, events: ServerEvent[]) {
  await page.evaluate((serverEvents) => {
    // SAFETY: The isolated E2E page installs this fixture-only transport.
    const harness = (
      window as Window & { __varroE2E?: { replayServerEvent(event: ServerEvent): void } }
    ).__varroE2E!;
    for (const event of serverEvents) harness.replayServerEvent(event);
  }, events);
}

async function waitForSettledActivity(page: Page) {
  await expect(page.locator('.assistant-active-activity-tray')).toHaveCount(0);
  await waitForAnimationFrames(page, 4);
}

test('a background notice burst keeps Explored headers above every member they expand', async ({
  page,
}) => {
  await page.setViewportSize({ width: 490, height: 900 });
  const initialMessages: MessageEntry[] = [
    {
      info: {
        id: userID,
        sessionID,
        role: 'user',
        time: { created: created - 1 },
        agent: 'build',
        model: { providerID: 'openai', modelID: 'gpt-5' },
      },
      parts: [{ id: 'explored-prompt', messageID: userID, sessionID, type: 'text', text: 'Go.' }],
    },
  ];
  await installPlaybackCapture(page, {
    session: {
      id: sessionID,
      projectID: 'project-test',
      directory: '/workspace',
      title: 'Explored disclosure',
      version: '1.0.0',
      time: { created, updated: created },
    },
    initialMessages,
  });
  await page.goto('/e2e/harness/index.html?scenario=session-playback');
  await expect(page.locator(`[data-msg-id="${userID}"]`)).toBeVisible();
  await replay(page, [
    { type: 'session.status', properties: { sessionID, status: { type: 'busy' } } },
  ]);

  // The notice lands while this step's activity is still paced, so it reaches Explored first.
  await replay(
    page,
    stepEvents(
      'a1',
      userID,
      [
        {
          id: 'a1-text',
          messageID: 'a1',
          sessionID,
          type: 'text',
          text: 'The full rerun passed. I reproduced it and am testing a fix.',
          time: { start: 1, end: 2 },
        },
        reasoning('a1', 'a1-r1', 'Designing regression'),
        read('a1', 'a1-read1', 'e2e/tests/scroll-diff-preview.spec.ts'),
        read('a1', 'a1-read2', 'scripts/vscode-launch-process.mjs'),
        bash('a1', 'a1-bash1', 'git log -2 --oneline'),
        bash('a1', 'a1-bash2', "rg -n 'setAutoScroll' docs"),
      ],
      noticeEvents
    )
  );
  // The first paced thought previews while the notice already owns the Explored header.
  await expect(page.locator('.assistant-active-activity-tray')).toBeVisible();
  await waitForSettledActivity(page);
  await replay(
    page,
    stepEvents('a2', noticeID, [
      reasoning('a2', 'a2-r1', 'Inspecting remote CSS differences'),
      edit('a2', 'a2-edit', 'e2e/tests/scroll-diff-preview.spec.ts'),
    ])
  );
  await waitForSettledActivity(page);
  await replay(
    page,
    stepEvents('a3', noticeID, [
      reasoning('a3', 'a3-r1', 'Checking the reload path'),
      bash('a3', 'a3-bash1', 'npm test one'),
      reasoning('a3', 'a3-r2', 'Rechecking'),
      bash('a3', 'a3-bash2', 'npm test two'),
      bash('a3', 'a3-bash3', 'npm test three'),
    ])
  );
  await waitForSettledActivity(page);
  await replay(page, stepEvents('a4', noticeID, [edit('a4', 'a4-edit', 'src/MessageList.tsx')]));
  await replay(page, [
    { type: 'session.status', properties: { sessionID, status: { type: 'idle' } } },
  ]);
  await waitForSettledActivity(page);

  const summaries = page.locator('.interactive-list button.assistant-activity-summary');
  const details = page.locator('.interactive-list .assistant-activity-detail:visible');
  await expect(summaries).toHaveText([
    /Explored: 2 files, 2 thoughts, 2 commands, 1 action/,
    /Explored: 2 thoughts, 3 commands/,
  ]);

  // Opening the later summary must not open the earlier group.
  await summaries.nth(1).click();
  await waitForAnimationFrames(page, 6);
  await expect(summaries.nth(0)).toHaveAttribute('aria-expanded', 'false');
  await expect(summaries.nth(1)).toHaveAttribute('aria-expanded', 'true');
  await expect(details).toHaveCount(5);
  await expect(page.locator('[data-msg-id="a3"] .assistant-activity-detail')).toHaveCount(5);
  await summaries.nth(1).click();
  await expect(details).toHaveCount(0);

  // Opening the combined group shows every member below its one header.
  const headerTop = await summaries
    .first()
    .evaluate((button) => button.getBoundingClientRect().top);
  await summaries.nth(0).click();
  await waitForAnimationFrames(page, 6);
  await expect(summaries.nth(0)).toHaveAttribute('aria-expanded', 'true');
  await expect(summaries.nth(1)).toHaveAttribute('aria-expanded', 'false');
  await expect(details).toHaveCount(7);
  const header = page.locator('[data-msg-id="a1"] .assistant-activity-summary');
  await expect(header).toBeVisible();
  const bounds = await header.evaluate((button) => {
    const { top, bottom } = button.getBoundingClientRect();
    return { top, bottom };
  });
  expect(Math.abs(bounds.top - headerTop)).toBeLessThanOrEqual(1);
  const detailTops = await details.evaluateAll((items) =>
    items.map((item) => item.getBoundingClientRect().top)
  );
  expect(Math.min(...detailTops)).toBeGreaterThanOrEqual(bounds.bottom);
  await header.click();
  await expect(details).toHaveCount(0);
  await expect(header).toHaveAttribute('aria-expanded', 'false');
});
