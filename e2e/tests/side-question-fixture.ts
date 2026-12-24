import type { Page } from '@playwright/test';
import type { ExtensionMessage, WebviewMessage } from '../../src/shared/protocol';

export type SideQuestionHarnessWindow = {
  __sendToExtension?: (message: WebviewMessage) => void;
  sideQuestionRequests?: Array<Extract<WebviewMessage, { type: 'api/request' }>['payload']>;
  sideQuestionTraffic?: WebviewMessage[];
};

/** A dialog below this width, and a column beside the chat from it. */
export const SIDE_COLUMN_MIN_WIDTH = 960;

/** How long a closed side question can be restored. */
export const SIDE_QUESTION_UNDO_MS = 5000;

export function sidePanel(page: Page) {
  return page.locator('.side-question-dialog');
}

/** The minimized or just closed side question above the composer. */
export function sideRow(page: Page) {
  return page.locator('.chat-side-question');
}

/** Connects to OpenCode V2 and holds side-question requests until the test answers them. */
export async function captureSideQuestions(page: Page) {
  await page.evaluate(() => {
    // SAFETY: The isolated harness owns this bridge and the intercepted synthetic requests.
    const host = window as SideQuestionHarnessWindow;
    const send = host.__sendToExtension;
    if (!send) throw new Error('Harness bridge missing');
    const requests: NonNullable<SideQuestionHarnessWindow['sideQuestionRequests']> = [];
    host.sideQuestionRequests = requests;
    const traffic: WebviewMessage[] = [];
    host.sideQuestionTraffic = traffic;
    host.__sendToExtension = (message) => {
      traffic.push(message);
      if (message.type === 'api/request' && message.payload.path.includes('/side-question')) {
        requests.push(message.payload);
        return;
      }
      send(message);
    };
    window.dispatchEvent(
      new MessageEvent('message', {
        data: {
          type: 'server/status',
          payload: { state: 'running', url: 'mock://opencode', apiVersion: 2 },
        } satisfies ExtensionMessage,
      })
    );
  });
}

/** Answers the latest captured request. */
export async function answerSideQuestion(
  page: Page,
  text = '**The default was missing.**\n\nNo files were changed.'
) {
  await page.evaluate((answer) => {
    // SAFETY: Requests are captured from the isolated harness bridge above.
    const request = (window as SideQuestionHarnessWindow).sideQuestionRequests?.at(-1);
    if (!request) throw new Error('No side question request');
    window.dispatchEvent(
      new MessageEvent('message', {
        data: {
          type: 'api/response',
          payload: { id: request.id, data: { text: answer } },
        } satisfies ExtensionMessage,
      })
    );
  }, text);
}
