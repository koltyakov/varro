/* oxlint-disable anti-slop/no-module-mocking, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- These runtime tests verify extension-host module wiring and opaque request forwarding. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  errorHub: {
    report: vi.fn(),
    reportCliMissing: vi.fn(),
  },
  logger: {
    error: vi.fn(),
  },
}));

vi.mock('./error-hub', () => ({ errorHub: mocks.errorHub }));
vi.mock('./logger', () => ({ logger: mocks.logger }));

import type { RecycleBinEntry, ServerEvent, ServerStatus } from '../shared/protocol';
import { ConnectionDeclinedError, OpenCodeDownError } from './server-crash';
import { SidebarProviderRuntime } from './sidebar-provider-runtime';

const RUNNING_STATUS: ServerStatus = { state: 'running', url: 'http://127.0.0.1:4096' };

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createRecycleBinEntry(rootID: string, sessionIDs: string[]): RecycleBinEntry {
  return {
    rootID,
    deletedAt: 1,
    expiresAt: 2,
    root: {
      id: rootID,
      projectID: 'project-1',
      directory: '/repo',
      title: rootID,
      version: '1',
      time: { created: 1, updated: 2 },
    },
    sessions: sessionIDs.map((id) => ({
      id,
      projectID: 'project-1',
      directory: '/repo',
      title: id,
      version: '1',
      time: { created: 1, updated: 2 },
    })),
  };
}

function createRuntime(options?: {
  isChatVisible?: () => boolean;
  serverStatus?: ServerStatus;
  cleanupExpired?: (
    callback: (session: { id: string; directory?: string }) => Promise<unknown>
  ) => Promise<RecycleBinEntry[]>;
  isHidden?: (sessionID: string) => boolean;
  start?: () => Promise<string>;
}) {
  const server = {
    isAttachOnly: false,
    request: vi.fn((_method: string, _path: string): Promise<unknown> =>
      Promise.resolve(undefined)
    ),
    start: vi.fn(options?.start ?? (() => Promise.resolve('http://127.0.0.1:4096'))),
    status: options?.serverStatus ?? ({ state: 'stopped' } satisfies ServerStatus),
  };
  const sessionState = {
    removeSessions: vi.fn(),
  };
  const sessionTrash = {
    cleanupExpired: vi.fn(options?.cleanupExpired ?? (() => Promise.resolve([]))),
    isHidden: vi.fn(options?.isHidden ?? (() => false)),
    list: vi.fn(),
  };

  return {
    runtime: new SidebarProviderRuntime(
      server,
      sessionState,
      sessionTrash,
      1_000,
      options?.isChatVisible
    ),
    server,
    sessionState,
    sessionTrash,
  };
}

describe('SidebarProviderRuntime', () => {
  it('does not run automatic recycle-bin mutations on external connections', async () => {
    const { runtime, server, sessionTrash, sessionState } = createRuntime();
    server.isAttachOnly = true;
    await runtime.cleanupExpiredRecycleBin(RUNNING_STATUS);
    expect(sessionTrash.cleanupExpired).not.toHaveBeenCalled();
    expect(server.request).not.toHaveBeenCalled();
    expect(sessionState.removeSessions).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns the running server url without restarting and resets repeated error state after success', async () => {
    const startError = new Error('socket busy');
    const { runtime, server } = createRuntime({
      start: vi.fn(() => Promise.reject(startError)),
    });

    await expect(runtime.ensureServerStarted()).rejects.toThrow(startError.message);
    expect(mocks.errorHub.report).toHaveBeenCalledWith({
      code: 'server-start',
      message: 'Failed to start OpenCode server: socket busy',
    });

    server.status = RUNNING_STATUS;
    await expect(runtime.ensureServerStarted()).resolves.toBe(RUNNING_STATUS.url);
    expect(server.start).toHaveBeenCalledTimes(1);

    server.status = { state: 'stopped' };
    await expect(runtime.ensureServerStarted()).rejects.toThrow(startError.message);
    expect(mocks.errorHub.report).toHaveBeenCalledTimes(2);
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it('reuses the in-flight start while the server is starting', async () => {
    const { runtime, server } = createRuntime({
      serverStatus: { state: 'starting' },
    });

    await expect(runtime.ensureServerStarted()).resolves.toBe('http://127.0.0.1:4096');

    expect(server.start).toHaveBeenCalledOnce();
    expect(mocks.errorHub.report).not.toHaveBeenCalled();
  });

  it('waits for the shared start operation while a restart is in progress', async () => {
    const restarting = createDeferred<string>();
    const { runtime, server } = createRuntime({
      serverStatus: { state: 'starting' },
      start: () => restarting.promise,
    });

    const first = runtime.ensureServerStarted();
    const second = runtime.ensureServerStarted();
    let settled = false;
    void Promise.all([first, second]).then(() => {
      settled = true;
    });
    await Promise.resolve();

    expect(settled).toBe(false);
    expect(server.start).toHaveBeenCalledTimes(2);

    restarting.resolve('http://127.0.0.1:4096');
    await expect(Promise.all([first, second])).resolves.toEqual([
      'http://127.0.0.1:4096',
      'http://127.0.0.1:4096',
    ]);
    expect(mocks.errorHub.report).not.toHaveBeenCalled();
  });

  it('leaves a crash with automatic restart off to the chat view', async () => {
    const { runtime } = createRuntime({
      start: () => Promise.reject(new OpenCodeDownError('OpenCode stopped')),
    });

    await expect(runtime.ensureServerStarted()).rejects.toThrow('OpenCode stopped');

    expect(mocks.errorHub.report).not.toHaveBeenCalled();
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it('reports a refused connection once and passes on a request to ask again', async () => {
    const { runtime, server } = createRuntime({
      serverStatus: { state: 'stopped' },
      start: () => Promise.reject(new ConnectionDeclinedError()),
    });

    await expect(runtime.ensureServerStarted()).rejects.toThrow('left untouched');
    await expect(runtime.ensureServerStarted({ askAgain: true })).rejects.toThrow('left untouched');

    expect(mocks.errorHub.report).toHaveBeenCalledOnce();
    expect(mocks.logger.error).not.toHaveBeenCalled();
    expect(server.start.mock.calls).toEqual([[{}], [{ askAgain: true }]]);
  });

  it('does not report a start that a closing window cancelled', async () => {
    const { runtime } = createRuntime({
      start: () => Promise.reject(new Error('Server start was cancelled')),
    });

    await expect(runtime.ensureServerStarted()).rejects.toThrow('cancelled');

    expect(mocks.errorHub.report).not.toHaveBeenCalled();
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it('skips the missing CLI alert while setup is visible but reports a later background failure', async () => {
    let visible = true;
    const error = new Error('OpenCode CLI not found.');
    const { runtime } = createRuntime({
      start: () => Promise.reject(error),
      isChatVisible: () => visible,
    });
    await expect(runtime.ensureServerStarted()).rejects.toThrow(error);
    expect(mocks.errorHub.reportCliMissing).not.toHaveBeenCalled();
    visible = false;
    await expect(runtime.ensureServerStarted()).rejects.toThrow(error);
    expect(mocks.errorHub.reportCliMissing).toHaveBeenCalledExactlyOnceWith(error.message);
  });

  it('reports cli-missing failures once and logs repeated identical failures', async () => {
    const startError = new Error('OpenCode CLI not found in PATH');
    const { runtime } = createRuntime({
      start: vi.fn(() => Promise.reject(startError)),
    });

    await expect(runtime.ensureServerStarted()).rejects.toThrow(startError.message);
    await expect(runtime.ensureServerStarted()).rejects.toThrow(startError.message);

    expect(mocks.errorHub.reportCliMissing).toHaveBeenCalledOnce();
    expect(mocks.errorHub.reportCliMissing).toHaveBeenCalledWith(startError.message);
    expect(mocks.errorHub.report).not.toHaveBeenCalled();
    expect(mocks.logger.error).toHaveBeenCalledWith(
      'Failed to start OpenCode server: OpenCode CLI not found in PATH'
    );
  });

  it('cleans up expired recycle-bin sessions once per interval and ignores overlapping runs', async () => {
    const cleanup = createDeferred<RecycleBinEntry[]>();
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(2_000);

    const { runtime, server, sessionState, sessionTrash } = createRuntime({
      cleanupExpired: vi.fn(async (removeSession) => {
        await removeSession({ id: 'session one', directory: '/repo/archived' });
        return cleanup.promise;
      }),
    });
    server.request.mockResolvedValue(true);

    const firstRun = runtime.cleanupExpiredRecycleBin(RUNNING_STATUS);
    // Past the interval, only the unfinished first run can hold back another one.
    now.mockReturnValue(3_500);
    const overlappingRun = runtime.cleanupExpiredRecycleBin(RUNNING_STATUS);

    expect(sessionTrash.cleanupExpired).toHaveBeenCalledTimes(1);
    expect(server.request).toHaveBeenCalledWith(
      'DELETE',
      '/session/session%20one?directory=%2Frepo%2Farchived'
    );

    cleanup.resolve([
      createRecycleBinEntry('root-1', ['session-1', 'session-2']),
      createRecycleBinEntry('root-2', ['session-3']),
    ]);
    await Promise.all([firstRun, overlappingRun]);

    expect(sessionState.removeSessions).toHaveBeenCalledWith([
      'session-1',
      'session-2',
      'session-3',
    ]);

    await runtime.cleanupExpiredRecycleBin(RUNNING_STATUS);
    expect(sessionTrash.cleanupExpired).toHaveBeenCalledTimes(2);

    now.mockReturnValue(4_000);
    await runtime.cleanupExpiredRecycleBin(RUNNING_STATUS);
    expect(sessionTrash.cleanupExpired).toHaveBeenCalledTimes(2);

    now.mockReturnValue(5_000);
    await runtime.cleanupExpiredRecycleBin({ state: 'stopped' });
    expect(sessionTrash.cleanupExpired).toHaveBeenCalledTimes(2);
  });

  it('keeps an expired entry when a false delete response still leaves the session on the server', async () => {
    const entry = createRecycleBinEntry('root', ['root']);
    const { runtime, server, sessionState, sessionTrash } = createRuntime({
      cleanupExpired: vi.fn(async (removeSession) => {
        try {
          await removeSession({ id: 'root', directory: '/repo' });
          return [entry];
        } catch {
          return [];
        }
      }),
    });
    server.request.mockImplementation(async (method: string) =>
      method === 'DELETE' ? false : entry.root
    );

    await runtime.cleanupExpiredRecycleBin(RUNNING_STATUS);

    expect(server.request.mock.calls).toEqual([
      ['DELETE', '/session/root?directory=%2Frepo'],
      ['GET', '/session/root?directory=%2Frepo'],
    ]);
    expect(sessionTrash.cleanupExpired).toHaveBeenCalledOnce();
    expect(sessionState.removeSessions).not.toHaveBeenCalled();
  });

  it('accepts an unconfirmed delete when a follow-up lookup confirms the session is gone', async () => {
    const entry = createRecycleBinEntry('root', ['root']);
    const { runtime, server, sessionState } = createRuntime({
      cleanupExpired: vi.fn(async (removeSession) => {
        await removeSession({ id: 'root', directory: '/repo' });
        return [entry];
      }),
    });
    server.request.mockImplementation(async (method: string) => {
      if (method === 'DELETE') return false;
      throw new Error('404 Session not found');
    });

    await runtime.cleanupExpiredRecycleBin(RUNNING_STATUS);

    expect(server.request).toHaveBeenCalledWith('GET', '/session/root?directory=%2Frepo');
    expect(sessionState.removeSessions).toHaveBeenCalledWith(['root']);
  });

  it('suppresses events for hidden sessions discovered anywhere in the payload', () => {
    const { runtime, sessionTrash } = createRuntime({
      isHidden: (sessionID) => sessionID === 'session-hidden',
    });
    const event: ServerEvent = {
      type: 'message.part.updated',
      properties: {
        sessionID: 'session-visible',
        info: { id: 'message-1', sessionID: 'session-hidden' },
        part: { sessionID: 'session-part' },
      },
    };

    expect(runtime.shouldSuppressServerEvent(event)).toBe(true);
    expect(sessionTrash.isHidden).toHaveBeenCalledWith('session-visible');
    expect(sessionTrash.isHidden).toHaveBeenCalledWith('message-1');
    expect(sessionTrash.isHidden).toHaveBeenCalledWith('session-hidden');
  });
});
