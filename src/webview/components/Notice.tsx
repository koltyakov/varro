import { Show, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { infoCircleIcon } from '../lib/ui-icons';
import { UiIcon } from './UiIcon';

export type NoticeTone = 'error' | 'warning' | 'info';

const LONGEST_TITLE = 120;

/** Splits off the first clause or sentence, which says what happened. The rest says why. */
export function splitMessage(message: string) {
  const text = message.trim();
  const [, title, detail] = /^(.{1,100}?)(?::\s+|\n+|(?<=\.)\s+(?=\p{Lu}))(.+)$/su.exec(text) ?? [];
  if (title && detail) return { title, detail };
  return text.length <= LONGEST_TITLE
    ? { title: text, detail: '' }
    : { title: 'Something went wrong', detail: text };
}

/** The pill for a short message that leaves by itself, at the top or above the composer. */
export function FeedbackPill(props: {
  tone: 'success' | 'warning' | 'progress';
  /** Replaces the tick or exclamation mark. */
  icon?: string;
  /** The short text to show. */
  children: JSX.Element;
  /** The whole message, when the pill only shows the start of it. */
  tooltip?: string;
  class?: string;
  leaving?: boolean;
}) {
  return (
    <div
      class={[
        'session-action-feedback',
        `is-${props.tone}`,
        props.class ?? '',
        { 'is-leaving': !!props.leaving },
      ]}
      role="status"
      aria-live="polite"
      title={props.tooltip}
    >
      <span class="session-action-feedback-icon" aria-hidden="true">
        <Show when={props.icon}>{(icon) => <UiIcon source={icon()} width={11} height={11} />}</Show>
      </span>
      <span class="session-action-feedback-message">{props.children}</span>
    </div>
  );
}

/** A solid disc with an exclamation mark, drawn in CSS, or an outlined information icon. */
export function NoticeIcon(props: { tone: NoticeTone }) {
  return (
    <Show
      when={props.tone === 'info'}
      fallback={<span class="notice-icon notice-disc" aria-hidden="true" />}
    >
      <UiIcon
        source={infoCircleIcon}
        class="notice-icon"
        width={18}
        height={18}
        aria-hidden="true"
      />
    </Show>
  );
}

const NOTICE_ROLES = { error: 'alert', warning: 'status', info: 'note' } as const;

/** A plain row in a panel, dialog or list that has to say something is wrong or not available. */
export function Notice(props: {
  tone: NoticeTone;
  title?: JSX.Element;
  /** Plain text. What happened becomes the title and the rest goes below it. */
  message?: string;
  children?: JSX.Element;
  /** Buttons beside the text. They take the notice's button style. */
  action?: JSX.Element;
  class?: string;
}) {
  const parts = createMemo(() => (props.message ? splitMessage(props.message) : undefined));
  // A detail after a colon often starts in lower case. Paths and names stay as they are.
  const detail = () =>
    parts()?.detail.replace(/^[a-z]+(?= )/, (word) => word[0]!.toUpperCase() + word.slice(1));
  const title = () => props.title ?? parts()?.title.replace(/\.$/, '');
  return (
    <div class={['notice', `is-${props.tone}`, props.class ?? '']} role={NOTICE_ROLES[props.tone]}>
      <NoticeIcon tone={props.tone} />
      <Show when={title()}>
        <strong class="notice-title">{title()}</strong>
      </Show>
      {props.action}
      <Show when={detail() || props.children}>
        <div class="notice-copy">
          <Show when={detail()}>
            <p>{detail()}</p>
          </Show>
          {props.children}
        </div>
      </Show>
    </div>
  );
}
