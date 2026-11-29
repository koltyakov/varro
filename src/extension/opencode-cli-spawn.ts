import type { ChildProcess, SpawnOptions } from 'child_process';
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
  try {
    return crossSpawn(command, args, options);
  } catch (err) {
    if (err instanceof Error) throw describeWindowsCommandRejection(err, command) ?? err;
    throw err;
  }
}
