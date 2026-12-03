import { spawn } from 'child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeServerCrash, ServerCrashOutput } from './server-crash';

function outputOf(...chunks: string[]) {
  const output = new ServerCrashOutput();
  for (const chunk of chunks) output.write(Buffer.from(chunk));
  return output;
}

describe('ServerCrashOutput', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('prefers the error line over the notes and stack frames printed after it', () => {
    expect(
      outputOf(
        'loading config\npanic(main thread): Segmentation fault at address 0x0\n',
        'oh no: Bun has crashed. This indicates a bug in Bun, not your code.\n'
      ).lastError()
    ).toBe('panic(main thread): Segmentation fault at address 0x0');
    expect(
      outputOf('TypeError: x is undefined\n    at run (/app/index.js:1:2)\n').lastError()
    ).toBe('TypeError: x is undefined');
  });

  it('falls back to the last line and joins a line split across chunks', () => {
    expect(outputOf('first\nlast wo', 'rds').lastError()).toBe('last words');
    expect(outputOf('\u001b[31mError: red\u001b[0m\n').lastError()).toBe('Error: red');
    expect(new ServerCrashOutput().lastError()).toBeUndefined();
  });

  it('redacts credentials', () => {
    const text = outputOf('server password hunter2\nError: request failed token=abc123\n');
    expect(text.lastError()).toBe('Error: request failed token=[redacted]');
    expect(outputOf('server password hunter2\n').lastError()).toBeUndefined();
  });

  it('ignores output from long before the exit', () => {
    vi.useFakeTimers();
    const output = outputOf('Error: an old recovered failure\n');
    vi.advanceTimersByTime(60_000);
    expect(output.lastError()).toBeUndefined();
  });

  it('keeps only the end of a large output', () => {
    const output = new ServerCrashOutput();
    output.write(Buffer.from('Error: early\n'));
    for (let index = 0; index < 50; index += 1) output.write(Buffer.alloc(64 * 1024, 'x\n'));
    output.write(Buffer.from('fatal: final\n'));
    expect(output.lastError()).toBe('fatal: final');
  });

  it('reads a real process that writes its reason right before it exits', async () => {
    const output = new ServerCrashOutput();
    const proc = spawn(process.execPath, [
      '-e',
      'process.stderr.write("fatal: database is locked\\n", () => process.exit(7))',
    ]);
    proc.stderr.on('data', output.write);
    const code = await new Promise<number | null>((resolve) => {
      proc.once('exit', (exitCode) => {
        // The process manager detaches its listeners as soon as the process exits.
        proc.stderr.off('data', output.write);
        void output.drainAfterExit(proc).then(() => resolve(exitCode));
      });
    });
    expect(describeServerCrash(code, null, output.lastError())).toBe(
      'OpenCode server stopped unexpectedly (code 7): fatal: database is locked.'
    );
  });
});

describe('describeServerCrash', () => {
  it('names the signal, the code, or neither', () => {
    expect(describeServerCrash(null, 'SIGKILL')).toBe(
      'OpenCode server stopped unexpectedly (SIGKILL).'
    );
    expect(describeServerCrash(1, null)).toBe('OpenCode server stopped unexpectedly (code 1).');
    expect(describeServerCrash(null, null)).toBe('OpenCode server stopped unexpectedly.');
  });
});
