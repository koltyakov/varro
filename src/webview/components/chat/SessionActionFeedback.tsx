import { Show, createSignal, onCleanup, type Accessor } from 'solid-js';

import { Portal } from '@solidjs/web';
import { FeedbackPill } from '../Notice';
import { MessageNotice } from './MessageNotice';

const SUCCESS_VISIBLE_MS = 1_600;
const WARNING_VISIBLE_MS = 5_000;
/* Matches the `session-action-feedback-out` animation duration, so the toast
   finishes fading before it leaves the DOM. */
const LEAVE_MS = 160;
// Fits one line in a narrow sidebar.
const LONGEST_PILL = 44;

// The feedback component resets this shared state from cleanup when it unmounts.
const [message, setMessage] = createSignal<string | null>(null, { ownedWrite: true });
const [kind, setKind] = createSignal<'success' | 'warning'>('success', { ownedWrite: true });
const [anchor, setAnchor] = createSignal<HTMLElement | undefined>(undefined, {
  ownedWrite: true,
});
const [leaving, setLeaving] = createSignal(false, { ownedWrite: true });
let leaveTimeout: ReturnType<typeof setTimeout> | undefined;
let clearTimeoutHandle: ReturnType<typeof setTimeout> | undefined;

function keepVisible() {
  clearTimeout(leaveTimeout);
  clearTimeout(clearTimeoutHandle);
  setLeaving(false);
}

function clear() {
  keepVisible();
  setMessage(null);
  setAnchor(undefined);
}

export function showSessionActionFeedback(
  nextMessage: string,
  nextKind: 'success' | 'warning' = 'success',
  nextAnchor?: HTMLElement
) {
  keepVisible();
  setKind(nextKind);
  setAnchor(nextAnchor);
  setMessage(nextMessage);
  const visibleMs = nextKind === 'warning' ? WARNING_VISIBLE_MS : SUCCESS_VISIBLE_MS;
  leaveTimeout = setTimeout(() => setLeaving(true), visibleMs);
  clearTimeoutHandle = setTimeout(clear, visibleMs + LEAVE_MS);
}

interface SessionActionFeedbackProps {
  error?: Accessor<string | null>;
  errorRetry?: Accessor<(() => void) | null>;
  onDismissError?: () => void;
  status?: Accessor<{ message: string; icon: string; tone?: 'warning' } | null>;
}

/** Errors and long warnings can be read in full and copied. Other messages leave by themselves. */
export function SessionActionFeedback(props: SessionActionFeedbackProps = {}) {
  const currentError = () => props.error?.() ?? null;
  const currentStatus = () => props.status?.() ?? null;
  const isWarning = () => message() !== null && kind() === 'warning';
  const notice = () =>
    currentError() ??
    (isWarning() && !anchor() && message()!.length > LONGEST_PILL ? message() : null);
  const toast = () => (notice() !== null ? null : (message() ?? currentStatus()?.message ?? null));

  const tone = () => (message() !== null ? kind() : (currentStatus()?.tone ?? 'progress'));

  onCleanup(() => {
    clear();
    setKind('success');
  });

  return (
    <>
      <Show when={notice()}>
        {(text) => (
          <MessageNotice
            tone={currentError() ? 'error' : 'warning'}
            message={text()}
            retry={currentError() ? props.errorRetry?.() : null}
            onDismiss={() => (currentError() ? props.onDismissError?.() : clear())}
            onEngage={() => {
              if (!currentError()) keepVisible();
            }}
            detached={!!currentStatus()}
          />
        )}
      </Show>
      <Show when={toast()}>
        {(text) => (
          <Portal mount={anchor()}>
            <FeedbackPill
              tone={tone()}
              icon={message() === null ? currentStatus()?.icon : undefined}
              class={anchor() ? 'is-input-anchored' : ''}
              leaving={leaving()}
            >
              {text()}
            </FeedbackPill>
          </Portal>
        )}
      </Show>
    </>
  );
}
