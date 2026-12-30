import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { asRecord, isNumber, isString } from '../shared/type-utils';

// Hex local API v2. The desktop owns the microphone. A separate child owns
// inference because the desktop queues transcriptions until dictation ends.
type Endpoint = { port: number; token: string };

function parseEndpoint(document: string, childPid?: number): Endpoint {
  const info = asRecord(JSON.parse(document));
  if (!info || info.apiVersion !== '2' || !isString(info.token) || !/^hex_[\w-]+$/.test(info.token))
    throw new Error('Invalid Hex local API response.');
  let port = info.port;
  if (childPid !== undefined) {
    if (info.type !== 'ready' || info.pid !== childPid || !isString(info.url))
      throw new Error('Hex helper did not identify itself.');
    port = Number(/^http:\/\/127\.0\.0\.1:(\d+)$/.exec(info.url)?.[1]);
  }
  if (!isNumber(port) || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('Invalid Hex local API port.');
  return { port, token: info.token };
}

async function request(api: Endpoint, path: string, options: RequestInit): Promise<Response> {
  const headers = new Headers(options.headers);
  headers.set('authorization', `Bearer ${api.token}`);
  const response = await fetch(`http://127.0.0.1:${api.port}${path}`, {
    ...options,
    headers,
    redirect: 'error',
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Hex rejected ${path.split('?')[0]} (HTTP ${response.status}).`);
  }
  return response;
}

async function json(response: Response) {
  try {
    return asRecord(await response.json());
  } catch {
    // Parsing errors may quote private response data.
    throw new Error('Invalid JSON from Hex.');
  }
}

export async function findHexMicrophone(signal: AbortSignal): Promise<Endpoint | undefined> {
  const directory =
    process.env.HEX_APPLICATION_SUPPORT_DIR ||
    (process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Application Support', 'hex')
      : process.platform === 'win32'
        ? process.env.APPDATA && join(process.env.APPDATA, 'hex')
        : join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'hex'));
  if (!directory) return;
  const file = await readFile(join(directory, 'local-api.json'), { encoding: 'utf8', signal });
  const desktop = parseEndpoint(file);
  const capabilities = await json(await request(desktop, '/capabilities', { signal }));
  return capabilities?.serviceCapture === true ? desktop : undefined;
}

// The ready line is private to this child. Closing stdin releases its lease.
async function startHelper(executable: string, signal: AbortSignal): Promise<Endpoint> {
  signal.throwIfAborted();
  const child = spawn(executable, ['service', '--embedded'], {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  let kill: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    child.stdout.destroy();
    child.stdin.end();
    if (child.pid && child.exitCode === null && child.signalCode === null)
      kill = setTimeout(() => child.kill('SIGKILL'), 6000).unref();
  };
  signal.addEventListener('abort', stop, { once: true });
  child.once('close', () => {
    signal.removeEventListener('abort', stop);
    clearTimeout(kill);
  });
  const line = await new Promise<string>((resolve, reject) => {
    let text = '';
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.stdout.on('error', reject);
    child.stdout.once('close', () => reject(new Error('Hex helper closed before startup.')));
    child.stdout.setEncoding('utf8');
    const receive = (chunk: string) => {
      text += chunk;
      if (text.length > 16384) reject(new Error('Unexpected Hex helper output.'));
      else if (text.includes('\n')) resolve(text.split('\n', 1)[0]!);
      else return;
      child.stdout.off('data', receive);
    };
    child.stdout.on('data', receive);
  });
  signal.throwIfAborted();
  if (!child.pid) throw new Error('Hex helper did not start.');
  return parseEndpoint(line, child.pid);
}

export class HexTranscriber {
  private helper?: Endpoint;

  constructor(
    private readonly model: string,
    private readonly language: string
  ) {}

  async start(executable: string, signal: AbortSignal): Promise<boolean> {
    this.helper = await startHelper(executable, signal);
    // Never prepare or download a model. An older helper may not support the
    // model selected in the running application.
    const response = await request(this.helper, '/models', { signal });
    const catalog: unknown = await response.json();
    return (
      Array.isArray(catalog) &&
      catalog.some((entry) => {
        const model = asRecord(entry);
        return model?.id === this.model && model.installed === true;
      })
    );
  }

  async transcribe(wav: Buffer<ArrayBuffer>, signal: AbortSignal): Promise<string> {
    if (!this.helper) throw new Error('Hex helper is unavailable.');
    const query = new URLSearchParams({ model: this.model, language: this.language });
    const result = await json(
      await request(this.helper, `/transcriptions?${query}`, {
        method: 'POST',
        headers: { 'content-type': 'audio/wav' },
        body: wav,
        signal,
      })
    );
    if (!isString(result?.transcript)) throw new Error('Missing transcript from Hex.');
    return result.transcript.trim();
  }
}

export type HexCapture = {
  sampleRate: number;
  audio: AsyncGenerator<Float32Array, void>;
  cancel(): Promise<void>;
};

async function* samples(response: Response) {
  if (
    !response.body ||
    !response.headers.get('content-type')?.startsWith('application/octet-stream')
  )
    throw new Error('Hex did not return a microphone stream.');
  const reader = response.body.getReader();
  // HTTP chunks can split a little-endian Float32 anywhere, even mid-sample.
  let carry = Buffer.alloc(0);
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    const bytes = carry.length
      ? Buffer.concat([carry, value])
      : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    const frames = new Float32Array(Math.floor(bytes.length / 4));
    for (let i = 0; i < frames.length; i++) frames[i] = bytes.readFloatLE(i * 4);
    carry = Buffer.from(bytes.subarray(frames.length * 4));
    if (frames.length) yield frames;
  }
}

export async function startHexCapture(desktop: Endpoint, signal: AbortSignal): Promise<HexCapture> {
  const started = await json(
    await request(desktop, '/dictations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'Varro' }),
      signal,
    })
  );
  if (
    !started ||
    !isNumber(started.id) ||
    !Number.isSafeInteger(started.id) ||
    started.id < 0 ||
    !isString(started.ownerToken) ||
    !/^hex_[\w-]+$/.test(started.ownerToken) ||
    !isNumber(started.sampleRate)
  )
    throw new Error('Invalid Hex recording response.');
  const path = `/dictations/${started.id}`;
  const headers = { 'x-hex-dictation-token': started.ownerToken };
  const control = (action: 'heartbeat' | 'cancel') =>
    request(desktop, `${path}/${action}`, {
      headers,
      method: 'POST',
      signal: AbortSignal.timeout(2000),
    });
  const lease = new AbortController();
  let missed = 0;
  const heartbeat = setInterval(() => {
    // One missed renewal can recover within Hex's ten-second lease.
    void control('heartbeat').then(
      () => {
        missed = 0;
      },
      () => {
        if (++missed >= 2) lease.abort(new Error('Lost the Hex microphone connection.'));
      }
    );
  }, 3000);
  const cancel = async () => {
    clearInterval(heartbeat);
    // Close the audio request too, even when nobody is reading it anymore.
    lease.abort();
    await control('cancel');
  };
  async function* audio() {
    const active = AbortSignal.any([signal, lease.signal]);
    yield* samples(await request(desktop, `${path}/audio`, { headers, signal: active }));
  }
  return { sampleRate: started.sampleRate, audio: audio(), cancel };
}
