import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SessionMessageInfo, SessionMessagesResponse } from '@opencode/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenCodeTransport } from './open-code-transport';
import { OpenCodeResponseTooLargeError } from './opencode-response-error';
import {
  combineSessionStepFiles,
  readLocalSessionStepRecords,
  readV1SessionStepRecord,
  readV2SessionStepRecord,
  resolveCheckout,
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

function createV2Database() {
  const { path, database } = createDatabase(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, parent_id TEXT, project_id TEXT, directory TEXT, path TEXT,
      fork_session_id TEXT
    );
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, data TEXT);
    CREATE TABLE session_part (message_id TEXT, session_id TEXT, type TEXT, data TEXT);
  `);
  const insertSession = database.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?)');
  const insertMessage = database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?)');
  const insertPart = database.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?)');
  return {
    path,
    database,
    session: (id: string, parent: string | null = null, directory = '/repo', subpath = '') =>
      insertSession.run(id, parent, 'project', directory, subpath, null),
    step: (id: string, session: string, files?: string[], content: object[] = []) =>
      insertMessage.run(
        id,
        session,
        'assistant',
        JSON.stringify({
          content,
          time: { created: Number(id.slice(1)), completed: Number(id.slice(1)) + 0.5 },
          snapshot: files ? { start: `start-${id}`, end: `end-${id}`, files } : undefined,
        })
      ),
    tool: (session: string, name: string) =>
      insertPart.run('message', session, 'tool', JSON.stringify({ type: 'tool', name })),
    message: (id: string, session: string, type: string) =>
      insertMessage.run(id, session, type, '{}'),
  };
}

describe('readLocalSessionStepRecords', () => {
  it('reads v2 step files for nested subagents but not unrelated sessions', async () => {
    const db = createV2Database();
    db.session('root');
    db.session('child', 'root', '/repo/packages/app', 'packages/app');
    db.session('grandchild', 'child');
    db.session('unrelated');
    db.step('m1', 'root');
    db.step('m2', 'child', ['src/a.ts', 'node_modules/dep/index.js']);
    db.step('m3', 'child', ['src/a.ts', 'packages/app/b.ts']);
    db.step('m4', 'grandchild', ['src/a.ts', 'c.ts']);
    db.step('m5', 'unrelated', ['other.ts']);
    db.database.close();

    const records = await readLocalSessionStepRecords('root', db.path, 2);

    expect(records).toEqual([
      { id: 'root', files: [], ranShell: false },
      {
        id: 'child',
        files: ['/repo/src/a.ts', '/repo/packages/app/b.ts'],
        ranShell: false,
        range: {
          projectID: 'project',
          directory: '/repo/packages/app',
          checkout: '/repo',
          start: 'start-m2',
          startedAt: 2,
          end: 'end-m3',
          endedAt: 3.5,
        },
      },
      expect.objectContaining({ id: 'grandchild', files: ['/repo/src/a.ts', '/repo/c.ts'] }),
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
        expect.objectContaining({ id: 'root', files: ['/repo/shell.ts'], ranShell: true }),
      ]);
    }
  );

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
      CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT);
      CREATE TABLE part (session_id TEXT, data TEXT);
      INSERT INTO session VALUES ('root', NULL);
    `);
    const insert = database.prepare('INSERT INTO part VALUES (?, ?)');
    insert.run('root', JSON.stringify({ type: 'patch', files: ['/repo/a.ts'] }));
    insert.run('root', JSON.stringify({ type: 'tool', tool: 'bash' }));
    database.close();

    await expect(readLocalSessionStepRecords('root', path, 1)).resolves.toEqual([
      { id: 'root', files: ['/repo/a.ts'], ranShell: true },
    ]);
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

  it('pages v2 history and deduplicates its files', async () => {
    const readPage = vi.fn(async (cursor: string | undefined): Promise<SessionMessagesResponse> =>
      cursor
        ? { data: [assistant('1', ['a.ts', 'b.ts'], 'shell')], cursor: {} }
        : { data: [assistant('2', ['a.ts'])], cursor: { next: 'older' } }
    );

    await expect(readV2SessionStepRecord(session, readPage)).resolves.toEqual({
      id: 'root',
      files: ['/repo/a.ts', '/repo/b.ts'],
      ranShell: true,
      range: {
        projectID: 'project',
        directory: '/repo',
        checkout: '/repo',
        start: 'start-1',
        startedAt: 1,
        end: 'end-2',
        endedAt: 2.5,
      },
    });
  });

  it('reports an oversized older v2 page as truncated', async () => {
    const readPage = async (cursor: string | undefined): Promise<SessionMessagesResponse> => {
      if (cursor) throw new OpenCodeResponseTooLargeError(1);
      return { data: [assistant('2', ['a.ts'], 'shell')], cursor: { next: 'older' } };
    };

    await expect(readV2SessionStepRecord(session, readPage)).resolves.toMatchObject({
      files: ['/repo/a.ts'],
      truncated: true,
    });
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
            },
          });
        if (url.pathname === '/api/session/root/message')
          return Response.json({ data: [assistant('1', ['app/a.ts'], 'shell')], cursor: {} });
        throw new Error(`Unexpected request: ${url.pathname}`);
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

    await expect(transport.request('GET', '/session/root/step-files')).resolves.toMatchObject({
      id: 'root',
      files: ['/repo/app/a.ts'],
      ranShell: true,
      range: { projectID: 'project', directory: '/repo/app', checkout: '/repo' },
    });
  });

  it('reads v1 patch parts and shell tools', () => {
    expect(
      readV1SessionStepRecord('root', [
        { parts: [{ type: 'patch', files: ['/repo/a.ts'] }] },
        {
          parts: [
            { type: 'patch', files: ['/repo/a.ts'] },
            { type: 'tool', tool: 'bash' },
          ],
        },
      ])
    ).toEqual({ id: 'root', files: ['/repo/a.ts'], ranShell: true });
  });
});

