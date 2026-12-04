/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters -- Database and API records are untrusted and normalized before use. */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { SessionMessagesResponse } from '@opencode/client';
import { resolveOpenCodeDataDirectory } from '../shared/opencode-data-directory';
import { normalizePath } from '../shared/path-display';
import type { SessionStepFile, SessionStepFiles } from '../shared/protocol';
import { getToolKind } from '../shared/tool-normalization';
import { asRecord } from '../shared/type-utils';
import { logger } from './logger';
import type { OpenCodeApiVersion } from './opencode-connection';
import { OpenCodeResponseTooLargeError } from './opencode-response-error';
import { isGeneratedDependencyPath } from './util/summary-projection';

const STEP_FILES_LIMIT = 500;
const STEP_FILES_TIMEOUT_MS = 2_000;
const STEP_FILES_MAX_SESSIONS = 10_000;
const GIT_TIMEOUT_MS = 5_000;
const GIT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
// Windows limits a command line to about 32,000 characters.
const GIT_PATHS_MAX_CHARS = 16_000;
const STEP_FILES_PAGE_LIMIT = 100;
const STEP_FILES_MAX_PAGES = 50;
export const STEP_FILES_MAX_BYTES = 16 * 1024 * 1024;

/** First and last workspace snapshots recorded by one session's steps. */
type SnapshotRange = {
  projectID: string;
  directory: string;
  checkout: string;
  start: string;
  startedAt: number;
  end: string;
  endedAt: number;
};

/** One session's recorded step files as absolute paths, before the tree is combined. */
export type SessionStepRecord = {
  id: string;
  files: string[];
  ranShell: boolean;
  range?: SnapshotRange;
  truncated?: boolean;
};

/**
 * Combines the root and its subagents. Step records compare the whole workspace before and after
 * each step, so a chat that could only have used edit tools keeps the narrower tool-based list.
 */
export async function combineSessionStepFiles(
  rootID: string,
  records: readonly SessionStepRecord[],
  dataDirectory = resolveOpenCodeDataDirectory()
): Promise<SessionStepFiles> {
  const root = records.find((record) => record.id === rootID);
  if (records.every((record) => record.id === rootID) && !root?.ranShell) {
    return { applies: false, files: [] };
  }
  let files: SessionStepFile[];
  let covered: SessionStepFiles['covered'];
  try {
    files = await readNetChanges(records, dataDirectory);
    if (root?.range) {
      covered = {
        through: root.range.endedAt,
        directories: [
          ...new Set([
            // A snapshot covers the session's folder, which can be below the checkout root.
            ...records.flatMap((record) => (record.range ? [record.range.directory] : [])),
            // Scratch files never belong to the checkout.
            ...[tmpdir(), await realpath(tmpdir()), '/tmp', '/private/tmp'].map(normalizePath),
          ]),
        ],
      };
    }
  } catch (error) {
    logger.warn(
      `Step snapshots unavailable for ${rootID}; listing recorded paths only: ${error instanceof Error ? error.message : String(error)}`
    );
    files = [...new Set(records.flatMap((record) => record.files))].map((path) => ({ path }));
  }
  const result: SessionStepFiles = { applies: true, files: files.slice(0, STEP_FILES_LIMIT) };
  if (covered) result.covered = covered;
  if (files.length > STEP_FILES_LIMIT || records.some((record) => record.truncated)) {
    result.truncated = true;
  }
  return result;
}

/**
 * Diffs the first recorded snapshot against the last, so a file that was created and deleted, or
 * restored, has no change. Sessions in different folders capture different parts of a checkout.
 */
