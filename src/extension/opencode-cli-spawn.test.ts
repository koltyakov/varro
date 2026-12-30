/* oxlint-disable anti-slop/no-module-mocking -- cross-spawn is replaced to inject its Windows validation errors on every platform; the Windows case delegates to the real module. */
import { spawn as nodeSpawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CrossSpawn from 'cross-spawn';
import {
  describeWindowsCommandRejection,
  spawnOpenCodeCli,
  spawnOpenCodeServer,
} from './opencode-cli-spawn';

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('cross-spawn', () => ({ spawn: mocks.spawn }));

const COMMAND = 'C:\\Users\\100%\\AppData\\Roaming\\npm\\opencode.cmd';

/** Builds an error shaped like the ones cross-spawn 8 throws from its Windows validation. */
function invalidValueError(message: string): TypeError {
  return Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_VALUE' });
}

describe('describeWindowsCommandRejection', () => {
  it.each([
    'The command and the file it resolves to cannot contain ^ or % on Windows',
    'The command cannot contain double quotes on Windows, pass its path without quotes',
    'The command cannot contain line breaks on Windows',
    'The command cannot end with a dot or whitespace on Windows',
  ])('points %s at varro.server.command', (reason) => {
    const original = invalidValueError(reason);

    const mapped = describeWindowsCommandRejection(original, COMMAND);

    expect(mapped?.message).toBe(
      `Cannot start OpenCode from ${COMMAND}: ${reason}. Set varro.server.command in user or remote settings to the full path of an OpenCode executable whose path has no ^, %, double quotes, line breaks, or trailing dot or space.`
    );
    expect(mapped?.cause).toBe(original);
  });

  it('leaves argument and other invalid-value errors unchanged', () => {
    expect(
      describeWindowsCommandRejection(
        invalidValueError('Arguments cannot contain line breaks when executed through cmd.exe'),
        COMMAND
      )
    ).toBeNull();
    expect(
      describeWindowsCommandRejection(
        invalidValueError("The argument 'args[0]' must be a string without null bytes."),
        COMMAND
      )
    ).toBeNull();
  });

  it('requires the cross-spawn error code', () => {
    expect(
      describeWindowsCommandRejection(
        new TypeError('The command cannot contain line breaks on Windows'),
        COMMAND
      )
    ).toBeNull();
  });
});

describe('spawnOpenCodeCli', () => {
  afterEach(() => {
    mocks.spawn.mockReset();
  });

  it('returns the cross-spawn child for a valid command', () => {
    // SAFETY: The wrapper only returns the child; no ChildProcess member is read.
    const child = {} as ChildProcess;
    mocks.spawn.mockReturnValue(child);

    expect(spawnOpenCodeCli('opencode', ['--version'], { windowsHide: true })).toBe(child);
    expect(mocks.spawn).toHaveBeenCalledWith('opencode', ['--version'], { windowsHide: true });
  });

  it('rethrows a Windows path rejection with the varro.server.command guidance', () => {
    mocks.spawn.mockImplementation(() => {
      throw invalidValueError(
        'The command and the file it resolves to cannot contain ^ or % on Windows'
      );
    });

    expect(() => spawnOpenCodeCli(COMMAND, ['serve'], {})).toThrow(
      `Cannot start OpenCode from ${COMMAND}: The command and the file it resolves to cannot contain ^ or % on Windows. Set varro.server.command`
    );
  });

  it('rethrows unrelated spawn errors unchanged', () => {
    const original = invalidValueError(
      'Arguments cannot contain line breaks when executed through cmd.exe'
    );
    mocks.spawn.mockImplementation(() => {
      throw original;
    });

    expect(() => spawnOpenCodeCli(COMMAND, ['run', 'a\nb'], {})).toThrow(original);
  });

  it.runIf(process.platform === 'win32')(
    'maps the real cross-spawn rejection for a shim under a % directory',
    async () => {
      const actual = await vi.importActual<typeof CrossSpawn>('cross-spawn');
      mocks.spawn.mockImplementation(actual.spawn);
      const root = await mkdtemp(join(tmpdir(), 'varro-cli-spawn-'));
      try {
        const directory = join(root, 'OpenCode 100%');
        await mkdir(directory);
        const launcher = join(directory, 'opencode.cmd');
        await writeFile(launcher, '@exit /b 0\r\n');

        expect(() => spawnOpenCodeCli(launcher, ['--version'], { windowsHide: true })).toThrow(
          `Cannot start OpenCode from ${launcher}: The command and the file it resolves to cannot contain ^ or % on Windows. Set varro.server.command`
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  );
});

describe('spawnOpenCodeServer', () => {
  const platform = process.platform;
  const ARGS = ['serve', '--service', '--port', '4096'];
  let root: string;
  let executable: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'varro server spawn-'));
    executable = join(root, 'opencode.exe');
    await writeFile(executable, '');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    vi.unstubAllEnvs();
    mocks.spawn.mockReset();
  });

  it('keeps a Windows executable out of the extension host job through a hidden cmd.exe', () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.stubEnv('comspec', 'C:\\Windows\\System32\\cmd.exe');

    spawnOpenCodeServer(executable, ARGS, { cwd: 'C:\\repo', windowsHide: true, detached: false });

    expect(mocks.spawn).toHaveBeenCalledWith(
      'C:\\Windows\\System32\\cmd.exe',
      ['/d', '/q', '/e:on', '/v:off', '/s', '/c', `""${executable}" serve --service --port 4096"`],
      { cwd: 'C:\\repo', windowsHide: true, detached: false, windowsVerbatimArguments: true }
    );
  });

  it.each([
    ['a POSIX host', 'linux', '/usr/bin/opencode', '/repo'],
    ['a .cmd shim that already runs in cmd.exe', 'win32', 'C:\\npm\\opencode.cmd', 'C:\\repo'],
    ['an unresolved command', 'win32', 'opencode.exe', 'C:\\repo'],
    ['a path cmd.exe would expand', 'win32', 'C:\\100%\\opencode.exe', 'C:\\repo'],
    ['a missing executable', 'win32', 'C:\\missing\\opencode.exe', 'C:\\repo'],
  ])('spawns directly for %s', (_case, value, command, cwd) => {
    Object.defineProperty(process, 'platform', { value, configurable: true });

    spawnOpenCodeServer(command, ARGS, { cwd });

    expect(mocks.spawn).toHaveBeenCalledWith(command, ARGS, { cwd });
  });

  it.each([
    ['a share root', '\\\\server\\share'],
    ['a project folder', '\\\\server\\share\\team project'],
    ['forward slashes', '//server/share/project'],
    ['a WSL folder', '\\\\wsl.localhost\\Ubuntu\\home\\dev\\project'],
    ['an extended network path', '\\\\?\\UNC\\server\\share\\project'],
  ])('keeps %s as the working directory, which cmd.exe cannot use', (_case, cwd) => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });

    spawnOpenCodeServer(executable, ARGS, { cwd });

    expect(mocks.spawn).toHaveBeenCalledWith(executable, ARGS, { cwd });
  });

  it.each(['P:\\project', 'C:\\server\\share', 'C:/repo'])(
    'uses the hidden cmd.exe for the drive path %s',
    (cwd) => {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      vi.stubEnv('comspec', 'C:\\Windows\\System32\\cmd.exe');

      spawnOpenCodeServer(executable, ARGS, { cwd });

      expect(mocks.spawn).toHaveBeenCalledWith(
        'C:\\Windows\\System32\\cmd.exe',
        expect.any(Array),
        { cwd, windowsVerbatimArguments: true }
      );
    }
  );

  it('names the OpenCode executable when Windows rejects the launch', () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    mocks.spawn.mockImplementation(() => {
      throw invalidValueError('The command cannot contain line breaks on Windows');
    });

    expect(() => spawnOpenCodeServer(executable, ARGS, {})).toThrow(
      `Cannot start OpenCode from ${executable}: The command cannot contain line breaks on Windows`
    );
  });

  it.runIf(platform === 'win32')(
    'starts a process that outlives its host',
    async () => {
      let server: number | undefined;
      try {
        const pidFile = join(root, 'pid');
        await writeFile(
          join(root, 'serve'),
          `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`
        );
        spawnOpenCodeServer(process.execPath, ['serve'], { windowsHide: true });
        const [command, args, options] = mocks.spawn.mock.calls[0]!;
        const launch = JSON.stringify([command, args, { ...options, cwd: root, stdio: 'ignore' }]);
        const host = nodeSpawn(
          process.execPath,
          ['-e', `require('child_process').spawn(...${launch}); setTimeout(() => {}, 30000);`],
          { stdio: 'ignore', windowsHide: true }
        );
        await vi.waitFor(async () => {
          server = Number(await readFile(pidFile, 'utf-8'));
          expect(server).toBeGreaterThan(0);
        }, 10_000);

        const exited = new Promise((resolve) => host.once('exit', resolve));
        host.kill('SIGKILL');
        await exited;
        await new Promise((resolve) => setTimeout(resolve, 1_000));

        expect(() => process.kill(server!, 0)).not.toThrow();
      } finally {
        if (server) process.kill(server);
      }
    },
    20_000
  );
});
