/* oxlint-disable anti-slop/no-module-mocking -- OS account inspection is tested without invoking real process commands. */
import { EventEmitter } from 'events';
import { createServer } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { spawnMock, nativeReadMock, nativePrepareMock, nativeListenersMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  nativeReadMock: vi.fn(),
  nativePrepareMock: vi.fn(),
  nativeListenersMock: vi.fn(),
}));
vi.mock('child_process', () => ({ spawn: spawnMock, default: { spawn: spawnMock } }));
vi.mock('./windows-process-inspector', () => ({
  WindowsProcessInspector: class {
    read = nativeReadMock;
    prepare = nativePrepareMock;
    readListeners = nativeListenersMock;
  },
}));
vi.mock('./logger', () => ({ logger: { warn: vi.fn() } }));
import { isString } from '../shared/type-utils';
import { logger } from './logger';
import { ProcessInspectionTimeoutError, ServerNotListeningError } from './process-inspection-error';
import {
  findListeningPids,
  inspectLocalServerAccount,
  inspectWindowsManagedListener,
  prepareProcessInspection,
  readWindowsProcessIdentity,
} from './process-inspection';

const originalPlatform = process.platform;
const originalGeteuid = Object.getOwnPropertyDescriptor(process, 'geteuid');
const hostUid = 1000;
const listenerPid = 1_072_000_000 + process.pid;

beforeEach(() => {
  nativeReadMock.mockRejectedValue(new Error('Native inspection unavailable'));
  nativeListenersMock
    .mockReset()
    .mockRejectedValue(new Error('Native listener inspection unavailable'));
  nativePrepareMock.mockReset().mockResolvedValue(undefined);
});

function mockCommands(
  platform: NodeJS.Platform,
  foreign = false,
  ambiguous = false,
  denied = false
) {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  Object.defineProperty(process, 'geteuid', { value: () => hostUid, configurable: true });
  spawnMock.mockImplementation((command: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(),
    });
    queueMicrotask(() => {
      const script = args.at(-1) ?? '';
      let output: string;
      if (command === 'netstat.exe')
        output = [listenerPid, ...(ambiguous ? [listenerPid + 1] : [])]
          .map((pid) => `  TCP  127.0.0.1:4096  0.0.0.0:0  LISTENING  ${pid}`)
          .join('\n');
      else if (script.includes('GetOwnerSid'))
        output = denied
          ? ''
          : `VARRO_BIRTH=123\nVARRO_LISTENER_SID=S-1-5-21-${foreign ? 2 : 1}\nVARRO_HOST_SID=S-1-5-21-1`;
      else if (script.includes('CreationDate') || args.includes('lstart=')) output = '123';
      else if (args.includes('uid=')) output = denied ? '' : String(hostUid + (foreign ? 1 : 0));
      else output = ambiguous ? `${listenerPid}\n${listenerPid + 1}` : String(listenerPid);
      child.stdout.emit('data', Buffer.from(output));
      child.emit('close', 0);
    });
    return child;
  });
}

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  if (originalGeteuid) Object.defineProperty(process, 'geteuid', originalGeteuid);
  else Reflect.deleteProperty(process, 'geteuid');
  vi.clearAllMocks();
});

