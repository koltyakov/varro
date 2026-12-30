import { Show, createEffect, createSignal, createUniqueId, onCleanup } from 'solid-js';
import { Portal } from '@solidjs/web';
import { ariaBoolean } from '../../lib/aria';
import {
  checkIcon,
  copyIcon,
  navArrowDownIcon,
  navArrowUpIcon,
  refreshIcon,
  xmarkIcon,
} from '../../lib/ui-icons';
import { writeClipboard } from '../../lib/write-clipboard';
import { NoticeIcon, splitMessage } from '../Notice';
import { UiIcon } from '../UiIcon';
import { FixedNoticeOverlay, messageNoticeSlot } from './TransportNotice';

const COPY_FEEDBACK_MS = 1_600;

interface MessageNoticeProps {
  tone: 'error' | 'warning';
  message: string;
  retry?: (() => void) | null;
  onDismiss: () => void;
  /** The user is reading or copying the message, so it must not leave by itself. */
  onEngage?: () => void;
  /** The view behind is unavailable, so its notices cannot host this one. */
  detached: boolean;
}

/** An error or warning about the whole view. It joins the connection notices when they show. */
export function MessageNotice(props: MessageNoticeProps) {
  const slot = () => (props.detached ? undefined : messageNoticeSlot());
  return (
    <Show
      when={slot()}
      fallback={
        <Portal>
          <FixedNoticeOverlay>
            <MessageNoticeRow {...props} />
          </FixedNoticeOverlay>
        </Portal>
      }
    >
      <Portal mount={slot()}>
        <MessageNoticeRow {...props} />
      </Portal>
    </Show>
  );
}

function MessageNoticeRow(props: MessageNoticeProps) {
  const detailId = createUniqueId();
  const [expanded, setExpanded] = createSignal(false);
  const [clipped, setClipped] = createSignal(false);
  const [copyState, setCopyState] = createSignal<'idle' | 'copied' | 'failed'>('idle');
  let titleElement: HTMLElement | undefined;
  let toggleElement: HTMLButtonElement | undefined;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  // Mirrors the collapsed state for the observer; open details are never clipped.
  let isCollapsed = true;

  const parts = () => splitMessage(props.message);
  const canExpand = () => !!parts().detail || expanded() || clipped();
  const measure = () => {
    if (!isCollapsed) return;
    setClipped(!!titleElement && titleElement.scrollWidth > titleElement.clientWidth);
  };
  const resizeObserver =
    typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
  const collapse = () => setExpanded(false);
  const copy = async () => {
    const { message } = props;
    props.onEngage?.();
    const copied = await writeClipboard(message);
    if (props.message !== message) return;
    setCopyState(copied ? 'copied' : 'failed');
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => setCopyState('idle'), COPY_FEEDBACK_MS);
  };
  const copyLabel = () =>
    copyState() === 'copied'
      ? 'Copied'
      : copyState() === 'failed'
        ? 'Copy failed'
        : `Copy ${props.tone}`;

  createEffect(
    () => props.message,
    () => {
      collapse();
      setCopyState('idle');
    }
  );
  createEffect(
    () => ({ message: props.message, open: expanded() }),
    ({ open }) => {
      isCollapsed = !open;
      measure();
    }
  );
  onCleanup(() => {
    resizeObserver?.disconnect();
    clearTimeout(copyTimer);
  });

  return (
    <div
      class={[
        'chat-transport-notice is-message',
        `is-${props.tone}`,
        { 'is-expanded': expanded() },
      ]}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !expanded()) return;
        event.preventDefault();
        event.stopPropagation();
        collapse();
        toggleElement?.focus();
      }}
    >
      <NoticeIcon tone={props.tone} />
      <div
        class="chat-transport-copy"
        role={props.tone === 'error' ? 'alert' : 'status'}
        aria-live={expanded() ? 'off' : props.tone === 'error' ? 'assertive' : 'polite'}
      >
        <span
          ref={(element) => {
            titleElement = element;
            resizeObserver?.observe(element);
          }}
          class="chat-transport-title"
        >
          <Show
            when={!expanded()}
            fallback={props.tone === 'error' ? 'Error details' : 'Warning details'}
          >
            {parts().title.replace(/\.$/, '')}
            <Show when={parts().detail}>
              <span class="chat-transport-summary"> {parts().detail}</span>
            </Show>
          </Show>
        </span>
        <Show when={expanded()}>
          <div id={detailId} class="chat-transport-detail" tabindex={0}>
            {props.message.trim()}
          </div>
        </Show>
      </div>
      <div class="chat-transport-actions">
        <div class="chat-transport-hover-actions">
          <Show when={canExpand()}>
            <button
              ref={(element) => {
                toggleElement = element;
              }}
              type="button"
              class="chat-transport-button chat-transport-toggle"
              aria-expanded={ariaBoolean(expanded())}
              aria-controls={expanded() ? detailId : undefined}
              aria-label={expanded() ? 'Hide details' : 'Show details'}
              title={expanded() ? 'Hide details' : 'Show details'}
              onClick={() => {
                props.onEngage?.();
                setExpanded((open) => !open);
              }}
            >
              <UiIcon
                source={expanded() ? navArrowUpIcon : navArrowDownIcon}
                width={14}
                height={14}
                aria-hidden="true"
              />
            </button>
          </Show>
          <Show when={!expanded()}>
            <button
              type="button"
              class={['chat-transport-button chat-transport-copy-button', `is-${copyState()}`]}
              aria-label={copyLabel()}
              title={copyLabel()}
              onClick={() => void copy()}
            >
              <UiIcon
                source={copyState() === 'copied' ? checkIcon : copyIcon}
                width={14}
                height={14}
                aria-hidden="true"
              />
            </button>
          </Show>
          <Show when={props.retry}>
            {(retry) => (
              <button
                type="button"
                class="chat-transport-button"
                aria-label="Retry"
                title="Retry"
                onClick={() => retry()()}
              >
                {/* This glyph fills its box, unlike the others, so it needs a smaller one. */}
                <UiIcon source={refreshIcon} width={11} height={11} aria-hidden="true" />
              </button>
            )}
          </Show>
        </div>
        <button
          type="button"
          class="chat-transport-button chat-transport-dismiss"
          aria-label={`Dismiss ${props.tone}`}
          title="Dismiss"
          onClick={() => props.onDismiss()}
        >
          <UiIcon source={xmarkIcon} width={14} height={14} aria-hidden="true" />
        </button>
      </div>
      <Show when={expanded()}>
        <button
          type="button"
          class={['chat-transport-copy-full', `is-${copyState()}`]}
          onClick={() => void copy()}
        >
          <UiIcon
            source={copyState() === 'copied' ? checkIcon : copyIcon}
            width={12}
            height={12}
            aria-hidden="true"
          />
          {copyLabel()}
        </button>
      </Show>
    </div>
  );
}
