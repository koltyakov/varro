import { writeFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { ExtensionMessage, ServerEvent } from '../../src/shared/protocol';
import type { AssistantMessage, MessageEntry, Part, ToolPart } from '../../src/webview/types';
import { installPlaybackCapture } from './helpers';

// Set to a directory to keep every sampled frame for inspection.
const PROBE_DIR = process.env.VARRO_GROUP_EDITS_PROBE;
// The full settings matrix takes several minutes; the default run keeps both transcript kinds
// with previews on and thinking collapsed.
const FULL_MATRIX = !!process.env.VARRO_GROUP_EDITS_MATRIX;

const PATCH_TEXT =
  '*** Begin Patch\n*** Update File: /workspace/src/bom.ts\n@@\n-const a = 1;\n+const a = 2;\n*** End Patch';

// Edit tool calls as each backend delivers them to the webview. OpenCode v2 projects claude-agent
// `edit`/`write` and OpenAI `patch` by name; OpenCode v1 OpenAI sessions use `apply_patch`.
// `grep` is the non-edit baseline that every edit must match when grouped.
const backendEdits = {
  'claude-agent-edit': {
    providerID: 'claude-agent',
    tool: 'edit',
    input: { path: '/workspace/src/bom.ts', oldString: 'const a = 1;', newString: 'const a = 2;' },
  },
  'claude-agent-write': {
    providerID: 'claude-agent',
    tool: 'write',
    input: { path: '/workspace/src/bom.ts', content: 'export const a = 2;\n' },
  },
  'v2-patch': { providerID: 'openai', tool: 'patch', input: { patchText: PATCH_TEXT } },
  'v1-apply_patch': { providerID: 'openai', tool: 'apply_patch', input: { patchText: PATCH_TEXT } },
  'grep-baseline': { providerID: 'claude-agent', tool: 'grep', input: { pattern: 'const a' } },
} as const;
type BackendEdit = keyof typeof backendEdits;

type Settings = {
  groupActiveEdits: boolean;
  showFileDiffs: boolean;
  expandThinking: boolean;
  /** Turns `groupActiveEdits` on while the edit runs, then off after it groups. */
  toggleMidTurn?: boolean;
};

type Sample = {
  time: number;
  markerTop: number | null;
  scrollTop: number;
  range: number;
  inline: number;
  tray: string[];
  summary: string[];
};

const combos: Array<{ backendEdit: BackendEdit; context: number; settings: Settings }> = [];
// SAFETY: The keys come from the literal object that defines BackendEdit.
for (const backendEdit of Object.keys(backendEdits) as BackendEdit[]) {
  // Short transcripts play measured entrances; long ones are virtualized.
  for (const context of [4, 40]) {
    for (const groupActiveEdits of [false, true]) {
      for (const showFileDiffs of FULL_MATRIX ? [false, true] : [true]) {
        for (const expandThinking of FULL_MATRIX ? [false, true] : [false]) {
          combos.push({
            backendEdit,
            context,
            settings: { groupActiveEdits, showFileDiffs, expandThinking },
          });
        }
      }
    }
  }
  combos.push({
    backendEdit,
    context: 40,
    settings: {
      groupActiveEdits: false,
      showFileDiffs: true,
      expandThinking: FULL_MATRIX,
      toggleMidTurn: true,
    },
  });
}

async function configure(page: Page, settings: Settings) {
  await page.evaluate((message) => window.postMessage(message, '*'), {
    type: 'config/update',
    payload: {
      groupActiveEdits: settings.groupActiveEdits,
      showFileDiffs: settings.showFileDiffs,
      expandThinking: settings.expandThinking,
      desktopSessionPaneSide: 'right',
      defaultPermissionMode: 'default',
      chatFontSize: 13,
      chatEditorFontSize: 13,
      chatFontFamily: '',
    },
  } satisfies ExtensionMessage);
}

for (const { backendEdit, context, settings } of combos) {
  const name = `${backendEdit} context=${context} group=${settings.groupActiveEdits}${settings.toggleMidTurn ? '+toggle' : ''} diffs=${settings.showFileDiffs} thinking=${settings.expandThinking}`;
  test(`keeps the transcript steady: ${name}`, async ({ page }) => {
    await page.setViewportSize({ width: 490, height: 640 });
    const { providerID, tool, input } = backendEdits[backendEdit];
    const isEdit = backendEdit !== 'grep-baseline';
    const sessionID = 'group-edits';
    const created = 1_780_000_000_000;
    const info: AssistantMessage = {
      id: 'context',
      sessionID,
      role: 'assistant',
      parentID: 'user-1',
      time: { created },
      providerID,
      modelID: 'model',
      mode: 'build',
      agent: 'build',
      path: { cwd: '/workspace', root: '/workspace' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    const messages: MessageEntry[] = [
      {
        info: {
          id: 'user-1',
          sessionID,
          role: 'user',
          time: { created: created - 1 },
          agent: 'build',
          model: { providerID, modelID: 'model' },
        },
        parts: [{ id: 'prompt-1', messageID: 'user-1', sessionID, type: 'text', text: 'Go.' }],
      },
      ...Array.from({ length: context }, (_, index) => ({
        info: { ...info, id: `context-${index}`, time: { created, completed: created + 1 } },
        parts: [
          {
            id: `context-${index}-text`,
            messageID: `context-${index}`,
            sessionID,
            type: 'text' as const,
            text: 'The build passed. The next step edits a source file. '.repeat(5),
          },
        ],
      })),
    ];
    await installPlaybackCapture(page, {
      session: {
        id: sessionID,
        projectID: 'project-test',
        directory: '/workspace',
        title: 'Group active edits',
        version: '1.0.0',
        time: { created, updated: created },
      },
      initialMessages: messages,
    });
    await page.goto('/e2e/harness/index.html?scenario=session-playback');
    const markerId = `context-${context - 1}`;
    await expect(page.locator(`[data-msg-id="${markerId}"]`)).toBeVisible();
    await configure(page, settings);

    const messageID = 'step';
    const stepInfo = { ...info, id: messageID, time: { created: Date.now() } };
    const reasoning = (text: string, ended: boolean): Part => ({
      id: 'thought',
      messageID,
      sessionID,
      type: 'reasoning',
      text,
      time: ended ? { start: 1, end: 2 } : { start: 1 },
    });
    const read = (done: boolean): ToolPart => ({
      id: 'read-call',
      messageID,
      sessionID,
      type: 'tool',
      tool: 'read',
      callID: 'read-call',
      state: done
        ? {
            status: 'completed',
            input: { filePath: '/workspace/src/bom.ts' },
            output: 'source',
            title: 'src/bom.ts',
            metadata: {},
            time: { start: 2, end: 3 },
          }
        : {
            status: 'running',
            input: { filePath: '/workspace/src/bom.ts' },
            title: 'src/bom.ts',
            time: { start: 2 },
          },
    });
    const edit = (done: boolean): ToolPart => ({
      id: 'edit-call',
      messageID,
      sessionID,
      type: 'tool',
      tool,
      callID: 'edit-call',
      state: done
        ? {
            status: 'completed',
            input,
            output: 'Done',
            title: tool,
            metadata: {},
            time: { start: 3, end: 4 },
          }
        : { status: 'running', input, title: tool, time: { start: 3 } },
    });
    const text = (value: string): Part => ({
      id: 'answer',
      messageID,
      sessionID,
      type: 'text',
      text: value,
    });
    const thought = 'I will read the file, then change the constant in place.';
    // Server events replay through the harness; `groupActiveEdits` steps change the setting.
    type Step = { at: number; event: ServerEvent } | { at: number; groupActiveEdits: boolean };
    const replayed = (at: number, event: ServerEvent): Step => ({ at, event });
    const timeline: Step[] = [
      replayed(0, { type: 'session.status', properties: { sessionID, status: { type: 'busy' } } }),
      replayed(0, { type: 'message.updated', properties: { info: stepInfo } }),
      replayed(0, {
        type: 'message.part.updated',
        properties: { part: reasoning(thought, false) },
      }),
      replayed(250, {
        type: 'message.part.updated',
        properties: { part: reasoning(`${thought} Keep the export name.`, true) },
      }),
      replayed(300, { type: 'message.part.updated', properties: { part: read(false) } }),
      replayed(600, { type: 'message.part.updated', properties: { part: read(true) } }),
      replayed(700, { type: 'message.part.updated', properties: { part: edit(false) } }),
      replayed(1_800, { type: 'message.part.updated', properties: { part: edit(true) } }),
      replayed(4_600, { type: 'message.part.updated', properties: { part: text('All done.') } }),
      replayed(4_800, {
        type: 'message.part.updated',
        properties: { part: text('All done. The edit is in place and the build passes.') },
      }),
    ];
    if (settings.toggleMidTurn) {
      timeline.push({ at: 1_400, groupActiveEdits: true }, { at: 4_200, groupActiveEdits: false });
      timeline.sort((left, right) => left.at - right.at);
    }

    const samples = await page.evaluate(
      async ({ events, marker }) => {
        // SAFETY: The isolated E2E page installs this fixture-only transport.
        const harness = (
          window as Window & { __varroE2E?: { replayServerEvent(event: ServerEvent): void } }
        ).__varroE2E!;
        const list = document.querySelector<HTMLElement>('.interactive-list')!;
        const painted = (element: Element) => {
          const rect = element.getBoundingClientRect();
          return rect.height > 0 && rect.width > 0;
        };
        const sample = (time: number) => {
          const markerRow = document.querySelector<HTMLElement>(`[data-msg-id="${marker}"]`);
          const stepRow = document.querySelector<HTMLElement>('[data-msg-id="step"]');
          return {
            time: Math.round(time),
            markerTop: markerRow ? markerRow.getBoundingClientRect().top : null,
            scrollTop: list.scrollTop,
            range: list.scrollHeight - list.clientHeight,
            inline: [
              ...(stepRow?.querySelectorAll('.assistant-file-edit-stack, .file-change-card') ?? []),
            ].filter(
              (card) =>
                painted(card) &&
                !card.closest('.assistant-activity-details') &&
                !card.closest('.assistant-active-activity-tray')
            ).length,
            tray: [...document.querySelectorAll('[data-activity-part-id]')]
              .filter(painted)
              .map((item) => item.getAttribute('data-activity-part-id')!),
            summary: [...(stepRow?.querySelectorAll('.assistant-activity-summary') ?? [])]
              .filter(painted)
              .map((summary) => summary.textContent?.trim() ?? ''),
          };
        };
        const started = performance.now();
        const result = [sample(0)];
        let next = 0;
        while (performance.now() - started < 6_500) {
          const elapsed = performance.now() - started;
          while (next < events.length && events[next]!.at <= elapsed) {
            const step = events[next]!;
            if ('event' in step) harness.replayServerEvent(step.event);
            else
              window.postMessage(
                {
                  type: 'config/update',
                  payload: {
                    groupActiveEdits: step.groupActiveEdits,
                    desktopSessionPaneSide: 'right',
                    defaultPermissionMode: 'default',
                    chatFontSize: 13,
                    chatEditorFontSize: 13,
                    chatFontFamily: '',
                  },
                },
                '*'
              );
            next += 1;
          }
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          result.push(sample(performance.now() - started));
        }
        return result;
      },
      { events: timeline, marker: markerId }
    );
    if (PROBE_DIR)
      writeFileSync(
        `${PROBE_DIR}/${name.replaceAll(/[ =+]/g, '_')}.json`,
        JSON.stringify(samples, null, 1)
      );

    // Bottom-followed content may only move up; any frame that pushes it down is a jump back.
    const backward = samples.flatMap((current, index) => {
      const previous = samples[index - 1];
      if (!previous || current.markerTop === null || previous.markerTop === null) return [];
      const moved = current.markerTop - previous.markerTop;
      return moved > 0.5 ? [`${current.time}ms +${moved.toFixed(1)}px`] : [];
    });
    expect(backward, JSON.stringify(samples)).toEqual([]);

    // Once painted, the edit stays painted somewhere until the turn ends: inline, in the tray, or
    // counted by its Explored summary. A frame with none of them is a flicker.
    const counted = (sample: Sample) =>
      sample.summary.some((summary) => (isEdit ? /\bedits?\b/ : /\bsearch(es)?\b/).test(summary));
    const shown = (sample: Sample) =>
      sample.inline > 0 || sample.tray.includes('edit-call') || counted(sample);
    const firstShown = samples.findIndex(shown);
    expect(firstShown, JSON.stringify(samples)).toBeGreaterThanOrEqual(0);
    const gaps = samples
      .slice(firstShown)
      .filter((sample) => !shown(sample))
      .map((sample) => `${sample.time}ms`);
    expect(gaps, JSON.stringify(samples)).toEqual([]);

    // Grouped edits never paint as their own row; ungrouped edits never leave it.
    const final = samples.at(-1)!;
    if (settings.groupActiveEdits && isEdit) {
      expect(samples.filter((sample) => sample.inline > 0)).toEqual([]);
      expect(counted(final)).toBe(true);
    } else if (isEdit && !settings.toggleMidTurn) {
      expect(final.inline).toBeGreaterThan(0);
      expect(counted(final)).toBe(false);
    }
  });
}
