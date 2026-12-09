/* oxlint-disable anti-slop/no-object-parameters, anti-slop/require-safety-comment-for-type-assertion -- Fixtures are partial native rows and messages that the readers validate. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SessionMessageInfo, SessionMessagesResponse } from '@opencode/client';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { MessageFileChangeScan } from '../shared/tool-file-change';
import { OpenCodeTransport } from './open-code-transport';
import { OpenCodeResponseTooLargeError } from './opencode-response-error';
import {
  combineSessionStepFiles,
  createStepFilesBudget,
  readLocalSessionStepRecords,
  readV1SessionStepRecord,
  readV2SessionStepRecord,
  resolveCheckout,
  splitStepFilesBudget,
  type SessionStepRecord,
} from './session-step-files';

// oxlint-disable-next-line anti-slop/no-module-mocking -- Worker diagnostics must not create a real VS Code output channel in unit tests.
vi.mock('./logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const temporaryDirectories: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function createDatabase(schema: string) {
  const directory = mkdtempSync(join(tmpdir(), 'varro-step-files-'));
  temporaryDirectories.push(directory);
  const path = join(directory, 'opencode.db');
  const database = new DatabaseSync(path);
  database.exec(schema);
  return { path, database };
}

type StoredToolState = {
  status: string;
  metadata: { toolCalls: { tool: string; status?: string }[] };
};

type StoredPlacement = { location: { directory: string }; projectID: string; subpath: string };

type StoredMessageData = Partial<StoredPlacement> & {
  previous?: StoredPlacement;
  time?: { created: number };
};

function createV2Database() {
  const { path, database } = createDatabase(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, parent_id TEXT, project_id TEXT, directory TEXT, path TEXT,
      fork_session_id TEXT, time_created INTEGER, revert TEXT, time_busy INTEGER, time_idle INTEGER
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT
    );
    CREATE TABLE session_part (message_id TEXT, session_id TEXT, type TEXT, data TEXT);
  `);
  const insertSession = database.prepare(
    'INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, NULL, NULL)'
  );
  const insertMessage = database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
  const insertPart = database.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?)');
  return {
    path,
    database,
    session: (id: string, parent: string | null = null, directory = '/repo', subpath = '') =>
      insertSession.run(id, parent, 'project', directory, subpath, 1),
    step: (id: string, session: string, files?: string[], content: object[] = []) =>
      insertMessage.run(
        id,
        session,
        'assistant',
        Number(id.slice(1)),
        JSON.stringify({
          content,
          time: { created: Number(id.slice(1)), completed: Number(id.slice(1)) + 0.5 },
          snapshot: files ? { start: `start-${id}`, end: `end-${id}`, files } : undefined,
        })
      ),
    tool: (session: string, name: string, state?: StoredToolState) =>
      insertPart.run('message', session, 'tool', JSON.stringify({ type: 'tool', name, state })),
    message: (id: string, session: string, type: string, data: StoredMessageData = {}) =>
      insertMessage.run(id, session, type, Number(id.slice(1)), JSON.stringify(data)),
  };
}

// Each read starts a database worker; cold starts on Windows CI can exceed the default 5s.
describe('readLocalSessionStepRecords', { timeout: 30_000 }, () => {
  it('reads v2 step files for nested subagents but not unrelated sessions', async () => {
    const db = createV2Database();
    db.session('root');
    db.session('child', 'root', '/repo/packages/app', 'packages/app');
    db.session('grandchild', 'child');
    db.session('unrelated');
    db.step('m1', 'root');
    db.database.exec("UPDATE session_v2 SET time_created = 2 WHERE id = 'grandchild'");
    db.step('m2', 'child', ['src/a.ts', 'node_modules/dep/index.js']);
    db.step('m3', 'child', ['src/a.ts', 'packages/app/b.ts']);
    db.step('m4', 'grandchild', ['src/a.ts', 'c.ts']);
    db.step('m5', 'unrelated', ['other.ts']);
    db.database.close();

    const records = await readLocalSessionStepRecords('root', db.path, 2);

    const location = { projectID: 'project', directory: '/repo/packages/app', checkout: '/repo' };
    expect(records).toEqual([
      {
        id: 'root',
        createdAt: 1,
        ranShell: false,
        steps: [
          {
            location: { projectID: 'project', directory: '/repo', checkout: '/repo' },
            startedAt: 1,
            completedAt: 1.5,
          },
        ],
      },
      {
        id: 'child',
        parentID: 'root',
        createdAt: 1,
        ranShell: false,
        steps: [
          {
            location,
            startedAt: 2,
            completedAt: 2.5,
            start: 'start-m2',
            end: 'end-m2',
            files: ['/repo/src/a.ts'],
          },
          {
            location,
            startedAt: 3,
            completedAt: 3.5,
            start: 'start-m3',
            end: 'end-m3',
            files: ['/repo/src/a.ts', '/repo/packages/app/b.ts'],
          },
        ],
      },
      expect.objectContaining({
        id: 'grandchild',
        steps: [expect.objectContaining({ files: ['/repo/src/a.ts', '/repo/c.ts'] })],
      }),
    ]);
  });

  it.each(['stored', 'inline', 'user'] as const)(
    'uses step files for a chat that ran a %s shell command',
    async (source) => {
      const db = createV2Database();
      db.session('root');
      db.step(
        'm1',
        'root',
        ['shell.ts'],
        source === 'inline' ? [{ type: 'tool', name: 'shell' }] : []
      );
      if (source === 'stored') db.tool('root', 'shell');
      if (source === 'user') db.message('m2', 'root', 'shell');
      db.database.close();

      const records = await readLocalSessionStepRecords('root', db.path, 2);

      expect(records).toEqual([
        expect.objectContaining({
          id: 'root',
          ranShell: true,
          steps: [expect.objectContaining({ files: ['/repo/shell.ts'] })],
        }),
      ]);
    }
  );

  it.each([
    ['stored', 'shell', true],
    ['inline', 'shell', true],
    ['stored', 'read', false],
    ['inline', 'read', false],
  ] as const)('reads %s Code Mode calls to %s', async (source, nested, ranShell) => {
    const db = createV2Database();
    const state = {
      status: 'completed',
      input: { code: '' },
      content: [{ type: 'text', text: '' }],
      metadata: { toolCalls: [{ tool: 'glob', status: 'completed' }, { tool: nested }] },
    };
    db.session('root');
    db.step(
      'm1',
      'root',
      ['script-output.txt'],
      source === 'inline' ? [{ type: 'tool', name: 'execute', state }] : []
    );
    if (source === 'stored') db.tool('root', 'execute', state);
    db.database.close();

    const records = await readLocalSessionStepRecords('root', db.path, 2);

    expect(records![0]!.ranShell).toBe(ranShell);
    await expect(combineSessionStepFiles('root', records!, null)).resolves.toEqual(
      ranShell
        ? { applies: true, files: [{ path: '/repo/script-output.txt' }] }
        : { applies: false, files: [] }
    );
  });

  it('resolves each step in the checkout its session had at that time', async () => {
    const db = createV2Database();
    db.session('root', null, '/new/app', 'app');
    db.tool('root', 'shell');
    db.step('m1', 'root', ['a.ts', '/old/migrated.ts']);
    db.message('m2', 'root', 'location-switched', {
      location: { directory: '/new/app' },
      projectID: 'project',
      subpath: 'app',
      previous: { location: { directory: '/old/lib' }, projectID: 'before', subpath: 'lib' },
      time: { created: 2 },
    });
    db.step('m3', 'root', ['a.ts']);
    db.database.close();

    const records = await readLocalSessionStepRecords('root', db.path, 2);

    expect(records![0]!.steps).toMatchObject([
      {
        location: { projectID: 'before', directory: '/old/lib', checkout: '/old' },
        files: ['/old/a.ts', '/old/migrated.ts'],
      },
      {
        location: { projectID: 'project', directory: '/new/app', checkout: '/new' },
        files: ['/new/a.ts'],
      },
    ]);
    await expect(combineSessionStepFiles('root', records!, null)).resolves.toEqual({
      applies: true,
      files: [{ path: '/old/a.ts' }, { path: '/old/migrated.ts' }, { path: '/new/a.ts' }],
      placements: [
        { from: 1, through: 1.5, directory: '/old/lib' },
        { from: 3, through: 3.5, directory: '/new/app' },
      ],
    });
  });

  it('keeps the root when the tree has more recorded files than the limit', async () => {
    const db = createV2Database();
    db.session('child', 'root');
    db.session('root');
    db.step('m1', 'root', ['root.ts']);
    db.step(
      'm2',
      'child',
      Array.from({ length: 50_000 }, (_, index) => `${index}.ts`)
    );
    db.database.close();

    const records = await readLocalSessionStepRecords('root', db.path, 2);

    expect(records).toMatchObject([
      { id: 'root', steps: [{ files: ['/repo/root.ts'] }] },
      { id: 'child', truncated: true, steps: [{ start: 'start-m2', end: 'end-m2' }] },
    ]);
    expect(records![0]!.truncated).toBeUndefined();
    expect(records![1]!.steps![0]!.files).toBeUndefined();
  });

  it('does not apply to a chat that only used edit tools', async () => {
    const db = createV2Database();
    db.session('root');
    db.step('m1', 'root', ['edited.ts', 'manual.ts']);
    db.tool('root', 'edit');
    db.database.close();

    const records = await readLocalSessionStepRecords('root', db.path, 2);

    await expect(combineSessionStepFiles('root', records!)).resolves.toEqual({
      applies: false,
      files: [],
    });
  });

  it('reads v1 patch parts', async () => {
    const { path, database } = createDatabase(`
      CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, time_created INTEGER, revert TEXT);
      CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (message_id TEXT, session_id TEXT, data TEXT);
      INSERT INTO session VALUES ('root', NULL, 1, NULL);
      INSERT INTO message VALUES
        ('msg_1', 'root', 1, '{"role":"user","time":{"created":1}}'),
        ('msg_2', 'root', 2, '{"role":"assistant","time":{"created":2,"completed":3}}'),
        ('msg_3', 'root', 4, '{"role":"user","time":{"created":4}}'),
        ('msg_4', 'root', 5, '{"role":"assistant","time":{"created":5,"completed":6}}');
    `);
    const insert = database.prepare('INSERT INTO part VALUES (?, ?, ?)');
    const part = (message: string, data: string) => insert.run(message, 'root', data);
    part('msg_2', JSON.stringify({ type: 'patch', files: ['/repo/a.ts'] }));
    part('msg_2', JSON.stringify({ type: 'patch', files: ['/repo/b.ts'] }));
    part('msg_4', JSON.stringify({ type: 'patch', files: ['/repo/rewound.ts'] }));
    part('msg_4', JSON.stringify({ type: 'tool', tool: 'bash' }));

    const first = { startedAt: 2, completedAt: 3, files: ['/repo/a.ts', '/repo/b.ts'] };
    await expect(readLocalSessionStepRecords('root', path, 1)).resolves.toEqual([
      {
        id: 'root',
        createdAt: 1,
        ranShell: true,
        steps: [first, { startedAt: 5, completedAt: 6, files: ['/repo/rewound.ts'] }],
      },
    ]);
    database.exec(`UPDATE session SET revert = '{"messageID":"msg_3","snapshot":"abc"}'`);
    await expect(readLocalSessionStepRecords('root', path, 1)).resolves.toEqual([
      { id: 'root', createdAt: 1, ranShell: false, hiddenFrom: 5, steps: [first] },
    ]);
    database.close();
  });

  it.each(['fork', 'missing session', 'schema', 'missing file'] as const)(
    'returns null so the API answers for a %s',
    async (reason) => {
      const db = createV2Database();
      if (reason !== 'missing session') db.session('root');
      if (reason === 'fork') db.database.exec("UPDATE session_v2 SET fork_session_id = 'source'");
      if (reason === 'schema') db.database.exec('ALTER TABLE session_v2 DROP COLUMN path');
      db.database.close();

      await expect(
        readLocalSessionStepRecords(
          'root',
          reason === 'missing file' ? `${db.path}.missing` : db.path,
          2
        )
      ).resolves.toBeNull();
    }
  );
});

describe('API step records', () => {
  const assistant = (id: string, files: string[], tool?: string) =>
    ({
      id,
      type: 'assistant' as const,
      agent: 'build',
      model: { providerID: 'openai', id: 'model' },
      time: { created: Number(id), completed: Number(id) + 0.5 },
      content: tool
        ? [
            {
              type: 'tool' as const,
              id: 'call',
              name: tool,
              state: { status: 'streaming' as const, input: '' },
              time: { created: 0 },
            },
          ]
        : [],
      snapshot: { start: `start-${id}`, end: `end-${id}`, files },
    }) satisfies SessionMessageInfo;
  const session = { id: 'root', projectID: 'project', directory: '/repo' };

  it('pages v2 history and orders its steps oldest first', async () => {
    const readPage = vi.fn(async (cursor: string | undefined): Promise<SessionMessagesResponse> =>
      cursor
        ? { data: [assistant('1', ['a.ts', 'b.ts'], 'shell')], cursor: {} }
        : { data: [assistant('2', ['a.ts'])], cursor: { next: 'older' } }
    );

    await expect(readV2SessionStepRecord(session, readPage)).resolves.toEqual({
      id: 'root',
      ranShell: true,
      steps: [
        {
          location: { projectID: 'project', directory: '/repo', checkout: '/repo' },
          startedAt: 1,
          completedAt: 1.5,
          start: 'start-1',
          end: 'end-1',
          files: ['/repo/a.ts', '/repo/b.ts'],
        },
        expect.objectContaining({ startedAt: 2, files: ['/repo/a.ts'] }),
      ],
    });
  });

  it('reports an oversized older v2 page as truncated', async () => {
    const readPage = async (cursor: string | undefined): Promise<SessionMessagesResponse> => {
      if (cursor) throw new OpenCodeResponseTooLargeError(1);
      return { data: [assistant('2', ['a.ts'], 'shell')], cursor: { next: 'older' } };
    };

    await expect(readV2SessionStepRecord(session, readPage)).resolves.toMatchObject({
      steps: [{ files: ['/repo/a.ts'] }],
      unread: true,
    });
  });

  it('reads smaller pages when a full page is too large', async () => {
    const readPage = vi.fn(
      async (_cursor: string | undefined, limit: number): Promise<SessionMessagesResponse> => {
        if (limit > 10) throw new OpenCodeResponseTooLargeError(1);
        return { data: [assistant('2', ['a.ts'], 'shell')], cursor: {} };
      }
    );

    const record = await readV2SessionStepRecord(session, readPage);

    expect(record).toMatchObject({ ranShell: true, steps: [{ files: ['/repo/a.ts'] }] });
    expect(record.unread).toBeUndefined();
  });

  it('stops paging when the cumulative byte budget is spent', async () => {
    let page = 0;
    const budget = createStepFilesBudget();
    const readPage = vi.fn(async (): Promise<SessionMessagesResponse> => {
      page += 1;
      // The transport charges what it received.
      budget.bytes -= 1024 * 1024;
      const message = assistant(String(100 - page), [`${page}.ts`], 'shell');
      return {
        data: [{ ...message, content: [{ type: 'text', text: 'x'.repeat(1024 * 1024) }] }],
        cursor: page < 20 ? { next: String(page) } : {},
      };
    });

    const record = await readV2SessionStepRecord(session, readPage, budget);

    expect(readPage).toHaveBeenCalledTimes(16);
    expect(record.steps).toHaveLength(16);
    expect(record.unread).toBe(true);
  });

  it.each([
    ['file', { files: 2 }],
    ['time', { deadline: 0 }],
  ])('shares a spent %s budget with the next session', async (_name, limit) => {
    const readPage = vi.fn(async (): Promise<SessionMessagesResponse> => ({
      data: [assistant('1', ['a.ts', 'b.ts'])],
      cursor: {},
    }));
    const budget = { ...createStepFilesBudget(), ...limit };
    await readV2SessionStepRecord(session, readPage, budget);
    const reads = readPage.mock.calls.length;

    await expect(readV2SessionStepRecord(session, readPage, budget)).resolves.toEqual({
      id: 'root',
      steps: [],
      unread: true,
    });
    expect(readPage).toHaveBeenCalledTimes(reads);
  });

  it('does not spend the file budget on rewound steps', async () => {
    const budget = { ...createStepFilesBudget(), files: 2 };
    const record = await readV2SessionStepRecord(
      { ...session, revertID: '3' },
      async () => ({
        data: [
          assistant('4', ['x.ts', 'y.ts', 'z.ts']),
          assistant('3', ['b.ts']),
          assistant('2', ['a.ts']),
        ],
        cursor: {},
      }),
      budget
    );

    expect(record.steps).toMatchObject([{ startedAt: 2, files: ['/repo/a.ts'] }]);
    expect(record.truncated).toBeUndefined();
    expect(budget.files).toBe(1);
  });

  it('orders copied messages of a fork by position, not by ID', async () => {
    const copied = (position: number) => ({
      ...assistant(String(position), [`${position}.ts`]),
      id: `msg_fork_${position}`,
    });
    const record = await readV2SessionStepRecord(
      { ...session, revertID: 'msg_fork_20' },
      async () => ({ data: [copied(100), copied(20), copied(9)], cursor: {} })
    );

    expect(record.steps).toMatchObject([{ files: ['/repo/9.ts'] }]);
  });

  it('never gives concurrent readers more than the remaining budget', () => {
    const shares = splitStepFilesBudget({ bytes: 10, files: -1, deadline: 5 }, 3);
    expect(shares).toEqual(Array.from({ length: 3 }, () => ({ bytes: 3, files: 0, deadline: 5 })));
  });

  it.each(['cut off', 'too large'])('does not read %s history as edit-only', async (reason) => {
    let cursor = 0;
    const readPage = async (): Promise<SessionMessagesResponse> => {
      if (reason === 'too large') throw new OpenCodeResponseTooLargeError(1);
      cursor += 1;
      return { data: [assistant(String(cursor), [])], cursor: { next: String(cursor) } };
    };

    const record = await readV2SessionStepRecord(session, readPage);

    expect(record.ranShell).toBeUndefined();
    await expect(combineSessionStepFiles('root', [record])).resolves.toEqual({
      applies: true,
      files: [],
      truncated: true,
    });
  });

  it.each([
    ['/repo', 'src/a.ts', '/repo/src/a.ts'],
    ['/repo', '/repo/src/a.ts', '/repo/src/a.ts'],
    ['/repo', '/elsewhere/a.ts', '/elsewhere/a.ts'],
    ['C:\\repo', 'C:/repo/src/a.ts', 'C:/repo/src/a.ts'],
    ['C:\\', 'a.ts', 'C:/a.ts'],
    ['\\\\server\\share\\', 'src/a.ts', '//server/share/src/a.ts'],
    ['\\\\server\\share', '//server/share/src/a.ts', '//server/share/src/a.ts'],
    ['/home/venv/repo', '/home/venv/repo/a.ts', '/home/venv/repo/a.ts'],
  ])('resolves a file recorded in %s as %s', async (directory, file, expected) => {
    const record = await readV2SessionStepRecord({ ...session, directory }, async () => ({
      data: [assistant('1', [file], 'shell')],
      cursor: {},
    }));

    await expect(combineSessionStepFiles('root', [record], null)).resolves.toEqual({
      applies: true,
      files: [{ path: expected }],
    });
  });

  it('resolves paged steps on both sides of two moves', async () => {
    const move = (id: string, to: string, previous?: string) => {
      const message: Extract<SessionMessageInfo, { type: 'location-switched' }> = {
        id,
        type: 'location-switched',
        time: { created: Number(id) },
        location: { directory: to },
        projectID: 'project',
        subpath: '',
      };
      if (previous) {
        message.previous = {
          location: { directory: previous },
          projectID: 'project',
          subpath: '',
        };
      }
      return message;
    };
    const pages: SessionMessageInfo[][] = [
      [assistant('5', ['a.ts'], 'shell'), move('4', '/third')],
      [assistant('3', ['a.ts']), move('2', '/second', '/first')],
      [assistant('1', ['a.ts'])],
    ];
    const record = await readV2SessionStepRecord(
      // The session was read before its last move.
      { ...session, directory: '/second' },
      async (cursor) => ({
        data: pages[Number(cursor ?? 0)]!,
        cursor: Number(cursor ?? 0) < 2 ? { next: String(Number(cursor ?? 0) + 1) } : {},
      })
    );

    expect(record.steps!.flatMap((step) => step.files)).toEqual([
      '/first/a.ts',
      '/second/a.ts',
      '/third/a.ts',
    ]);
    expect(record.truncated).toBeUndefined();
  });

  it('omits relative paths from before a move without a recorded origin', async () => {
    const record = await readV2SessionStepRecord(session, async () => ({
      data: [
        assistant('3', ['a.ts'], 'shell'),
        {
          id: '2',
          type: 'location-switched',
          time: { created: 2 },
          location: { directory: '/repo' },
        },
        assistant('1', ['b.ts']),
        assistant('0', ['d.ts', '/old/c.ts']),
      ],
      cursor: {},
    }));

    await expect(combineSessionStepFiles('root', [record], null)).resolves.toEqual({
      applies: true,
      files: [{ path: '/old/c.ts' }, { path: '/repo/a.ts' }],
      // A folder that nothing recorded stays unknown.
      placements: [
        { from: 0, through: 1.5 },
        { from: 3, through: 3.5, directory: '/repo' },
      ],
      truncated: true,
    });
  });

  it.each([
    ['shell', true],
    ['read', false],
  ])('checks a Code Mode call to %s', async (tool, ranShell) => {
    const message = assistant('1', ['script-output.txt'], 'execute');
    const record = await readV2SessionStepRecord(session, async () => ({
      data: [
        {
          ...message,
          content: [
            {
              type: 'tool',
              id: 'call',
              name: 'execute',
              time: { created: 1 },
              state: {
                status: 'completed',
                input: {},
                content: [{ type: 'text', text: '' }],
                metadata: { toolCalls: [{ tool, status: 'completed' }] },
              },
            },
          ],
        },
      ],
      cursor: {},
    }));

    expect(record.ranShell).toBe(ranShell);
  });

  const createTransport = () =>
    new OpenCodeTransport({
      getUrl: () => 'http://localhost:4096',
      getWorkspaceCwd: () => undefined,
      getStatus: () => ({ state: 'running', url: 'http://localhost:4096', eventStream: 'healthy' }),
      isDisposing: () => false,
      updateEventStreamState: vi.fn(),
      emitEvent: vi.fn(),
    });

  it('serves step records through the v2 transport', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input));
        if (url.pathname === '/global/health')
          return Response.json({ healthy: true, version: '2.3.2' });
        if (url.pathname === '/api/session/root')
          return Response.json({
            data: {
              id: 'root',
              projectID: 'project',
              location: { directory: '/repo/app' },
              subpath: 'app',
              time: { created: 0 },
            },
          });
        if (url.pathname === '/api/session/root/message')
          return Response.json({ data: [assistant('1', ['app/a.ts'], 'shell')], cursor: {} });
        throw new Error(`Unexpected request: ${url.pathname}`);
      })
    );
    const transport = createTransport();
    expect(await transport.checkHealth()).toBe(true);

    await expect(transport.request('GET', '/session/root/step-files')).resolves.toMatchObject({
      id: 'root',
      ranShell: true,
      steps: [
        {
          location: { projectID: 'project', directory: '/repo/app', checkout: '/repo' },
          files: ['/repo/app/a.ts'],
        },
      ],
    });
  });

  it('lists children by parent across folders and pages', async () => {
    const child = (id: string, directory: string) => ({
      id,
      parentID: 'root',
      projectID: 'project',
      title: id,
      location: { directory },
      time: { created: 1, updated: 1 },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    const queries: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input));
        if (url.pathname === '/global/health')
          return Response.json({ healthy: true, version: '2.3.2' });
        if (url.pathname !== '/api/session') throw new Error(`Unexpected request: ${url.pathname}`);
        queries.push(url.search);
        return Response.json(
          url.searchParams.has('cursor')
            ? { data: [child('last', '/old/sub')], cursor: { next: 'end' } }
            : {
                data: Array.from({ length: 1000 }, (_, index) => child(`child-${index}`, '/old')),
                cursor: { next: 'older' },
              }
        );
      })
    );
    const transport = createTransport();
    expect(await transport.checkHealth()).toBe(true);

    const children = await transport.request('GET', '/session/root/children', undefined, {
      directory: '/old',
    });

    expect(children).toHaveLength(1001);
    expect(queries).toEqual([
      '?parentID=root&limit=1000',
      '?parentID=root&limit=1000&cursor=older',
    ]);
  });

  it('limits each wire response to the shared budget', async () => {
    const limits: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input));
        if (url.pathname === '/global/health')
          return Response.json({ healthy: true, version: '2.3.2' });
        if (url.pathname === '/api/session/root')
          return Response.json({
            data: {
              id: 'root',
              projectID: 'project',
              location: { directory: '/repo' },
              time: { created: 0 },
            },
          });
        limits.push(url.searchParams.get('limit')!);
        const message = assistant('1', ['a.ts'], 'shell');
        return Response.json({
          data: [{ ...message, content: [{ type: 'text', text: 'x'.repeat(5_000) }] }],
          cursor: {},
        });
      })
    );
    const transport = createTransport();
    expect(await transport.checkHealth()).toBe(true);
    const budget = { ...createStepFilesBudget(), bytes: 8_000 };

    await expect(
      transport.request('GET', '/session/root/step-files', undefined, { stepFilesBudget: budget })
    ).resolves.toEqual({ id: 'root', createdAt: 0, steps: [], unread: true });

    expect(limits).toEqual(['100', '10']);
    expect(budget.bytes).toBeLessThanOrEqual(0);
  });

  const v1 = (id: number, role: string, parts: object[]) => ({
    info: { id: `msg_${id}`, role, time: { created: id, completed: id + 0.5 } },
    parts,
  });

  it('pages v1 patch parts and shell tools within the byte budget', async () => {
    const pages = [
      [v1(3, 'user', []), v1(4, 'assistant', [{ type: 'tool', tool: 'bash' }])],
      [v1(1, 'user', []), v1(2, 'assistant', [{ type: 'patch', files: ['/repo/a.ts'] }])],
    ];
    const readPage = vi.fn(async (cursor: string | undefined, limit: number, maxBytes: number) => {
      if (limit > 10) throw new OpenCodeResponseTooLargeError(maxBytes);
      return cursor ? { data: pages[1] } : { data: pages[0], nextCursor: 'older' };
    });
    const budget = { ...createStepFilesBudget(), bytes: 10_000 };

    await expect(readV1SessionStepRecord({ id: 'root' }, readPage, budget)).resolves.toEqual({
      id: 'root',
      ranShell: true,
      steps: [
        { startedAt: 2, completedAt: 2.5, files: ['/repo/a.ts'] },
        { startedAt: 4, completedAt: 4.5, files: [] },
      ],
    });
    expect(readPage.mock.calls.map(([, limit, maxBytes]) => [limit, maxBytes > 4_000])).toEqual([
      [100, true],
      [10, true],
      [10, true],
    ]);
  });

  it('leaves out v1 messages behind a staged rewind', async () => {
    const record = await readV1SessionStepRecord({ id: 'root', revertID: 'msg_3' }, async () => ({
      data: [
        v1(1, 'user', []),
        v1(2, 'assistant', [{ type: 'patch', files: ['/repo/a.ts'] }]),
        v1(3, 'user', []),
        v1(4, 'assistant', [
          { type: 'patch', files: ['/repo/rewound.ts'] },
          { type: 'tool', tool: 'bash' },
        ]),
      ],
    }));

    expect(record).toEqual({
      id: 'root',
      ranShell: false,
      hiddenFrom: 4,
      steps: [{ startedAt: 2, completedAt: 2.5, files: ['/repo/a.ts'] }],
    });
  });

  describe('forks', () => {
    const fork = { ...session, directory: '/new', createdAt: 100, forkID: 'ses_source' };
    const read = (readMoves?: () => Promise<SessionMessagesResponse>) =>
      readV2SessionStepRecord(
        fork,
        async () => ({
          data: [assistant('101', ['own.ts'], 'shell'), assistant('1', ['copied.ts', '/abs/b.ts'])],
          cursor: {},
        }),
        undefined,
        readMoves
      );
    const move = (at: number, from: string, to: string): SessionMessageInfo => ({
      id: `msg_move${at}`,
      type: 'location-switched',
      time: { created: at },
      location: { directory: to },
      previous: { location: { directory: from }, projectID: 'project', subpath: '' },
    });

    it('resolves copied steps in the folder the source had at the fork boundary', async () => {
      const readMoves = vi.fn(async () => ({
        data: [move(90, '/middle', '/new'), move(50, '/old', '/middle')],
        cursor: {},
      }));
      const record = await read(readMoves);

      expect(readMoves).toHaveBeenCalledExactlyOnceWith(
        'ses_source',
        'type=location-switched&limit=100&order=desc',
        expect.any(Number)
      );
      await expect(combineSessionStepFiles('root', [record], null)).resolves.toEqual({
        applies: true,
        files: [{ path: '/abs/b.ts' }, { path: '/old/copied.ts' }, { path: '/new/own.ts' }],
        placements: [
          { from: 1, through: 1.5, directory: '/old' },
          { from: 101, through: 101.5, directory: '/new' },
        ],
      });
    });

    it('starts a fork in its own folder after a move that it copied', async () => {
      // The source moved to /middle, was edited, then moved to /new, where the fork was created.
      const history: SessionMessageInfo[] = [
        assistant('101', ['own.ts'], 'shell'),
        assistant('20', ['copied.ts']),
        move(10, '/first', '/middle'),
        assistant('5', ['early.ts']),
      ];
      const record = await readV2SessionStepRecord(fork, async () => ({
        data: history,
        cursor: {},
      }));

      await expect(combineSessionStepFiles('root', [record], null)).resolves.toMatchObject({
        files: expect.arrayContaining([
          { path: '/first/early.ts' },
          { path: '/middle/copied.ts' },
          { path: '/new/own.ts' },
        ]),
        placements: [
          { from: 5, through: 5.5, directory: '/first' },
          { from: 20, through: 20.5, directory: '/middle' },
          { from: 101, through: 101.5, directory: '/new' },
        ],
      });
      // A move of the fork itself still applies, and its origin is the folder the fork started in.
      history.unshift(assistant('121', ['moved.ts']), move(120, '/new', '/last'));
      const moved = await readV2SessionStepRecord({ ...fork, directory: '/last' }, async () => ({
        data: history,
        cursor: {},
      }));
      expect(moved.steps!.map((step) => step.location?.directory)).toEqual([
        '/first',
        '/middle',
        '/new',
        '/last',
      ]);
    });

    it('keeps the folder of a fork whose source never moved', async () => {
      const result = await combineSessionStepFiles(
        'root',
        [await read(async () => ({ data: [], cursor: {} }))],
        null
      );
      expect(result.files).toContainEqual({ path: '/new/copied.ts' });
      expect(result.placements).toBeUndefined();
    });

    it.each([
      ['was deleted', async () => Promise.reject(new Error('404 Session not found'))],
      ['cannot be listed', undefined],
      [
        'moved too often to find the boundary',
        async () => ({
          data: Array.from({ length: 100 }, (_, index) => move(99 - index / 2, '/x', '/y')),
          cursor: {},
        }),
      ],
    ])('does not guess copied relative paths when the source %s', async (_reason, readMoves) => {
      await expect(combineSessionStepFiles('root', [await read(readMoves)], null)).resolves.toEqual(
        {
          applies: true,
          files: [{ path: '/abs/b.ts' }, { path: '/new/own.ts' }],
          placements: [
            { from: 1, through: 1.5 },
            { from: 101, through: 101.5, directory: '/new' },
          ],
          truncated: true,
        }
      );
    });
  });
});

describe('resolveCheckout', () => {
  it.each([
    ['/repo', '', '/repo'],
    ['/repo/packages/app', 'packages/app', '/repo'],
    ['/src', 'src', '/'],
    ['C:\\repo\\packages\\app', 'packages\\app', 'C:/repo'],
    ['C:\\src', 'src', 'C:/'],
    ['C:\\Src', 'src', 'C:/'],
    ['c:\\Repo\\Packages\\App', 'packages/app', 'c:/Repo'],
    ['\\\\server\\share\\Src', 'src', '//server/share'],
    // POSIX folders that differ in case are different folders.
    ['/repo/Src', 'src', '/repo/Src'],
    ['\\\\server\\share\\src', 'src', '//server/share'],
    // A moved session can keep a subpath that no longer matches its directory.
    ['/elsewhere', 'packages/app', '/elsewhere'],
  ])('finds the checkout root of %s', (directory, subpath, expected) => {
    expect(resolveCheckout(directory, subpath)).toBe(expected);
  });
});

describe('combineSessionStepFiles', { timeout: 30_000 }, () => {
  function createSnapshots(
    data = mkdtempSync(join(tmpdir(), 'varro-step-snapshots-')),
    name = 'repo'
  ) {
    temporaryDirectories.push(data);
    const checkout = join(data, name);
    mkdirSync(checkout);
    const hash = createHash('sha1').update(realpathSync.native(checkout)).digest('hex');
    const gitDirectory = join(data, 'snapshot', 'project', hash);
    const git = (...args: string[]) =>
      execFileSync('git', [`--git-dir=${gitDirectory}`, `--work-tree=${checkout}`, ...args], {
        cwd: checkout,
        encoding: 'utf8',
      }).trim();
    mkdirSync(gitDirectory, { recursive: true });
    git('init', '--quiet');
    const root = checkout.replaceAll('\\', '/');
    return {
      data,
      root,
      write: (file: string, content: string | Buffer) =>
        writeFileSync(join(checkout, file), content),
      remove: (file: string) => rmSync(join(checkout, file)),
      capture: (scope = '.') => {
        git('add', '--all', scope);
        return git('write-tree');
      },
      record: (
        id: string,
        files: string[] | undefined,
        [start, startedAt]: [string, number],
        [end, completedAt]: [string, number],
        directory = root
      ): SessionStepRecord => ({
        id,
        ranShell: true,
        steps: [
          {
            location: { projectID: 'project', directory, checkout: root },
            start,
            startedAt,
            end,
            completedAt,
            files: files?.map((file) => `${root}/${file}`),
          },
        ],
      }),
    };
  }

  it('reports the net change of the whole tree with status and line counts', async () => {
    const repo = createSnapshots();
    repo.write('edited.ts', 'one\ntwo\n');
    repo.write('removed.ts', 'gone\n');
    repo.write('restored.ts', 'same\n');
    repo.write('unrecorded.ts', 'before\n');
    const before = repo.capture();
    repo.write('edited.ts', 'one\nchanged\nthree\n');
    repo.write('new file.ts', 'a\nb\n');
    repo.write('temporary.ts', 'x\n');
    repo.write('restored.ts', 'different\n');
    const middle = repo.capture();
    repo.remove('temporary.ts');
    repo.remove('removed.ts');
    repo.write('restored.ts', 'same\n');
    repo.write('image.bin', Buffer.from([0, 1, 2]));
    repo.write('unrecorded.ts', 'after\n');
    const after = repo.capture();

    const result = await combineSessionStepFiles(
      'root',
      [
        repo.record('root', ['edited.ts', 'temporary.ts', 'restored.ts'], [before, 1], [middle, 5]),
        repo.record(
          'child',
          ['edited.ts', 'new file.ts', 'temporary.ts', 'restored.ts', 'removed.ts', 'image.bin'],
          [middle, 2],
          [after, 9]
        ),
      ],
      repo.data
    );

    // Files created and deleted, restored, or changed outside every step are absent.
    expect(result.files.toSorted((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: `${repo.root}/edited.ts`, status: 'edited', additions: 2, deletions: 1 },
      { path: `${repo.root}/image.bin`, status: 'added' },
      { path: `${repo.root}/new file.ts`, status: 'added', additions: 2, deletions: 0 },
      { path: `${repo.root}/removed.ts`, status: 'removed', additions: 0, deletions: 1 },
    ]);
    expect(result.covered).toEqual({
      through: 5,
      directories: expect.arrayContaining([repo.root, '/tmp']),
      ranges: [{ from: 1, through: 5, directory: repo.root }],
      scratch: expect.arrayContaining(['/tmp']),
    });
    expect(result.truncated).toBeUndefined();
  });

  it('compares each file only in snapshots of folders that contain it', async () => {
    const repo = createSnapshots();
    mkdirSync(join(repo.root, 'sub'));
    repo.write('sub/restored.ts', 'same\n');
    repo.write('sub/shared.ts', 'one\n');
    const before = repo.capture();
    repo.write('root.ts', 'root\n');
    repo.write('sub/temporary.ts', 'x\n');
    repo.write('sub/restored.ts', 'different\n');
    repo.write('sub/shared.ts', 'one\ntwo\n');
    const middle = repo.capture();
    repo.remove('sub/temporary.ts');
    repo.write('sub/restored.ts', 'same\n');
    repo.write('sub/shared.ts', 'one\ntwo\nthree\n');
    repo.write('sub/child.ts', 'child\n');
    // The child's trees keep an old copy of files outside its folder.
    const after = repo.capture('sub');
    const shared = ['sub/temporary.ts', 'sub/restored.ts', 'sub/shared.ts'];

    const result = await combineSessionStepFiles(
      'root',
      [
        repo.record('root', ['root.ts', ...shared], [before, 1], [middle, 2]),
        repo.record(
          'child',
          [...shared, 'sub/child.ts'],
          [middle, 3],
          [after, 4],
          `${repo.root}/sub`
        ),
      ],
      repo.data
    );

    expect(result.files.toSorted((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: `${repo.root}/root.ts`, status: 'added', additions: 1, deletions: 0 },
      { path: `${repo.root}/sub/child.ts`, status: 'added', additions: 1, deletions: 0 },
      { path: `${repo.root}/sub/shared.ts`, status: 'edited', additions: 2, deletions: 0 },
    ]);
  });

  it('uses every snapshot of a folder that contains the file, and no other', async () => {
    const repo = createSnapshots();
    mkdirSync(join(repo.root, 'sub'));
    repo.write('root.ts', 'old\n');
    const childStart = repo.capture();
    repo.write('sub/temporary.ts', 'x\n');
    // Only the root's folder contains this edit, so the child's first tree has an old copy.
    repo.write('root.ts', 'old\nby hand\n');
    const rootStart = repo.capture();
    repo.write('root.ts', 'old\nby hand\nby root\n');
    repo.remove('sub/temporary.ts');
    const rootEnd = repo.capture();

    const result = await combineSessionStepFiles(
      'root',
      [
        repo.record('root', ['root.ts'], [rootStart, 3], [rootEnd, 4]),
        // The child created a file that was gone by the root's last snapshot.
        repo.record(
          'child',
          ['sub/temporary.ts'],
          [childStart, 1],
          [rootStart, 2],
          `${repo.root}/sub`
        ),
      ],
      repo.data
    );

    expect(result.files).toEqual([
      { path: `${repo.root}/root.ts`, status: 'edited', additions: 1, deletions: 0 },
    ]);
  });

  it('keeps counts for a migrated absolute path and a path outside the checkout apart', async () => {
    const repo = createSnapshots();
    const before = repo.capture();
    repo.write('a.ts', 'a\n');
    const after = repo.capture();
    const record = await readV2SessionStepRecord(
      { id: 'root', projectID: 'project', directory: repo.root },
      async () => ({
        data: [
          {
            id: '1',
            type: 'assistant',
            agent: 'build',
            model: { providerID: 'openai', id: 'model' },
            time: { created: 1, completed: 2 },
            content: [],
            snapshot: { start: before, end: after, files: [`${repo.root}/a.ts`, '/other/b.ts'] },
          },
          {
            id: '0',
            type: 'shell',
            shellID: 's',
            command: 'ls',
            status: 'exited',
            time: { created: 0 },
          },
        ],
        cursor: {},
      })
    );

    await expect(combineSessionStepFiles('root', [record], repo.data)).resolves.toMatchObject({
      files: [
        { path: `${repo.root}/a.ts`, status: 'added', additions: 1, deletions: 0 },
        { path: '/other/b.ts' },
      ],
    });
  });

  it('compares a moved session in the checkout of each step', async () => {
    const old = createSnapshots();
    const next = createSnapshots(old.data, 'next');
    const db = createV2Database();
    db.session('root', null, next.root);
    db.tool('root', 'shell');
    const step = (seq: number, start: string, end: string) =>
      db.database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)').run(
        `m${seq}`,
        'root',
        'assistant',
        seq,
        JSON.stringify({
          time: { created: seq, completed: seq + 0.5 },
          snapshot: { start, end, files: ['a.ts'] },
        })
      );
    old.write('a.ts', 'one\n');
    const oldBefore = old.capture();
    old.write('a.ts', 'one\ntwo\n');
    step(1, oldBefore, old.capture());
    db.message('m2', 'root', 'location-switched', {
      location: { directory: next.root },
      projectID: 'project',
      subpath: '',
      previous: { location: { directory: old.root }, projectID: 'project', subpath: '' },
    });
    const nextBefore = next.capture();
    next.write('a.ts', 'new\n');
    step(3, nextBefore, next.capture());
    db.database.close();

    const records = await readLocalSessionStepRecords('root', db.path, 2);
    const result = await combineSessionStepFiles('root', records!, old.data);

    expect(result.files).toEqual([
      { path: `${old.root}/a.ts`, status: 'edited', additions: 1, deletions: 0 },
      { path: `${next.root}/a.ts`, status: 'added', additions: 1, deletions: 0 },
    ]);
    expect(result.covered?.ranges).toEqual([
      { from: 1, through: 1.5, directory: old.root },
      { from: 3, through: 3.5, directory: next.root },
    ]);
  });

  it('keeps the same relative name in two checkouts apart when one store is unreadable', async () => {
    const repo = createSnapshots();
    const before = repo.capture();
    repo.write('a.ts', 'a\n');
    const after = repo.capture();
    const record = repo.record('root', ['a.ts'], [before, 5], [after, 6]);
    record.steps!.unshift({
      location: { projectID: 'project', directory: '/missing/old', checkout: '/missing/old' },
      start: before,
      startedAt: 1,
      end: after,
      completedAt: 2,
      files: ['/missing/old/a.ts'],
    });

    const result = await combineSessionStepFiles('root', [record], repo.data);

    expect(result.files).toEqual([
      { path: `${repo.root}/a.ts`, status: 'added', additions: 1, deletions: 0 },
      { path: '/missing/old/a.ts' },
    ]);
    expect(result.covered?.ranges).toEqual([{ from: 5, through: 6, directory: repo.root }]);
  });

  it('covers only completely recorded steps of the root', async () => {
    const repo = createSnapshots();
    const tree = repo.capture();
    const location = { projectID: 'project', directory: repo.root, checkout: repo.root };
    const complete = { location, start: tree, end: tree, files: [] };
    const root: SessionStepRecord = {
      id: 'root',
      ranShell: true,
      steps: [
        // Snapshots were disabled, then enabled, then one capture failed.
        { location, startedAt: 1, completedAt: 2 },
        { ...complete, startedAt: 9, completedAt: 10 },
        { ...complete, startedAt: 11, completedAt: 12 },
        { location, start: tree, startedAt: 13, completedAt: 14 },
        { ...complete, startedAt: 15, completedAt: 16 },
        {
          ...complete,
          location: { ...location, directory: `${repo.root}/sub` },
          startedAt: 17,
          completedAt: 18,
        },
        { location, start: tree, startedAt: 19 },
      ],
    };

    const result = await combineSessionStepFiles(
      'root',
      [root, repo.record('child', [], [tree, 1], [tree, 30])],
      repo.data
    );

    expect(result.covered).toMatchObject({
      through: 18,
      ranges: [
        { from: 9, through: 12, directory: repo.root },
        { from: 15, through: 16, directory: repo.root },
        { from: 17, through: 18, directory: `${repo.root}/sub` },
      ],
    });
  });

  it('lists only the path when a recorded change is outside the captured range', async () => {
    const repo = createSnapshots();
    const before = repo.capture();
    repo.write('a.ts', 'a\n');
    const after = repo.capture();
    const record = repo.record('root', ['a.ts'], [before, 1], [after, 2]);
    // A migrated step can have a file list without its final snapshot.
    record.steps!.push({
      location: record.steps![0]!.location,
      start: after,
      startedAt: 3,
      completedAt: 4,
      files: [`${repo.root}/a.ts`],
    });

    const result = await combineSessionStepFiles('root', [record], repo.data);

    expect(result.files).toEqual([{ path: `${repo.root}/a.ts` }]);
  });

  it('reports only the recorded side of a file replaced by a folder', async () => {
    const repo = createSnapshots();
    repo.write('old', 'file\n');
    const before = repo.capture();
    repo.remove('old');
    mkdirSync(join(repo.root, 'old'));
    repo.write('old/new.ts', 'new\n');
    const after = repo.capture();

    const result = await combineSessionStepFiles(
      'root',
      [repo.record('root', ['old'], [before, 1], [after, 2])],
      repo.data
    );

    expect(result.files).toEqual([
      { path: `${repo.root}/old`, status: 'removed', additions: 0, deletions: 1 },
    ]);
  });

  it('reports what a comparison across an unrecorded step already counts', async () => {
    const repo = createSnapshots();
    repo.write('edited.ts', 'one\n');
    repo.write('restored.ts', 'one\n');
    repo.write('covered.ts', 'one\n');
    const before = repo.capture();
    repo.write('edited.ts', 'one\ntwo\n');
    repo.write('restored.ts', 'changed\n');
    const middle = repo.capture();
    // The step in between has no snapshots, and edits files that later steps change again.
    repo.write('edited.ts', 'one\ntwo\nthree\n');
    const resumed = repo.capture();
    repo.write('edited.ts', 'one\ntwo\nthree\nfour\n');
    repo.write('restored.ts', 'one\n');
    const after = repo.capture();
    const files = ['edited.ts', 'restored.ts'];
    const record = repo.record('root', files, [before, 1], [middle, 2]);
    const { location } = record.steps![0]!;
    record.steps!.push(
      { location, startedAt: 3, completedAt: 4 },
      ...repo.record('root', files, [resumed, 5], [after, 6]).steps!
    );

    const result = await combineSessionStepFiles('root', [record], repo.data);

    // Adding the unrecorded edit to this row would count its line twice.
    expect(result.files).toEqual([
      { path: `${repo.root}/edited.ts`, status: 'edited', additions: 3, deletions: 0 },
    ]);
    expect(result.compared).toEqual(
      files.map((file) => ({ path: `${repo.root}/${file}`, from: 1, through: 6 }))
    );
    // Without a step outside the covered ranges, ranges alone answer the question.
    record.steps!.splice(1, 1);
    await expect(combineSessionStepFiles('root', [record], repo.data)).resolves.not.toHaveProperty(
      'compared'
    );
  });

  it('finds comparisons across steps in a folder that did not capture the file', async () => {
    const repo = createSnapshots();
    mkdirSync(join(repo.root, 'sub'));
    mkdirSync(join(repo.root, 'other'));
    const directory = (folder: string) => (folder ? `${repo.root}/${folder}` : repo.root);
    const steps: NonNullable<SessionStepRecord['steps']> = [];
    let previousEnd: string | undefined;
    const run = (folder: string, ...files: string[]) => {
      const at = steps.length * 2 + 1;
      // Each step writes only inside its own folder and captures it, so nothing changes between
      // one step's end and the next step's start: capturing again would return the same tree.
      const start = previousEnd ?? repo.capture(folder || '.');
      for (const file of files) repo.write(file, `${at}\n`);
      const end = repo.capture(folder || '.');
      previousEnd = end;
      steps.push(
        ...repo.record('root', files, [start, at], [end, at + 1], directory(folder)).steps!
      );
    };
    // Every step in either folder captures `sub/both.ts`. Only the first folder captures `root.ts`.
    run('', 'root.ts', 'sub/both.ts');
    run('sub', 'sub/both.ts');
    run('', 'root.ts', 'sub/both.ts');
    run('sub', 'sub/both.ts');

    const combine = () =>
      combineSessionStepFiles('root', [{ id: 'root', ranShell: true, steps }], repo.data);
    const result = await combine();

    expect(result.files.toSorted((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: `${repo.root}/root.ts`, status: 'added', additions: 1, deletions: 0 },
      { path: `${repo.root}/sub/both.ts`, status: 'added', additions: 1, deletions: 0 },
    ]);
    expect(result.covered!.ranges).toHaveLength(4);
    expect(result.compared).toEqual([{ path: `${repo.root}/root.ts`, from: 1, through: 6 }]);

    // A step elsewhere matters to files that were captured on both sides of it.
    run('other', 'other/late.ts');
    const compared = async () =>
      new Map(
        (await combine()).compared?.map(({ path, from, through }) => [
          path.slice(repo.root.length + 1),
          [from, through],
        ])
      );
    expect(await compared()).toEqual(
      new Map([
        ['root.ts', [1, 6]],
        ['other/late.ts', [1, 10]],
      ])
    );
    run('sub', 'sub/both.ts');
    expect(await compared()).toEqual(
      new Map([
        ['root.ts', [1, 6]],
        ['sub/both.ts', [1, 12]],
        ['other/late.ts', [1, 10]],
      ])
    );
  });

  it.each([
    ['equal', true],
    ['different', false],
  ])('needs no store to omit a restored file with %s endpoints', async (_name, equal) => {
    const [a, b, c] = ['a', 'b', 'c'].map((digit) => digit.repeat(40)) as [string, string, string];
    const location = { projectID: 'project', directory: '/repo', checkout: '/repo' };
    const files = ['/repo/x.ts'];
    const record: SessionStepRecord = {
      id: 'root',
      ranShell: true,
      steps: [
        { location, startedAt: 1, completedAt: 2, start: a, end: b, files },
        { location, startedAt: 3, completedAt: 4, start: b, end: equal ? a : c, files },
      ],
    };
    const result = await combineSessionStepFiles('root', [record], null);
    expect(result).toEqual(
      equal
        ? { applies: true, files: [], compared: [{ path: '/repo/x.ts', from: 1, through: 4 }] }
        : { applies: true, files: [{ path: '/repo/x.ts' }] }
    );

    // The same steps as the transcript shows them, then an edit after snapshots were turned off.
    const edit = (created: number, file: string, additions: number) => ({
      info: { time: { created, completed: created + 1 }, path: { cwd: '/repo', root: '/repo' } },
      parts: [
        {
          id: `part-${created}`,
          sessionID: 'root',
          messageID: `message-${created}`,
          type: 'tool' as const,
          callID: `call-${created}`,
          tool: 'edit',
          state: {
            status: 'completed' as const,
            input: { filePath: file },
            output: 'Edit applied successfully.',
            title: file,
            metadata: { filediff: { file, additions, deletions: 1 } },
            time: { start: created, end: created + 1 },
          },
        },
      ],
    });
    const scan = MessageFileChangeScan.scan(
      [edit(1, 'x.ts', 2), edit(3, 'x.ts', 2), edit(5, 'later.ts', 4)],
      100,
      '/repo',
      MessageFileChangeScan.fromStepFiles(result, 100, '/repo'),
      { directory: '/repo' }
    ).finish();
    const rows = scan.changes.map(({ path, additions }) => [path.split('/').at(-1), additions]);
    // Only identical endpoints prove that the undone edits are gone. Nothing covers the later one.
    expect(rows).toEqual(
      equal ? [['later.ts', 4]] : [expect.arrayContaining(['x.ts']), ['later.ts', 4]]
    );
    // A remote result is never the complete comparison that `covered` stands for.
    expect(result.covered).toBeUndefined();
  });

  it('does not read a matching host store for an attach-only server', async () => {
    const repo = createSnapshots();
    const before = repo.capture();
    repo.write('a.ts', 'a\n');
    const after = repo.capture();
    const record = repo.record('root', ['a.ts'], [before, 1], [after, 2]);

    await expect(combineSessionStepFiles('root', [record], null)).resolves.toEqual({
      applies: true,
      files: [{ path: `${repo.root}/a.ts` }],
    });
  });

  it('splits a long path list across Git calls', async () => {
    const repo = createSnapshots();
    const before = repo.capture();
    const files = Array.from({ length: 300 }, (_, index) => `${'long-name-'.repeat(9)}${index}.ts`);
    for (const file of files) repo.write(file, 'x\n');
    const after = repo.capture();

    const result = await combineSessionStepFiles(
      'root',
      [repo.record('root', files, [before, 1], [after, 2])],
      repo.data
    );

    expect(result.files).toHaveLength(300);
  });

  it.each([
    ['snapshots are missing', { start: 'a'.repeat(40), end: 'b'.repeat(40) }],
    ['a tree is not an object ID', { start: '--output=/tmp/x', end: 'b'.repeat(40) }],
    ['the project ID is a path', { projectID: '../../project' }],
  ])('lists recorded paths without counts when %s', async (_name, override) => {
    const repo = createSnapshots();
    const record = repo.record('root', ['a.ts'], ['a'.repeat(40), 1], ['b'.repeat(40), 2]);
    const step = record.steps![0]!;
    const { projectID, ...trees } = { projectID: 'project', ...override };
    Object.assign(step, trees, { location: { ...step.location, projectID } });

    await expect(combineSessionStepFiles('root', [record], repo.data)).resolves.toEqual({
      applies: true,
      files: [{ path: `${repo.root}/a.ts` }],
    });
  });

  it('keeps v1 patch paths, which have no readable range', async () => {
    await expect(
      combineSessionStepFiles('root', [
        { id: 'root', ranShell: false, steps: [{ startedAt: 1, files: ['/repo/a.ts'] }] },
        {
          id: 'child',
          ranShell: false,
          steps: [{ startedAt: 2, files: ['/repo/a.ts', '/repo/b.ts'] }],
        },
      ])
    ).resolves.toEqual({ applies: true, files: [{ path: '/repo/a.ts' }, { path: '/repo/b.ts' }] });
  });
});

describe('rewound history', { timeout: 30_000 }, () => {
  type Message = { id: string; type: string; time: { created: number } };
  type StoredSession = {
    id: string;
    parentID?: string;
    createdAt: number;
    revert?: { messageID: string; snapshot: string; files: object[] };
    /** Start of the present run, for a session that is still working. */
    busy?: number;
    messages: Message[];
  };

  const messageID = (at: number) => `msg_${String(at).padStart(3, '0')}`;
  /** OpenCode ends every run with a marker, then reports a subagent's run to its parent. */
  const idle = (at: number) => ({
    id: messageID(at),
    type: 'idle',
    outcome: 'succeeded',
    time: { created: at },
  });
  const report = (at: number, sessionID: string) => ({
    id: messageID(at),
    type: 'synthetic',
    text: `<background-result kind="subagent" sessionID="${sessionID}" state="completed">\nDone`,
    time: { created: at },
  });

  const user = (at: number) => ({
    id: `msg_${String(at).padStart(3, '0')}`,
    type: 'user',
    text: 'prompt',
    time: { created: at },
  });

  type SnapshotStore = { data: string; root: string; capture: () => string };

  /** OpenCode names each snapshot repository after the real path of its checkout. */
  function openSnapshotStore(data: string): SnapshotStore & { gitDirectory: string } {
    const root = join(data, 'repo').replaceAll('\\', '/');
    const hash = createHash('sha1').update(realpathSync.native(root)).digest('hex');
    const gitDirectory = join(data, 'snapshot', 'project', hash);
    const git = (...args: string[]) =>
      execFileSync('git', [`--git-dir=${gitDirectory}`, `--work-tree=${root}`, ...args], {
        cwd: root,
        encoding: 'utf8',
      }).trim();
    const capture = () => {
      git('add', '--all', '.');
      return git('write-tree');
    };
    return { data, root, gitDirectory, capture };
  }

  const templates = new Map<
    string,
    { data: string; gitDirectory: string; sessions: StoredSession[] }
  >();
  const templateDirectories: string[] = [];
  afterAll(() => {
    for (const directory of templateDirectories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  /**
   * Creating the snapshots takes dozens of Git processes, so each history is built once. Every
   * test gets its own copy of the store, the checkout and the stored sessions to change.
   */
  function copyHistory(name: string, build: (store: SnapshotStore) => StoredSession[]) {
    let template = templates.get(name);
    if (!template) {
      const data = mkdtempSync(join(tmpdir(), 'varro-step-rewind-'));
      templateDirectories.push(data);
      mkdirSync(join(data, 'repo'));
      const store = openSnapshotStore(data);
      mkdirSync(store.gitDirectory, { recursive: true });
      execFileSync('git', [`--git-dir=${store.gitDirectory}`, 'init', '--quiet']);
      template = { data, gitDirectory: store.gitDirectory, sessions: build(store) };
      templates.set(name, template);
    }
    const data = mkdtempSync(join(tmpdir(), 'varro-step-rewind-'));
    temporaryDirectories.push(data);
    cpSync(template.data, data, { recursive: true });
    const store = openSnapshotStore(data);
    // The copy keeps the repository name of the template's checkout until it is renamed.
    renameSync(join(data, relative(template.data, template.gitDirectory)), store.gitDirectory);
    return { store, sessions: structuredClone(template.sessions) };
  }

  const tool = (name: string, metadata?: object) => ({
    type: 'tool',
    id: 'call',
    name,
    time: { created: 0 },
    state: { status: 'completed', input: {}, content: [{ type: 'text', text: '' }], metadata },
  });

  function buildHistory({ root, capture }: SnapshotStore): StoredSession[] {
    /** One native assistant step that writes a file and can call tools. */
    const step = (at: number, file: string, content: object[] = []) => {
      const start = capture();
      writeFileSync(join(root, file), `${at}\n`);
      return {
        id: `msg_${String(at).padStart(3, '0')}`,
        type: 'assistant',
        agent: 'build',
        model: { providerID: 'openai', id: 'model' },
        time: { created: at, completed: at + 5 },
        content,
        snapshot: { start, end: capture(), files: [file] },
      };
    };
    const sessions: StoredSession[] = [
      {
        id: 'ses_root',
        createdAt: 5,
        messages: [
          user(10),
          step(20, 'kept.ts', [tool('shell')]),
          // Its subagent is created while the step runs.
          step(30, 'kept-parent.ts', [tool('subagent', { sessionID: 'ses_kept' })]),
          report(47, 'ses_kept'),
          user(60),
          step(70, 'hidden-root.ts', [tool('subagent', { sessionID: 'ses_hidden' })]),
          report(90, 'ses_hidden'),
        ],
      },
      { id: 'ses_kept', parentID: 'ses_root', createdAt: 31, messages: [user(32)] },
      { id: 'ses_hidden', parentID: 'ses_root', createdAt: 71, messages: [user(72)] },
      { id: 'ses_nested', parentID: 'ses_hidden', createdAt: 74, messages: [user(75)] },
    ];
    const [, kept, hidden, nested] = sessions as [
      StoredSession,
      StoredSession,
      StoredSession,
      StoredSession,
    ];
    kept.messages.push(step(40, 'kept-child.ts'), idle(46));
    hidden.messages.push(step(73, 'hidden-child.ts'), idle(79), report(83, 'ses_nested'));
    nested.messages.push(step(76, 'hidden-nested.ts'), idle(82));
    return sessions;
  }

  function createHistory() {
    const { store, sessions } = copyHistory('history', buildHistory);
    const [rootSession, kept] = sessions as [StoredSession, StoredSession];
    return { ...store, sessions, rootSession, kept };
  }

  function readLocal(sessions: readonly StoredSession[]) {
    const db = createV2Database();
    const insertSession = db.database.prepare(
      "INSERT INTO session_v2 VALUES (?, ?, 'project', ?, '', NULL, ?, ?, ?, ?)"
    );
    const insertMessage = db.database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
    const insertPart = db.database.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?)');
    return async (directory: string) => {
      for (const { id, parentID, createdAt, revert, busy, messages } of sessions) {
        insertSession.run(
          id,
          parentID ?? null,
          directory,
          createdAt,
          revert ? JSON.stringify(revert) : null,
          busy ?? 1,
          busy ? 0 : 2
        );
        for (const [seq, { id: storedID, type, ...data }] of messages.entries()) {
          const { content, ...envelope } = data as { content?: object[] };
          insertMessage.run(storedID + id, id, type, seq, JSON.stringify(envelope));
          for (const part of content ?? [])
            insertPart.run(storedID + id, id, 'tool', JSON.stringify(part));
        }
      }
      db.database.close();
      return (await readLocalSessionStepRecords('ses_root', db.path, 2))!;
    };
  }

  const readApi = (sessions: readonly StoredSession[]) => (directory: string) =>
    Promise.all(
      sessions.map(({ id, parentID, createdAt, revert, busy, messages }) =>
        readV2SessionStepRecord(
          {
            id,
            parentID,
            createdAt,
            revertID: revert?.messageID,
            busySince: busy,
            projectID: 'project',
            directory,
          },
          async () => ({
            data: messages
              .map((message) => ({ ...message, id: message.id + id }))
              .toReversed() as SessionMessageInfo[],
            cursor: {},
          })
        )
      )
    );

  describe.each([
    ['local database', readLocal],
    ['API', readApi],
  ])('read from the %s', (_source, read) => {
    const combine = async (
      history: Pick<SnapshotStore, 'data' | 'root'> & { sessions: StoredSession[] }
    ) => {
      const records = await read(history.sessions)(history.root);
      const result = await combineSessionStepFiles('ses_root', records, history.data);
      return {
        records,
        result,
        names: result.files.map((file) => file.path.slice(history.root.length + 1)).toSorted(),
      };
    };
    const all = [
      'hidden-child.ts',
      'hidden-nested.ts',
      'hidden-root.ts',
      'kept-child.ts',
      'kept-parent.ts',
      'kept.ts',
    ];
    const visible = ['kept-child.ts', 'kept-parent.ts', 'kept.ts'];

    it('follows a rewind that is staged, restored and committed', async () => {
      const history = createHistory();
      const { rootSession } = history;
      expect((await combine(history)).names).toEqual(all);

      rootSession.revert = {
        messageID: 'msg_060ses_root',
        snapshot: history.capture(),
        files: [{ file: 'hidden-root.ts', status: 'deleted', additions: 0, deletions: 1 }],
      };
      const staged = await combine(history);
      expect(staged.names).toEqual(visible);
      expect(staged.result.files.every((file) => file.status === 'added')).toBe(true);
      expect(staged.result.covered).toMatchObject({
        through: 35,
        ranges: [{ from: 20, through: 35, directory: history.root }],
      });
      expect(staged.result.truncated).toBeUndefined();
      // Neither names nor trees of rewound steps leave the reader for the rewound session.
      const hidden = rootSession.messages.at(-2) as Message & { snapshot: { end: string } };
      const root = JSON.stringify(staged.records.find((record) => record.id === 'ses_root'));
      expect(root).not.toContain('hidden-root.ts');
      expect(root).not.toContain(hidden.snapshot.end);

      delete rootSession.revert;
      const restored = await combine(history);
      expect(restored.names).toEqual(all);
      expect(restored.result.covered?.through).toBe(75);

      // A commit deletes the messages, but OpenCode keeps the subagents they started.
      rootSession.messages.splice(4);
      const committed = await combine(history);
      expect(committed.names).toEqual(visible);
      expect(committed.result.covered?.through).toBe(35);
      // Nothing records why those subagents exist, so the list does not claim to be complete.
      expect(committed.result.truncated).toBe(true);
    });

    it('treats a chat as edit-only when its only shell call was rewound', async () => {
      const history = createHistory();
      history.sessions.splice(1);
      history.rootSession.revert = { messageID: 'msg_010ses_root', snapshot: '', files: [] };

      expect((await combine(history)).result).toEqual({ applies: false, files: [] });
    });

    it('leaves out steps that a subagent itself rewound', async () => {
      const history = createHistory();
      history.kept.revert = { messageID: 'msg_032ses_kept', snapshot: '', files: [] };

      expect((await combine(history)).names).toEqual(
        all.filter((name) => name !== 'kept-child.ts')
      );
    });

    it('does not count what an earlier subagent did after the rewind boundary', async () => {
      const history = createHistory();
      history.rootSession.revert = { messageID: 'msg_060ses_root', snapshot: '', files: [] };
      const [late] = history.kept.messages.splice(1);
      history.kept.messages.push({ ...late!, time: { created: 80, completed: 81 } as never });

      const { names, result } = await combine(history);
      expect(names).toEqual(['kept-parent.ts', 'kept.ts']);
      expect(result.truncated).toBe(true);
    });

    /** One native assistant step whose snapshots enclose `change`. */
    const nativeStep =
      ({ capture }: SnapshotStore) =>
      (at: number, completed: number, content: object[], change: () => string[]) => {
        const start = capture();
        const files = change();
        return {
          id: messageID(at),
          type: 'assistant',
          agent: 'build',
          model: { providerID: 'openai', id: 'model' },
          time: { created: at, completed },
          content,
          snapshot: { start, end: capture(), files },
        };
      };

    /** An earlier subagent creates `late.ts` while the parent's later, rewound step runs. */
    function buildLateWork(store: SnapshotStore): StoredSession[] {
      const native = nativeStep(store);
      const file = (name: string) => join(store.root, name);
      const subagent = {
        type: 'tool',
        id: 'call',
        name: 'subagent',
        time: { created: 0 },
        state: { status: 'completed', input: {}, metadata: { sessionID: 'ses_child' } },
      };
      const rootSession: StoredSession = { id: 'ses_root', createdAt: 5, messages: [user(10)] };
      const child: StoredSession = {
        id: 'ses_child',
        parentID: 'ses_root',
        createdAt: 32,
        messages: [user(33)],
      };
      rootSession.messages.push(
        native(30, 35, [subagent], () => {
          writeFileSync(file('kept.ts'), 'kept\n');
          return ['kept.ts'];
        }),
        user(60)
      );
      let late: Message | undefined;
      const parentStep = native(70, 80, [], () => {
        late = native(72, 76, [], () => {
          writeFileSync(file('late.ts'), 'late\n');
          return ['late.ts'];
        });
        return ['late.ts'];
      });
      child.messages.push(late!, idle(77));
      rootSession.messages.push(parentStep, report(81, 'ses_child'), idle(90));
      return [rootSession, child];
    }

    function createLateWork() {
      const { store, sessions } = copyHistory('late work', buildLateWork);
      const { root, capture } = store;
      const [rootSession, child] = sessions as [StoredSession, StoredSession];
      const file = (name: string) => join(root, name);
      return {
        ...store,
        sessions,
        rootSession,
        child,
        native: nativeStep(store),
        file,
        stage: () => {
          rootSession.revert = { messageID: 'msg_060ses_root', snapshot: capture(), files: [] };
          rmSync(file('late.ts'));
        },
        clear: () => {
          delete rootSession.revert;
          writeFileSync(file('late.ts'), 'late\n');
        },
        commit: () => {
          delete rootSession.revert;
          rootSession.messages.splice(2);
        },
      };
    }

    it('does not bring back the restored file of an earlier subagent after a commit', async () => {
      const history = createLateWork();
      const states: Array<[string, boolean, string[], boolean]> = [];
      const record = async (state: string) => {
        const { names, result } = await combine(history);
        states.push([state, existsSync(history.file('late.ts')), names, !!result.truncated]);
      };
      await record('before');
      history.stage();
      await record('staged');
      history.clear();
      await record('cleared');
      history.stage();
      history.commit();
      await record('committed');
      // Nothing is cached between reads, so a reopened window has only the stored history.
      await record('reopened');
      history.rootSession.messages.push(
        user(100),
        history.native(101, 105, [], () => []),
        idle(106)
      );
      await record('next turn');

      expect(states).toEqual([
        ['before', true, ['kept.ts', 'late.ts'], false],
        ['staged', false, ['kept.ts'], true],
        ['cleared', true, ['kept.ts', 'late.ts'], false],
        ['committed', false, ['kept.ts'], true],
        ['reopened', false, ['kept.ts'], true],
        // A newer snapshot shows that the file is gone, so the list is complete again.
        ['next turn', false, ['kept.ts'], false],
      ]);
    });

    it('lists unreported subagent work once a later snapshot still contains it', async () => {
      const history = createLateWork();
      // The same stored history without a rewind, as when the report was never delivered.
      history.commit();
      expect((await combine(history)).names).toEqual(['kept.ts']);

      history.rootSession.messages.push(
        user(100),
        history.native(101, 105, [], () => [])
      );
      const { names, result } = await combine(history);
      expect(names).toEqual(['kept.ts', 'late.ts']);
      expect(result.truncated).toBeUndefined();
    });

    it('does not take the report of a later run for evidence of an earlier one', async () => {
      const history = createLateWork();
      history.stage();
      history.commit();
      history.child.messages.push(
        user(110),
        { ...history.native(111, 112, [], () => []), snapshot: undefined } as Message,
        idle(113)
      );
      history.rootSession.messages.push(report(114, 'ses_child'));

      const { names, result } = await combine(history);
      expect(names).toEqual(['kept.ts']);
      expect(result.truncated).toBe(true);
    });

    it.each([
      ['a subagent that is still working', 'child' as const],
      ['a parent that will receive the report at its next step', 'rootSession' as const],
    ])('keeps the progress of %s', async (_name, busy) => {
      const history = createLateWork();
      history.commit();
      history[busy].busy = 70;
      if (busy === 'child') history.child.messages.pop();

      const { names, result } = await combine(history);
      expect(names).toEqual(['kept.ts', 'late.ts']);
      expect(result.truncated).toBeUndefined();
    });

    it('does not claim late work without a snapshot store', async () => {
      const history = createLateWork();
      history.stage();
      history.commit();
      const records = await read(history.sessions)(history.root);

      await expect(combineSessionStepFiles('ses_root', records, null)).resolves.toEqual({
        applies: true,
        files: [{ path: `${history.root}/kept.ts` }],
        truncated: true,
      });
    });

    it('keeps a subagent that only a report or an automation accounts for', async () => {
      const history = createHistory();
      history.sessions.splice(2);
      // A command and an automation both create their subagent between steps.
      history.kept.createdAt = 50;
      Object.assign(history.kept.messages[1]!.time, { created: 51, completed: 56 });
      history.kept.messages[2] = idle(57);
      const call = history.rootSession.messages[2] as Message & { content: object[] };
      call.content = [];
      history.rootSession.messages.splice(3);
      expect((await combine(history)).names).toEqual(['kept-parent.ts', 'kept.ts']);

      const reported = structuredClone(history.rootSession.messages);
      history.rootSession.messages.push(report(58, 'ses_kept'));
      expect((await combine(history)).names).toEqual(visible);

      history.rootSession.messages = reported;
      history.kept.id = 'ses_aut_1_1';
      expect((await combine(history)).names).toEqual(visible);
    });
  });
});

