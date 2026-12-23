import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { spawn as crossSpawn } from 'cross-spawn';

/** Writes an `opencode.cmd` shim that prints its arguments as JSON. */
async function writeLauncher(directory) {
  await mkdir(directory);
  const runner = path.join(directory, 'runner.cjs');
  const launcher = path.join(directory, 'opencode.cmd');
  await writeFile(runner, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
  await writeFile(launcher, `@"${process.execPath}" "%~dp0runner.cjs" %*\r\n`);
  return launcher;
}

test(
  'cross-spawn preserves Windows cmd paths and arguments with metacharacters',
  { skip: process.platform !== 'win32' },
  async (context) => {
    const root = await mkdtemp(path.join(tmpdir(), 'varro-cross-spawn-'));
    context.after(() => rm(root, { recursive: true, force: true }));
    // cross-spawn 8 rejects ^ and % in batch file paths; the rejected-path test below covers them.
    const launcher = await writeLauncher(path.join(root, 'OpenCode !&()'));

    const expected = ['serve', '--label', 'hello & %VARRO_LITERAL% !^()', 'trailing\\'];
    const output = await new Promise((resolve, reject) => {
      const child = crossSpawn(launcher, expected, {
        env: { ...process.env, VARRO_LITERAL: 'expanded' },
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (data) => {
        stdout += String(data);
      });
      child.stderr?.on('data', (data) => {
        stderr += String(data);
      });
      child.once('error', reject);
      child.once('close', (code) => {
        if (code === 0) resolve(stdout);
        else reject(new Error(stderr || `cross-spawn fixture exited with code ${String(code)}`));
      });
    });

    assert.deepEqual(JSON.parse(output), expected);
  }
);

test(
  'cross-spawn rejects Windows cmd paths containing ^ or % before spawning',
  { skip: process.platform !== 'win32' },
  async (context) => {
    const root = await mkdtemp(path.join(tmpdir(), 'varro-cross-spawn-'));
    context.after(() => rm(root, { recursive: true, force: true }));
    const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ?? 'Path';
    const rejection = {
      code: 'ERR_INVALID_ARG_VALUE',
      message: 'The command and the file it resolves to cannot contain ^ or % on Windows',
    };

    for (const name of ['OpenCode %VARRO_LITERAL%', 'OpenCode ^caret']) {
      const directory = path.join(root, name);
      const launcher = await writeLauncher(directory);

      // A configured absolute path is rejected directly.
      assert.throws(() => crossSpawn(launcher, ['--version'], { windowsHide: true }), rejection);

      // A bare command is rejected once PATH resolves it to the same shim.
      assert.throws(
        () =>
          crossSpawn('opencode', ['--version'], {
            cwd: root,
            env: {
              ...process.env,
              [pathKey]: `${directory}${path.delimiter}${process.env[pathKey] ?? ''}`,
            },
            windowsHide: true,
          }),
        rejection
      );
    }
  }
);
