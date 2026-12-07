import { runProcess } from './process-inspection';

export type ProcessTreeEntry = {
  pid: number;
  ppid: number;
  /** The `ps` state code, such as `S` (sleeping), `R` (running), or `D` (uninterruptible wait). */
  state: string;
  /** How long the process has existed. */
  ageMs: number;
  cpuMs: number;
  command: string;
};

export type ProcessTreeSample = {
  processes: ProcessTreeEntry[];
  /** Total CPU time the sampled tree has consumed. */
  cpuMs: number;
};

const MAX_TREE_PROCESSES = 64;
const MAX_ANCESTRY_DEPTH = 32;
const MAX_COMMAND_CHARS = 300;

/**
 * Samples a background shell's local process tree. Returns null unless the shell provably
 * descends from the local OpenCode server, so a remote or containerized PID is never read from
 * an unrelated local process. A tree too large to sample completely is also unavailable.
 */
export async function sampleBackgroundProcessTree(
  rootPid: number,
  serverPid: number | null,
  run: typeof runProcess = runProcess
): Promise<ProcessTreeSample | null> {
  if (
    process.platform === 'win32' ||
    !isPid(rootPid) ||
    serverPid === null ||
    !isPid(serverPid) ||
    serverPid <= 1 ||
    rootPid === serverPid
  )
    return null;
  const table = await run('ps', ['-e', '-o', 'pid=,ppid=']);
  if (table.code !== 0) return null;
  const parents = new Map<number, number>();
  const children = new Map<number, number[]>();
  for (const line of table.stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    parents.set(pid, ppid);
    const siblings = children.get(ppid);
    if (siblings) siblings.push(pid);
    else children.set(ppid, [pid]);
  }
  if (!descendsFrom(rootPid, serverPid, parents)) return null;
  const pids = [rootPid];
  for (let index = 0; index < pids.length; index++) {
    for (const child of children.get(pids[index]!) ?? []) {
      if (pids.length >= MAX_TREE_PROCESSES) return null;
      pids.push(child);
    }
  }
  const details = await run('ps', [
    '-ww',
    '-p',
    pids.join(','),
    '-o',
    'pid=,ppid=,stat=,etime=,time=,args=',
  ]);
  if (details.code !== 0) return null;
  const processes: ProcessTreeEntry[] = [];
  for (const line of details.stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const ageMs = parsePsDuration(match[4]!);
    const cpuMs = parsePsDuration(match[5]!);
    if (ageMs === null || cpuMs === null) return null;
    processes.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      state: match[3]!,
      ageMs,
      cpuMs,
      command: match[6]!.trim().slice(0, MAX_COMMAND_CHARS),
    });
  }
  if (!processes.some((entry) => entry.pid === rootPid)) return null;
  return { processes, cpuMs: processes.reduce((total, entry) => total + entry.cpuMs, 0) };
}

/**
 * Parses `ps` durations: CPU `time` (`M:SS.ss` on macOS, `[D-]HH:MM:SS` on Linux) and elapsed
 * `etime` (`[[DD-]HH:]MM:SS` on both).
 */
export function parsePsDuration(value: string): number | null {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:[.,]\d+)?)$/.exec(value.trim());
  if (!match) return null;
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const minutes = Number(match[3]);
  const seconds = Number(match[4]!.replace(',', '.'));
  return Math.round((((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000);
}

function descendsFrom(pid: number, ancestor: number, parents: ReadonlyMap<number, number>) {
  let current: number | undefined = pid;
  for (let depth = 0; depth < MAX_ANCESTRY_DEPTH && current !== undefined; depth++) {
    if (current === ancestor) return true;
    if (current <= 1) return false;
    current = parents.get(current);
  }
  return false;
}

function isPid(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}
