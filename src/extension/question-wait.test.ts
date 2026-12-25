/* oxlint-disable anti-slop/no-module-mocking -- Mock editor boundaries only; reports use the real SQLite worker and HTTP transport against disposable fixtures. */
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProgressOptions } from 'vscode';
import { OpenCodeTransport } from './open-code-transport';
import { OpenCodeV2SessionState } from './opencode/v2/session-state';
import { usageDatabasePaths } from './usage-database-paths';
import { archiveSessionUsage, UsageReportService } from './usage-report-service';

const mocks = vi.hoisted(() => ({ content: '' }));
vi.mock('./logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('vscode', () => ({
  ProgressLocation: { Notification: 15 },
  commands: { executeCommand: vi.fn() },
  workspace: {
    getConfiguration: () => ({ get: (_key: string, fallback: boolean): boolean => fallback }),
    openTextDocument: async ({ content }: { content: string }) => {
      mocks.content = content;
      return { uri: 'untitled:usage' };
    },
  },
  window: {
    withProgress: async (_options: ProgressOptions, task: () => Promise<string>) => task(),
    showTextDocument: vi.fn(),
    showErrorMessage: vi.fn(),
  },
}));

const SESSION = 'ses_one';
const REPLY = 'msg_reply';
const TOKENS = { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } };
const PRIVATE_TEXT = 'private question text';

/** Seconds after the step started. A tool without an end never finished. */
type Tool = { name: string; start: number; end?: number };
type Step = { tools: Tool[]; completed?: number; streamed?: number; pausedAt?: number };
type Source = 'V1 database' | 'V2 database' | 'V2 inline database' | 'V1 server' | 'V2 server';

const SOURCES: Source[] = [
  'V1 database',
  'V2 database',
  'V2 inline database',
  'V1 server',
  'V2 server',
];

const directories: string[] = [];
const databases: DatabaseSync[] = [];
afterEach(async () => {
  for (const database of databases.splice(0)) database.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  );
});

function history(step: Step) {
  const updated = Date.now();
  const created = updated - 1_000_000;
  const at = (seconds: number | undefined) =>
    seconds === undefined ? undefined : created + seconds * 1_000;
  const input = { questions: [{ question: PRIVATE_TEXT }] };
  const time = { created, streamed: at(step.streamed), completed: at(step.completed ?? 100) };
  return {
    updated,
    at,
    v1: {
      info: {
        id: REPLY,
        sessionID: SESSION,
        role: 'assistant',
        parentID: 'msg_prompt',
        providerID: 'provider',
        modelID: 'model',
        time,
        tokens: TOKENS,
      },
      parts: [
        { type: 'text', text: 'Before the calls', time: { start: created, end: created } },
        ...step.tools.map((tool) => ({
          type: 'tool',
          tool: tool.name,
          state: {
            status: tool.end === undefined ? 'running' : 'completed',
            input,
            output: '{"type":"tool","tool":"question"}',
            time: { start: at(tool.start), end: at(tool.end) },
          },
        })),
      ],
    },
    v2: {
      type: 'assistant',
      agent: 'build',
      model: { providerID: 'provider', id: 'model' },
      time,
      tokens: TOKENS,
      content: [
        { type: 'text', text: 'Before the calls' },
        ...step.tools.map((tool, index) => ({
          type: 'tool',
          id: `call_${index}`,
          name: tool.name,
          state: {
            status: tool.end === undefined ? 'running' : 'completed',
            input,
            content: [{ type: 'text', text: '"question"' }],
          },
          time: { created, ran: at(tool.start), completed: at(tool.end) },
        })),
      ],
    },
  };
}

async function openDatabase(version: 1 | 2) {
  const parent = resolve('artifacts/ai-test-data');
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, 'question-wait-'));
  directories.push(directory);
  vi.stubEnv('OPENCODE_DB', join(directory, 'opencode.db'));
  vi.stubEnv('VARRO_TEST_STATE_ROOT', join(directory, 'varro-state'));
  const database = new DatabaseSync(join(directory, 'opencode.db'));
  databases.push(database);
  database.exec(
    version === 1
      ? `CREATE TABLE session (id TEXT PRIMARY KEY, time_updated INTEGER);
         CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
         CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);`
      : `CREATE TABLE session_v2 (id TEXT PRIMARY KEY, time_updated INTEGER, metadata TEXT);
         CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT);
         CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, data TEXT);`
  );
  return { database, directory };
}

