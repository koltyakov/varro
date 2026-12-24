import { expect, test, type Page } from '@playwright/test';
import type { ServerEvent } from '../../src/shared/protocol';
import type { AssistantMessage, MessageEntry, ToolPart } from '../../src/webview/types';
import { installPlaybackCapture, waitForAnimationFrames } from './helpers';

const SESSION_ID = 'merged-edit-permission';
const CREATED = 1_780_000_000_000;
const OUTSIDE = '/outside/notes.md';

function step(id: string, completed: boolean): AssistantMessage {
  return {
    id,
    sessionID: SESSION_ID,
    role: 'assistant',
    parentID: 'user',
    time: completed ? { created: CREATED, completed: CREATED + 1 } : { created: CREATED + 2 },
    providerID: 'openai',
    modelID: 'gpt-5',
    mode: 'build',
    agent: 'build',
    path: { cwd: '/workspace', root: '/workspace' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
}

function edit(
  id: string,
  messageID: string,
  status: 'pending' | 'running' | 'completed',
  file = OUTSIDE
) {
  const input = { path: file, oldString: 'a', newString: 'b' };
  return {
    id,
    messageID,
    sessionID: SESSION_ID,
    type: 'tool',
    tool: 'edit',
    callID: `${id}-call`,
    state:
      status === 'pending'
        ? { status, input: {}, raw: '' }
        : status === 'running'
          ? { status, input, title: 'edit', time: { start: 1 } }
          : {
              status,
              input,
              output: 'Edited',
              title: 'edit',
              metadata: {
                files: [{ file, status: 'modified', additions: 1, deletions: 1 }],
              },
              time: { start: 1, end: 2 },
            },
  } satisfies ToolPart;
}

function partUpdated(part: ToolPart): ServerEvent {
  return { type: 'message.part.updated', properties: { part } };
}

function asked(id: string, permission: string, part: ToolPart): ServerEvent {
  return {
    type: 'permission.asked',
    properties: {
      id,
      sessionID: SESSION_ID,
      permission,
      patterns: [OUTSIDE],
      always: [],
      metadata: {},
      tool: { messageID: part.messageID, callID: part.callID },
    },
  };
}

function replied(id: string): ServerEvent {
  return {
    type: 'permission.replied',
    properties: { sessionID: SESSION_ID, requestID: id },
  };
}

function replay(page: Page, events: ServerEvent[]) {
  return page.evaluate((serverEvents) => {
    // SAFETY: The isolated E2E page installs this fixture-only transport.
    const harness = (
      window as Window & { __varroE2E?: { replayServerEvent(event: ServerEvent): void } }
    ).__varroE2E!;
    for (const event of serverEvents) harness.replayServerEvent(event);
  }, events);
}

async function open(page: Page, assistantParts: ToolPart[]) {
  await page.setViewportSize({ width: 490, height: 640 });
  const initialMessages: MessageEntry[] = [
    {
      info: {
        id: 'user',
        sessionID: SESSION_ID,
        role: 'user',
        time: { created: CREATED - 1 },
        agent: 'build',
        model: { providerID: 'openai', modelID: 'gpt-5' },
      },
      parts: [
        {
          id: 'prompt',
          messageID: 'user',
          sessionID: SESSION_ID,
          type: 'text',
          text: 'Edit the notes twice.',
        },
      ],
    },
    { info: step('step-1', true), parts: assistantParts },
  ];
  await installPlaybackCapture(page, {
    session: {
      id: SESSION_ID,
      projectID: 'project-test',
      directory: '/workspace',
      title: 'Edits outside the workspace',
      version: '1.0.0',
      time: { created: CREATED, updated: CREATED },
    },
    initialMessages,
  });
  await page.goto('/e2e/harness/index.html?scenario=session-playback');
  await expect(page.locator('[data-msg-id="step-1"]')).toBeVisible();
  await replay(page, [
    { type: 'session.status', properties: { sessionID: SESSION_ID, status: { type: 'busy' } } },
  ]);
}

// https://github.com/koltyakov/varro/issues/93: an edit outside the workspace asks for the folder,
// then for the edit. Repeated edits to one file share a card, which left the prompt without a row.
for (const status of ['pending', 'running'] as const) {
  test(`keeps every prompt visible for a repeated outside edit asked while ${status}`, async ({
    page,
  }) => {
    await open(page, [edit('edit-1', 'step-1', 'completed')]);
    const waiting = edit('edit-2', 'step-2', 'running');
    const prompt = page.locator('.permission-prompt');

    await replay(page, [
      { type: 'message.updated', properties: { info: step('step-2', false) } },
      partUpdated(edit('edit-2', 'step-2', status)),
      asked('ask-folder', 'external_directory', waiting),
    ]);
    await expect(prompt).toHaveCount(1);
    await expect(prompt).toContainText('external_directory');

    // The prompt used to vanish here, once the call's input matched the card above.
    await replay(page, [partUpdated(waiting)]);
    await waitForAnimationFrames(page, 30);
    await expect(prompt).toHaveCount(1);
    await expect(prompt.getByRole('button', { name: 'Allow once' })).toBeInViewport();

    await replay(page, [replied('ask-folder'), asked('ask-edit', 'edit', waiting)]);
    await waitForAnimationFrames(page, 30);
    await expect(prompt).toHaveCount(1);
    await expect(prompt).toContainText('edit');
    await expect(prompt).not.toContainText('external_directory');
    await expect(prompt.getByRole('button', { name: 'Allow once' })).toBeInViewport();

    await replay(page, [replied('ask-edit'), partUpdated(edit('edit-2', 'step-2', 'completed'))]);
    await expect(prompt).toHaveCount(0);
    await expect(page.locator('.file-change-card')).toHaveCount(1);
  });
}

test('keeps the prompt of the first parallel edit to one outside file visible', async ({
  page,
}) => {
  await open(page, [edit('edit-0', 'step-1', 'completed', '/outside/other.md')]);
  const first = edit('edit-1', 'step-2', 'running');
  const second = edit('edit-2', 'step-2', 'running');
  await replay(page, [
    { type: 'message.updated', properties: { info: step('step-2', false) } },
    partUpdated(first),
    partUpdated(second),
    asked('ask-first', 'edit', first),
    asked('ask-second', 'external_directory', second),
  ]);
  await waitForAnimationFrames(page, 30);
  const prompt = page.locator('.permission-prompt');
  await expect(prompt).toHaveCount(1);
  await expect(prompt.getByRole('button', { name: 'Allow once' })).toBeInViewport();

  await replay(page, [replied('ask-first')]);
  await waitForAnimationFrames(page, 30);
  await expect(prompt).toHaveCount(1);
  await expect(prompt).toContainText('external_directory');
  await expect(prompt.getByRole('button', { name: 'Allow once' })).toBeInViewport();
});
