import {
  Show,
  createSignal,
  onSettled,
  onCleanup,
  createEffect,
  createMemo,
  untrack,
} from 'solid-js';
import { Portal } from '@solidjs/web';
import { createSlowApiRequests, reportConnection } from '../lib/connection-report';
import { hasExpandedDiffOverlay } from '../lib/diff-overlay-state';
import { hasOpenModal, modalFocus } from '../lib/modal-focus';
import { preparingPrompt } from '../lib/prompt-admission';
import {
  connectionInitialized,
  currentDraftKey,
  readLatestDraftText,
  getVisibleProviders,
  desktopSessionPaneSide,
  setDesktopSessionPaneSide,
  state,
  showSessionPicker,
  setPersistentShowSessionPicker as setShowSessionPicker,
  setSessionListCovered,
  showModels,
  openAttentionSessionsKey,
  openCompletedSessionsKey,
  sessionSearchFocusKey,
  setSessionSearchFocusKey,
  isLoading,
  isSessionAwaitingInput,
  isSessionUnread,
  getSessionPlanUpdatedAt,
  isActiveSessionWorking,
  getSessionTreeRootId,
  getSelectedAgentForSession,
  persistLastOpenedView,
  setShowModels,
  showPermissionSettings,
  setShowPermissionSettings,
  showSkillSettings,
  setShowSkillSettings,
  showMcpSettings,
  setShowMcpSettings,
  requestComposerFocus,
} from '../lib/state';
import { closeSettingsPanels, leaveSettingsPanel } from '../lib/settings-panels';
import { selectSession, deleteSessionImmediately, refreshRoutingState } from '../hooks/useOpenCode';
import { normalizeSessionTitle } from '../../shared/session-title';
import { ChatWorkspace } from './chat/ChatWorkspace';
import { openSessionAsEditor, openSessionInSidebar } from './chat/SessionActionsMenu';
import { hasComposerAttachments } from './chat-input/interrupted-sends';
import { ConnectionSetup, type ConnectionChoice } from './ConnectionSetup';
import { createProviderSetupPrompt } from './chat/provider-setup-prompt';
import { ralphStore } from '../lib/stores/ralph-store';
import {
  getDiscardableActiveBlankSessionId,
  openNewChatForListSend,
  startNewChatDraft,
  restoreComposerSelectionForView,
} from '../lib/new-chat-draft';
import {
  shouldHideEmptySessionFromList,
  isEmptySession as isEmptySessionMetadata,
  shouldPruneEmptySession,
} from '../lib/empty-session';
import {
  createStableSessionIndicators,
  deriveSessionIndicators,
  getRecentSessions,
  getRecycleBinSessionIds,
  getPrimarySessionsForFilter,
  getSessionListFilterLabel,
  groupSessions,
  isPrimarySession,
  isRunningSession,
  isSessionFailureUnread,
  revealSessionEditor,
  shouldShowSessionHeaderBadge,
} from './chat/SessionListView';
import {
  compactSlowRequests,
  NO_CONNECTION_REPORT,
  type ConnectionNoticeKind,
  type ConnectionReport,
  type SlowRequest,
} from '../../shared/connection-notices';
import {
  type SessionListFilter,
  EMPTY_SESSION_HISTORY,
  canNavigateSessionHistory,
  navigateSessionHistory,
  recordSessionHistory,
  removeFromSessionHistory,
  type SessionHistoryDirection,
  type SessionHistoryState,
  type SessionHistoryView,
} from '../lib/session-history';
import { onMessage, postMessage } from '../lib/bridge';
import { compareSessionsForDisplay } from '../lib/session-order';
import {
  consumeProviderConnectionRequest,
  providerConnectionRequest,
  requestProviderConnection,
} from '../lib/provider-connection-state';
import { client, serverEvents } from '../lib/client';
import { createPendingBackgroundSessionIds } from '../lib/background-session-status';
import type { Provider, Session } from '../types';
import {
  clearDirectSessionReturn,
  clearDirectSessionReturnUnless,
  getDirectSessionReturnId,
} from '../lib/session-navigation';
import { isFunction } from '../lib/runtime-values';
import { asRecord, isString } from '../../shared/type-utils';
import { ProviderConnectionDialog } from './ProviderConnectionDialog';
import { BackgroundProcessDialog } from './BackgroundProcessDialog';
import {
  discardSideQuestions,
  sideQuestionChanges,
  toggleSideQuestion,
} from './chat/side-question';
import { backgroundProcessView, closeBackgroundProcessView } from '../lib/background-process-view';
import {
  clearSubagentSessionsRequest,
  subagentSessionsRequest,
} from '../lib/subagent-sessions-view';
import { readWebviewInstanceContext } from '../lib/state-stored-values';
import { isSessionTransferHidden } from '../lib/session-transfer';

type HeaderSessionCounts = {
  running: number;
  attention: number;
  failed: number;
  planReady: number;
  completed: number;
  sidebarRunning: number;
  sidebarAttention: number;
  sidebarFailed: number;
  sidebarPlanReady: number;
  sidebarCompleted: number;
};

type PublishedUnreadState = {
  kind: 'completed' | 'plan-ready';
  unread: boolean;
  markerAt: number;
};

const DESKTOP_SESSION_LAYOUT_MEDIA_QUERY = '(min-width: 1400px)';
const NEXT_SESSION_PANE_SIDE = { right: 'left', left: 'hidden', hidden: 'right' } as const;
const RECONNECT_BANNER_SHOW_DELAY_MS = 10_000;
const RECONNECT_BANNER_MIN_VISIBLE_MS = 2000;
const EMPTY_SESSION_DELETE_DELAY_MS = 0;
const SESSION_LIST_CLOCK_INTERVAL_MS = 60_000;

function isDirectlyRunningSession(session: Session, compactingSessionIds: ReadonlySet<string>) {
  return (
    isRunningSession(
      session.id,
      compactingSessionIds.has(session.id) || !!session.time.compacting
    ) ||
    (session.id === state.activeSessionId && isLoading())
  );
}