async function seedDatabase(source: Source, step: Step) {
  const version = source === 'V1 database' ? 1 : 2;
  const { database, directory } = await openDatabase(version);
  const { v1, v2, updated } = history(step);
  if (version === 1) {
    database.prepare('INSERT INTO session VALUES (?, ?)').run(SESSION, updated);
    database
      .prepare('INSERT INTO message VALUES (?, ?, ?)')
      .run(REPLY, SESSION, JSON.stringify(v1.info));
    v1.parts.forEach((part, index) =>
      database
        .prepare('INSERT INTO part VALUES (?, ?, ?, ?)')
        .run(`prt_${index}`, REPLY, SESSION, JSON.stringify(part))
    );
  } else {
    const inline = source === 'V2 inline database';
    database.prepare('INSERT INTO session_v2 VALUES (?, ?, NULL)').run(SESSION, updated);
    const insert = database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
    insert.run('msg_prompt', SESSION, 'user', 1, '{}');
    insert.run(
      REPLY,
      SESSION,
      'assistant',
      2,
      JSON.stringify(inline ? v2 : { ...v2, content: [] })
    );
    if (!inline)
      v2.content.forEach((part, index) =>
        database
          .prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?)')
          .run(REPLY, SESSION, index, part.type, JSON.stringify(part))
      );
  }
  return { database, directory, updated };
}

async function serverRequest(source: Source, step: Step) {
  const { v1, v2, updated, at } = history(step);
  const version = source === 'V1 server' ? 1 : 2;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/global/health')
        return Response.json({ healthy: true, version: version === 1 ? '1.19.6' : '2.4.5' });
      if (pathname === `/session/${SESSION}/message`) return Response.json([v1]);
      if (pathname.endsWith('/message'))
        return Response.json({ data: [{ id: REPLY, ...v2 }], cursor: {} });
      return Response.json({ data: [] });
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
  const pauses =
    step.pausedAt === undefined ? [] : [{ messageId: REPLY, pausedAt: at(step.pausedAt) }];
  const request: OpenCodeTransport['request'] = async (method, path, body, options) => {
    if (path.startsWith('/experimental/session'))
      return [
        {
          id: SESSION,
          directory: '/project',
          time: { updated },
          metadata: { varro: { pauses } },
        },
      ];
    if (path.includes('/log?')) return `data: {"type":"log.synced","aggregateID":"${SESSION}"}\n\n`;
    return transport.request(method, path, body, options);
  };
  return { request, version } as const;
}

function reportedDuration(): string | undefined {
  const section = mocks.content.split('## Last 7 rolling days\n')[1]?.split('\n## ')[0];
  const row = section?.split('\n').find((line) => line.startsWith('| provider | model |'));
  return row?.split('|')[5]?.trim();
}

async function report(source: Source, step: Step) {
  if (source === 'V1 server' || source === 'V2 server') {
    const { request, version } = await serverRequest(source, step);
    await new UsageReportService(
      { request, isAttachOnly: true, apiVersion: version },
      vi.fn(),
      null
    ).openReport();
    return reportedDuration();
  }
  await seedDatabase(source, step);
  if (step.pausedAt !== undefined)
    await new OpenCodeV2SessionState().update(SESSION, {
      metadata: {
        varro: { pauses: [{ messageId: REPLY, pausedAt: history(step).at(step.pausedAt) }] },
      },
    });
  await reportLocal();
  return reportedDuration();
}

async function reportLocal() {
  await new UsageReportService({ request: vi.fn() }, vi.fn()).openReport();
}

