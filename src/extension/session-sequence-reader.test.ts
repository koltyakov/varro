import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, onTestFinished } from 'vitest';
import { createSequenceReader } from './session-sequence-reader';

async function fixture() {
  const temp = await mkdtemp(join(tmpdir(), 'varro-sequences-'));
  const path = join(temp, 'fixture.db');
  const database = new DatabaseSync(path);
  onTestFinished(async () => {
    database.close();
    await rm(temp, { recursive: true, force: true });
  });
  return { database, path };
}

it('reads recent root sessions and requested sessions without changing the database', async () => {
  const { database, path } = await fixture();
  database.exec(`
    CREATE TABLE session_v2(id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, time_updated INTEGER);
    CREATE TABLE event_sequence(aggregate_id TEXT PRIMARY KEY, seq INTEGER);
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<60)
    INSERT INTO session_v2 SELECT 'root-'||i, '/repo', NULL, i FROM n;
    INSERT INTO session_v2 VALUES ('child', '/repo/sub', 'root-60', 99), ('other-child', '/repo', 'root-60', 98);
    INSERT INTO event_sequence SELECT id, time_updated + 1000 FROM session_v2;
  `);
  const before = await readFile(path);
  const reader = createSequenceReader(path);
  onTestFinished(() => reader.dispose());

  const rows = await reader.read(['child', 'root-2', 'missing']);

  const ids = rows.map((row) => row.id);
  expect(ids).toHaveLength(52);
  expect(ids).toEqual(expect.arrayContaining(['root-60', 'root-11', 'root-2', 'child']));
  expect(ids).not.toContain('root-10');
  expect(ids).not.toContain('other-child');
  expect(rows.find((row) => row.id === 'child')).toEqual({
    id: 'child',
    directory: '/repo/sub',
    updated: 99,
    seq: 1099,
  });
  expect(await readFile(path)).toEqual(before);

  database.exec("UPDATE event_sequence SET seq = 2000 WHERE aggregate_id = 'child'");
  expect((await reader.read(['child'])).find((row) => row.id === 'child')?.seq).toBe(2000);
});

it('rejects when the database has no v2 sessions', async () => {
  const { path } = await fixture();
  const reader = createSequenceReader(path);
  onTestFinished(() => reader.dispose());
  await expect(reader.read([])).rejects.toThrow('session_v2');
});