export function Chat(props: { firstConnection?: boolean } = {}) {
  const webviewContext = readWebviewInstanceContext();
  const isEditorSurface = webviewContext?.surface === 'editor';
  const [providerConnectionData, setProviderConnectionData] = createSignal<{
    providers: Provider[];
    error: string;
    loading: boolean;
    providerID: string | null;
    methodID?: string;
  } | null>(null);

  createEffect(
    () => ({ request: providerConnectionRequest(), data: providerConnectionData() }),
    ({ request, data }) => {
      if (!request || data) return;
      untrack(() => consumeProviderConnectionRequest(request.id));
      const loadingState = {
        providers: [],
        error: '',
        loading: true,
        providerID: request.providerID,
        methodID: request.methodID,
      };
      setProviderConnectionData(loadingState);
      void client.config.providerCatalog().then(
        (catalog) => {
          if (providerConnectionData() !== loadingState) return;
          setProviderConnectionData({
            providers: catalog.all,
            error: '',
            loading: false,
            providerID: request.providerID,
            methodID: request.methodID,
          });
        },
        (error) => {
          if (providerConnectionData() !== loadingState) return;
          setProviderConnectionData({
            providers: [],
            error: error instanceof Error ? error.message : String(error),
            loading: false,
            providerID: request.providerID,
            methodID: request.methodID,
          });
        }
      );
    }
  );
  const [sessionFilter, setSessionFilter] = createSignal<SessionListFilter | null>(null);
  createEffect(
    () => {
      const view = backgroundProcessView();
      return !!view && view.sessionID !== state.activeSessionId;
    },
    (close) => {
      if (close) closeBackgroundProcessView();
    }
  );
  onCleanup(closeBackgroundProcessView);
  createEffect(sideQuestionChanges, ({ stale, reconnected, url }) => {
    if (url) for (const view of reconnected) view.serverURL = url;
    if (stale.length) discardSideQuestions((view) => stale.includes(view));
  });
  onCleanup(() => discardSideQuestions());
  const [subagentParentId, setSubagentParentId] = createSignal<string | null>(null);
  const [sidebarSubagentParentId, setSidebarSubagentParentId] = createSignal<string | null>(null);
  const [isWideLayout, setIsWideLayout] = createSignal(false);
  const showDesktopSessionPane = () => !isEditorSurface && desktopSessionPaneSide() !== 'hidden';
  const isDesktopSessionLayout = () => isWideLayout() && showDesktopSessionPane();
  const [showReconnectBanner, setShowReconnectBanner] = createSignal(false);
  const hasModel = (provider: Provider) =>
    Object.values(provider.models).some((model) => model.enabled !== false);
  const hasModels = createMemo(() => state.providers.some(hasModel));
  const [lookupFailed, setLookupFailed] = createSignal(false);
  const providerSetupNeeded = createProviderSetupPrompt({
    isReady: () =>
      connectionInitialized() &&
      state.serverStatus.state === 'running' &&
      !state.serverReconnecting &&
      state.providersLoaded,
    hasProviders: hasModels,
    refreshProviders: refreshRoutingState,
    onFailed: () => setLookupFailed(true),
  });
  const showProviderSetupBanner = () => providerSetupNeeded() && !showModels();
  const [setupRequested, setSetupRequested] = createSignal(false);
  const [setupDone, setSetupDone] = createSignal(false);
  const [choice, setChoice] = createSignal<ConnectionChoice>();
  const firstSetup = () =>
    props.firstConnection &&
    !setupDone() &&
    !isEditorSurface &&
    !state.lastSelectedModel &&
    !state.activeSessionId &&
    !state.sessions.length &&
    !state.serverReconnecting &&
    !showModels();
  const freeModel = createMemo(() => {
    if (!firstSetup() || !state.providersLoaded) return;
    const active = state.providers.filter(hasModel);
    if (active.length !== 1 || active[0]?.id !== 'opencode') return;
    const [provider] = getVisibleProviders(active);
    if (!provider?.freeModelIDs?.length) return;
    const id = provider.freeModelIDs.find(
      (candidate) => provider.models[candidate]?.enabled === true
    );
    return id ? provider.models[id] : undefined;
  });
  const showSetup = () => setupRequested() || !!freeModel() || (firstSetup() && !hasModels());
  const openProviderSetup = () => setSetupRequested(true);
  const closeSetup = () => {
    setSetupDone(true);
    setSetupRequested(false);
  };
  const connect = (value: ConnectionChoice) => {
    setChoice(value);
    if (value === 'chatgpt') requestProviderConnection('openai', 'chatgpt-browser');
    else requestProviderConnection();
  };
  const slowApiRequests = createSlowApiRequests();
  // A visible sidebar shows connection trouble for every view, so editor tabs do not repeat it.
  const isNoticeShownInSidebar = () => isEditorSurface && state.connectionNotices.shownInSidebar;
  const canShowNotice = (kind: ConnectionNoticeKind) =>
    !isNoticeShownInSidebar() && !state.connectionNotices.dismissed.includes(kind);
  const visibleSlowRequests = createMemo((): readonly SlowRequest[] =>
    canShowNotice('slow') ? [...slowApiRequests(), ...state.connectionNotices.slowRequests] : []
  );
  // Connection setup replaces the chat. Settings panels, modals and expanded diffs cover notices.
  const canShowNotices = () =>
    !showSetup() &&
    !showModels() &&
    !showPermissionSettings() &&
    !showSkillSettings() &&
    !showMcpSettings() &&
    !hasOpenModal() &&
    !hasExpandedDiffOverlay();
  createEffect(
    (): ConnectionReport => ({
      canShow: canShowNotices(),
      reconnecting: showReconnectBanner(),
      slowRequests: compactSlowRequests(slowApiRequests()),
    }),
    reportConnection
  );
  onCleanup(() => reportConnection(NO_CONNECTION_REPORT));
  const [sessionListNow, setSessionListNow] = createSignal(Date.now());
  const pendingBackgroundIds = createPendingBackgroundSessionIds(() => state.sessionStatus);
  const rawSessionIndicators = createMemo(() =>
    deriveSessionIndicators(state.sessions, pendingBackgroundIds())
  );
  const sessionIndicators = createStableSessionIndicators(rawSessionIndicators);
  // Keep direct activity visible through the same settle window as completion,
  // without counting parents whose only activity comes from their subagents.
  const directSessionIndicators = createStableSessionIndicators(() => {
    const compactingSessionIds = new Set(state.compactingSessionIds);
    return {
      ...rawSessionIndicators(),
      runningIds: new Set(
        state.sessions
          .filter((session) => isDirectlyRunningSession(session, compactingSessionIds))
          .map((session) => session.id)
      ),
    };
  });
  const isStablyDirectlyRunningSession = (sessionId: string) =>
    directSessionIndicators().runningIds.has(sessionId);
  let publishedUnreadWorkspace: string | null = null;
  const publishedUnreadStates = new Map<string, PublishedUnreadState>();
  let publishedCommandState = '';
  createEffect(
    () => {
      const workspacePath = state.editorContext.workspacePath;
      // Publish from the settled indicators, and never while a session's turn is
      // still running (including the settle window between steps). Raw indicators
      // drop in and out of plan-ready/completed in the idle gaps of a stepping
      // turn, and mirroring those flaps to the host makes its attention state -
      // and the status bar item - flicker for the whole turn.
      const indicators = sessionIndicators();
      if (!workspacePath) return null;
      const updates: Array<{ sessionId: string; directory: string; next: PublishedUnreadState }> =
        [];
      for (const session of state.sessions) {
        if (!isPrimarySession(session)) continue;
        if (indicators.runningIds.has(session.id)) continue;
        const previous =
          publishedUnreadWorkspace === workspacePath
            ? publishedUnreadStates.get(session.id)
            : undefined;
        const completedAt = state.completedSessionResponses[session.id];
        const seenAt = state.lastSeenSessions[session.id];
        const kind = indicators.planReadyIds.has(session.id)
          ? 'plan-ready'
          : indicators.newlyCompletedIds.has(session.id)
            ? 'completed'
            : undefined;
        let next: PublishedUnreadState | undefined;
        if (kind) {
          if (kind === 'completed') {
            if (completedAt === undefined) continue;
            next = { kind, unread: true, markerAt: completedAt };
          } else {
            const updatedAt = getSessionPlanUpdatedAt(session.id, session.time.updated);
            const unread = isSessionUnread(session.id, updatedAt);
            next = {
              kind,
              unread,
              markerAt: unread ? updatedAt : (seenAt ?? updatedAt),
            };
          }
        } else if (
          seenAt !== undefined &&
          (completedAt === undefined || seenAt >= completedAt) &&
          getSelectedAgentForSession(session.id) !== 'plan'
        ) {
          next = {
            kind: 'completed',
            unread: false,
            markerAt: seenAt,
          };
        } else if (completedAt !== undefined && seenAt !== undefined && seenAt >= completedAt) {
          next = { kind: 'plan-ready', unread: false, markerAt: seenAt };
        } else if (previous?.kind === 'plan-ready') {
          next = { kind: 'plan-ready', unread: false, markerAt: session.time.updated };
        }
        if (!next) continue;
        updates.push({ sessionId: session.id, directory: session.directory, next });
      }
      return { workspacePath, updates };
    },
    (publication) => {
      if (!publication) return;
      const { workspacePath, updates } = publication;
      if (publishedUnreadWorkspace !== workspacePath) {
        publishedUnreadWorkspace = workspacePath;
        publishedUnreadStates.clear();
      }
      for (const { sessionId, directory, next } of updates) {
        const previous = publishedUnreadStates.get(sessionId);
        if (
          previous?.kind === next.kind &&
          previous.unread === next.unread &&
          previous.markerAt === next.markerAt
        ) {
          continue;
        }
        publishedUnreadStates.set(sessionId, next);
        postMessage({
          type: 'session-unread-state/update',
          payload: {
            sessionId,
            directory,
            ...next,
          },
        });
      }
    }
  );
  const recycleBinSessionIds = createMemo(() => getRecycleBinSessionIds(state.recycleBinEntries));
  const visibleSessions = createMemo(() => {
    const indicators = sessionIndicators();
    const directory =
      (state.editorContext.workspaceFolders?.length ?? 0) > 1
        ? null
        : (state.editorContext.workspacePath ?? state.editorContext.workspaceFolders?.[0]?.path);
    return state.sessions.filter(
      (session) =>
        !isSessionTransferHidden(session, directory) &&
        !recycleBinSessionIds().has(session.id) &&
        !shouldHideSessionFromList(session, indicators)
    );
  });
  const primarySessions = createMemo(() =>
    visibleSessions().filter(
      (session) => isPrimarySession(session) && session.time.archived == null
    )
  );
  const recentSessions = createMemo(() => {
    const indicators = sessionIndicators();
    return getRecentSessions(
      groupSessions(
        visibleSessions(),
        (sessionId) => indicators.runningIds.has(sessionId),
        (sessionId) => indicators.attentionIds.has(sessionId),
        (sessionId) => indicators.failedIds.has(sessionId),
        (session) => indicators.planReadyIds.has(session.id),
        (session) => indicators.newlyCompletedIds.has(session.id),
        sessionListNow(),
        (sessionId) => state.pinnedSessionIds.includes(sessionId),
        state.pinnedSessionIds
      )
    );
  });
  const sessionsById = createMemo(
    () => new Map(state.sessions.map((session) => [session.id, session]))
  );
  const activeSession = createMemo(() => {
    const sessionId = state.activeSessionId;
    return sessionId ? sessionsById().get(sessionId) || null : null;
  });
  const [confirmReturnId, setConfirmReturnId] = createSignal<string | null>(null);
  const cancelReturn = () => {
    setConfirmReturnId(null);
  };
  createEffect(() => state.pendingSessionSelectionId ?? state.activeSessionId, cancelReturn);
  const [sessionHistory, setSessionHistory] =
    createSignal<SessionHistoryState>(EMPTY_SESSION_HISTORY);
  const forgetSessionHistoryEntries = (sessionIds: Iterable<string>) => {
    setSessionHistory((history) => {
      let next = history;
      for (const sessionId of sessionIds) next = removeFromSessionHistory(next, sessionId);
      return next;
    });
  };
  createEffect(recycleBinSessionIds, (sessionIds) => {
    forgetSessionHistoryEntries(sessionIds);
    discardSideQuestions((view) => sessionIds.has(view.sessionID));
  });
  onCleanup(
    serverEvents.on('session.deleted', (event) => {
      const sessionId = asRecord(asRecord(event.properties)?.info)?.id;
      if (!isString(sessionId)) return;
      forgetSessionHistoryEntries([sessionId]);
      discardSideQuestions((view) => view.sessionID === sessionId);
    })
  );
  const isEventStreamDegraded = createMemo(
    () => state.serverStatus.state === 'running' && state.serverStatus.eventStream === 'degraded'
  );
  // With the pane hidden, Back to sessions opens the same standalone list as a narrow view.
  const canShowSessionListView = () => !isEditorSurface && !isDesktopSessionLayout();
  const shouldRenderWorkspace = () => !showSessionPicker() || !canShowSessionListView();
  // An open list here only filters the sidebar, so sends still target the visible chat.
  createEffect(
    () => !canShowSessionListView(),
    (covered) => setSessionListCovered(covered)
  );
  // A resize covers the list composer without closing it. Keep its pick local to this draft.
  let coveredListDraft: { key: string; sessionId: string; agent: string | null } | null = null;
  createEffect(
    shouldRenderWorkspace,
    (renderWorkspace) =>
      untrack(() => {
        const sessionId = state.activeSessionId;
        if (!sessionId) {
          coveredListDraft = null;
          return;
        }
        const key = currentDraftKey();
        const draftAgent =
          coveredListDraft?.key === key && coveredListDraft.sessionId === sessionId
            ? coveredListDraft.agent
            : null;
        coveredListDraft =
          renderWorkspace && showSessionPicker()
            ? { key, sessionId, agent: state.selectedAgent }
            : null;
        restoreComposerSelectionForView(sessionId, !renderWorkspace, draftAgent);
      }),
    { defer: true }
  );
  const sessionHistoryView = createMemo((): SessionHistoryView => {
    if (!shouldRenderWorkspace()) {
      return { type: 'list', filter: sessionFilter(), subagentParentId: subagentParentId() };
    }
    // A cross-directory selection waits for activation before it becomes active.
    const sessionId = state.pendingSessionSelectionId ?? state.activeSessionId;
    if (!sessionId) return null;
    const directory = sessionsById().get(sessionId)?.directory;
    return directory ? { type: 'session', sessionId, directory } : { type: 'session', sessionId };
  });
  createEffect(sessionHistoryView, (view) => {
    if (view) setSessionHistory((history) => recordSessionHistory(history, view));
  });
  const getSessionHistoryOptions = () => ({ canShowList: canShowSessionListView() });
  let reconnectBannerShowTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectBannerHideTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectBannerVisibleSince = 0;
  const pendingEmptySessionDeleteTimers = new Map<string, ReturnType<typeof setTimeout>>();

  createEffect(
    () => {
      const activeSessionId = state.activeSessionId;
      const selectedModel = state.selectedModel;
      const modelPayload = selectedModel
        ? {
            providerID: selectedModel.providerID,
            modelID: selectedModel.modelID,
            variant: selectedModel.variant ? selectedModel.variant : undefined,
          }
        : null;
      const canSwitchSessions =
        shouldRenderWorkspace() &&
        !showModels() &&
        primarySessions().length >= 2 &&
        Boolean(
          activeSessionId && primarySessions().some((session) => session.id === activeSessionId)
        );
      return {
        canAbort:
          (Boolean(activeSessionId) && isActiveSessionWorking()) ||
          preparingPrompt(activeSessionId),
        canSwitchSessions,
        canNavigateBack: canNavigateSessionHistory(
          sessionHistory(),
          'back',
          sessionHistoryView(),
          getSessionHistoryOptions()
        ),
        canNavigateForward: canNavigateSessionHistory(
          sessionHistory(),
          'forward',
          sessionHistoryView(),
          getSessionHistoryOptions()
        ),
        model: modelPayload,
        modelVisible: shouldRenderWorkspace() && !showModels(),
        sessionId: activeSessionId,
      };
    },
    (payload) => {
      const key = JSON.stringify(payload);
      if (key === publishedCommandState) return;
      publishedCommandState = key;
      postMessage({ type: 'commands/state', payload });
    }
  );

  let initialEditorRouteReconciled = false;
  let preRestoreSessionId: string | null | undefined;
  const [restoreSettled, setRestoreSettled] = createSignal(false);
  createEffect(
    () => {
      if (!isEditorSurface || !connectionInitialized()) return null;
      const sessionId = state.activeSessionId;
      const title = activeSession()?.title;
      const directory = activeSession()?.directory;
      const rootSessionId = sessionId ? getSessionTreeRootId(sessionId) || sessionId : undefined;
      const initialRoute = webviewContext.initialRoute;
      const restorePending =
        initialRoute.type === 'session' &&
        initialRoute.sessionId !== sessionId &&
        !restoreSettled();
      return { sessionId, title, directory, rootSessionId, initialRoute, restorePending };
    },
    (route) => {
      if (!route) return;
      const { sessionId, title, directory, rootSessionId, initialRoute } = route;
      if (!initialEditorRouteReconciled) {
        initialEditorRouteReconciled = true;
        if (initialRoute.type === 'session' && initialRoute.sessionId !== sessionId) {
          preRestoreSessionId = sessionId;
          void (
            initialRoute.directory
              ? selectSession(initialRoute.sessionId, { directory: initialRoute.directory })
              : selectSession(initialRoute.sessionId)
          ).finally(() => setRestoreSettled(true));
          return;
        }
      }
      // A selection can wait for directory activation. Don't serialize the old route in that gap.
      if (route.restorePending && preRestoreSessionId === sessionId) return;
      preRestoreSessionId = undefined;
      persistLastOpenedView(
        sessionId
          ? directory
            ? { type: 'session', sessionId, directory }
            : { type: 'session', sessionId }
          : { type: 'new-session' }
      );
      postMessage({
        type: 'editor/route-changed',
        payload: {
          route: sessionId
            ? { type: 'session', sessionId, directory, rootSessionId, title }
            : { type: 'new-session' },
        },
      });
    }
  );
  onCleanup(() => {
    postMessage({
      type: 'commands/state',
      payload: { canAbort: false, canSwitchSessions: false, model: null },
    });
  });

  const clearReconnectBannerShowTimer = () => {
    if (reconnectBannerShowTimer == null) return;
    clearTimeout(reconnectBannerShowTimer);
    reconnectBannerShowTimer = undefined;
  };

  const clearReconnectBannerHideTimer = () => {
    if (reconnectBannerHideTimer == null) return;
    clearTimeout(reconnectBannerHideTimer);
    reconnectBannerHideTimer = undefined;
  };

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    if (!isFunction(window.matchMedia))
      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };

    const mediaQuery = window.matchMedia(DESKTOP_SESSION_LAYOUT_MEDIA_QUERY);
    const handleChange = (event: MediaQueryListEvent) => {
      setIsWideLayout(event.matches);
    };

    setIsWideLayout(mediaQuery.matches);
    mediaQuery.addEventListener('change', handleChange);
    cleanups.push(() => mediaQuery.removeEventListener('change', handleChange));

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    const clock = setInterval(() => setSessionListNow(Date.now()), SESSION_LIST_CLOCK_INTERVAL_MS);
    cleanups.push(() => clearInterval(clock));

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  const showReconnectBannerNow = () => {
    clearReconnectBannerShowTimer();
    reconnectBannerVisibleSince = Date.now();
    setShowReconnectBanner(true);
  };

  createEffect(isEventStreamDegraded, (isDegraded) => {
    if (isDegraded) {
      clearReconnectBannerHideTimer();
      if (untrack(showReconnectBanner) || reconnectBannerShowTimer != null) return;

      reconnectBannerShowTimer = setTimeout(showReconnectBannerNow, RECONNECT_BANNER_SHOW_DELAY_MS);
      return;
    }

    clearReconnectBannerShowTimer();
    if (!untrack(showReconnectBanner)) return;

    const remainingVisibleMs =
      RECONNECT_BANNER_MIN_VISIBLE_MS - (Date.now() - reconnectBannerVisibleSince);
    if (remainingVisibleMs <= 0) {
      reconnectBannerVisibleSince = 0;
      setShowReconnectBanner(false);
      return;
    }

    if (reconnectBannerHideTimer != null) return;
    reconnectBannerHideTimer = setTimeout(() => {
      reconnectBannerHideTimer = undefined;
      reconnectBannerVisibleSince = 0;
      if (!isEventStreamDegraded()) setShowReconnectBanner(false);
    }, remainingVisibleMs);
  });

  // Another view already waited out the delay. Keep the notice here until the stream recovers,
  // even if that view closes first.
  createEffect(
    () => isEventStreamDegraded() && state.connectionNotices.reconnecting,
    (isTakenOver) => {
      if (isTakenOver && !untrack(showReconnectBanner)) showReconnectBannerNow();
    }
  );

  createEffect(
    () => state.activeSessionId,
    (sessionId) => clearDirectSessionReturnUnless(sessionId)
  );

  createEffect(
    sessionSearchFocusKey,
    (key) => {
      if (key === 0) return;
      // Actions persist the current view state; the focus key alone decides when they run.
      untrack(() => {
        setSessionFilter(null);
        setSubagentParentId(null);
        setShowModels(false);
        setShowSessionPicker(true);
      });
    },
    { defer: true }
  );

  createEffect(
    () => {
      const indicators = sessionIndicators();
      return state.sessions
        .filter((session) =>
          shouldAutoDeleteEmptySession(session, state.activeSessionId, indicators)
        )
        .map((session) => session.id);
    },
    (candidates) => {
      const candidateIds = new Set(candidates);
      for (const sessionId of candidates) {
        if (pendingEmptySessionDeleteTimers.has(sessionId)) continue;

        const timer = setTimeout(() => {
          pendingEmptySessionDeleteTimers.delete(sessionId);
          const latestSession = state.sessions.find((item) => item.id === sessionId);
          if (!latestSession) return;
          if (
            !shouldAutoDeleteEmptySession(latestSession, state.activeSessionId, sessionIndicators())
          ) {
            return;
          }
          void deleteEmptySession(sessionId);
        }, EMPTY_SESSION_DELETE_DELAY_MS);
        pendingEmptySessionDeleteTimers.set(sessionId, timer);
      }

      for (const [sessionId, timer] of pendingEmptySessionDeleteTimers) {
        if (candidateIds.has(sessionId)) continue;
        clearTimeout(timer);
        pendingEmptySessionDeleteTimers.delete(sessionId);
      }
    }
  );

  onCleanup(() => {
    clearReconnectBannerShowTimer();
    clearReconnectBannerHideTimer();
    for (const timer of pendingEmptySessionDeleteTimers.values()) {
      clearTimeout(timer);
    }
    pendingEmptySessionDeleteTimers.clear();
  });

  const activeTitle = () => {
    const sessionId = state.pendingSessionSelectionId ?? state.activeSessionId;
    if (!sessionId) return 'New Chat';
    const session = sessionsById().get(sessionId);
    return normalizeSessionTitle(session?.title) || 'New Chat';
  };
  const headerSessionCounts = createMemo(() => {
    const indicators = sessionIndicators();
    return getHeaderSessionCounts(
      recentSessions(),
      state.activeSessionId,
      isEditorSurface ? false : showSessionPicker(),
      (sessionId) =>
        isStablyDirectlyRunningSession(sessionId) && !indicators.pendingIds.has(sessionId),
      (sessionId) => indicators.attentionIds.has(sessionId),
      (sessionId) => indicators.failedIds.has(sessionId) && isSessionFailureUnread(sessionId),
      (session) =>
        indicators.planReadyIds.has(session.id) &&
        isSessionUnread(session.id, getSessionPlanUpdatedAt(session.id, session.time.updated)),
      (session) => indicators.newlyCompletedIds.has(session.id)
    );
  });
  const runningSessionsCount = () => headerSessionCounts().running;
  const pendingSessionCounts = createMemo(() => {
    const indicators = sessionIndicators();
    return getHeaderSessionCounts(
      recentSessions(),
      state.activeSessionId,
      isEditorSurface ? false : showSessionPicker(),
      (sessionId) => indicators.pendingIds.has(sessionId),
      () => false,
      () => false,
      () => false,
      () => false
    );
  });
  const attentionSessionsCount = () => headerSessionCounts().attention;
  const failedSessionsCount = () => headerSessionCounts().failed;
  const planReadySessionsCount = () => headerSessionCounts().planReady;
  const completedSessionsCount = () => headerSessionCounts().completed;
  const sessionSidebarRunningCount = () => headerSessionCounts().sidebarRunning;
  const sessionSidebarAttentionCount = () => headerSessionCounts().sidebarAttention;
  const sessionSidebarFailedCount = () => headerSessionCounts().sidebarFailed;
  const sessionSidebarPlanReadyCount = () => headerSessionCounts().sidebarPlanReady;
  const sessionSidebarCompletedCount = () => headerSessionCounts().sidebarCompleted;
  const primarySessionsCount = () => primarySessions().length;

  const openParentSession = async (parentSessionId: string) => {
    setSessionFilter(null);
    setSubagentParentId(null);
    setShowSessionPicker(false);
    await selectSession(parentSessionId);
  };

  const openSessionFilter = async (filter: SessionListFilter) => {
    const indicators = sessionIndicators();
    const matchingSessions = getPrimarySessionsForFilter(
      recentSessions(),
      filter,
      filter === 'running'
        ? isStablyDirectlyRunningSession
        : (sessionId) => indicators.runningIds.has(sessionId),
      (sessionId) => indicators.attentionIds.has(sessionId),
      (sessionId) => indicators.failedIds.has(sessionId),
      (session) => indicators.planReadyIds.has(session.id),
      (session) => indicators.newlyCompletedIds.has(session.id),
      (sessionId) => indicators.pendingIds.has(sessionId)
    );
    if (matchingSessions.length === 0) return;

    const autoOpenSessionId = getAutoOpenSessionIdForFilter(
      recentSessions(),
      filter,
      state.activeSessionId,
      showSessionPicker(),
      filter === 'running'
        ? isStablyDirectlyRunningSession
        : (sessionId) => indicators.runningIds.has(sessionId),
      (sessionId) => indicators.attentionIds.has(sessionId),
      (sessionId) => indicators.failedIds.has(sessionId),
      (session) => indicators.planReadyIds.has(session.id),
      (session) => indicators.newlyCompletedIds.has(session.id),
      (sessionId) => indicators.pendingIds.has(sessionId)
    );

    if (autoOpenSessionId) {
      setSessionFilter(null);
      setSubagentParentId(null);
      const session = sessionsById().get(autoOpenSessionId);
      // Like a session row, reveal the editor tab instead of opening the chat twice.
      if (session && revealSessionEditor(session)) return;
      await selectSession(autoOpenSessionId);
      return;
    }

    setSubagentParentId(null);
    setSessionFilter(filter);
    setShowSessionPicker(true);
  };

  createEffect(showSessionPicker, (show) => {
    if (!show) {
      coveredListDraft = null;
      // A Search Sessions command only overrides autofocus for the list it opened.
      setSessionSearchFocusKey(0);
      setSessionFilter(null);
      setSubagentParentId(null);
    }
  });

  createEffect(
    openAttentionSessionsKey,
    () => {
      untrack(openAttentionSessionsFromCommand);
    },
    { defer: true }
  );

  createEffect(
    openCompletedSessionsKey,
    () => {
      untrack(openCompletedSessions);
    },
    { defer: true }
  );

  const openAllSessions = async () => {
    setSessionFilter(null);
    setSubagentParentId(null);
    const sessionId = state.activeSessionId;
    const directReturnSessionId = getDirectSessionReturnId(sessionId);
    if (directReturnSessionId) {
      clearDirectSessionReturn();
      setShowSessionPicker(false);
      await selectSession(directReturnSessionId);
      return;
    }
    // Ralph owns its iteration and repair sessions, so return to the dashboard
    // before applying generic sub-agent navigation.
    const ralphParentId = ralphStore.findManagerSessionIdForChild(sessionId);
    if (ralphParentId && ralphParentId !== sessionId) {
      setShowSessionPicker(false);
      await selectSession(ralphParentId);
      return;
    }
    const parentSessionId = sessionId ? sessionsById().get(sessionId)?.parentID : null;
    if (parentSessionId) {
      const rootSessionId = getSessionTreeRootId(sessionId) || parentSessionId;
      if (isDesktopSessionLayout()) {
        setShowSessionPicker(false);
        await selectSession(rootSessionId);
        return;
      }
      setSubagentParentId(rootSessionId);
      setShowSessionPicker(true);
      return;
    }
    const discardableActiveBlankSessionId = getDiscardableActiveBlankSessionId();
    if (sessionId && discardableActiveBlankSessionId) {
      setShowSessionPicker(true);
      await deleteEmptySession(discardableActiveBlankSessionId);
      return;
    }
    setShowSessionPicker(true);
  };

  const switchActiveSession = (direction: -1 | 1) => {
    if (!shouldRenderWorkspace() || showModels()) return;

    const activeSessionId = state.activeSessionId;
    if (!activeSessionId) return;

    const now = Date.now();
    const orderedSessions = primarySessions().toSorted((left, right) =>
      compareSessionsForDisplay(left, right, now, state.pinnedSessionIds)
    );
    if (orderedSessions.length < 2) return;

    const activeIndex = orderedSessions.findIndex((session) => session.id === activeSessionId);
    if (activeIndex === -1) return;

    const nextIndex = (activeIndex + direction + orderedSessions.length) % orderedSessions.length;
    const nextSessionId = orderedSessions[nextIndex]!.id;
    leaveSettingsPanel(() => void selectSession(nextSessionId));
  };

  const getHistoryTarget = (direction: SessionHistoryDirection) =>
    navigateSessionHistory(
      sessionHistory(),
      direction,
      sessionHistoryView(),
      getSessionHistoryOptions()
    );

  const navigateHistory = (direction: SessionHistoryDirection) => {
    if (getHistoryTarget(direction)) leaveSettingsPanel(() => openHistoryTarget(direction));
  };

  const openHistoryTarget = (direction: SessionHistoryDirection) => {
    const target = getHistoryTarget(direction);
    if (!target) return;
    // The view effect sees the entry at the new index and keeps forward entries.
    setSessionHistory(target.history);
    closeSettingsPanels();
    const { entry } = target;
    if (entry.type === 'list') {
      setSessionFilter(entry.filter);
      setSubagentParentId(entry.subagentParentId);
      setShowSessionPicker(true);
      return;
    }
    setSessionFilter(null);
    setSubagentParentId(null);
    setShowSessionPicker(false);
    // Returning from the list to the session it covered needs no reload.
    if (entry.sessionId === state.activeSessionId && !state.pendingSessionSelectionId) return;
    void (entry.directory
      ? selectSession(entry.sessionId, { directory: entry.directory })
      : selectSession(entry.sessionId));
  };

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    const disposeBridge = onMessage((message) => {
      if (message.type === 'command/navigate-history') {
        navigateHistory(message.payload.direction);
        return;
      }
      if (message.type === 'command/open-skill-settings') {
        leaveSettingsPanel(() => {
          closeSettingsPanels();
          setShowSkillSettings(true);
        });
        return;
      }
      if (message.type === 'command/open-mcp-settings') {
        leaveSettingsPanel(() => {
          closeSettingsPanels();
          setShowMcpSettings(true);
        });
        return;
      }
      if (message.type !== 'command/switch-session') return;
      switchActiveSession(message.payload.direction === 'previous' ? -1 : 1);
    });
    // Mouse side buttons report 3 (back) and 4 (forward). Suppress the frame's own
    // navigation on press so release only drives Varro history.
    const getMouseHistoryDirection = (event: MouseEvent): SessionHistoryDirection | null =>
      event.button === 3 ? 'back' : event.button === 4 ? 'forward' : null;
    const handleMouseDown = (event: MouseEvent) => {
      if (getMouseHistoryDirection(event)) event.preventDefault();
    };
    const handleMouseUp = (event: MouseEvent) => {
      const direction = getMouseHistoryDirection(event);
      if (!direction) return;
      event.preventDefault();
      navigateHistory(direction);
    };
    const isMac = /Macintosh|Mac OS X/.test(navigator.userAgent);
    const handleChatShortcut = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();
      const sideQuestion = key === '/' || key === '?';
      if (!sideQuestion && key !== 'l' && key !== 'e') return;
      if (
        event.isComposing ||
        event.repeat ||
        (key !== 'l' && !shouldRenderWorkspace()) ||
        showSetup() ||
        showModels() ||
        showPermissionSettings() ||
        showSkillSettings() ||
        showMcpSettings() ||
        document.querySelector('[aria-modal="true"]')
      )
        return;
      const target = event.target instanceof Element ? event.target : null;
      if (key !== 'l' && target?.closest('.chat-session-sidebar')) return;
      if (sideQuestion) {
        if (toggleSideQuestion()) event.preventDefault();
        return;
      }
      // Keep macOS Ctrl+E available for moving the caret to the end of the line.
      if (
        event.shiftKey ||
        event.metaKey !== isMac ||
        target?.closest('input, textarea, select, [role="dialog"], [role="menu"]')
      )
        return;
      if (key === 'l') {
        if (isEditorSurface || !isWideLayout()) return;
        event.preventDefault();
        const side = NEXT_SESSION_PANE_SIDE[desktopSessionPaneSide()];
        // A picker filtering the embedded list must not replace the chat when the pane disappears.
        if (side === 'hidden' && showSessionPicker()) setShowSessionPicker(false);
        setDesktopSessionPaneSide(side);
        postMessage({ type: 'config/update', payload: { desktopSessionPaneSide: side } });
        return;
      }
      const session = activeSession();
      if (!session || state.pendingSessionSelectionId) return;
      if (isEditorSurface) {
        // Closing the tab drops its draft. The sidebar has a separate composer.
        if (readLatestDraftText() || hasComposerAttachments()) {
          event.preventDefault();
          setConfirmReturnId(session.id);
        } else if (openSessionInSidebar(session)) event.preventDefault();
        return;
      }
      if (!openSessionAsEditor(session)) return;
      event.preventDefault();
      setShowSessionPicker(true);
    };
    const escapeFrames = new Set<number>();
    const handleKeydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey) return;
      if (event.ctrlKey !== event.metaKey) return handleChatShortcut(event);
      if (event.key !== 'Escape' || event.ctrlKey || event.metaKey || event.shiftKey) return;

      // Native key dispatch can run microtasks between window listeners. Wait
      // until dispatch is over so a later overlay can claim this same Escape.
      const frame = requestAnimationFrame(() => {
        escapeFrames.delete(frame);
        if (event.defaultPrevented || ('varroHandled' in event && event.varroHandled)) return;
        if (showMcpSettings()) {
          setShowMcpSettings(false);
          requestComposerFocus();
          return;
        }
        if (showSkillSettings()) {
          setShowSkillSettings(false);
          requestComposerFocus();
          return;
        }
        if (showPermissionSettings()) {
          leaveSettingsPanel(() => {
            setShowPermissionSettings(false);
            requestComposerFocus();
          });
          return;
        }
        if (showModels()) {
          setShowModels(false);
          requestComposerFocus();
          return;
        }
        if (showSessionPicker()) return;
        void openAllSessions();
      });
      escapeFrames.add(frame);
    };

    window.addEventListener('keydown', handleKeydown);
    window.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('mouseup', handleMouseUp);
    cleanups.push(() => {
      disposeBridge();
      for (const frame of escapeFrames) cancelAnimationFrame(frame);
      window.removeEventListener('keydown', handleKeydown);
      window.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('mouseup', handleMouseUp);
    });

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  const openSubagentListParentSession = () => {
    const parentSessionId = subagentParentId();
    if (!parentSessionId) return;
    void openParentSession(parentSessionId);
  };

  const openRunningSessions = () => {
    void openSessionFilter('running');
  };

  const openPendingSessions = () => {
    void openSessionFilter('pending');
  };

  const openAttentionSessions = () => {
    void openSessionFilter('attention');
  };

  const openAttentionSessionsFromCommand = () => {
    const attentionCount = getHeaderAttentionCount(
      recentSessions(),
      (sessionId) => sessionIndicators().attentionIds.has(sessionId),
      state.activeSessionId,
      false
    );
    if (attentionCount > 0) {
      void openSessionFilter('attention');
      return;
    }
    const failedCount = failedSessionsCount();
    if (failedCount > 0) {
      void openSessionFilter('failed');
      return;
    }
    void openSessionFilter('plan-ready');
  };

  const openFailedSessions = () => {
    void openSessionFilter('failed');
  };

  const openPlanReadySessions = () => {
    void openSessionFilter('plan-ready');
  };

  const openCompletedSessions = () => {
    void openSessionFilter('completed');
  };

  const openSubagentSessions = (parentSessionId: string) => {
    setSessionFilter(null);
    setSubagentParentId(parentSessionId);
    setShowSessionPicker(true);
  };

  createEffect(subagentSessionsRequest, (request) => {
    if (!request) return;
    clearSubagentSessionsRequest();
    untrack(() => {
      // Editor tabs have no session list, so open the named subagent instead.
      if (!isEditorSurface) openSubagentSessions(request.rootSessionID);
      else if (request.childSessionID) void selectSession(request.childSessionID);
    });
  });
  onCleanup(clearSubagentSessionsRequest);

  const openSidebarSubagentSessions = (parentSessionId: string) => {
    if (showSessionPicker()) {
      setSessionFilter(null);
      setSubagentParentId(parentSessionId);
      return;
    }
    setSidebarSubagentParentId(parentSessionId);
  };

  const openTopLevelSidebarSessions = () => {
    setSessionFilter(null);
    setSubagentParentId(null);
    setSidebarSubagentParentId(null);
  };

  const managedSubagentParent = createMemo(() => {
    const parentId = activeSession()?.parentID;
    return parentId ? sessionsById().get(parentId) || null : null;
  });
  const managedSubagentParentTitle = createMemo(() => {
    const parent = managedSubagentParent();
    return parent ? normalizeSessionTitle(parent.title) || null : null;
  });
  const returnToManagedSubagentParent = () => {
    const parentId = activeSession()?.parentID;
    if (parentId) void openParentSession(parentId);
  };
  const activeBackTitle = createMemo(() => {
    if (
      getDirectSessionReturnId(state.activeSessionId) ||
      ralphStore.findManagerSessionIdForChild(state.activeSessionId) ||
      (isDesktopSessionLayout() && activeSession()?.parentID)
    ) {
      return 'Back to parent session';
    }
    return activeSession()?.parentID ? 'Back to sub-agent sessions' : 'Back to sessions';
  });
  createEffect(
    () =>
      [
        (() => state.activeSessionId)(),
        (() => activeSession()?.parentID || null)(),
        (() => getSessionTreeRootId(state.activeSessionId))(),
      ] as const,
    ([, parentSessionId, rootSessionId]) => {
      setSidebarSubagentParentId(parentSessionId ? rootSessionId || parentSessionId : null);
    }
  );
  const activeSubagentRootId = createMemo(() => {
    const session = activeSession();
    return session && !session.parentID ? session.id : null;
  });
  const activeSubagentCount = createMemo(() => {
    const rootSessionId = activeSubagentRootId();
    if (!rootSessionId) return 0;
    return sessionIndicators().subagentCounts.get(rootSessionId) || 0;
  });
  const activeSubagentLabel = createMemo(() => {
    const count = activeSubagentCount();
    return `Show ${count} sub-agent session${count === 1 ? '' : 's'}`;
  });

  const clearSessionListView = () => {
    setSessionFilter(null);
    setSubagentParentId(null);
  };

  const activeSubagentParent = createMemo(() => {
    const parentId = subagentParentId();
    if (!parentId) return null;
    return sessionsById().get(parentId) || null;
  });
  const sessionListFilterLabel = createMemo(() => {
    const subagentParent = activeSubagentParent();
    if (subagentParent) {
      return `Sub-agents for ${normalizeSessionTitle(subagentParent.title) || 'Untitled'}`;
    }
    if (subagentParentId()) return 'Sub-agents';
    return getSessionListFilterLabel(sessionFilter());
  });
  const sessionListFilterPrefix = createMemo(() => (subagentParentId() ? 'Viewing:' : 'Filtered:'));
  const sessionListFilterTitle = createMemo(() => {
    const subagentParent = activeSubagentParent();
    if (subagentParent) {
      return `Sub-agents for ${normalizeSessionTitle(subagentParent.title) || 'Untitled'}`;
    }

    const label = sessionListFilterLabel();
    return label ? `Filtered by ${label}` : undefined;
  });
  const shouldShowHeaderBadge = (filter: SessionListFilter) =>
    shouldShowSessionHeaderBadge(sessionFilter(), filter);
  const sidebarSubagentParent = createMemo(() => {
    const parentId = sidebarSubagentParentId();
    return parentId ? sessionsById().get(parentId) || null : null;
  });
  const sidebarSessionListFilterLabel = createMemo(() => {
    const parent = sidebarSubagentParent();
    if (parent) return `Sub-agents for ${normalizeSessionTitle(parent.title) || 'Untitled'}`;
    return sidebarSubagentParentId() ? 'Sub-agents' : null;
  });
  const sidebarSessionListFilterTitle = createMemo(() => {
    const label = sidebarSessionListFilterLabel();
    return label || undefined;
  });

  return (
    <>
      <Show
        when={!showSetup()}
        fallback={
          <ConnectionSetup
            freeModel={freeModel()}
            connect={connect}
            close={closeSetup}
            checking={!setupRequested() && !hasModels() && !providerSetupNeeded()}
            lookupFailed={lookupFailed() && !state.providersLoaded}
            retry={async () => {
              setLookupFailed(false);
              await refreshRoutingState();
              setLookupFailed(!state.providersLoaded);
            }}
          />
        }
      >
        <ChatWorkspace
          rawSessionIndicators={rawSessionIndicators()}
          shouldRenderWorkspace={shouldRenderWorkspace()}
          isDesktopSessionPaneRight={desktopSessionPaneSide() === 'right'}
          showDesktopSessionPane={showDesktopSessionPane()}
          showSessionHeader={!isEditorSurface}
          showSessionPicker={isEditorSurface ? false : showSessionPicker()}
          showModels={showModels()}
          showPermissionSettings={showPermissionSettings()}
          showSkillSettings={showSkillSettings()}
          showMcpSettings={showMcpSettings()}
          showReconnectBanner={showReconnectBanner() && canShowNotice('reconnecting')}
          showProviderSetupBanner={showProviderSetupBanner()}
          onConnectProvider={openProviderSetup}
          slowRequests={visibleSlowRequests()}
          sessionFilter={sessionFilter()}
          subagentParentId={subagentParentId()}
          sidebarSubagentParentId={sidebarSubagentParentId()}
          sessionListFilterLabel={sessionListFilterLabel()}
          sessionListFilterPrefix={sessionListFilterPrefix()}
          sessionListFilterTitle={sessionListFilterTitle()}
          sidebarSessionListFilterLabel={sidebarSessionListFilterLabel()}
          sidebarSessionListFilterTitle={sidebarSessionListFilterTitle()}
          primarySessionsCount={primarySessionsCount()}
          shouldShowFailedBadge={shouldShowHeaderBadge('failed')}
          shouldShowAttentionBadge={shouldShowHeaderBadge('attention')}
          shouldShowPlanReadyBadge={shouldShowHeaderBadge('plan-ready')}
          shouldShowCompletedBadge={shouldShowHeaderBadge('completed')}
          shouldShowRunningBadge={shouldShowHeaderBadge('running')}
          shouldShowPendingBadge={shouldShowHeaderBadge('pending')}
          failedSessionsCount={failedSessionsCount()}
          attentionSessionsCount={attentionSessionsCount()}
          planReadySessionsCount={planReadySessionsCount()}
          completedSessionsCount={completedSessionsCount()}
          runningSessionsCount={runningSessionsCount()}
          pendingSessionsCount={pendingSessionCounts().running}
          activePending={sessionIndicators().pendingIds.has(state.activeSessionId ?? '')}
          sessionSidebarFailedCount={sessionSidebarFailedCount()}
          sessionSidebarAttentionCount={sessionSidebarAttentionCount()}
          sessionSidebarPlanReadyCount={sessionSidebarPlanReadyCount()}
          sessionSidebarCompletedCount={sessionSidebarCompletedCount()}
          sessionSidebarRunningCount={sessionSidebarRunningCount()}
          sessionSidebarPendingCount={pendingSessionCounts().sidebarRunning}
          activeTitle={activeTitle()}
          activeBackTitle={activeBackTitle()}
          showDesktopBackButton={
            isWideLayout() &&
            (!showDesktopSessionPane() ||
              !!activeSession()?.parentID ||
              !!getDirectSessionReturnId(state.activeSessionId))
          }
          activeSubagentRootId={activeSubagentCount() > 0 ? activeSubagentRootId() : null}
          activeSubagentCount={activeSubagentCount()}
          activeSubagentLabel={activeSubagentLabel()}
          managedSubagentParentId={activeSession()?.parentID || null}
          managedSubagentParentTitle={managedSubagentParentTitle()}
          onClearSessionListView={clearSessionListView}
          onOpenAllSessions={() => {
            void openAllSessions();
          }}
          onReturnToManagedSubagentParent={returnToManagedSubagentParent}
          onOpenParentSession={openSubagentListParentSession}
          onOpenSubagentSessions={openSubagentSessions}
          onOpenSidebarSubagentSessions={openSidebarSubagentSessions}
          onOpenTopLevelSidebarSessions={openTopLevelSidebarSessions}
          onOpenFailedSessions={openFailedSessions}
          onOpenAttentionSessions={openAttentionSessions}
          onOpenPlanReadySessions={openPlanReadySessions}
          onOpenCompletedSessions={openCompletedSessions}
          onOpenRunningSessions={openRunningSessions}
          onOpenPendingSessions={openPendingSessions}
          onSendFromPicker={openNewChatForListSend}
          onCommandFromPicker={() => setShowSessionPicker(false)}
          onCreateSession={startNewChatDraft}
        />
      </Show>
      <Show when={confirmReturnId()}>
        <Portal>
          <div
            class="provider-connect-overlay"
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return;
              event.preventDefault();
              event.stopPropagation();
              cancelReturn();
            }}
          >
            <div
              ref={modalFocus()}
              class="provider-connect-dialog editor-draft-dialog"
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="editor-draft-title"
              aria-describedby="editor-draft-message"
            >
              <div class="provider-connect-header">
                <div id="editor-draft-title" class="provider-connect-title">
                  Move chat to sidebar?
                </div>
              </div>
              <div class="provider-connect-body">
                <p id="editor-draft-message">
                  Closing this tab will discard its unsent draft and attachments. Your sidebar draft
                  will stay intact.
                </p>
                <div class="provider-connect-actions">
                  <button type="button" class="provider-connect-primary" onClick={cancelReturn}>
                    Keep editing
                  </button>
                  <button
                    type="button"
                    class="provider-connect-secondary"
                    onClick={() => {
                      const session = activeSession();
                      if (
                        session &&
                        session.id === confirmReturnId() &&
                        !state.pendingSessionSelectionId
                      )
                        openSessionInSidebar(session);
                      cancelReturn();
                    }}
                  >
                    Discard draft and move
                  </button>
                </div>
              </div>
            </div>
          </div>
        </Portal>
      </Show>
      <Show when={backgroundProcessView()} keyed>
        {(view) => (
          <BackgroundProcessDialog
            sessionID={view.sessionID}
            directory={view.directory}
            processID={view.processID}
            onClose={closeBackgroundProcessView}
          />
        )}
      </Show>
      <Show when={providerConnectionData()}>
        {(data) => (
          <ProviderConnectionDialog
            catalogProviders={data().providers}
            providerLoadError={data().error}
            isLoadingProviders={data().loading}
            initialProviderID={data().providerID}
            initialMethodID={data().methodID}
            lockProvider={Boolean(data().providerID)}
            reauthentication={Boolean(data().providerID) && !choice()}
            setup={choice()}
            onConnected={choice() ? closeSetup : undefined}
            onRetry={() => {
              const { providerID, methodID } = data();
              setProviderConnectionData(null);
              requestProviderConnection(providerID ?? undefined, methodID);
            }}
            onClose={() => {
              setProviderConnectionData(null);
              setChoice(undefined);
            }}
          />
        )}
      </Show>
    </>
  );
}