describe('process inspection preparation', () => {
  it('uses a fresh native listener table when text-based Windows state is unreliable', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    nativeListenersMock.mockResolvedValue([listenerPid]);
    await expect(findListeningPids(4096)).resolves.toEqual([listenerPid]);
    nativeListenersMock.mockResolvedValue([]);
    await expect(findListeningPids(4096)).resolves.toEqual([]);
    expect(nativeListenersMock).toHaveBeenCalledTimes(2);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('does not replace an ambiguous native listener set with a convenient legacy result', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    nativeListenersMock.mockResolvedValue([listenerPid, listenerPid + 1]);
    await expect(inspectWindowsManagedListener(4096, 1234)).resolves.toBeNull();
    expect(nativeReadMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('starts the Windows helper without reading or trusting a process identity', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    await prepareProcessInspection();
    expect(nativePrepareMock).toHaveBeenCalledOnce();
    expect(nativeReadMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });
  it.each(['darwin', 'linux'] as const)('does not start a helper on %s', async (platform) => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    await prepareProcessInspection();
    expect(nativePrepareMock).not.toHaveBeenCalled();
    expect(nativeReadMock).not.toHaveBeenCalled();
  });
  it('rejects failed preparation so fixtures cannot continue with an unprepared helper', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    nativePrepareMock.mockRejectedValue(new Error('Preparation timed out'));
    await expect(prepareProcessInspection()).rejects.toThrow('Preparation timed out');
    expect(nativeReadMock).not.toHaveBeenCalled();
  });
});

describe('local listener account inspection', () => {
  it('uses one PowerShell invocation for Windows account and PID-reuse checks', async () => {
    mockCommands('win32');
    await expect(inspectLocalServerAccount(4096)).resolves.toEqual({
      kind: 'same-user',
      identity: `${listenerPid}:win32:123:S-1-5-21-1`,
      pid: listenerPid,
      birthIdentity: 'win32:123',
    });
    expect(spawnMock.mock.calls.map(([command]) => command)).toEqual([
      'netstat.exe',
      'powershell.exe',
    ]);
    const script = spawnMock.mock.calls[1]?.[1].at(-1);
    expect(script).toContain('$verified.CreationDate.ToUniversalTime().Ticks -ne $birth');
    expect(script).toContain('GetOwnerSid');
  });
  it.each(['darwin', 'linux', 'win32'] as const)(
    'distinguishes account identities on %s',
    async (platform) => {
      mockCommands(platform);
      await expect(inspectLocalServerAccount(4096)).resolves.toMatchObject({
        kind: 'same-user',
        identity: expect.any(String),
      });
      mockCommands(platform, true);
      await expect(inspectLocalServerAccount(4096)).resolves.toMatchObject({
        kind: 'different-user',
        identity: expect.any(String),
        accountId: platform === 'win32' ? 'S-1-5-21-2' : String(hostUid + 1),
      });
    }
  );

  it.each(['darwin', 'linux', 'win32'] as const)(
    'does not infer ownership from ambiguous listeners on %s',
    async (platform) => {
      mockCommands(platform, false, true);
      await expect(inspectLocalServerAccount(4096)).resolves.toEqual({ kind: 'unknown' });
    }
  );

  it.each(['darwin', 'linux'] as const)(
    'preserves uncertainty when the host UID is unavailable on %s',
    async (platform) => {
      mockCommands(platform);
      Reflect.deleteProperty(process, 'geteuid');
      await expect(inspectLocalServerAccount(4096)).resolves.toEqual({ kind: 'unknown' });
    }
  );

  it.each(['darwin', 'linux', 'win32'] as const)(
    'preserves uncertainty when account inspection is denied on %s',
    async (platform) => {
      mockCommands(platform, false, false, true);
      await expect(inspectLocalServerAccount(4096)).resolves.toEqual({ kind: 'unknown' });
    }
  );
});

describe('listener inspection without visible listeners', () => {
  function mockNoListeners() {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    spawnMock.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: vi.fn(),
      });
      queueMicrotask(() => child.emit('close', 0));
      return child;
    });
  }

  async function listenOnLoopback() {
    const listener = createServer();
    await new Promise<void>((done) => listener.listen(0, '127.0.0.1', done));
    const address = listener.address();
    if (!address || isString(address)) throw new Error('No fixture port');
    return { listener, port: address.port };
  }

  it('reports a refused port as not listening instead of an unknown account', async () => {
    mockNoListeners();
    const { listener, port } = await listenOnLoopback();
    await new Promise<void>((done) => listener.close(() => done()));

    await expect(inspectLocalServerAccount(port)).rejects.toBeInstanceOf(ServerNotListeningError);
  });

  it('keeps an accepting port with a hidden listener unknown', async () => {
    mockNoListeners();
    const { listener, port } = await listenOnLoopback();
    try {
      // Another user's listener can be invisible to process inspection.
      await expect(inspectLocalServerAccount(port)).resolves.toEqual({ kind: 'unknown' });
    } finally {
      await new Promise<void>((done) => listener.close(() => done()));
    }
  });
});

