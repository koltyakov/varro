import { createEffect, createMemo, For, Show } from 'solid-js';
import { Portal } from '@solidjs/web';
import type { Session } from '../../types';
import { normalizeSessionTitle } from '../../../shared/session-title';
import { findStuckBackgroundReason } from '../../lib/background-session-status';
import { formatRelativeAge } from '../../lib/message-metrics';
import { clampPopupToViewport } from '../../lib/popup-position';
import type { SessionListFilter } from '../../lib/session-history';
import { getSessionTreeIds, state } from '../../lib/state';
import { hourglassIcon, warningCircleIcon } from '../../lib/ui-icons';
import { UiIcon } from '../UiIcon';
import { getSessionStatusIndicatorClass, getSessionStatusIndicatorTitle } from './SessionListView';
import type { StatusSession } from './status-sessions';

export type SessionStatusMenuTarget = {
  /** The status whose badge was right-clicked. */
  status: SessionListFilter;
  button: HTMLButtonElement;
  /** Opened from a badge with keyboard focus, so a row starts selected. */
  fromKeyboard: boolean;
};

type MenuRow = {
  entry: StatusSession;
  /** The update time when the row was first shown. */
  updated: number;
};

type OpenMenu = {
  target: SessionStatusMenuTarget;
  openedAt: number;
  rows: readonly MenuRow[];
};

/** Lists the sessions behind every header badge. */
export function SessionStatusMenu(props: {
  target: SessionStatusMenuTarget;
  entries: readonly StatusSession[];
  onOpenSession: (session: Session, useOtherPlace: boolean) => void;
  onClose: () => void;
}) {
  let menuRef: HTMLDivElement | undefined;
  // Running sessions keep changing their update time. Hold the order and the ages while the menu is
  // open, so no row moves under the pointer. Sessions that arrive later go to the end.
  const menu = createMemo<OpenMenu>((previous) => {
    const { target, entries } = props;
    const held = previous?.target === target ? previous : undefined;
    const remaining = new Map(entries.map((entry) => [entry.session.id, entry]));
    const rows: MenuRow[] = [];
    for (const { entry, updated } of held?.rows ?? []) {
      const current = remaining.get(entry.session.id);
      if (!current) continue;
      remaining.delete(entry.session.id);
      rows.push({ entry: current, updated });
    }
    for (const entry of remaining.values())
      rows.push({ entry, updated: entry.session.time.updated });
    return { target, openedAt: held?.openedAt ?? Date.now(), rows };
  });
  const items = () => [
    ...(menuRef?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []),
  ];

  const moveFocus = (key: string) => {
    const buttons = items();
    const last = buttons.length - 1;
    const current = buttons.findIndex((item) => item === document.activeElement);
    const next =
      key === 'Home'
        ? 0
        : key === 'End'
          ? last
          : key === 'ArrowDown'
            ? current >= last
              ? 0
              : current + 1
            : current <= 0
              ? last
              : current - 1;
    menuRef?.setAttribute('data-keyboard', '');
    buttons[next]?.focus();
  };

  createEffect(
    () => props.target,
    (target) => {
      const closeIfOutside = (event: Event) => {
        if (event.target instanceof Node && menuRef?.contains(event.target)) return;
        props.onClose();
      };
      // Listen on the window: a session can leave the list and take the focus with it.
      const handleKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          props.onClose();
          target.button.focus();
        } else if (event.key === 'Tab') {
          event.preventDefault();
          props.onClose();
          target.button.focus();
        } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault();
          event.stopPropagation();
          moveFocus(event.key);
        }
      };
      window.addEventListener('contextmenu', closeIfOutside, true);
      window.addEventListener('pointerdown', closeIfOutside, true);
      window.addEventListener('focusin', closeIfOutside);
      window.addEventListener('keydown', handleKeyDown, true);
      queueMicrotask(() => {
        // A selected row under no pointer looks like a stuck hover. Arrow keys still work from here.
        if (!target.fromKeyboard) {
          menuRef?.focus({ preventScroll: true });
          return;
        }
        const entries = menu().rows.map((row) => row.entry);
        const matching =
          entries.find((entry) => entry.status === target.status) ??
          entries.find((entry) => entry.statuses.includes(target.status));
        const buttons = items();
        const index = matching ? entries.indexOf(matching) : 0;
        (buttons[index] ?? buttons[0])?.focus();
      });
      return () => {
        window.removeEventListener('contextmenu', closeIfOutside, true);
        window.removeEventListener('pointerdown', closeIfOutside, true);
        window.removeEventListener('focusin', closeIfOutside);
        window.removeEventListener('keydown', handleKeyDown, true);
      };
    }
  );

  createEffect(
    () => ({ target: props.target, count: props.entries.length }),
    ({ target, count }) => {
      if (count === 0) {
        props.onClose();
        return;
      }
      queueMicrotask(() => {
        if (!menuRef) return;
        const box = target.button.getBoundingClientRect();
        // The badge goes away with its last session. Keep the menu where it opened.
        if (target.button.isConnected) {
          menuRef.style.left = `${box.left}px`;
          menuRef.style.top = `${box.bottom + 2}px`;
        }
        clampPopupToViewport(menuRef);
      });
    }
  );

  return (
    <Portal>
      <div
        ref={(element) => {
          menuRef = element;
        }}
        class="session-item-actions-menu context-menu session-status-menu"
        role="menu"
        tabindex={-1}
        onMouseMove={() => menuRef?.removeAttribute('data-keyboard')}
        aria-label="Sessions by status"
        onContextMenu={(event) => event.preventDefault()}
      >
        <For each={menu().rows} keyed={(row) => row.entry.session.id}>
          {(row) => (
            <button
              type="button"
              role="menuitem"
              data-session-id={row().entry.session.id}
              // Arrow keys continue from the row under the pointer.
              onMouseMove={(event) => {
                if (document.activeElement !== event.currentTarget)
                  event.currentTarget.focus({ preventScroll: true });
              }}
              onClick={(event) => {
                const { session } = row().entry;
                props.onClose();
                props.onOpenSession(session, event.altKey);
              }}
            >
              <StatusIndicator session={row().entry.session} status={row().entry.status} />
              <span class="session-status-menu-title">
                {normalizeSessionTitle(row().entry.session.title) || 'Untitled'}
              </span>
              <span class="session-status-menu-age">
                {formatRelativeAge(row().updated, menu().openedAt)}
              </span>
            </button>
          )}
        </For>
      </div>
    </Portal>
  );
}

function StatusIndicator(props: { session: Session; status: SessionListFilter }) {
  const stuckReason = createMemo(() =>
    props.status === 'pending'
      ? findStuckBackgroundReason(
          [props.session.id, ...getSessionTreeIds(props.session.id)],
          state.sessionStatus
        )
      : undefined
  );
  const label = () => {
    const reason = stuckReason();
    return reason
      ? `Background process may be stuck: ${reason}`
      : getSessionStatusIndicatorTitle(props.status);
  };
  return (
    <span class="session-status-menu-indicator">
      <span
        class={[
          `session-status-indicator ${getSessionStatusIndicatorClass(props.status)}`,
          { 'is-stuck': !!stuckReason() },
        ]}
        role="img"
        title={label()}
        aria-label={label()}
      >
        <Show when={props.status === 'pending'}>
          <UiIcon
            source={stuckReason() ? warningCircleIcon : hourglassIcon}
            width={12}
            height={12}
          />
        </Show>
      </span>
    </span>
  );
}
