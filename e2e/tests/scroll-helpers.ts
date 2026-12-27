import type { Locator, Page } from '@playwright/test';
import type { ServerEvent } from '../../src/shared/protocol';
import type { MessageEntry } from '../../src/webview/types';

export type StreamingPartTarget = {
  sessionID: string;
  messageID: string;
  partID: string;
};

export async function appendStreamingDelta(page: Page, target: StreamingPartTarget, delta: string) {
  await page.evaluate(
    ({ part, nextDelta }) => {
      window.postMessage(
        {
          type: 'server/event',
          payload: {
            type: 'message.part.delta',
            properties: {
              sessionID: part.sessionID,
              messageID: part.messageID,
              partID: part.partID,
              field: 'text',
              delta: nextDelta,
            },
          },
        },
        '*'
      );
    },
    { part: target, nextDelta: delta }
  );
}

export async function appendDeltaToLastLargeAssistant(page: Page, delta: string) {
  await appendStreamingDelta(
    page,
    {
      sessionID: 'session-large-transcript',
      messageID: 'message-large-assistant-239',
      partID: 'message-large-assistant-239-text-1',
    },
    delta
  );
}

export async function appendDeltaToRapidStreaming(page: Page, delta: string) {
  await appendStreamingDelta(
    page,
    {
      sessionID: 'session-rapid-streaming-jitter',
      messageID: 'message-rapid-assistant-streaming',
      partID: 'message-rapid-assistant-streaming-text-1',
    },
    delta
  );
}

export async function appendDeltaToMultiAgentStreaming(page: Page, delta: string) {
  await appendStreamingDelta(
    page,
    {
      sessionID: 'session-multi-agent-streaming',
      messageID: 'message-multi-agent-assistant-streaming',
      partID: 'message-multi-agent-assistant-streaming-text-1',
    },
    delta
  );
}

export async function appendDeltaToMultiAgentLargeStreaming(page: Page, delta: string) {
  await appendStreamingDelta(
    page,
    {
      sessionID: 'session-multi-agent-large-streaming',
      messageID: 'message-mla-assistant-streaming',
      partID: 'message-mla-assistant-streaming-text-1',
    },
    delta
  );
}

/** Replay repeated edits to a growing set of files. Deliver preference changes in the same
 * task as the edit: waiting even two frames between them misses the detached-scroll race. */
export function runDiffEditBurst(list: Locator, toggleDiffs: boolean) {
  return list.evaluate(async (element, toggle) => {
    const sessionID = 'session-diff-preview-large-transcript';
    const messageID = 'message-diff-preview-burst';
    // SAFETY: The large-transcript fixture installs these store updates before the test runs.
    const { __varroE2E: harness } = window as typeof window & {
      __varroE2E: {
        getSessionMessages(id: string): MessageEntry[];
        updateMessageInfo(info: MessageEntry['info']): void;
        updateMessagePart(part: MessageEntry['parts'][number]): void;
        updateSessionStatus(id: string, status: { type: 'busy' }): void;
      };
    };
    const info = {
      ...harness.getSessionMessages(sessionID).at(-1)!.info,
      id: messageID,
      finish: undefined,
      time: { created: Date.now() },
    };
    const emit = (payload: ServerEvent) =>
      window.postMessage({ type: 'server/event', payload }, '*');
    harness.updateMessageInfo(info);
    harness.updateSessionStatus(sessionID, { type: 'busy' });
    emit({ type: 'message.updated', properties: { info } });
    emit({ type: 'session.status', properties: { sessionID, status: { type: 'busy' } } });

    const sample = () => {
      const view = element.getBoundingClientRect();
      const rows = [...element.querySelectorAll<HTMLElement>('[data-msg-id]')].flatMap((row) => {
        const rect = row.getBoundingClientRect();
        return rect.height > 0 && rect.bottom > view.top && rect.top < view.bottom
          ? [{ id: row.dataset.msgId!, top: rect.top - view.top }]
          : [];
      });
      const keys = [...element.querySelectorAll('[data-assistant-render-key]')].map((node) =>
        node.getAttribute('data-assistant-render-key')
      );
      return {
        at: performance.now(),
        rows,
        duplicate: new Set(keys).size !== keys.length,
        top: element.scrollTop,
        gap: element.scrollHeight - element.clientHeight - element.scrollTop,
        held: element.hasAttribute('data-pointer-scroll-owned'),
        previews: element.querySelectorAll('.file-change-inline-diffs').length,
      };
    };
    const frames = [sample()];
    const updates = [];
    const observe = async (count: number) => {
      for (let frame = 0; frame < count; frame++) {
        await new Promise(requestAnimationFrame);
        frames.push(sample());
      }
    };
    for (let index = 0; index < 12; index++) {
      const id = `${messageID}-edit-${index}`;
      const fileCount = 1 + Math.floor(index / 3);
      const patchText = [
        '*** Begin Patch',
        ...Array.from({ length: fileCount }, (_, file) =>
          [
            `*** Update File: src/burst-${file}.ts`,
            '@@',
            `-export const value = 'burst-${index - 1}';`,
            `+export const value = 'burst-${index}';`,
          ].join('\n')
        ),
        '*** End Patch',
      ].join('\n');
      // Replace the last three running edits in place.
      for (const running of toggle && index >= 9 ? [true, false] : [false]) {
        const start = index * 2 + 1;
        const part: MessageEntry['parts'][number] = {
          id,
          sessionID,
          messageID,
          type: 'tool',
          callID: `${id}-call`,
          tool: 'apply_patch',
          state: running
            ? { status: 'running', input: { patchText }, time: { start } }
            : {
                status: 'completed',
                input: { patchText },
                output: 'Done',
                title: 'apply_patch',
                metadata: {},
                time: { start, end: start + 1 },
              },
        };
        harness.updateMessagePart(part);
        updates.push({ at: performance.now(), id, running, fileCount });
        emit({ type: 'message.part.updated', properties: { part } });
        if (toggle && (index === 3 || index === 8)) {
          window.postMessage(
            {
              type: 'config/update',
              payload: {
                desktopSessionPaneSide: 'left',
                defaultPermissionMode: 'default',
                chatFontSize: 13,
                chatEditorFontSize: 12,
                chatFontFamily: 'default',
                showFileDiffs: index === 8,
              },
            },
            '*'
          );
        }
        // The 15-update toggle burst must fit in one second, even at 30 fps.
        // Keep the two-frame cadence for continuous edits and touch momentum.
        await observe(toggle ? 1 : 2);
      }
    }
    // Sample all 120 frames across the burst and subsequent settlement.
    if (toggle) await observe(120 - updates.length);
    return { updates, frames };
  }, toggleDiffs);
}
