/* oxlint-disable anti-slop/no-module-mocking, anti-slop/require-safety-comment-for-type-assertion -- The logger creates a VS Code output channel when it is imported, and responses are fixtures. */
import type { SessionMessageInfo } from '@opencode/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenCodeTransport } from './open-code-transport';

vi.mock('./logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

afterEach(() => vi.unstubAllGlobals());

const step = (at: number, id = `msg_${at}`): SessionMessageInfo => ({
  id,
  type: 'assistant',
  agent: 'build',
  model: { providerID: 'openai', id: 'model' },
  time: { created: at, completed: at + 0.5 },
  content: [],
});

const user = (at: number): SessionMessageInfo => ({
  id: `msg_${at}`,
  type: 'user',
  text: 'prompt',
  time: { created: at },
});

const move = (at: number, from: string | undefined, to: string): SessionMessageInfo => {
  const message: Extract<SessionMessageInfo, { type: 'location-switched' }> = {
    id: `msg_${at}`,
    type: 'location-switched',
    time: { created: at },
    location: { directory: to },
  };
  if (from) message.previous = { location: { directory: from } };
  return message;
};

/** Serves native v2 history, stored oldest first, the way OpenCode pages it. */
async function connect(
  histories: Record<string, SessionMessageInfo[]>,
  options: { fork?: string; listsMoves?: boolean; directory?: string } = {}
) {
  const requests: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === '/global/health')
        return Response.json({ healthy: true, version: '2.3.2' });
      const [, , , id, action] = url.pathname.split('/');
      if (action === 'inbox') return Response.json({ data: [] });
      requests.push(`${id}/${action ?? ''}${url.search}`);
      if (!action)
        return Response.json({
          data: {
            id,
            location: { directory: options.directory ?? '/new' },
            fork: options.fork ? { sessionID: options.fork } : undefined,
          },
        });
      const type = url.searchParams.get('type');
      const history = histories[id!];
      if (!history || (type && options.listsMoves === false)) {
        return Response.json({ message: 'Not found' }, { status: 404 });
      }
      const matching = history.filter((message) => !type || message.type === type).toReversed();
      const cursor = url.searchParams.get('cursor');
      const start = cursor ? matching.findIndex((message) => message.id === cursor) + 1 : 0;
      const data = matching.slice(start, start + Number(url.searchParams.get('limit')));
      return Response.json({ data, cursor: { next: data.at(-1)?.id } });
    })
  );
  const transport = new OpenCodeTransport({
    getUrl: () => 'http://localhost:4096',
    getWorkspaceCwd: () => undefined,
    getStatus: () => ({ state: 'running', url: 'http://localhost:4096', eventStream: 'healthy' }),
    isDisposing: () => false,
    updateEventStreamState: vi.fn(),
    emitEvent: vi.fn(),
  });
  expect(await transport.checkHealth()).toBe(true);
  return {
    requests,
    /** Returns each assistant message with the folder it ran in. */
    read: async (query = '') => {
      const messages = (await transport.request('GET', `/session/root/message${query}`, undefined, {
        directory: '/new',
      })) as Array<{ info: { id: string; role: string; path?: { cwd: string; root: string } } }>;
      return messages.flatMap(({ info }) =>
        info.role === 'assistant' ? [[info.id, info.path?.cwd]] : []
      );
    },
  };
}

describe('folders of projected v2 messages', () => {
  const history = [
    user(1),
    step(2),
    move(3, '/old', '/middle'),
    step(4),
    move(5, '/middle', '/new'),
    user(6),
    step(7),
  ];

  it('keeps the folder of each message across moves in one page', async () => {
    const { read, requests } = await connect({ root: history });

    expect(await read()).toEqual([
      ['msg_2', '/old'],
      ['msg_4', '/middle'],
      ['msg_7', '/new'],
    ]);
    expect(requests.filter((request) => request.includes('type='))).toEqual([]);
  });

  it.each([
    // The move is the last message of the newer page, or the first one of the older page.
    ['msg_5', '/middle'],
    ['msg_6', '/middle'],
    ['msg_3', '/old'],
  ])('finds the next move when an older page starts before %s', async (before, newest) => {
    const { read, requests } = await connect({ root: history });

    expect((await read(`?limit=1&before=${before}`)).at(-1)?.[1]).toBe(newest);
    expect(requests).toContain('root/message?type=location-switched&limit=100&order=desc');
  });

  it('uses the present folder for an older page of a chat that never moved', async () => {
    const { read } = await connect({ root: [user(1), step(2), user(3), step(4)] });

    expect(await read('?limit=2&before=msg_3')).toEqual([['msg_2', '/new']]);
  });

  it('does not claim the present folder when a move has no recorded origin', async () => {
    const { read } = await connect({ root: [user(1), step(2), move(3, undefined, '/new')] });

    expect(await read()).toEqual([['msg_2', '']]);
  });

  it('still returns older messages when the server cannot list moves', async () => {
    const { read } = await connect({ root: history }, { listsMoves: false });

    expect(await read('?limit=1&before=msg_5')).toEqual([['msg_4', '/new']]);
  });

  it('places messages that a fork copied before its source moved', async () => {
    const { read } = await connect(
      {
        root: [step(2, 'msg_fork_2'), step(90)],
        source: [user(1), step(2), user(3), move(50, '/old', '/new')],
      },
      { fork: 'source' }
    );

    expect(await read()).toEqual([
      ['msg_fork_2', '/old'],
      ['msg_90', '/new'],
    ]);
  });

  it('keeps the fork in its own folder after a move that it copied', async () => {
    const copiedMove = { ...move(10, '/first', '/middle'), id: 'msg_fork_1' };
    const source = [step(5), move(10, '/first', '/middle'), step(20), move(80, '/middle', '/new')];
    const own = step(101);
    const root = [step(5, 'msg_fork_0'), copiedMove, step(20, 'msg_fork_2'), own];
    const { read } = await connect({ root, source }, { fork: 'source' });
    const expected = [
      ['msg_fork_0', '/first'],
      ['msg_fork_2', '/middle'],
      ['msg_101', '/new'],
    ];

    expect(await read()).toEqual(expected);
    // The same folders apply when the boundary is between two pages.
    expect(await read('?limit=1')).toEqual(expected.slice(2));
    expect(await read('?limit=1&before=msg_101')).toEqual([expected[1]]);
    expect(await read('?limit=1&before=msg_fork_1')).toEqual([expected[0]]);
  });

  it('still returns a fork whose source was deleted', async () => {
    const { read } = await connect({ root: [step(2, 'msg_fork_2')] }, { fork: 'source' });

    expect(await read()).toEqual([['msg_fork_2', '/new']]);
  });
});
