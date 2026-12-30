import { resolve as resolvePath } from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  COMMIT_MESSAGE_SESSION_METADATA,
  DICTATION_POLISH_SESSION_METADATA,
  PERMISSION_JUDGE_SESSION_METADATA,
  PROMPT_COMPLETION_SESSION_METADATA,
} from './hidden-session-manager';
import type { OpenCodeApiVersion } from './opencode-connection';
import { resolveOpenCodeDataDirectory } from './opencode-data-directory';
import type { SavedDirectory } from './util/opencode-path-aliases';

type DirectoryQuery = {
  apiVersion: OpenCodeApiVersion;
  databasePath: string;
  root?: string;
  projectID?: string | undefined;
  hiddenIDs?: readonly string[];
  helpers?: readonly string[];
};

// Limit the result to candidate root sessions. The host still checks visibility,
// path boundaries and worktree membership before reporting either option.
// `root` and the returned directories use OpenCode's stored (physical) spelling.
export function readLocalSessionDirectories(
  root: string,
  projectID: string | undefined,
  apiVersion: OpenCodeApiVersion,
  hiddenIDs: readonly string[],
  databasePath = localDatabasePath()
): Promise<unknown[]> {
  return readInWorker(READ_DIRECTORIES, {
    root,
    projectID,
    apiVersion,
    databasePath,
    hiddenIDs,
    helpers: [
      COMMIT_MESSAGE_SESSION_METADATA.varroInternal,
      DICTATION_POLISH_SESSION_METADATA.varroInternal,
      PERMISSION_JUDGE_SESSION_METADATA.varroInternal,
      PROMPT_COMPLETION_SESSION_METADATA.varroInternal,
    ],
  });
}

/** Session directories that were saved through a symlink, paired with their real paths. */
export async function readSymlinkedSessionDirectories(
  apiVersion: OpenCodeApiVersion,
  databasePath = localDatabasePath()
): Promise<SavedDirectory[]> {
  const rows = await readInWorker(READ_SYMLINKED_DIRECTORIES, { apiVersion, databasePath });
  // SAFETY: The worker below builds every row with these two string fields.
  return rows as SavedDirectory[];
}

function localDatabasePath() {
  return resolvePath(resolveOpenCodeDataDirectory(), process.env.OPENCODE_DB ?? 'opencode.db');
}

function readInWorker(source: string, workerData: DirectoryQuery): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(source, { eval: true, workerData });
    const timeout = setTimeout(() => {
      reject(new Error('Session directory lookup timed out'));
      void worker.terminate();
    }, 2_000);
    worker.once('message', (rows: unknown[]) => {
      clearTimeout(timeout);
      resolve(rows);
    });
    worker.once('error', reject);
    worker.once('exit', () => {
      clearTimeout(timeout);
      reject(new Error('Session directory lookup exited without a result'));
    });
  });
}

const READ_DIRECTORIES = String.raw`
const { realpathSync } = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { parentPort, workerData } = require('node:worker_threads');
const { root, projectID, apiVersion, databasePath, hiddenIDs, helpers } = workerData;
const database = new DatabaseSync(databasePath, { readOnly: true });
try {
  const table = apiVersion === 2 ? 'session_v2' : 'session';
  const base = root.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase() + '/';
  const params = [root];
  let filters = '';
  if (hiddenIDs.length) {
    filters += ' AND id NOT IN (SELECT value FROM json_each(?))';
    params.push(JSON.stringify(hiddenIDs));
  }
  if (apiVersion === 2) {
    filters += " AND coalesce(json_extract(metadata, '$.varroInternal'), '') NOT IN (SELECT value FROM json_each(?))";
    params.push(JSON.stringify(helpers));
  }
  // One visible representative per directory, regardless of history size.
  const rows = database.prepare(
    'SELECT min(id) AS id, directory, project_id AS projectID FROM ' + table +
    ' WHERE parent_id IS NULL AND directory <> ?' +
    filters + ' GROUP BY directory, project_id'
  ).all(...params).filter((row) => {
    if (typeof row.directory !== 'string') return false;
    if (row.projectID === projectID) return true;
    const isBelow = (path) => path.replaceAll('\\', '/').toLowerCase().startsWith(base);
    if (isBelow(row.directory)) return true;
    // A folder below the root can be saved through a symlink.
    if (!row.directory.startsWith('/')) return false;
    try {
      return isBelow(realpathSync(row.directory));
    } catch {
      return false;
    }
  });
  parentPort.postMessage(rows);
} finally {
  database.close();
}
`;

// Resolve paths here so a slow or disconnected mount cannot block the extension host.
const READ_SYMLINKED_DIRECTORIES = String.raw`
const { realpathSync } = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { parentPort, workerData } = require('node:worker_threads');
const database = new DatabaseSync(workerData.databasePath, { readOnly: true });
try {
  const table = workerData.apiVersion === 2 ? 'session_v2' : 'session';
  const found = [];
  for (const { directory } of database.prepare('SELECT DISTINCT directory FROM ' + table).all()) {
    if (typeof directory !== 'string' || !directory.startsWith('/') || directory.endsWith('/')) continue;
    try {
      const physical = realpathSync(directory);
      if (physical !== directory) found.push({ saved: directory, physical });
    } catch {
      // A removed folder no longer resolves to any workspace.
    }
  }
  parentPort.postMessage(found);
} finally {
  database.close();
}
`;
