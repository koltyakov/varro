import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, onTestFinished } from 'vitest';
import { readLocalSessionDirectories } from './local-session-directories';

it.each([1, 2] as const)(
  'reads only candidate v%i directory rows without changing the database',
  async (version) => {
    const temp = await mkdtemp(join(tmpdir(), 'varro-scope-'));
    onTestFinished(() => rm(temp, { recursive: true, force: true }));
    const path = join(temp, 'fixture.db');
    const table = version === 2 ? 'session_v2' : 'session';
    const db = new DatabaseSync(path);
    try {
      db.exec(`
      CREATE TABLE ${table}(id TEXT, directory TEXT, project_id TEXT, parent_id TEXT, metadata TEXT);
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10000)
      INSERT INTO ${table} SELECT 'local-'||i, '/my_repo', 'project', NULL, NULL FROM n;
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10000)
      INSERT INTO ${table} SELECT 'other-'||i, '/my_repo/tools', 'nested-project', NULL, NULL FROM n;
      INSERT INTO ${table} VALUES
        ('hidden','/my_repo/tools','nested-project',NULL,NULL),
        ('trash','/my_repo/trash','project',NULL,NULL),
        ('nested','/my_repo/tools','nested-project',NULL,NULL),
        ('other','/myXrepo/tools','foreign',NULL,NULL),
        ('child','/my_repo/sub','project','parent',NULL),
        ('linked','/worktrees/linked','project',NULL,NULL),
        ('windows','C:\\src\\tools','other',NULL,NULL);
    `);
      if (version === 2)
        db.exec(`INSERT INTO session_v2 VALUES
        ('helper','/my_repo/helper','project',NULL,'{"varroInternal":"commit-message"}')`);
    } finally {
      db.close();
    }
    const before = await readFile(path);
    const rows = await readLocalSessionDirectories(
      '/my_repo',
      'project',
      version,
      ['hidden', 'trash'],
      path
    );
    expect(rows).toEqual([
      { id: 'nested', directory: '/my_repo/tools', projectID: 'nested-project' },
      { id: 'linked', directory: '/worktrees/linked', projectID: 'project' },
    ]);
    expect(await readLocalSessionDirectories('C:\\src', undefined, version, [], path)).toEqual([
      { id: 'windows', directory: 'C:\\src\\tools', projectID: 'other' },
    ]);
    expect(await readFile(path)).toEqual(before);
  }
);