describe('macOS listener inspection recovery', () => {
  function pendingListeners() {
    vi.useFakeTimers();
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    const children: Array<
      EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: ReturnType<typeof vi.fn> }
    > = [];
    spawnMock.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: vi.fn(),
        exitCode: null,
      });
      children.push(child);
      return child;
    });
    return children;
  }

  afterEach(() => vi.useRealTimers());

  it('retries a timeout with fresh output and a bounded longer deadline', async () => {
    const children = pendingListeners();
    const inspection = findListeningPids(4096);
    children[0]!.stdout.emit('data', Buffer.from(String(listenerPid)));
    await vi.advanceTimersByTimeAsync(2000);
    expect(children).toHaveLength(2);
    expect(children[0]!.kill).toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('lsof timed out after 2000ms')
    );
    await vi.advanceTimersByTimeAsync(4000);
    children[1]!.stdout.emit('data', Buffer.from(String(listenerPid + 1)));
    children[1]!.emit('close', 0);
    await expect(inspection).resolves.toEqual([listenerPid + 1]);
  });

  it('reports persistent timeout without trusting partial output or claiming unknown ownership', async () => {
    const children = pendingListeners();
    const inspection = inspectLocalServerAccount(4096);
    const rejected = expect(inspection).rejects.toThrow(ProcessInspectionTimeoutError);
    children[0]!.stdout.emit('data', Buffer.from(String(listenerPid)));
    await vi.advanceTimersByTimeAsync(2000);
    children[1]!.stdout.emit('data', Buffer.from(String(listenerPid)));
    await vi.advanceTimersByTimeAsync(5000);
    await rejected;
    await expect(inspection).rejects.toThrow('lsof timed out after 5000ms');
    expect(children).toHaveLength(2);
    expect(children[1]!.kill).toHaveBeenCalled();
    const recovered = findListeningPids(4096);
    children[2]!.stdout.emit('data', Buffer.from(String(listenerPid + 1)));
    children[2]!.emit('close', 0);
    await expect(recovered).resolves.toEqual([listenerPid + 1]);
  });

  it.each(['lstart=', 'uid='])('marks an account lookup that timed out on %s', async (stalled) => {
    vi.useFakeTimers();
    mockCommands('darwin');
    const respond = spawnMock.getMockImplementation()!;
    spawnMock.mockImplementation((command: string, args: string[]) =>
      args.includes(stalled)
        ? Object.assign(new EventEmitter(), {
            stdout: new EventEmitter(),
            stderr: new EventEmitter(),
            kill: vi.fn(),
          })
        : respond(command, args)
    );
    const inspection = inspectLocalServerAccount(4096);
    await vi.advanceTimersByTimeAsync(2000);
    await expect(inspection).resolves.toEqual({ kind: 'unknown', timedOut: true });
  });

  it.each([
    { retry: 'also times out', expected: { kind: 'unknown', timedOut: true } },
    { retry: 'is denied', expected: { kind: 'unknown' } },
  ])('describes a Windows account lookup by its last attempt when it $retry', async (example) => {
    vi.useFakeTimers();
    mockCommands('win32', false, false, true);
    const respond = spawnMock.getMockImplementation()!;
    let lookups = 0;
    spawnMock.mockImplementation((command: string, args: string[]) => {
      const isLookup = args.at(-1)?.includes('GetOwnerSid');
      if (isLookup) lookups += 1;
      return isLookup && (lookups === 1 || example.expected.timedOut)
        ? Object.assign(new EventEmitter(), {
            stdout: new EventEmitter(),
            stderr: new EventEmitter(),
            kill: vi.fn(),
          })
        : respond(command, args);
    });
    const inspection = inspectLocalServerAccount(4096);
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(inspection).resolves.toEqual(example.expected);
    expect(lookups).toBe(2);
  });

  it('shares only in-flight inspections for the same port', async () => {
    const children = pendingListeners();
    const first = findListeningPids(4096);
    const concurrent = findListeningPids(4096);
    const otherPort = findListeningPids(5096);
    expect(children).toHaveLength(2);
    children[0]!.stdout.emit('data', Buffer.from(String(listenerPid)));
    children[0]!.emit('close', 0);
    children[1]!.stdout.emit('data', Buffer.from(String(listenerPid + 1)));
    children[1]!.emit('close', 0);
    await expect(first).resolves.toEqual([listenerPid]);
    await expect(concurrent).resolves.toEqual([listenerPid]);
    await expect(otherPort).resolves.toEqual([listenerPid + 1]);
    const fresh = findListeningPids(4096);
    expect(children).toHaveLength(3);
    children[2]!.stdout.emit('data', Buffer.from(String(listenerPid + 2)));
    children[2]!.emit('close', 0);
    await expect(fresh).resolves.toEqual([listenerPid + 2]);
  });

  it('does not accept partial PIDs from a failed command or retry a permission failure', async () => {
    const children = pendingListeners();
    const inspection = findListeningPids(4096);
    const rejected = expect(inspection).rejects.toThrow('permission denied');
    children[0]!.stdout.emit('data', Buffer.from(String(listenerPid)));
    children[0]!.stderr.emit('data', Buffer.from('permission denied'));
    children[0]!.emit('close', 1);
    await rejected;
    expect(children).toHaveLength(1);
  });

  it('still reports an inspected empty port without retrying', async () => {
    const children = pendingListeners();
    const inspection = findListeningPids(4096);
    children[0]!.emit('close', 1);
    await expect(inspection).resolves.toEqual([]);
    expect(children).toHaveLength(1);
  });
});