const cases: Array<{ name: string; expected: string; step: Step }> = [
  {
    name: 'subtracts the wait for an answer',
    expected: '20s',
    step: { tools: [{ name: 'question', start: 10, end: 90 }] },
  },
  {
    name: 'keeps the part of the wait when another tool ran',
    expected: '50s',
    step: {
      tools: [
        { name: 'bash', start: 5, end: 40 },
        { name: 'question', start: 10, end: 90 },
      ],
    },
  },
  {
    name: 'keeps a wait fully covered by another tool',
    expected: '1m 40s',
    step: {
      tools: [
        { name: 'question', start: 10, end: 90 },
        { name: 'read', start: 5, end: 50 },
        { name: 'bash', start: 45, end: 95 },
      ],
    },
  },
  {
    name: 'keeps the time after a sibling tool that never finished',
    expected: '1m 30s',
    step: {
      tools: [
        { name: 'question', start: 10, end: 90 },
        { name: 'bash', start: 20 },
      ],
    },
  },
  {
    name: 'counts overlapping questions once',
    expected: '20s',
    step: {
      tools: [
        { name: 'question', start: 10, end: 50 },
        { name: 'question', start: 30, end: 90 },
      ],
    },
  },
  {
    name: 'subtracts an unanswered question up to the end of the step',
    expected: '10s',
    step: { tools: [{ name: 'question', start: 10 }] },
  },
  {
    // A permission prompt leaves no trace of its own: it only makes the tool call longer.
    name: 'keeps permission waits, which are recorded as tool time',
    expected: '1m 40s',
    step: { tools: [{ name: 'bash', start: 10, end: 90 }] },
  },
];

describe('usage duration without question waits', () => {
  describe.each(SOURCES)('%s', (source) => {
    it.each(cases)('$name', async ({ step, expected }) => {
      expect(await report(source, step)).toBe(expected);
    });
  });

  // V1 does not record when the model stopped streaming.
  it.each(['V2 database', 'V2 inline database', 'V2 server'] as const)(
    'keeps a wait while the model was still streaming in the %s',
    async (source) => {
      const step = { streamed: 30, tools: [{ name: 'question', start: 10, end: 90 }] };
      expect(await report(source, step)).toBe('40s');
    }
  );

  it.each(['V2 database', 'V2 server'] as const)(
    'does not subtract the wait past a pause twice in the %s',
    async (source) => {
      const step = { pausedAt: 50, tools: [{ name: 'question', start: 10, end: 90 }] };
      expect(await report(source, step)).toBe('10s');
    }
  );

  it.each(['V1 database', 'V2 database', 'V2 inline database'] as const)(
    'keeps the correction after the %s session is archived and deleted',
    async (source) => {
      const { database, directory, updated } = await seedDatabase(source, {
        tools: [
          { name: 'bash', start: 5, end: 40 },
          { name: 'question', start: 10, end: 90 },
        ],
      });
      await archiveSessionUsage([{ id: SESSION, directory, updated }]);
      for (const table of source === 'V1 database'
        ? ['part', 'message', 'session']
        : ['session_part', 'session_message', 'session_v2'])
        database.exec(`DELETE FROM ${table}`);

      await reportLocal();

      expect(reportedDuration()).toBe('50s');
      const archive = await readFile(usageDatabasePaths().archivePath);
      expect(archive.includes(Buffer.from(PRIVATE_TEXT))).toBe(false);
    }
  );

  it('uses migrated tool times together with the recovered V1 completion time', async () => {
    const step = { tools: [{ name: 'question', start: 10, end: 90 }] };
    const { database, updated } = await seedDatabase('V2 inline database', step);
    const { v1 } = history(step);
    // Migration keeps a tool's start as its creation time and replaces the message completion time.
    database
      .prepare(
        "UPDATE session_message SET data = json_remove(json_set(data, '$.time.completed', ?, '$.content[1].time.created', json_extract(data, '$.content[1].time.ran')), '$.content[1].time.ran') WHERE id = ?"
      )
      .run(updated, REPLY);
    database.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);`);
    const created =
      "json_extract((SELECT data FROM session_message WHERE id = ?), '$.time.created')";
    database
      .prepare(
        `INSERT INTO message SELECT ?, ?, json_set(?, '$.time.created', ${created}, '$.time.completed', ${created} + 100000)`
      )
      .run(REPLY, SESSION, JSON.stringify(v1.info), REPLY, REPLY);

    await reportLocal();

    expect(reportedDuration()).toBe('20s');
  });

  it('ignores malformed tool rows instead of failing the report', async () => {
    const { database } = await seedDatabase('V2 database', {
      tools: [{ name: 'question', start: 10, end: 90 }],
    });
    database
      .prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?)')
      .run(REPLY, SESSION, 9, 'tool', '{"name":"question"');

    await reportLocal();

    expect(reportedDuration()).toBe('20s');
  });
});
