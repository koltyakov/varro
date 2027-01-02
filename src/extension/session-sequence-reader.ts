import { resolve as resolvePath } from 'node:path';
import { Worker } from 'node:worker_threads';
import { resolveOpenCodeDataDirectory } from './opencode-data-directory';

const READ_TIMEOUT_MS = 5_000;

export type StoredSessionSequence = {
  id: string;
  directory: string;
  updated: number;
  seq: number;
};

export type SessionSequenceReader = {
  /** Recently updated root sessions, plus the sessions with the given IDs. */
  read(sessionIDs: readonly string[]): Promise<StoredSessionSequence[]>;
  dispose(): void;
};

/** One worker serves every read, so the database never blocks the extension host. */
export function createSequenceReader(
  databasePath = resolvePath(
    resolveOpenCodeDataDirectory(),
    process.env.OPENCODE_DB ?? 'opencode.db'
  )
): SessionSequenceReader {
  const worker = new Worker(READ_SEQUENCES, { eval: true, workerData: { databasePath } });
  worker.unref();
  let fail: ((error: Error) => void) | undefined;
  worker.on('error', (error) => fail?.(error instanceof Error ? error : new Error(String(error))));
  worker.on('exit', () => fail?.(new Error('Session sequence reader exited')));
  return {
    read: (sessionIDs) =>
      new Promise((resolve, reject) => {
        const finish = () => {
          clearTimeout(timeout);
          worker.off('message', receive);
          fail = undefined;
        };
        const receive = (rows: StoredSessionSequence[]) => {
          finish();
          resolve(rows);
        };
        fail = (error) => {
          finish();
          reject(error);
        };
        const timeout = setTimeout(
          () => fail?.(new Error('Session sequence lookup timed out')),
          READ_TIMEOUT_MS
        );
        worker.on('message', receive);
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads messages do not accept a browser targetOrigin.
        worker.postMessage(sessionIDs);
      }),
    dispose: () => void worker.terminate(),
  };
}

// Open the database for each read so Varro never holds a file that maintenance has to replace.
const READ_SEQUENCES = String.raw`
const { DatabaseSync } = require('node:sqlite');
const { parentPort, workerData } = require('node:worker_threads');
parentPort.on('message', (sessionIDs) => {
  const database = new DatabaseSync(workerData.databasePath, { readOnly: true });
  try {
    parentPort.postMessage(database.prepare(
      'SELECT s.id, s.directory, s.time_updated AS updated, e.seq FROM (' +
      ' SELECT id FROM (SELECT id FROM session_v2 WHERE parent_id IS NULL ORDER BY time_updated DESC LIMIT 50)' +
      ' UNION SELECT value FROM json_each(?)' +
      ') r JOIN session_v2 s ON s.id = r.id JOIN event_sequence e ON e.aggregate_id = s.id'
    ).all(JSON.stringify(sessionIDs)));
  } finally {
    database.close();
  }
});
`;
