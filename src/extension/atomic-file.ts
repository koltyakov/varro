import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { asRecord } from '../shared/type-utils';

/** Replaces a private shared file in one step. Callers serialize writers with a file lock. */
export async function writeFileAtomic(path: string, contents: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temporary, path);
        break;
      } catch (error) {
        // Windows readers and antivirus can briefly deny replacement. Keep the lock and
        // the committed file intact; never unlink the destination to force a replacement.
        if (
          process.platform !== 'win32' ||
          !['EPERM', 'EACCES', 'EBUSY'].includes(String(asRecord(error)?.code)) ||
          attempt >= 7
        )
          throw error;
        await delay(Math.min(10 * 2 ** attempt, 200));
      }
    }
  } finally {
    await rm(temporary, { force: true });
  }
}
