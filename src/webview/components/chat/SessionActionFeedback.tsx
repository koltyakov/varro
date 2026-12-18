import {
  Show,
  createEffect,
  createSignal,
  createUniqueId,
  onCleanup,
  type Accessor,
} from 'solid-js';

import { Portal } from '@solidjs/web';
import { ariaBoolean } from '../../lib/aria';
import {
  checkIcon,
  copyIcon,
  navArrowDownIcon,
  navArrowUpIcon,
  xmarkIcon,
} from '../../lib/ui-icons';
import { writeClipboard } from '../../lib/write-clipboard';
import { UiIcon } from '../UiIcon';

const SUCCESS_VISIBLE_MS = 1_600;
const WARNING_VISIBLE_MS = 5_000;
/* Matches the `session-action-feedback-out` animation duration, so the toast
   finishes fading before it leaves the DOM. */
const LEAVE_MS = 160;

// Keep toast copy short without changing errors used by recovery logic or losing
// the original detail in the tooltip and accessible label.
const COMPACT_MESSAGES = new Map<string, string>([
  ['Permission automation ownership changed', 'Approval handler moved'],
  ['Failed to respond to permission', 'Permission reply failed'],
  ['Failed to update permissions', 'Permission update failed'],
  ['Wait for the permission mode update to finish before forking', 'Wait for mode update'],
  ['Select a model before compacting the session', 'Select model to compact'],
  [
    'This conversation is unavailable on the connected OpenCode server.',
    'Conversation unavailable',
  ],
  ['Init is only available for blank sessions', 'Init needs a blank chat'],
  ['Problems context is disabled in settings', 'Problems context disabled'],
  ['Problems already added to context', 'Problems already added'],
  ['PDFs must be valid and total 20 MiB or less', 'Valid PDFs, max 20 MiB'],
  ['PDFs must total 20 MiB or less', 'PDF limit is 20 MiB'],
  ['Table attachment timed out. Try selecting it again.', 'Table timed out. Reselect'],
  ['Wait for pending image pastes to finish', 'Wait for image pastes'],
  ['Side questions support text only', 'Text-only side questions'],
  ['Image attached; use a vision-capable model or vision subagent to send it', 'Use vision model'],
  [
    'This paste remains inline. Text attachments support 64 KB per paste and 256 KB per draft.',
    'Large paste kept inline',
  ],
]);

// The feedback component resets this shared state from cleanup when it unmounts.
const [message, setMessage] = createSignal<string | null>(null, { ownedWrite: true });
const [kind, setKind] = createSignal<'success' | 'warning'>('success', { ownedWrite: true });
const [anchor, setAnchor] = createSignal<HTMLElement | undefined>(undefined, {
  ownedWrite: true,
});
const [wrapped, setWrapped] = createSignal(false);
const [leaving, setLeaving] = createSignal(false, { ownedWrite: true });
let leaveTimeout: ReturnType<typeof setTimeout> | undefined;
let clearTimeoutHandle: ReturnType<typeof setTimeout> | undefined;

function reset() {
  clearTimeout(leaveTimeout);
  clearTimeout(clearTimeoutHandle);
  setLeaving(false);
}

export function showSessionActionFeedback(
  nextMessage: string,
  nextKind: 'success' | 'warning' = 'success',
  nextAnchor?: HTMLElement,
  /** Shows multi-sentence instructions in full instead of cutting them to one line. */
  wrap = false
) {
  reset();
  (() => {
    setKind(nextKind);
    setAnchor(nextAnchor);
    setWrapped(wrap);
    setMessage(nextMessage);
  })();
  const visibleMs = nextKind === 'warning' ? WARNING_VISIBLE_MS : SUCCESS_VISIBLE_MS;
  leaveTimeout = setTimeout(() => setLeaving(true), visibleMs);
  clearTimeoutHandle = setTimeout(() => {
    setMessage(null);
    setAnchor(undefined);
    setLeaving(false);
  }, visibleMs + LEAVE_MS);
}

interface SessionActionFeedbackProps {
  error?: Accessor<string | null>;
  errorRetry?: Accessor<(() => void) | null>;
  onDismissError?: () => void;
  status?: Accessor<{ message: string; icon: string; tone?: 'warning' } | null>;
}

