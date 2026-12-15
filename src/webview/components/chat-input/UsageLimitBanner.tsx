import { createSignal, createUniqueId, Show } from 'solid-js';
import { getQuotaLimitLabel } from '../../../shared/quota-continuation';
import { ariaBoolean } from '../../lib/aria';
import { useSecondClock } from '../../lib/clock';
import { formatDuration } from '../../lib/time-format';
import { clockIcon, navArrowRightIcon } from '../../lib/ui-icons';
import type { UsageLimitKind } from '../../lib/usage-limit';
import { UiIcon } from '../UiIcon';

export function UsageLimitBanner(props: {
  /** Keep the action layout in flow while its scheduled confirmation is visible. */
  inactive?: boolean;
  kind: UsageLimitKind;
  title: string;
  /** Provider text; omitted when it only repeats the title. */
  message: string;
  /** Structured instructions stay visible even when the raw response is folded. */
  actionMessage?: string;
  summary: string;
  modelLabel: string | null;
  /** OpenCode is retrying the request on its own. */
  retrying: boolean;
  retryAt: number | null;
  attempt: number | null;
  /** When the exhausted provider quota resets, from the retry time or polled provider limits. */
  resetAt: number | null;
  externalAction?: { label: string; link: string } | null;
  onExternalAction?: (link: string) => void;
  showStopRetrying: boolean;
  onStopRetrying: () => void;
  onContinue: () => void;
  onSchedule?: () => void;
  onSwitchProvider: () => void;
}) {
  const countdownTarget = () => (props.retrying ? props.retryAt : props.resetAt);
  const clock = useSecondClock(() => !props.inactive && countdownTarget() !== null);
  const now = () => (props.inactive ? Date.now() : clock());
  const tone = () => (!props.retrying && props.kind === 'quota' ? 'error' : 'warning');
  const detailsId = createUniqueId();
  const [expandedMessage, setExpandedMessage] = createSignal<string>();
  const showDetails = () => expandedMessage() === props.message;
  const retryTime = () => {
    const retryAt = props.retryAt;
    return retryAt !== null && retryAt > now()
      ? `Retrying in ${formatCountdown(retryAt - now())}`
      : 'Retrying now';
  };
  const waitingForReset = () => {
    const resetAt = props.resetAt;
    return !props.retrying && resetAt !== null && resetAt > now();
  };
  const meta = () => {
    const parts = props.modelLabel ? [props.modelLabel] : [];
    const resetAt = props.resetAt;
    if (resetAt !== null && resetAt > now()) {
      parts.push(
        `resets ${formatResetClock(resetAt, now())} (in ${formatResetIn(resetAt - now())})`
      );
    } else if (resetAt !== null) {
      parts.push('limit window has reset');
    } else {
      parts.push(props.summary);
    }
    return parts.join(' · ');
  };
  const message = () => {
    const text = props.message.trim();
    return text !== props.actionMessage && text.toLowerCase() !== props.title.trim().toLowerCase()
      ? text
      : '';
  };
  const quotaWindow = () => props.kind === 'quota' && !props.retrying && props.resetAt !== null;

  return (
    <div
      class="chat-usage-limit-banner"
      inert={props.inactive}
      data-tone={tone()}
      data-state={props.retrying ? 'retrying' : waitingForReset() ? 'waiting' : 'stopped'}
      role="status"
      aria-live="polite"
    >
      <div class="chat-usage-limit-copy">
        <Show
          when={quotaWindow()}
          fallback={
            <>
              <Show
                when={props.retrying}
                fallback={
                  <>
                    <span class="chat-usage-limit-title">{props.title}</span>
                    <span class="chat-usage-limit-meta">{meta()}</span>
                  </>
                }
              >
                <div class="chat-retry-heading">
                  <span class="chat-usage-limit-title">
                    <Show when={props.modelLabel}>{props.modelLabel} · </Show>
                    {props.title}
                  </span>
                  <Show when={message()}>
                    <button
                      type="button"
                      class="chat-retry-details"
                      aria-controls={detailsId}
                      aria-expanded={ariaBoolean(showDetails())}
                      onClick={() => setExpandedMessage(showDetails() ? undefined : props.message)}
                    >
                      {/\b429\b/.test(props.message) ? '429 details' : 'Details'}
                      <UiIcon source={navArrowRightIcon} width={12} height={12} />
                    </button>
                  </Show>
                </div>
                <div class="chat-usage-limit-meta">
                  <UiIcon source={clockIcon} width={14} height={14} />
                  <span role="timer" aria-live="off">
                    {retryTime()}
                  </span>
                  <Show when={props.attempt}>{` · Attempt ${props.attempt}`}</Show>
                </div>
              </Show>
              <Show when={props.actionMessage}>
                {(text) => <span class="chat-usage-limit-message">{text()}</span>}
              </Show>
              <Show when={message() && (props.retrying || !props.actionMessage)}>
                <span
                  id={detailsId}
                  class="chat-usage-limit-message"
                  hidden={props.retrying && !showDetails()}
                >
                  {message()}
                </span>
              </Show>
            </>
          }
        >
          <span class="chat-usage-limit-title">
            {getQuotaLimitLabel(props.message)}{' '}
            {waitingForReset() ? `resets ${formatResetClock(props.resetAt!, now())}` : 'has reset'}
          </span>
        </Show>
      </div>
      <div class="chat-usage-limit-actions">
        <Show when={waitingForReset() && props.onSchedule}>
          <button
            type="button"
            class="chat-usage-limit-action primary"
            title="Send Continue once when the limit resets"
            onClick={() => props.onSchedule?.()}
          >
            Continue after reset
          </button>
        </Show>
        <Show when={!props.retrying && !waitingForReset()}>
          <button
            type="button"
            class="chat-usage-limit-action primary"
            title="Send Continue to retry the interrupted turn"
            onClick={props.onContinue}
          >
            Continue
          </button>
        </Show>
        <div class="chat-usage-limit-alternatives">
          <button
            type="button"
            class={[
              'chat-usage-limit-action',
              { primary: props.retrying || (waitingForReset() && !props.onSchedule) },
            ]}
            title="Choose a model from another provider"
            onClick={props.onSwitchProvider}
          >
            Switch provider
          </button>
          <Show when={waitingForReset()}>
            <button
              type="button"
              class="chat-usage-limit-action"
              title="Send Continue now"
              onClick={props.onContinue}
            >
              Try again
            </button>
          </Show>
        </div>
        <Show when={props.externalAction} keyed>
          {(action) => (
            <button
              type="button"
              class="chat-usage-limit-action"
              onClick={() => props.onExternalAction?.(action.link)}
            >
              {action.label}
            </button>
          )}
        </Show>
        <Show when={props.showStopRetrying}>
          <button
            type="button"
            class={['chat-usage-limit-action', { danger: !props.retrying }]}
            onClick={props.onStopRetrying}
          >
            Stop retrying
          </button>
        </Show>
      </div>
    </div>
  );
}

function formatCountdown(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  if (seconds >= 3600) return formatResetIn(ms);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function formatResetIn(ms: number): string {
  // Minute precision; the second-level countdown is only useful for imminent retries.
  return ms < 60_000 ? 'under a minute' : formatDuration(Math.ceil(ms / 60_000) * 60_000);
}

export function formatResetClock(resetAt: number, now: number): string {
  const reset = new Date(resetAt);
  const time = reset.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return new Date(now).toDateString() === reset.toDateString()
    ? `at ${time}`
    : `${reset.toLocaleDateString([], { month: 'short', day: 'numeric' })} at ${time}`;
}
