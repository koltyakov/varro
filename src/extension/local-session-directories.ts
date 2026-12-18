import { resolve as resolvePath } from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  COMMIT_MESSAGE_SESSION_METADATA,
  PERMISSION_JUDGE_SESSION_METADATA,
  PROMPT_COMPLETION_SESSION_METADATA,
} from './hidden-session-manager';
import type { OpenCodeApiVersion } from './opencode-connection';
import { resolveOpenCodeDataDirectory } from './opencode-data-directory';

// Limit the result to candidate root sessions. The host still checks visibility,
// path boundaries and worktree membership before reporting either option.
// `root` and the returned directories use OpenCode's stored (physical) spelling.
export function readLocalSessionDirectories(
  root: string,
  projectID: string | undefined,
  apiVersion: OpenCodeApiVersion,
  hiddenIDs: readonly string[],
  databasePath = resolvePath(
    resolveOpenCodeDataDirectory(),
    process.env.OPENCODE_DB ?? 'opencode.db'
  )
): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(READ_DIRECTORIES, {
      eval: true,
      workerData: {
        root,
        projectID,
        apiVersion,
        databasePath,
        hiddenIDs,
        helpers: [
          COMMIT_MESSAGE_SESSION_METADATA.varroInternal,
          PERMISSION_JUDGE_SESSION_METADATA.varroInternal,
          PROMPT_COMPLETION_SESSION_METADATA.varroInternal,
        ],
      },
    });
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
const { DatabaseSync } = require('node:sqlite');
const { parentPort, workerData } = require('node:worker_threads');
const { root, projectID, apiVersion, databasePath, hiddenIDs, helpers } = workerData;
const database = new DatabaseSync(databasePath, { readOnly: true });
try {
  const table = apiVersion === 2 ? 'session_v2' : 'session';
  const prefix = root.replaceAll('\\', '/').replace(/\/+$/, '').replace(/[!%_]/g, '!$&') + '/%';
  const params = [root, projectID ?? null, prefix];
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
    " AND (project_id = ? OR replace(directory, char(92), '/') LIKE ? ESCAPE '!')" +
    filters + ' GROUP BY directory, project_id'
  ).all(...params);
  parentPort.postMessage(rows);
} finally {
  database.close();
}
`;
