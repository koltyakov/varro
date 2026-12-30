/* oxlint-disable anti-slop/no-module-mocking -- Dictation discovery and CLI tests must never activate installed apps or microphones. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecFileOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { delimiter, join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { JsonObject } from '../shared/type-utils';

interface TestEnvironment {
  remoteName?: string;
}

interface HexFixture {
  state: 'idle' | 'recording' | 'transcribing' | 'unknown';
  running: boolean;
}

const mocks = vi.hoisted(() => {
  const env: TestEnvironment = {};
  const capture: HexFixture = { state: 'idle', running: true };
  return {
    env,
    capture,
    stat: vi.fn(),
    access: vi.fn(),
    readFile: vi.fn(),
    spawn: vi.fn(),
    runFile:
      vi.fn<
        (
          file: string,
          args: string[],
          options: ExecFileOptions
        ) => Promise<{ stdout: string; stderr: string }>
      >(),
  };
});
vi.mock('node:child_process', () => ({
  spawn: mocks.spawn,
  execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: mocks.runFile }),
}));
vi.mock('node:fs/promises', () => ({
  stat: mocks.stat,
  access: mocks.access,
  readFile: mocks.readFile,
}));
vi.mock('vscode', () => ({
  env: mocks.env,
}));

import { DictationIntegration } from './dictation-integration';
import { HandyIntegration } from './handy-integration';
import { HexIntegration } from './hex-integration';

function output(reply: JsonObject) {
  return { stdout: JSON.stringify({ version: 4, ...reply }), stderr: '' };
}

function statusOutput() {
  return output({
    status: 'status',
    listener: { running: mocks.capture.running },
    capture: { state: mocks.capture.state },
  });
}

function refusal(code: string, message: string) {
  return Object.assign(new Error(message), {
    code: code === 'not-running' ? 3 : 1,
    ...output({ status: 'error', code, message }),
  });
}

const originalPlatform = process.platform;
beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  mocks.env.remoteName = undefined;
  mocks.capture.state = 'idle';
  mocks.capture.running = true;
  mocks.stat.mockResolvedValue({ isFile: () => true });
  mocks.access.mockResolvedValue(undefined);
  mocks.runFile.mockImplementation(async (_file, args) => {
    if (args[0] === 'status') return statusOutput();
    mocks.capture.state =
      args[1] === 'start' ? 'recording' : args[1] === 'stop' ? 'transcribing' : 'idle';
    return output({ status: 'done', changed: true });
  });
});
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('HexIntegration', () => {
  it('does no discovery or CLI work on remote hosts or after disposal', async () => {
    const integration = new HexIntegration();
    mocks.env.remoteName = 'ssh-remote';
    expect(await integration.request('start')).toMatchObject({ available: false, running: false });
    mocks.env.remoteName = undefined;
    integration.dispose();
    await integration.request('start');
    expect(mocks.stat).not.toHaveBeenCalled();
    expect(mocks.runFile).not.toHaveBeenCalled();
  });

  it('discovers the macOS executable and reads JSON status without starting Hex or watching', async () => {
    expect(await new HexIntegration().request('status')).toMatchObject({
      available: true,
      running: true,
      state: 'idle',
    });
    expect(mocks.runFile).toHaveBeenCalledExactlyOnceWith(
      '/Applications/Hex.app/Contents/MacOS/hex',
      ['status', '--json'],
      {
        timeout: 2000,
        maxBuffer: 1048576,
        windowsHide: true,
      }
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not run commands when missing or not running', async () => {
    const integration = new HexIntegration();
    mocks.stat.mockRejectedValue(new Error('missing'));
    expect(await integration.request('start')).toMatchObject({ available: false, running: false });
    expect(mocks.runFile).not.toHaveBeenCalled();
    mocks.stat.mockResolvedValue({ isFile: () => true });
    mocks.runFile.mockRejectedValue(refusal('not-running', 'Hex is not running'));
    const stopped = await integration.request('status');
    expect(stopped).toMatchObject({
      available: true,
      running: false,
      state: 'idle',
    });
    expect(stopped.disabledReason).toBeUndefined();
    expect(await integration.request('start')).toMatchObject({
      running: false,
      error: expect.stringContaining('Start Hex'),
    });
    expect(mocks.runFile.mock.calls.every(([, args]) => args[0] === 'status')).toBe(true);
  });

  it('explains why an open Hex cannot dictate and recovers when the listener starts', async () => {
    const integration = new HexIntegration();
    // Hex 3.9.1 answers status even while macOS Accessibility access is missing.
    const waiting = output({
      version: 6,
      status: 'status',
      listener: { running: false, status: 'Waiting for setup' },
      capture: { state: 'idle' },
      permissions: {
        ready: false,
        microphone: 'ready',
        accessibility: 'needs-settings',
        transcription_model: true,
      },
    });
    mocks.runFile.mockResolvedValueOnce(waiting).mockResolvedValueOnce(waiting);
    const blocked = await integration.request('status');
    expect(blocked).toMatchObject({
      available: true,
      running: false,
      disabledReason: 'Turn on Hex in System Settings → Privacy & Security → Accessibility.',
    });
    expect(blocked.error).toBeUndefined();
    expect(await integration.request('start')).toMatchObject({
      running: false,
      error: blocked.disabledReason,
    });
    expect(mocks.runFile.mock.calls.map(([, args]) => args)).toEqual([
      ['status', '--json'],
      ['status', '--json'],
    ]);
    const ready = await integration.request('status');
    expect(ready.running).toBe(true);
    expect(ready.disabledReason).toBeUndefined();
  });

  it.each([
    ['Waiting for setup', { microphone: 'needs-settings' }, 'Microphone'],
    ['Waiting for setup', { accessibility: 'needs-restart' }, 'reopen Hex'],
    ['Waiting for setup', { microphone: 'needs-request' }, 'microphone'],
    ['Waiting for setup', { transcription_model: false }, 'transcription model'],
    ['Waiting for setup', undefined, 'setup'],
    ['No microphone', undefined, 'microphone'],
    [undefined, undefined, 'dictation settings'],
  ] as const)('explains an inactive listener (%s, %j)', async (status, permissions, reason) => {
    mocks.runFile.mockResolvedValueOnce(
      output({
        status: 'status',
        listener: { running: false, status },
        capture: { state: 'unknown' },
        permissions,
      })
    );
    expect(await new HexIntegration().request('start')).toMatchObject({
      running: false,
      error: expect.stringContaining(reason),
    });
    expect(mocks.runFile).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['start', 'recording'],
    ['stop', 'processing'],
    ['cancel', 'idle'],
  ] as const)('runs explicit %s with fixed arguments and observes %s', async (action, state) => {
    const integration = new HexIntegration();
    expect(await integration.request(action)).toMatchObject({
      available: true,
      running: true,
      state,
    });
    expect(mocks.runFile).toHaveBeenNthCalledWith(
      2,
      '/Applications/Hex.app/Contents/MacOS/hex',
      ['dictation', action, '--json'],
      {
        timeout: 12000,
        maxBuffer: 1048576,
        windowsHide: true,
      }
    );
    expect(mocks.runFile.mock.calls.map(([, args]) => args)).toEqual([
      ['status', '--json'],
      ['dictation', action, '--json'],
      ['status', '--json'],
    ]);
  });

  it('finds Linux executables on absolute PATH entries only', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    // Exercise shell syntax without using Windows' PATH separator.
    const directory = '/custom/bin with spaces&safe';
    vi.stubEnv('PATH', `.${delimiter}${directory}`);
    mocks.stat.mockImplementation(async (path: string) => {
      if (path === join(directory, 'hex')) return { isFile: () => true };
      throw new Error('missing');
    });
    expect(await new HexIntegration().request('start')).toMatchObject({ available: true });
    expect(mocks.stat).not.toHaveBeenCalledWith('hex');
    expect(mocks.runFile).toHaveBeenNthCalledWith(
      2,
      join(directory, 'hex'),
      ['dictation', 'start', '--json'],
      expect.any(Object)
    );
  });

  it('finds the managed Windows version without starting a shell', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.stubEnv('APPDATA', '/roaming');
    mocks.readFile.mockResolvedValue('0.0.0-dev-456\r\n');
    expect(await new HexIntegration().request('status')).toMatchObject({ available: true });
    expect(mocks.readFile).toHaveBeenCalledWith(join('/roaming', 'hex/current-version'), 'utf8');
    expect(mocks.runFile.mock.calls[0]?.[0]).toBe(
      join('/roaming', 'hex/versions/0.0.0-dev-456/hex.exe')
    );
  });

  it.each(['..', '.', '../outside', 'version/../../outside', 'x'.repeat(129)])(
    'rejects unsafe Windows version pointer %s',
    async (version) => {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      vi.stubEnv('APPDATA', '/roaming');
      vi.stubEnv('PATH', 'relative');
      mocks.readFile.mockResolvedValue(version);
      expect(await new HexIntegration().request('status')).toMatchObject({ available: false });
      expect(mocks.stat).not.toHaveBeenCalled();
    }
  );

  it('reports structured command refusals without retrying or toggling', async () => {
    mocks.runFile
      .mockResolvedValueOnce(statusOutput())
      .mockRejectedValueOnce(refusal('not-ready', 'Microphone permission is required'));
    expect(await new HexIntegration().request('start')).toMatchObject({
      error: expect.stringContaining('Microphone permission is required'),
      state: 'idle',
    });
    expect(mocks.runFile).toHaveBeenCalledTimes(2);
  });

  it('treats silent discarded recordings as finished rather than a command failure', async () => {
    mocks.runFile
      .mockResolvedValueOnce(statusOutput())
      .mockRejectedValueOnce(refusal('discarded', 'No speech'));
    const result = await new HexIntegration().request('stop');
    expect(result.state).toBe('idle');
    expect(result.error).toBeUndefined();
  });

  it.each([
    'not JSON',
    '{}',
    '{"version":4,"status":"status","listener":{"running":true},"capture":{"state":"invented"}}',
  ])('reports incompatible or malformed replies without recording', async (stdout) => {
    mocks.runFile.mockResolvedValue({ stdout, stderr: '' });
    expect((await new HexIntegration().request('start')).error).toBeTypeOf('string');
    expect(mocks.runFile).toHaveBeenCalledTimes(1);
  });

  it('preserves command timeout diagnostics and never retries delivery', async () => {
    mocks.runFile
      .mockResolvedValueOnce(statusOutput())
      .mockRejectedValueOnce(Object.assign(new Error('timed out'), { stdout: '' }));
    expect((await new HexIntegration().request('start')).error).toContain('timed out');
    expect(mocks.runFile).toHaveBeenCalledTimes(2);
  });

  it('does not activate after disposal during discovery or a late filesystem read', async () => {
    const integration = new HexIntegration();
    mocks.stat.mockImplementationOnce(async () => {
      integration.dispose();
      return { isFile: () => true };
    });
    await integration.request('start');
    expect(mocks.runFile).not.toHaveBeenCalled();
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    try {
      mocks.stat.mockImplementationOnce(async () => {
        controller.abort(new Error('discovery expired'));
        return { isFile: () => true };
      });
      expect((await new HexIntegration().request('start')).error).toContain('discovery expired');
      expect(mocks.runFile).not.toHaveBeenCalled();
    } finally {
      timeout.mockRestore();
    }
  });

  it('watches explicit dictation through external finish and transcription, then stops at idle', async () => {
    const integration = new HexIntegration();
    const notify = vi.fn();
    await integration.request('start', notify);
    await vi.advanceTimersByTimeAsync(1000);
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'recording' }));
    mocks.capture.state = 'transcribing';
    await vi.advanceTimersByTimeAsync(1000);
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'processing' }));
    mocks.capture.state = 'idle';
    await vi.advanceTimersByTimeAsync(1000);
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'idle' }));
    expect(vi.getTimerCount()).toBe(0);
    integration.dispose();
  });

  it('does not take ownership when another window wins the race to start Hex', async () => {
    const integration = new HexIntegration();
    mocks.runFile
      .mockResolvedValueOnce(statusOutput())
      .mockResolvedValueOnce(output({ status: 'done', changed: false }));
    mocks.capture.state = 'recording';
    expect(await integration.request('start')).toMatchObject({ running: false, state: 'idle' });
    await integration.request('cancel');
    expect(mocks.runFile.mock.calls.filter(([, args]) => args[0] === 'dictation')).toHaveLength(1);
    integration.dispose();
  });

  it('does not publish an old in-flight observation after cancellation or disposal', async () => {
    const integration = new HexIntegration();
    const notify = vi.fn();
    await integration.request('start', notify);
    let release: ((value: { stdout: string; stderr: string }) => void) | undefined;
    mocks.runFile.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    await vi.advanceTimersByTimeAsync(1000);
    await integration.request('cancel', notify);
    release?.(
      output({ status: 'status', listener: { running: true }, capture: { state: 'recording' } })
    );
    await Promise.resolve();
    expect(notify).not.toHaveBeenCalled();
    await integration.request('start', notify);
    integration.dispose();
    await vi.advanceTimersByTimeAsync(5000);
    expect(notify).not.toHaveBeenCalled();
  });
});

describe('continuous Hex dictation', () => {
  const voice = new Float32Array(8000).fill(0.2);
  const silence = new Float32Array(9600); // 600 ms at 16 kHz
  const target = { viewId: 'sidebar', requestId: 'start', onPhrase: vi.fn() };
  const end = { ...target, requestId: 'stop', recordingId: 'start' };
  const start = vi.fn();
  const cancel = vi.fn();
  const close = vi.fn();
  const transcribe = vi.fn();
  const capabilities = vi.fn();
  const models = vi.fn();
  const heartbeat = vi.fn();
  const network = vi.fn<(url: string, options: RequestInit) => Promise<Response>>();
  const helper = {
    type: 'ready',
    pid: 123,
    apiVersion: '2',
    token: 'hex_helper',
    url: 'http://127.0.0.1:4568',
  };
  let audio: ReadableStream<Uint8Array>;
  let integration: DictationIntegration;
  let releaseAudio: () => void;
  // Dictation 6 is a capture started before Hex has opened its microphone.
  const cold = { id: 6, ownerToken: 'hex_cold', sampleRate: 0 };
  let coldAudio: ReadableStreamDefaultController<Uint8Array>;
  let received: Promise<void>;
  const observed = vi.fn();

  function deferTranscription() {
    let resolve: (result: { transcript: string }) => void;
    transcribe.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      })
    );
    return (transcript: string) => resolve({ transcript });
  }

  function microphone(...chunks: Float32Array[]) {
    let ready: () => void;
    received = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const pieces = chunks.flatMap((chunk) => {
      const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      return [bytes.subarray(0, 3), bytes.subarray(3)];
    });
    audio = new ReadableStream(
      {
        start(controller) {
          releaseAudio = () => controller.close();
        },
        pull(controller) {
          const piece = pieces.shift();
          if (piece) controller.enqueue(piece);
          else ready();
        },
      },
      { highWaterMark: 0 }
    );
  }

  function spawnHelper(ready: JsonObject) {
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      pid: helper.pid,
      exitCode: null,
      signalCode: null,
      stdout,
      stdin: Object.assign(new EventEmitter(), {
        end: () => {
          close();
          queueMicrotask(() => child.emit('close'));
        },
      }),
    });
    queueMicrotask(() => {
      stdout.write('  ');
      stdout.write(`${JSON.stringify(ready)}\n`);
    });
    return child;
  }

  beforeEach(() => {
    vi.spyOn(HandyIntegration.prototype, 'request').mockResolvedValue({
      available: false,
      running: false,
      state: 'idle',
    });
    mocks.runFile.mockImplementation(async (_file, args) => {
      if (args[0] === 'dictation') {
        mocks.capture.state = args[1] === 'start' ? 'recording' : 'idle';
        return output({ status: 'done' });
      }
      return output({
        status: 'status',
        version: 6,
        listener: { running: true },
        capture: { state: mocks.capture.state },
        model: { id: 'parakeet_unified_en', language: 'en', installed: true },
      });
    });
    mocks.readFile.mockResolvedValue(
      JSON.stringify({ apiVersion: '2', port: 4567, token: 'hex_desktop' })
    );
    mocks.spawn.mockImplementation(() => spawnHelper(helper));
    start.mockResolvedValue({ id: 7, ownerToken: 'hex_recording', sampleRate: 16000 });
    capabilities.mockReturnValue({ serviceCapture: true });
    models.mockReturnValue([{ id: 'parakeet_unified_en', installed: true }]);
    vi.stubGlobal('fetch', network);
    network.mockImplementation(async (url, options) => {
      const { pathname, searchParams, origin } = new URL(url);
      const headers = new Headers(options.headers);
      if (options.redirect !== 'error') throw new Error('Unexpected redirect policy');
      if (origin === helper.url && headers.get('authorization') === 'Bearer hex_helper') {
        if (pathname === '/models') return Response.json(models());
        if (pathname === '/transcriptions' && options.method === 'POST')
          return Response.json(
            await transcribe({
              model: searchParams.get('model'),
              language: searchParams.get('language'),
              audio: { data: options.body, contentType: headers.get('content-type') },
            })
          );
      }
      if (
        origin !== 'http://127.0.0.1:4567' ||
        headers.get('authorization') !== 'Bearer hex_desktop'
      )
        throw new Error('Wrong desktop endpoint');
      if (pathname === '/capabilities') return Response.json(capabilities());
      if (pathname === '/dictations' && options.method === 'POST')
        return Response.json(await start(JSON.parse(String(options.body))), { status: 201 });
      if (pathname.startsWith('/dictations/6/')) {
        if (headers.get('x-hex-dictation-token') !== 'hex_cold') throw new Error('Wrong capture');
        if (pathname === '/dictations/6/audio') {
          options.signal?.addEventListener('abort', () => coldAudio.error(options.signal?.reason), {
            once: true,
          });
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                coldAudio = controller;
              },
            }),
            { headers: { 'content-type': 'application/octet-stream' } }
          );
        }
        if (pathname === '/dictations/6/cancel') cancel(6);
        else if (pathname === '/dictations/6/heartbeat') heartbeat();
        else throw new Error('Unexpected Hex API request');
        return new Response(null, { status: 204 });
      }
      if (headers.get('x-hex-dictation-token') !== 'hex_recording')
        throw new Error('Wrong capture');
      if (pathname === '/dictations/7/audio') {
        options.signal?.addEventListener('abort', releaseAudio, { once: true });
        return new Response(audio, { headers: { 'content-type': 'application/octet-stream' } });
      }
      if (pathname === '/dictations/7/cancel') cancel(7);
      else if (pathname === '/dictations/7/heartbeat') heartbeat();
      else throw new Error('Unexpected Hex API request');
      return new Response(null, { status: 204 });
    });
    integration = new DictationIntegration();
    microphone(voice, silence, voice);
  });
  afterEach(() => {
    integration.dispose();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('inserts on a pause, stays with the initiating view, then drains the last phrase exactly once', async () => {
    transcribe
      .mockResolvedValueOnce({ transcript: ' First. ' })
      .mockResolvedValueOnce({ transcript: 'Second.' });
    await integration.request('status', undefined, undefined, target);
    expect(network).not.toHaveBeenCalled();
    expect(await integration.request('start', observed, undefined, target)).toMatchObject({
      provider: 'hex',
      state: 'recording',
      recordingId: 'start',
    });
    await received;
    await vi.advanceTimersByTimeAsync(1);
    expect(target.onPhrase.mock.calls).toEqual([['First.']]);
    expect(start).toHaveBeenCalledExactlyOnceWith({ source: 'Varro' });
    expect(mocks.spawn).toHaveBeenCalledExactlyOnceWith(
      '/Applications/Hex.app/Contents/MacOS/hex',
      ['service', '--embedded'],
      expect.any(Object)
    );
    expect(transcribe).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'parakeet_unified_en',
        language: 'en',
        audio: { data: expect.any(Buffer), contentType: 'audio/wav' },
      })
    );
    const other = { ...target, viewId: 'editor' };
    expect(await integration.request('status', undefined, undefined, other)).toMatchObject({
      running: false,
    });
    integration.release(other.viewId);
    await integration.request('cancel', undefined, 'hex', { ...end, recordingId: 'old' });
    expect(await integration.request('status', undefined, undefined, target)).toMatchObject({
      recordingId: 'start',
    });
    expect(cancel).not.toHaveBeenCalled();
    expect(await integration.request('stop', observed, 'hex', end)).toMatchObject({
      state: 'idle',
    });
    expect(target.onPhrase.mock.calls).toEqual([['First.'], ['Second.']]);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    await integration.request('stop', undefined, 'hex', end);
    expect(mocks.runFile.mock.calls.every(([, args]) => args[0] === 'status')).toBe(true);
  });

  it('waits for the first audio, then restarts once when Hex does not know its sample rate', async () => {
    start.mockResolvedValueOnce(cold);
    start.mockResolvedValueOnce({ id: 7, ownerToken: 'hex_recording', sampleRate: 48_000 });
    transcribe.mockResolvedValueOnce({ transcript: 'Hello.' });
    microphone(voice);
    const pending = integration.request('start', observed, undefined, target);
    await vi.advanceTimersByTimeAsync(3100);
    // Canceling before audio arrives would leave the rate unknown forever.
    expect(start).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
    expect(heartbeat).toHaveBeenCalledTimes(1);

    coldAudio.enqueue(new Uint8Array(new Float32Array([0.5]).buffer));
    expect(await pending).toMatchObject({ state: 'recording', recordingId: 'start' });
    expect(start).toHaveBeenCalledTimes(2);
    expect(cancel.mock.calls).toEqual([[6]]);
    expect(cancel.mock.invocationCallOrder[0]).toBeLessThan(start.mock.invocationCallOrder[1]!);

    await received;
    await integration.request('stop', observed, 'hex', end);
    expect(target.onPhrase.mock.calls).toEqual([['Hello.']]);
    expect(transcribe).toHaveBeenCalledTimes(1);
    const wav: Buffer = transcribe.mock.calls[0]![0].audio.data;
    expect(wav.readUInt32LE(24)).toBe(48_000);
    expect(wav.length).toBe(44 + voice.length * 2);
    expect(cancel.mock.calls).toEqual([[6], [7]]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('gives up when the sample rate is still unknown after one restart', async () => {
    start.mockResolvedValueOnce(cold);
    start.mockResolvedValue({ id: 7, ownerToken: 'hex_recording', sampleRate: 0 });
    const pending = integration.request('start', observed, undefined, target);
    await vi.advanceTimersByTimeAsync(1);
    coldAudio.enqueue(new Uint8Array(4));
    expect((await pending).error).toContain('Unsupported Hex microphone sample rate');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(start).toHaveBeenCalledTimes(2);
    expect(cancel.mock.calls).toEqual([[6], [7]]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(mocks.runFile.mock.calls.every(([, args]) => args[0] === 'status')).toBe(true);
  });

  it.each([
    ['never opens', 'Hex did not respond.'],
    ['closes without audio', 'Hex stopped sending microphone audio.'],
  ])('does not restart when the microphone %s', async (reason, message) => {
    start.mockResolvedValueOnce(cold);
    const pending = integration.request('start', observed, undefined, target);
    await vi.advanceTimersByTimeAsync(1);
    if (reason === 'closes without audio') coldAudio.close();
    else await vi.advanceTimersByTimeAsync(8000);
    expect((await pending).error).toContain(message);
    expect(start).toHaveBeenCalledTimes(1);
    expect(cancel.mock.calls).toEqual([[6]]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('does not restart after the view closes while the microphone opens', async () => {
    start.mockResolvedValueOnce(cold);
    const pending = integration.request('start', observed, undefined, target);
    await vi.advanceTimersByTimeAsync(1);
    integration.release(target.viewId);
    expect(await pending).toMatchObject({ state: 'idle' });
    expect(start).toHaveBeenCalledTimes(1);
    expect(cancel.mock.calls).toEqual([[6]]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(observed).not.toHaveBeenCalled();
  });

  it.each([-1, 7999, 44_100.5, 192_001])(
    'rejects an unsupported sample rate of %d without restarting',
    async (sampleRate) => {
      start.mockResolvedValueOnce({ id: 7, ownerToken: 'hex_recording', sampleRate });
      const status = await integration.request('start', observed, undefined, target);
      expect(status.error).toContain('Unsupported Hex microphone sample rate');
      expect(start).toHaveBeenCalledTimes(1);
      expect(cancel.mock.calls).toEqual([[7]]);
      expect(close).toHaveBeenCalledTimes(1);
    }
  );

  it.each([8000, 16_000, 48_000, 192_000])(
    'records at a supported sample rate of %d without restarting',
    async (sampleRate) => {
      start.mockResolvedValueOnce({ id: 7, ownerToken: 'hex_recording', sampleRate });
      expect(await integration.request('start', observed, undefined, target)).toMatchObject({
        state: 'recording',
        recordingId: 'start',
      });
      expect(start).toHaveBeenCalledTimes(1);
      expect(cancel).not.toHaveBeenCalled();
    }
  );

  it('renews the microphone lease only while recording', async () => {
    microphone(silence);
    await integration.request('start', observed, undefined, target);
    await received;
    await vi.advanceTimersByTimeAsync(6100);
    expect(heartbeat).toHaveBeenCalledTimes(2);
    await integration.request('cancel', observed, 'hex', end);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(heartbeat).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('releases the helper and stops listening after repeated lease failures', async () => {
    microphone(silence);
    heartbeat.mockImplementation(() => {
      throw new Error('Hex closed');
    });
    await integration.request('start', observed, undefined, target);
    await received;
    await vi.advanceTimersByTimeAsync(3000);
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(9000);
    expect(heartbeat).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(observed).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'idle', error: expect.stringContaining('microphone') })
    );
  });

  it.each([{ pid: 456 }, { url: 'http://example.invalid:4568' }, { apiVersion: '1' }])(
    'closes an unexpected helper before contacting it: %j',
    async (invalid) => {
      mocks.spawn.mockImplementationOnce(() => spawnHelper({ ...helper, ...invalid }));
      const result = await integration.request('start', observed, undefined, target);
      expect(result.state).toBe('recording');
      expect(result.recordingId).toBeUndefined();
      expect(network).toHaveBeenCalledTimes(1);
      expect(start).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(1);
      expect(mocks.runFile.mock.calls.filter(([, args]) => args[0] === 'dictation')).toHaveLength(
        1
      );
    }
  );

  it('falls back before opening the mic when the helper lacks the selected model', async () => {
    models.mockReturnValue([{ id: 'parakeet_unified_en', installed: false }]);
    await integration.request('start', observed, undefined, target);
    expect(network.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/capabilities',
      '/models',
    ]);
    expect(start).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each(['cancel', 'hidden', 'dispose'] as const)(
    'drops in-flight text on %s',
    async (reason) => {
      const complete = deferTranscription();
      await integration.request('start', observed, undefined, target);
      await received;
      await vi.advanceTimersByTimeAsync(1);
      if (reason === 'cancel') await integration.request('cancel', observed, 'hex', end);
      else if (reason === 'hidden') integration.release(target.viewId);
      else integration.dispose();
      complete('Late');
      await vi.advanceTimersByTimeAsync(1);
      expect(target.onPhrase).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
      expect(observed).not.toHaveBeenCalled();
    }
  );

  it('releases the mic and reports a transcription error to the starting view', async () => {
    transcribe.mockRejectedValueOnce(new Error('Model failed'));
    await integration.request('start', observed, undefined, target);
    await received;
    await vi.advanceTimersByTimeAsync(1);
    expect(observed).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'idle', error: expect.stringContaining('Model failed') })
    );
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('cancels a queued start when the view closes during a status check', async () => {
    const status = integration.request('status', undefined, undefined, {
      ...target,
      viewId: 'other',
    });
    const pending = integration.request('start', observed, undefined, target);
    integration.release(target.viewId);
    await status;
    expect(await pending).toMatchObject({ state: 'idle' });
    expect(network).not.toHaveBeenCalled();
    expect(mocks.runFile.mock.calls.every(([, args]) => args[0] === 'status')).toBe(true);
  });

  it('keeps two paused phrases in order and skips a blank result', async () => {
    microphone(voice, silence, voice, silence, voice, silence);
    const complete = deferTranscription();
    transcribe
      .mockResolvedValueOnce({ transcript: '  ' })
      .mockResolvedValueOnce({ transcript: 'Last' });
    await integration.request('start', observed, undefined, target);
    await received;
    expect(transcribe).toHaveBeenCalledTimes(1);
    complete('First');
    await integration.request('stop', observed, 'hex', end);
    expect(target.onPhrase.mock.calls).toEqual([['First'], ['Last']]);
    expect(transcribe).toHaveBeenCalledTimes(3);
  });

  it('does not send CLI commands to a service recording owned by another app', async () => {
    mocks.runFile.mockResolvedValue(
      output({
        status: 'status',
        listener: { running: true },
        capture: { state: 'recording', recording: 'service' },
      })
    );
    const status = await integration.request('stop', observed, 'hex', target);
    expect(status).toMatchObject({
      running: false,
      state: 'idle',
      disabledReason: 'Another app is using Hex dictation.',
    });
    expect(mocks.runFile.mock.calls.every(([, args]) => args[0] === 'status')).toBe(true);
  });

  it('shows a CLI recording only in the starting view, even across extension hosts with the same view ID', async () => {
    capabilities.mockReturnValueOnce({ serviceCapture: false });
    const otherWindow = new DictationIntegration();
    try {
      expect(await integration.request('start', observed, undefined, target)).toMatchObject({
        state: 'recording',
      });
      const editor = { ...target, viewId: 'editor' };
      const sidebar = { ...target, requestId: 'other-window' };
      for (const [host, view] of [
        [otherWindow, sidebar],
        [integration, editor],
      ] as const) {
        for (const action of ['status', 'start', 'cancel', 'stop'] as const) {
          expect(await host.request(action, undefined, 'hex', view)).toMatchObject({
            running: false,
            state: 'idle',
            disabledReason: expect.stringContaining('Hex'),
          });
        }
      }
      expect(mocks.runFile.mock.calls.filter(([, args]) => args[0] === 'dictation')).toHaveLength(
        1
      );
      expect(await integration.request('status', undefined, undefined, target)).toMatchObject({
        state: 'recording',
      });
      await integration.request('stop', observed, 'hex', target);
      expect(await otherWindow.request('status', undefined, undefined, sidebar)).toMatchObject({
        state: 'idle',
        running: true,
      });
    } finally {
      otherWindow.dispose();
    }
  });

  it('uses the CLI if desktop capture is unavailable but never retries an uncertain start', async () => {
    capabilities.mockReturnValueOnce({ serviceCapture: false });
    expect(await integration.request('start', observed, undefined, target)).toMatchObject({
      state: 'recording',
      provider: 'hex',
    });
    expect(mocks.runFile.mock.calls.filter(([, args]) => args[0] === 'dictation')).toHaveLength(1);
    expect(start).not.toHaveBeenCalled();
    await integration.request('stop', observed, 'hex', target);
    start.mockRejectedValueOnce(new Error('Capture did not respond'));
    const status = await integration.request('start', observed, undefined, target);
    expect(status.error).toContain('Capture did not respond');
    expect(mocks.runFile.mock.calls.filter(([, args]) => args[0] === 'dictation')).toHaveLength(2);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
