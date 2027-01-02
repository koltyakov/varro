import profileIcon from 'iconoir/icons/profile-circle.svg';
import wifiWarningIcon from 'iconoir/icons/wifi-warning.svg';
import { Show, Loading, createMemo, createSignal, lazy, onSettled, untrack } from 'solid-js';
import { Portal } from '@solidjs/web';
import { MessageList } from '../MessageList';
import { ChatInput, type QuotaResetSection } from '../ChatInput';
import { ActiveChatHeader, SessionPickerHeader } from './ChatHeader';
import { WindowChatThemeToggle } from './WindowChatThemeToggle';
import { activateSessionRow, SessionListView } from './SessionListView';
import type { SessionIndicatorSets } from './SessionListView';
import type { StatusSession } from './status-sessions';
import type { SessionListFilter } from '../../lib/session-history';
import type { SlowRequest } from '../../../shared/connection-notices';
import { onMessage } from '../../lib/bridge';
import { dismissConnectionNotice } from '../../lib/connection-report';
import { hasExpandedDiffOverlay } from '../../lib/diff-overlay-state';
import { editingMessage, inlineEditMount } from '../../lib/message-edit-state';
import { createMessageSnapshots, MessageSnapshotsContext } from '../../lib/message-snapshots';
import { ralphStore } from '../../lib/stores/ralph-store';
import {
  setComposerFocusKey,
  setShowMcpSettings,
  setShowModels,
  setShowPermissionSettings,
  setShowSkillSettings,
  state,
} from '../../lib/state';
import { isFunction } from '../../lib/runtime-values';
import { SideQuestionDialog, type SideQuestionPlacement } from '../SideQuestionDialog';
import { SideQuestionRow } from '../chat-input/SideQuestionRow';
import { ManagedSubagentFooter } from './ManagedSubagentFooter';
import { ServiceSymbol } from '../ServiceStatus';
import { SettingsPanelBoundary } from './SettingsPanelBoundary';
import { SlowRequestsNotice, TransportNotice, TransportNoticeOverlay } from './TransportNotice';
import {
  closeSideQuestion,
  minimizeSideQuestion,
  openSideQuestionView,
  parkedSideQuestionView,
} from './side-question';

/** From here the chat has room for a side question beside it. */
const SIDE_COLUMN_MEDIA_QUERY = '(min-width: 960px)';

const LazyRalphDashboard = lazy(() =>
  import('../ralph/RalphDashboard').then((module) => ({ default: module.RalphDashboard }))
);
const LazyModelsPanel = lazy(() =>
  import('../ModelsPanel').then((module) => ({ default: module.ModelsPanel }))
);
const LazyPermissionSettingsPanel = lazy(() =>
  import('../PermissionSettingsPanel').then((module) => ({
    default: module.PermissionSettingsPanel,
  }))
);
const LazySkillSettingsPanel = lazy(() =>
  import('../SkillSettingsPanel').then((module) => ({ default: module.SkillSettingsPanel }))
);
const LazyMcpSettingsPanel = lazy(() =>
  import('../McpSettingsPanel').then((module) => ({ default: module.McpSettingsPanel }))
);

function activeRalphSessionId() {
  const id = state.activeSessionId;
  return id && ralphStore.isRalphSession(id) ? id : null;
}

// Hosts the single live ChatInput. While a message is being edited the
// composer DOM relocates into the edited message row (the Portal moves the
// existing nodes - component state is preserved); otherwise it sits in the
// bottom slot.
function ComposerHost(props: { onQuotaResetSection(section: QuotaResetSection | null): void }) {
  const [bottomMount, setBottomMount] = createSignal<HTMLElement | null>(null);
  const [parkingMount, setParkingMount] = createSignal<HTMLElement | null>(null);
  const mountTarget = () => {
    const inlineMount = inlineEditMount();
    if (inlineMount) return inlineMount;
    const editing = editingMessage();
    // Park only while an existing row is acquiring its inline slot. A failed
    // replacement can remove that row; keep its draft and Cancel control visible.
    const hasEditRow =
      editing &&
      state.messages.some(
        (entry) => entry.info.id === editing.messageId && entry.info.sessionID === editing.sessionId
      );
    return hasEditRow ? parkingMount() : bottomMount();
  };

  return (
    <>
      {/* The composer hides its blocks then, or is up in the edited message. */}
      <Show when={editingMessage() || hasExpandedDiffOverlay()}>
        <StandaloneSideQuestionRow isLast={!!inlineEditMount()} />
      </Show>
      <div class="composer-bottom-slot" ref={setBottomMount} />
      <div hidden ref={setParkingMount} />
      <Show when={!!mountTarget()}>
        <Portal mount={mountTarget()!}>
          <ChatInput onQuotaResetSection={props.onQuotaResetSection} />
        </Portal>
      </Show>
    </>
  );
}

