import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import type { DictationAction, DictationStatus } from '../shared/protocol';

const runFile = promisify(execFile);
const PROCESS_TIMEOUT_MS = 2_000;
const START_TIMEOUT_MS = 5_000;
const START_POLL_MS = 100;
const WATCH_POLL_MS = 500;
// Flow ends hands-free dictation by itself after about 20 minutes.
const WATCH_LIMIT_MS = 25 * 60_000;

type StateListener = (status: DictationStatus) => void;

/**
 * Proof of concept for Wispr Flow on macOS. Flow has no documented local API, so this
 * uses its hands-free links and reads whether a dictation is active from its settings.
 * Flow pastes the transcript into the focused composer itself.
 */
export class WisprIntegration {
  /** Tracks only dictation started here, never Flow's use in other apps. */
  private state: 'idle' | 'recording' | 'processing' = 'idle';
  private revision = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private watchGeneration = 0;
  private disposed = false;

  async request(action: DictationAction, onState?: StateListener): Promise<DictationStatus> {
    if (process.platform !== 'darwin' || vscode.env.remoteName || this.disposed)
      return { available: false, running: false, state: 'idle' };
    let available = false;
    let running = false;
    try {
      const app = await findApp();
      available = app !== undefined;
      running = app !== undefined && (await isRunning(app));
      if (!app || !running) {
        this.finish();
        return this.status(
          available,
          running,
          action === 'status' ? undefined : 'Open Wispr Flow and finish its setup first.'
        );
      }
      if (action === 'start') return await this.start(app, onState);
      if (action === 'stop') return await this.stop(app, onState);
      if (action === 'cancel')
        return this.status(true, true, 'Cancel this dictation in Wispr Flow instead.');
      return this.status(true, true);
    } catch (error) {
      return this.status(
        available,
        running,
        `Wispr Flow ${action} failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  dispose(): void {
    this.disposed = true;
    this.finish();
  }

  private async start(app: string, onState?: StateListener): Promise<DictationStatus> {
    if (this.state === 'recording') return this.status(true, true);
    // Flow ignores a start link while it is recording or transcribing.
    if (await isDictating())
      return this.status(true, true, 'Wispr Flow is busy with another dictation.');
    if (this.disposed) return this.status(true, true);
    await openLink(app, 'start-hands-free');
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (!this.disposed && Date.now() < deadline) {
      if (await isDictating()) {
        this.state = 'recording';
        this.watch(onState);
        return this.status(true, true);
      }
      await new Promise((resolve) => setTimeout(resolve, START_POLL_MS));
    }
    // Flow can ask whether to allow links, and does not start after that prompt.
    return this.status(
      true,
      true,
      'Wispr Flow did not start. If it asked for permission, choose Allow and click the mic again.'
    );
  }

  private async stop(app: string, onState?: StateListener): Promise<DictationStatus> {
    if (this.state !== 'recording') return this.status(true, true);
    await openLink(app, 'stop-hands-free');
    // The watcher may have seen the dictation end while the link was opening.
    if (this.state === 'recording') {
      this.state = 'processing';
      this.watch(onState);
    }
    return this.status(true, true);
  }

  /** Follows Flow until it finishes, including when the user stops or cancels it there. */
  private watch(onState?: StateListener): void {
    this.stopWatching();
    const generation = this.watchGeneration;
    const deadline = Date.now() + WATCH_LIMIT_MS;
    const poll = async () => {
      const dictating = await isDictating();
      if (generation !== this.watchGeneration) return;
      if (dictating === false || Date.now() >= deadline) {
        this.finish();
        onState?.(this.status(true, true));
        return;
      }
      schedule();
    };
    const schedule = () => {
      this.timer = setTimeout(() => void poll(), WATCH_POLL_MS);
      this.timer.unref();
    };
    schedule();
  }

  private stopWatching(): void {
    this.watchGeneration++;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private finish(): void {
    this.stopWatching();
    this.state = 'idle';
  }

  private status(available: boolean, running: boolean, error?: string): DictationStatus {
    const result: DictationStatus = {
      available,
      running,
      state: this.state,
      revision: ++this.revision,
    };
    if (error) result.error = error;
    return result;
  }
}

async function findApp(): Promise<string | undefined> {
  for (const app of [
    '/Applications/Wispr Flow.app',
    join(homedir(), 'Applications/Wispr Flow.app'),
  ]) {
    try {
      if ((await stat(app)).isDirectory()) return app;
    } catch {
      // A missing app is normal during optional discovery.
    }
  }
  return undefined;
}

async function isRunning(app: string): Promise<boolean> {
  // Flow's helper has the same process name, so match the main executable's path.
  const executable = `${app}/Contents/MacOS/Wispr Flow`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  try {
    await runFile('/usr/bin/pgrep', ['-u', String(process.getuid!()), '-f', `^${executable}`], {
      timeout: PROCESS_TIMEOUT_MS,
    });
    return true;
  } catch (error) {
    // pgrep exits 1 when there are no matching processes, not on inspection failure.
    if (error instanceof Error && 'code' in error && error.code === 1) return false;
    throw error;
  }
}

async function openLink(app: string, link: 'start-hands-free' | 'stop-hands-free'): Promise<void> {
  // Flow pastes into the app in front. Even with -g, version 1.6.1959 came forward for
  // about a second on start before macOS returned to the previous app. Stop did not.
  await runFile('/usr/bin/open', ['-g', '-a', app, `wispr-flow://${link}`], {
    timeout: PROCESS_TIMEOUT_MS,
  });
}

/** Undefined means unreadable, for example while Flow is replacing the file. */
async function isDictating(): Promise<boolean | undefined> {
  try {
    const path = join(homedir(), 'Library/Application Support/Wispr Flow/config.json');
    // The file also holds account details. Keep only this flag and never log the contents.
    const session: unknown = JSON.parse(await readFile(path, 'utf8'))?.prefs
      ?.activeDictationSession;
    return session === undefined ? undefined : session !== null;
  } catch {
    return undefined;
  }
}
