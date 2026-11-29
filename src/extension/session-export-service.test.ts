/* oxlint-disable anti-slop/no-known-value-widening, anti-slop/no-module-mocking, anti-slop/require-safety-comment-for-type-assertion -- These export tests verify VS Code save-dialog integration with partial message and filesystem fixtures. */
import { join } from 'path';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  mkdtemp: vi.fn(),
  open: vi.fn(),
  readFile: vi.fn(),
  rm: vi.fn(),
  stat: vi.fn(),
  openTextDocument: vi.fn(),
  showTextDocument: vi.fn(),
  showErrorMessage: vi.fn(),
  showInformationMessage: vi.fn(),
}));

vi.mock('child_process', () => ({
  spawn: mocks.spawn,
  default: { spawn: mocks.spawn },
}));

vi.mock('node:child_process', () => ({
  spawn: mocks.spawn,
  default: { spawn: mocks.spawn },
}));

vi.mock('cross-spawn', () => ({
  spawn: mocks.spawn,
}));

vi.mock('fs/promises', () => ({
  mkdtemp: mocks.mkdtemp,
  open: mocks.open,
  readFile: mocks.readFile,
  rm: mocks.rm,
  stat: mocks.stat,
  default: {
    mkdtemp: mocks.mkdtemp,
    open: mocks.open,
    readFile: mocks.readFile,
    rm: mocks.rm,
    stat: mocks.stat,
  },
}));

vi.mock('node:fs/promises', () => ({
  mkdtemp: mocks.mkdtemp,
  open: mocks.open,
  readFile: mocks.readFile,
  rm: mocks.rm,
  stat: mocks.stat,
  default: {
    mkdtemp: mocks.mkdtemp,
    open: mocks.open,
    readFile: mocks.readFile,
    rm: mocks.rm,
    stat: mocks.stat,
  },
}));

vi.mock('vscode', () => ({
  workspace: {
    openTextDocument: mocks.openTextDocument,
  },
  window: {
    showTextDocument: mocks.showTextDocument,
    showErrorMessage: mocks.showErrorMessage,
    showInformationMessage: mocks.showInformationMessage,
  },
}));

import { SessionExportService } from './session-export-service';
import type { OpenCodeServer } from './server';

type CloseHandler = (code: number | null, signal: NodeJS.Signals | null) => void;
type ErrorHandler = (error: Error) => void;

function createServer() {
  return {
    apiVersion: 1 as const,
    getWorkspaceCwd: vi.fn(() => '/repo'),
    request: vi.fn<OpenCodeServer['request']>(async () => ({
      id: 'session-1',
      directory: '/repo',
    })),
    resolveCommand: vi.fn(() => 'opencode'),
  };
}

function createSpawnResult() {
  const stdout = new PassThrough();
  const handlers: {
    close?: CloseHandler;
    error?: ErrorHandler;
    stderr?: (data: Buffer) => void;
  } = {};
  const stderrOn = vi.fn();

  const proc = {
    stdout,
    stderr: {
      on: stderrOn.mockImplementation((event: string, handler: (data: Buffer) => void) => {
        if (event === 'data') {
          handlers.stderr = handler;
        }
      }),
    },
    once: vi.fn((event: string, handler: CloseHandler | ErrorHandler) => {
      if (event === 'close') {
        handlers.close = (code, signal) => {
          stdout.end();
          (handler as CloseHandler)(code, signal);
        };
      }
      if (event === 'error') {
        handlers.error = handler as ErrorHandler;
      }
    }),
    kill: vi.fn(),
    exitCode: null,
    signalCode: null,
  };
  mocks.spawn.mockReturnValue(proc);

  return {
    handlers: handlers as {
      close: CloseHandler;
      error: ErrorHandler;
      stderr?: (data: Buffer) => void;
    },
    proc,
  };
}

