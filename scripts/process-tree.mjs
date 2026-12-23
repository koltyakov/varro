import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const COMMAND_OPTIONS = {
  timeout: 5_000,
  killSignal: 'SIGKILL',
  maxBuffer: 4 * 1024 * 1024,
  windowsHide: true,
};

/**
 * Ends a finished CLI that a leaked socket or child would keep alive. The timer does not hold the
 * process open itself, so a clean exit is never delayed.
 */
export function exitAfterWork(graceMs = 5_000) {
  setTimeout(() => {
    process.stderr.write('Work finished, but an open handle kept the process alive; exiting\n');
    process.exit();
  }, graceMs).unref();
}

/**
 * Force-stops a child that this process spawned, with its descendants. On macOS and Linux the
 * child must have been spawned with `detached: true` so that it leads its own process group.
 */
export async function killProcessTree(rootPid) {
  if (process.platform === 'win32') {
    await promisify(execFile)('taskkill', ['/PID', String(rootPid), '/T', '/F'], COMMAND_OPTIONS);
    return;
  }
  const owned = [rootPid];
  const groups = new Set([rootPid]);
  let cleanupError;
  try {
    // A descendant can lead its own group (Playwright detaches its web server), so the root
    // process group is not enough.
    const { stdout } = await promisify(execFile)(
      'ps',
      ['-A', '-o', 'pid=,ppid=,pgid='],
      COMMAND_OPTIONS
    );
    const rows = stdout
      .trim()
      .split('\n')
      .map((row) => row.trim().split(/\s+/).map(Number));
    for (const parent of owned) {
      for (const [pid, ppid] of rows) {
        if (ppid === parent) owned.push(pid);
      }
    }
    for (const [pid, , pgid] of rows) {
      if (owned.includes(pid) && owned.includes(pgid)) groups.add(pgid);
    }
  } catch (discoveryError) {
    cleanupError = discoveryError;
  }
  for (const pid of [...owned.toReversed(), ...[...groups].toReversed().map((group) => -group)]) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch (killError) {
      if (killError.code !== 'ESRCH') cleanupError ??= killError;
    }
  }
  if (cleanupError) throw cleanupError;
}
