import { Show, createSignal } from 'solid-js';
import { Portal } from '@solidjs/web';
import { currentDraftKey } from '../../lib/app-state';
import { FeedbackPill, splitMessage } from '../Notice';

const VISIBLE_MS = 5_000;
/* Matches the `session-action-feedback-out` animation. */
const LEAVE_MS = 160;

interface Notice {
  message: string;
  draftKey: string;
}

const [notice, setNotice] = createSignal<Notice | null>(null, { ownedWrite: true });
const [leaving, setLeaving] = createSignal(false, { ownedWrite: true });
// Signal reads can still return the last render, so writers compare with this instead.
let current: Notice | null = null;
let leaveTimer: ReturnType<typeof setTimeout> | undefined;
let hideTimer: ReturnType<typeof setTimeout> | undefined;

function replace(next: Notice | null) {
  clearTimeout(leaveTimer);
  clearTimeout(hideTimer);
  current = next;
  setLeaving(false);
  setNotice(next);
}

/**
 * Briefly says above the composer why something there did not work. Only the first sentence shows, so it has to
 * make sense alone. The rest says what to do, for the tooltip and screen readers.
 */
export function showComposerNotice(message: string) {
  replace({ message, draftKey: currentDraftKey() });
  leaveTimer = setTimeout(() => setLeaving(true), VISIBLE_MS);
  hideTimer = setTimeout(dismissComposerNotice, VISIBLE_MS + LEAVE_MS);
}

export function dismissComposerNotice() {
  if (current) replace(null);
}

/** A notice belongs to the draft it was shown for, not to the one that replaces it. */
export function dismissOtherDraftNotice() {
  if (current && current.draftKey !== currentDraftKey()) replace(null);
}

/** Shows above every row over the composer, or at the top of the view when that has no room. */
export function ComposerNotice(props: { atTop: boolean }) {
  return (
    <Show when={notice()} keyed>
      {(shown) => (
        <Show when={props.atTop} fallback={<Pill {...shown} />}>
          <Portal>
            <Pill {...shown} />
          </Portal>
        </Show>
      )}
    </Show>
  );
}

function Pill(props: Notice) {
  const title = () => splitMessage(props.message).title.replace(/\.$/, '');
  const rest = () =>
    props.message.startsWith(title()) ? props.message.slice(title().length) : ` ${props.message}`;
  return (
    // Keeps the caret in the composer when the pill is clicked away.
    <div
      class="composer-notice"
      onMouseDown={(event) => event.preventDefault()}
      onClick={dismissComposerNotice}
    >
      <FeedbackPill
        tone="warning"
        tooltip={/\w/.test(rest()) ? props.message : undefined}
        leaving={leaving()}
      >
        {title()}
        <Show when={rest()}>
          <span class="sr-only">{rest()}</span>
        </Show>
      </FeedbackPill>
    </div>
  );
}