async function deleteEmptySession(sessionId: string) {
  await deleteSessionImmediately(sessionId);
}

export {
  SessionListSectionHeader,
  archiveSessionGroup,
  deriveSessionIndicators,
  getDiffSummaryStats,
  getPrimarySessionsForFilter,
  getRecentSessions,
  getRecycleBinSessionIds,
  getSessionListFilterLabel,
  getSessionSummaryStats,
  getSubagentSessionsForParent,
  groupSessions,
  isFailedSession,
  isRunningSession,
  shouldShowSessionHeaderBadge,
} from './chat/SessionListView';
export type { SessionListFilter } from '../lib/session-history';

export function getAttentionSessions(
  sessions: typeof state.sessions,
  isNeedingAttention: (sessionId: string) => boolean
) {
  return sessions.filter((session) => isNeedingAttention(session.id));
}

export function getAutoOpenSessionIdForFilter(
  sessions: typeof state.sessions,
  filter: SessionListFilter,
  activeSessionId: string | null,
  isSessionPickerOpen: boolean,
  isRunning: (sessionId: string) => boolean,
  isNeedingAttention: (sessionId: string) => boolean,
  isFailed: (sessionId: string) => boolean,
  isPlanReady: (session: (typeof state.sessions)[number]) => boolean,
  isCompleted: (session: (typeof state.sessions)[number]) => boolean,
  isPending: (sessionId: string) => boolean = () => false
) {
  if (isSessionPickerOpen) return null;

  const matchingSessions = getPrimarySessionsForFilter(
    sessions,
    filter,
    isRunning,
    isNeedingAttention,
    isFailed,
    isPlanReady,
    isCompleted,
    isPending
  ).filter((session) => session.id !== activeSessionId);

  return matchingSessions.length === 1 ? matchingSessions[0]?.id || null : null;
}