async function readNetChanges(records: readonly SessionStepRecord[], dataDirectory: string) {
  const groups = new Map<string, { range: SnapshotRange; files: Set<string> }>();
  for (const { range, files } of records) {
    if (!range) {
      if (files.length > 0) throw new Error('A step has files but no snapshots');
      continue;
    }
    const key = `${range.checkout}\0${range.directory}`;
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { range: { ...range }, files: new Set(files) });
      continue;
    }
    for (const file of files) group.files.add(file);
    if (range.startedAt < group.range.startedAt) {
      group.range.start = range.start;
      group.range.startedAt = range.startedAt;
    }
    if (range.endedAt > group.range.endedAt) {
      group.range.end = range.end;
      group.range.endedAt = range.endedAt;
    }
  }
  const changes = new Map<string, SessionStepFile>();
  for (const { range, files } of [...groups.values()].toSorted(
    (a, b) => a.range.endedAt - b.range.endedAt
  )) {
    for (const change of await diffSnapshots(range, [...files], dataDirectory)) {
      changes.set(change.path, change);
    }
  }
  return [...changes.values()];
}

async function diffSnapshots(
  range: SnapshotRange,
  files: readonly string[],
  dataDirectory: string
): Promise<SessionStepFile[]> {
  if (files.length === 0 || range.start === range.end) return [];
  // These values can come from a server, and become a path and Git arguments.
  if (
    !/^[\w-]+$/.test(range.projectID) ||
    ![range.start, range.end].every((tree) => /^[0-9a-f]{40,64}$/.test(tree))
  ) {
    throw new Error('Invalid snapshot reference');
  }
  // OpenCode names each snapshot repository after the checkout's real path.
  const checkout = createHash('sha1')
    .update(await realpath(range.checkout))
    .digest('hex');
  const gitDirectory = join(dataDirectory, 'snapshot', range.projectID, checkout);
  const prefix = `${range.checkout.replace(/\/$/, '')}/`;
  const chunks: string[][] = [];
  let length = Infinity;
  for (const file of files) {
    const path = file.slice(prefix.length);
    if (length + path.length > GIT_PATHS_MAX_CHARS) {
      chunks.push([]);
      length = 0;
    }
    chunks.at(-1)!.push(path);
    length += path.length + 3;
  }
  const changes: SessionStepFile[] = [];
  for (const paths of chunks) {
    const output = await runGit([
      `--git-dir=${gitDirectory}`,
      '--literal-pathspecs',
      'diff-tree',
      '-r',
      '-z',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
      '--raw',
      '--numstat',
      range.start,
      range.end,
      '--',
      ...paths,
    ]);
    changes.push(...parseTreeDiff(output, prefix));
  }
  return changes;
}

/** Parses `--raw --numstat -z`: every status record, then every line-count record. */
function parseTreeDiff(output: string, prefix: string): SessionStepFile[] {
  const changes = new Map<string, SessionStepFile>();
  const tokens = output.split('\0');
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.startsWith(':')) {
      const file = tokens[(index += 1)]!;
      const status = token.at(-1);
      changes.set(file, {
        path: prefix + file,
        status: status === 'A' ? 'added' : status === 'D' ? 'removed' : 'edited',
      });
      continue;
    }
    // Binary files report `-` instead of counts.
    const counts = /^(\d+)\t(\d+)\t([^]+)$/.exec(token);
    const change = counts && changes.get(counts[3]!);
    if (!change) continue;
    change.additions = Number(counts[1]);
    change.deletions = Number(counts[2]);
  }
  return [...changes.values()];
}

function runGit(args: string[]): Promise<string> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))
  );
  env.GIT_OPTIONAL_LOCKS = '0';
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        encoding: 'utf8',
        env,
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        timeout: GIT_TIMEOUT_MS,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        // The default message repeats every path argument.
        if (error) reject(new Error(stderr.trim() || `git diff-tree failed (${error.code})`));
        else resolve(stdout);
      }
    );
  });
}

/**
 * V2 records paths relative to the checkout root, which is above the session directory when the
 * session runs in a subfolder. `subpath` is the session directory relative to that root.
 */
export function resolveCheckout(directory: string, subpath?: string | null): string {
  const base = normalizePath(directory);
  const suffix = subpath ? `/${normalizePath(subpath)}` : '';
  return suffix && base.endsWith(suffix) ? base.slice(0, -suffix.length) || '/' : base;
}

