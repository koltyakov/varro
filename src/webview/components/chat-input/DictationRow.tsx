import { Show, createSignal, onCleanup } from 'solid-js';
import { attachmentIcon, checkIcon, smoothOutIcon, xmarkIcon } from '../../lib/ui-icons';
import { Tooltip } from '../Tooltip';
import { UiIcon } from '../UiIcon';
import type { DictationControls } from './DictationButton';
import type { DictationPolishPhase } from './dictation-polish';

// Apps that paste the transcript themselves need the composer to keep focus.
const keepComposerFocus = (event: MouseEvent) => event.preventDefault();

/** The red dot and how long the recording has lasted. */
function RecordingTime() {
  const startedAt = Date.now();
  const [seconds, setSeconds] = createSignal(0);
  const timer = setInterval(() => setSeconds(Math.floor((Date.now() - startedAt) / 1_000)), 1_000);
  onCleanup(() => clearInterval(timer));
  const elapsed = () => `${Math.floor(seconds() / 60)}:${String(seconds() % 60).padStart(2, '0')}`;
  return (
    <>
      <span class="composer-dictation-dot" aria-hidden="true" />
      <span class="composer-dictation-time" aria-hidden="true">
        {elapsed()}
      </span>
    </>
  );
}

/** Takes the place of the mic and Send in an input with a single line. */
export function InlineDictationControls(props: { controls: DictationControls }) {
  return (
    <div class="inline-dictation-controls" onMouseDown={keepComposerFocus}>
      <span class="sr-only" role="status">
        Dictation on. Click Done when finished.
      </span>
      <RecordingTime />
      <Show when={props.controls.canCancel()}>
        <Tooltip content="Cancel and discard the recording">
          <button
            type="button"
            class="inline-dictation-cancel"
            aria-label="Cancel dictation"
            disabled={props.controls.busy()}
            onClick={() => props.controls.cancel()}
          >
            <UiIcon source={xmarkIcon} width={15} height={15} />
          </button>
        </Tooltip>
      </Show>
      <Tooltip content="Done">
        <button
          type="button"
          class={`chat-send-button ${props.controls.busy() ? 'disabled' : 'enabled'}`}
          aria-label="Finish dictation"
          disabled={props.controls.busy()}
          onClick={() => props.controls.finish()}
        >
          <UiIcon source={checkIcon} width={15} height={15} />
        </button>
      </Tooltip>
    </div>
  );
}

/** Takes the place of the attachments while the composer records. */
export function DictationRow(props: {
  controls: DictationControls;
  attachmentCount: number;
  onPolish: () => void;
}) {
  const attachmentsLabel = () =>
    `${props.attachmentCount} ${props.attachmentCount === 1 ? 'attachment' : 'attachments'}`;

  return (
    <div class="composer-dictation-row" onMouseDown={keepComposerFocus}>
      <span class="sr-only" role="status">
        Dictation on. Click Done when finished.
      </span>
      <div class="composer-dictation-info">
        <RecordingTime />
        <span class="composer-dictation-label">Recording with {props.controls.providerName()}</span>
        <Show when={props.attachmentCount > 0}>
          <Tooltip content={`${attachmentsLabel()}, hidden while you record`}>
            <span class="composer-dictation-attachments" role="img" aria-label={attachmentsLabel()}>
              <UiIcon source={attachmentIcon} width={13} height={13} />
              {props.attachmentCount}
            </span>
          </Tooltip>
        </Show>
      </div>
      <Tooltip content="Finish and polish with AI. Undo brings back your own words.">
        <button
          type="button"
          class="composer-dictation-polish"
          aria-label="Finish and polish with AI"
          disabled={props.controls.busy()}
          onClick={() => props.onPolish()}
        >
          <UiIcon source={smoothOutIcon} width={18} height={18} />
        </button>
      </Tooltip>
      <Show when={props.controls.canCancel()}>
        <button
          type="button"
          class="composer-dictation-cancel"
          disabled={props.controls.busy()}
          onClick={() => props.controls.cancel()}
        >
          Cancel
        </button>
      </Show>
      <button
        type="button"
        class="composer-dictation-done"
        disabled={props.controls.busy()}
        onClick={() => props.controls.finish()}
      >
        Done
      </button>
    </div>
  );
}

/** Stays after the recording until the dictated words have been cleaned up. */
export function DictationPolishRow(props: { phase: DictationPolishPhase; onCancel: () => void }) {
  return (
    <div class="composer-dictation-row" onMouseDown={keepComposerFocus}>
      <div class="composer-dictation-info">
        <UiIcon source={smoothOutIcon} width={16} height={16} />
        <span class="composer-dictation-label" role="status">
          {props.phase === 'finishing' ? 'Finishing dictation...' : 'Polishing dictation...'}
        </span>
      </div>
      <Tooltip content="Keep the text as dictated">
        <button type="button" class="composer-dictation-cancel" onClick={() => props.onCancel()}>
          Cancel
        </button>
      </Tooltip>
    </div>
  );
}
