import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readLocalSessionSummary } from './local-session-summary';
import { sessionSummary } from './session-summary';
import { OpenCodeV2SessionState } from './opencode/v2/session-state';
import { logger } from './logger';

// oxlint-disable-next-line anti-slop/no-module-mocking -- SQLite worker diagnostics must not create a real VS Code output channel in unit tests.
vi.mock('./logger', () => ({ logger: { warn: vi.fn() } }));

const temporaryDirectories: string[] = [];

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Real SQLite fixture writes and worker startup can exceed five seconds on Windows CI.
describe(
  'readLocalSessionSummary',
  { timeout: process.platform === 'win32' ? 30_000 : 5_000 },
  () => {
    it('reads one bounded session tree from the OpenCode database', async () => {
      const databasePath = createDatabase();
      const database = new DatabaseSync(databasePath);
      const insertSession = database.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?)');
      insertSession.run('root', null, 100, 20, 5, 10, 2);
      insertSession.run('child', 'root', 40, 8, 1, 4, 1);
      insertSession.run('unrelated', null, 900, 100, 0, 0, 0);
      const insertMessage = database.prepare('INSERT INTO message VALUES (?, ?, ?, ?)');
      insertMessage.run(
        'message-root',
        'root',
        1,
        JSON.stringify({ role: 'assistant', tokens: { total: 7 } })
      );
      insertMessage.run(
        'message-child',
        'child',
        2,
        JSON.stringify({ role: 'assistant', tokens: { total: 3 } })
      );
      insertMessage.run('message-other', 'unrelated', 3, JSON.stringify({ role: 'assistant' }));
      database
        .prepare('INSERT INTO part VALUES (?, ?, ?, ?)')
        .run('part-root', 'message-root', 'root', JSON.stringify({ type: 'text', text: 'result' }));
      database.close();

      await expect(readLocalSessionSummary('root', databasePath)).resolves.toEqual({
        contextCharacters: { system: 0, user: 0, assistant: 6, tool: 0 },
        messages: [
          {
            info: {
              id: 'message-root',
              role: 'assistant',
              sessionID: 'root',
              tokens: { total: 7 },
            },
            parts: [],
          },
        ],
        descendants: [
          {
            id: 'child',
            contextCharacters: { system: 0, user: 0, assistant: 0, tool: 0 },
            tokens: {
              input: 40,
              output: 8,
              reasoning: 1,
              cache: { read: 4, write: 1 },
            },
            messages: [],
          },
        ],
      });
    });

    it('returns null for an unsupported schema', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'varro-session-summary-'));
      temporaryDirectories.push(directory);
      const databasePath = join(directory, 'opencode.db');
      const database = new DatabaseSync(databasePath);
      database.exec('CREATE TABLE session (id TEXT PRIMARY KEY)');
      database.close();

      await expect(readLocalSessionSummary('root', databasePath)).resolves.toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Unsupported OpenCode v1 database schema'),
        expect.objectContaining({ databasePath, platform: process.platform })
      );
    });

    it.each(['inline', 'stored', 'mixed'])(
      'reads native v2 %s summaries without mixing legacy histories or modifying the database',
      async (storage) => {
        const databasePath = createV2Database(storage !== 'inline');
        const database = new DatabaseSync(databasePath);
        const storeContent = <T extends { type: string }>(
          messageID: string,
          sessionID: string,
          content: T[]
        ) => {
          const storedCount = storage === 'inline' ? 0 : storage === 'mixed' ? 1 : content.length;
          // Insert backwards to check that reading follows ordinal, not insertion order.
          for (let ordinal = storedCount - 1; ordinal >= 0; ordinal--) {
            const part = content[ordinal]!;
            addStoredPart(database, messageID, sessionID, ordinal, part.type, JSON.stringify(part));
          }
          return content.slice(storedCount);
        };
        database
          .prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run('root', null, 999, 0, 0, 0, 0);
        database
          .prepare('INSERT INTO message VALUES (?, ?, ?, ?)')
          .run('legacy', 'root', 1, JSON.stringify({ role: 'assistant', tokens: { input: 999 } }));
        addV2Session(database, 'root', null, [100, 20, 5, 10, 2]);
        addV2Session(database, 'child', 'root', [40, 8, 1, 4, 1]);
        addV2Session(database, 'unrelated', null, [900, 100, 0, 0, 0]);
        const insertMessage = database.prepare(
          'INSERT INTO session_message VALUES (?, ?, ?, ?, ?)'
        );
        insertMessage.run(
          'prompt',
          'root',
          'user',
          1,
          JSON.stringify({ time: { created: 1 }, text: 'Inspect file' })
        );
        insertMessage.run(
          'reply',
          'root',
          'assistant',
          2,
          JSON.stringify({
            model: { providerID: 'fixture', id: 'model', variant: 'high' },
            time: { created: 2, completed: 1002 },
            cost: 0.5,
            tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 2 } },
            content: storeContent('reply', 'root', [
              { type: 'text', text: 'Done' },
              { type: 'reasoning', text: 'Think' },
              {
                type: 'tool',
                name: 'edit',
                state: {
                  status: 'completed',
                  input: { filePath: 'src/probe.ts' },
                  metadata: { additions: 3, deletions: 1 },
                  content: [{ type: 'text', text: 'saved' }],
                },
              },
            ]),
          })
        );
        insertMessage.run(
          'child-reply',
          'child',
          'assistant',
          1,
          JSON.stringify({
            model: { providerID: 'fixture', id: 'model' },
            time: { created: 3, completed: 4 },
            cost: 0.2,
            tokens: { input: 40, output: 8, reasoning: 1, cache: { read: 4, write: 1 } },
            content: storeContent('child-reply', 'child', [
              { type: 'text', text: 'Child' },
              {
                type: 'tool',
                name: 'shell',
                state: {
                  status: 'completed',
                  input: { command: 'ls' },
                  content: [{ type: 'text', text: 'listed' }],
                },
              },
            ]),
          })
        );
        insertMessage.run('unrelated-reply', 'unrelated', 'assistant', 1, 'invalid excluded JSON');
        if (storage !== 'inline') {
          addStoredPart(
            database,
            'unrelated-reply',
            'unrelated',
            0,
            'text',
            'invalid excluded JSON'
          );
        }
        const before = database.prepare('SELECT * FROM session_message ORDER BY id').all();
        const partsBefore =
          storage === 'inline'
            ? []
            : database.prepare('SELECT * FROM session_part ORDER BY message_id,ordinal').all();
        database.close();

        const local = await readLocalSessionSummary('root', databasePath, 2);
        expect(local).toMatchObject({
          contextCharacters: { system: 0, user: 12, assistant: 9, tool: 21 },
          contextInputTokens: 100,
          messages: [
            { info: { id: 'prompt', role: 'user' } },
            {
              info: {
                id: 'reply',
                role: 'assistant',
                parentID: 'prompt',
                modelID: 'model',
                variant: 'high',
              },
            },
          ],
          descendants: [
            {
              id: 'child',
              contextInputTokens: 40,
              contextCharacters: { system: 0, user: 0, assistant: 5, tool: 22 },
              messages: [{ parts: [] }],
            },
          ],
        });
        expect(local?.messages).toHaveLength(2);
        expect(local?.descendants).toHaveLength(1);
        expect(sessionSummary.fromLocal(local!)).toMatchObject({
          files: 1,
          additions: 3,
          deletions: 1,
          tokens: 177,
          durationMs: 1001,
          tokenBreakdown: { session: { cost: 0.5 }, subagents: { cost: 0.2 }, subagentCount: 1 },
        });
        const unchanged = new DatabaseSync(databasePath, { readOnly: true });
        expect(unchanged.prepare('SELECT * FROM session_message ORDER BY id').all()).toEqual(
          before
        );
        if (storage !== 'inline') {
          expect(
            unchanged.prepare('SELECT * FROM session_part ORDER BY message_id,ordinal').all()
          ).toEqual(partsBefore);
        }
        unchanged.close();
        expect(logger.warn).not.toHaveBeenCalled();
        expect((await readLocalSessionSummary('root', databasePath, 1))?.messages).toMatchObject([
          { info: { id: 'legacy' } },
        ]);
      }
    );

    it.each(['root', 'child', 'unrelated', null])(
      'reads separately stored v2 parts for %s only when they belong to the selected tree',
      async (partSessionID) => {
        const databasePath = createV2Database(true);
        const database = new DatabaseSync(databasePath);
        addV2Session(database, 'root');
        addV2Session(database, 'child', 'root');
        addV2Session(database, 'unrelated');
        if (partSessionID) {
          database
            .prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)')
            .run(
              'reply',
              partSessionID,
              'assistant',
              1,
              JSON.stringify({ time: { created: 1, completed: 2 }, content: [] })
            );
          addStoredPart(
            database,
            'reply',
            partSessionID,
            0,
            'text',
            JSON.stringify({ type: 'text', text: 'Done' })
          );
        }
        const before = database.prepare('SELECT * FROM session_part').all();
        database.close();

        const local = await readLocalSessionSummary('root', databasePath, 2);
        expect(local).toMatchObject({
          contextCharacters: { assistant: partSessionID === 'root' ? 4 : 0 },
          descendants: [
            { id: 'child', contextCharacters: { assistant: partSessionID === 'child' ? 4 : 0 } },
          ],
        });
        expect(local?.messages).toHaveLength(partSessionID === 'root' ? 1 : 0);
        expect(logger.warn).not.toHaveBeenCalled();
        const unchanged = new DatabaseSync(databasePath, { readOnly: true });
        expect(unchanged.prepare('SELECT * FROM session_part').all()).toEqual(before);
        unchanged.close();
      }
    );

    it('keeps stored tool order before inline content and counts completed, failed, and streaming output', async () => {
      const databasePath = createV2Database(true);
      const database = new DatabaseSync(databasePath);
      addV2Session(database, 'root');
      database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)').run(
        'reply',
        'root',
        'assistant',
        1,
        JSON.stringify({
          content: [
            { type: 'tool', name: 'subagent', state: { status: 'streaming', input: '{"x":1}' } },
          ],
        })
      );
      addStoredPart(
        database,
        'reply',
        'root',
        7,
        'tool',
        JSON.stringify({
          type: 'tool',
          name: 'edit',
          state: { status: 'error', input: { filePath: 'probe.ts' }, error: { message: 'bad' } },
        })
      );
      addStoredPart(
        database,
        'reply',
        'root',
        2,
        'tool',
        JSON.stringify({
          type: 'tool',
          name: 'shell',
          state: {
            status: 'completed',
            input: { command: 'ls' },
            content: [{ type: 'text', text: 'listed' }],
          },
        })
      );
      database.close();

      const local = await readLocalSessionSummary('root', databasePath, 2);
      expect(local).toMatchObject({
        contextCharacters: { system: 0, user: 0, assistant: 0, tool: 48 },
        messages: [{ parts: [{ tool: 'bash' }, { tool: 'edit' }, { tool: 'task' }] }],
      });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it.each([undefined, 6_000, null])(
      'reads native v2 pause metadata with annotation override %s without changing source rows',
      async (pausedAt) => {
        const databasePath = createV2Database();
        const database = new DatabaseSync(databasePath);
        addV2Session(database, 'root');
        database.exec('ALTER TABLE session_v2 ADD COLUMN metadata TEXT');
        const metadata = { varro: { pauses: [{ messageId: 'paused', pausedAt: 11_000 }] } };
        database.prepare('UPDATE session_v2 SET metadata = ?').run(JSON.stringify(metadata));
        const insert = database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
        insert.run(
          'prompt',
          'root',
          'user',
          1,
          JSON.stringify({ time: { created: 1_000 }, text: 'Do work' })
        );
        insert.run(
          'paused',
          'root',
          'assistant',
          2,
          JSON.stringify({ time: { created: 2_000 }, content: [] })
        );
        const before = database.prepare('SELECT * FROM session_v2').all();
        database.close();
        const annotations = new OpenCodeV2SessionState(join(dirname(databasePath), 'annotations'));
        const expectedMetadata =
          pausedAt === undefined
            ? metadata
            : pausedAt === null
              ? {}
              : { varro: { pauses: [{ messageId: 'paused', pausedAt }] } };
        if (pausedAt !== undefined)
          await annotations.update('root', { metadata: expectedMetadata });
        else await annotations.update('root', { parentID: 'unrelated-annotation' });

        const local = await readLocalSessionSummary('root', databasePath, 2, annotations);
        expect(local?.metadata).toEqual(expectedMetadata);
        const summary = sessionSummary.fromLocal(local!, local?.metadata);
        expect(summary).toMatchObject(
          pausedAt === null
            ? { durationMs: 0, activeStartedAt: 1_000 }
            : { durationMs: (pausedAt ?? 11_000) - 1_000, activeStartedAt: null }
        );
        const unchanged = new DatabaseSync(databasePath, { readOnly: true });
        expect(unchanged.prepare('SELECT * FROM session_v2').all()).toEqual(before);
        unchanged.close();
      }
    );

    it('logs SQLite parsing failures instead of silently falling back', async () => {
      const databasePath = createDatabase();
      const database = new DatabaseSync(databasePath);
      database
        .prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('root', null, 0, 0, 0, 0, 0);
      database
        .prepare('INSERT INTO message VALUES (?, ?, ?, ?)')
        .run('invalid', 'root', 1, '{invalid');
      database.close();
      await expect(readLocalSessionSummary('root', databasePath)).resolves.toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('using API:'),
        expect.objectContaining({ databasePath, nodeVersion: process.version })
      );
    });

    it('logs the missing database path', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'varro-session-summary-'));
      temporaryDirectories.push(directory);
      const databasePath = join(directory, 'missing.db');
      await expect(readLocalSessionSummary('root', databasePath)).resolves.toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Database file not found'),
        expect.objectContaining({ databasePath })
      );
    });

    it.each(['fork_session_id', 'revert'])(
      'defers v2 %s history boundaries to the API',
      async (column) => {
        const databasePath = createV2Database();
        const database = new DatabaseSync(databasePath);
        addV2Session(database, 'root');
        database
          .prepare(`UPDATE session_v2 SET ${column} = ? WHERE id = ?`)
          .run(column === 'revert' ? '{}' : 'source', 'root');
        database.close();
        await expect(readLocalSessionSummary('root', databasePath, 2)).resolves.toBeNull();
      }
    );

    it.each(['inline', 'stored'])(
      'reads a v2-only %s database and omits large tool output from the worker result',
      async (storage) => {
        const databasePath = createV2Database(storage === 'stored');
        const database = new DatabaseSync(databasePath);
        database.exec('DROP TABLE part; DROP TABLE message; DROP TABLE session;');
        addV2Session(database, 'root', null, [10, 3, 0, 0, 0]);
        const content = {
          type: 'tool',
          name: 'edit',
          state: {
            status: 'completed',
            input: { filePath: 'probe.ts' },
            content: [{ type: 'text', text: 'x'.repeat(17 * 1024 * 1024) }],
          },
        };
        if (storage === 'stored') {
          addStoredPart(database, 'reply', 'root', 0, 'tool', JSON.stringify(content));
        }
        database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)').run(
          'reply',
          'root',
          'assistant',
          1,
          JSON.stringify({
            time: { created: 1, completed: 2 },
            model: { providerID: 'fixture', id: 'model' },
            tokens: { input: 10, output: 3 },
            content: storage === 'stored' ? [] : [content],
          })
        );
        database.close();
        const local = await readLocalSessionSummary('root', databasePath, 2);
        expect(local?.contextCharacters?.tool).toBe(17 * 1024 * 1024 + 16);
        expect(JSON.stringify(local).length).toBeLessThan(1000);
        await expect(readLocalSessionSummary('missing', databasePath, 2)).resolves.toBeNull();
      }
    );

    it('summarizes over 128 MiB of stored tool results without charging the output to the tree', async () => {
      const path = createV2Database(true);
      const database = new DatabaseSync(path);
      addV2Session(database, 'root');
      addV2Session(database, 'child', 'root');
      // Reuse a single attachment to exercise the real byte budget without a large test database.
      database.exec(`
        ALTER TABLE session_part RENAME TO part_index;
        CREATE TABLE payload (body TEXT);
        CREATE VIEW session_part AS
          SELECT message_id,session_id,ordinal,type,body AS data FROM part_index CROSS JOIN payload;
        WITH RECURSIVE ordinals(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM ordinals WHERE n < 64)
        INSERT INTO part_index (message_id,session_id,ordinal,type,time_created,time_updated,data)
          SELECT id,id,n,'tool',1,2,'' FROM session_v2 CROSS JOIN ordinals;
        INSERT INTO session_message SELECT id,id,'assistant',1,'{"tokens":{"input":10}}' FROM session_v2;
      `);
      database.prepare('INSERT INTO payload VALUES (?)').run(
        JSON.stringify({
          type: 'tool',
          name: 'edit',
          state: {
            status: 'completed',
            input: { filePath: 'one.ts' },
            metadata: { additions: 2, deletions: 1 },
            content: [
              { type: 'text', text: 'saved' },
              { type: 'file', uri: 'x'.repeat(1024 * 1024) },
              { type: 'text', text: 'ok' },
            ],
          },
        })
      );
      database.close();

      const local = await readLocalSessionSummary('root', path, 2);
      expect(local?.contextCharacters?.tool).toBe(65 * (16 + 7));
      expect(local?.descendants[0]?.contextCharacters?.tool).toBe(65 * (16 + 7));
      // Both sessions edit the same file 65 times.
      expect(sessionSummary.fromLocal(local!)).toMatchObject({
        files: 1,
        additions: 260,
        deletions: 130,
        tokens: 20,
        tokenBreakdown: { subagentCount: 1 },
      });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('counts hundreds of stored subagent edits alongside parent writes and nested inline patches', async () => {
      const path = createV2Database(true);
      const database = new DatabaseSync(path);
      addV2Session(database, 'root');
      addV2Session(database, 'child', 'root', [20, 0, 0, 0, 0]);
      addV2Session(database, 'nested', 'child');
      const insert = database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
      insert.run(
        'parent',
        'root',
        'assistant',
        1,
        JSON.stringify({
          content: ['a', 'b', 'c'].map((name) => ({
            type: 'tool',
            name: 'write',
            state: { status: 'completed', input: { path: `/repo/${name}.ts` } },
          })),
        })
      );
      insert.run('reply', 'child', 'assistant', 1, '{}');
      const patch = (files: Array<{ file: string; additions: number; deletions: number }>) => ({
        type: 'tool',
        name: 'patch',
        state: {
          status: 'completed',
          metadata: { files },
          input: { patchText: 'omitted patch body' },
        },
      });
      addStoredPart(
        database,
        'reply',
        'child',
        0,
        'tool',
        JSON.stringify(
          patch(
            Array.from({ length: 220 }, (_, index) => ({
              file: `src/${index}.ts`,
              additions: 3,
              deletions: 1,
              patch: 'omitted patch body',
            }))
          )
        )
      );
      insert.run(
        'more',
        'nested',
        'assistant',
        1,
        JSON.stringify({
          content: [
            patch([
              { file: '/repo/src/0.ts', additions: 5, deletions: 2 },
              { file: './a.ts', additions: 1, deletions: 0 },
              { file: 'extra.ts', additions: 2, deletions: 1 },
              { file: 'node_modules/excluded.ts', additions: 500, deletions: 500 },
            ]),
            {
              type: 'tool',
              name: 'write',
              state: { status: 'error', input: { path: 'failed.ts' } },
            },
          ],
        })
      );
      database.close();

      const local = await readLocalSessionSummary('root', path, 2);
      expect(JSON.stringify(local)).not.toContain('omitted patch body');
      expect(sessionSummary.fromLocal(local!)).toMatchObject({
        files: 224,
        additions: 668,
        deletions: 223,
        tokens: 20,
      });
    });

    it('keeps v1 subagent edits when usage comes from a session snapshot', async () => {
      const path = createDatabase();
      const database = new DatabaseSync(path);
      database.exec(`
        INSERT INTO session VALUES ('root',NULL,0,0,0,0,0), ('child','root',40,0,0,0,0);
        INSERT INTO message VALUES ('request','root',1,'{"role":"user"}'),
          ('reply','child',2,'{"role":"assistant","tokens":{"input":12}}');
        INSERT INTO part VALUES ('edit','reply','child',
          '{"type":"tool","tool":"edit","state":{"status":"completed","input":{"filePath":"src/a.ts"},"metadata":{"additions":5,"deletions":2}}}');
      `);
      database.close();
      const local = await readLocalSessionSummary('root', path);
      expect(sessionSummary.fromLocal(local!)).toMatchObject({
        files: 1,
        additions: 5,
        deletions: 2,
        tokens: 40,
      });
    });

    it('keeps the root, smaller siblings and snapshots when a subagent exceeds the part budget', async () => {
      const path = createV2Database();
      const database = new DatabaseSync(path);
      addV2Session(database, 'root');
      addV2Session(database, 'child', 'root', [50, 3, 0, 90, 0]);
      addV2Session(database, 'small', 'root');
      const insert = database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
      insert.run(
        'main',
        'root',
        'assistant',
        1,
        JSON.stringify({
          tokens: { input: 20 },
          time: { created: 10, completed: 110 },
          content: [{ type: 'tool', name: 'edit', state: { input: { filePath: 'root.ts' } } }],
        })
      );
      insert.run(
        'large',
        'child',
        'assistant',
        1,
        JSON.stringify({
          content: Array.from({ length: 250_000 }, () => ({ type: 'text', text: '' })),
        })
      );
      insert.run(
        'sibling',
        'small',
        'assistant',
        1,
        JSON.stringify({
          tokens: { input: 7 },
          content: [
            {
              type: 'tool',
              name: 'write',
              state: { status: 'completed', input: { path: 'small.ts' } },
            },
          ],
        })
      );
      database.close();

      const local = await readLocalSessionSummary('root', path, 2);
      expect(local?.subagentHistoryLimited).toBe(true);
      const summary = sessionSummary.fromLocal(local!);
      expect(summary).toMatchObject({
        historyLimit: 'subagent',
        files: 2,
        durationMs: 100,
        tokens: 80,
      });
      expect(summary.tokenBreakdown).toBeUndefined();
      expect(summary.nestedContextBreakdown).toBeUndefined();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it.each(
      [
        { name: 'invalid JSON', data: '{invalid', reason: 'using API:' },
        { name: 'non-object JSON', data: '[]', reason: 'invalid JSON' },
        {
          name: 'type mismatch',
          data: '{"type":"reasoning","text":"x"}',
          reason: 'Malformed or unsupported',
        },
        {
          name: 'unknown type',
          data: '{"type":"future"}',
          type: 'future',
          reason: 'Malformed or unsupported',
        },
        { name: 'invalid text', data: '{"type":"text","text":1}', reason: 'stored text part' },
        {
          name: 'invalid tool',
          data: '{"type":"tool","name":"edit","state":[]}',
          type: 'tool',
          reason: 'stored tool part',
        },
        {
          name: 'negative ordinal',
          data: '{"type":"text","text":"x"}',
          ordinal: -1,
          reason: 'ownership or ordinal',
        },
        {
          name: 'fractional ordinal',
          data: '{"type":"text","text":"x"}',
          ordinal: 0.5,
          reason: 'ownership or ordinal',
        },
        {
          name: 'missing message',
          data: '{"type":"text","text":"x"}',
          messageID: 'missing',
          reason: 'no assistant message',
        },
        {
          name: 'wrong owner',
          data: '{"type":"text","text":"x"}',
          owner: 'child',
          reason: 'does not belong',
        },
        {
          name: 'non-assistant message',
          data: '{"type":"text","text":"x"}',
          messageType: 'user',
          reason: 'does not belong',
        },
      ].map((row) => ({ ...STORED_PART_DEFAULTS, ...row }))
    )('falls back with diagnostics for a v2 stored part with $name', async (fixture) => {
      const databasePath = createV2Database(true);
      const database = new DatabaseSync(databasePath);
      addV2Session(database, 'root');
      addV2Session(database, 'child', 'root');
      database
        .prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)')
        .run('reply', 'root', fixture.messageType, 1, JSON.stringify({ content: [] }));
      addStoredPart(
        database,
        fixture.messageID,
        fixture.owner,
        fixture.ordinal,
        fixture.type,
        fixture.data
      );
      database.close();

      await expect(readLocalSessionSummary('root', databasePath, 2)).resolves.toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(fixture.reason),
        expect.objectContaining({ databasePath })
      );
    });

    it('applies one part-count limit across stored and inline v2 content', async () => {
      const databasePath = createV2Database(true);
      const database = new DatabaseSync(databasePath);
      addV2Session(database, 'root');
      database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)').run(
        'reply',
        'root',
        'assistant',
        1,
        JSON.stringify({
          content: Array.from({ length: 250_000 }, () => ({ type: 'text', text: '' })),
        })
      );
      addStoredPart(database, 'reply', 'root', 0, 'text', '{"type":"text","text":""}');
      database.close();

      await expect(readLocalSessionSummary('root', databasePath, 2)).resolves.toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Local session exceeds the part limit'),
        expect.objectContaining({ databasePath })
      );

      // A subsequent API fallback must not cause another local read on every revision.
      const updated = new DatabaseSync(databasePath);
      updated.exec(`UPDATE session_message SET data = '{"content":[]}'`);
      updated.close();
      await expect(readLocalSessionSummary('root', databasePath, 2)).resolves.toBeNull();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 301_000);
      try {
        expect((await readLocalSessionSummary('root', databasePath, 2))?.messages).toHaveLength(1);
      } finally {
        clock.mockRestore();
      }
    });

    it('falls back for an unsupported v2 stored-part schema', async () => {
      const databasePath = createV2Database();
      const database = new DatabaseSync(databasePath);
      addV2Session(database, 'root');
      database.exec('CREATE TABLE session_part (message_id TEXT)');
      database.close();

      await expect(readLocalSessionSummary('root', databasePath, 2)).resolves.toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Unsupported OpenCode v2 stored-part schema'),
        expect.objectContaining({ databasePath })
      );
    });

    it('uses OPENCODE_DB for the default local database path', async () => {
      const databasePath = createDatabase();
      const database = new DatabaseSync(databasePath);
      database
        .prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('root', null, 0, 0, 0, 0, 0);
      database.close();
      vi.stubEnv('OPENCODE_DB', databasePath);
      await expect(readLocalSessionSummary('root')).resolves.toMatchObject({
        messages: [],
        descendants: [],
      });
    });

    it('projects large part bodies before returning the summary', async () => {
      const databasePath = createDatabase();
      const database = new DatabaseSync(databasePath);
      database
        .prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('root', null, 0, 0, 0, 0, 0);
      database
        .prepare('INSERT INTO message VALUES (?, ?, ?, ?)')
        .run('message-root', 'root', 1, JSON.stringify({ role: 'user' }));
      database
        .prepare('INSERT INTO part VALUES (?, ?, ?, ?)')
        .run(
          'part-root',
          'message-root',
          'root',
          JSON.stringify({ type: 'file', url: `data:text/plain,${'x'.repeat(17 * 1024 * 1024)}` })
        );
      database.close();

      await expect(readLocalSessionSummary('root', databasePath)).resolves.toEqual({
        messages: [
          {
            info: { id: 'message-root', role: 'user', sessionID: 'root' },
            parts: [],
          },
        ],
        descendants: [],
        contextCharacters: { system: 0, user: 0, assistant: 0, tool: 0 },
      });
    });

    it('counts v1 tool output, errors and pending input while retaining only edit metadata', async () => {
      const path = createDatabase();
      const database = new DatabaseSync(path);
      database.exec(`
        INSERT INTO session VALUES ('root',NULL,0,0,0,0,0);
        INSERT INTO message VALUES ('reply','root',1,'{"role":"assistant"}');
      `);
      const insert = database.prepare("INSERT INTO part VALUES (?, 'reply', 'root', ?)");
      for (const state of [
        { status: 'completed', output: 'saved', input: { filePath: 'edit.ts' } },
        { status: 'pending', raw: 'abc' },
        { status: 'error', error: 'bad' },
      ]) {
        insert.run(state.status, JSON.stringify({ type: 'tool', tool: 'edit', state }));
      }
      database.close();

      const local = await readLocalSessionSummary('root', path);
      expect(local?.contextCharacters?.tool).toBe(16 + 5 + 3 + 3);
      expect(sessionSummary.fromLocal(local!).files).toBe(1);
      expect(JSON.stringify(local)).not.toContain('saved');
    });
  }
);

