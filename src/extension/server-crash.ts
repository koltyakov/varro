import type { ChildProcess } from 'child_process';
import { stripVTControlCharacters } from 'util';
import { redactDiagnosticText } from './diagnostics';

/** A restart attempt failed for a reason that another attempt can outlast. */
export class RetryableStartupError extends Error {
  override readonly name = 'RetryableStartupError';
}

/** OpenCode stopped unexpectedly and `varro.server.autoRestart` leaves the restart to the user. */
export class AutomaticRestartDisabledError extends Error {
  override readonly name = 'AutomaticRestartDisabledError';
}

const MAX_OUTPUT_BYTES = 16 * 1024;
const MAX_OUTPUT_CHUNKS = 256;
const MAX_LINE_CHARS = 300;
/** Older output belongs to ordinary operation, not to the exit. */
const EXIT_OUTPUT_WINDOW_MS = 10_000;
/** Pipes can deliver their last output after the exit event. */
const EXIT_OUTPUT_DRAIN_MS = 250;
const ERROR_LINE = /\b(?:panic|fatal|exception|segmentation fault|out of memory)\b|error\b/i;
const STACK_FRAME = /^(?:at\s|\d+:\s+0x)/;

/**
 * Keeps the end of a managed server's stderr so a crash can say why it happened.
 * Chunks stay undecoded until then: a server flooding stderr must cost only a bounded copy.
 */
export class ServerCrashOutput {
  private readonly chunks: { data: Buffer; at: number }[] = [];
  private bytes = 0;
  private exitedAt: number | undefined;

  readonly write = (data: Buffer): void => {
    // Copy the tail, so a small slice does not retain its whole pipe buffer.
    const tail = Buffer.from(data.subarray(-MAX_OUTPUT_BYTES));
    this.chunks.push({ data: tail, at: Date.now() });
    this.bytes += tail.length;
    while (this.bytes > MAX_OUTPUT_BYTES || this.chunks.length > MAX_OUTPUT_CHUNKS)
      this.bytes -= this.chunks.shift()!.data.length;
  };

  /** Collects output still in the pipe after the exit, for a bounded time. */
  drainAfterExit(proc: ChildProcess): Promise<void> {
    this.exitedAt = Date.now();
    const { stderr } = proc;
    if (!stderr || stderr.readableEnded || stderr.destroyed) return Promise.resolve();
    stderr.on('data', this.write);
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        proc.off('close', finish);
        // A surviving descendant can hold the pipe open and keep writing to it.
        stderr.off('data', this.write);
        resolve();
      };
      const timer = setTimeout(finish, EXIT_OUTPUT_DRAIN_MS);
      proc.once('close', finish);
    });
  }

  /** The last error line, or the last line of any kind, from just before the exit. */
  lastError(): string | undefined {
    const since = (this.exitedAt ?? Date.now()) - EXIT_OUTPUT_WINDOW_MS;
    const recent = Buffer.concat(
      this.chunks.filter(({ at }) => at >= since).map(({ data }) => data)
    );
    const lines = stripVTControlCharacters(recent.toString())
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