function projectStepFiles(files: unknown, checkout?: string): string[] {
  if (!Array.isArray(files)) return [];
  return files.flatMap((file) => {
    if (typeof file !== 'string' || !file || isGeneratedDependencyPath(file)) return [];
    // V1 patch parts already store absolute paths.
    return [checkout ? `${checkout.replace(/\/$/, '')}/${file}` : normalizePath(file)];
  });
}

/** Reads native v2 history newest first. An unread older page marks the result truncated. */
export async function readV2SessionStepRecord(
  session: { id: string; projectID: string; directory: string; subpath?: string },
  readPage: (cursor: string | undefined, limit: number) => Promise<SessionMessagesResponse>
): Promise<SessionStepRecord> {
  const record: SessionStepRecord = { id: session.id, files: [], ranShell: false };
  const checkout = resolveCheckout(session.directory, session.subpath);
  const files = new Set<string>();
  let first: { tree: string; at: number } | undefined;
  let last: { tree: string; at: number } | undefined;
  const seen = new Set<string>();
  let cursor: string | undefined;
  let complete = false;
  for (let count = 0; count < STEP_FILES_MAX_PAGES; count += 1) {
    let page: SessionMessagesResponse;
    try {
      page = await readPage(cursor, STEP_FILES_PAGE_LIMIT);
    } catch (error) {
      if (error instanceof OpenCodeResponseTooLargeError) break;
      throw error;
    }
    if (!Array.isArray(page?.data)) throw new Error('Invalid OpenCode v2 message page');
    for (const message of page.data) {
      if (message.type === 'shell') record.ranShell = true;
      if (message.type !== 'assistant') continue;
      for (const file of projectStepFiles(message.snapshot?.files, checkout)) files.add(file);
      const { start, end } = message.snapshot ?? {};
      const { created, completed } = message.time;
      if (start && (!first || created < first.at)) first = { tree: start, at: created };
      if (end && completed !== undefined && (!last || completed > last.at)) {
        last = { tree: end, at: completed };
      }
      record.ranShell ||= message.content.some(
        (content) => content.type === 'tool' && getToolKind(content.name) === 'terminal'
      );
    }
    cursor = page.data.length ? (page.cursor?.next ?? undefined) : undefined;
    if (!cursor) {
      complete = true;
      break;
    }
    if (seen.has(cursor)) throw new Error('OpenCode repeated a message pagination cursor');
    seen.add(cursor);
  }
  record.files = [...files];
  if (first && last) {
    record.range = {
      projectID: session.projectID,
      directory: normalizePath(session.directory),
      checkout,
      start: first.tree,
      startedAt: first.at,
      end: last.tree,
      endedAt: last.at,
    };
  }
  if (!complete) record.truncated = true;
  return record;
}

/** V1 stores each step's changed files as a `patch` part. */
export function readV1SessionStepRecord(id: string, messages: unknown): SessionStepRecord {
  if (!Array.isArray(messages)) throw new Error('Invalid OpenCode message history');
  const files = new Set<string>();
  let ranShell = false;
  for (const message of messages) {
    const parts = asRecord(message)?.parts;
    for (const value of Array.isArray(parts) ? parts : []) {
      const part = asRecord(value);
      if (part?.type === 'patch') {
        for (const file of projectStepFiles(part.files)) files.add(file);
      }
      if (part?.type === 'tool' && typeof part.tool === 'string') {
        ranShell ||= getToolKind(part.tool) === 'terminal';
      }
    }
  }
  return { id, files: [...files], ranShell };
}

