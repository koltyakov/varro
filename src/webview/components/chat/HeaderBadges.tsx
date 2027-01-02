import { createSignal, Show } from 'solid-js';
import type { Session } from '../../types';
import { ariaBoolean } from '../../lib/aria';
import type { SessionListFilter } from '../../lib/session-history';
import { Tooltip } from '../Tooltip';
import { UiIcon } from '../UiIcon';
import { hourglassIcon } from '../../lib/ui-icons';
import { SessionStatusMenu, type SessionStatusMenuTarget } from './SessionStatusMenu';
import type { StatusSession } from './status-sessions';

const HEADER_BADGE_TOOLTIP_DELAY_MS = 1000;

type BadgeMenu = { isOpen: () => boolean; open: (button: HTMLButtonElement) => void };
type SessionsBadgeProps = { count: number; onClick: () => void; menu?: BadgeMenu };

function openBadgeMenu(event: MouseEvent, menu: BadgeMenu | undefined) {
  if (!menu || !(event.currentTarget instanceof HTMLButtonElement)) return;
  event.preventDefault();
  menu.open(event.currentTarget);
}

export function PendingSessionsBadge(props: SessionsBadgeProps) {
  const label = 'Sessions pending background tasks';
  return (
    <Show when={props.count > 0}>
      <Tooltip content={label} delay={HEADER_BADGE_TOOLTIP_DELAY_MS}>
        <button
          type="button"
          class="chat-header-pending-badge"
          aria-label={label}
          aria-haspopup={props.menu ? 'menu' : undefined}
          aria-expanded={ariaBoolean(props.menu?.isOpen() || undefined)}
          onClick={props.onClick}
          onContextMenu={(event) => openBadgeMenu(event, props.menu)}
        >
          <UiIcon source={hourglassIcon} width={14} height={14} />
        </button>
      </Tooltip>
    </Show>
  );
}

export function RunningSessionsBadge(props: SessionsBadgeProps) {
  const label = () => `${props.count} running session${props.count === 1 ? '' : 's'}`;

  return (
    <Show when={props.count > 0}>
      <Tooltip content={label()} delay={HEADER_BADGE_TOOLTIP_DELAY_MS}>
        <button
          type="button"
          class="chat-header-running-badge"
          aria-label={label()}
          aria-haspopup={props.menu ? 'menu' : undefined}
          aria-expanded={ariaBoolean(props.menu?.isOpen() || undefined)}
          onClick={props.onClick}
          onContextMenu={(event) => openBadgeMenu(event, props.menu)}
        >
          <span class="chat-header-running-spinner" aria-hidden="true" />
          <span class="chat-header-running-count">{props.count}</span>
        </button>
      </Tooltip>
    </Show>
  );
}

function DotBadge(props: SessionsBadgeProps & { label: string; class: string; dotClass: string }) {
  return (
    <Show when={props.count > 0}>
      <Tooltip content={props.label} delay={HEADER_BADGE_TOOLTIP_DELAY_MS}>
        <button
          type="button"
          class={props.class}
          aria-label={props.label}
          aria-haspopup={props.menu ? 'menu' : undefined}
          aria-expanded={ariaBoolean(props.menu?.isOpen() || undefined)}
          onClick={props.onClick}
          onContextMenu={(event) => openBadgeMenu(event, props.menu)}
        >
          <span class={props.dotClass} aria-hidden="true" />
        </button>
      </Tooltip>
    </Show>
  );
}

export function AttentionSessionsBadge(props: SessionsBadgeProps) {
  return (
    <DotBadge
      {...props}
      label="Sessions waiting for input or permission"
      class="chat-header-attention-badge"
      dotClass="chat-header-attention-dot"
    />
  );
}

export function FailedSessionsBadge(props: SessionsBadgeProps) {
  return (
    <DotBadge
      {...props}
      label="Failed sessions"
      class="chat-header-failed-badge"
      dotClass="chat-header-failed-dot"
    />
  );
}

export function PlanReadyBadge(props: SessionsBadgeProps) {
  return (
    <DotBadge
      {...props}
      label="Completed plans ready in another chat"
      class="chat-header-plan-badge"
      dotClass="chat-header-plan-dot"
    />
  );
}

export function CompletedSessionsBadge(props: SessionsBadgeProps) {
  return (
    <DotBadge
      {...props}
      label="Completed sessions"
      class="chat-header-completed-badge"
      dotClass="chat-header-completed-dot"
    />
  );
}

/** The status badges of a header. Right-clicking one lists the sessions behind all of them. */
export function SessionStatusBadges(props: {
  failedCount: number;
  attentionCount: number;
  planReadyCount: number;
  completedCount: number;
  runningCount: number;
  pendingCount: number;
  sessions: readonly StatusSession[];
  onOpenSession: (session: Session, useOtherPlace: boolean) => void;
  onOpenFailedSessions: () => void;
  onOpenAttentionSessions: () => void;
  onOpenPlanReadySessions: () => void;
  onOpenCompletedSessions: () => void;
  onOpenRunningSessions: () => void;
  onOpenPendingSessions: () => void;
}) {
  const [menuTarget, setMenuTarget] = createSignal<SessionStatusMenuTarget | null>(null);
  const menuFor = (status: SessionListFilter): BadgeMenu => ({
    isOpen: () => menuTarget()?.status === status,
    open: (button) => {
      if (props.sessions.length === 0) return;
      setMenuTarget({ status, button, fromKeyboard: button.matches(':focus-visible') });
    },
  });

  return (
    <>
      <FailedSessionsBadge
        count={props.failedCount}
        onClick={props.onOpenFailedSessions}
        menu={menuFor('failed')}
      />
      <AttentionSessionsBadge
        count={props.attentionCount}
        onClick={props.onOpenAttentionSessions}
        menu={menuFor('attention')}
      />
      <PlanReadyBadge
        count={props.planReadyCount}
        onClick={props.onOpenPlanReadySessions}
        menu={menuFor('plan-ready')}
      />
      <CompletedSessionsBadge
        count={props.completedCount}
        onClick={props.onOpenCompletedSessions}
        menu={menuFor('completed')}
      />
      <RunningSessionsBadge
        count={props.runningCount}
        onClick={props.onOpenRunningSessions}
        menu={menuFor('running')}
      />
      <PendingSessionsBadge
        count={props.pendingCount}
        onClick={props.onOpenPendingSessions}
        menu={menuFor('pending')}
      />
      <Show when={menuTarget()}>
        {(target) => (
          <SessionStatusMenu
            target={target()}
            entries={props.sessions}
            onOpenSession={props.onOpenSession}
            onClose={() => setMenuTarget(null)}
          />
        )}
      </Show>
    </>
  );
}
