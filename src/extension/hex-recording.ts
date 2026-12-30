import { findHexMicrophone, HexTranscriber, startHexCapture } from './hex-local-api';
import type { HexCapture } from './hex-local-api';
import { HexPhrases } from './hex-phrases';

const RECORDING_LIMIT_MS = 10 * 60_000;
const FINISH_TIMEOUT_MS = 18_000;

export type DictationTarget = {
  viewId: string;
  requestId: string;
  onPhrase(text: string): void;
};

/** Owns a single desktop capture, including its microphone lease and in-memory audio. */
export class HexRecording {
  private readonly lifetime = new AbortController();
  private capture?: HexCapture;
  private phrases?: HexPhrases;
  private limit?: ReturnType<typeof setTimeout>;
  private closed = false;
  private stopping = false;
  private pendingBytes = 0;
  private queue = Promise.resolve();
  private release?: Promise<void>;
  private failure?: Error;

  constructor(
    readonly target: DictationTarget,
    private readonly onFailure: (error: Error) => void
  ) {}

  get active(): boolean {
    return !!this.capture && !this.closed;
  }

  get cancelled(): boolean {
    return this.closed;
  }

  async start(executable: string, modelId: string, language: string): Promise<boolean> {
    const { signal } = this.lifetime;
    signal.throwIfAborted();
    const helper = new HexTranscriber(modelId, language);
    let desktop;
    const timeout = setTimeout(() => this.lifetime.abort(new Error('Hex did not respond.')), 8000);
    try {
      try {
        desktop = await findHexMicrophone(signal);
        if (!desktop || !(await helper.start(executable, signal))) return false;
      } catch {
        // Older versions can still use CLI dictation before a capture request.
        signal.throwIfAborted();
        return false;
      }
      signal.throwIfAborted();
      // From here on, never retry via the CLI: capture may have started.
      this.capture = await startHexCapture(desktop, signal);
      signal.throwIfAborted();
      if (this.capture.sampleRate === 0) {
        // Hex reports 0 until its microphone has opened once since launch, and
        // canceling earlier would keep it from ever learning the rate. Retry
        // only once: HexPhrases rejects a second 0 like any unsupported rate.
        await this.openMicrophone(this.capture);
        signal.throwIfAborted();
        this.capture = await startHexCapture(desktop, signal);
        signal.throwIfAborted();
      }
      this.phrases = new HexPhrases(this.capture.sampleRate, (wav) => {
        this.pendingBytes += wav.length;
        if (this.pendingBytes > 24 * 1024 * 1024)
          throw new Error('Hex could not keep up with dictation.');
        this.queue = this.queue
          .then(async () => {
            if (this.closed) return;
            const text = await helper.transcribe(
              wav,
              AbortSignal.any([signal, AbortSignal.timeout(30_000)])
            );
            this.pendingBytes -= wav.length;
            if (!this.closed && text) this.target.onPhrase(text);
          })
          .catch((error) => this.fail(error));
      });
      this.limit = setTimeout(
        () => this.fail(new Error('Hex dictation reached the 10-minute limit.')),
        RECORDING_LIMIT_MS
      );
      void this.listen(this.capture, this.phrases).catch((error) => {
        // Releasing the mic can also close its audio socket with an error.
        if (!this.stopping) this.fail(error);
      });
      return true;
    } catch (error) {
      this.cancel();
      throw error;
    } finally {
      clearTimeout(timeout);
      if (!this.capture) this.lifetime.abort();
    }
  }

  /** Holds a capture until its first audio, then releases it. */
  private async openMicrophone(capture: HexCapture): Promise<void> {
    const { done } = await capture.audio.next();
    if (done) throw new Error('Hex stopped sending microphone audio.');
    await this.releaseMicrophone();
    this.capture = undefined;
    this.release = undefined;
  }

  private async listen(capture: HexCapture, phrases: HexPhrases): Promise<void> {
    for await (const samples of capture.audio) {
      if (this.stopping || !this.active) return;
      phrases.push(samples);
    }
    if (!this.stopping && this.active) throw new Error('Hex stopped sending microphone audio.');
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.failure = error;
    this.cancel();
    if (!this.stopping) this.onFailure(error);
  }

  // We submit only individual phrases. Finishing the whole capture would
  // transcribe them a second time. Release the mic before waiting for text.
  private releaseMicrophone(): Promise<void> {
    clearTimeout(this.limit);
    if (!this.capture) return Promise.resolve();
    return (this.release ??= this.capture.cancel());
  }

  async finish(): Promise<void> {
    this.stopping = true;
    const timeout = setTimeout(
      () => this.fail(new Error('Hex timed out transcribing the last phrase.')),
      FINISH_TIMEOUT_MS
    );
    try {
      this.phrases?.finish();
      await Promise.all([this.releaseMicrophone(), this.queue]);
      if (this.failure) throw this.failure;
    } finally {
      clearTimeout(timeout);
      this.cancel();
    }
  }

  cancel(): void {
    // An overlapping start can still return a handle after cancellation.
    if (this.closed && !this.capture) return;
    this.closed = true;
    this.lifetime.abort();
    if (this.capture) {
      void this.releaseMicrophone().catch(() => {
        // Hex also expires the capture when its heartbeat stops.
      });
      this.capture = undefined;
    }
  }
}
