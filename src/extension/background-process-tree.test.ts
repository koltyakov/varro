import { describe, expect, it, vi } from 'vitest';
import { parsePsDuration, sampleBackgroundProcessTree } from './background-process-tree';

/* oxlint-disable anti-slop/no-module-mocking -- Process inspection imports the VS Code output channel logger. */
vi.mock('./logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

type Run = NonNullable<Parameters<typeof sampleBackgroundProcessTree>[2]>;

function processTable(table: string, details: string): ReturnType<typeof vi.fn<Run>> {
  return vi.fn<Run>(async (_command, args) => ({
    stdout: args.includes('pid=,ppid=') ? table : details,
    stderr: '',
    code: 0,
  }));
}

const TABLE = [
  '    1     0',
  '  500     1',
  '  600   500',
  '  700   600',
  '  701   700',
  '  900     1',
].join('\n');

describe.skipIf(process.platform === 'win32')('background process tree sampling', () => {
  it('samples the shell and its descendants under the verified server', async () => {
    const run = processTable(
      TABLE,
      [
        '  700   600 S    04:44:13    0:00.00 /bin/zsh -c make test',
        '  701   700 S+      12:34    0:00.03 gofmt',
      ].join('\n')
    );
    expect(await sampleBackgroundProcessTree(700, 500, run)).toEqual({
      cpuMs: 30,
      processes: [
        {
          pid: 700,
          ppid: 600,
          state: 'S',
          ageMs: 17_053_000,
          cpuMs: 0,
          command: '/bin/zsh -c make test',
        },
        { pid: 701, ppid: 700, state: 'S+', ageMs: 754_000, cpuMs: 30, command: 'gofmt' },
      ],
    });
    expect(run).toHaveBeenLastCalledWith('ps', [
      '-ww',
      '-p',
      '700,701',
      '-o',
      'pid=,ppid=,stat=,etime=,time=,args=',
    ]);
  });

  it.each([
    ['an unrelated process', 900, 500],
    ['an unknown server', 700, null],
    ['the init process as server', 700, 1],
  ])('refuses %s', async (_name, pid, serverPid) => {
    const run = processTable(TABLE, '  700   600 S 10:00 0:00.00 zsh');
    expect(await sampleBackgroundProcessTree(pid, serverPid, run)).toBeNull();
  });

  it('treats a tree too large to sample completely as unavailable', async () => {
    const children = Array.from({ length: 70 }, (_, index) => `  ${1000 + index}   700`);
    const run = processTable([TABLE, ...children].join('\n'), '');
    expect(await sampleBackgroundProcessTree(700, 500, run)).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a failed listing', { stdout: '', stderr: 'denied', code: 1 }],
    ['a missing shell row', { stdout: '  701   700 S 10:00 0:00.03 gofmt', stderr: '', code: 0 }],
    ['an unreadable CPU time', { stdout: '  700   600 S 10:00 soon zsh', stderr: '', code: 0 }],
    ['an unreadable age', { stdout: '  700   600 S later 0:00.00 zsh', stderr: '', code: 0 }],
  ])('returns null after %s', async (_name, details) => {
    const run = vi.fn<Run>(async (_command, args) =>
      args.includes('pid=,ppid=') ? { stdout: TABLE, stderr: '', code: 0 } : details
    );
    expect(await sampleBackgroundProcessTree(700, 500, run)).toBeNull();
  });
});

describe('ps duration parsing', () => {
  it.each([
    ['0:00.03', 30],
    ['113:37.07', 6_817_070],
    ['00:00:03', 3_000],
    ['12:34', 754_000],
    ['04:44:13', 17_053_000],
    ['1-02:03:04', 93_784_000],
    ['0:01,50', 1_500],
    ['soon', null],
    ['1:2:3:4', null],
  ])('parses %s', (value, expected) => {
    expect(parsePsDuration(value)).toBe(expected);
  });
});
