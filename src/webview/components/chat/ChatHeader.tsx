import { ariaBoolean } from '../../lib/aria';
import { createEffect, Show, createMemo, createSignal } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { supportsDetachedEditors, supportsEditors } from '../../host/extensions';
import { HostActions } from '../HostActions';
import { Portal } from '@solidjs/web';
import { getLeafPathName } from '../../../shared/path-display';
import type { Session } from '../../types';
import type { SessionDiffSummary, SiblingWorkspaceAlertKind } from '../../../shared/protocol';
import { readSessionPauses } from '../../../shared/session-pauses';
import { isSameWorkspacePath } from '../../../shared/workspace-path';
import { deleteSession } from '../../hooks/useOpenCode';
import { postMessage } from '../../lib/bridge';
import { requestWorkspaceSelection } from '../../lib/workspace-selection';
import { client } from '../../lib/client';
import { useSecondClock } from '../../lib/clock';
import { formatDuration } from '../../lib/message-metrics';
import { getNewChatDraftWorktree } from '../../lib/new-chat-draft';
import { clampPopupToViewport } from '../../lib/popup-position';
import {
  alignRightIcon,
  cableTagIcon,
  gitIcon,
  alignJustifyIcon,
  pinIcon,
  warningCircleIcon,
  xmarkIcon,
} from '../../lib/ui-icons';
import { findStuckBackgroundReason } from '../../lib/background-session-status';
import {
  hasNestedSubagents,
  setSubagentListView,
  subagentListView,
} from '../../lib/subagent-list-view';
import { NavArrowLeftControlIcon } from '../ControlIcons';
import {
  getSessionTreeIds,
  setError,
  setManualWorkspaceSelection,
  setPersistentShowSessionPicker as setShowSessionPicker,
  setState,
  state,
} from '../../lib/state';
import { SessionStatusBadges } from './HeaderBadges';
import type { StatusSession } from './status-sessions';
import type { SessionListFilter } from '../../lib/session-history';
import { SessionActionsMenu, createSessionActionsState } from './SessionActionsMenu';
import { SharedSessionIcon } from './SharedSessionIcon';
import { Tooltip } from '../Tooltip';
import { UiIcon } from '../UiIcon';
import { PlusIcon } from '../PlusIcon';
import { SessionLocationIndicator } from './SessionLocationIndicator';

const SIBLING_ALERT_REMINDER_INTERVAL_MS = 10_000;
const SIBLING_ALERT_COLOR_INTERVAL_MS = 2_000;

function getActiveSession() {
  return state.sessions.find((session) => session.id === state.activeSessionId) ?? null;
}

function isActiveSessionPinned() {
  const sessionId = state.activeSessionId;
  return !!sessionId && state.pinnedSessionIds.includes(sessionId);
}

function isActiveSessionRunning() {
  const sessionId = state.activeSessionId;
  if (!sessionId) return false;
  const type = state.sessionStatus[sessionId]?.type;
  return type === 'busy' || type === 'retry';
}

function siblingWorkspaceAlerts() {
  return state.siblingWorkspaceAlerts;
}

/** Shows the layout a click switches to: a flat list from the tree, a tree from the list. */
function SubagentLayoutToggle() {
  const isTree = () => subagentListView() === 'tree';
  const label = () => (isTree() ? 'Show as flat list' : 'Show as tree');
  return (
    <Tooltip content={label()}>
      <button
        type="button"
        class="chat-header-btn chat-header-subagent-layout"
        onClick={() => setSubagentListView(isTree() ? 'flat' : 'tree')}
        aria-label={label()}
      >
        <UiIcon
          source={isTree() ? alignJustifyIcon : alignRightIcon}
          class="chat-header-button-icon"
          width={16}
          height={16}
        />
      </button>
    </Tooltip>
  );
}