/** Returns null when the local database cannot answer, so the caller reads the API instead. */
export async function readLocalSessionStepRecords(
  sessionID: string,
  databasePath = process.env.OPENCODE_DB ?? join(resolveOpenCodeDataDirectory(), 'opencode.db'),
  apiVersion: OpenCodeApiVersion = 1
): Promise<SessionStepRecord[] | null> {
  if (!existsSync(databasePath)) return null;
  return new Promise((resolve) => {
    const worker = new Worker(STEP_FILES_WORKER, {
      eval: true,
      workerData: {
        databasePath,
        sessionID,
        apiVersion,
        maxSessions: STEP_FILES_MAX_SESSIONS,
        // Generated dependency paths are filtered afterwards, so read past the result limit.
        maxFiles: STEP_FILES_LIMIT * 10,
      },
    });
    let settled = false;
    const finish = (records: SessionStepRecord[] | null, reason?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (reason) {
        logger.warn(`Local step files unavailable for ${sessionID}; using API: ${reason}`);
      }
      void worker
        .terminate()
        .catch(() => 0)
        .then(() => resolve(records));
    };
    const timeout = setTimeout(
      () => finish(null, 'Database worker timed out'),
      STEP_FILES_TIMEOUT_MS
    );
    worker.once('message', (value: unknown) => {
      const result = asRecord(value);
      if (!Array.isArray(result?.sessions)) {
        finish(null, String(result?.fallbackReason ?? 'Worker returned an invalid result'));
        return;
      }
      finish(result.sessions.flatMap(normalizeLocalRecord));
    });
    worker.once('error', (error) =>
      finish(null, error instanceof Error ? error.message : String(error))
    );
    worker.once('exit', (code) => finish(null, `Worker exited without a result (code ${code})`));
  });
}

function normalizeLocalRecord(value: unknown): SessionStepRecord[] {
  const session = asRecord(value);
  if (typeof session?.id !== 'string') return [];
  const tools = Array.isArray(session.tools) ? session.tools : [];
  const checkout =
    typeof session.directory === 'string'
      ? resolveCheckout(
          session.directory,
          typeof session.path === 'string' ? session.path : undefined
        )
      : undefined;
  const record: SessionStepRecord = {
    id: session.id,
    files: projectStepFiles(session.files, checkout),
    ranShell:
      session.ranShell === true ||
      tools.some((tool) => typeof tool === 'string' && getToolKind(tool) === 'terminal'),
  };
  const first = asRecord(session.first);
  const last = asRecord(session.last);
  if (
    checkout &&
    typeof session.projectID === 'string' &&
    typeof first?.tree === 'string' &&
    typeof first.at === 'number' &&
    typeof last?.tree === 'string' &&
    typeof last.at === 'number'
  ) {
    record.range = {
      projectID: session.projectID,
      directory: normalizePath(String(session.directory)),
      checkout,
      start: first.tree,
      startedAt: first.at,
      end: last.tree,
      endedAt: last.at,
    };
  }
  if (session.truncated === true) record.truncated = true;
  return [record];
}

