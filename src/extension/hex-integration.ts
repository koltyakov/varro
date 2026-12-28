import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import type { DictationAction, DictationStatus } from '../shared/protocol';
import type { UnknownRecord } from '../shared/type-utils';
import { asRecord, getString, isBoolean, isNumber, isString } from '../shared/type-utils';
import type { HexRecording } from './hex-recording';

const runFile = promisify(execFile);
const CLI_TIMEOUT_MS = 12_000;
const DISCOVERY_TIMEOUT_MS = 2_000;
const WATCH_INTERVAL_MS = 1_000;

type HexReply =
  | { status: 'done'; changed: boolean }
  | { status: 'error'; code: string; message: string }
  | {
      status: 'status';
      running: boolean;
      state: DictationStatus['state'];
      disabledReason?: string;
      model?: { id: string; language: string };
    };

// A status reply means Hex is open. Its listener can still be waiting for setup.
function hexDisabledReason(listenerStatus: string, permissions: UnknownRecord | null): string {
  const { accessibility, microphone, transcription_model: model } = permissions ?? {};
  if (accessibility === 'needs-settings')
    return 'Turn on Hex in System Settings → Privacy & Security → Accessibility.';
  if (microphone === 'needs-settings')
    return process.platform === 'darwin'
      ? 'Turn on Hex in System Settings → Privacy & Security → Microphone.'
      : 'Allow Hex to use the microphone in system settings.';
  if (accessibility === 'needs-request') return 'Grant Accessibility access in Hex setup.';
  if (microphone === 'needs-request') return 'Allow microphone access in Hex setup.';
  if (accessibility === 'needs-restart' || microphone === 'needs-restart')
    return 'Quit and reopen Hex to apply permission changes.';
  if (model === false) return 'Set up a transcription model in Hex.';
  if (listenerStatus === 'No microphone') return 'Connect a microphone or select one in Hex.';
  if (listenerStatus === 'Waiting for setup') return 'Finish dictation setup in Hex.';
  return 'Hex is open. Check its dictation settings.';
}

function parseHexReply(stdout: string): HexReply {
  const reply = asRecord(JSON.parse(stdout));
  if (
    !reply ||
    !isNumber(reply.version) ||
    !Number.isSafeInteger(reply.version) ||
    reply.version < 1
  ) {
    throw new Error('Invalid Hex CLI reply. Update Hex to a build with control CLI support.');
  }
  if (reply.status === 'done') return { status: 'done', changed: reply.changed !== false };
  if (reply.status === 'error' && isString(reply.code) && isString(reply.message)) {
    return { status: 'error', code: reply.code, message: reply.message };
  }
  const listener = asRecord(reply.listener);
  const capture = asRecord(reply.capture);
  if (reply.status === 'status' && isBoolean(listener?.running)) {
    const state = capture?.state;
    if (
      state === 'idle' ||
      state === 'recording' ||
      state === 'transcribing' ||
      state === 'unknown'
    ) {
      const model = asRecord(reply.model);
      const remote = asRecord(asRecord(reply.remote)?.use_for);
      // A service recording belongs to its initiating client. CLI stop/cancel
      // must never target a capture owned by another window or application.
      if (state === 'recording' && capture?.recording === 'service')
        return {
          status: 'status',
          running: false,
          state: 'idle',
          disabledReason: 'Another app is using Hex dictation.',
        };
      return {
        status: 'status',
        running: listener.running,
        model:
          model?.installed === true &&
          !model.fallback &&
          !remote?.dictation &&
          isString(model.id) &&
          isString(model.language)
            ? { id: model.id, language: model.language }
            : undefined,
        disabledReason: listener.running
          ? undefined
          : hexDisabledReason(getString(listener.status), asRecord(reply.permissions)),
        state: state === 'transcribing' ? 'processing' : state,
      };
    }
  }
  throw new Error('Invalid Hex status reply. Update Hex to a build with control CLI support.');
}

export class HexIntegration {
  private disposed = false;
  private cliOwner?: { viewId?: string };
  private watchTimer: ReturnType<typeof setTimeout> | undefined;
  private watchGeneration = 0;
  private revision = 0;

  get recordingViewId(): string | undefined {
    return this.cliOwner?.viewId;
  }

