/* oxlint-disable anti-slop/no-module-mocking -- The adapter's transport imports the VS Code output channel. */
import { describe, expect, it, vi } from 'vitest';
import type {
  SessionInboxInfo,
  SessionInboxUser,
  SessionMessageInfo,
  SessionMessageUser,
} from '@opencode/client';
import { OpenCodeV2Adapter } from './adapter';
import { projectV2Event } from './events';
import { projectV2Message } from './projection';

vi.mock('../../logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const pending: SessionInboxUser = {
  id: 'msg_steer',
  sessionID: 'ses_one',
  type: 'user',
  delivery: 'steer',
  time: { created: 3 },
  payload: {
    text: 'Focus on the adapter',
    files: [
      {
        name: 'example.png',
        mime: 'image/png',
        data: 'aGVsbG8=',
        source: { type: 'uri', uri: 'file:///repo/example.png' },
      },
    ],
    agents: [{ name: 'build' }],
  },
};

const delivered: SessionMessageUser = {
  ...pending.payload,
  id: pending.id,
  type: 'user',
  time: pending.time,
};

const original: SessionMessageUser = {
  id: 'msg_original',
  type: 'user',
  time: { created: 1 },
  text: 'Review the changes',
};

describe('v2 pending steering history', () => {
  it.each(['queue', 'steer'] as const)(
    'retains the sender across %s admission and delivery',
    async (delivery) => {
      const metadata = { sessionOrigin: { sessionID: 'ses_source' } };
      const item = { ...pending, delivery, payload: { ...pending.payload, metadata } };
      const data = { sessionID: pending.sessionID, inboxID: pending.id, item };
      expect(projectV2Event({ type: 'session.inbox.enqueued', data })).toMatchObject([
        {
          type: 'session.next.prompt.admitted',
          properties: { originSessionID: 'ses_source', messageID: pending.id },
        },
      ]);
      const wire = vi.fn(async (_method: string, path: string) => ({
        data: path.endsWith('/inbox') ? [item] : [original],
      }));
      const adapter = new OpenCodeV2Adapter(wire);
      expect(await adapter.request('GET', '/session/ses_one/message', undefined)).toMatchObject([
        { info: { id: original.id } },
        { info: { id: pending.id, pendingDelivery: delivery, originSessionID: 'ses_source' } },
      ]);
      const message = projectV2Message({ ...delivered, metadata }, 'ses_one');
      expect(message.info).toMatchObject({ id: pending.id, originSessionID: 'ses_source' });
      expect(message.info).not.toHaveProperty('pendingDelivery');
      for (const type of ['session.inbox.cancelled', 'session.inbox.delivery.changed']) {
        expect(projectV2Event({ type, data })).toMatchObject([
          { type: 'session.next.inbox.updated', properties: { messageID: pending.id } },
        ]);
      }
    }
  );

  it.each([null, 'ses_one', 'ses_bad/path', 123])(
    'ignores text claims and invalid origin %s',
    (sessionID) => {
      const message = projectV2Message(
        {
          ...original,
          text: 'This comes from another session',
          metadata: { sessionOrigin: { sessionID } },
        },
        'ses_one'
      );
      expect(message.info).not.toHaveProperty('originSessionID');
    }
  );

  it('restores a native lost-shell notice without waking its idle owner or creating a user input', async () => {
    const notice: SessionInboxInfo = {
      id: 'msg_lost_shell',
      sessionID: 'ses_one',
      type: 'synthetic',
      delivery: 'steer',
      time: { created: 5 },
      payload: {
        text: 'Command cancelled because the server restarted',
        metadata: { source: 'shell', shellID: 'sh_lost', state: 'cancelled' },
      },
    };
    const wire = vi.fn(
      async (
        _method: string,
        path: string
      ): Promise<{ data: SessionInboxInfo[] | SessionMessageInfo[] }> => ({
        data: path.endsWith('/inbox') ? [notice] : [original],
      })
    );
    const adapter = new OpenCodeV2Adapter(wire);
    const messages = await adapter.request('GET', '/session/ses_one/message', undefined);
    expect(messages).toEqual([
      projectV2Message(original, 'ses_one'),
      projectV2Message(
        { id: notice.id, type: 'synthetic', time: notice.time, ...notice.payload },
        'ses_one'
      ),
    ]);
    expect(wire.mock.calls.every(([method]) => method === 'GET')).toBe(true);

    // Delivery can happen between inbox and history reads. The notice keeps its
    // native identity and must not gain another row or become an editable input.
    wire.mockImplementation(async (_method, path) => ({
      data: path.endsWith('/inbox')
        ? [notice]
        : [{ id: notice.id, type: 'synthetic', time: notice.time, ...notice.payload }, original],
    }));
    expect(await adapter.request('GET', '/session/ses_one/message', undefined)).toEqual(messages);
  });

  it.each([undefined, 'steer', 'queue'])(
    'retains explicit delivery metadata for %s after reload',
    async (delivery) => {
      const wire = vi.fn(async () => ({ data: {} }));
      const adapter = new OpenCodeV2Adapter(wire);
      await adapter.request('POST', '/session/ses_one/prompt_async', {
        messageID: 'msg_sent',
        delivery,
        parts: [{ type: 'text', text: 'Check the timer' }],
      });
      expect(wire).toHaveBeenCalledWith(
        'POST',
        '/api/session/ses_one/prompt',
        expect.objectContaining({
          metadata: delivery ? { varroDelivery: delivery } : undefined,
        }),
        expect.anything()
      );
      const projected = projectV2Message(
        { ...delivered, metadata: delivery ? { varroDelivery: delivery } : undefined },
        'ses_one'
      );
      expect(projected.info.role).toBe('user');
      if (projected.info.role === 'user') {
        expect(projected.info.delivery).toBe(delivery);
        expect(projected.info.pendingDelivery).toBeUndefined();
      }
    }
  );
  it.each([undefined, 'steer', 'queue'])(
    'persists a clicked follow-up label with delivery %s and restores it from native history',
    async (delivery) => {
      const wire = vi.fn(async () => ({ data: {} }));
      const adapter = new OpenCodeV2Adapter(wire);
      await adapter.request('POST', '/session/ses_one/prompt_async', {
        messageID: 'msg_followup',
        delivery,
        followupTitle: 'Inspect parser failures',
        parts: [{ type: 'text', text: 'Investigate only the parser failures.' }],
      });
      const metadata: NonNullable<SessionMessageUser['metadata']> = {
        varroFollowupTitle: 'Inspect parser failures',
      };
      if (delivery) metadata.varroDelivery = delivery;
      expect(wire).toHaveBeenCalledWith(
        'POST',
        '/api/session/ses_one/prompt',
        expect.objectContaining({ text: 'Investigate only the parser failures.', metadata }),
        expect.anything()
      );
      const projected = projectV2Message({ ...delivered, metadata }, 'ses_one');
      expect(projected.info).toMatchObject({
        role: 'user',
        followupTitle: 'Inspect parser failures',
      });
      expect(projected.parts[0]).toMatchObject({ type: 'text', text: delivered.text });
    }
  );

  it.each(['', 'x'.repeat(41), 'Fix\nall', 1, {}])(
    'does not trust malformed follow-up attribution %j',
    async (title) => {
      const wire = vi.fn(async () => ({ data: {} }));
      await new OpenCodeV2Adapter(wire).request('POST', '/session/ses_one/prompt_async', {
        followupTitle: title,
        parts: [{ type: 'text', text: 'Normal prompt' }],
      });
      expect(wire).toHaveBeenCalledWith(
        'POST',
        '/api/session/ses_one/prompt',
        expect.objectContaining({ text: 'Normal prompt', metadata: undefined }),
        expect.anything()
      );
      expect(
        projectV2Message({ ...delivered, metadata: { varroFollowupTitle: title } }, 'ses_one').info
      ).not.toHaveProperty('followupTitle');
    }
  );

  it('restores pending prompts on reopen and keeps their identities after delivery', async () => {
    let consumed = false;
    const wire = vi.fn(async (_method: string, path: string) => {
      if (path.endsWith('/inbox')) return { data: consumed ? [] : [pending] };
      return { data: consumed ? [delivered, original] : [original] };
    });
    const reopen = () =>
      new OpenCodeV2Adapter(wire).request('GET', '/session/ses_one/message', undefined);
    const projectedPending = projectV2Message(delivered, 'ses_one');
    projectedPending.info.pendingDelivery = 'steer';
    const expected = [
      projectV2Message(original, 'ses_one'),
      projectV2Message(delivered, 'ses_one'),
    ];
    expect(await reopen()).toEqual([expected[0], projectedPending]);
    expect(await reopen()).toEqual([expected[0], projectedPending]);
    consumed = true;
    expect(await reopen()).toEqual(expected);
  });

  it('deduplicates a prompt delivered between the inbox and transcript reads', async () => {
    const paths: string[] = [];
    const adapter = new OpenCodeV2Adapter(async (_method, path) => {
      paths.push(path);
      return { data: path.endsWith('/inbox') ? [pending] : [delivered, original] };
    });
    expect(await adapter.request('GET', '/session/ses_one/message', undefined)).toEqual([
      projectV2Message(original, 'ses_one'),
      projectV2Message(delivered, 'ses_one'),
    ]);
    expect(paths).toEqual([
      '/api/session/ses_one/inbox',
      '/api/session/ses_one/message?order=desc&limit=200',
    ]);
  });

  it('appends only user inputs in creation order without changing the history cursor', async () => {
    const adapter = new OpenCodeV2Adapter(async (_method, path) => {
      if (path.endsWith('/inbox'))
        return {
          data: [
            { ...pending, id: 'msg_queue', delivery: 'queue', time: { created: 4 } },
            { ...pending, id: 'msg_internal', type: 'synthetic' },
            pending,
          ],
        };
      return { data: [original], cursor: { next: 'older' } };
    });
    expect(
      await adapter.request('GET', '/session/ses_one/message?limit=1', undefined, {
        captureNextCursor: true,
        stripMessageParts: true,
      })
    ).toMatchObject({
      data: [
        { info: { id: 'msg_original' }, parts: [] },
        { info: { id: 'msg_steer', pendingDelivery: 'steer' }, parts: [] },
        { info: { id: 'msg_queue', pendingDelivery: 'queue' }, parts: [] },
      ],
      nextCursor: 'older',
    });
  });

  it('does not append pending inputs to older history pages', async () => {
    const wire = vi.fn(async () => ({ data: [original] }));
    const adapter = new OpenCodeV2Adapter(wire);
    expect(
      await adapter.request('GET', '/session/ses_one/message?before=older&limit=1', undefined)
    ).toEqual([projectV2Message(original, 'ses_one')]);
    expect(wire).toHaveBeenCalledTimes(1);
    expect(wire).toHaveBeenCalledWith(
      'GET',
      '/api/session/ses_one/message?limit=1&cursor=older',
      undefined,
      expect.anything()
    );
  });

  it('shows pending inputs even before the first transcript message exists', async () => {
    const adapter = new OpenCodeV2Adapter(async (_method, path) => ({
      data: path.endsWith('/inbox') ? [pending] : [],
    }));
    const projected = projectV2Message(delivered, 'ses_one');
    projected.info.pendingDelivery = 'steer';
    expect(await adapter.request('GET', '/session/ses_one/message', undefined)).toEqual([
      projected,
    ]);
  });
});
