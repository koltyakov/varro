import type { Page } from '@playwright/test';
import type { ServerEvent } from '../../src/shared/protocol';
import type { MessageEntry, ToolPart } from '../../src/webview/types';

const SESSION = 'session-rapid-streaming-jitter';

/**
 * Tool timing in milliseconds, recorded from a live turn. Its first step wrote a paragraph and ran
 * eight tools within 90 ms, and the next step ran eight more. `seen` is when the completion reached
 * the transcript: the first step's commands finished separately but arrived together.
 */
const RECORDED_BURSTS = [
  [
    { tool: 'bash', input: 'git status --short --branch', start: 2, end: 86, seen: 86 },
    { tool: 'bash', input: 'git remote -v', start: 5, end: 73, seen: 86 },
    { tool: 'bash', input: 'git branch -avv', start: 10, end: 84, seen: 86 },
    { tool: 'glob', input: '**/CONTRIBUTING*', start: 11, end: 42, seen: 42 },
    { tool: 'read', input: '/workspace/.github', start: 15, end: 36, seen: 36 },
    { tool: 'bash', input: 'which gh node bun', start: 23, end: 69, seen: 86 },
    { tool: 'read', input: '/workspace/src/stats.ts', start: 29, end: 50, seen: 50 },
    { tool: 'read', input: '/workspace/src/toolbar.ts', start: 37, end: 53, seen: 53 },
  ],
  [
    { tool: 'bash', input: 'gh repo view --json parent', start: 3, end: 551, seen: 551 },
    { tool: 'read', input: '/workspace/src/main.ts', start: 11, end: 15, seen: 15 },
    { tool: 'read', input: '/workspace/src/style.css', start: 21, end: 27, seen: 27 },
    { tool: 'read', input: '/workspace/.github/workflows', start: 24, end: 35, seen: 35 },
    { tool: 'bash', input: 'python3 -c "import playwright"', start: 29, end: 210, seen: 210 },
    { tool: 'read', input: '/workspace/cache', start: 33, end: 74, seen: 74 },
    { tool: 'bash', input: 'node --version', start: 36, end: 114, seen: 114 },
    { tool: 'read', input: '/workspace/package.json', start: 65, end: 73, seen: 73 },
  ],
] as const;

export interface BurstFrame {
  at: number;
  gap: number;
  reserve: number;
  /** Viewport tops of the text that precedes the burst, its Explored line and the tool row. */
  text: number | null;
  summary: number | null;
  tool: number | null;
  toolLabel: string;
}

declare global {
  interface Window {
    toolBurstFrames: BurstFrame[];
  }
}

const TEXT =
  'I will check the upstream branch and contribution rules, then keep the change focused on the three readings. I will use the actual toolbar for the images so reviewers can see the fix with the same values before and after.';

/** Opens the streaming fixture and samples its geometry after every frame. */
export async function openToolBurstFixture(page: Page) {
  await page.setViewportSize({ width: 1125, height: 1076 });
  await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
  const list = page.locator('.interactive-list');
  await list.waitFor();
  await page.waitForTimeout(500);
  await list.evaluate((element) => {
    const frames: BurstFrame[] = [];
    window.toolBurstFrames = frames;
    const sample = () => {
      const top = (target: Element | null | undefined) =>
        target?.getBoundingClientRect().top ?? null;
      const row = element.querySelector('[data-msg-id="burst-step-0"]');
      const tool = element.querySelector('.assistant-active-activity-item');
      frames.push({
        at: performance.now(),
        gap: element.scrollHeight - element.clientHeight - element.scrollTop,
        reserve: [
          ...element.querySelectorAll(
            '.append-scroll-bottom-reserve, .activity-exit-bottom-reserve'
          ),
        ].reduce((sum, spacer) => sum + spacer.getBoundingClientRect().height, 0),
        text: top(row?.querySelector('[data-assistant-render-key="part:burst-text"]')),
        summary: top(row?.querySelector('.assistant-activity-summary')),
        tool: top(tool),
        toolLabel: tool?.textContent?.trim() ?? '',
      });
    };
    const tick = () => {
      setTimeout(sample, 0);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

/** Publishes an assistant step and its recorded tools. The first step starts with its text. */
export async function replayToolBurst(page: Page, step: 0 | 1) {
  await page.evaluate(
    async ({ sessionID, tools, prefix, text }) => {
      // SAFETY: The isolated browser fixture installs this event transport and canonical store.
      const harness = (
        window as typeof window & {
          __varroE2E: {
            replayServerEvent(event: ServerEvent): void;
            getSessionMessages(id: string): MessageEntry[];
          };
        }
      ).__varroE2E;
      const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
      const messageID = `burst-${prefix}`;
      const previous = harness.getSessionMessages(sessionID).at(-1)!;
      harness.replayServerEvent({
        type: 'message.updated',
        properties: { info: { ...previous.info, id: messageID, time: { created: Date.now() } } },
      });
      if (text) {
        harness.replayServerEvent({
          type: 'message.part.updated',
          properties: { part: { id: 'burst-text', messageID, sessionID, type: 'text', text } },
        });
        await wait(1_280);
      }
      const origin = Date.now();
      const publish = (index: number, completed: boolean) => {
        const { tool, input: value, start, end } = tools[index]!;
        const input =
          tool === 'bash'
            ? { command: value }
            : tool === 'glob'
              ? { pattern: value }
              : { filePath: value };
        const part: ToolPart = {
          id: `burst-tool-${prefix}-${index}`,
          messageID,
          sessionID,
          type: 'tool',
          tool,
          callID: `burst-call-${prefix}-${index}`,
          state: completed
            ? {
                status: 'completed',
                input,
                title: value,
                output: 'Done',
                metadata: {},
                time: { start: origin + start, end: origin + end },
              }
            : { status: 'running', input, time: { start: origin + start } },
        };
        harness.replayServerEvent({ type: 'message.part.updated', properties: { part } });
      };
      // One task per moment, so that tools seen together stay together on a slow machine.
      for (const at of [...new Set(tools.flatMap(({ start, seen }) => [start, seen]))].toSorted(
        (a, b) => a - b
      )) {
        await wait(origin + at - Date.now());
        for (const [index, { start, seen }] of tools.entries()) {
          if (start === at) publish(index, false);
          if (seen === at) publish(index, true);
        }
      }
    },
    {
      sessionID: SESSION,
      tools: [...RECORDED_BURSTS[step]],
      prefix: `step-${step}`,
      text: step === 0 ? TEXT : '',
    }
  );
}

/** Marks a moment so that later frames can be read separately. */
export async function markFrames(page: Page) {
  return page.evaluate(() => window.toolBurstFrames.length);
}

export async function readFrames(page: Page, from = 0): Promise<BurstFrame[]> {
  return page.evaluate((start) => window.toolBurstFrames.slice(start), from);
}
