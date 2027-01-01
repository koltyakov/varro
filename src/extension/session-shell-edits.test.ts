/* oxlint-disable anti-slop/no-object-parameters -- Fixtures are partial native rows that the readers validate. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readLocalSessionSummary } from './local-session-summary';
import { readShellEdits } from './session-shell-edits';
import { sessionSummary } from './session-summary';

// oxlint-disable-next-line anti-slop/no-module-mocking -- Worker diagnostics must not create a real VS Code output channel in unit tests.
vi.mock('./logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

type Snapshot = { start: string; end: string; files: string[] };

/** A checkout with OpenCode's snapshot store and v2 database, in one temporary folder. */
function createHistory() {
  const data = mkdtempSync(join(tmpdir(), 'varro-shell-edits-'));
  temporaryDirectories.push(data);
  const checkout = join(data, 'repo');
  mkdirSync(checkout);
  const hash = createHash('sha1').update(realpathSync.native(checkout)).digest('hex');
  const gitDirectory = join(data, 'snapshot', 'project', hash);
  mkdirSync(gitDirectory, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', [`--git-dir=${gitDirectory}`, `--work-tree=${checkout}`, ...args], {
      cwd: checkout,
      encoding: 'utf8',
    }).trim();
  git('init', '--quiet');

  const path = join(data, 'opencode.db');
  const database = new DatabaseSync(path);
  database.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, parent_id TEXT, project_id TEXT, directory TEXT, path TEXT,
      tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
      tokens_cache_read INTEGER, tokens_cache_write INTEGER, fork_session_id TEXT, revert TEXT
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT
    );
    CREATE TABLE session_part (
      message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, data TEXT
    );
  `);
  const insertMessage = database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
  const insertPart = database.prepare("INSERT INTO session_part VALUES (?, ?, ?, 'tool', ?)");
  const root = checkout.replaceAll('\\', '/');
  let seq = 0;
  const message = (session: string, type: string, value: object) => {
    seq += 1;
    insertMessage.run(`msg_${seq}`, session, type, seq, JSON.stringify(value));
    return `msg_${seq}`;
  };
  return {
    data,
    root,
    message,
    write: (file: string, content: string) => writeFileSync(join(checkout, file), content),
    capture: () => {
      git('add', '--all', '.');
      return git('write-tree');
    },
    session: (id: string, parent: string | null = null, directory = root) =>
      database
        .prepare(
          "INSERT INTO session_v2 VALUES (?, ?, 'project', ?, '', 1, 1, 0, 0, 0, NULL, NULL)"
        )
        .run(id, parent, directory),
    step: (
      session: string,
      tools: object[],
      snapshot?: Snapshot,
      model = { providerID: 'claude-agent', id: 'opus' }
    ) => {
      const id = message(session, 'assistant', {
        model,
        snapshot,
        time: { created: seq * 10, completed: seq * 10 + 5 },
      });
      for (const [ordinal, tool] of tools.entries()) {
        insertPart.run(id, session, ordinal, JSON.stringify({ type: 'tool', ...tool }));
      }
    },
    summarize: async (id: string, dataDirectory: string | null = data) => {
      const local = await readLocalSessionSummary(id, path, 2);
      if (!local) throw new Error('The local summary is unavailable');
      const histories = [local.messages, ...local.descendants.map(({ messages }) => messages)];
      return sessionSummary.fromLocal(
        local,
        local.metadata,
        await readShellEdits(histories, dataDirectory)
      );
    },
    close: () => database.close(),
  };
}

const shell = (command: string, workdir?: string) => ({
  name: 'shell',
  state: { status: 'completed', input: { command, workdir }, metadata: { exit: 0 } },
});

const edit = (path: string, additions: number, deletions: number) => ({
  name: 'edit',
  state: {
    status: 'completed',
    input: { path },
    metadata: { files: [{ file: path, additions, deletions }] },
  },
});

// Each read starts a database worker; cold starts on Windows CI can exceed the default 5s.
describe('files edited with shell commands', { timeout: 30_000 }, () => {
  it('counts the files a chat edited, but not restored files or those of another chat', async () => {
    const history = createHistory();
    history.session('root');
    history.write('style.css', 'one\ntwo\n');
    history.write('header.tsx', 'same\n');
    history.write('other.mjs', 'before\n');
    const before = history.capture();
    history.step('root', [shell('cat style.css')], { start: before, end: before, files: [] });
    history.write('style.css', 'one\nchanged\nthree\n');
    history.write('header.tsx', 'different\n');
    // Another chat edits this file while the step runs.
    history.write('other.mjs', 'after\n');
    const middle = history.capture();
    history.step('root', [shell("python3 - <<'EOF'\nopen('style.css'); open('header.tsx')\nEOF")], {
      start: before,
      end: middle,
      files: ['header.tsx', 'other.mjs', 'style.css'],
    });
    history.write('header.tsx', 'same\n');
    history.write('spec.ts', 'a\nb\n');
    const after = history.capture();
    history.step('root', [shell('git show HEAD:header.tsx > header.tsx; cat > spec.ts')], {
      start: middle,
      end: after,
      files: ['header.tsx', 'spec.ts'],
    });
    history.close();

    expect(await history.summarize('root')).toMatchObject({
      files: 2,
      additions: 4,
      deletions: 1,
    });
    // Without the snapshots, such as on a remote server, only the recorded paths are known.
    expect(await history.summarize('root', null)).toMatchObject({
      files: 3,
      additions: 0,
      deletions: 0,
    });
  });

  it('adds subagent edits and keeps the line counts that edit tools reported', async () => {
    const history = createHistory();
    history.session('root');
    history.session('child', 'root');
    history.write('a.ts', 'one\n');
    const before = history.capture();
    history.write('a.ts', 'one\ntwo\nthree\n');
    history.write('b.ts', 'b\n');
    const middle = history.capture();
    history.step('root', [edit(`${history.root}/a.ts`, 2, 0)]);
    history.step('root', [shell('npx oxfmt a.ts && touch b.ts')], {
      start: before,
      end: middle,
      files: ['a.ts', 'b.ts'],
    });
    history.write('c.ts', 'c\n');
    const after = history.capture();
    history.step('child', [shell('echo c > c.ts')], { start: middle, end: after, files: ['c.ts'] });
    history.close();

    expect(await history.summarize('root')).toMatchObject({
      files: 3,
      additions: 4,
      deletions: 0,
    });
  });

  it('resolves files in the folder where the chat was before it moved', async () => {
    const history = createHistory();
    const elsewhere = `${history.data.replaceAll('\\', '/')}/elsewhere`;
    history.session('root', null, elsewhere);
    const before = history.capture();
    history.write('a.ts', 'a\n');
    const after = history.capture();
    history.step('root', [shell('echo a > a.ts')], { start: before, end: after, files: ['a.ts'] });
    const placement = (directory: string) => ({
      location: { directory },
      projectID: 'project',
      subpath: '',
    });
    history.message('root', 'location-switched', {
      ...placement(elsewhere),
      previous: placement(history.root),
      time: { created: 100 },
    });
    history.close();

    expect(await history.summarize('root')).toMatchObject({ files: 1, additions: 1, deletions: 0 });
  });

  it('does not count a file that a command only ran next to', async () => {
    const history = createHistory();
    history.session('root');
    const before = history.capture();
    history.write('a.ts', 'a\n');
    const after = history.capture();
    const snapshot = { start: before, end: after, files: ['a.ts'] };
    history.step('root', [shell('npm test')], snapshot);
    history.step('root', [{ ...shell(''), name: 'read' }], snapshot);
    history.close();

    expect(await history.summarize('root')).toMatchObject({ files: 0, additions: 0, deletions: 0 });
  });
});
