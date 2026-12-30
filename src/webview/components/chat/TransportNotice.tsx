import { Show, createEffect, createMemo, createSignal, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { SlowRequest } from '../../../shared/connection-notices';
import { dismissConnectionNotice } from '../../lib/connection-report';
import { describeSlowRequests, listSlowRequests } from '../../lib/slow-requests';
import { formatElapsedClock } from '../../lib/time-format';
import { clockIcon, xmarkIcon } from '../../lib/ui-icons';
import { ServiceSymbol } from '../ServiceStatus';
import { UiIcon } from '../UiIcon';

// Overlays mount and unmount while a message is on screen.
const [messageSlot, setMessageSlot] = createSignal<HTMLElement | undefined>(undefined, {
  ownedWrite: true,
});

/** Where an app error or warning joins the notices on screen, if this view shows any. */
export const messageNoticeSlot = messageSlot;

/**
 * Floats notices over the top of the view, so that they never move the content below. They share
 * one card, and an app error or warning goes above them.
 */
export function TransportNoticeOverlay(props: {
  /** Lines up with the message column when the view also shows the session list. */
  inChatColumn: boolean;
  /** Something else covers the view, so messages have to go elsewhere. */
  covered?: boolean;
  children: JSX.Element;
}) {
  let slot: HTMLElement | undefined;
  createEffect(
    () => !props.covered,
    (isOpen) => {
      const target = slot;
      if (!isOpen || !target) return;
      setMessageSlot(target);
      return () => setMessageSlot((current) => (current === target ? undefined : current));
    }
  );
  return (
    <div class="chat-transport-overlay">
      <div class="chat-transport-overlay-stack">
        <div class={['chat-transport-card', { 'chat-main-column': props.inChatColumn }]}>
          <div
            ref={(element) => {
              slot = element;
            }}
            class="contents"
          />
          {props.children}
        </div>
      </div>
    </div>
  );
}

/** The same card for views without notices of their own. */
export function FixedNoticeOverlay(props: { children: JSX.Element }) {
  return (
    <div class="chat-transport-overlay is-fixed">
      <div class="chat-transport-overlay-stack">
        <div class="chat-transport-card">{props.children}</div>
      </div>
    </div>
  );
}

export function TransportNotice(props: {
  icon: string;
  title: string;
  message: string;
  /** Changes every second, so it stays outside the announced region. */
  elapsed?: string;
  details?: string;
  onDismiss: () => void;
}) {
  return (
    <div class="chat-transport-notice is-transport is-warning service-notice" title={props.details}>
      <ServiceSymbol icon={props.icon} tone="warning" />
      <div class="chat-transport-copy" role="status" aria-live="polite">
        <span class="chat-transport-title">{props.title}</span>
        <span class="chat-transport-message">{props.message}</span>
      </div>
      <div class="chat-transport-actions">
        <Show when={props.elapsed}>
          <span class="chat-transport-elapsed">{props.elapsed}</span>
        </Show>
        <button
          type="button"
          class="chat-transport-button chat-transport-dismiss"
          aria-label="Dismiss notice"
          title="Dismiss"
          onClick={() => props.onDismiss()}
        >
          <UiIcon source={xmarkIcon} width={14} height={14} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

export function SlowRequestsNotice(props: { requests: readonly SlowRequest[] }) {
  const [now, setNow] = createSignal(Date.now());
  onSettled(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  });
  const elapsed = createMemo(() => {
    const startedAt = Math.min(...props.requests.map((request) => request.startedAt));
    const seconds = Math.max(0, Math.floor((now() - startedAt) / 1_000));
    // A short clock leaves the title enough room for one line in a narrow sidebar.
    return seconds >= 60 && seconds < 3_600
      ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
      : formatElapsedClock(seconds);
  });
  return (
    <TransportNotice
      icon={clockIcon}
      title="Waiting for OpenCode"
      message={`${describeSlowRequests(props.requests).replace(/^./, (letter) => letter.toUpperCase())} pending.`}
      elapsed={elapsed()}
      details={listSlowRequests(props.requests)}
      onDismiss={() => dismissConnectionNotice('slow')}
    />
  );
}