describe('resolveCheckout', () => {
  it.each([
    ['/repo', '', '/repo'],
    ['/repo/packages/app', 'packages/app', '/repo'],
    ['C:\\repo\\packages\\app', 'packages\\app', 'C:/repo'],
    // A moved session can keep a subpath that no longer matches its directory.
    ['/elsewhere', 'packages/app', '/elsewhere'],
  ])('finds the checkout root of %s', (directory, subpath, expected) => {
    expect(resolveCheckout(directory, subpath)).toBe(expected);
  });
});

describe('combineSessionStepFiles', { timeout: 30_000 }, () => {
  function createSnapshots() {
    const data = mkdtempSync(join(tmpdir(), 'varro-step-snapshots-'));
    temporaryDirectories.push(data);
    const checkout = join(data, 'repo');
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
      capture: () => {
        git('add', '--all', '.');
        return git('write-tree');
      },
      record: (
        id: string,
        files: string[],
        [start, startedAt]: [string, number],
        [end, endedAt]: [string, number]
      ): SessionStepRecord => ({
        id,
        files: files.map((file) => `${root}/${file}`),
        ranShell: true,
        range: {
          projectID: 'project',
          directory: root,
          checkout: root,
          start,
          startedAt,
          end,
          endedAt,
        },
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
    });
    expect(result.truncated).toBeUndefined();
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
    Object.assign(record.range!, override);

    await expect(combineSessionStepFiles('root', [record], repo.data)).resolves.toEqual({
      applies: true,
      files: [{ path: `${repo.root}/a.ts` }],
    });
  });

  it('keeps v1 patch paths, which have no readable range', async () => {
    await expect(
      combineSessionStepFiles('root', [
        { id: 'root', files: ['/repo/a.ts'], ranShell: false },
        { id: 'child', files: ['/repo/a.ts', '/repo/b.ts'], ranShell: false },
      ])
    ).resolves.toEqual({ applies: true, files: [{ path: '/repo/a.ts' }, { path: '/repo/b.ts' }] });
  });
});