  async request(
    action: DictationAction,
    onState?: (status: DictationStatus) => void,
    recording?: HexRecording
  ): Promise<DictationStatus> {
    const status: DictationStatus = { available: false, running: false, state: 'idle' };
    if (vscode.env.remoteName || this.disposed) return status;
    if (action !== 'status') this.stopWatching();
    try {
      const executable = await this.findExecutable();
      if (!executable || this.disposed) return status;
      status.available = true;
      const { model, status: initial } = await this.readStatus(executable);
      Object.assign(status, initial);
      if (action === 'status' || this.disposed) return status;
      if (!status.running) {
        status.error = status.disabledReason ?? 'Start Hex to dictate.';
        return status;
      }
      if (action === 'start' && recording) {
        if (
          status.state === 'idle' &&
          model &&
          (await recording.start(executable, model.id, model.language))
        ) {
          return { ...status, state: 'recording', recordingId: recording.target.requestId };
        }
        if (recording.cancelled) return status;
      }
      const reply = await this.runCli(executable, ['dictation', action, '--json']);
      if (reply.status === 'error' && reply.code !== 'discarded') {
        throw new Error(reply.message);
      }
      if (reply.status !== 'done' && reply.status !== 'error') {
        throw new Error(
          'Unexpected Hex dictation reply. Update Hex to a build with control CLI support.'
        );
      }
      // Hex's commands are idempotent. Never replace start/stop with toggle,
      // and never retry a command whose delivery may already have succeeded.
      if (action !== 'start') this.cliOwner = undefined;
      else if (reply.status === 'done' && reply.changed) {
        this.cliOwner = { viewId: recording?.target.viewId };
      }
      status.state = this.cliOwner ? 'recording' : 'idle';
      const observed = await this.readStatus(executable);
      Object.assign(status, observed.status);
      if (
        onState &&
        status.running &&
        (observed.status.state === 'recording' || observed.status.state === 'processing')
      ) {
        this.watch(executable, onState);
      }
      return status;
    } catch (error) {
      return {
        ...status,
        error: `Hex ${action} failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopWatching();
  }

  private stopWatching(): void {
    this.watchGeneration++;
    clearTimeout(this.watchTimer);
    this.watchTimer = undefined;
  }

  private watch(executable: string, onState: (status: DictationStatus) => void): void {
    const generation = this.watchGeneration;
    const schedule = () => {
      if (this.disposed || generation !== this.watchGeneration) return;
      this.watchTimer = setTimeout(() => void poll(), WATCH_INTERVAL_MS);
    };
    const poll = async () => {
      let status: DictationStatus;
      try {
        const observation = await this.readStatus(executable);
        status = { available: true, ...observation.status };
      } catch {
        // A failed observation is not evidence that recording ended. The next
        // focus probe or explicit command can recover without replaying work.
        return;
      }
      if (this.disposed || generation !== this.watchGeneration) return;
      onState(status);
      if (status.running && (status.state === 'recording' || status.state === 'processing'))
        schedule();
    };
    schedule();
  }

  private async readStatus(executable: string): Promise<{
    status: Omit<DictationStatus, 'available'>;
    model?: { id: string; language: string };
  }> {
    const revision = ++this.revision;
    const reply = await this.runCli(executable, ['status', '--json']);
    if (
      revision === this.revision &&
      ((reply.status === 'status' && reply.state !== 'recording') ||
        (reply.status === 'error' && reply.code === 'not-running'))
    ) {
      this.cliOwner = undefined;
    }
    if (reply.status === 'error') {
      if (reply.code === 'not-running')
        return { status: { running: false, state: 'idle', revision } };
      throw new Error(reply.message);
    }
    if (reply.status !== 'status') {
      throw new Error('Invalid Hex status reply. Update Hex to a build with control CLI support.');
    }
    // Hex reports one desktop-wide capture, even to other VS Code windows.
    // Only a successful local CLI start can claim it. Streamed recordings have
    // their own handle and never need to infer ownership from this probe.
    if (reply.state === 'recording' && !this.cliOwner) {
      return {
        status: {
          running: false,
          state: 'idle',
          revision,
          disabledReason: 'Hex is recording elsewhere.',
        },
      };
    }
    return {
      model: reply.model,
      status: {
        running: reply.running,
        disabledReason: reply.disabledReason,
        state: reply.state,
        revision,
      },
    };
  }

  private async runCli(executable: string, args: string[]): Promise<HexReply> {
    let stdout: string;
    let failure: unknown;
    try {
      ({ stdout } = await runFile(executable, args, {
        timeout: args[0] === 'status' ? DISCOVERY_TIMEOUT_MS : CLI_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      }));
    } catch (error) {
      // Refusals and not-running use nonzero exits but still print typed JSON.
      if (!(error instanceof Error) || !('stdout' in error) || !isString(error.stdout)) throw error;
      stdout = error.stdout;
      failure = error;
    }
    let reply: HexReply;
    try {
      reply = parseHexReply(stdout);
    } catch (error) {
      if (failure) throw failure;
      throw error;
    }
    if (failure && reply.status !== 'error') throw failure;
    return reply;
  }

  private async findExecutable(): Promise<string | undefined> {
    const deadline = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
    const name = process.platform === 'win32' ? 'hex.exe' : 'hex';
    const standard =
      process.platform === 'darwin'
        ? [
            '/Applications/Hex.app/Contents/MacOS/hex',
            join(homedir(), 'Applications/Hex.app/Contents/MacOS/hex'),
          ]
        : process.platform === 'win32'
          ? await this.windowsExecutables()
          : [join(homedir(), '.local/bin/hex'), '/usr/bin/hex', '/usr/local/bin/hex'];
    const candidates = [
      ...standard,
      ...(process.env.PATH ?? '')
        .split(delimiter)
        .filter(isAbsolute)
        .map((directory) => join(directory, name)),
    ];
    for (const candidate of new Set(candidates)) {
      deadline.throwIfAborted();
      try {
        if (!(await stat(candidate)).isFile()) continue;
        await access(candidate, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
      } catch {
        // Optional installation candidates may be absent or not executable.
        continue;
      }
      deadline.throwIfAborted();
      return candidate;
    }
    deadline.throwIfAborted();
    return undefined;
  }

  private async windowsExecutables(): Promise<string[]> {
    if (!process.env.APPDATA) return [];
    const directory = join(process.env.APPDATA, 'hex');
    try {
      const version = (await readFile(join(directory, 'current-version'), 'utf8')).trim();
      // The installer owns this pointer. Never let it escape the versions folder.
      if (
        version.length <= 128 &&
        /^[\w.-]+$/.test(version) &&
        version !== '.' &&
        version !== '..'
      ) {
        return [join(directory, 'versions', version, 'hex.exe')];
      }
    } catch {
      // Non-managed installs can still be found on PATH.
    }
    return [];
  }
}