/** The well-formed values a malformed stored-part row differs from. */
const STORED_PART_DEFAULTS = {
  type: 'text',
  ordinal: 0,
  messageID: 'reply',
  owner: 'root',
  messageType: 'assistant',
};

/** Adds a native v2 session row with the given token totals and no history boundary. */
function addV2Session(
  database: DatabaseSync,
  id: string,
  parentID: string | null = null,
  tokens: [number, number, number, number, number] = [0, 0, 0, 0, 0]
) {
  database
    .prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, parentID, ...tokens, null, null);
}

/** Adds a separately stored v2 part row. */
function addStoredPart(
  database: DatabaseSync,
  messageID: string,
  sessionID: string,
  ordinal: number,
  type: string,
  data: string
) {
  database
    .prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(messageID, sessionID, ordinal, type, null, 1, 2, data);
}

function createDatabase(): string {
  const directory = mkdtempSync(join(tmpdir(), 'varro-session-summary-'));
  temporaryDirectories.push(directory);
  const databasePath = join(directory, 'opencode.db');
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE session (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      tokens_input INTEGER NOT NULL,
      tokens_output INTEGER NOT NULL,
      tokens_reasoning INTEGER NOT NULL,
      tokens_cache_read INTEGER NOT NULL,
      tokens_cache_write INTEGER NOT NULL
    );
    CREATE TABLE message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE part (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      data TEXT NOT NULL
    );
  `);
  database.close();
  return databasePath;
}

function createV2Database(withParts = false): string {
  const databasePath = createDatabase();
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, parent_id TEXT,
      tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
      tokens_cache_read INTEGER, tokens_cache_write INTEGER,
      fork_session_id TEXT, revert TEXT
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT
    );
    CREATE INDEX session_message_session_seq_idx ON session_message(session_id, seq);
  `);
  if (withParts) {
    database.exec(`
      CREATE TABLE session_part (
        message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
        type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY (message_id, ordinal)
      );
      CREATE INDEX session_part_session_message_idx ON session_part(session_id, message_id, ordinal);
    `);
  }
  database.close();
  return databasePath;
}
