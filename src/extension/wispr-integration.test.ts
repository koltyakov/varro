/* oxlint-disable anti-slop/no-module-mocking -- Unit tests must never open links in an installed Wispr Flow. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface WisprTestEnvironment {
  remoteName: string | undefined;
}

const mocks = vi.hoisted(() => {
  const env: WisprTestEnvironment = { remoteName: undefined };
  return {
    env,
    runFile: vi.fn<(file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>>(),
    stat: vi.fn(),
    readFile: vi.fn<() => Promise<string>>(),
  };
});
vi.mock('node:child_process', () => ({
  execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: mocks.runFile }),
}));
vi.mock('node:fs/promises', () => ({ stat: mocks.stat, readFile: mocks.readFile }));
vi.mock('vscode', () => ({ env: mocks.env }));

import { WisprIntegration } from './wispr-integration';

const originalPlatform = process.platform;
let integration: WisprIntegration;
/** Whether the fake Flow reports an active dictation. */
let dictating: boolean;
let acceptsLinks: boolean;

function links() {
  return mocks.runFile.mock.calls
    .filter(([file]) => file === '/usr/bin/open')
    .map(([, args]) => args.at(-1));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  process.getuid ??= () => 501;
  mocks.env.remoteName = undefined;
  dictating = false;
  acceptsLinks = true;
  mocks.stat.mockResolvedValue({ isDirectory: () => true });
  mocks.readFile.mockImplementation(async () =>
    JSON.stringify({ prefs: { activeDictationSession: dictating ? { uuid: '1' } : null } })
  );
  mocks.runFile.mockImplementation(async (_file, args) => {
    if (acceptsLinks && args.at(-1) === 'wispr-flow://start-hands-free') dictating = true;
    return { stdout: '', stderr: '' };
  });
  integration = new WisprIntegration();
});
afterEach(() => {
  integration.dispose();
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  vi.useRealTimers();
});

describe('WisprIntegration', () => {
  it('does no work on remote hosts or other platforms', async () => {
    mocks.env.remoteName = 'ssh-remote';
    expect(await integration.request('start')).toMatchObject({ available: false });
    mocks.env.remoteName = undefined;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    expect(await integration.request('start')).toMatchObject({ available: false });
    expect(mocks.stat).not.toHaveBeenCalled();
    expect(mocks.runFile).not.toHaveBeenCalled();
  });

  it('never launches Flow when it is missing or closed', async () => {
    mocks.stat.mockRejectedValue(new Error('missing'));
    expect(await integration.request('status')).toMatchObject({ available: false, running: false });
    mocks.stat.mockResolvedValue({ isDirectory: () => true });
    mocks.runFile.mockRejectedValue(Object.assign(new Error('no match'), { code: 1 }));
    expect(await integration.request('start')).toMatchObject({
      available: true,
      running: false,
      state: 'idle',
      error: expect.stringContaining('Open Wispr Flow'),
    });
    expect(links()).toEqual([]);
  });

  it('opens links in the background and follows a dictation until it is pasted', async () => {
    const onStart = vi.fn();
    expect(await integration.request('start', onStart)).toMatchObject({ state: 'recording' });
    expect(mocks.runFile).toHaveBeenLastCalledWith(
      '/usr/bin/open',
      ['-g', '-a', '/Applications/Wispr Flow.app', 'wispr-flow://start-hands-free'],
      expect.anything()
    );
    const onStop = vi.fn();
    expect(await integration.request('stop', onStop)).toMatchObject({ state: 'processing' });
    expect(links()).toEqual(['wispr-flow://start-hands-free', 'wispr-flow://stop-hands-free']);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onStop).not.toHaveBeenCalled();
    dictating = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onStop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ state: 'idle' }));
    expect(onStart).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports a dictation that the user ends in Flow, and does not stop it twice', async () => {
    const onState = vi.fn();
    await integration.request('start', onState);
    dictating = false;
    // A partly written settings file is not evidence that the dictation ended.
    mocks.readFile.mockResolvedValueOnce('{"prefs":');
    await vi.advanceTimersByTimeAsync(500);
    expect(onState).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(onState).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ state: 'idle' }));
    expect(await integration.request('stop')).toMatchObject({ state: 'idle' });
    expect(links()).toEqual(['wispr-flow://start-hands-free']);
  });

  it('explains a start that Flow did not accept', async () => {
    acceptsLinks = false;
    const start = integration.request('start');
    await vi.advanceTimersByTimeAsync(5_100);
    expect(await start).toMatchObject({
      state: 'idle',
      error: expect.stringContaining('choose Allow'),
    });
  });

  it('leaves dictation in other apps alone', async () => {
    dictating = true;
    expect(await integration.request('status')).toMatchObject({ state: 'idle' });
    expect(await integration.request('start')).toMatchObject({
      state: 'idle',
      error: expect.stringContaining('busy'),
    });
    expect(links()).toEqual([]);
  });

  it('cannot cancel and keeps showing the recording', async () => {
    await integration.request('start');
    expect(await integration.request('cancel')).toMatchObject({
      state: 'recording',
      error: expect.stringContaining('Cancel this dictation'),
    });
    expect(links()).toEqual(['wispr-flow://start-hands-free']);
  });
});
