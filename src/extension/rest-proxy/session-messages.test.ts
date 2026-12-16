/* oxlint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- These proxy tests deliberately exercise malformed HTTP payloads and partial VS Code and service boundaries. */
import {
  mocks,
  type SanitizedMessageResponse,
  withSignal,
  serverWith,
  createProxy,
  expectApiResponse,
  expectLastApiResponse,
  makePayload,
  makeSessionMessage,
  requestSanitizedMessagePage,
} from '../rest-proxy.test-support';
import { describe, expect, it, vi, type Mock } from 'vitest';

import type { RestProxyCallbacks } from './types';
import { SharedThumbnailClient } from '../thumbnails/shared-client';
import { OpenCodeResponseTooLargeError } from '../open-code-transport';
describe('RestProxy session-messages', () => {
  it('sanitizes session messages', async () => {
    const messages = [
      {
        info: {
          id: 'm1',
          sessionID: 's1',
          role: 'user',
          time: { created: 1234567890 },
        },
        parts: [{ id: 'p1', messageID: 'm1', sessionID: 's1', type: 'text', text: 'hello' }],
      },
      {
        info: { id: '', sessionID: 's1', role: 'user', time: { created: 1 } },
        parts: [],
      },
    ];
    const serverRequest = vi.fn(() => Promise.resolve(messages));
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });
    await proxy.handleRequest(makePayload(17, 'GET', '/session/s1/message'));
    const response = (callbacks.postApiResponse as Mock<RestProxyCallbacks['postApiResponse']>).mock
      .calls[0]![1] as SanitizedMessageResponse;
    expect(response.id).toBe(17);
    expect(response.data).toHaveLength(1);
    expect(response.data[0]!.info.id).toBe('m1');
    expect(response.data[0]!.parts).toHaveLength(1);
  });

  it('filters generated dependencies from direct session diffs', async () => {
    const sourceDiff = { file: 'src/index.ts', additions: 1, deletions: 0 };
    const serverRequest = vi.fn(() =>
      Promise.resolve([
        sourceDiff,
        { file: 'node_modules/pkg/index.js', additions: 100, deletions: 0 },
      ])
    );
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(171, 'GET', '/session/s1/diff'));

    expectApiResponse(callbacks, { id: 171, data: [sourceDiff] });
  });

  it('bounds diff details in message summaries', async () => {
    const message = makeSessionMessage('m1', 'p1');
    (message.info as Record<string, unknown>).summary = {
      diffs: Array.from({ length: 101 }, (_, index) => ({
        file: `vendor/package-${index}/index.js`,
        additions: 1,
        deletions: 2,
        before: 'large before content',
        after: 'large after content',
        patch: 'large patch content',
      })),
    };

    const items = await requestSanitizedMessagePage([message]);
    const summary = items[0]!.info.summary as {
      diffs: Array<Record<string, unknown>>;
      diffsOmitted: boolean;
      diffsTruncated: boolean;
      diffCount: number;
    };
    expect(summary.diffs).toEqual([]);
    expect(summary.diffsOmitted).toBe(true);
    expect(summary.diffsTruncated).toBe(true);
    expect(summary.diffCount).toBe(101);
  });

  it('preserves pagination cursors while sanitizing session messages', async () => {
    const messages = [
      {
        info: {
          id: 'm1',
          sessionID: 's1',
          role: 'user',
          time: { created: 1234567890 },
        },
        parts: [{ id: 'p1', messageID: 'm1', sessionID: 's1', type: 'text', text: 'hello' }],
      },
    ];
    const serverRequest = vi.fn(() => Promise.resolve({ data: messages, nextCursor: 'cursor-2' }));
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(117, 'GET', '/session/s1/message?limit=200'));

    expect(serverRequest).toHaveBeenCalledWith(
      'GET',
      '/session/s1/message?limit=200',
      undefined,
      withSignal({
        captureNextCursor: true,
        maxResponseBytes: 256 * 1024 * 1024,
        maxProjectedResponseBytes: 256 * 1024 * 1024,
        stripSummaryDiffs: true,
      })
    );
    expectApiResponse(callbacks, { id: 117, data: { items: messages, nextCursor: 'cursor-2' } });
  });

  it.each(['image', 'pdf'])(
    'loads original %s attachment content only through the scoped detail request',
    async (kind) => {
      const part = {
        id: 'image-1',
        sessionID: 's1',
        messageID: 'm1',
        type: 'file',
        mime: kind === 'pdf' ? 'application/pdf' : 'image/png',
        filename: kind === 'pdf' ? 'document.pdf' : 'shot.png',
        url:
          kind === 'pdf'
            ? `data:application/pdf;base64,${Buffer.from('%PDF-1.7\n' + ' '.repeat(100_000)).toString('base64')}`
            : `data:image/png;base64,${'a'.repeat(100_000)}`,
      };
      const message = { ...makeSessionMessage('m1', 'image-1'), parts: [part] };
      const serverRequest = vi.fn(async (_method: string, path: string) =>
        path.includes('/message/m1') ? message : { data: [message] }
      );
      const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });
      await proxy.handleRequest(makePayload(191, 'GET', '/session/s1/message?limit=200'));
      const response = vi.mocked(callbacks.postApiResponse).mock.calls.at(-1)?.[1];
      expect(JSON.stringify(response).length).toBeLessThan(1000);
      expect(JSON.stringify(response)).toContain('varro-content:');
      expect(JSON.stringify(response)).not.toContain(part.url);
      expect(serverRequest).toHaveBeenCalledTimes(1);

      await proxy.handleRequest(makePayload(192, 'GET', '/session/s1/message/m1/part/image-1'));
      expectLastApiResponse(callbacks, { id: 192, data: part });
      expect(serverRequest).toHaveBeenLastCalledWith(
        'GET',
        '/session/s1/message/m1',
        undefined,
        withSignal({ maxResponseBytes: 256 * 1024 * 1024 })
      );
      await proxy.handleRequest(makePayload(193, 'GET', '/session/s1/message/m1/part/missing'));
      expectLastApiResponse(callbacks, { id: 193, error: '404 Message content not found' });
    }
  );

  it('generates uncached external-session thumbnails and sends originals only on detail requests', async () => {
    const part = {
      id: 'image-1',
      sessionID: 's1',
      messageID: 'm1',
      type: 'file',
      mime: 'image/png',
      url: `data:image/png;base64,${Buffer.from('original image bytes').toString('base64')}`,
    };
    const message = { ...makeSessionMessage('m1', 'image-1'), parts: [part] };
    const serverRequest = vi.fn(async () => message);
    const thumbnail = 'data:image/webp;base64,dGh1bWJuYWls';
    const convert = vi
      .spyOn(SharedThumbnailClient.prototype, 'convert')
      .mockResolvedValue(thumbnail);
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });
    try {
      const path = '/session/s1/message/m1/part/image-1';
      await proxy.handleRequest(makePayload(194, 'GET', `${path}?view=thumbnail`));
      expectLastApiResponse(callbacks, { id: 194, data: { url: thumbnail } });
      expect(convert).toHaveBeenCalledWith(
        Buffer.from('original image bytes').toString('base64'),
        'png',
        expect.any(AbortSignal)
      );
      expect(serverRequest).toHaveBeenCalledTimes(1);
      await proxy.handleRequest(makePayload(195, 'GET', `${path}?view=thumbnail`));
      expect(serverRequest).toHaveBeenCalledTimes(1);
      expect(convert).toHaveBeenCalledTimes(1);
      await proxy.handleRequest(makePayload(196, 'GET', path));
      expectLastApiResponse(callbacks, { id: 196, data: part });
      expect(serverRequest).toHaveBeenCalledTimes(2);
    } finally {
      proxy.dispose();
      convert.mockRestore();
    }
  });

  it('applies the webview size limit after removing heavy attachment content', async () => {
    const url = `data:image/png;base64,${'a'.repeat(17 * 1024 * 1024)}`;
    const message = {
      ...makeSessionMessage('m1', 'p1'),
      parts: [{ id: 'p1', messageID: 'm1', sessionID: 's1', type: 'file', mime: 'image/png', url }],
    };
    const items = await requestSanitizedMessagePage([message]);
    expect(JSON.stringify(items).length).toBeLessThan(1000);
  });

  it('retries oversized message pages without tool attachments', async () => {
    const messages = [makeSessionMessage('m1', 'p1')];
    const serverRequest = vi
      .fn()
      .mockRejectedValueOnce(new OpenCodeResponseTooLargeError(16 * 1024 * 1024))
      .mockResolvedValueOnce({ data: messages, nextCursor: 'cursor-2' });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(118, 'GET', '/session/s1/message?limit=200'));

    expect(serverRequest).toHaveBeenNthCalledWith(
      2,
      'GET',
      '/session/s1/message?limit=200',
      undefined,
      withSignal({
        captureNextCursor: true,
        maxResponseBytes: 256 * 1024 * 1024,
        maxProjectedResponseBytes: 256 * 1024 * 1024,
        stripSummaryDiffs: true,
        stripToolAttachments: true,
      })
    );
    expectApiResponse(callbacks, { id: 118, data: { items: messages, nextCursor: 'cursor-2' } });
  });

  it('fails when the message page without tool attachments is still oversized', async () => {
    const serverRequest = vi
      .fn()
      .mockRejectedValueOnce(new OpenCodeResponseTooLargeError(16 * 1024 * 1024))
      .mockRejectedValueOnce(new OpenCodeResponseTooLargeError(16 * 1024 * 1024));
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(
      makePayload(119, 'GET', '/session/s1/message?limit=200&before=cursor-3')
    );

    expect(serverRequest).toHaveBeenNthCalledWith(
      2,
      'GET',
      '/session/s1/message?limit=200&before=cursor-3',
      undefined,
      withSignal({
        captureNextCursor: true,
        maxResponseBytes: 256 * 1024 * 1024,
        maxProjectedResponseBytes: 256 * 1024 * 1024,
        stripSummaryDiffs: true,
        stripToolAttachments: true,
      })
    );
    expectApiResponse(callbacks, {
      id: 119,
      error: 'OpenCode response exceeded the 16777216-byte safety limit',
    });
  });

  it('filters malformed parts within valid entries', async () => {
    const messages = [
      {
        info: {
          id: 'm1',
          sessionID: 's1',
          role: 'assistant',
          time: { created: 1234567890 },
        },
        parts: [
          { id: 'p1', messageID: 'm1', sessionID: 's1', type: 'text', text: 'ok' },
          { id: '', messageID: 'm1', sessionID: 's1', type: 'text' },
          { bad: true },
        ],
      },
    ];
    const serverRequest = vi.fn(() => Promise.resolve(messages));
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });
    await proxy.handleRequest(makePayload(18, 'GET', '/session/s1/message'));
    const response = (callbacks.postApiResponse as Mock<RestProxyCallbacks['postApiResponse']>).mock
      .calls[0]![1] as SanitizedMessageResponse;
    expect(response.data[0]!.parts).toHaveLength(1);
    expect(response.data[0]!.parts[0]!.id).toBe('p1');
    expect(mocks.logger.warn).toHaveBeenCalled();
  });

  it('filters messages belonging to a different session', async () => {
    const items = await requestSanitizedMessagePage([
      makeSessionMessage('foreign-message', 'foreign-part', 'other-session'),
    ]);

    expect(items).toEqual([]);
  });

  it('filters parts whose session or message identity does not match their owner', async () => {
    const message = makeSessionMessage('m1', 'valid-part');
    message.parts.push(
      { ...message.parts[0]!, id: 'foreign-session-part', sessionID: 'other-session' },
      { ...message.parts[0]!, id: 'foreign-message-part', messageID: 'other-message' }
    );

    const items = await requestSanitizedMessagePage([message]);

    expect(items[0]!.parts.map((part) => part.id)).toEqual(['valid-part']);
  });

  it('filters later messages with a duplicate message ID', async () => {
    const first = makeSessionMessage('duplicate-message', 'first-part');
    const duplicate = makeSessionMessage('duplicate-message', 'duplicate-part');

    const items = await requestSanitizedMessagePage([first, duplicate]);

    expect(items).toEqual([first]);
  });

  it('filters later parts with a duplicate part ID', async () => {
    const first = makeSessionMessage('m1', 'duplicate-part');
    const second = makeSessionMessage('m2', 'duplicate-part');

    const items = await requestSanitizedMessagePage([first, second]);

    expect(items.map((item) => item.parts.map((part) => part.id))).toEqual([
      ['duplicate-part'],
      [],
    ]);
  });

  it.each([
    ['an Error', 19, new Error('server down'), 'server down'],
    ['a non-Error value', 20, 'string error', 'string error'],
  ])('posts an error response when the server rejects with %s', async (_, id, reason, error) => {
    const { proxy, callbacks } = createProxy({
      server: serverWith(vi.fn(() => Promise.reject(reason))),
    });
    await proxy.handleRequest(makePayload(id, 'GET', '/session'));
    expectApiResponse(callbacks, { id, error });
  });
});
