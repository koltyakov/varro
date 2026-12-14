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

// GPT and claude-agent can start several edits in one step. Grouped edits from one step share a
// tray block that only grows, then leaves in a single collapse; edits from separate steps still
// take the slot one at a time. Neither may leave more blank space than the tray it replaced.
const BURST_SIZE = 6;
for (const burstTool of ['apply_patch', 'edit'] as const) {
  for (const layout of ['parallel', 'steps'] as const) {
    for (const groupActiveEdits of [false, true]) {
      test(`keeps an edit burst steady: ${burstTool} ${layout} group=${groupActiveEdits}`, async ({
        page,
      }) => {
        await page.setViewportSize({ width: 490, height: 640 });
        const sessionID = 'edit-burst';
        const providerID = burstTool === 'edit' ? 'claude-agent' : 'openai';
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
        await installPlaybackCapture(page, {
          session: {
            id: sessionID,
            projectID: 'project-test',
            directory: '/workspace',
            title: 'Edit burst',
            version: '1.0.0',
            time: { created, updated: created },
          },
          initialMessages: [
            {
              info: {
                id: 'user-1',
                sessionID,
                role: 'user',
                time: { created: created - 1 },
                agent: 'build',
                model: { providerID, modelID: 'model' },
              },
              parts: [
                { id: 'prompt-1', messageID: 'user-1', sessionID, type: 'text', text: 'Go.' },
              ],
            },
            ...Array.from({ length: 40 }, (_, index) => ({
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
          ] satisfies MessageEntry[],
        });
        await page.goto('/e2e/harness/index.html?scenario=session-playback');
        await expect(page.locator('[data-msg-id="context-39"]')).toBeVisible();
        await configure(page, { groupActiveEdits, showFileDiffs: true, expandThinking: false });

        const messageFor = (index: number) => (layout === 'parallel' ? 'step-0' : `step-${index}`);
        const edit = (index: number, done: boolean): ToolPart => {
          const path = `/workspace/src/file-${index}.ts`;
          const input =
            burstTool === 'edit'
              ? { path, oldString: 'const a = 1;', newString: 'const a = 2;' }
              : {
                  patchText: `*** Begin Patch\n*** Update File: ${path}\n@@\n-const a = 1;\n+const a = 2;\n*** End Patch`,
                };
          return {
            id: `edit-${index}`,
            messageID: messageFor(index),
            sessionID,
            type: 'tool',
            tool: burstTool,
            callID: `edit-${index}`,
            state: done
              ? {
                  status: 'completed',
                  input,
                  output: 'Done',
                  title: burstTool,
                  metadata: {},
                  time: { start: 3, end: 4 },
                }
              : { status: 'running', input, title: burstTool, time: { start: 3 } },
          };
        };
        const timeline: Array<{ at: number; event: ServerEvent }> = [
          {
            at: 0,
            event: { type: 'session.status', properties: { sessionID, status: { type: 'busy' } } },
          },
        ];
        for (let index = 0; index < BURST_SIZE; index += 1) {
          const start = layout === 'parallel' ? 0 : index * 350;
          if (layout === 'steps' || index === 0)
            timeline.push({
              at: start,
              event: {
                type: 'message.updated',
                properties: {
                  info: { ...info, id: messageFor(index), time: { created: Date.now() + index } },
                },
              },
            });
          timeline.push(
            {
              at: start + 20,
              event: { type: 'message.part.updated', properties: { part: edit(index, false) } },
            },
            {
              at: start + (layout === 'parallel' ? 300 + index * 120 : 250),
              event: { type: 'message.part.updated', properties: { part: edit(index, true) } },
            }
          );
        }
        timeline.push({
          at: 4_000,
          event: {
            type: 'message.part.updated',
            properties: {
              part: {
                id: 'answer',
                messageID: messageFor(BURST_SIZE - 1),
                sessionID,
                type: 'text',
                text: 'All edits are in place.',
              },
            },
          },
        });
        timeline.sort((left, right) => left.at - right.at);

        const samples = await page.evaluate(async (steps) => {
          // SAFETY: The isolated E2E page installs this fixture-only transport.
          const harness = (
            window as Window & { __varroE2E?: { replayServerEvent(event: ServerEvent): void } }
          ).__varroE2E!;
          const marker = document.querySelector<HTMLElement>('[data-msg-id="context-39"]')!;
          const list = document.querySelector<HTMLElement>('.interactive-list')!;
          const blockIds = new WeakMap<Element, number>();
          let nextBlockId = 0;
          const blockId = (element: Element) => {
            if (!blockIds.has(element)) blockIds.set(element, ++nextBlockId);
            return blockIds.get(element)!;
          };
          const sample = (time: number) => {
            const trays = [...document.querySelectorAll('.assistant-active-activity-tray')];
            const view = list.getBoundingClientRect();
            const painted = (rect: DOMRect) =>
              rect.height > 0 && rect.bottom > view.top && rect.top < view.bottom;
            return {
              time: Math.round(time),
              markerTop: marker.getBoundingClientRect().top,
              markerPainted: painted(marker.getBoundingClientRect()),
              // Every burst card and diff the reader can see, by DOM identity.
              blocks: [
                ...document.querySelectorAll(
                  '[data-msg-id^="step-"] .file-change-card, [data-msg-id^="step-"] .file-change-inline-diffs'
                ),
              ].flatMap((element) => {
                const rect = element.getBoundingClientRect();
                return painted(rect) ? [[blockId(element), rect.top] as const] : [];
              }),
              trays: trays.length,
              trayHeight: Math.max(0, ...trays.map((tray) => tray.getBoundingClientRect().height)),
              trayItems: document.querySelectorAll(
                '.assistant-active-activity-tray [data-activity-part-id]:not(.is-exiting)'
              ).length,
              // Tool rows painted in flow: the summary row, or the visible edit row behind none.
              ...(() => {
                const summary = document.querySelector<HTMLElement>(
                  '.assistant-active-edit-summary'
                );
                const viewport = document.querySelector<HTMLElement>(
                  '.assistant-active-activity-items'
                );
                return {
                  header: summary?.textContent ?? '',
                  rowsHidden: viewport ? getComputedStyle(viewport).visibility === 'hidden' : false,
                };
              })(),
              reserve:
                document.querySelector('.append-scroll-bottom-reserve')?.getBoundingClientRect()
                  .height ?? 0,
              inline: document.querySelectorAll('[data-msg-id^="step-"] .assistant-file-edit-stack')
                .length,
              summary: [...document.querySelectorAll('.assistant-activity-summary')]
                .map((summary) => summary.textContent?.trim() ?? '')
                .join(' | '),
            };
          };
          const started = performance.now();
          const result = [sample(0)];
          let next = 0;
          while (performance.now() - started < 5_000) {
            const elapsed = performance.now() - started;
            while (next < steps.length && steps[next]!.at <= elapsed) {
              harness.replayServerEvent(steps[next]!.event);
              next += 1;
            }
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            result.push(sample(performance.now() - started));
          }
          return result;
        }, timeline);
        if (PROBE_DIR)
          writeFileSync(
            `${PROBE_DIR}/burst-${burstTool}-${layout}-group-${groupActiveEdits}.json`,
            JSON.stringify(samples, null, 1)
          );
        const evidence = JSON.stringify(samples);

        // Nothing painted may move backward. A card removed above a bottom-pinned viewport lets
        // Chromium clamp scrollTop, which keeps every painted row in place but moves the context
        // marker while it is offscreen, so the marker counts only while it is painted.
        const backward = samples.flatMap((current, index) => {
          const previous = samples[index - 1];
          if (!previous) return [];
          const jumps: string[] = [];
          const moved = current.markerTop - previous.markerTop;
          if ((previous.markerPainted || current.markerPainted) && moved > 0.5)
            jumps.push(`${current.time}ms +${moved.toFixed(1)}px`);
          for (const [id, top] of current.blocks) {
            const before = previous.blocks.find(([previousId]) => previousId === id);
            const blockMoved = before ? top - before[1] : 0;
            if (blockMoved > 0.5)
              jumps.push(`${current.time}ms block ${id} +${blockMoved.toFixed(1)}px`);
          }
          return jumps;
        });
        expect(backward, evidence).toEqual([]);
        const final = samples.at(-1)!;
        if (!groupActiveEdits) {
          expect(
            samples.filter((sample) => sample.trayItems > 0),
            evidence
          ).toEqual([]);
          expect(final.inline).toBeGreaterThan(0);
          return;
        }

        expect(Math.max(...samples.map((sample) => sample.trays)), evidence).toBeLessThanOrEqual(1);
        expect(final.summary).toContain(`${BURST_SIZE} edits`);
        expect(
          samples.filter((sample) => sample.inline > 0),
          evidence
        ).toEqual([]);
        // The bottom reserve only stands in for the tray that left, never for several of them.
        const tallestTray = Math.max(...samples.map((sample) => sample.trayHeight));
        expect(Math.max(...samples.map((sample) => sample.reserve)), evidence).toBeLessThanOrEqual(
          tallestTray + 16
        );
        if (layout === 'parallel') {
          // One block: its members only accumulate, and it empties in a single collapse.
          const counts = samples.map((sample) => sample.trayItems);
          const firstEmpty = counts.findIndex(
            (count, index) => index > 0 && count === 0 && counts[index - 1]! > 0
          );
          expect(firstEmpty, evidence).toBeGreaterThan(0);
          expect(Math.max(...counts), evidence).toBe(BURST_SIZE);
          for (let index = 1; index < firstEmpty; index += 1)
            expect(counts[index], evidence).toBeGreaterThanOrEqual(counts[index - 1]!);
          expect(Math.max(...counts.slice(firstEmpty)), evidence).toBe(0);
          // Edits across files are one standard tool row that states the file count: the block's
          // height never changes as files join, and its own file rows are never painted.
          const blockFrames = samples.filter((sample) => sample.trayItems > 0);
          const heights = blockFrames.map((sample) => sample.trayHeight);
          expect(Math.max(...heights) - Math.min(...heights), evidence).toBeLessThanOrEqual(0.5);
          expect(
            blockFrames
              .filter((sample) =>
                sample.trayItems === 1
                  ? sample.header !== '' || sample.rowsHidden
                  : !new RegExp(`^Edit(ing|ed)${sample.trayItems} files`).test(sample.header) ||
                    !sample.rowsHidden
              )
              .map((sample) => `${sample.time}ms ${sample.trayItems} "${sample.header}"`),
            evidence
          ).toEqual([]);
        }
      });
    }
  }
}

// GPT applies one patch to many files. Completed, its card splits into a card per file; the block
// stays one standard tool row that states the file count and line totals.
test('shows a multi-file patch as one tool row with its file count', async ({ page }) => {
  await page.setViewportSize({ width: 490, height: 640 });
  const sessionID = 'multi-file-patch';
  const created = 1_780_000_000_000;
  const info: AssistantMessage = {
    id: 'context',
    sessionID,
    role: 'assistant',
    parentID: 'user-1',
    time: { created },
    providerID: 'openai',
    modelID: 'model',
    mode: 'build',
    agent: 'build',
    path: { cwd: '/workspace', root: '/workspace' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
  await installPlaybackCapture(page, {
    session: {
      id: sessionID,
      projectID: 'project-test',
      directory: '/workspace',
      title: 'Multi-file patch',
      version: '1.0.0',
      time: { created, updated: created },
    },
    initialMessages: [
      {
        info: {
          id: 'user-1',
          sessionID,
          role: 'user',
          time: { created: created - 1 },
          agent: 'build',
          model: { providerID: 'openai', modelID: 'model' },
        },
        parts: [{ id: 'prompt-1', messageID: 'user-1', sessionID, type: 'text', text: 'Go.' }],
      },
      // A long transcript keeps the view pinned to the bottom, where an exit reserve applies.
      ...Array.from({ length: 30 }, (_, index) => ({
        info: { ...info, id: `context-${index}`, time: { created, completed: created + 1 } },
        parts: [
          {
            id: `context-${index}-text`,
            messageID: `context-${index}`,
            sessionID,
            type: 'text' as const,
            text: 'The labels are in eight modules. '.repeat(6),
          },
        ],
      })),
    ] satisfies MessageEntry[],
  });
  await page.goto('/e2e/harness/index.html?scenario=session-playback');
  await expect(page.locator('[data-msg-id="context-29"]')).toBeVisible();
  await configure(page, { groupActiveEdits: true, showFileDiffs: true, expandThinking: false });
  const patchText = [
    '*** Begin Patch',
    ...Array.from({ length: 8 }, (_, index) => [
      `*** Update File: /workspace/src/label-${index}.ts`,
      '@@',
      '-const label = "Todo";',
      '+const label = "ToDo";',
      '+export default label;',
    ]).flat(),
    '*** End Patch',
  ].join('\n');
  const patch = (done: boolean): ToolPart => ({
    id: 'patch',
    messageID: 'step',
    sessionID,
    type: 'tool',
    tool: 'apply_patch',
    callID: 'patch',
    state: done
      ? {
          status: 'completed',
          input: { patchText },
          output: 'Success',
          title: 'apply_patch',
          metadata: {},
          time: { start: Date.now() - 500, end: Date.now() },
        }
      : {
          status: 'running',
          input: { patchText },
          title: 'apply_patch',
          time: { start: Date.now() },
        },
  });
  const measure = await page.evaluate(
    async ({ events, completed }) => {
      // SAFETY: The isolated E2E page installs this fixture-only transport.
      const harness = (
        window as Window & { __varroE2E?: { replayServerEvent(event: ServerEvent): void } }
      ).__varroE2E!;
      for (const event of events) harness.replayServerEvent(event);
      const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      // Admission uses wall time, so ten frames can finish before the running row enters the tray.
      // Complete the patch on the first painted running row, then sample every transition frame.
      const deadline = performance.now() + 2_000;
      do {
        await frame();
        if (performance.now() > deadline)
          throw new Error('Running patch was not admitted to the tray');
      } while (!document.querySelector('.assistant-active-edit-summary'));
      harness.replayServerEvent(completed);
      const sample = () => ({
        header: document.querySelector('.assistant-active-edit-summary')?.textContent ?? '',
        trayHeight:
          document.querySelector('.assistant-active-activity-tray')?.getBoundingClientRect()
            .height ?? 0,
        reserve:
          document.querySelector('.append-scroll-bottom-reserve')?.getBoundingClientRect().height ??
          0,
        // Space below the summary row inside the tray; the file rows behind it must add none.
        belowRow: (() => {
          const tray = document.querySelector('.assistant-active-activity-tray');
          const row = document.querySelector('.assistant-active-edit-summary');
          return tray && row
            ? tray.getBoundingClientRect().bottom - row.getBoundingClientRect().bottom
            : 0;
        })(),
      });
      const samples = [sample()];
      // Follow the row until it settles into Explored, so its exit reserve is measured too.
      for (let index = 0; index < 120; index += 1) {
        await frame();
        samples.push(sample());
      }
      return samples;
    },
    {
      events: [
        { type: 'session.status', properties: { sessionID, status: { type: 'busy' } } },
        {
          type: 'message.updated',
          properties: { info: { ...info, id: 'step', time: { created: Date.now() } } },
        },
        { type: 'message.part.updated', properties: { part: patch(false) } },
      ] satisfies ServerEvent[],
      completed: {
        type: 'message.part.updated',
        properties: { part: patch(true) },
      } satisfies ServerEvent,
    }
  );
  const evidence = JSON.stringify(measure);
  expect(measure[0]!.header, evidence).toBe('Editing8 files');
  const completed = measure.filter((sample) => sample.header.startsWith('Edited'));
  expect(completed.length, evidence).toBeGreaterThan(0);
  expect(Math.max(...measure.map((sample) => sample.belowRow)), evidence).toBeLessThanOrEqual(0.5);
  for (const sample of completed) {
    expect(sample.header, evidence).toBe('Edited8 files+16-8');
    expect(sample.trayHeight, evidence).toBeCloseTo(measure[0]!.trayHeight, 0);
  }
  // Once the row moves to Explored, the space held for it never exceeds the one row that left.
  expect(measure.at(-1)!.trayHeight, evidence).toBe(0);
  expect(Math.max(...measure.map((sample) => sample.reserve)), evidence).toBeLessThanOrEqual(
    measure[0]!.trayHeight + 16
  );
});

// Consecutive edits to one file merge into a single card when edits render inline. Grouped edits
// are activity rows instead: a later edit must not pull an already grouped edit out of Explored,
// paint it inline while the newcomer waits for the tray, or remove that row under a pinned view.
for (const sameFileTool of ['edit', 'apply_patch'] as const) {
  for (const layout of ['one-step', 'steps'] as const) {
    test(`keeps same-file edits grouped: ${sameFileTool} ${layout}`, async ({ page }) => {
      await page.setViewportSize({ width: 490, height: 640 });
      const sessionID = 'same-file-edits';
      const providerID = sameFileTool === 'edit' ? 'claude-agent' : 'openai';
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
      await installPlaybackCapture(page, {
        session: {
          id: sessionID,
          projectID: 'project-test',
          directory: '/workspace',
          title: 'Same-file edits',
          version: '1.0.0',
          time: { created, updated: created },
        },
        initialMessages: [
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
          ...Array.from({ length: 40 }, (_, index) => ({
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
        ] satisfies MessageEntry[],
      });
      await page.goto('/e2e/harness/index.html?scenario=session-playback');
      await expect(page.locator('[data-msg-id="context-39"]')).toBeVisible();
      await configure(page, { groupActiveEdits: true, showFileDiffs: true, expandThinking: false });

      const messageFor = (index: number) => (layout === 'one-step' ? 'step-0' : `step-${index}`);
      const edit = (index: number, status: 'pending' | 'running' | 'completed'): ToolPart => {
        const path = '/workspace/src/same.ts';
        const input =
          sameFileTool === 'edit'
            ? { path, oldString: `const a = ${index};`, newString: `const a = ${index + 1};` }
            : {
                patchText: `*** Begin Patch\n*** Update File: ${path}\n@@\n-const a = ${index};\n+const a = ${index + 1};\n*** End Patch`,
              };
        return {
          id: `edit-${index}`,
          messageID: messageFor(index),
          sessionID,
          type: 'tool',
          tool: sameFileTool,
          callID: `edit-${index}`,
          state:
            status === 'completed'
              ? {
                  status,
                  input,
                  output: 'Done',
                  title: sameFileTool,
                  metadata: {},
                  time: { start: 3, end: 4 },
                }
              : status === 'running'
                ? { status, input, title: sameFileTool, time: { start: 3 } }
                : { status, input, raw: '' },
        };
      };
      // Recorded claude-agent steps edit one file about every 1.5 s and finish each edit in tens of ms.
      const timeline: Array<{ at: number; event: ServerEvent }> = [
        {
          at: 0,
          event: { type: 'session.status', properties: { sessionID, status: { type: 'busy' } } },
        },
      ];
      for (let index = 0; index < 3; index += 1) {
        const at = 300 + index * 1_450;
        if (layout === 'steps' || index === 0)
          timeline.push({
            at,
            event: {
              type: 'message.updated',
              properties: {
                info: { ...info, id: messageFor(index), time: { created: Date.now() + index } },
              },
            },
          });
        for (const [offset, status] of [
          [10, 'pending'],
          [26, 'running'],
          [42, 'completed'],
        ] as const)
          timeline.push({
            at: at + offset,
            event: { type: 'message.part.updated', properties: { part: edit(index, status) } },
          });
      }

      const samples = await page.evaluate(async (steps) => {
        // SAFETY: The isolated E2E page installs this fixture-only transport.
        const harness = (
          window as Window & { __varroE2E?: { replayServerEvent(event: ServerEvent): void } }
        ).__varroE2E!;
        const marker = document.querySelector<HTMLElement>('[data-msg-id="context-39"]')!;
        const sample = (time: number) => ({
          time: Math.round(time),
          markerTop: marker.getBoundingClientRect().top,
          inline: document.querySelectorAll('[data-msg-id^="step-"] .assistant-file-edit-stack')
            .length,
          summary: [
            ...document.querySelectorAll('[data-msg-id^="step-"] .assistant-activity-summary'),
          ]
            .map((summary) => summary.textContent?.trim() ?? '')
            .join(' | '),
          tray: [...document.querySelectorAll('[data-activity-part-id]')].map(
            (item) => item.getAttribute('data-activity-part-id') ?? ''
          ),
        });
        const started = performance.now();
        const result = [sample(0)];
        let next = 0;
        while (performance.now() - started < 5_200) {
          const elapsed = performance.now() - started;
          while (next < steps.length && steps[next]!.at <= elapsed)
            harness.replayServerEvent(steps[next++]!.event);
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          result.push(sample(performance.now() - started));
        }
        return result;
      }, timeline);
      if (PROBE_DIR)
        writeFileSync(
          `${PROBE_DIR}/same-file-${sameFileTool}-${layout}.json`,
          JSON.stringify(samples, null, 1)
        );
      const evidence = JSON.stringify(samples);

      expect(
        samples.filter((sample) => sample.inline > 0),
        evidence
      ).toEqual([]);
      const backward = samples.flatMap((current, index) => {
        const moved = current.markerTop - (samples[index - 1]?.markerTop ?? current.markerTop);
        return moved > 0.5 ? [`${current.time}ms +${moved.toFixed(1)}px`] : [];
      });
      expect(backward, evidence).toEqual([]);
      // Once Explored counts an edit, it keeps counting at least that many in every later frame.
      const editCount = (summary: string) => Number(/(\d+) edits?\b/.exec(summary)?.[1] ?? 0);
      let counted = 0;
      const dropped: string[] = [];
      for (const sample of samples) {
        const count = editCount(sample.summary);
        if (count < counted)
          dropped.push(`${sample.time}ms ${count}<${counted} "${sample.summary}"`);
        counted = Math.max(counted, count);
      }
      expect(dropped, evidence).toEqual([]);
      expect(counted, evidence).toBeGreaterThan(0);
      // Every edit takes the tray before it groups, like any other tool.
      for (let index = 0; index < 3; index += 1)
        expect(
          samples.some((sample) => sample.tray.includes(`edit-${index}`)),
          `edit-${index} never previewed: ${evidence}`
        ).toBe(true);
    });
  }
}