/** Stands alone where the chat input is missing or shows no composer blocks. */
function StandaloneSideQuestionRow(props: { isLast?: boolean }) {
  return (
    <Show when={parkedSideQuestionView()}>
      <div class={['side-question-standalone-row', { 'is-last': !!props.isLast }]}>
        <SideQuestionRow />
      </div>
    </Show>
  );
}

function Conversation(props: {
  atStartup: boolean;
  managedParentId: string | null;
  parentTitle: string | null;
  onReturnToParent(): void;
}) {
  const [quotaResetSection, setQuotaResetSection] = createSignal<QuotaResetSection | null>(null);
  const snapshots = createMessageSnapshots(() => state.messages);
  return (
    <MessageSnapshotsContext value={snapshots}>
      <MessageList quotaResetSection={quotaResetSection()} atStartup={props.atStartup} />
      <Show
        when={props.managedParentId}
        fallback={<ComposerHost onQuotaResetSection={setQuotaResetSection} />}
      >
        <StandaloneSideQuestionRow />
        <ManagedSubagentFooter
          parentTitle={props.parentTitle}
          onReturnToParent={props.onReturnToParent}
        />
      </Show>
    </MessageSnapshotsContext>
  );
}

export function ChatWorkspace(props: {
  rawSessionIndicators: SessionIndicatorSets;
  shouldRenderWorkspace: boolean;
  isDesktopSessionPaneRight: boolean;
  showDesktopSessionPane: boolean;
  showSessionHeader: boolean;
  showSessionPicker: boolean;
  showModels: boolean;
  showPermissionSettings: boolean;
  showSkillSettings: boolean;
  showMcpSettings: boolean;
  showReconnectBanner: boolean;
  showProviderSetupBanner: boolean;
  onConnectProvider: () => void;
  slowRequests: readonly SlowRequest[];
  sessionFilter: SessionListFilter | null;
  subagentParentId: string | null;
  sidebarSubagentParentId: string | null;
  sessionListFilterLabel: string | null;
  sessionListFilterPrefix: string;
  sessionListFilterTitle?: string;
  sidebarSessionListFilterLabel: string | null;
  sidebarSessionListFilterTitle?: string;
  primarySessionsCount: number;
  shouldShowFailedBadge: boolean;
  shouldShowAttentionBadge: boolean;
  shouldShowPlanReadyBadge: boolean;
  shouldShowCompletedBadge: boolean;
  shouldShowRunningBadge: boolean;
  shouldShowPendingBadge: boolean;
  failedSessionsCount: number;
  attentionSessionsCount: number;
  planReadySessionsCount: number;
  completedSessionsCount: number;
  runningSessionsCount: number;
  pendingSessionsCount: number;
  statusSessions: readonly StatusSession[];
  activePending: boolean;
  sessionSidebarFailedCount: number;
  sessionSidebarAttentionCount: number;
  sessionSidebarPlanReadyCount: number;
  sessionSidebarCompletedCount: number;
  sessionSidebarRunningCount: number;
  sessionSidebarPendingCount: number;
  sessionSidebarStatusSessions: readonly StatusSession[];
  activeTitle: string;
  activeBackTitle: string;
  showDesktopBackButton: boolean;
  activeSubagentRootId: string | null;
  activeSubagentCount: number;
  activeSubagentLabel: string;
  managedSubagentParentId: string | null;
  managedSubagentParentTitle: string | null;
  onClearSessionListView: () => void;
  onOpenAllSessions: () => void;
  onReturnToManagedSubagentParent: () => void;
  onOpenParentSession: () => void;
  onOpenSubagentSessions: (parentSessionId: string) => void;
  onOpenSidebarSubagentSessions: (parentSessionId: string) => void;
  onOpenTopLevelSidebarSessions: () => void;
  onOpenFailedSessions: () => void;
  onOpenAttentionSessions: () => void;
  onOpenPlanReadySessions: () => void;
  onOpenCompletedSessions: () => void;
  onOpenRunningSessions: () => void;
  onOpenPendingSessions: () => void;
  onSendFromPicker: () => void;
  onCommandFromPicker: () => void;
  onCreateSession: () => void;
}) {
  let chatContentRef: HTMLDivElement | undefined;
  function replaceListComposer(openChat: () => void) {
    const transferFocus =
      document.hasFocus() &&
      document.activeElement?.matches('.session-list-new-session .rich-composer');
    // The replacement mounts a fresh focus effect. A previous Focus Chat
    // request belonged to the list and must not run again on mount.
    setComposerFocusKey(0);
    openChat();
    if (!transferFocus) return;
    queueMicrotask(() => {
      if (document.activeElement !== document.body || !document.hasFocus()) return;
      chatContentRef?.querySelector<HTMLElement>('.rich-composer')?.focus({ preventScroll: true });
    });
  }
  const [visiblePrimarySessionsCount, setVisiblePrimarySessionsCount] = createSignal(
    untrack(() => props.primarySessionsCount)
  );
  const [markAllRead, setMarkAllRead] = createSignal<(() => void) | null>(null);
  // Create this memo under the component owner, not in a JSX prop getter read by a click handler.
  const markAllReadAction = createMemo(() => (props.showSessionPicker ? markAllRead() : null));
  const updateMarkAllRead = (action: (() => void) | null) => setMarkAllRead(() => action);
  const showActiveSessionCue = () => {
    if (!chatContentRef) return;
    const header = chatContentRef.querySelector<HTMLElement>(':scope > .chat-header-chat-desktop');
    chatContentRef.style.setProperty('--chat-reselect-top', `${header?.offsetHeight ?? 0}px`);
    chatContentRef.classList.remove('active-session-reselected');
    void chatContentRef.offsetWidth;
    chatContentRef.classList.add('active-session-reselected');
  };
  onSettled(() => {
    const cleanups: Array<() => void> = [];

    cleanups.push(
      onMessage((message) => {
        if (message.type === 'command/highlight-session') showActiveSessionCue();
      })
    );

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });
  const [hasSideColumnRoom, setHasSideColumnRoom] = createSignal(false);
  onSettled(() => {
    if (!isFunction(window.matchMedia)) return;
    const query = window.matchMedia(SIDE_COLUMN_MEDIA_QUERY);
    const update = () => setHasSideColumnRoom(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  });
  const sideQuestion = createMemo(() =>
    props.shouldRenderWorkspace ? openSideQuestionView() : null
  );
  const sideQuestionPlacement = createMemo((): SideQuestionPlacement | null => {
    const view = sideQuestion();
    if (!view) return null;
    if (!hasSideColumnRoom()) return 'dialog';
    return view.thread.expanded() ? 'expanded' : 'column';
  });
  const isChatCovered = () =>
    sideQuestionPlacement() !== null && sideQuestionPlacement() !== 'column';
  const sidebarSubagentParentId = () =>
    props.showSessionPicker ? props.subagentParentId : props.sidebarSubagentParentId;
  const sidebarFilterLabel = () =>
    props.showSessionPicker ? props.sessionListFilterLabel : props.sidebarSessionListFilterLabel;
  const sidebarFilterPrefix = () =>
    props.showSessionPicker ? props.sessionListFilterPrefix : 'Viewing:';
  const sidebarFilterTitle = () =>
    props.showSessionPicker ? props.sessionListFilterTitle : props.sidebarSessionListFilterTitle;
  const sessionPickerHeader = (useSidebarCounts = false) => (
    <SessionPickerHeader
      filterLabel={useSidebarCounts ? sidebarFilterLabel() : props.sessionListFilterLabel}
      filterPrefix={useSidebarCounts ? sidebarFilterPrefix() : props.sessionListFilterPrefix}
      filterTitle={useSidebarCounts ? sidebarFilterTitle() : props.sessionListFilterTitle}
      primarySessionsCount={visiblePrimarySessionsCount()}
      showBackButton={!!(useSidebarCounts ? sidebarSubagentParentId() : props.subagentParentId)}
      subagentParentId={useSidebarCounts ? sidebarSubagentParentId() : props.subagentParentId}
      backTitle={useSidebarCounts ? 'Back to sessions' : undefined}
      showFailedBadge={props.shouldShowFailedBadge}
      showAttentionBadge={props.shouldShowAttentionBadge}
      showPlanReadyBadge={props.shouldShowPlanReadyBadge}
      showCompletedBadge={props.shouldShowCompletedBadge}
      showRunningBadge={props.shouldShowRunningBadge}
      showPendingBadge={props.shouldShowPendingBadge}
      failedCount={useSidebarCounts ? props.sessionSidebarFailedCount : props.failedSessionsCount}
      attentionCount={
        useSidebarCounts ? props.sessionSidebarAttentionCount : props.attentionSessionsCount
      }
      planReadyCount={
        useSidebarCounts ? props.sessionSidebarPlanReadyCount : props.planReadySessionsCount
      }
      completedCount={
        useSidebarCounts ? props.sessionSidebarCompletedCount : props.completedSessionsCount
      }
      runningCount={
        useSidebarCounts ? props.sessionSidebarRunningCount : props.runningSessionsCount
      }
      pendingCount={
        useSidebarCounts ? props.sessionSidebarPendingCount : props.pendingSessionsCount
      }
      statusSessions={useSidebarCounts ? props.sessionSidebarStatusSessions : props.statusSessions}
      onOpenStatusSession={(session, useOtherPlace) =>
        activateSessionRow(
          session,
          null,
          { embedded: useSidebarCounts, onActiveSessionReselect: showActiveSessionCue },
          useOtherPlace
        )
      }
      showNewChatButton
      onMarkAllRead={markAllReadAction()}
      onBack={useSidebarCounts ? props.onOpenTopLevelSidebarSessions : props.onOpenParentSession}
      onClearFilter={
        useSidebarCounts ? props.onOpenTopLevelSidebarSessions : props.onClearSessionListView
      }
      onOpenFailedSessions={props.onOpenFailedSessions}
      onOpenAttentionSessions={props.onOpenAttentionSessions}
      onOpenPlanReadySessions={props.onOpenPlanReadySessions}
      onOpenCompletedSessions={props.onOpenCompletedSessions}
      onOpenRunningSessions={props.onOpenRunningSessions}
      onOpenPendingSessions={props.onOpenPendingSessions}
      onCreateSession={props.onCreateSession}
    />
  );

  const activeChatHeader = (showBackButton: boolean, showActions = true) => (
    <ActiveChatHeader
      title={props.activeTitle}
      showBackButton={showBackButton}
      backTitle={props.activeBackTitle}
      showActions={showActions}
      activeSubagentRootId={props.activeSubagentRootId}
      activeSubagentCount={props.activeSubagentCount}
      activeSubagentLabel={props.activeSubagentLabel}
      failedCount={props.failedSessionsCount}
      attentionCount={props.attentionSessionsCount}
      planReadyCount={props.planReadySessionsCount}
      completedCount={props.completedSessionsCount}
      runningCount={props.runningSessionsCount}
      pendingCount={props.pendingSessionsCount}
      statusSessions={props.statusSessions}
      onOpenStatusSession={(session, useOtherPlace) =>
        activateSessionRow(session, null, {}, useOtherPlace)
      }
      activePending={props.activePending}
      onBack={props.onOpenAllSessions}
      onOpenSubagents={props.onOpenSubagentSessions}
      onOpenFailedSessions={props.onOpenFailedSessions}
      onOpenAttentionSessions={props.onOpenAttentionSessions}
      onOpenPlanReadySessions={props.onOpenPlanReadySessions}
      onOpenCompletedSessions={props.onOpenCompletedSessions}
      onOpenRunningSessions={props.onOpenRunningSessions}
      onOpenPendingSessions={props.onOpenPendingSessions}
      onCreateSession={props.onCreateSession}
    />
  );

  // A transcript opened after the first render belongs to a chat switch, not to startup.
  let startingUp = true;
  onSettled(() => {
    startingUp = false;
  });

  const sessionSidebar = () => (
    <aside class="chat-session-sidebar" aria-label="Sessions">
      <div class="chat-header chat-session-sidebar-header">
        <div class="chat-header-inner chat-session-sidebar-header-inner">
          {sessionPickerHeader(true)}
        </div>
      </div>
      <SessionListView
        rawSessionIndicators={props.rawSessionIndicators}
        embedded
        class="session-list-view-sidebar"
        sessionFilter={props.showSessionPicker ? props.sessionFilter : null}
        subagentParentId={sidebarSubagentParentId()}
        onClearFilter={props.onOpenTopLevelSidebarSessions}
        onOpenSubagents={props.onOpenSidebarSubagentSessions}
        onActiveSessionReselect={showActiveSessionCue}
        onPrimarySessionsCountChange={setVisiblePrimarySessionsCount}
        onMarkAllReadChange={updateMarkAllRead}
      />
    </aside>
  );

  const mainShell = () => (
    <div
      ref={(element) => {
        chatContentRef = element;
      }}
      class="chat-main-shell"
      onAnimationEnd={(event) => {
        if (
          event.target === event.currentTarget &&
          event.animationName === 'active-session-reselected'
        ) {
          event.currentTarget.classList.remove('active-session-reselected');
        }
      }}
    >
      <Show when={props.showSessionHeader}>
        <div class="chat-header chat-header-chat-desktop">
          <div class="chat-header-inner">
            {activeChatHeader(props.showDesktopBackButton, !props.showDesktopSessionPane)}
          </div>
        </div>
      </Show>
      <div class="chat-main-column-shell" inert={isChatCovered()}>
        <Show
          when={activeRalphSessionId()}
          fallback={
            <Conversation
              atStartup={startingUp}
              managedParentId={props.managedSubagentParentId}
              parentTitle={props.managedSubagentParentTitle}
              onReturnToParent={props.onReturnToManagedSubagentParent}
            />
          }
        >
          {(sessionId) => (
            <>
              <Loading>
                <LazyRalphDashboard sessionId={sessionId()} />
              </Loading>
              <StandaloneSideQuestionRow isLast />
            </>
          )}
        </Show>
      </div>
      <Show when={sideQuestion()} keyed>
        {(view) => (
          <SideQuestionDialog
            sessionID={view.sessionID}
            directory={view.directory}
            thread={view.thread}
            placement={sideQuestionPlacement() ?? 'dialog'}
            onMinimize={() => minimizeSideQuestion(view)}
            onClose={() => closeSideQuestion(view)}
          />
        )}
      </Show>
    </div>
  );

  return (
    <div
      class={`interactive-session${props.showModels ? ' interactive-session-showing-models' : ''}${props.showMcpSettings || props.showSkillSettings ? ' interactive-session-showing-mcp-settings' : ''}${props.showPermissionSettings ? ' interactive-session-showing-permission-settings' : ''}`}
      data-side-question={sideQuestionPlacement() ?? undefined}
    >
      <WindowChatThemeToggle />
      <Show when={props.showSessionHeader}>
        <div
          class={`chat-header ${props.shouldRenderWorkspace ? 'chat-header-centered chat-header-chat-layout' : ''}`}
        >
          <div class="chat-header-inner">
            <Show
              when={props.showSessionPicker}
              fallback={activeChatHeader(!props.showDesktopBackButton)}
            >
              {sessionPickerHeader()}
            </Show>
          </div>
        </div>
      </Show>

      <TransportNoticeOverlay
        inChatColumn={props.shouldRenderWorkspace}
        covered={
          props.showModels ||
          props.showPermissionSettings ||
          props.showSkillSettings ||
          props.showMcpSettings
        }
      >
        <Show when={props.showReconnectBanner}>
          <TransportNotice
            icon={wifiWarningIcon}
            title="Reconnecting live updates"
            message="Chat works. Statuses may lag."
            onDismiss={() => dismissConnectionNotice('reconnecting')}
          />
        </Show>
        <Show when={props.slowRequests.length > 0}>
          <SlowRequestsNotice requests={props.slowRequests} />
        </Show>
      </TransportNoticeOverlay>

      <Show when={props.showProviderSetupBanner}>
        <div
          class={`chat-transport-banner chat-provider-setup-banner service-notice ${props.shouldRenderWorkspace ? 'chat-main-column' : ''}`}
          role="status"
          aria-live="polite"
        >
          <ServiceSymbol icon={profileIcon} />
          <div class="chat-transport-copy">
            <span class="chat-transport-title">No providers connected</span>
            <span class="chat-transport-message">Connect a provider to start chatting.</span>
            <button
              type="button"
              class="chat-provider-setup-action"
              onClick={props.onConnectProvider}
            >
              Connect provider
            </button>
          </div>
        </div>
      </Show>

      <Show when={props.showModels}>
        <SettingsPanelBoundary
          name="Models"
          panelClass="models-panel"
          onClose={() => setShowModels(false)}
        >
          <Loading
            fallback={
              <div class="models-panel">
                <div class="chat-messages-loading" role="status" aria-label="Loading models">
                  <span class="chat-messages-loading-dot" />
                  <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.3s' }} />
                  <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.6s' }} />
                </div>
              </div>
            }
          >
            <LazyModelsPanel />
          </Loading>
        </SettingsPanelBoundary>
      </Show>
      <Show when={props.showPermissionSettings}>
        <SettingsPanelBoundary
          name="Permission settings"
          panelClass="permission-settings-panel"
          onClose={() => setShowPermissionSettings(false)}
        >
          <Loading>
            <LazyPermissionSettingsPanel />
          </Loading>
        </SettingsPanelBoundary>
      </Show>
      <Show when={props.showSkillSettings}>
        <SettingsPanelBoundary
          name="Skill settings"
          panelClass="mcp-settings-panel"
          onClose={() => setShowSkillSettings(false)}
        >
          <Loading
            fallback={
              <section class="mcp-settings-panel" aria-label="Skill settings">
                <div class="chat-messages-loading" role="status" aria-label="Loading skills">
                  <span class="chat-messages-loading-dot" />
                  <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.3s' }} />
                  <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.6s' }} />
                </div>
              </section>
            }
          >
            <LazySkillSettingsPanel />
          </Loading>
        </SettingsPanelBoundary>
      </Show>
      <Show when={props.showMcpSettings}>
        <SettingsPanelBoundary
          name="MCP settings"
          panelClass="mcp-settings-panel"
          onClose={() => setShowMcpSettings(false)}
        >
          <Loading
            fallback={
              <section class="mcp-settings-panel" aria-label="MCP settings">
                <div class="chat-messages-loading" role="status" aria-label="Loading MCP settings">
                  <span class="chat-messages-loading-dot" />
                  <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.3s' }} />
                  <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.6s' }} />
                </div>
              </section>
            }
          >
            <LazyMcpSettingsPanel />
          </Loading>
        </SettingsPanelBoundary>
      </Show>

      <Show
        when={props.shouldRenderWorkspace}
        fallback={
          <>
            <SessionListView
              rawSessionIndicators={props.rawSessionIndicators}
              sessionFilter={props.sessionFilter}
              subagentParentId={props.subagentParentId}
              onClearFilter={props.onClearSessionListView}
              onOpenSubagents={props.onOpenSubagentSessions}
              onPrimarySessionsCountChange={setVisiblePrimarySessionsCount}
              onMarkAllReadChange={updateMarkAllRead}
            />
            <div class="session-list-new-session">
              <ChatInput
                newSession
                onBeforeSend={() => replaceListComposer(props.onSendFromPicker)}
                onCommandAccepted={() => replaceListComposer(props.onCommandFromPicker)}
              />
            </div>
          </>
        }
      >
        <div
          class={`chat-workspace ${props.isDesktopSessionPaneRight ? 'chat-workspace-pane-right' : ''}`}
        >
          {mainShell()}
          <Show when={props.showDesktopSessionPane}>{sessionSidebar()}</Show>
        </div>
      </Show>
    </div>
  );
}
