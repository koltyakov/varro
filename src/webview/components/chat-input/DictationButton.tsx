import { Show, createEffect, createSignal, flush, onCleanup, onSettled, untrack } from 'solid-js';
import type { DictationAction, DictationProvider, WebviewMessage } from '../../../shared/protocol';
import { ariaBoolean } from '../../lib/aria';
import { onMessage, postMessage } from '../../lib/bridge';
import { microphoneIcon, microphoneSpeakingSolidIcon } from '../../lib/ui-icons';
import { Tooltip } from '../Tooltip';
import { UiIcon } from '../UiIcon';
import { dismissComposerNotice, showComposerNotice } from './ComposerNotice';
import type { DictationDraft } from './dictation-draft';

const REQUEST_TIMEOUT_MS = 25_000;
/** Longer than the gap between key repeats plus the trip through the extension host. */
const KEY_REPEAT_WINDOW_MS = 250;
const PROVIDER_NAMES: Record<DictationProvider, string> = {
  handy: 'Handy',
  hex: 'Hex',
  wispr: 'Wispr Flow',
};

/** Rewrites "Hex start failed: cause" as what happened and what to do about it. */
function describeError(error: string) {
  const [, app, step, cause] =
    /^(.+?) (start|stop|cancel|dictation) failed: (.+)$/s.exec(error) ?? [];
  if (!cause) return error;
  if (cause === 'Unsupported Hex microphone sample rate.')
    return "Varro can't record from this microphone. Choose another one in Hex.";
  if (step === 'start') return `${app} couldn't start recording. ${cause}`;
  if (step === 'dictation') return `Recording stopped. ${cause} Any text so far is in the prompt.`;
  return `${app} couldn't ${step === 'stop' ? 'finish' : 'cancel'} the recording. ${cause}`;
}

// A side question adds a second mic to the view, but only one input can record at a time.
const [recordingInput, setRecordingInput] = createSignal<symbol | undefined>(undefined, {
  ownedWrite: true,
});
// Signal reads can still return the last render, so handlers compare with this instead.
let currentRecordingInput: symbol | undefined;

function changeRecordingInput(input: symbol | undefined) {
  currentRecordingInput = input;
  setRecordingInput(input);
}

/** Lets the composer finish or cancel the recording that the mic button owns. */
export type DictationControls = {
  providerName: () => string;
  /** Text arrives while the user speaks, not only after they finish. */
  streams: boolean;
  canCancel: () => boolean;
  busy: () => boolean;
  finish(): void;
  cancel(): void;
};