// Only paths and tool names leave SQLite, so a long history never materializes message bodies.
const STEP_FILES_WORKER = String.raw`
const { DatabaseSync } = require('node:sqlite');
const { parentPort, workerData } = require('node:worker_threads');
const { sessionID, maxSessions, maxFiles } = workerData;

const read = (database) => {
  const v2 = workerData.apiVersion === 2;
  const columns = (table) =>
    new Set(database.prepare('PRAGMA table_info(' + table + ')').all().map((row) => row.name));
  const has = (table, names) => {
    const found = columns(table);
    return names.every((name) => found.has(name));
  };
  const sessionTable = v2 ? 'session_v2' : 'session';
  if (v2
    ? !has('session_v2', ['id', 'parent_id', 'project_id', 'directory', 'path', 'fork_session_id']) ||
      !has('session_message', ['session_id', 'type', 'data'])
    : !has('session', ['id', 'parent_id']) || !has('part', ['session_id', 'data'])) {
    return { fallbackReason: 'Unsupported OpenCode database schema' };
  }
  const sessions = database.prepare(
    'WITH RECURSIVE tree(id) AS (SELECT id FROM ' + sessionTable + ' WHERE id = ?' +
    ' UNION SELECT s.id FROM ' + sessionTable + ' s JOIN tree ON s.parent_id = tree.id)' +
    ' SELECT s.id' + (v2 ? ',s.project_id,s.directory,s.path,s.fork_session_id' : '') +
    ' FROM ' + sessionTable + ' s JOIN tree ON s.id = tree.id LIMIT ?'
  ).all(sessionID, maxSessions + 1);
  if (!sessions.length) return { fallbackReason: 'Session not found in the local database' };
  if (sessions.length > maxSessions) return { fallbackReason: 'Session tree exceeds the limit' };
  // A fork inherits earlier messages that only the API resolves.
  if (sessions.some((session) => session.fork_session_id)) {
    return { fallbackReason: 'Forked history requires the API' };
  }

  const files = database.prepare(v2
    ? "SELECT DISTINCT file.value AS file FROM session_message m, json_each(m.data, '$.snapshot.files') file" +
      " WHERE m.session_id = ? AND m.type = 'assistant' LIMIT ?"
    : "SELECT DISTINCT file.value AS file FROM part p, json_each(p.data, '$.files') file" +
      " WHERE p.session_id = ? AND json_extract(p.data, '$.type') = 'patch' LIMIT ?");
  const snapshot = (name, time, order) => v2 && database.prepare(
    "SELECT json_extract(data, '$.snapshot." + name + "') AS tree, json_extract(data, '$.time." + time + "') AS at" +
    " FROM session_message WHERE session_id = ? AND type = 'assistant'" +
    " AND json_extract(data, '$.snapshot." + name + "') IS NOT NULL" +
    " AND json_extract(data, '$.time." + time + "') IS NOT NULL ORDER BY at " + order + " LIMIT 1"
  );
  const first = snapshot('start', 'created', 'ASC');
  const last = snapshot('end', 'completed', 'DESC');
  const tools = [];
  if (!v2) {
    tools.push("SELECT DISTINCT json_extract(data, '$.tool') AS tool FROM part" +
      " WHERE session_id = ? AND json_extract(data, '$.type') = 'tool'");
  } else {
    // Older v2 rows keep tool calls inline instead of in session_part.
    tools.push("SELECT DISTINCT json_extract(content.value, '$.name') AS tool" +
      " FROM session_message m, json_each(m.data, '$.content') content" +
      " WHERE m.session_id = ? AND m.type = 'assistant' AND json_extract(content.value, '$.type') = 'tool'");
    if (has('session_part', ['session_id', 'type', 'data'])) {
      tools.push("SELECT DISTINCT json_extract(data, '$.name') AS tool FROM session_part" +
        " WHERE session_id = ? AND type = 'tool'");
    }
  }
  const rootTools = tools.flatMap((sql) => database.prepare(sql).all(sessionID).map((row) => row.tool));
  const ranShell = v2 && !!database.prepare(
    "SELECT 1 FROM session_message WHERE session_id = ? AND type = 'shell' LIMIT 1"
  ).get(sessionID);

  return {
    sessions: sessions.map((session) => {
      const rows = files.all(session.id, maxFiles + 1);
      return {
        id: session.id,
        directory: session.directory,
        path: session.path,
        projectID: session.project_id,
        first: first && first.get(session.id),
        last: last && last.get(session.id),
        files: rows.slice(0, maxFiles).map((row) => row.file),
        truncated: rows.length > maxFiles,
        tools: session.id === sessionID ? rootTools : [],
        ranShell: session.id === sessionID && ranShell,
      };
    }),
  };
};

try {
  const database = new DatabaseSync(workerData.databasePath, { readOnly: true });
  try {
    database.exec('BEGIN');
    parentPort.postMessage(read(database));
  } finally {
    database.close();
  }
} catch (error) {
  parentPort.postMessage({ fallbackReason: error instanceof Error ? error.message : String(error) });
}
`;