function NewChatButton(props: { onCreateSession: () => void }) {
  const [menuPosition, setMenuPosition] = createSignal<{ x: number; y: number } | null>(null);
  let buttonRef: HTMLButtonElement | undefined;
  let menuRef: HTMLDivElement | undefined;

  const closeMenu = () => setMenuPosition(null);

  createEffect(menuPosition, (position) => {
    if (!position) return;
    const closeIfOutside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && menuRef?.contains(target)) return;
      closeMenu();
    };
    window.addEventListener('contextmenu', closeIfOutside, true);
    window.addEventListener('pointerdown', closeIfOutside, true);
    window.addEventListener('focusin', closeIfOutside);
    return () => {
      window.removeEventListener('contextmenu', closeIfOutside, true);
      window.removeEventListener('pointerdown', closeIfOutside, true);
      window.removeEventListener('focusin', closeIfOutside);
    };
  });

  createEffect(menuPosition, (position) => {
    if (!position) return;
    queueMicrotask(() => {
      if (!menuRef) return;
      clampPopupToViewport(menuRef);
      menuRef.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    });
  });

  return (
    <>
      <Tooltip content="New chat">
        <button
          ref={(element) => {
            buttonRef = element;
          }}
          class="chat-header-btn"
          onClick={() => {
            const mode = state.defaultOpenMode;
            if (mode === 'editor' && supportsEditors()) {
              postMessage({ type: 'chat/new-editor' });
              return;
            }
            if (mode === 'window' && supportsDetachedEditors()) {
              postMessage({ type: 'chat/new-window' });
              return;
            }
            // 'sidebar' (default) and 'terminal': open the blank new-chat draft here.
            // There is no 'create a new session in a terminal' path, so terminal falls back to sidebar.
            props.onCreateSession();
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            setMenuPosition({ x: event.clientX, y: event.clientY });
          }}
          aria-label="New chat"
          aria-haspopup="menu"
          aria-expanded={ariaBoolean(menuPosition() ? 'true' : undefined)}
        >
          <PlusIcon class="chat-header-add-icon" />
        </button>
      </Tooltip>
      <Show when={menuPosition()}>
        {(position) => (
          <Portal>
            <div
              ref={(element) => {
                menuRef = element;
              }}
              class="session-item-actions-menu context-menu"
              role="menu"
              aria-label="New chat actions"
              style={{ left: `${position().x}px`, top: `${position().y}px` }}
              onKeyDown={(event) => {
                if (event.key !== 'Escape') return;
                event.preventDefault();
                closeMenu();
                buttonRef?.focus();
              }}
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  closeMenu();
                  props.onCreateSession();
                }}
              >
                New Chat
              </button>
              <Show when={supportsEditors()}>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    closeMenu();
                    postMessage({ type: 'chat/new-editor' });
                  }}
                >
                  New Chat Editor
                </button>
              </Show>
              <Show when={supportsDetachedEditors()}>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    closeMenu();
                    postMessage({ type: 'chat/new-window' });
                  }}
                >
                  New Chat Window
                </button>
              </Show>
              <HostActions slot="chat.new" onComplete={closeMenu} />
            </div>
          </Portal>
        )}
      </Show>
    </>
  );
}