export function getOtherSessions(
  sessions: typeof state.sessions,
  isNeedingAttention: (sessionId: string) => boolean
) {
  return sessions.filter((session) => !isNeedingAttention(session.id));
}

export function getHeaderAttentionCount(
  sessions: typeof state.sessions,
  isNeedingAttention: (sessionId: string) => boolean,
  activeSessionId: string | null,
  isSessionPickerOpen: boolean
) {
  return getAttentionSessions(sessions, isNeedingAttention).reduce((count, session) => {
    if (!isPrimarySession(session)) return count;
    if (!isSessionPickerOpen && session.id === activeSessionId) return count;
    return count + 1;
  }, 0);
}

export function isEmptySession(session: (typeof state.sessions)[number]) {
  return isEmptySessionMetadata(session);
}

export function shouldAutoDeleteEmptySession(
  session: (typeof state.sessions)[number],
  activeSessionId: string | null,
  indicators: Pick<
    ReturnType<typeof deriveSessionIndicators>,
    'runningIds' | 'attentionIds' | 'failedIds' | 'planReadyIds'
  >
) {
  return shouldPruneEmptySession(session, {
    activeSessionId,
    isQueued: (sessionId) => state.queuedMessages.some((item) => item.sessionId === sessionId),
    isAwaitingInput: isSessionAwaitingInput,
    isRunning: (sessionId) => indicators.runningIds.has(sessionId),
    needsAttention: (sessionId) => indicators.attentionIds.has(sessionId),
    isFailed: (sessionId) => indicators.failedIds.has(sessionId),
    isPlanReady: (item) => indicators.planReadyIds.has(item.id),
    preserve: ralphStore.isRalphSession(session.id),
    statusType: state.sessionStatus[session.id]?.type,
  });
}