describe('Linux listener fallback completeness', () => {
  it.each(['failed', 'timed out'] as const)(
    'does not accept partial ss output when inspection %s',
    async (failure) => {
      vi.useFakeTimers();
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      spawnMock.mockImplementation((command: string) => {
        const child = Object.assign(new EventEmitter(), {
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          kill: vi.fn(),
        });
        queueMicrotask(() => {
          if (command === 'lsof') child.emit('close', 127);
          else {
            child.stdout.emit(
              'data',
              Buffer.from(
                `LISTEN 0 128 127.0.0.1:4096 0.0.0.0:* users:(("opencode",pid=${listenerPid},fd=3))`
              )
            );
            if (failure === 'failed') child.emit('close', 1);
          }
        });
        return child;
      });
      try {
        const inspection = findListeningPids(4096, `/missing-varro-proc-fixture-${process.pid}`);
        const rejected = expect(inspection).rejects.toThrow('Linux socket tables are unavailable');
        await vi.advanceTimersByTimeAsync(2_000);
        await rejected;
      } finally {
        vi.useRealTimers();
      }
    }
  );
});

describe('Windows listener and process inspection', () => {
  it('uses native ancestry for a single managed listener without a CIM subprocess', async () => {
    mockCommands('win32');
    nativeReadMock.mockResolvedValue({
      executable: 'C:\\OpenCode\\opencode.exe',
      birthIdentity: 'win32:123',
      hostBirthIdentity: 'win32:100',
      ancestorPid: 1234,
    });
    await expect(inspectWindowsManagedListener(4096, 1234)).resolves.toMatchObject({
      pid: listenerPid,
      birthIdentity: 'win32:123',
      hostBirthIdentity: 'win32:100',
    });
    expect(nativeReadMock).toHaveBeenCalledExactlyOnceWith(listenerPid, 1234);
    expect(spawnMock.mock.calls.map(([command]) => command)).toEqual(['netstat.exe']);
  });

  it('does not claim one of several Windows managed listeners', async () => {
    mockCommands('win32', false, true);
    await expect(inspectWindowsManagedListener(4096, 1234)).resolves.toBeNull();
    expect(nativeReadMock).not.toHaveBeenCalled();
  });

  function commandOutput(
    run: (command: string, args: string[]) => { stdout: string; code: number }
  ) {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    spawnMock.mockImplementation((command: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: vi.fn(),
      });
      queueMicrotask(() => {
        const result = run(command, args);
        child.stdout.emit('data', Buffer.from(result.stdout));
        child.emit('close', result.code);
      });
      return child;
    });
  }

  it('selects exact listening endpoints without loading PowerShell', async () => {
    commandOutput(() => ({
      stdout: [
        `TCP 127.0.0.1:4096 0.0.0.0:0 LISTENING ${listenerPid}`,
        `TCP [::1]:4096 [::]:0 LISTENING ${listenerPid}`,
        `TCP 127.0.0.1:14096 0.0.0.0:0 LISTENING ${listenerPid + 1}`,
        `TCP 127.0.0.1:4096 127.0.0.1:1234 ESTABLISHED ${listenerPid + 2}`,
        `TCP 127.0.0.1:1234 127.0.0.1:4096 ESTABLISHED ${listenerPid + 3}`,
        `UDP 127.0.0.1:4096 *:* ${listenerPid + 4}`,
      ].join('\n'),
      code: 0,
    }));
    await expect(findListeningPids(4096)).resolves.toEqual([listenerPid]);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('uses native identity and account reads without starting a CIM inspection', async () => {
    commandOutput(() => ({
      stdout: `TCP 127.0.0.1:4096 0.0.0.0:0 LISTENING ${listenerPid}`,
      code: 0,
    }));
    nativeReadMock.mockResolvedValue({
      executable: 'C:\\OpenCode\\opencode.exe',
      birthIdentity: 'win32:123',
      listenerSid: 'S-1-5-21-1',
      hostSid: 'S-1-5-21-1',
    });
    await expect(readWindowsProcessIdentity(listenerPid)).resolves.toEqual({
      executable: 'C:\\OpenCode\\opencode.exe',
      birthIdentity: 'win32:123',
    });
    await expect(inspectLocalServerAccount(4096)).resolves.toEqual({
      kind: 'same-user',
      identity: `${listenerPid}:win32:123:S-1-5-21-1`,
      pid: listenerPid,
      birthIdentity: 'win32:123',
    });
    expect(spawnMock.mock.calls.map(([command]) => command)).toEqual(['netstat.exe']);
  });

  it('does not treat missing native account evidence as same-user proof', async () => {
    commandOutput((command) => ({
      stdout:
        command === 'netstat.exe' ? `TCP 127.0.0.1:4096 0.0.0.0:0 LISTENING ${listenerPid}` : '',
      code: 0,
    }));
    nativeReadMock.mockResolvedValue({
      executable: 'C:\\OpenCode\\opencode.exe',
      birthIdentity: 'win32:123',
      listenerSid: '',
      hostSid: '',
    });
    await expect(inspectLocalServerAccount(4096)).resolves.toEqual({ kind: 'unknown' });
  });

  it('does not launch PowerShell for a successfully inspected empty port', async () => {
    commandOutput(() => ({ stdout: '', code: 0 }));
    await expect(findListeningPids(4096)).resolves.toEqual([]);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to PowerShell when netstat fails', async () => {
    commandOutput((command) => ({
      stdout: command === 'netstat.exe' ? '' : String(listenerPid),
      code: command === 'netstat.exe' ? 1 : 0,
    }));
    await expect(findListeningPids(4096)).resolves.toEqual([listenerPid]);
    expect(spawnMock.mock.calls.map(([command]) => command)).toEqual([
      'netstat.exe',
      'powershell.exe',
    ]);
  });

  it('reports failure when both listener commands fail', async () => {
    commandOutput(() => ({ stdout: '', code: 1 }));
    await expect(findListeningPids(4096)).rejects.toThrow('Cannot inspect the listener');
    await expect(inspectLocalServerAccount(4096)).resolves.toEqual({ kind: 'unknown' });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Cannot verify the account on port 4096: Cannot inspect the listener')
    );
  });

  it('reads executable and birth identity in one process snapshot', async () => {
    commandOutput(() => ({
      stdout: 'VARRO_EXECUTABLE=C:\\OpenCode\\opencode.exe\nVARRO_BIRTH=123456',
      code: 0,
    }));
    await expect(readWindowsProcessIdentity(listenerPid)).resolves.toEqual({
      executable: 'C:\\OpenCode\\opencode.exe',
      birthIdentity: 'win32:123456',
    });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock.mock.calls[0]?.[1].at(-1)).toContain(
      '$verified.CreationDate.ToUniversalTime().Ticks -ne $birth'
    );
  });

  it('retries a failed executable inspection with a fresh PID-reuse-checked snapshot', async () => {
    let attempts = 0;
    commandOutput(() =>
      ++attempts === 1
        ? { stdout: '', code: 1 }
        : { stdout: 'VARRO_EXECUTABLE=C:\\OpenCode\\opencode.exe\nVARRO_BIRTH=123456', code: 0 }
    );
    await expect(readWindowsProcessIdentity(listenerPid)).resolves.toEqual({
      executable: 'C:\\OpenCode\\opencode.exe',
      birthIdentity: 'win32:123456',
    });
    expect(spawnMock).toHaveBeenCalledTimes(2);
    for (const [, args] of spawnMock.mock.calls) {
      expect(args.at(-1)).toContain('$verified.CreationDate.ToUniversalTime().Ticks -ne $birth');
    }
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('exit code 1'));
  });

  it('retries missing executable output without accepting birth identity alone', async () => {
    let attempts = 0;
    commandOutput(() => ({
      stdout:
        ++attempts === 1
          ? 'VARRO_BIRTH=123456'
          : 'VARRO_EXECUTABLE=C:\\OpenCode\\opencode.exe\nVARRO_BIRTH=123456',
      code: 0,
    }));
    await expect(readWindowsProcessIdentity(listenerPid)).resolves.toEqual({
      executable: 'C:\\OpenCode\\opencode.exe',
      birthIdentity: 'win32:123456',
    });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('retries a timed-out inspection without trusting its partial output', async () => {
    vi.useFakeTimers();
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const children: Array<EventEmitter & { stdout: EventEmitter; kill: ReturnType<typeof vi.fn> }> =
      [];
    spawnMock.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: vi.fn(),
        exitCode: null,
      });
      children.push(child);
      return child;
    });
    try {
      const inspection = readWindowsProcessIdentity(listenerPid);
      await Promise.resolve();
      children[0]!.stdout.emit(
        'data',
        Buffer.from('VARRO_EXECUTABLE=C:\\Old\\opencode.exe\nVARRO_BIRTH=123456')
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(children).toHaveLength(2);
      expect(children[0]!.kill).toHaveBeenCalled();
      children[1]!.stdout.emit(
        'data',
        Buffer.from('VARRO_EXECUTABLE=C:\\OpenCode\\opencode.exe\nVARRO_BIRTH=654321')
      );
      children[1]!.emit('close', 0);
      await expect(inspection).resolves.toEqual({
        executable: 'C:\\OpenCode\\opencode.exe',
        birthIdentity: 'win32:654321',
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('timed out after 10000ms'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a transient account inspection failure before reporting unknown ownership', async () => {
    let attempts = 0;
    commandOutput((command) => {
      if (command === 'netstat.exe')
        return { stdout: `TCP 127.0.0.1:4096 0.0.0.0:0 LISTENING ${listenerPid}`, code: 0 };
      return ++attempts === 1
        ? { stdout: '', code: 1 }
        : {
            stdout: 'VARRO_BIRTH=123\nVARRO_LISTENER_SID=S-1-5-21-1\nVARRO_HOST_SID=S-1-5-21-1',
            code: 0,
          };
    });
    await expect(inspectLocalServerAccount(4096)).resolves.toEqual({
      kind: 'same-user',
      identity: `${listenerPid}:win32:123:S-1-5-21-1`,
      pid: listenerPid,
      birthIdentity: 'win32:123',
    });
    expect(spawnMock.mock.calls.map(([command]) => command)).toEqual([
      'netstat.exe',
      'powershell.exe',
      'powershell.exe',
    ]);
  });

  it('does not reuse a successful identity when subsequent inspections fail', async () => {
    let attempts = 0;
    commandOutput(() =>
      ++attempts === 1
        ? { stdout: 'VARRO_EXECUTABLE=C:\\OpenCode\\opencode.exe\nVARRO_BIRTH=123456', code: 0 }
        : { stdout: '', code: 1 }
    );
    await expect(readWindowsProcessIdentity(listenerPid)).resolves.toMatchObject({
      birthIdentity: 'win32:123456',
    });
    await expect(readWindowsProcessIdentity(listenerPid)).resolves.toEqual({
      executable: '',
      birthIdentity: '',
    });
    expect(spawnMock).toHaveBeenCalledTimes(3);
  });

  it.each([
    { stdout: 'VARRO_EXECUTABLE=C:\\OpenCode\\opencode.exe\nVARRO_BIRTH=123', code: 1 },
    { stdout: 'VARRO_EXECUTABLE=C:\\OpenCode\\opencode.exe', code: 0 },
    { stdout: 'VARRO_BIRTH=123456', code: 0 },
    { stdout: 'VARRO_BIRTH=invalid', code: 0 },
  ])('does not accept a failed or incomplete process inspection: %j', async (result) => {
    commandOutput((command) =>
      command === 'netstat.exe'
        ? { stdout: `TCP 127.0.0.1:4096 0.0.0.0:0 LISTENING ${listenerPid}`, code: 0 }
        : result
    );
    await expect(readWindowsProcessIdentity(listenerPid)).resolves.toEqual({
      executable: '',
      birthIdentity: '',
    });
    expect(spawnMock).toHaveBeenCalledTimes(2);
    await expect(inspectLocalServerAccount(4096)).resolves.toEqual({ kind: 'unknown' });
  });

  it.each([
    'VARRO_BIRTH=123\nVARRO_LISTENER_SID=S-1-5-21-1',
    'VARRO_BIRTH=123\nVARRO_LISTENER_SID=invalid\nVARRO_HOST_SID=S-1-5-21-1',
  ])('preserves unknown account ownership for incomplete or invalid SID output', async (stdout) => {
    commandOutput((command) => ({
      stdout:
        command === 'netstat.exe'
          ? `TCP 127.0.0.1:4096 0.0.0.0:0 LISTENING ${listenerPid}`
          : stdout,
      code: 0,
    }));
    await expect(inspectLocalServerAccount(4096)).resolves.toEqual({ kind: 'unknown' });
  });
});