export function DictationButton(props: {
  focusComposer: () => void;
  /** Whether the keyboard shortcut may start recording. Panels and dialogs can cover the composer. */
  canStart?: () => boolean;
  beginDictation?: () => DictationDraft;
  remote: boolean;
  /** Hides the mic while it cannot be used, for example because its dictation app is not running. */
  hideInactive?: boolean;
  /** Hides the mic to save space. The keyboard shortcut still works. */
  hideIdle?: boolean;
  /** The mic may have appeared or disappeared, so the toolbar has to fit again. */
  onVisibilityChange?: (available: boolean) => void;
  /** Receives controls when recording starts, and undefined when it ends. */
  onActivationChange?: (controls: DictationControls | undefined) => void;
  /** The app could not finish the last command, so its text may never arrive. */
  onFailure?: () => void;
  /** Says why dictation did not work. Defaults to the notice above the composer. */
  notify?: (message: string) => void;
  /** Without its input, a recording has nowhere to put its text. */
  cancelOnUnmount?: boolean;
}) {
  const input = Symbol('dictation input');
  const isOtherInputRecording = () =>
    currentRecordingInput !== undefined && currentRecordingInput !== input;
  const otherInputRecording = () => recordingInput() !== undefined && recordingInput() !== input;
  const notify = (message: string) => (props.notify ?? showComposerNotice)(message);
  const [available, setAvailable] = createSignal(false);
  const [running, setRunning] = createSignal(false);
  const [disabledReason, setDisabledReason] = createSignal<string>();
  const [provider, setProvider] = createSignal<DictationProvider>();
  const providerName = () => PROVIDER_NAMES[provider() ?? 'handy'];
  // Prefer observed app state; Handy can fall back to the requested state
  // when its optional lifecycle logs are unavailable.
  const [activationRequested, setActivationRequested] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  // Like pending, this must be visible to a synchronous bridge reply.
  let draft: { id: string; target: DictationDraft } | undefined;
  let queuedAction: (() => void) | undefined;
  let watchedRequestId: string | undefined;
  let lastRevision = -1;
  let lastKeyRepeatAt = -Infinity;
  let pending:
    | { id: string; action: DictationAction; timer: ReturnType<typeof setTimeout> }
    | undefined;

  const label = () => `${activationRequested() ? 'Stop' : 'Start'} ${providerName()} dictation`;
  const stoppedReason = () => disabledReason() ?? `Open ${providerName()} to dictate`;
  const otherInputReason = () =>
    otherInputRecording() ? `${providerName()} is recording in another input.` : undefined;
  const tooltip = () =>
    otherInputRecording() || !running()
      ? (otherInputReason() ?? stoppedReason())
      : activationRequested()
        ? draft
          ? 'Pause to insert text. Click to finish or right-click to discard.'
          : provider() === 'wispr'
            ? 'Click to finish dictation. To discard it, cancel in Wispr Flow.'
            : 'Click to finish dictation'
        : 'Click to dictate. Click Done when finished.';

  const visible = () => {
    if (!available() || props.remote) return false;
    // Hidden for now while recording, because the recording row has Cancel and Done.
    // To bring the active mic back, swap these lines and the ones in `needsFit`.
    // if (activationRequested()) return true;
    if (activationRequested()) return false;
    return !props.hideIdle && ((running() && !otherInputRecording()) || !props.hideInactive);
  };

  // Wispr Flow has no link for cancelling a dictation.
  const canCancel = () => provider() !== 'wispr';

  function updateStatus(nextAvailable: boolean, nextRunning: boolean, recording: boolean) {
    // The app reports its state to every input, whichever one started it.
    const requested = recording && !isOtherInputRecording();
    if (requested) changeRecordingInput(input);
    else releaseInput();
    const activationChanged = activationRequested() !== requested;
    const needsFit =
      nextAvailable !== available() ||
      (nextAvailable &&
        (nextRunning !== running() ||
          // The active mic would need: (activationChanged && props.hideIdle)
          // Fit only when the mic returns, so the toolbar keeps its layout when recording starts.
          (activationChanged && !requested && !props.hideIdle)));
    setAvailable(nextAvailable);
    setRunning(nextRunning);
    if (activationChanged) {
      setActivationRequested(requested);
      props.onActivationChange?.(
        requested
          ? {
              providerName,
              streams: !!draft,
              canCancel,
              busy,
              finish: () => request('stop'),
              cancel: () => request('cancel'),
            }
          : undefined
      );
    }
    if (needsFit) props.onVisibilityChange?.(nextAvailable);
  }

  function releaseInput() {
    if (currentRecordingInput === input) changeRecordingInput(undefined);
  }

  function release(recordingId: string) {
    postMessage({
      type: 'dictation/request',
      payload: { action: 'cancel', provider: 'hex', requestId: crypto.randomUUID(), recordingId },
    });
  }

  function detach() {
    const active = draft;
    if (!active) return;
    draft = undefined;
    release(active.id);
    watchedRequestId = undefined;
    queuedAction = undefined;
    updateStatus(available(), running(), false);
  }

  // Manual edits and chat changes take ownership of the draft immediately,
  // even when the last phrase is still being transcribed.
  createEffect(
    () => (busy() || activationRequested() ? draft?.target.current() : undefined),
    (current) => {
      if (current === false) untrack(detach);
    }
  );

  // The app's state may have changed while the other input used it.
  createEffect(otherInputRecording, (recording, wasRecording) => {
    if (wasRecording && !recording) untrack(refresh);
  });

  function request(action: DictationAction, queuedDraft?: DictationDraft) {
    if (props.remote || (action === 'start' && isOtherInputRecording())) return;
    if (pending) {
      if (action !== 'status' && pending.action === 'status' && !queuedAction) {
        props.focusComposer();
        const target = action === 'start' ? props.beginDictation?.() : draft?.target;
        queuedAction = () => {
          if (target && (!target.current() || (action !== 'start' && target !== draft?.target)))
            return;
          request(action, target);
        };
        setBusy(true);
      }
      return;
    }
    if (action !== 'status') {
      dismissComposerNotice();
      props.focusComposer();
    }
    const id = crypto.randomUUID();
    if (action === 'start') changeRecordingInput(input);
    if (action === 'start' && props.beginDictation)
      draft = { id, target: queuedDraft ?? props.beginDictation() };
    if (action !== 'status') watchedRequestId = id;
    setBusy(action !== 'status');
    const timer = setTimeout(() => {
      pending = undefined;
      setBusy(false);
      if (action !== 'status') {
        detach();
        updateStatus(available(), running(), false);
        props.onFailure?.();
        notify(
          `${providerName()} didn't respond. It may still be recording. Check ${providerName()} before you try again.`
        );
      } else {
        dispatchQueuedAction();
      }
    }, REQUEST_TIMEOUT_MS);
    pending = { id, action, timer };
    const payload: Extract<WebviewMessage, { type: 'dictation/request' }>['payload'] = {
      requestId: id,
      action,
    };
    if ((action === 'stop' || action === 'cancel') && provider()) payload.provider = provider();
    const active = draft;
    if (active && (action === 'stop' || action === 'cancel')) {
      payload.recordingId = active.id;
      if (action === 'cancel') {
        draft = undefined;
        if (active.target.current()) active.target.discard();
      }
    }
    if (!postMessage({ type: 'dictation/request', payload })) {
      clearTimeout(timer);
      pending = undefined;
      setBusy(false);
      detach();
      updateStatus(available(), running(), false);
      if (action !== 'status') {
        props.onFailure?.();
        notify(`Couldn't reach ${providerName()}. Try again in a moment.`);
      }
    }
  }

  /** Runs the keyboard shortcut, which also works while the mic itself is hidden. */
  function toggle() {
    // VS Code runs the shortcut again for every repeat of a held key.
    if (Date.now() - lastKeyRepeatAt < KEY_REPEAT_WINDOW_MS) return;
    if (activationRequested()) return request('stop');
    if (isOtherInputRecording() || props.canStart?.() === false) return;
    if (props.remote) {
      notify('Dictation needs a local VS Code window.');
    } else if (available() && running()) {
      request('start');
    } else if (pending) {
      // The first status check has not said yet whether an app can record.
      if (pending.action === 'status')
        queuedAction ??= () => {
          flush();
          toggle();
        };
    } else {
      notify(available() ? stoppedReason() : 'No supported dictation app was found.');
    }
  }

  function dispatchQueuedAction() {
    const action = queuedAction;
    queuedAction = undefined;
    action?.();
  }

  const unsubscribe = onMessage((message) => {
    if (message.type === 'command/toggle-dictation') return toggle();
    if (message.type === 'dictation/phrase') {
      const active = draft;
      if (active?.id === message.payload.recordingId && active.target.current())
        active.target.insert(message.payload.text);
      return;
    }
    if (message.type !== 'dictation/result') return;
    const command = message.payload.requestId === pending?.id ? pending : undefined;
    if (!command && message.payload.requestId !== watchedRequestId) return;
    if (command) {
      clearTimeout(command.timer);
      pending = undefined;
      setBusy(false);
    }
    const revision = message.payload.revision;
    if (revision !== undefined && revision < lastRevision) {
      if (command) dispatchQueuedAction();
      return;
    }
    if (revision !== undefined) lastRevision = revision;
    const recordingId = message.payload.recordingId;
    if (recordingId && recordingId !== draft?.id) {
      // Only the composer that requested capture can release it.
      if (command?.id === recordingId) release(recordingId);
      queuedAction = undefined;
      draft = undefined;
      updateStatus(available(), running(), false);
      return;
    }
    if (!recordingId) draft = undefined;
    setProvider(message.payload.provider);
    setDisabledReason(message.payload.running ? undefined : message.payload.disabledReason);
    // Focusing another window can report the desktop's recording state.
    // A status probe may confirm an active Hex mic, but cannot turn one on.
    const local =
      message.payload.provider !== 'hex' ||
      command?.action === 'start' ||
      !!recordingId ||
      activationRequested();
    updateStatus(
      message.payload.available,
      message.payload.running,
      local &&
        message.payload.available &&
        message.payload.running &&
        message.payload.state === 'recording'
    );
    if (message.payload.state === 'idle' || message.payload.state === 'unknown')
      watchedRequestId = undefined;
    if (message.payload.error && command?.action !== 'status') {
      props.onFailure?.();
      notify(describeError(message.payload.error));
    }
    if (command) dispatchQueuedAction();
  });
  function refresh() {
    if (document.visibilityState !== 'hidden') request('status');
    else {
      queuedAction = undefined;
      detach();
    }
  }
  const trackKeyRepeat = (event: KeyboardEvent) => {
    if (event.repeat) lastKeyRepeatAt = Date.now();
  };
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  onSettled(() => {
    if (props.remote) return;
    refresh();
    window.addEventListener('focus', refresh);
    window.addEventListener('keydown', trackKeyRepeat, true);
    document.addEventListener('visibilitychange', refresh);
    refreshTimer = setInterval(refresh, 30_000);
  });
  onCleanup(() => {
    if (draft) release(draft.id);
    else if (props.cancelOnUnmount && activationRequested() && canCancel())
      postMessage({
        type: 'dictation/request',
        payload: { action: 'cancel', provider: provider(), requestId: crypto.randomUUID() },
      });
    releaseInput();
    // The toolbar is going away too, so report the end of recording without refitting it.
    if (activationRequested()) props.onActivationChange?.(undefined);
    unsubscribe();
    if (pending) clearTimeout(pending.timer);
    clearInterval(refreshTimer);
    window.removeEventListener('focus', refresh);
    window.removeEventListener('keydown', trackKeyRepeat, true);
    document.removeEventListener('visibilitychange', refresh);
  });

  return (
    <Show when={visible()}>
      <Tooltip content={tooltip()}>
        <button
          type="button"
          class={['toolbar-dictation-button', { 'activation-requested': activationRequested() }]}
          aria-label={label()}
          aria-description={otherInputReason() ?? disabledReason()}
          aria-pressed={ariaBoolean(activationRequested())}
          aria-busy={ariaBoolean(busy())}
          disabled={!running() || busy() || otherInputRecording()}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => request(activationRequested() ? 'stop' : 'start')}
          onContextMenu={(event) => {
            event.preventDefault();
            if (!canCancel()) return;
            if (running() && !busy() && (provider() !== 'hex' || activationRequested()))
              request('cancel');
          }}
        >
          <UiIcon
            source={activationRequested() ? microphoneSpeakingSolidIcon : microphoneIcon}
            width={15}
            height={15}
          />
        </button>
      </Tooltip>
    </Show>
  );
}
