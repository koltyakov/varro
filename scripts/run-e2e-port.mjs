import { execFile } from 'node:child_process';
import { readlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);

async function output(command, args) {
  const { stdout } = await execute(command, args, { timeout: 3000, windowsHide: true });
  return stdout;
}

async function listeners(port) {
  if (process.platform === 'win32') {
    const text = await output('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      // Query TCP listeners (State 2) directly. Loading NetTCPIP can exhaust the diagnostic timeout.
      `Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetTCPConnection -Filter 'LocalPort=${String(port)} AND State=2' | ForEach-Object { Get-CimInstance Win32_Process -Filter "ProcessId=$($_.OwningProcess)" } | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress`,
    ]);
    return [JSON.parse(text)].flat().map((row) => [row.ProcessId, row.CommandLine]);
  }
  let pids;
  try {
    const text = await output('lsof', ['-nP', `-iTCP:${String(port)}`, '-sTCP:LISTEN', '-Fp']);
    pids = [...text.matchAll(/^p(\d+)$/gm)].map((match) => match[1]);
  } catch (error) {
    if (process.platform !== 'linux' || error.code !== 'ENOENT') throw error;
    const text = await output('ss', ['-Hltpn', `sport = :${String(port)}`]);
    pids = [...text.matchAll(/pid=(\d+)/g)].map((match) => match[1]);
  }
  if (!pids.length) return [];
  const text = await output('ps', ['-ww', '-p', pids.join(','), '-o', 'pid=,command=']);
  return [...text.matchAll(/^\s*(\d+)\s+(.+)$/gm)].map((match) => [Number(match[1]), match[2]]);
}

// This is diagnostic only. A server already listening before launch is never ours to stop.
export async function checkoutVite(checkout, port) {
  try {
    for (const [pid, command] of await listeners(port)) {
      if (!/(?:^|[\\/\s"])vite(?:\.js)?(?:["\s]|$)/i.test(command)) continue;
      if (process.platform === 'win32') {
        const prefix = `${path.resolve(checkout)}\\node_modules\\`.toLowerCase();
        if (command.replaceAll('/', '\\').toLowerCase().includes(prefix)) return pid;
      } else {
        const cwd =
          process.platform === 'linux'
            ? await readlink(`/proc/${String(pid)}/cwd`)
            : /^n(.+)$/m.exec(
                await output('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'])
              )?.[1];
        if (cwd && path.resolve(cwd) === path.resolve(checkout)) return pid;
      }
    }
  } catch {
    // Listener exited or this account cannot inspect it. Keep the generic port warning.
  }
  return undefined;
}
