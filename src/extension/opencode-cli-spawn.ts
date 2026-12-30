import type { ChildProcess, SpawnOptions } from 'child_process';
import { existsSync } from 'fs';
import { win32 } from 'path';
import { spawn as crossSpawn } from 'cross-spawn';

// cross-spawn 8 rejects Windows commands it cannot pass safely through cmd.exe, for example a
// path containing ^ or %, with the same code Node.js uses for invalid spawn values. Argument
// rejections start with "Arguments" and Node.js's own start with "The argument", so only these
// describe the executable path.
const WINDOWS_COMMAND_REJECTION = /^The command\b.*\bon Windows\b/;

/** Replaces cross-spawn's Windows executable-path rejection with the setting that fixes it. */
export function describeWindowsCommandRejection(err: Error, command: string): Error | null {
  const code = 'code' in err ? err.code : undefined;
  if (code !== 'ERR_INVALID_ARG_VALUE' || !WINDOWS_COMMAND_REJECTION.test(err.message)) return null;
  const reason = err.message.replace(/\.$/, '');
  return new Error(
    `Cannot start OpenCode from ${command}: ${reason}. Set varro.server.command in user or remote settings to the full path of an OpenCode executable whose path has no ^, %, double quotes, line breaks, or trailing dot or space.`,
    { cause: err }
  );
}

/** Spawns the OpenCode CLI through cross-spawn, keeping Windows path rejections actionable. */
export function spawnOpenCodeCli(
  command: string,
  args: readonly string[],
  options: SpawnOptions
): ChildProcess {
  return explainRejection(command, () => crossSpawn(command, args, options));
}

function explainRejection(command: string, spawn: () => ChildProcess): ChildProcess {
  try {
    return spawn();
  } catch (err) {
    if (err instanceof Error) throw describeWindowsCommandRejection(err, command) ?? err;
    throw err;
  }
}

/**
 * Spawns the OpenCode server so that it outlives this extension host.
 *
 * Node.js puts direct Windows children in a job that ends with their parent, so reloading the window
 * killed an `.exe` server and its running chats. Children of that child are not in the job. Starting
 * the server through a hidden cmd.exe, as already happens for `.cmd` shims, keeps it running.
 * `detached` is not an option: it leaves the server without a console, so every console program it
 * starts opens a visible window.
 */
export function spawnOpenCodeServer(
  command: string,
  args: readonly string[],
  options: SpawnOptions
): ChildProcess {
  const cwd = options.cwd?.toString() ?? '';
  if (
    process.platform !== 'win32' ||
    !win32.isAbsolute(command) ||
    !/\.exe$/i.test(command) ||
    // Node.js reports a missing file as ENOENT, but cmd.exe only prints a localized message.
    !existsSync(command) ||
    // cross-spawn rejects these paths with a clear error, and cmd.exe would misread them.
    /["%^\r\n]/.test(command) ||
    // cmd.exe cannot use a UNC working directory.
    /^[\\/]{2}/.test(cwd) ||
    !args.every((arg) => /^[\w.-]+$/.test(arg))
  ) {
    return spawnOpenCodeCli(command, args, options);
  }
  const line = `""${command}" ${args.join(' ')}"`;
  return explainRejection(command, () =>
    crossSpawn(
      process.env.comspec || 'cmd.exe',
      ['/d', '/q', '/e:on', '/v:off', '/s', '/c', line],
      { ...options, windowsVerbatimArguments: true }
    )
  );
}