function shouldHideSessionFromList(
  session: (typeof state.sessions)[number],
  indicators: Pick<
    ReturnType<typeof deriveSessionIndicators>,
    'runningIds' | 'attentionIds' | 'failedIds' | 'planReadyIds'
  >
) {
  return shouldHideEmptySessionFromList(session, {
    isQueued: (sessionId) => state.queuedMessages.some((item) => item.sessionId === sessionId),
    isAwaitingInput: isSessionAwaitingInput,
    isRunning: (sessionId) => indicators.runningIds.has(sessionId),
    needsAttention: (sessionId) => indicators.attentionIds.has(sessionId),
    isFailed: (sessionId) => indicators.failedIds.has(sessionId),
    isPlanReady: (item) => indicators.planReadyIds.has(item.id),
    preserve: ralphStore.isRalphSession(session.id),
    statusType: state.sessionStatus[session.id]?.type,
  });
}

export function getHeaderFailedCount(
  sessions: typeof state.sessions,
  isFailed: (sessionId: string) => boolean,
  activeSessionId: string | null,
  isSessionPickerOpen: boolean
) {
  return sessions.reduce((count, session) => {
    if (!isPrimarySession(session) || !isFailed(session.id)) return count;
    if (!isSessionPickerOpen && session.id === activeSessionId) return count;
    return count + 1;
  }, 0);
}

