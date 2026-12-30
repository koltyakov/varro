import { stripVTControlCharacters } from 'util';
import { redactDiagnosticText } from './diagnostics';

/** A start failed for a reason that another attempt can outlast. */
export class RetryableStartupError extends Error {
  override readonly name: string = 'RetryableStartupError';
}

/** The launched process stayed alive without answering within its health budget. */
export class ServerHealthTimeoutError extends RetryableStartupError {
  override readonly name = 'ServerHealthTimeoutError';
}

/** A registered OpenCode process is alive but does not answer. Varro leaves it running. */
export class ServerUnresponsiveError extends RetryableStartupError {
  override readonly name = 'ServerUnresponsiveError';
}

/** The launched OpenCode process exited before it became ready. */
export class ServerStartupExitError extends Error {
  override readonly name = 'ServerStartupExitError';
}

/** The configured port belongs to another process. It can become free again. */
export class ServerPortInUseError extends Error {
  override readonly name = 'ServerPortInUseError';
}

/** Another window holds the claim needed to stop or replace the server. */
export class RestartInProgressError extends RetryableStartupError {
  override readonly name = 'RestartInProgressError';
}

/** This start may only attach to a server that is already running. */
export class LaunchNotAllowedError extends Error {
  override readonly name = 'LaunchNotAllowedError';
}

/** OpenCode itself is down. The chat view explains it, so implicit starts must not repeat it. */
export class OpenCodeDownError extends Error {
  override readonly name = 'OpenCodeDownError';
}

/** The user refused to connect. Implicit starts must not ask again until the user retries. */
export class ConnectionDeclinedError extends Error {
  override readonly name = 'ConnectionDeclinedError';

  constructor() {
    super('OpenCode connection cancelled; the existing server was left untouched');
  }
}

/** A window that closes, or a restart that takes over, ends a start without a failure. */
export const START_CANCELLED_MESSAGE = 'Server start was cancelled';

const MAX_OUTPUT_BYTES = 16 * 1024;
const MAX_OUTPUT_CHUNKS = 256;
const MAX_LINE_CHARS = 300;
/** Older output belongs to ordinary operation, not to the exit. */
const EXIT_OUTPUT_WINDOW_MS = 10_000;
const ERROR_LINE = /\b(?:panic|fatal|exception|segmentation fault|out of memory)\b|error\b/i;
const STACK_FRAME = /^(?:at\s|\d+:\s+0x)/;

/**
 * Keeps the end of a managed server's stderr so a crash can say why it happened.
 * It must receive output only after startup credentials were removed from it.
 * Chunks stay undecoded until then: a server flooding stderr must cost only a bounded copy.
 */
export class ServerCrashOutput {
  private readonly chunks: { data: Buffer; at: number; midLine: boolean }[] = [];
  private bytes = 0;
  private exitedAt: number | undefined;
  private lastByte: number | undefined;

  write(data: Buffer): void {
    if (!data.length) return;
    // Copy the tail, so a small slice does not retain its whole pipe buffer.
    const tail = Buffer.from(data.subarray(-MAX_OUTPUT_BYTES));
    const before = data.length > tail.length ? data[data.length - tail.length - 1] : this.lastByte;
    this.chunks.push({
      data: tail,
      at: Date.now(),
      midLine: before !== undefined && before !== 10,
    });
    this.lastByte = data.at(-1);
    this.bytes += tail.length;
    while (this.bytes > MAX_OUTPUT_BYTES || this.chunks.length > MAX_OUTPUT_CHUNKS)
      this.bytes -= this.chunks.shift()!.data.length;
  }

  markExit(): void {
    this.exitedAt ??= Date.now();
  }

  /** The last error line, or the last line of any kind, from just before the exit. */
  lastError(): string | undefined {
    const since = (this.exitedAt ?? Date.now()) - EXIT_OUTPUT_WINDOW_MS;
    const recent = this.chunks.filter(({ at }) => at >= since);
    let output = Buffer.concat(recent.map(({ data }) => data)).toString();
    // A line that lost its start can have lost the label that marks a credential.
    if (recent[0]?.midLine) output = output.slice(output.indexOf('\n') + 1 || output.length);
    const lines = stripVTControlCharacters(output)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !STACK_FRAME.test(line) && !line.startsWith('server password'));
    const line = lines.findLast((text) => ERROR_LINE.test(text)) ?? lines.at(-1);
    // Redact before truncating, so a cut cannot split a credential from its label.
    return line && redactDiagnosticText(line).slice(0, MAX_LINE_CHARS);
  }
}

export function describeServerCrash(
  code: number | null,
  signal: NodeJS.Signals | null,
  output?: string
): string {
  const reason = signal ? ` (${signal})` : code !== null ? ` (code ${code})` : '';
  const message = `OpenCode server stopped unexpectedly${reason}${output ? `: ${output}` : ''}`;
  return /[.!?]$/.test(message) ? message : `${message}.`;
}
