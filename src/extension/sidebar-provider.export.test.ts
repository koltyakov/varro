/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- These export tests inspect controlled provider internals and deliberately verify opaque response representations. */
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createServer,
  createSidebarProviderInstance,
  getSpawnMock,
  getVscodeMock,
  loadSidebarProvider,
  waitFor,
} from './sidebar-provider.test-support';

const vscodeMock = getVscodeMock();
const spawnMock = getSpawnMock();

function createExportServer(apiVersion: 1 | 2 = 1) {
  return createServer({
    apiVersion,
    url: 'http://127.0.0.1:54321',
    request: vi.fn(async (method: string, path: string) => {
      if (method === 'GET' && path === '/session/session-1') {
        return { id: 'session-1', directory: '/repo' };
      }
      if (method === 'GET' && path === '/api/experimental/session/session-1/export') {
        return { data: { info: { id: 'session-1', directory: '/repo' }, messages: [] } };
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    }),
    resolveCommand: vi.fn(() => 'opencode'),
    getWorkspaceCwd: vi.fn(() => '/repo'),
  });
}

function mockExportProcess() {
  const stdout = new PassThrough();
  const closeHandlers: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  spawnMock.mockReturnValue({
    stdout,
    stderr: { on: vi.fn() },
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      if (event === 'close') {
        closeHandlers.push((code, signal) => {
          stdout.end();
          (handler as (code: number | null, signal: NodeJS.Signals | null) => void)(code, signal);
        });
      }
    }),
  });
  return { stdout, closeHandlers };
}

describe('SidebarProvider export flows', () => {
  beforeEach(async () => {
    // The shared hook resets modules. Load the provider before the export test's deadline
    // so a slow Windows cold import cannot leave an export running into the next case.
    await loadSidebarProvider();
  });

  it.each([1, 2] as const)('exports a V%i session and opens the result', async (apiVersion) => {
    const { stdout, closeHandlers } = mockExportProcess();

    const { provider } = await createSidebarProviderInstance({
      server: createExportServer(apiVersion),
    });

    const exportPromise = provider.handleMessage({
      type: 'session/export',
      payload: { sessionId: 'session-1' },
    });

    if (apiVersion === 1) {
      await waitFor(() => {
        expect(spawnMock).toHaveBeenCalledTimes(1);
        expect(closeHandlers).toHaveLength(1);
      });
      stdout.write('{"id":"session-1"}');
      closeHandlers[0]?.(0, null);
    }
    await exportPromise;

    if (apiVersion === 1) {
      expect(spawnMock).toHaveBeenCalledWith(
        'opencode',
        ['export', 'session-1'],
        expect.objectContaining({ cwd: '/repo' })
      );
    } else {
      expect(spawnMock).not.toHaveBeenCalled();
    }
    expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith({
      language: 'json',
      content:
        apiVersion === 1
          ? '{"id":"session-1"}'
          : JSON.stringify(
              {
                info: { id: 'session-1', directory: '/repo' },
                messages: [],
              },
              null,
              2
            ),
    });
    expect(vscodeMock.window.showTextDocument).toHaveBeenCalled();
  });

  it('exports through a temp file to avoid stdout truncation', async () => {
    const { stdout, closeHandlers } = mockExportProcess();

    const { provider } = await createSidebarProviderInstance({
      server: createExportServer(),
    });

    const exportPromise = provider.handleMessage({
      type: 'session/export',
      payload: { sessionId: 'session-1' },
    });

    await waitFor(() => {
      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(closeHandlers).toHaveLength(1);
    });
    const options = spawnMock.mock.calls[0]?.[2] as { stdio?: unknown[] } | undefined;
    expect(Array.isArray(options?.stdio)).toBe(true);
    expect(options?.stdio?.[0]).toBe('ignore');
    expect(options?.stdio?.[1]).toBe('pipe');
    expect(options?.stdio?.[2]).toBe('pipe');
    const content = `{"items":[{"id":1,"text":"${'x'.repeat(70_000)}"}]}`;
    stdout.write(content);
    closeHandlers[0]?.(0, null);
    await exportPromise;

    expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith({
      language: 'json',
      content,
    });
  });

  it('preserves every chunk of export stdout before opening the result', async () => {
    const { stdout, closeHandlers } = mockExportProcess();
    const { provider } = await createSidebarProviderInstance({ server: createExportServer() });
    const exportPromise = provider.handleMessage({
      type: 'session/export',
      payload: { sessionId: 'session-1' },
    });

    await waitFor(() => expect(closeHandlers).toHaveLength(1));
    const chunks = ['{"items":[', '{"id":1,"text":"', 'x'.repeat(70_000), '"}]}'];
    for (const chunk of chunks) stdout.write(chunk);
    expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
    closeHandlers[0]?.(0, null);
    await exportPromise;

    expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith({
      language: 'json',
      content: chunks.join(''),
    });
    expect(vscodeMock.window.showErrorMessage).not.toHaveBeenCalled();
  });

  it('escalates a hung export once even when the wrapper closes after each signal', async () => {
    let closeHandler: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
    let closes = 0;
    const proc = {
      stdout: new PassThrough(),
      stderr: { on: vi.fn() },
      once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        if (event === 'close') {
          closeHandler = handler as (code: number | null, signal: NodeJS.Signals | null) => void;
        }
      }),
      // Close after each signal, but stop after a few so a missing guard shows up as extra
      // kill calls rather than an endless signal loop.
      kill: vi.fn((signal: NodeJS.Signals) => {
        if (closes++ < 3) queueMicrotask(() => closeHandler?.(null, signal));
        return true;
      }),
      exitCode: null,
      signalCode: null,
    };
    spawnMock.mockReturnValue(proc);
    const { provider } = await createSidebarProviderInstance({ server: createExportServer() });
    const exportService = provider as unknown as {
      sessionExportService: { exportTimeoutMs: number };
    };
    exportService.sessionExportService.exportTimeoutMs = 10;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const exporting = provider.handleMessage({
        type: 'session/export',
        payload: { sessionId: 'session-1' },
      });
      // Timeout (10 ms), then the post-close settle delay (500 ms on every platform).
      await vi.advanceTimersByTimeAsync(510);
      await exporting;

      // The close after SIGKILL must not signal again.
      expect(proc.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
      expect(vscodeMock.window.showErrorMessage).toHaveBeenCalledWith(
        'Failed to export session: OpenCode CLI export timed out'
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