export function getHeaderRunningCount(
  sessions: typeof state.sessions,
  isRunning: (sessionId: string) => boolean,
  activeSessionId: string | null,
  isSessionPickerOpen: boolean
) {
  return sessions.reduce((count, session) => {
    if (!isPrimarySession(session) || !isRunning(session.id)) return count;
    if (!isSessionPickerOpen && session.id === activeSessionId) return count;
    return count + 1;
  }, 0);
}

export function getHeaderPlanReadyCount(
  sessions: typeof state.sessions,
  isPlanReady: (session: (typeof state.sessions)[number]) => boolean,
  activeSessionId: string | null,
  isSessionPickerOpen: boolean
) {
  return sessions.reduce((count, session) => {
    if (!isPrimarySession(session) || !isPlanReady(session)) return count;
    if (!isSessionPickerOpen && session.id === activeSessionId) return count;
    return count + 1;
  }, 0);
}

export function getHeaderCompletedCount(
  sessions: typeof state.sessions,
  isCompleted: (session: (typeof state.sessions)[number]) => boolean,
  activeSessionId: string | null,
  isSessionPickerOpen: boolean
) {
  return sessions.reduce((count, session) => {
    if (!isPrimarySession(session) || !isCompleted(session)) return count;
    if (!isSessionPickerOpen && session.id === activeSessionId) return count;
    return count + 1;
  }, 0);
}

