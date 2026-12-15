/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-module-mocking, anti-slop/require-safety-comment-for-type-assertion -- These tests verify import-time error reporting with partial VS Code output and telemetry fixtures. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type ShowMessageMock = (message: string, ...items: string[]) => Promise<string | undefined>;

const { loggerMock, vscodeMock } = vi.hoisted(() => ({
  loggerMock: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    show: vi.fn(),
  },
  vscodeMock: {
    window: {
      showInformationMessage: vi.fn<ShowMessageMock>(() => Promise.resolve(undefined)),
      showWarningMessage: vi.fn<ShowMessageMock>(() => Promise.resolve(undefined)),
      showErrorMessage: vi.fn<ShowMessageMock>(() => Promise.resolve(undefined)),
    },
    env: {
      openExternal: vi.fn(() => Promise.resolve(true)),
    },
    commands: {
      executeCommand: vi.fn(() => Promise.resolve(undefined)),
    },
    Uri: {
      parse: vi.fn((value: string) => ({ value })),
    },
  },
}));

vi.mock('./logger', () => ({ logger: loggerMock }));
vi.mock('vscode', () => vscodeMock);

import { ErrorHub } from './error-hub';

/** The awaited step settles within a few ticks, so poll tightly instead of idling for 50 ms. */
function waitFor(check: () => void | Promise<void>) {
  return vi.waitFor(check, { interval: 1 });
}

describe('ErrorHub', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-24T00:00:00.000Z'));
  });

  it('deduplicates recent errors but prunes expired keys', () => {
    const hub = new ErrorHub();

    hub.report({ code: 'generic', message: 'first' });
    hub.report({ code: 'generic', message: 'first' });

    expect(vscodeMock.window.showErrorMessage).toHaveBeenCalledTimes(1);
    expect((hub as unknown as { recentKeys: Map<string, number> }).recentKeys.size).toBe(1);

    vi.advanceTimersByTime(11_000);

    hub.report({ code: 'generic', message: 'second' });

    expect(vscodeMock.window.showErrorMessage).toHaveBeenCalledTimes(2);
    expect((hub as unknown as { recentKeys: Map<string, number> }).recentKeys.size).toBe(1);
  });

  it('routes warning and info reports to the matching logger and toast API', () => {
    const hub = new ErrorHub();

    hub.report({ code: 'generic', message: '  heads up  ', severity: 'warning' });
    hub.report({ code: 'generic', message: 'fyi', severity: 'info' });
    hub.report({ code: 'generic', message: '   ' });

    expect(loggerMock.warn).toHaveBeenCalledWith('[generic] heads up');
    expect(loggerMock.info).toHaveBeenCalledWith('[generic] fyi');
    expect(vscodeMock.window.showWarningMessage).toHaveBeenCalledWith('heads up');
    expect(vscodeMock.window.showInformationMessage).toHaveBeenCalledWith('fyi');
    expect(vscodeMock.window.showErrorMessage).not.toHaveBeenCalled();
  });

  it('ignores missing or unknown action selections', async () => {
    const hub = new ErrorHub();
    const run = vi.fn();

    vscodeMock.window.showErrorMessage.mockResolvedValueOnce(undefined);
    hub.report({
      code: 'generic',
      message: 'first action set',
      actions: [{ title: 'Retry', run }],
    });

    vscodeMock.window.showErrorMessage.mockResolvedValueOnce('Something else');
    hub.report({
      code: 'generic',
      message: 'second action set',
      actions: [{ title: 'Retry', run }],
    });

    await Promise.resolve();

    expect(run).not.toHaveBeenCalled();
    expect(loggerMock.error).toHaveBeenCalledWith('[generic] first action set');
    expect(loggerMock.error).toHaveBeenCalledWith('[generic] second action set');
  });

  it('logs rejected async actions and thrown sync actions', async () => {
    const hub = new ErrorHub();

    vscodeMock.window.showErrorMessage.mockResolvedValueOnce('Retry');
    hub.report({
      code: 'generic',
      message: 'async failure',
      actions: [
        {
          title: 'Retry',
          run: () => Promise.reject(new Error('async boom')),
        },
      ],
    });

    vscodeMock.window.showErrorMessage.mockResolvedValueOnce('Retry');
    hub.report({
      code: 'generic',
      message: 'sync failure',
      actions: [
        {
          title: 'Retry',
          run: () => {
            throw new Error('sync boom');
          },
        },
      ],
    });

    await waitFor(() => {
      expect(loggerMock.error).toHaveBeenCalledWith('ErrorHub action "Retry" failed: async boom');
      expect(loggerMock.error).toHaveBeenCalledWith('ErrorHub action "Retry" threw: sync boom');
    });
  });

  it('clears dedupe state so repeated messages can be shown again immediately', () => {
    const hub = new ErrorHub();

    hub.report({ code: 'generic', message: 'repeat me' });
    hub.clear();
    hub.report({ code: 'generic', message: 'repeat me' });

    expect(vscodeMock.window.showErrorMessage).toHaveBeenCalledTimes(2);
  });

  it('opens Varro setup, the OpenCode site, and logs from the CLI missing actions', async () => {
    const hub = new ErrorHub();

    vscodeMock.window.showErrorMessage.mockResolvedValueOnce('Set up OpenCode');
    hub.reportCliMissing('CLI not found');

    expect(vscodeMock.window.showErrorMessage).toHaveBeenCalledWith(
      'CLI not found',
      'Set up OpenCode',
      'Install instructions',
      'Show logs'
    );
    await waitFor(() => {
      expect(vscodeMock.commands.executeCommand).toHaveBeenCalledExactlyOnceWith(
        'varro.chat.focusInput'
      );
    });

    hub.clear();
    vscodeMock.window.showErrorMessage.mockResolvedValueOnce('Install instructions');
    hub.reportCliMissing('CLI not found');

    await waitFor(() => {
      expect(vscodeMock.Uri.parse).toHaveBeenCalledWith('https://opencode.ai/v2/docs/');
      expect(vscodeMock.env.openExternal).toHaveBeenCalledWith({
        value: 'https://opencode.ai/v2/docs/',
      });
    });

    hub.clear();
    vscodeMock.window.showErrorMessage.mockResolvedValueOnce('Show logs');
    hub.reportCliMissing('CLI not found');

    await waitFor(() => {
      expect(loggerMock.show).toHaveBeenCalled();
    });
  });
});
