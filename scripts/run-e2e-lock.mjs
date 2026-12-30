import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import { processSnapshot } from './process-tree.mjs';

// Publish a complete, nonempty directory atomically. A stale reader can only remove the
// exact entry it inspected, never a replacement owner's file or nonempty directory.
function release(lock, key) {
  try {
    unlinkSync(path.join(lock, key));
    rmdirSync(lock);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

export async function acquireLock(lock, snapshot = processSnapshot) {
  const self = (await snapshot()).find((row) => row.pid === process.pid);
  if (!self?.start) throw new Error('Could not determine E2E runner start time');
  const key = `${String(self.pid)}-${String(self.start)}-${randomUUID()}`;
  mkdirSync(path.dirname(lock), { recursive: true });
  const pending = mkdtempSync(`${lock}.`);
  try {
    writeFileSync(path.join(pending, key), '');
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        renameSync(pending, lock);
        return () => release(lock, key);
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
      }
      let entries;
      try {
        entries = readdirSync(lock);
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      const [owner] = entries;
      if (!owner) {
        // An owner exited between unlink and rmdir (Windows cannot rename over a directory).
        try {
          rmdirSync(lock);
        } catch (error) {
          if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
        }
        continue;
      }
      if (entries.length !== 1 || !/^\d+-\d+-[a-f0-9-]+$/.test(owner)) {
        throw new Error(`Unrecognized E2E lock at ${lock}`);
      }
      const [pid, start] = owner.split('-').map(Number);
      const current = (await snapshot()).find((row) => row.pid === pid);
      if (!current || current.zombie || current.start !== start) {
        release(lock, owner);
        continue;
      }
      const stop =
        process.platform === 'win32'
          ? `taskkill /PID ${String(pid)} /T /F`
          : `kill -TERM ${String(pid)}`;
      throw new Error(
        `E2E already running in this checkout (PID ${String(pid)}, started ${new Date(start).toISOString()}). To stop it, use Ctrl+C in its terminal or ${stop}.`
      );
    }
    throw new Error(`E2E lock changed repeatedly at ${lock}`);
  } catch (error) {
    release(pending, key);
    throw error;
  }
}
