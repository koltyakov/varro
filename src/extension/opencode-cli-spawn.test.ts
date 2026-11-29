/* oxlint-disable anti-slop/no-module-mocking -- cross-spawn is replaced to inject its Windows validation errors on every platform; the Windows case delegates to the real module. */
import type { ChildProcess } from 'child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as CrossSpawn from 'cross-spawn';
import { describeWindowsCommandRejection, spawnOpenCodeCli } from './opencode-cli-spawn';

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