describe('work limits', () => {
  it('looks up the folders of each file instead of every folder of the store', async () => {
    const measure = async (count: number) => {
      const record: SessionStepRecord = {
        id: 'root',
        ranShell: true,
        steps: Array.from({ length: count }, (_, scope) => ({
          location: { projectID: 'project', directory: `/repo/${scope}`, checkout: '/repo' },
          startedAt: scope,
          completedAt: scope + 1,
          start: 'a'.repeat(40),
          end: 'b'.repeat(40),
          files: Array.from({ length: 5 }, (__, file) => `/repo/${scope}/${file}.ts`),
        })),
      };
      const get = vi.spyOn(Map.prototype, 'get');
      const result = await combineSessionStepFiles('root', [record], null);
      const lookups = get.mock.calls.length;
      get.mockRestore();
      expect(result.files).toHaveLength(Math.min(500, count * 5));
      return lookups;
    };
    const small = await measure(50);
    const large = await measure(100);

    expect(large / small).toBeLessThan(2.2);
  });

  it.each([
    ['folders that all contain the files', true],
    ['steps without snapshots', false],
  ])('does not compare every file with every range between %s', async (_name, nested) => {
    const tree = 'a'.repeat(40);
    const measure = async (count: number) => {
      const steps = Array.from({ length: count }, (_, index) => {
        const inside = nested && index % 2 === 1;
        return {
          location: {
            projectID: 'project',
            directory: inside ? '/repo/sub' : '/repo',
            checkout: '/repo',
          },
          startedAt: index * 2,
          completedAt: index * 2 + 1,
          // Equal endpoints leave nothing for Git to compare.
          start: tree,
          end: tree,
          files: [`/repo/sub/${index}.ts`],
        };
      });
      if (!nested) {
        // Each gap ends before the files of the next folder were first captured.
        for (const [index, step] of steps.entries()) {
          step.location.directory = `/repo/${index}`;
          step.files = [`/repo/${index}/file.ts`];
        }
      }
      const gaps = steps.map(({ location, completedAt }) => ({
        location,
        startedAt: completedAt + 0.25,
        completedAt: completedAt + 0.5,
      }));
      const record: SessionStepRecord = {
        id: 'root',
        ranShell: true,
        steps: nested ? steps : steps.flatMap((step, index) => [step, gaps[index]!]),
      };
      const get = vi.spyOn(Map.prototype, 'get');
      const some = vi.spyOn(Array.prototype, 'some').mockImplementation(function (
        this: unknown[],
        test
      ) {
        for (const [index, value] of this.entries()) {
          checks += 1;
          if (test(value, index, this)) return true;
        }
        return false;
      });
      let checks = 0;
      const result = await combineSessionStepFiles('root', [record], '/no-store').finally(() => {
        checks += get.mock.calls.length;
        some.mockRestore();
        get.mockRestore();
      });
      expect(result.files).toEqual([]);
      expect(result.covered!.ranges).toHaveLength(count);
      expect(result.compared).toBeUndefined();
      return checks;
    };
    const small = await measure(64);
    const large = await measure(128);

    expect(large / small).toBeLessThan(2.3);
  });

  it('does not read the files of a step that exceeds the limit', async () => {
    const db = createV2Database();
    db.session('root');
    db.tool('root', 'shell');
    db.step('m1', 'root', ['small.ts']);
    db.step(
      'm2',
      'root',
      Array.from({ length: 50_001 }, (_, index) => `${index}.ts`)
    );
    db.database.close();

    const [record] = (await readLocalSessionStepRecords('root', db.path, 2))!;

    expect(record).toMatchObject({
      truncated: true,
      steps: [{ files: ['/repo/small.ts'] }, { start: 'start-m2', end: 'end-m2' }],
    });
    expect(record!.steps![1]!.files).toBeUndefined();
  });
});