function getHeaderSessionCounts(
  sessions: typeof state.sessions,
  activeSessionId: string | null,
  isSessionPickerOpen: boolean,
  isRunning: (sessionId: string) => boolean,
  isNeedingAttention: (sessionId: string) => boolean,
  isFailed: (sessionId: string) => boolean,
  isPlanReady: (session: (typeof state.sessions)[number]) => boolean,
  isCompleted: (session: (typeof state.sessions)[number]) => boolean
): HeaderSessionCounts {
  const counts: HeaderSessionCounts = {
    running: 0,
    attention: 0,
    failed: 0,
    planReady: 0,
    completed: 0,
    sidebarRunning: 0,
    sidebarAttention: 0,
    sidebarFailed: 0,
    sidebarPlanReady: 0,
    sidebarCompleted: 0,
  };

  for (const session of sessions) {
    if (!isPrimarySession(session)) continue;

    const includeHeader = isSessionPickerOpen || session.id !== activeSessionId;
    if (isFailed(session.id)) {
      counts.sidebarFailed += 1;
      if (includeHeader) counts.failed += 1;
    }
    if (isPlanReady(session)) {
      counts.sidebarPlanReady += 1;
      if (includeHeader) counts.planReady += 1;
    }
    if (isCompleted(session)) {
      counts.sidebarCompleted += 1;
      if (includeHeader) counts.completed += 1;
    }
    if (isNeedingAttention(session.id)) {
      counts.sidebarAttention += 1;
      if (includeHeader) counts.attention += 1;
    }
    if (isRunning(session.id)) {
      counts.sidebarRunning += 1;
      if (includeHeader) counts.running += 1;
    }
  }

  return counts;
}

export function getArchiveSessionGroupConfirmationMessage(label: string, count: number) {
  return `Archive ${count} session${count === 1 ? '' : 's'} in ${label}? This cannot be undone.`;
}
