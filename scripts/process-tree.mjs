import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

// Resolve execFile per call so tests can replace it after this module loads.
const execute = (command, args, options) => promisify(execFile)(command, args, options);
const windows = process.platform === 'win32';
// Linux ps truncates both boot time and time since boot to whole seconds for lstart.
// Only widen the candidate window; ownership still requires the inherited marker.
const START_TIME_TOLERANCE_MS = process.platform === 'linux' ? 2_000 : 1_000;
/** @typedef {{pid: number, ppid: number, group?: number, start: number, command: string, zombie?: boolean}} ProcessInfo */
export const SAMPLE_MS = 3_000;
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

/** @returns {Promise<ProcessInfo[]>} */
async function inventory() {
  if (windows) {
    const { stdout } = await execute(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | Where-Object CreationDate | Select-Object ProcessId,ParentProcessId,Name,@{n='Start';e={([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}} | ConvertTo-Json -Compress",
      ],
      // PowerShell startup and CIM can exceed 5 seconds on a busy Windows host.
      { ...COMMAND_OPTIONS, timeout: 15_000 }
    );
    return JSON.parse(stdout).map((row) => ({
      pid: row.ProcessId,
      ppid: row.ParentProcessId,
      start: row.Start,
      command: row.Name,
    }));
  }
  const { stdout } = await execute(
    'ps',
    ['-Aww', '-o', 'pid=,ppid=,pgid=,uid=,stat=,lstart=,comm='],
    {
      ...COMMAND_OPTIONS,
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    }
  );
  const uid = process.getuid();
  return stdout.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+((?:\S+\s+){4}\S+)\s*(.*)$/.exec(
      line
    );
    if (!match || Number(match[4]) !== uid) return [];
    return [
      {
        pid: Number(match[1]),
        ppid: Number(match[2]),
        group: Number(match[3]),
        zombie: match[5].startsWith('Z'),
        start: Date.parse(`${match[6]} UTC`),
        command: match[7],
      },
    ];
  });
}

export async function processSnapshot() {
  const rows = await inventory();
  if (
    !rows.some((row) => row.pid === process.pid) ||
    rows.some((row) => !Number.isFinite(row.start))
  ) {
    throw new Error('Process inventory unavailable');
  }
  return rows;
}

// A short-lived parent can detach a server and exit entirely between ticks. Only inspect
// newly orphaned candidates at shutdown. Never include environment output in diagnostics.
async function markedOrphans(rows, marker) {
  if (!rows.length) return [];
  const args = [
    process.platform === 'darwin' ? '-Eww' : 'eww',
    '-p',
    rows.map((row) => row.pid).join(','),
    '-o',
    'pid=,command=',
  ];
  try {
    const { stdout } = await execute('ps', args, COMMAND_OPTIONS);
    const marked = new Set(
      stdout
        .split('\n')
        .filter((line) => line.split(/\s+/).includes(`${marker}=1`))
        .map((line) => Number.parseInt(line, 10))
    );
    return rows.filter((row) => marked.has(row.pid));
  } catch (error) {
    if (error.code === 1 && !error.stderr) return []; // All candidates exited.
    // oxlint-disable-next-line preserve-caught-error -- execFile errors carry private environment output.
    throw new Error('Could not verify orphan ownership', { cause: error.code });
  }
}

function sameProcess(a, b) {
  return a && b && a.pid === b.pid && a.start === b.start && a.group === b.group;
}

export class SurvivorError extends Error {}

// Use a distinct key for each nested supervisor so grandchildren inherit both markers.
export function processMarker() {
  return `VARRO_RUN_${randomUUID().replaceAll('-', '')}`;
}

export class ProcessTree {
  owned = new Map();

  /**
   * @param {number} pid
   * @param {{ snapshot?: typeof processSnapshot, signal?: (pid: number) => void, marker?: string, startedAt?: number }} options
   */
  constructor(pid, { snapshot = processSnapshot, signal, marker, startedAt } = {}) {
    this.pid = pid;
    this.snapshot = snapshot;
    this.signal = signal;
    this.marker = marker;
    this.startedAt = startedAt;
  }

  async sample(findOrphans = false) {
    const rows = await this.snapshot();
    const byPid = new Map(rows.map((row) => [row.pid, row]));
    const root = byPid.get(this.pid);
    if (
      !this.owned.has(this.pid) &&
      root?.ppid === process.pid &&
      (windows || root.group === this.pid)
    ) {
      this.owned.set(this.pid, root);
    }
    if (findOrphans && this.marker && !windows) {
      const candidates = rows.filter(
        (row) =>
          row.ppid === 1 &&
          !row.zombie &&
          !this.owned.has(row.pid) &&
          row.start >= this.startedAt - START_TIME_TOLERANCE_MS
      );
      for (const row of await markedOrphans(candidates, this.marker)) this.owned.set(row.pid, row);
    }

    const children = new Map();
    for (const row of rows) {
      if (row.pid <= 1 || row.pid === process.pid || this.owned.has(row.pid)) continue;
      if (!children.has(row.ppid)) children.set(row.ppid, []);
      children.get(row.ppid).push(row);
    }
    // Windows retains the creator PID after exit. Exclude older processes whose original
    // creator happened to have the same PID as our child.
    const parents = [...this.owned.values()].filter((row) => sameProcess(row, byPid.get(row.pid)));
    if (windows && !root && this.startedAt) parents.push({ pid: this.pid, start: this.startedAt });
    for (const parent of parents) {
      for (const child of children.get(parent.pid) ?? []) {
        if (child.start < parent.start) continue;
        this.owned.set(child.pid, child);
        parents.push(child);
      }
    }
  }

  async terminate(targets, errors, signal) {
    if (windows && !signal) {
      // /T can follow stale parent PIDs. Supply the verified descendants explicitly.
      const args = targets.flatMap(({ pid }) => ['/PID', String(pid)]);
      try {
        await execute('taskkill.exe', [...args, '/F'], COMMAND_OPTIONS);
      } catch (error) {
        for (const row of targets) errors.set(row.pid, `taskkill: ${String(error.code)}`);
      }
    } else {
      for (const row of targets) {
        try {
          (signal ?? process.kill)(row.pid, 'SIGKILL');
        } catch (error) {
          errors.set(row.pid, error.message);
        }
      }
    }
  }

  async stop(signal = this.signal) {
    const errors = new Map();
    await this.sample(true);
    // Recheck identity after discovery. Signal individual processes, never an unverified
    // group (including after a group leader has exited).
    const targets = await this.remaining();
    if (!targets.length) return;
    await this.terminate(targets, errors, signal);
    await delay(100);
    // A worker may have forked between discovery and shutdown.
    const known = this.owned.size;
    await this.sample(true);
    if (this.owned.size > known) {
      const attempted = new Set(targets.map((row) => row.pid));
      const late = (await this.remaining()).filter((row) => !attempted.has(row.pid));
      if (late.length) await this.terminate(late, errors, signal);
    }
    let survivors = await this.remaining();
    if (!survivors.length) return;
    await delay(400);
    survivors = await this.remaining();
    if (survivors.length) {
      throw new SurvivorError(
        survivors
          .map(
            ({ pid, command }) =>
              `PID ${String(pid)} ${command} still running${errors.has(pid) ? ` (${errors.get(pid)})` : ''}`
          )
          .join('; ')
      );
    }
  }

  async remaining() {
    return (await this.snapshot()).filter(
      (row) => !row.zombie && sameProcess(this.owned.get(row.pid), row)
    );
  }
}

export async function killProcessTree(rootPid) {
  await new ProcessTree(rootPid).stop();
}
