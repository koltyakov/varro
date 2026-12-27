import { expect, test } from '@playwright/test';
import type { ServerEvent, WebviewMessage } from '../../src/shared/protocol';
import type { MessageEntry } from '../../src/webview/types';
import { getListDistanceFromBottom, waitForAnimationFrames } from './helpers';

test('an incoming prompt moves from the composer to one attributed read-only message', async ({
  page,
}) => {
  await page.setViewportSize({ width: 402, height: 780 });
  await page.goto(
    '/e2e/harness/index.html?scenario=tool-cards-large-transcript&activeTray=1&activeTrayIndex=69&activeTrayCount=1'
  );
  await expect(page.locator('.assistant-active-activity-item')).toHaveCount(1);
  const replay = (event: ServerEvent, message?: MessageEntry) =>
    page.evaluate(
      (snapshot) => {
        // SAFETY: The isolated E2E harness installs the event and history replay bridge.
        const harness = (
          window as typeof window & {
            __varroE2E: { replayServerEvent(event: ServerEvent, message?: MessageEntry): void };
          }
        ).__varroE2E;
        harness.replayServerEvent(snapshot.event, snapshot.message);
      },
      { event, message }
    );

  const sessionID = 'session-tool-cards-large-transcript';
  const originSessionID = 'ses_sender';
  const messageID = 'msg_from_sender';
  const time = { created: Date.now(), updated: Date.now() };
  const sender = {
    id: originSessionID,
    projectID: 'project-varro',
    directory: '/workspace/varro-remote',
    title: 'Offline testing',
    version: '2',
    time,
  };
  const opens: string[] = [];
  await page.exposeFunction('recordSenderOpen', (body: string) => opens.push(body));
  await page.evaluate((source) => {
    // SAFETY: Only the sender reference endpoint is stubbed in the isolated harness.
    const harness = window as typeof window & { recordSenderOpen(body: string): Promise<void> };
    const send = harness.__sendToExtension;
    harness.__sendToExtension = (message) => {
      // SAFETY: The harness sends typed webview messages through this callback.
      const request = message as WebviewMessage;
      if (
        request.type !== 'api/request' ||
        request.payload.path !== `/varro/session/${source.id}/reference`
      )
        return send?.(message);
      const { id, method, body } = request.payload;
      if (method === 'POST') void harness.recordSenderOpen(JSON.stringify(body));
      const data = method === 'GET' ? { ...source, external: true } : true;
      window.postMessage({ type: 'api/response', payload: { id, data } }, '*');
    };
  }, sender);
  const info = {
    id: messageID,
    sessionID,
    originSessionID,
    role: 'user' as const,
    time,
    agent: 'build',
    model: { providerID: 'test', modelID: 'test' },
  };
  const paragraph =
    'Please check the offline changes. ' +
    'Confirm the queued prompt survives reconnecting to the workspace. '.repeat(4);
  const text = paragraph + '\n\n' + 'Test the reconnect flow.\n'.repeat(60) + 'Report the result.';
  const parts: MessageEntry['parts'] = [
    { type: 'text', id: 'part_incoming', sessionID, messageID, text },
  ];
  await replay(
    { type: 'session.next.prompt.admitted', properties: { sessionID, messageID, originSessionID } },
    { info: { ...info, pendingDelivery: 'queue' }, parts }
  );
  const row = page.locator('.chat-queue-item[data-origin-session]');
  const card = page.locator('.cross-session-message');
  await expect(row).toBeVisible();
  await expect(row.locator('.session-sender-link')).toHaveText('varro-remote');
  await row.locator('.session-sender > .ui-icon').click();
  await row.locator('.chat-queue-label').click();
  await row.locator('.chat-queue-delivery-label').click();
  expect(opens).toEqual([]);
  await row.getByRole('button', { name: /Open sending session: Offline testing/ }).click();
  const reveal = JSON.stringify({ reveal: true });
  await expect.poll(() => opens).toEqual([reveal]);
  await expect(row).toBeVisible();
  await expect(row.locator('.chat-queue-delivery-label')).toHaveText('Queued');
  await expect(row.locator('.chat-steer-icon')).toHaveCount(0);
  await expect(card).toHaveCount(0);
  await replay(
    { type: 'session.next.prompted', properties: { sessionID, messageID } },
    { info, parts }
  );
  await expect(row).toHaveCount(0);
  await expect(card).toHaveCount(1);
  await expect(card).not.toHaveClass(/user-message-card-editable/);
  await expect(card.locator('.session-sender-link')).toHaveText('varro-remote');
  await card.locator('.session-sender-link').press('Enter');
  await expect.poll(() => opens).toEqual([reveal, reveal]);
  await expect(card).not.toContainText('Report the result.');
  const preview = card.locator('.cross-session-preview');
  await expect(preview).toContainText(paragraph.trim());
  await expect(preview).not.toContainText('…');
  const lines = await preview.evaluate(
    (element) =>
      element.getBoundingClientRect().height / parseFloat(getComputedStyle(element).lineHeight)
  );
  expect(lines).toBeCloseTo(4, 1);
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  expect(
    await page.locator('.interactive-list').evaluate((element) => element.scrollTop)
  ).toBeGreaterThan(500);
  const top = () => card.evaluate((element) => element.getBoundingClientRect().top);
  const before = await top();
  await card.getByRole('button', { name: 'Show more' }).click();
  await expect(card).toContainText('Report the result.');
  await expect(card.locator('.user-message-text-scroll')).toHaveCSS('max-height', 'none');
  await waitForAnimationFrames(page, 12);
  expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(1);
  expect(await getListDistanceFromBottom(page)).toBeGreaterThan(500);
  expect(
    await card.evaluate(
      (element) => element.parentElement!.clientWidth - element.getBoundingClientRect().width
    )
  ).toBeLessThanOrEqual(1);
  await card.getByRole('button', { name: 'Show less' }).click();
  await expect(preview).toBeVisible();
  const nextID = 'msg_paragraph';
  await replay(
    { type: 'session.next.prompted', properties: { sessionID, messageID: nextID } },
    {
      info: { ...info, id: nextID },
      parts: [
        { type: 'text', id: 'part_paragraph', sessionID, messageID: nextID, text: paragraph },
      ],
    }
  );
  await expect(card).toHaveCount(2);
  const more = card.last().getByRole('button', { name: 'Show more' });
  await expect(more).toBeVisible();
  await page.setViewportSize({ width: 1100, height: 780 });
  await expect(more).toHaveCount(0);
  await expect(card.last()).toHaveCSS('padding-bottom', '12px');
  await page.setViewportSize({ width: 402, height: 780 });
  await expect(more).toBeVisible();
  await expect(card.last()).toHaveCSS('padding-bottom', '6px');
  await replay({ type: 'session.deleted', properties: { info: sender } });
  await expect(card.locator('.session-sender-link')).toHaveCount(0);
  await expect(card.last()).toContainText('varro-remote · Deleted session');
});
