import { expect, test } from '@playwright/test';
import type { ServerEvent } from '../../src/shared/protocol';
import type { AssistantMessage, MessageEntry, Session } from '../../src/webview/types';
import { installPlaybackCapture } from './helpers';

for (const measured of [false, true]) {
  for (const completion of [
    'batched notice',
    'split notice',
    'resume',
    'idle',
    'idle while scrolled up',
  ] as const) {
    test(`background completion preserves painted content: ${completion}, ${measured ? 'measured' : 'short'}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 486, height: 794 });
      const created = Date.now() - 10_000;
      const session: Session = {
        id: 'session-background-scroll',
        projectID: 'project-test',
        directory: '/workspace',
        title: 'Background scroll',
        version: '1.0.0',
        time: { created, updated: created },
      };
      const assistant: AssistantMessage = {
        id: 'background-answer',
        sessionID: session.id,
        role: 'assistant',
        parentID: 'background-prompt',
        time: { created, completed: created + 1000 },
        finish: 'stop',
        providerID: 'openai',
        modelID: 'gpt-5',
        mode: 'build',
        agent: 'build',
        path: { cwd: '/workspace', root: '/workspace' },
        cost: 0,
        tokens: { input: 42, output: 7, reasoning: 0, cache: { read: 0, write: 0 } },
      };
      const initialMessages: MessageEntry[] = [
        {
          info: {
            id: assistant.parentID,
            sessionID: session.id,
            role: 'user',
            time: { created },
            agent: 'build',
            model: { providerID: 'openai', modelID: 'gpt-5' },
          },
          parts: [
            {
              id: 'prompt-text',
              messageID: assistant.parentID,
              sessionID: session.id,
              type: 'text',
              text: 'Run the checks.',
            },
          ],
        },
        {
          info: assistant,
          parts: [
            {
              id: 'answer-text',
              messageID: assistant.id,
              sessionID: session.id,
              type: 'text',
              text: Array.from(
                { length: 22 },
                (_, index) =>
                  `Check ${index + 1} completed. The background checks are still running.`
              ).join('\n\n'),
            },
          ],
        },
      ];
      if (measured) {
        const history = Array.from({ length: 25 }, (_, index): MessageEntry[] => {
          const promptID = `history-prompt-${index}`;
          const answerID = `history-answer-${index}`;
          return [
            {
              info: {
                ...initialMessages[0]!.info,
                id: promptID,
                time: { created: created - (25 - index) * 3000 },
              },
              parts: [
                {
                  id: `${promptID}-text`,
                  messageID: promptID,
                  sessionID: session.id,
                  type: 'text',
                  text: `Check earlier result ${index}.`,
                },
              ],
            },
            {
              info: {
                ...assistant,
                id: answerID,
                parentID: promptID,
                time: {
                  created: created - (25 - index) * 3000 + 1000,
                  completed: created - (25 - index) * 3000 + 2000,
                },
              },
              parts: [
                {
                  id: `${answerID}-text`,
                  messageID: answerID,
                  sessionID: session.id,
                  type: 'text',
                  text: `Earlier result ${index} passed.`,
                },
              ],
            },
          ];
        }).flat();
        initialMessages.unshift(...history);
      }
      await installPlaybackCapture(page, { session, initialMessages });
      await page.goto('/e2e/harness/index.html?scenario=session-playback');
      await page.evaluate((sessionID) => {
        // SAFETY: This isolated page installs the production-event replay transport.
        const harness = (
          window as Window & { __varroE2E?: { replayServerEvent(event: ServerEvent): void } }
        ).__varroE2E;
        if (!harness) throw new Error('Missing playback harness');
        harness.replayServerEvent({
          type: 'session.status',
          properties: { sessionID, status: { type: 'busy', background: true } },
        });
      }, session.id);
      await expect(page.locator('.background-process')).toBeVisible();
      await expect
        .poll(() =>
          page
            .locator('.interactive-list')
            .evaluate((list) => list.scrollHeight - list.clientHeight - list.scrollTop)
        )
        .toBeLessThanOrEqual(1);
      await page.waitForTimeout(400);
      if (completion === 'idle while scrolled up') {
        await page.locator('.interactive-list').hover();
        await page.mouse.wheel(0, -120);
        await page.waitForTimeout(400);
      }
      const result = await page.evaluate(
        async ({ sessionID, assistant: resumedFrom, completion: ending }) => {
          // SAFETY: This isolated page installs the production-event replay transport.
          const harness = (
            window as Window & { __varroE2E?: { replayServerEvent(event: ServerEvent): void } }
          ).__varroE2E;
          const list = document.querySelector<HTMLElement>('.interactive-list');
          const marker = list?.querySelector<HTMLElement>(
            '[data-msg-id="background-answer"] .rendered-markdown p:last-child'
          );
          if (!harness || !list || !marker) throw new Error('Missing painted background marker');
          const sample = () => ({
            top: marker.getBoundingClientRect().top,
            scrollTop: list.scrollTop,
            background: !!list.querySelector('.background-process'),
            loading: list.querySelector('.interactive-loading-row')?.getBoundingClientRect().height,
            worked: list.querySelectorAll('.assistant-dialog-summary').length,
          });
          const samples = [sample()];
          if (ending === 'batched notice' || ending === 'split notice') {
            harness.replayServerEvent({
              type: 'message.updated',
              properties: {
                info: {
                  id: 'background-notice',
                  sessionID,
                  role: 'user',
                  time: { created: Date.now() },
                  agent: 'build',
                  model: { providerID: 'openai', modelID: 'gpt-5' },
                },
              },
            });
            if (ending === 'split notice') {
              await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
              samples.push(sample());
            }
            harness.replayServerEvent({
              type: 'message.part.updated',
              properties: {
                part: {
                  id: 'notice-text',
                  messageID: 'background-notice',
                  sessionID,
                  type: 'text',
                  synthetic: true,
                  text: '<shell id="background-shell" state="completed" command="npm test">\nAll checks passed.\n</shell>',
                },
              },
            });
          }
          harness.replayServerEvent({
            type: 'session.status',
            properties: {
              sessionID,
              status: { type: ending.startsWith('idle') ? 'idle' : 'busy' },
            },
          });
          if (!ending.startsWith('idle'))
            harness.replayServerEvent({
              type: 'message.updated',
              properties: {
                info: {
                  ...resumedFrom,
                  id: 'resumed-answer',
                  finish: undefined,
                  time: { created: Date.now() },
                },
              },
            });
          const deadline = performance.now() + 1200;
          while (performance.now() < deadline) {
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            samples.push(sample());
          }
          return { samples, connected: marker.isConnected };
        },
        { sessionID: session.id, assistant, completion }
      );
      await test.info().attach('background-handoff-frames', {
        body: JSON.stringify(result),
        contentType: 'application/json',
      });
      expect(result.connected).toBe(true);
      expect(result.samples.at(-1)?.background).toBe(false);
      expect(result.samples.at(-1)?.loading).toBe(24);
      const worked = result.samples[0]!.worked + (completion.startsWith('idle') ? 1 : 0);
      expect(result.samples.every((sample) => sample.worked <= worked)).toBe(true);
      expect(
        result.samples
          .slice(1)
          .filter((sample, index) => sample.top > result.samples[index]!.top + 0.1)
      ).toEqual([]);
      if (completion === 'idle while scrolled up') {
        // Nothing holds a detached reader's bottom, so neither direction may move.
        expect(result.samples.at(-1)!.top).toBeCloseTo(result.samples[0]!.top, 0);
        await expect(page.locator('.append-scroll-bottom-reserve')).toHaveCount(0);
      }
      if (completion !== 'resume') return;
      // The held height is only a stand-in. The resumed answer takes it over.
      await page.evaluate((sessionID) => {
        // SAFETY: This isolated page installs the production-event replay transport.
        const harness = (
          window as Window & { __varroE2E?: { replayServerEvent(event: ServerEvent): void } }
        ).__varroE2E!;
        harness.replayServerEvent({
          type: 'message.part.updated',
          properties: {
            part: {
              id: 'resumed-text',
              messageID: 'resumed-answer',
              sessionID,
              type: 'text',
              text: Array.from({ length: 6 }, (_, index) => `Resumed line ${index}.`).join('\n\n'),
            },
          },
        });
      }, session.id);
      await expect(page.getByText('Resumed line 5.')).toBeInViewport();
      await expect(page.locator('.append-scroll-bottom-reserve')).toHaveCount(0);
    });
  }
}