export function SessionActionFeedback(props: SessionActionFeedbackProps = {}) {
  const detailsId = createUniqueId();
  const [expanded, setExpanded] = createSignal(false);
  const [clipped, setClipped] = createSignal(false);
  const [copyState, setCopyState] = createSignal<'idle' | 'copied' | 'failed'>('idle');
  let messageElement: HTMLElement | undefined;
  let toggleElement: HTMLButtonElement | undefined;
  // Mirrors the collapsed state for the observer; the open card shows a fixed heading.
  let measuresSummary = true;
  const measureClipping = () => {
    if (!measuresSummary) return;
    setClipped(!!messageElement && messageElement.scrollWidth > messageElement.clientWidth);
  };
  const resizeObserver =
    typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measureClipping);
  const observeMessage = (element: HTMLElement) => {
    if (messageElement) resizeObserver?.unobserve(messageElement);
    messageElement = element;
    resizeObserver?.observe(element);
  };
  const currentError = () => props.error?.() ?? null;
  const currentStatus = () => props.status?.() ?? null;
  const currentMessage = () => currentError() ?? message() ?? currentStatus()?.message ?? null;
  const currentAnchor = () => (currentError() || !message() ? undefined : anchor());
  const currentStatusIcon = () =>
    currentError() || message() ? null : (currentStatus()?.icon ?? null);
  const isWarning = () => !currentError() && message() !== null && kind() === 'warning';
  const hasWarningTone = () =>
    isWarning() || (!currentError() && message() === null && currentStatus()?.tone === 'warning');
  // The open card shows the full error below, so the heading does not repeat it.
  const summary = (full: string) =>
    COMPACT_MESSAGES.get(full) ?? (isExpanded() ? 'Error details' : full);
  // Offer details only when the single summary line is clipped, so compact copy keeps its
  // width. Keep the toggle while open so it can close.
  const hasErrorDetails = () => !!currentError() && (expanded() || clipped());
  const isExpanded = () => !!currentError() && expanded();
  const collapse = () => {
    setExpanded(false);
    setCopyState('idle');
  };
  const copyError = async (error: string) => {
    const copied = await writeClipboard(error);
    if (currentError() === error) setCopyState(copied ? 'copied' : 'failed');
  };

  createEffect(currentMessage, () => {
    collapse();
  });

  createEffect(
    () => ({ message: currentMessage(), open: isExpanded() }),
    ({ open }) => {
      measuresSummary = !open;
      measureClipping();
    }
  );

  onCleanup(() => {
    resizeObserver?.disconnect();
    reset();
    setMessage(null);
    setAnchor(undefined);
    setKind('success');
  });

  return (
    <Show when={currentMessage()}>
      {(visibleMessage) => (
        <Portal mount={currentAnchor()}>
          <div
            class={`session-action-feedback ${currentAnchor() ? 'is-input-anchored' : ''} ${currentError() ? 'is-error' : hasWarningTone() ? 'is-warning' : ''} ${!currentError() && message() !== null && wrapped() ? 'is-wrapped' : ''} ${isExpanded() ? 'is-expanded' : ''} ${!currentError() && leaving() ? 'is-leaving' : ''}`.trim()}
            role={currentError() ? 'alert' : 'status'}
            aria-live={currentError() ? 'assertive' : 'polite'}
            onKeyDown={(event) => {
              if (event.key !== 'Escape' || !isExpanded()) return;
              event.preventDefault();
              event.stopPropagation();
              collapse();
              toggleElement?.focus();
            }}
          >
            <span class="session-action-feedback-icon" aria-hidden="true">
              <Show
                when={currentError() || isWarning()}
                fallback={
                  <UiIcon
                    source={currentStatusIcon() ?? checkIcon}
                    class="session-action-feedback-glyph"
                    width={11}
                    height={11}
                  />
                }
              >
                <span class="session-action-feedback-attention-glyph">!</span>
              </Show>
            </span>
            <span
              ref={observeMessage}
              class="session-action-feedback-message"
              title={visibleMessage()}
              aria-label={visibleMessage()}
            >
              {summary(visibleMessage())}
            </span>
            <Show when={currentError()}>
              <span class="session-action-feedback-actions">
                <Show when={hasErrorDetails()}>
                  <button
                    ref={(element) => {
                      toggleElement = element;
                    }}
                    type="button"
                    class="session-action-feedback-toggle"
                    aria-expanded={ariaBoolean(isExpanded())}
                    aria-controls={isExpanded() ? detailsId : undefined}
                    aria-label={isExpanded() ? 'Hide error details' : 'Show error details'}
                    title={isExpanded() ? 'Hide details' : 'Show details'}
                    onClick={() => (isExpanded() ? collapse() : setExpanded(true))}
                  >
                    <UiIcon
                      source={isExpanded() ? navArrowUpIcon : navArrowDownIcon}
                      class="session-action-feedback-toggle-icon"
                      width={13}
                      height={13}
                    />
                  </button>
                </Show>
                <Show when={props.errorRetry?.()}>
                  {(retry) => (
                    <button type="button" onClick={() => retry()()}>
                      Retry
                    </button>
                  )}
                </Show>
                <button
                  type="button"
                  class="session-action-feedback-dismiss"
                  onClick={() => props.onDismissError?.()}
                  aria-label="Dismiss error"
                  title="Dismiss"
                >
                  <UiIcon
                    source={xmarkIcon}
                    class="session-action-feedback-dismiss-icon"
                    width={13}
                    height={13}
                  />
                </button>
              </span>
            </Show>
            <Show when={isExpanded() ? currentError() : null}>
              {(error) => (
                // The toast is already announced; opening details must not re-announce it.
                <div id={detailsId} class="session-action-feedback-details" aria-live="off">
                  <div class="session-action-feedback-detail">{error()}</div>
                  <button
                    type="button"
                    class="session-action-feedback-copy"
                    onClick={() => void copyError(error())}
                  >
                    <UiIcon
                      source={copyState() === 'copied' ? checkIcon : copyIcon}
                      class="session-action-feedback-copy-icon"
                      width={13}
                      height={13}
                    />
                    <span>
                      {copyState() === 'copied'
                        ? 'Copied'
                        : copyState() === 'failed'
                          ? 'Copy failed'
                          : 'Copy error'}
                    </span>
                  </button>
                </div>
              )}
            </Show>
          </div>
        </Portal>
      )}
    </Show>
  );
}