describe('SessionExportService', () => {
  it('explains external exports without invoking the local CLI or creating files', async () => {
    const server = { ...createServer(), isAttachOnly: true };
    await expect(
      new SessionExportService(server, 1000).exportSession('remote')
    ).resolves.toBeUndefined();
    expect(mocks.showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining('attach-only mode')
    );
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.mkdtemp).not.toHaveBeenCalled();
    expect(server.request).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mkdtemp.mockResolvedValue('/tmp/varro-opencode-export-123');
    mocks.open.mockResolvedValue({
      fd: 17,
      write: vi.fn(async (_chunk: Buffer, _offset: number, length: number) => ({
        bytesWritten: length,
      })),
      close: vi.fn().mockResolvedValue(undefined),
    });
    mocks.readFile.mockResolvedValue('{"id":"session-1"}\n');
    mocks.stat.mockResolvedValue({ size: 19 });
    mocks.rm.mockResolvedValue(undefined);
    mocks.openTextDocument.mockResolvedValue({ uri: 'untitled:session-export.json' });
    mocks.showTextDocument.mockResolvedValue(undefined);
    mocks.showErrorMessage.mockResolvedValue(undefined);
  });

  it('opens valid exported JSON and removes the temp directory', async () => {
    const spawnResult = createSpawnResult();
    const server = createServer();
    const service = new SessionExportService(server, 1000);

    const exportPromise = service.exportSession('session-1');

    const tempFilePath = join('/tmp/varro-opencode-export-123', 'session-export.json');
    await vi.waitFor(() => {
      expect(mocks.open).toHaveBeenCalledWith(tempFilePath, 'w');
    });
    spawnResult.handlers.close(0, null);
    await exportPromise;

    expect(mocks.spawn).toHaveBeenCalledWith(
      'opencode',
      ['export', 'session-1'],
      expect.objectContaining({
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: '/repo',
        windowsHide: true,
      })
    );
    expect(mocks.readFile).toHaveBeenCalledWith(tempFilePath, 'utf-8');
    expect(mocks.openTextDocument).toHaveBeenCalledWith({
      language: 'json',
      content: '{"id":"session-1"}',
    });
    expect(mocks.showTextDocument).toHaveBeenCalledWith(
      { uri: 'untitled:session-export.json' },
      { preview: false }
    );
    expect(mocks.rm).toHaveBeenCalledWith('/tmp/varro-opencode-export-123', {
      recursive: true,
      force: true,
    });
  });

  it.each([false, true])(
    'exports V2 through the authenticated API with attach-only=%s',
    async (isAttachOnly) => {
      const server = { ...createServer(), apiVersion: 2 as const, isAttachOnly };
      const data = { info: { id: 'session-1', directory: '/repo' }, messages: [] };
      server.request.mockResolvedValueOnce(data.info).mockResolvedValueOnce({ data });

      await new SessionExportService(server, 1000).exportSession('session-1');

      expect(server.request).toHaveBeenLastCalledWith(
        'GET',
        '/api/experimental/session/session-1/export',
        undefined,
        { directory: '/repo', maxResponseBytes: 64 * 1024 * 1024, signal: expect.any(AbortSignal) }
      );
      expect(mocks.openTextDocument).toHaveBeenCalledWith({
        language: 'json',
        content: JSON.stringify(data, null, 2),
      });
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(mocks.mkdtemp).not.toHaveBeenCalled();
    }
  );

  it.each([null, {}, { data: null }, { data: { info: {}, messages: 'invalid' } }])(
    'rejects malformed V2 export data: %j',
    async (response) => {
      const server = { ...createServer(), apiVersion: 2 as const };
      server.request
        .mockResolvedValueOnce({ id: 'session-1', directory: '/repo' })
        .mockResolvedValueOnce(response);
      await expect(
        new SessionExportService(server, 1000).exportSession('session-1')
      ).rejects.toThrow('OpenCode export returned invalid session data');
      expect(mocks.openTextDocument).not.toHaveBeenCalled();
    }
  );

  it('does not display a V2 export after the workspace changes', async () => {
    const server = { ...createServer(), apiVersion: 2 as const };
    const info = { id: 'session-1', directory: '/repo' };
    server.request.mockResolvedValueOnce(info).mockImplementationOnce(async () => {
      server.getWorkspaceCwd.mockReturnValue('/other-repo');
      return { data: { info, messages: [] } };
    });
    await expect(new SessionExportService(server, 1000).exportSession('session-1')).rejects.toThrow(
      'Workspace changed during session export'
    );
    expect(mocks.openTextDocument).not.toHaveBeenCalled();
  });

  it('passes special-character Windows export arguments to cross-spawn without joining them', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const spawnResult = createSpawnResult();
      const sessionId = 'session & value^with|pipes(100%)!"';
      const server = createServer();
      server.resolveCommand.mockReturnValue('C:\\Tools & More\\opencode.cmd');
      server.request.mockResolvedValue({ id: sessionId, directory: '/repo' });
      const service = new SessionExportService(server, 1000);

      const exportPromise = service.exportSession(sessionId);
      await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
      spawnResult.handlers.close(0, null);
      await exportPromise;

      expect(mocks.spawn).toHaveBeenCalledWith(
        'C:\\Tools & More\\opencode.cmd',
        ['export', sessionId],
        expect.objectContaining({ cwd: '/repo', windowsHide: true })
      );
    } finally {
      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
      });
    }
  });

  it('does not display an export after the workspace changes', async () => {
    const spawnResult = createSpawnResult();
    const server = createServer();
    let workspacePath = '/repo';
    server.getWorkspaceCwd.mockImplementation(() => workspacePath);
    const service = new SessionExportService(server, 1000);

    const exportPromise = service.exportSession('session-1');
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    workspacePath = '/other-repo';
    spawnResult.handlers.close(0, null);

    await expect(exportPromise).rejects.toThrow('Workspace changed during session export');
    expect(mocks.openTextDocument).not.toHaveBeenCalled();
    expect(mocks.showTextDocument).not.toHaveBeenCalled();
  });

  it('reports invalid JSON and still removes the temp directory', async () => {
    const spawnResult = createSpawnResult();
    const service = new SessionExportService(createServer(), 1000);
    mocks.readFile.mockResolvedValue('{"items":[');

    const exportPromise = service.exportSession('session-1');
    await vi.waitFor(() => {
      expect(mocks.spawn).toHaveBeenCalledTimes(1);
    });
    spawnResult.handlers.close(0, null);

    await expect(exportPromise).rejects.toThrow('OpenCode export returned invalid JSON');
    expect(mocks.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining('Failed to export session: OpenCode export returned invalid JSON')
    );
    expect(mocks.openTextDocument).not.toHaveBeenCalled();
    expect(mocks.rm).toHaveBeenCalledWith('/tmp/varro-opencode-export-123', {
      recursive: true,
      force: true,
    });
  });

  it('rejects oversized exports before reading them', async () => {
    const spawnResult = createSpawnResult();
    const service = new SessionExportService(createServer(), 1000);
    mocks.stat.mockResolvedValue({ size: 64 * 1024 * 1024 + 1 });

    const exportPromise = service.exportSession('session-1');
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    spawnResult.handlers.close(0, null);

    await expect(exportPromise).rejects.toThrow('OpenCode export exceeds the 64 MB safety limit');
    expect(mocks.readFile).not.toHaveBeenCalled();
    expect(mocks.rm).toHaveBeenCalled();
  });

  it('completes partial file writes before reading the export', async () => {
    const spawnResult = createSpawnResult();
    const service = new SessionExportService(createServer(), 1000);
    const exportPromise = service.exportSession('session-1');
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    const file = await mocks.open.mock.results[0]!.value;
    file.write.mockImplementation(async (_chunk: Buffer, _offset: number, length: number) => ({
      bytesWritten: Math.min(length, 5),
    }));

    spawnResult.proc.stdout.write('{"id":"session-1"}');
    spawnResult.handlers.close(0, null);
    await exportPromise;

    expect(file.write.mock.calls.map((call: unknown[]) => call[1])).toEqual([0, 5, 10, 15]);
    expect(mocks.readFile).toHaveBeenCalledOnce();
  });

  it('times out a file write that stalls after the CLI has closed', async () => {
    vi.useFakeTimers();
    try {
      const spawnResult = createSpawnResult();
      const service = new SessionExportService(createServer(), 1000);
      const exportPromise = service.exportSession('session-1');
      const rejection = expect(exportPromise).rejects.toThrow('OpenCode CLI export timed out');
      await vi.advanceTimersByTimeAsync(0);
      const file = await mocks.open.mock.results[0]!.value;
      file.write.mockImplementation(() => new Promise(() => undefined));
      spawnResult.proc.stdout.write('{"id":"session-1"}');
      spawnResult.handlers.close(0, null);

      await vi.advanceTimersByTimeAsync(3_000);
      await rejection;
      expect(mocks.readFile).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops an oversized stream before writing bytes beyond the limit', async () => {
    const spawnResult = createSpawnResult();
    const service = new SessionExportService(createServer(), 1000);
    const exportPromise = service.exportSession('session-1');
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    const file = await mocks.open.mock.results[0]!.value;

    spawnResult.proc.stdout.write(Buffer.alloc(64 * 1024 * 1024));
    await vi.waitFor(() => expect(file.write).toHaveBeenCalled());
    spawnResult.proc.stdout.write(Buffer.from('overflow'));

    await expect(exportPromise).rejects.toThrow('OpenCode export exceeds the 64 MB safety limit');
    expect(file.write).toHaveBeenCalledTimes(1);
    expect(spawnResult.proc.kill).toHaveBeenCalledWith('SIGKILL');
    expect(mocks.readFile).not.toHaveBeenCalled();
    expect(mocks.rm).toHaveBeenCalled();
  });

  it('surfaces CLI stderr failures and still removes the temp directory', async () => {
    const spawnResult = createSpawnResult();
    const service = new SessionExportService(createServer(), 1000);

    const exportPromise = service.exportSession('session-1');
    await vi.waitFor(() => {
      expect(mocks.spawn).toHaveBeenCalledTimes(1);
    });
    spawnResult.handlers.stderr?.(Buffer.from('permission denied\n'));
    spawnResult.handlers.close(1, null);

    await expect(exportPromise).rejects.toThrow('permission denied');
    expect(mocks.showErrorMessage).toHaveBeenCalledWith(
      'Failed to export session: permission denied'
    );
    expect(mocks.readFile).not.toHaveBeenCalled();
    expect(mocks.rm).toHaveBeenCalledWith('/tmp/varro-opencode-export-123', {
      recursive: true,
      force: true,
    });
  });

  it('explains a Windows path rejection and still removes the temp directory', async () => {
    const server = createServer();
    server.resolveCommand.mockReturnValue('C:\\Users\\100%\\npm\\opencode.cmd');
    mocks.spawn.mockImplementationOnce(() => {
      throw Object.assign(
        new TypeError('The command and the file it resolves to cannot contain ^ or % on Windows'),
        { code: 'ERR_INVALID_ARG_VALUE' }
      );
    });
    const service = new SessionExportService(server, 1000);

    await expect(service.exportSession('session-1')).rejects.toThrow('Set varro.server.command');

    expect(mocks.showErrorMessage).toHaveBeenCalledWith(
      'Failed to export session: Cannot start OpenCode from C:\\Users\\100%\\npm\\opencode.cmd: The command and the file it resolves to cannot contain ^ or % on Windows. Set varro.server.command in user or remote settings to the full path of an OpenCode executable whose path has no ^, %, double quotes, line breaks, or trailing dot or space.'
    );
    expect(mocks.rm).toHaveBeenCalledWith('/tmp/varro-opencode-export-123', {
      recursive: true,
      force: true,
    });
  });

  it('retains only a bounded tail of CLI stderr', async () => {
    const spawnResult = createSpawnResult();
    const service = new SessionExportService(createServer(), 1000);

    const exportPromise = service.exportSession('session-1');
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    spawnResult.handlers.stderr?.(Buffer.from(`discarded-prefix\n${'x'.repeat(70 * 1024)}`));
    spawnResult.handlers.stderr?.(Buffer.from('\nactionable-tail\n'));
    spawnResult.handlers.close(1, null);

    await expect(exportPromise).rejects.toThrow(
      /^\[Earlier OpenCode CLI output omitted\]\n.*actionable-tail$/s
    );
  });

  it('rejects a session from another workspace before spawning the CLI', async () => {
    const server = createServer();
    server.request.mockResolvedValue({ id: 'session-1', directory: '/other' });
    const service = new SessionExportService(server, 1000);

    await expect(service.exportSession('session-1')).rejects.toThrow(
      'Session does not belong to the current workspace'
    );

    expect(server.request).toHaveBeenCalledWith('GET', '/session/session-1', undefined, {
      directory: '/repo',
    });
    expect(mocks.mkdtemp).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.showErrorMessage).toHaveBeenCalledWith(
      'Failed to export session: Session does not belong to the current workspace'
    );
  });

  it('rejects malformed direct session metadata before spawning the CLI', async () => {
    const server = createServer();
    server.request.mockResolvedValue({ directory: '/repo' } as never);
    const service = new SessionExportService(server, 1000);

    await expect(service.exportSession('session-1')).rejects.toThrow(
      'Session does not belong to the current workspace'
    );

    expect(server.request).toHaveBeenCalledWith('GET', '/session/session-1', undefined, {
      directory: '/repo',
    });
    expect(mocks.mkdtemp).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('rejects a mismatched direct session ID before spawning the CLI', async () => {
    const server = createServer();
    server.request.mockResolvedValue({ id: 'session-2', directory: '/repo' });
    const service = new SessionExportService(server, 1000);

    await expect(service.exportSession('session-1')).rejects.toThrow(
      'Session does not belong to the current workspace'
    );

    expect(server.request).toHaveBeenCalledWith('GET', '/session/session-1', undefined, {
      directory: '/repo',
    });
    expect(mocks.mkdtemp).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('authorizes a session beyond the default list page with direct lookup', async () => {
    const spawnResult = createSpawnResult();
    const server = createServer();
    server.request.mockImplementation(async (_method: string, path: string) => {
      if (path === '/session/session-101') {
        return { id: 'session-101', directory: '/repo' };
      }
      if (path === '/session') {
        return Array.from({ length: 100 }, (_, index) => ({
          id: `session-${index + 1}`,
          directory: '/repo',
        }));
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    const service = new SessionExportService(server, 1000);

    const exportPromise = service.exportSession('session-101');
    await vi.waitFor(() => expect(server.request).toHaveBeenCalled());
    if (server.request.mock.calls[0]?.[1] === '/session/session-101') {
      await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
      spawnResult.handlers.close(0, null);
    }
    await exportPromise;

    expect(server.request).toHaveBeenCalledWith('GET', '/session/session-101', undefined, {
      directory: '/repo',
    });
  });

  it('exports an explicitly scoped sibling-root session', async () => {
    const spawnResult = createSpawnResult();
    const server = createServer();
    server.request.mockResolvedValue({ id: 'session-b', directory: '/repo-b' });
    const service = new SessionExportService(server, 1000);

    const exportPromise = service.exportSession('session-b', '/repo-b');
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    spawnResult.handlers.close(0, null);
    await exportPromise;

    expect(server.request).toHaveBeenCalledWith('GET', '/session/session-b', undefined, {
      directory: '/repo-b',
    });
    expect(mocks.spawn).toHaveBeenCalledWith(
      'opencode',
      ['export', 'session-b'],
      expect.objectContaining({ cwd: '/repo-b' })
    );
  });

  it('exports without workspace isolation in a folderless window', async () => {
    const spawnResult = createSpawnResult();
    const server = {
      ...createServer(),
      getWorkspaceCwd: vi.fn(() => undefined),
    };
    const service = new SessionExportService(server, 1000);

    const exportPromise = service.exportSession('session-1');
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    spawnResult.handlers.close(0, null);
    await exportPromise;

    expect(server.request).not.toHaveBeenCalled();
    expect(mocks.spawn).toHaveBeenCalledWith(
      'opencode',
      ['export', 'session-1'],
      expect.objectContaining({ cwd: undefined })
    );
  });

  it('settles and cleans up after bounded escalation when close never arrives', async () => {
    vi.useFakeTimers();
    try {
      const spawnResult = createSpawnResult();
      const service = new SessionExportService(createServer(), 1000);
      const exportPromise = service.exportSession('session-1');
      const rejection = expect(exportPromise).rejects.toThrow('OpenCode CLI export timed out');

      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.spawn).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(1_000);
      expect(spawnResult.proc.kill).toHaveBeenCalledWith('SIGTERM');
      expect(mocks.rm).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_000);
      expect(spawnResult.proc.kill).toHaveBeenCalledWith('SIGKILL');
      expect(mocks.rm).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_000);
      await rejection;
      expect(mocks.rm).toHaveBeenCalledWith('/tmp/varro-opencode-export-123', {
        recursive: true,
        force: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('force-terminates descendants before cleanup when the wrapper closes on timeout', async () => {
    vi.useFakeTimers();
    try {
      const spawnResult = createSpawnResult();
      const service = new SessionExportService(createServer(), 1000);
      const exportPromise = service.exportSession('session-1');
      const rejection = expect(exportPromise).rejects.toThrow('OpenCode CLI export timed out');

      await vi.advanceTimersByTimeAsync(1_000);
      spawnResult.handlers.close(null, 'SIGTERM');
      await vi.advanceTimersByTimeAsync(0);

      expect(spawnResult.proc.kill).toHaveBeenCalledWith('SIGKILL');
      expect(mocks.rm).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(500);
      await rejection;
      expect(mocks.rm).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('signals the POSIX process group so wrapper descendants are terminated', async () => {
    if (process.platform === 'win32') return;
    vi.useFakeTimers();
    const processKill = vi.spyOn(process, 'kill').mockReturnValue(true);
    try {
      const spawnResult = createSpawnResult();
      Object.assign(spawnResult.proc, { pid: 4_242 });
      const service = new SessionExportService(createServer(), 1000);
      const exportPromise = service.exportSession('session-1');
      const rejection = expect(exportPromise).rejects.toThrow('OpenCode CLI export timed out');

      await vi.advanceTimersByTimeAsync(1_000);
      expect(processKill).toHaveBeenCalledWith(-4_242, 'SIGTERM');
      expect(mocks.spawn).toHaveBeenCalledWith(
        'opencode',
        ['export', 'session-1'],
        expect.objectContaining({ detached: true })
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(processKill).toHaveBeenCalledWith(-4_242, 'SIGKILL');
      await vi.advanceTimersByTimeAsync(1_000);
      await rejection;
    } finally {
      processKill.mockRestore();
      vi.useRealTimers();
    }
  });
});
