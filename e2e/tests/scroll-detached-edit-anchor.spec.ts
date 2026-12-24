import { writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { createBurstCapture } from '../../scripts/ai-streaming-burst-fixture.mjs';
import type { ServerEvent } from '../../src/shared/protocol';
import type { AssistantMessage, MessageEntry } from '../../src/webview/types';
import {
  getListDistanceFromBottom,
  installPlaybackCapture,
  postWebviewMessage,
  waitForAnimationFrames,
} from './helpers';

function edit(
  lead: AssistantMessage,
  step: number,
  status: 'pending' | 'completed'
): MessageEntry<AssistantMessage> {
  const id = `patch-${step}`;
  const created = lead.time.created + step * 3;
  const patchText = [
    '*** Begin Patch',
    ...[1, 2, 3].flatMap((file) => [
      `*** Update File: src/report-${file}.ts`,
      '@@',
      ...Array.from({ length: 8 }, (_, line) => `+export const item${step}_${line} = ${line};`),
    ]),
    '*** End Patch',
  ].join('\n');
  return {
    info: {
      ...lead,
      id,
      finish: status === 'pending' ? undefined : 'tool-calls',
      time: status === 'pending' ? { created } : { created, completed: created + 1 },
    },
    parts: [
      {
        id: `call-${step}`,
        callID: `call-${step}`,
        sessionID: lead.sessionID,
        messageID: id,
        type: 'tool',
        tool: 'patch',
        state:
          status === 'pending'
            ? { status, input: {}, raw: '' }
            : {
                status,
                input: { patchText },
                title: 'patch',
                output: 'Done',
                metadata: {},
                time: { start: created, end: created + 1 },
              },
      },
    ],
  };
}

// Different wheel distances exercise different sums of fractional row corrections.
for (const { status, wheel } of [
  { status: 'pending', wheel: 96 },
  { status: 'completed', wheel: 180 },
] as const) {
  test(`a ${status} patch preserves the painted wheel destination after overscan mounts`, async ({
    page,
  }, testInfo) => {
    const { session, initialMessages, initialStatus } = createBurstCapture('tool-handoffs');
    // Short history rows make one wheel step mount several fractional-height rows above
    // the reader. The viewport cuts off the prompt, so the response is the first fully
    // visible row.
    for (const row of initialMessages.slice(0, -2)) {
      const part = row.parts[0]!;
      if (part.type === 'text') part.text = 'Short line.';
    }
    const prompt = initialMessages.at(-2)!.parts[0]!;
    const lead = initialMessages.at(-1)!.info;
    if (prompt.type !== 'text' || lead.role !== 'assistant') throw new Error('Missing burst turn');
    prompt.text = 'Review changes to the three reports. '.repeat(30);
    lead.time.completed = lead.time.created + 1;
    lead.finish = 'tool-calls';
    initialMessages.push(edit(lead, 1, 'completed'));
    const nextEdit = edit(lead, 2, status);
    await page.setViewportSize({ width: 486, height: 675 });
    await installPlaybackCapture(page, { session, initialMessages, status: initialStatus });
    await page.goto('/e2e/harness/index.html?scenario=session-playback');
    const list = page.locator('.interactive-list');
    const marker = list.locator(`[data-msg-id="${lead.id}"] .rendered-markdown p`);
    await expect(marker).toContainText('BURST-LEAD-MARKER');
    const showDiffs = (showFileDiffs: boolean) =>
      postWebviewMessage(page, {
        type: 'config/update',
        payload: {
          desktopSessionPaneSide: 'left',
          defaultPermissionMode: 'default',
          chatFontSize: 13,
          chatEditorFontSize: 12,
          chatFontFamily: 'default',
          showFileDiffs,
        },
      });
    await showDiffs(true);
    await expect(list.locator('.diff-view-file')).toHaveCount(3);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    await waitForAnimationFrames(page, 12);
    const firstRow = list.locator('[data-msg-id]').first();
    const before = await firstRow.getAttribute('data-msg-id');
    const box = (await list.boundingBox())!;
    await page.mouse.move(box.x + box.width - 27, box.y + box.height / 2);
    await page.mouse.wheel(0, -wheel);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThanOrEqual(wheel - 1);
    await expect(firstRow).not.toHaveAttribute('data-msg-id', before!);
    await waitForAnimationFrames(page, 12);
    const request = list.locator(`[data-msg-id="${lead.parentID}"] .user-message-card`);
    await expect(request).toBeInViewport();
    await expect(request).not.toBeInViewport({ ratio: 1 });
    await expect(marker).toBeInViewport({ ratio: 1 });

    const frames = await marker.evaluate(async (paragraph, next) => {
      // SAFETY: Only the isolated session-playback page provides this event transport.
      const harness = (
        window as typeof window & { __varroE2E: { replayServerEvent(event: ServerEvent): void } }
      ).__varroE2E;
      const scroller = paragraph.closest<HTMLElement>('.interactive-list')!;
      const sample = () => ({
        top: paragraph.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
        connected: paragraph.isConnected,
        scrollTop: scroller.scrollTop,
        height: scroller.scrollHeight,
      });
      const samples = [sample()];
      harness.replayServerEvent({ type: 'message.updated', properties: { info: next.info } });
      harness.replayServerEvent({
        type: 'message.part.updated',
        properties: { part: next.parts[0]! },
      });
      for (let i = 0; i < 30; i++) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        samples.push(sample());
      }
      return samples;
    }, nextEdit);
    await writeFile(testInfo.outputPath('detached-frames.json'), JSON.stringify(frames));
    await expect(list.locator('.diff-view-file')).toHaveCount(3);
    if (status === 'pending') {
      await expect(list.locator(`[data-msg-id="${nextEdit.info.id}"]`)).toBeAttached();
    } else {
      // The completed patch must reach all three owners without adding another preview.
      await showDiffs(false);
      await expect(
        list.locator('.file-edit-diff-stats[title="Combined from 2 edits"]')
      ).toHaveCount(3);
    }
    const baseline = frames[0]!;
    expect(frames.every((frame) => frame.connected && frame.height === baseline.height)).toBe(true);
    const movement = Math.max(...frames.map((frame) => Math.abs(frame.top - baseline.top)));
    expect(
      movement,
      `A ${status} patch moved the detached paragraph in CSS pixels`
    ).toBeLessThanOrEqual(0.5);
  });
}