function SiblingWorkspaceAlertsButton() {
  const [showMenu, setShowMenu] = createSignal(false);
  const [activeKindIndex, setActiveKindIndex] = createSignal(0);
  let buttonRef: HTMLButtonElement | undefined;
  let iconRef: HTMLSpanElement | undefined;
  let menuRef: HTMLDivElement | undefined;
  let previousAlerts = new Map<string, { count: number; kinds: Set<string> }>();
  const alertKinds = createMemo(() => {
    const kinds = new Set<SiblingWorkspaceAlertKind>();
    for (const alert of siblingWorkspaceAlerts()) {
      for (const kind of alert.kinds) kinds.add(kind);
    }
    return [...kinds].toSorted();
  });
  const activeKind = () => {
    const kinds = alertKinds();
    return kinds[activeKindIndex() % kinds.length];
  };
  const label = () =>
    siblingWorkspaceAlerts().length === 1
      ? `Events in sibling workspace ${siblingWorkspaceAlerts()[0]!.name}`
      : `Events in ${siblingWorkspaceAlerts().length} sibling workspaces`;
  const openWorkspace = (path: string) => {
    setShowMenu(false);
    setShowSessionPicker(true);
    setManualWorkspaceSelection(true);
    requestWorkspaceSelection(path);
  };
  const moveMenuFocus = (event: KeyboardEvent) => {
    if (!menuRef || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const items = [...menuRef.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    if (items.length === 0) return;
    event.preventDefault();
    const current = items.findIndex((item) => item === document.activeElement);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : event.key === 'ArrowDown'
            ? (current + 1) % items.length
            : (current - 1 + items.length) % items.length;
    items[next]?.focus();
  };
  const ringIcon = () => {
    if (!iconRef) return;
    iconRef.classList.remove('is-ringing');
    void iconRef.offsetWidth;
    iconRef.classList.add('is-ringing');
  };

  createEffect(
    () => alertKinds().length,
    (kindCount) => {
      setActiveKindIndex(0);
      if (kindCount <= 1) return;
      const interval = window.setInterval(() => {
        setActiveKindIndex((index) => (index + 1) % kindCount);
      }, SIBLING_ALERT_COLOR_INTERVAL_MS);
      return () => window.clearInterval(interval);
    }
  );

  createEffect(
    () =>
      siblingWorkspaceAlerts().map(({ path, count, kinds }) => ({
        path,
        count,
        kinds: [...kinds],
      })),
    (alerts) => {
      const hasNewEvent = alerts.some((alert) => {
        const previous = previousAlerts.get(alert.path);
        return (
          !previous ||
          alert.count > previous.count ||
          alert.kinds.some((kind) => !previous.kinds.has(kind))
        );
      });
      previousAlerts = new Map(
        alerts.map((alert) => [
          alert.path,
          { count: alert.count, kinds: new Set<string>(alert.kinds) },
        ])
      );
      if (alerts.length === 0) return;
      if (hasNewEvent) ringIcon();
      const reminder = window.setInterval(ringIcon, SIBLING_ALERT_REMINDER_INTERVAL_MS);
      return () => window.clearInterval(reminder);
    }
  );

  createEffect(
    () => (showMenu() ? siblingWorkspaceAlerts().length : null),
    (count) => {
      if (count === null) return;
      if (count < 2) {
        setShowMenu(false);
        return;
      }
      const closeIfOutside = (event: Event) => {
        const target = event.target;
        if (!(target instanceof Node)) return;
        if (buttonRef?.contains(target) || menuRef?.contains(target)) return;
        setShowMenu(false);
      };
      const closeOnEscape = (event: KeyboardEvent) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        setShowMenu(false);
        buttonRef?.focus();
      };
      window.addEventListener('pointerdown', closeIfOutside, true);
      window.addEventListener('keydown', closeOnEscape, true);
      return () => {
        window.removeEventListener('pointerdown', closeIfOutside, true);
        window.removeEventListener('keydown', closeOnEscape, true);
      };
    }
  );

  createEffect(showMenu, (open) => {
    if (!open) return;
    queueMicrotask(() => {
      if (!buttonRef || !menuRef) return;
      const buttonBox = buttonRef.getBoundingClientRect();
      menuRef.style.left = `${buttonBox.right - menuRef.offsetWidth}px`;
      menuRef.style.top = `${buttonBox.bottom + 4}px`;
      clampPopupToViewport(menuRef);
      menuRef.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    });
  });

  return (
    <Show when={siblingWorkspaceAlerts().length > 0}>
      <Tooltip content={label()}>
        <button
          ref={(element) => {
            buttonRef = element;
          }}
          type="button"
          class="chat-header-sibling-alerts"
          aria-label={label()}
          aria-haspopup={siblingWorkspaceAlerts().length > 1 ? 'menu' : undefined}
          aria-expanded={ariaBoolean(siblingWorkspaceAlerts().length > 1 ? showMenu() : undefined)}
          onClick={() => {
            const current = siblingWorkspaceAlerts();
            if (current.length === 1) openWorkspace(current[0]!.path);
            else setShowMenu((open) => !open);
          }}
        >
          <span
            ref={(element) => {
              iconRef = element;
            }}
            class="chat-header-sibling-alert-icon"
            data-kind={activeKind()}
            aria-hidden="true"
          >
            <svg viewBox="0 0 24 24" fill="none" width="15" height="15">
              <path
                d="M21 12V15C21 18.3137 18.3137 21 15 21H9C5.68629 21 3 18.3137 3 15V9C3 5.68629 5.68629 3 9 3H12"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
              <circle
                class="chat-header-sibling-alert-dot"
                cx="19"
                cy="5"
                r="3"
                stroke-width="1.5"
              />
            </svg>
          </span>
        </button>
      </Tooltip>
      <Show when={showMenu()}>
        <Portal>
          <div
            ref={(element) => {
              menuRef = element;
            }}
            class="session-item-actions-menu sibling-workspace-alerts-menu"
            role="menu"
            aria-label="Sibling workspace events"
            onKeyDown={moveMenuFocus}
          >
            {siblingWorkspaceAlerts().map((alert) => (
              <button type="button" role="menuitem" onClick={() => openWorkspace(alert.path)}>
                <span>{alert.name}</span>
                <span class="sibling-workspace-alert-count">{alert.count}</span>
              </button>
            ))}
          </div>
        </Portal>
      </Show>
    </Show>
  );
}

async function toggleSessionPinned(sessionId: string) {
  const pinned = !state.pinnedSessionIds.includes(sessionId);
  try {
    const pinnedSessionIds = await client.varro.session.setPinned(sessionId, pinned, {
      directory: state.sessions.find((session) => session.id === sessionId)?.directory,
    });
    setState(storePath('pinnedSessionIds', pinnedSessionIds));
  } catch (error) {
    setError(error instanceof Error ? error.message : String(error));
  }
}

function deleteSessionFromHeader(sessionId: string) {
  setShowSessionPicker(true);
  return deleteSession(sessionId);
}

export function SessionPickerHeader(props: {
  filterLabel: string | null;
  filterPrefix: string;
  filterTitle?: string;
  primarySessionsCount: number;
  showBackButton?: boolean;
  backTitle?: string;
  showFailedBadge: boolean;
  showAttentionBadge: boolean;
  showPlanReadyBadge: boolean;
  showCompletedBadge: boolean;
  showRunningBadge: boolean;
  showPendingBadge?: boolean;
  failedCount: number;
  attentionCount: number;
  planReadyCount: number;
  completedCount: number;
  runningCount: number;
  pendingCount?: number;
  /** Sessions behind the status badges, in menu order. */
  statusSessions: readonly StatusSession[];
  onOpenStatusSession: (session: Session, openInEditor: boolean) => void;
  showNewChatButton?: boolean;
  /** Sub-agent list shown under this header; offers the tree/flat toggle when nested. */
  subagentParentId?: string | null;
  onBack?: () => void;
  onClearFilter: () => void;
  onMarkAllRead?: (() => void) | null;
  onOpenFailedSessions: () => void;
  onOpenAttentionSessions: () => void;
  onOpenPlanReadySessions: () => void;
  onOpenCompletedSessions: () => void;
  onOpenRunningSessions: () => void;
  onOpenPendingSessions: () => void;
  onCreateSession: () => void;
}) {
  return (
    <>
      <div class="chat-header-left">
        <Show when={props.showBackButton}>
          <Tooltip content={props.backTitle || 'Back to parent session'}>
            <button
              class="chat-header-btn"
              onClick={() => props.onBack?.()}
              aria-label={props.backTitle || 'Back to parent session'}
            >
              <NavArrowLeftControlIcon class="chat-header-button-icon chat-header-back-icon" />
            </button>
          </Tooltip>
        </Show>
        <Show
          when={props.filterLabel}
          fallback={
            <span class="chat-header-title-text">
              Sessions <span class="chat-header-title-count">({props.primarySessionsCount})</span>
            </span>
          }
        >
          {(label) => (
            <>
              <span class="chat-header-filter-prefix">{props.filterPrefix}</span>
              <span class="chat-header-filter-chip">
                <Tooltip content={props.filterTitle ?? label()} disabled={!props.filterTitle}>
                  <span class="chat-header-filter-chip-label">{label()}</span>
                </Tooltip>
                <Tooltip content="Clear filter">
                  <button
                    type="button"
                    class="chat-header-filter-chip-remove"
                    onClick={props.onClearFilter}
                    aria-label={`Clear ${label()} filter`}
                  >
                    <UiIcon
                      source={xmarkIcon}
                      class="chat-header-filter-chip-remove-icon"
                      width={10}
                      height={10}
                    />
                  </button>
                </Tooltip>
              </span>
              <Show when={props.onMarkAllRead}>
                <button
                  type="button"
                  class="chat-header-mark-all-read"
                  onClick={() => props.onMarkAllRead?.()}
                  aria-label="Mark all as read"
                >
                  Mark all as read
                </button>
              </Show>
            </>
          )}
        </Show>
      </div>
      <div class="chat-header-actions">
        <SiblingWorkspaceAlertsButton />
        <SessionStatusBadges
          failedCount={props.showFailedBadge ? props.failedCount : 0}
          attentionCount={props.showAttentionBadge ? props.attentionCount : 0}
          planReadyCount={props.showPlanReadyBadge ? props.planReadyCount : 0}
          completedCount={props.showCompletedBadge ? props.completedCount : 0}
          runningCount={props.showRunningBadge ? props.runningCount : 0}
          pendingCount={props.showPendingBadge === false ? 0 : (props.pendingCount ?? 0)}
          sessions={props.statusSessions}
          onOpenSession={props.onOpenStatusSession}
          onOpenFailedSessions={props.onOpenFailedSessions}
          onOpenAttentionSessions={props.onOpenAttentionSessions}
          onOpenPlanReadySessions={props.onOpenPlanReadySessions}
          onOpenCompletedSessions={props.onOpenCompletedSessions}
          onOpenRunningSessions={props.onOpenRunningSessions}
          onOpenPendingSessions={props.onOpenPendingSessions}
        />
        <Show when={hasNestedSubagents(props.subagentParentId)}>
          <SubagentLayoutToggle />
        </Show>
        <Show when={props.showNewChatButton}>
          <NewChatButton onCreateSession={props.onCreateSession} />
        </Show>
      </div>
    </>
  );
}

export function ActiveChatHeader(props: {
  title: string;
  showBackButton: boolean;
  backTitle: string;
  showActions?: boolean;
  activeSubagentRootId: string | null;
  activeSubagentCount: number;
  activeSubagentLabel: string;
  failedCount: number;
  attentionCount: number;
  planReadyCount: number;
  completedCount: number;
  runningCount: number;
  pendingCount?: number;
  /** Sessions behind the status badges, in menu order. */
  statusSessions: readonly StatusSession[];
  onOpenStatusSession: (session: Session, openInEditor: boolean) => void;
  activePending?: boolean;
  onBack: () => void;
  onOpenSubagents: (rootSessionId: string) => void;
  onOpenFailedSessions: () => void;
  onOpenAttentionSessions: () => void;
  onOpenPlanReadySessions: () => void;
  onOpenCompletedSessions: () => void;
  onOpenRunningSessions: () => void;
  onOpenPendingSessions: () => void;
  onCreateSession: () => void;
}) {
  const [workSummary, setWorkSummary] = createSignal<Pick<
    SessionDiffSummary,
    'durationMs' | 'activeStartedAt'
  > | null>(null);
  const [workSummaryReceivedAt, setWorkSummaryReceivedAt] = createSignal(Date.now());
  const clockNow = useSecondClock(
    () => isActiveSessionRunning() && workSummary()?.activeStartedAt != null
  );
  // A fresh summary must not be compared with a clock value from before it arrived.
  const workNow = () => Math.max(clockNow(), workSummaryReceivedAt());
  const workedDurationMs = () => {
    const summary = workSummary();
    if (!summary) return null;
    const activeDuration =
      isActiveSessionRunning() && summary.activeStartedAt !== null
        ? Math.max(0, workNow() - summary.activeStartedAt)
        : 0;
    const total = summary.durationMs + activeDuration;
    return total > 0 ? total : null;
  };

  createEffect(
    () => {
      const sessionId = getActiveSession()?.id ?? state.activeSessionId;
      if (!sessionId) return null;
      isActiveSessionRunning();
      const session = state.sessions.find((entry) => entry.id === sessionId);
      const directory = session?.directory;
      const pausedAt = readSessionPauses(session?.metadata).at(-1)?.pausedAt;
      return {
        sessionId,
        directory,
        updated:
          pausedAt === undefined ? undefined : Math.max(pausedAt, session?.time.updated ?? 0),
      };
    },
    (request) => {
      if (!request) {
        setWorkSummary(null);
        return;
      }
      let cancelled = false;
      client.varro.session
        .diffSummary(request.sessionId, request.updated, { directory: request.directory })
        .then((summary) => {
          if (cancelled) return;
          setWorkSummaryReceivedAt(Date.now());
          setWorkSummary({
            durationMs: summary.durationMs,
            activeStartedAt: summary.activeStartedAt,
          });
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    }
  );

  let titleRef: HTMLSpanElement | undefined;
  let actionsMenuRef: HTMLDivElement | undefined;
  const sessionActions = createSessionActionsState();
  const actionsSession = () => {
    const sessionId = sessionActions.sessionId();
    return sessionId ? (state.sessions.find((session) => session.id === sessionId) ?? null) : null;
  };
  const isActionsSessionPinned = () => {
    const sessionId = sessionActions.sessionId();
    return !!sessionId && state.pinnedSessionIds.includes(sessionId);
  };
  const openActions = (event: MouseEvent) => {
    const session = getActiveSession();
    if (!session) return;
    sessionActions.open(session.id, event);
    queueMicrotask(() =>
      actionsMenuRef?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
    );
  };
  createEffect(sessionActions.sessionId, (id) => {
    if (!id) return;
    const closeIfOutside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && actionsMenuRef?.contains(target)) return;
      sessionActions.close();
    };
    window.addEventListener('contextmenu', closeIfOutside, true);
    window.addEventListener('pointerdown', closeIfOutside, true);
    window.addEventListener('focusin', closeIfOutside);
    return () => {
      window.removeEventListener('contextmenu', closeIfOutside, true);
      window.removeEventListener('pointerdown', closeIfOutside, true);
      window.removeEventListener('focusin', closeIfOutside);
    };
  });
  // Pending rolls up from subagents, so a stuck process anywhere in the tree marks the chat.
  // An ordinary wait has no title marker: the transcript already shows it with its elapsed time.
  const activeStuckLabel = createMemo(() => {
    const sessionId = state.activeSessionId;
    if (!sessionId || !props.activePending) return undefined;
    const reason = findStuckBackgroundReason(
      [sessionId, ...getSessionTreeIds(sessionId)],
      state.sessionStatus
    );
    return reason ? `Background process may be stuck: ${reason}` : undefined;
  });

  return (
    <>
      <div class="chat-header-left">
        <Show when={props.showBackButton}>
          <Tooltip content={props.backTitle}>
            <button class="chat-header-btn" onClick={props.onBack} aria-label={props.backTitle}>
              <NavArrowLeftControlIcon class="chat-header-button-icon chat-header-back-icon" />
            </button>
          </Tooltip>
        </Show>
        <div
          class={['chat-header-session-meta', { 'has-subagents': !!props.activeSubagentRootId }]}
        >
          <span
            ref={(element) => {
              titleRef = element;
            }}
            class="chat-header-session-title"
            tabindex={-1}
            onContextMenu={openActions}
          >
            <span class="chat-header-title-text">{props.title}</span>
            <Show when={activeStuckLabel()}>
              {(label) => (
                <Tooltip content={label()}>
                  <span class="chat-header-stuck-marker" aria-label={label()}>
                    <UiIcon source={warningCircleIcon} width={14} height={14} />
                  </span>
                </Tooltip>
              )}
            </Show>
            <Show when={isActiveSessionPinned()}>
              <Tooltip content="Pinned session">
                <span class="session-item-pinned-marker" aria-label="Pinned session">
                  <UiIcon
                    source={pinIcon}
                    class="session-item-pinned-icon"
                    width={12}
                    height={12}
                  />
                </span>
              </Tooltip>
            </Show>
            <Show when={getActiveSession()?.share?.url}>
              <Tooltip content="Session is shared">
                <span class="chat-header-shared-marker" aria-label="Session is shared">
                  <SharedSessionIcon />
                </span>
              </Tooltip>
            </Show>
          </span>
          <Show when={!state.activeSessionId && getNewChatDraftWorktree()}>
            {(directory) => (
              <Tooltip content={getLeafPathName(directory())} placement="bottom">
                <span
                  class="chat-header-location"
                  role="img"
                  aria-label={`Git worktree: ${getLeafPathName(directory())}`}
                >
                  <UiIcon source={gitIcon} width={14} height={14} />
                </span>
              </Tooltip>
            )}
          </Show>
          <Show when={getActiveSession()}>
            {(session) => (
              <SessionLocationIndicator
                sessionId={session().id}
                directory={session().directory}
                isGitWorktree={session().isGitWorktree}
                moved={Boolean(
                  session().transfer &&
                  !isSameWorkspacePath(session().directory, session().transfer?.originDirectory)
                )}
                readOnly={session().transfer?.available === false}
              />
            )}
          </Show>
          <Show when={props.activeSubagentRootId}>
            {(rootSessionId) => (
              <Tooltip content={props.activeSubagentLabel}>
                <button
                  type="button"
                  class="session-item-subagents session-item-subagents-counter chat-header-subagents"
                  onClick={() => props.onOpenSubagents(rootSessionId())}
                  aria-label={props.activeSubagentLabel}
                >
                  <UiIcon
                    source={cableTagIcon}
                    class="session-item-subagents-icon"
                    width={16}
                    height={16}
                  />
                  <span class="session-item-subagents-count">{props.activeSubagentCount}</span>
                </button>
              </Tooltip>
            )}
          </Show>
          <Show when={workedDurationMs()}>
            {(durationMs) => (
              <span class="chat-header-session-duration">{formatDuration(durationMs())}</span>
            )}
          </Show>
        </div>
      </div>
      <Show when={props.showActions}>
        <div class="chat-header-actions">
          <SiblingWorkspaceAlertsButton />
          <SessionStatusBadges
            failedCount={props.failedCount}
            attentionCount={props.attentionCount}
            planReadyCount={props.planReadyCount}
            completedCount={props.completedCount}
            runningCount={props.runningCount}
            pendingCount={props.pendingCount ?? 0}
            sessions={props.statusSessions}
            onOpenSession={props.onOpenStatusSession}
            onOpenFailedSessions={props.onOpenFailedSessions}
            onOpenAttentionSessions={props.onOpenAttentionSessions}
            onOpenPlanReadySessions={props.onOpenPlanReadySessions}
            onOpenCompletedSessions={props.onOpenCompletedSessions}
            onOpenRunningSessions={props.onOpenRunningSessions}
            onOpenPendingSessions={props.onOpenPendingSessions}
          />
          <NewChatButton onCreateSession={props.onCreateSession} />
        </div>
      </Show>
      <Show when={actionsSession()}>
        {(session) => (
          <SessionActionsMenu
            session={session()}
            state={sessionActions}
            isPinned={isActionsSessionPinned()}
            showOpenAsEditor
            inputIdPrefix="header-session-rename"
            onMenuRef={(element) => {
              actionsMenuRef = element;
            }}
            onEscape={() => titleRef?.focus()}
            onOpenAsEditor={() => setShowSessionPicker(true)}
            onTogglePinned={toggleSessionPinned}
            onDelete={deleteSessionFromHeader}
          />
        )}
      </Show>
    </>
  );
}

export type { SessionListFilter };
