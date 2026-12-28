import * as vscode from 'vscode';
import type { DictationAction, DictationProvider, DictationStatus } from '../shared/protocol';
import { HandyIntegration } from './handy-integration';
import { HexIntegration } from './hex-integration';
import { HexRecording } from './hex-recording';
import type { DictationTarget } from './hex-recording';

type DictationRequestTarget = DictationTarget & { recordingId?: string };

export class DictationIntegration {
  private readonly handy = new HandyIntegration();
  private readonly hex = new HexIntegration();
  private recording?: HexRecording;
  private queuedStart?: DictationTarget;
  private pending: Promise<DictationStatus> | undefined;
  private pendingAction: DictationAction | undefined;
  private owner: DictationProvider | undefined;
  private selected: DictationProvider | undefined;
  private readonly observations = new Map<
    DictationProvider,
    { rawRevision: number; status: DictationStatus }
  >();
  private revision = 0;
  private generation = 0;
  private disposed = false;

  request(
    action: DictationAction,
    onState?: (status: DictationStatus) => void,
    provider?: DictationProvider,
    target?: DictationRequestTarget
  ): Promise<DictationStatus> {
    if (this.disposed || vscode.env.remoteName) {
      return Promise.resolve({ available: false, running: false, state: 'idle' });
    }
    const current = this.recording;
    if (
      action === 'cancel' &&
      target?.recordingId &&
      this.queuedStart?.requestId === target.recordingId &&
      this.queuedStart.viewId === target.viewId
    ) {
      this.queuedStart = undefined;
      return Promise.resolve(this.idle());
    }
    if (
      target?.recordingId &&
      (current?.target.requestId !== target.recordingId || current.target.viewId !== target.viewId)
    ) {
      // A late cleanup must never reach the CLI or stop a newer recording.
      return Promise.resolve(this.idle());
    }
    const recordingViewId = current?.target.viewId ?? this.hex.recordingViewId;
    if (recordingViewId !== undefined && target?.viewId !== recordingViewId) {
      return Promise.resolve({
        available: true,
        running: false,
        provider: 'hex',
        state: 'idle',
        disabledReason: 'Hex is recording in another Varro view.',
      });
    }
    if (current && action === 'cancel' && target?.recordingId) {
      this.release(target.viewId);
      return Promise.resolve(this.idle());
    }
    if (this.pending) {
      if (action !== 'status' && this.pendingAction === 'status') {
        // Discovery may belong to a different view. The originating view can
        // disappear or cancel its click before that probe completes.
        if (action === 'start' && target) {
          if (this.queuedStart)
            return Promise.resolve(this.idle('Another dictation command is still pending.'));
          this.queuedStart = target;
          return this.pending.then(() => {
            if (this.queuedStart !== target) return this.idle();
            this.queuedStart = undefined;
            return this.request(action, onState, provider, target);
          });
        }
        return this.pending.then(() => this.request(action, onState, provider, target));
      }
      return this.pending.then((status) => {
        const result = { ...status };
        if (action !== 'status') result.error = 'Another dictation command is still pending.';
        return result;
      });
    }
    const operation = this.performRequest(action, onState, provider, target);
    this.pending = operation;
    this.pendingAction = action;
    void operation.then(() => {
      if (this.pending === operation) {
        this.pending = undefined;
        this.pendingAction = undefined;
      }
    });
    return operation;
  }

  dispose(): void {
    this.disposed = true;
    this.generation++;
    this.queuedStart = undefined;
    this.recording?.cancel();
    this.recording = undefined;
    this.handy.dispose();
    this.hex.dispose();
  }

  release(viewId: string): void {
    if (this.queuedStart?.viewId === viewId) this.queuedStart = undefined;
    if (this.recording?.target.viewId !== viewId) return;
    this.recording.cancel();
    this.recording = undefined;
    this.owner = undefined;
    this.observations.delete('hex');
  }

  private idle(error?: string): DictationStatus {
    return {
      available: true,
      running: true,
      state: 'idle',
      provider: 'hex',
      revision: ++this.revision,
      error,
    };
  }

  private async performRequest(
    action: DictationAction,
    onState?: (status: DictationStatus) => void,
    requestedProvider?: DictationProvider,
    target?: DictationRequestTarget
  ): Promise<DictationStatus> {
    if (this.recording) {
      const recording = this.recording;
      if (action === 'status' || action === 'start') {
        return {
          available: true,
          running: true,
          provider: 'hex',
          state: 'recording',
          recordingId: recording.target.requestId,
          revision: ++this.revision,
        };
      }
      if (target?.recordingId !== recording.target.requestId)
        return this.idle('This recording belongs to another composer.');
      try {
        await recording.finish();
        return this.idle();
      } catch (error) {
        return this.idle(
          `Hex dictation failed: ${error instanceof Error ? error.message : String(error)}`
        );
      } finally {
        if (this.recording === recording) this.release(recording.target.viewId);
      }
    }
    const recording =
      action === 'start' && target
        ? new HexRecording(target, (error) => {
            if (this.recording !== recording) return;
            this.release(target.viewId);
            onState?.(this.idle(`Hex dictation failed: ${error.message}`));
          })
        : undefined;
    this.recording = recording;
    let provider = this.owner ?? (action === 'start' ? undefined : requestedProvider);
    let observed: DictationStatus | undefined;
    if (!provider) {
      const [handy, hex] = await Promise.all([
        this.handy.request('status'),
        this.hex.request('status'),
      ]);
      provider = hex.running ? 'hex' : handy.running ? 'handy' : hex.available ? 'hex' : 'handy';
      observed = provider === 'handy' ? handy : hex;
    }
    if (this.disposed) return { available: false, running: false, state: 'idle' };
    if (recording !== this.recording) return this.idle();
    if (provider !== 'hex') this.recording = undefined;
    const generation =
      action === 'status' && this.selected === provider ? this.generation : ++this.generation;
    this.selected = provider;
    const publish = (status: DictationStatus): DictationStatus => {
      const previous = this.observations.get(provider);
      if (status.revision !== undefined && previous && status.revision < previous.rawRevision) {
        return previous.status;
      }
      // Keep finish/cancel routed to the app that accepted the start, even if
      // another app starts running meanwhile.
      if (status.state === 'recording' || status.state === 'processing') this.owner = provider;
      else if (!status.error && status.state === 'idle') this.owner = undefined;
      const result = { ...status, provider, revision: ++this.revision };
      this.observations.set(provider, { rawRevision: status.revision ?? -1, status: result });
      return result;
    };
    const observe = (update: DictationStatus) => {
      if (!this.disposed && generation === this.generation) onState?.(publish(update));
    };
    const status =
      action === 'status' && observed
        ? observed
        : provider === 'handy'
          ? await this.handy.request(action, observe)
          : recording
            ? await this.hex.request(action, observe, recording)
            : await this.hex.request(action, observe);
    if (provider === 'hex' && recording) {
      if (this.recording !== recording) return this.idle();
      if (!recording.active) this.recording = undefined;
    }
    return publish(status);
  }
}
