import type { SessionListFilter } from '../../lib/session-history';
import { ariaBoolean } from '../../lib/aria';
import {
  Show,
  For,
  Match,
  Switch,
  createSignal,
  onCleanup,
  onSettled,
  createEffect,
  untrack,
  createMemo,
  createUniqueId,
  mapArray,
} from 'solid-js';
import { storePath } from '@solidjs/signals';
import { Portal, type JSX } from '@solidjs/web';
import { createRecordSnapshots } from '../../lib/record-snapshots';
import { createScrollbarHover } from '../../lib/scrollbar-hover';
import {
  getModelDisplayName,
  getSelectedAgentForSession,
  getSelectedModelForSession,
  getSessionTreeIds,
  getSessionTreeRootId,
  getPinnedSessionsSyncRevision,
  getSessionTreeUpdated,
  hasActiveUsageLimit,
  hydrateSessionSelectedAgents,
  inputText,
  isLoading,
  isSessionAwaitingInput,
  isSessionCompacting,
  isSessionCompletedResponseUnread,
  isSessionInterruptedResponseUnread,
  isSessionUnread,
  getSessionPlanUpdatedAt,
  isSkippedPlanSession,
  markSessionSeen,
  readLatestDraftText,
  requestComposerFocus,
  setPersistentShowSessionPicker as setShowSessionPicker,
  error as appError,
  setError,
  setErrorRetry,
  setState,
  sessionSearchFocusKey,
  state,
} from '../../lib/state';
import { WindowedSessionItems } from './WindowedSessionItems';
import { SessionListEmpty } from './SessionListEmpty';
import { setHostDragImage, supportsEditors, supportsTerminals } from '../../host/extensions';
import {
  applySessionListAction,
  selectSession,
  deleteSession,
  restoreSession,
  deleteSessionPermanently,
  emptyRecycleBin,
  loadMoreSessions,
  reloadSessions,
} from '../../hooks/useOpenCode';
import type { SessionListAction } from '../../hooks/session/session-management';
import { MAX_RECYCLE_BIN_ENTRIES } from '../../../shared/recycle-bin';
import { compareProviderOrder } from '../../../shared/provider-order';
import { normalizeSessionTitle } from '../../../shared/session-title';
import {
  getRelativePathWithinWorkspace,
  isSameWorkspacePath,
  normalizeWorkspaceIdentity,
} from '../../../shared/workspace-path';
import type {
  RecycleBinEntry,
  SessionDiffSummary,
  SessionHistoryOptions,
  SessionHistoryScope,
  WorkspaceFolderContext,
} from '../../../shared/protocol';
import type { SelectedModel } from '../../lib/app-state-types';
import type { Session } from '../../types';
import { client, type SessionListPage } from '../../lib/client';
import { useMinuteClock, useSecondClock } from '../../lib/clock';
import {
  createPendingBackgroundSessionIds,
  findStuckBackgroundReason,
} from '../../lib/background-session-status';
import { onMessage, postMessage } from '../../lib/bridge';
import { setManualWorkspaceSelection } from '../../lib/app-state';
import { STORAGE_KEYS, writeStored } from '../../lib/state-storage';
import { isViewAttended } from '../../lib/view-attention';
import { readStoredStringArray } from '../../lib/state-stored-values';
import { startNewChatDraft } from '../../lib/new-chat-draft';
import { requestWorkspaceSelection } from '../../lib/workspace-selection';
import { ralphStore } from '../../lib/stores/ralph-store';
import { isEmptySession, shouldHideEmptySessionFromList } from '../../lib/empty-session';
import { formatEditCount, formatVariantLabel } from '../../lib/format';
import { formatDuration, formatRelativeAge, formatTurnCost } from '../../lib/message-metrics';
import { getProviderIcon } from '../../lib/provider-icons';
import { compareSessionsByActivity, compareSessionsForDisplay } from '../../lib/session-order';
import {
  archiveIcon,
  checkCircleIcon,
  checkIcon,
  clipboardCheckIcon,
  forwardMessageIcon,
  pasteClipboardIcon,
  squareIcon,
  navArrowRightIcon,
  cableTagIcon,
  compressIcon,
  folderIcon,
  folderPlusIcon,
  folderSettingsIcon,
  gitIcon,
  hourglassIcon,
  navArrowDownIcon,
  pinIcon,
  trashIcon,
  undoIcon,
  terminalIcon,
  warningCircleIcon,
  xmarkIcon,
} from '../../lib/ui-icons';
import {
  SessionActionsMenu,
  createSessionActionsState,
  getDefaultModelForNewEditor,
  openSessionInSidebar,
  type SessionActionsState,
} from './SessionActionsMenu';
import { SharedSessionIcon } from './SharedSessionIcon';
import { isNumber, isString, type UnknownRecord, isObject } from '../../lib/runtime-values';
import { Notice } from '../Notice';
import { UiIcon } from '../UiIcon';
import { PlusIcon } from '../PlusIcon';
import {
  FormattedModelName,
  getWorkspaceCompactLabel,
  WorkspacePicker,
} from '../chat-input/ToolbarPickers';
import { Tooltip } from '../Tooltip';
import { clampPopupToViewport } from '../../lib/popup-position';
import { sessionDiffSummaries } from './session-diff-summaries';
import {
  canShowWorktreeFiles,
  copySessionFolderPath,
  deleteSessionWorktree,
  openSessionTerminal,
  showWorktreeChanges,
  showWorktreeFiles,
} from './session-location-actions';
import { sessionStore } from '../../lib/stores/session-store';
import { sessionGoalStore } from '../../lib/stores/session-goal-store';
import { isSessionTransferHidden } from '../../lib/session-transfer';
import {
  reportNestedSubagents,
  subagentListView,
  type SubagentListView,
} from '../../lib/subagent-list-view';

const {
  cache: sessionDiffSummaryCache,
  enqueue: enqueueDiffSummaryRequest,
  observe: observeSessionSummary,
  updateRelevantSessions: updateRelevantDiffSummarySessions,
} = sessionDiffSummaries;

export const getSessionDiffSummaryStateForTests = sessionDiffSummaries.getStateForTests;
export const resetSessionDiffSummaryStateForTests = sessionDiffSummaries.resetForTests;

type SessionGroups = {
  pinned: (typeof state.sessions)[number][];
  failed: (typeof state.sessions)[number][];
  planReady: (typeof state.sessions)[number][];
  newlyCompleted: (typeof state.sessions)[number][];
  running: (typeof state.sessions)[number][];
  attention: (typeof state.sessions)[number][];
  surfacedOther: (typeof state.sessions)[number][];
  overflowOther: (typeof state.sessions)[number][];
  archived: Session[];
  subagents: (typeof state.sessions)[number][];
};

const SESSION_HISTORY_SCOPE_OPTIONS = [
  {
    scope: 'directory',
    label: 'Folder',
    description: 'Sessions in this folder only',
    icon: folderIcon,
  },
  {
    scope: 'descendants',
    label: 'Nested',
    description: 'Include subfolders. Search for * to show only subfolder sessions.',
    icon: folderPlusIcon,
  },
  {
    scope: 'project',
    label: 'Worktree',
    description: 'Group by worktree.',
    icon: gitIcon,
  },
] as const;

const PINNED_SESSION_DRAG_TYPE = 'application/x-varro-pinned-session';

function getDirectoryName(directory: string) {
  const normalized = directory.replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized.slice(normalized.lastIndexOf('/') + 1) || normalized || directory;
}

function SessionHistoryScopePicker(props: {
  directory: string;
  hidden: boolean;
  onScopeChange: (scope: SessionHistoryScope, projectID?: string) => void;
  onWorktreesChange: (worktrees: readonly string[]) => void;
}) {
  const [scope, setScope] = createSignal<SessionHistoryScope>('directory');
  const [available, setAvailable] = createSignal<SessionHistoryOptions>();
  const [checkingOlder, setCheckingOlder] = createSignal(false);
  // Until the scoped rows load, a worktree with sessions looks the same as an empty one.
  const [scopedRowsLoaded, setScopedRowsLoaded] = createSignal(false);
  const unchecked = () => available()?.nested === null || available()?.worktree === null;
  const [open, setOpen] = createSignal(false);
  let root: HTMLDivElement | undefined;
  let requestKey = 0;
  let saveKey = 0;
  let optionsKey = 0;
  let optionsController: AbortController | undefined;
  let scopeLoaded = false;
  // Until a read succeeds, `scope` is only a default and must not be shown as the saved mode.
  const [loadFailure, setLoadFailure] = createSignal<'failed' | 'retrying' | null>(null);
  let loadFailureMessage: string | undefined;
  let retryElement: HTMLButtonElement | undefined;
  // Set when Retry goes away while focused, until the picker can take its focus.
  let focusPicker = false;
  let projectID: string | undefined;

  const options = createMemo(() =>
    SESSION_HISTORY_SCOPE_OPTIONS.filter((option) => {
      if (option.scope === 'directory') return true;
      return option.scope === 'descendants'
        ? available()?.nested
        : available()?.worktree || Boolean(available()?.worktrees?.length);
    })
  );
  createEffect(
    () => (scopedRowsLoaded() ? (available()?.worktrees ?? []) : []),
    (worktrees) => {
      props.onWorktreesChange(worktrees);
    }
  );
  const selected = createMemo(() =>
    SESSION_HISTORY_SCOPE_OPTIONS.find((option) => option.scope === scope())!
  );

  // Discovery never delays restoring the saved scope or reloading its rows.
  const cancelOptions = () => {
    optionsKey++;
    optionsController?.abort();
    optionsController = undefined;
    setCheckingOlder(false);
  };
  const refreshOptions = (older = false) => {
    if (!scopeLoaded) return;
    cancelOptions();
    const key = optionsKey;
    const controller = new AbortController();
    optionsController = controller;
    setCheckingOlder(older);
    void client.varro.sessionHistoryScope
      .options(props.directory, { older, signal: controller.signal })
      .then(
        (value) => {
          if (key === optionsKey) setAvailable(value);
        },
        (error) => {
          // Keep the last known options on a transient failure.
          if (key !== optionsKey) return;
          setAvailable((previous) => previous ?? { nested: null, worktree: null });
          if (older) setError(error instanceof Error ? error.message : String(error));
        }
      )
      .finally(() => {
        if (key === optionsKey) {
          optionsController = undefined;
          setCheckingOlder(false);
        }
      });
  };
  onCleanup(
    onMessage((message) => {
      if (
        message.type === 'session/transferred' ||
        message.type === 'session/history-options-invalidated' ||
        message.type === 'session/catalog-invalidated'
      ) {
        refreshOptions();
        // The host may have just managed to read the project that this read needed.
        if (message.type === 'session/catalog-invalidated') retryLoadScope();
        // Only the scoped catalog can admit new sessions outside the open folder.
        // Leave any active search and its continuation intact.
        if (message.type === 'session/history-options-invalidated' && scope() !== 'directory') {
          void reloadSessions({ fresh: true });
        }
      }
    })
  );
  createEffect(
    () => state.recycleBinEntries?.length,
    () => refreshOptions()
  );

  /** Hides this read's error banner, along with its Retry, unless another error replaced it. */
  const clearLoadError = () => {
    if (loadFailureMessage !== undefined && appError() === loadFailureMessage) setError(null);
    loadFailureMessage = undefined;
  };
  const loadScope = async (directory: string) => {
    const key = ++requestKey;
    const isCurrent = () => key === requestKey && directory === props.directory;
    let result: Awaited<ReturnType<typeof client.varro.sessionHistoryScope.get>>;
    try {
      result = await client.varro.sessionHistoryScope.get(directory);
    } catch (error: unknown) {
      if (!isCurrent()) return;
      loadFailureMessage = error instanceof Error ? error.message : String(error);
      setLoadFailure('failed');
      setError(loadFailureMessage);
      setErrorRetry(retryLoadScope);
      return;
    }
    if (!isCurrent()) return;
    focusPicker = retryElement !== undefined && document.activeElement === retryElement;
    setLoadFailure(null);
    setScope(result.scope);
    projectID = result.projectID;
    props.onScopeChange(result.scope, projectID);
    scopeLoaded = true;
    refreshOptions();
    if (result.scope === 'directory') return;
    try {
      await reloadSessions();
      if (isCurrent()) setScopedRowsLoaded(true);
    } catch (error: unknown) {
      if (isCurrent()) setError(error instanceof Error ? error.message : String(error));
    }
  };
  const retryLoadScope = () => {
    if (loadFailure() !== 'failed') return;
    // Clearing the error removes the banner, so its focused Retry hands over to the inline one.
    if (document.activeElement?.closest('.chat-transport-notice')) retryElement?.focus();
    clearLoadError();
    setLoadFailure('retrying');
    void loadScope(props.directory);
  };

  createEffect(
    () => !props.hidden && available() !== undefined,
    (loaded) => {
      if (!loaded || !focusPicker) return;
      focusPicker = false;
      // Removing Retry left focus on the body. Anywhere else, the user moved it.
      if (document.activeElement !== document.body) return;
      root?.querySelector<HTMLButtonElement>('.session-history-scope-trigger')?.focus();
    }
  );

  createEffect(
    () => props.directory,
    (directory) => {
      cancelOptions();
      scopeLoaded = false;
      focusPicker = false;
      clearLoadError();
      setLoadFailure(null);
      saveKey += 1;
      setOpen(false);
      setAvailable(undefined);
      setScopedRowsLoaded(false);
      setScope('directory');
      props.onScopeChange('directory');
      void loadScope(directory);
    }
  );

  createEffect(
    () => props.hidden,
    (hidden) => {
      if (hidden) {
        setOpen(false);
        if (untrack(checkingOlder)) cancelOptions();
      }
    }
  );

  const dismiss = (event: PointerEvent) => {
    if (!(event.target instanceof Node) || !root?.contains(event.target)) setOpen(false);
  };
  document.addEventListener('pointerdown', dismiss);
  onCleanup(() => {
    requestKey += 1;
    optionsKey += 1;
    optionsController?.abort();
    saveKey += 1;
    // Solid rejects state writes during cleanup.
    queueMicrotask(clearLoadError);
    document.removeEventListener('pointerdown', dismiss);
  });

  const selectScope = async (next: SessionHistoryScope) => {
    if (checkingOlder()) cancelOptions();
    if (next === scope()) {
      setOpen(false);
      return;
    }
    const previous = scope();
    const previousRowsLoaded = scopedRowsLoaded();
    const directory = props.directory;
    const key = ++saveKey;
    requestKey += 1;
    setScope(next);
    setScopedRowsLoaded(false);
    props.onScopeChange(next, projectID);
    setOpen(false);
    try {
      const result = await client.varro.sessionHistoryScope.set(directory, next);
      if (key !== saveKey || directory !== props.directory) return;
      setScope(result.scope);
      projectID = result.projectID;
      props.onScopeChange(result.scope, projectID);
      void reloadSessions({ scopeChanged: true }).then(() => {
        if (key === saveKey && directory === props.directory) setScopedRowsLoaded(true);
      });
    } catch (error: unknown) {
      if (key !== saveKey || directory !== props.directory) return;
      setScope(previous);
      setScopedRowsLoaded(previousRowsLoaded);
      props.onScopeChange(previous, projectID);
      setError(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <Show
      when={
        !props.hidden &&
        available() &&
        (unchecked() || options().length > 1 || scope() !== 'directory')
      }
      fallback={
        <Show when={!props.hidden && loadFailure()}>
          <div class="session-history-scope-picker">
            <Tooltip
              content="Couldn’t load the saved history mode. Retry to restore it."
              // Below the button: a narrow sidebar has no room beside it. The banner already explains.
              placement="bottom"
              disabled={appError() !== null && appError() === loadFailureMessage}
            >
              <button
                ref={(element) => {
                  retryElement = element;
                }}
                type="button"
                class="session-history-scope-trigger session-history-scope-retry"
                aria-label="Retry loading session history mode"
                aria-busy={ariaBoolean(loadFailure() === 'retrying')}
                // `disabled` would drop keyboard focus. Repeat presses are ignored while retrying.
                aria-disabled={ariaBoolean(loadFailure() === 'retrying')}
                onClick={retryLoadScope}
              >
                <UiIcon source={warningCircleIcon} width={14} height={14} />
                <span>{loadFailure() === 'retrying' ? 'Retrying…' : 'Retry'}</span>
              </button>
            </Tooltip>
          </div>
        </Show>
      }
    >
      <div
        ref={(element) => {
          root = element;
        }}
        class="session-history-scope-picker"
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || !open()) return;
          event.preventDefault();
          setOpen(false);
          root?.querySelector<HTMLButtonElement>('.session-history-scope-trigger')?.focus();
        }}
      >
        <Tooltip content={selected().description} placement="left" disabled={open()}>
          <button
            type="button"
            class="session-history-scope-trigger"
            aria-label={`Session history: ${selected().label}`}
            aria-haspopup="menu"
            aria-expanded={ariaBoolean(open())}
            onClick={() => setOpen((value) => !value)}
          >
            <UiIcon source={selected().icon} width={14} height={14} />
            <span>{selected().label}</span>
            <UiIcon source={navArrowDownIcon} width={10} height={10} />
          </button>
        </Tooltip>
        <Show when={open()}>
          <div class="session-history-scope-menu" role="menu">
            <For each={options()}>
              {(option) => (
                <Tooltip content={option.description} placement="left" delay={500}>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={ariaBoolean(scope() === option.scope)}
                    class="session-history-scope-option"
                    onClick={() => void selectScope(option.scope)}
                  >
                    <UiIcon source={option.icon} width={14} height={14} />
                    <span>{option.label}</span>
                  </button>
                </Tooltip>
              )}
            </For>
            <Show when={unchecked()}>
              <button
                type="button"
                role="menuitem"
                class="session-history-scope-option"
                disabled={checkingOlder()}
                onClick={() => refreshOptions(true)}
              >
                {checkingOlder() ? 'Checking older sessions…' : 'Check older sessions'}
              </button>
            </Show>
          </div>
        </Show>
      </div>
    </Show>
  );
}

export type SessionIndicatorSets = {
  subagentCounts: Map<string, number>;
  permissionIds: Set<string>;
  questionIds: Set<string>;
  runningIds: Set<string>;
  compactingIds: Set<string>;
  pendingIds: Set<string>;
  failedIds: Set<string>;
  attentionIds: Set<string>;
  planReadyIds: Set<string>;
  newlyCompletedIds: Set<string>;
};

const SESSION_STATUS_INDICATOR_SETTLE_DELAY_MS = 1200;

export function createStableSessionIndicators(
  getIndicators: () => SessionIndicatorSets,
  settleDelayMs = SESSION_STATUS_INDICATOR_SETTLE_DELAY_MS
) {
  const [lingeringRunningIds, setLingeringRunningIds] = createSignal(new Set<string>());
  const settleTimers = new Map<string, ReturnType<typeof setTimeout>>();

  createEffect(
    () => getIndicators().runningIds,
    (runningIds) => {
      const lingeringIds = untrack(lingeringRunningIds);
      const nextLingeringIds = new Set(lingeringIds);
      let changed = false;

      for (const sessionId of runningIds) {
        const timer = settleTimers.get(sessionId);
        if (timer !== undefined) {
          clearTimeout(timer);
          settleTimers.delete(sessionId);
        }
        if (!nextLingeringIds.has(sessionId)) {
          nextLingeringIds.add(sessionId);
          changed = true;
        }
      }

      for (const sessionId of nextLingeringIds) {
        if (runningIds.has(sessionId) || settleTimers.has(sessionId)) continue;
        const timer = setTimeout(() => {
          settleTimers.delete(sessionId);
          if (getIndicators().runningIds.has(sessionId)) return;
          setLingeringRunningIds((current) => {
            if (!current.has(sessionId)) return current;
            const next = new Set(current);
            next.delete(sessionId);
            return next;
          });
        }, settleDelayMs);
        settleTimers.set(sessionId, timer);
      }

      if (changed) setLingeringRunningIds(nextLingeringIds);
    }
  );

  onCleanup(() => {
    for (const timer of settleTimers.values()) clearTimeout(timer);
    settleTimers.clear();
  });

  return createMemo(() => {
    const indicators = getIndicators();
    const stableRunningIds = new Set([...indicators.runningIds, ...lingeringRunningIds()]);
    if (stableRunningIds.size === indicators.runningIds.size) return indicators;

    const failedIds = new Set(indicators.failedIds);
    const attentionIds = new Set(indicators.attentionIds);
    const planReadyIds = new Set(indicators.planReadyIds);
    const newlyCompletedIds = new Set(indicators.newlyCompletedIds);
    for (const sessionId of stableRunningIds) {
      failedIds.delete(sessionId);
      attentionIds.delete(sessionId);
      planReadyIds.delete(sessionId);
      newlyCompletedIds.delete(sessionId);
    }
    return {
      ...indicators,
      runningIds: stableRunningIds,
      failedIds,
      attentionIds,
      planReadyIds,
      newlyCompletedIds,
    };
  });
}

type SessionSummaryStats = {
  files: number;
  filesTruncated?: boolean;
  additions: number;
  deletions: number;
};

function getSessionDisplayModel(
  session: Session,
  diffSummary: SessionDiffSummary | null
): SelectedModel | null {
  const summaryModel = diffSummary?.model;
  if (summaryModel) {
    return {
      providerID: summaryModel.providerID,
      modelID: summaryModel.modelID,
      variant: summaryModel.variant,
    };
  }
  if (session.model) {
    return {
      providerID: session.model.providerID,
      modelID: session.model.id,
      variant: session.model.variant,
    };
  }
  const selectedModel = getSelectedModelForSession(session.id);
  return selectedModel
    ? {
        providerID: selectedModel.providerID,
        modelID: selectedModel.modelID,
        variant: selectedModel.variant,
      }
    : null;
}

/** Icons of the other providers a session used, in the order of the Models view. */
function getOtherProviderIcons(
  mainProviderID: string,
  models: SessionDiffSummary['models'] = []
): string[] {
  const ids = new Set(models.map((model) => model.providerID));
  ids.delete(mainProviderID);
  // Rows of single-provider sessions must not subscribe to the provider stores here.
  if (ids.size === 0) return [];
  return [...ids]
    .map((id) => ({ id, name: state.providers.find((item) => item.id === id)?.name ?? id }))
    .toSorted((a, b) => compareProviderOrder(a, b, state.providerOrder))
    .flatMap(({ id, name }) => getProviderIcon(id, name) ?? []);
}

function openSessionWithDisplayedModel(session: Session, diffSummary: SessionDiffSummary | null) {
  const selectedModel = getSessionDisplayModel(session, diffSummary);
  if (selectedModel) {
    void selectSession(session.id, { selectedModel, directory: session.directory });
  } else {
    void selectSession(session.id, { directory: session.directory });
  }
}

/** Opens a chat in the default place, or in the other one for an Option/Alt-click. */
export function activateSessionRow(
  session: Session,
  diffSummary: SessionDiffSummary | null,
  props: { embedded?: boolean; onActiveSessionReselect?: () => void },
  useOtherPlace = false
) {
  if (useOtherPlace && supportsEditors()) {
    if (state.defaultOpenMode !== 'editor') {
      openSessionInEditor(session, diffSummary);
      return;
    }
    if (isSessionOpenInEditor(session)) {
      // The host closes the tab, so the chat is not open twice.
      openSessionInSidebar(session);
      return;
    }
  } else if (openSessionInDefaultEditor(session, diffSummary)) return;
  if (props.embedded && state.activeSessionId === session.id) {
    props.onActiveSessionReselect?.();
  } else {
    openSessionWithDisplayedModel(session, diffSummary);
    if (!props.embedded) setShowSessionPicker(false);
  }
  // Mouse activation cancels the browser's default focus change on pointer down.
  requestComposerFocus();
}

function openSessionInEditor(session: Session, diffSummary: SessionDiffSummary | null) {
  postMessage({
    type: 'session/open-in-editor',
    payload: {
      sessionId: session.id,
      directory: session.directory,
      rootSessionId: getSessionTreeRootId(session.id) || session.id,
      title: session.title,
      model:
        getSessionDisplayModel(session, diffSummary) ?? getDefaultModelForNewEditor(session.id),
    },
  });
}

/** Whether an editor tab already shows this session tree. */
function isSessionOpenInEditor(session: Session): boolean {
  return state.openEditorSessionIds.includes(getSessionTreeRootId(session.id) || session.id);
}

/**
 * Opens the chat in an editor tab when that is the default, or reveals the tab that already shows
 * it. Returns false when the chat belongs in this view.
 */
export function openSessionInDefaultEditor(
  session: Session,
  diffSummary: SessionDiffSummary | null = null
): boolean {
  if (!supportsEditors()) return false;
  if (state.defaultOpenMode !== 'editor' && !isSessionOpenInEditor(session)) return false;
  openSessionInEditor(session, diffSummary);
  return true;
}

export type SessionStatusIndicatorKind =
  | 'failed'
  | 'attention'
  | 'running'
  | 'compacting'
  | 'pending'
  | 'plan-ready'
  | 'completed';

type SessionGroupIndicator = SessionStatusIndicatorKind | 'stuck' | 'todo';

/**
 * Mirrors the badges of the chat title header, which sit at the opposite edge. Marks without a
 * badge follow the status they refine.
 */
const SESSION_GROUP_INDICATOR_ORDER: readonly SessionGroupIndicator[] = [
  'pending',
  'stuck',
  'running',
  'compacting',
  'completed',
  'plan-ready',
  'attention',
  'failed',
  'todo',
];

const RECENT_SESSION_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_HISTORY_PRELOAD_TARGET = 50;
const SESSION_PAGE_SIZE = 100;
const MAX_SESSION_LIST_LIMIT = 1_000_000;
// Deeper sub-agent levels share the last indent so titles keep usable width.
const MAX_SESSION_TREE_INDENT = 6;
const SESSION_SEARCH_LIMIT = 30;
const SESSION_SEARCH_DEBOUNCE_MS = 200;
const PARTIAL_SESSION_LIST_ATTEMPTS = 2;

async function listCompleteSessionPage(
  options: NonNullable<Parameters<typeof client.session.list>[0]>
): Promise<SessionListPage> {
  for (let attempt = 0; attempt < PARTIAL_SESSION_LIST_ATTEMPTS; attempt += 1) {
    const page = await client.session.list(options);
    if (Array.isArray(page)) throw new Error('Expected a paginated session list');
    if (!page.incomplete) return page;
    if (attempt === PARTIAL_SESSION_LIST_ATTEMPTS - 1) {
      const directories = page.unavailableDirectories?.join(', ');
      throw new Error(
        directories
          ? `Could not load sessions from: ${directories}`
          : 'Some workspace folders could not be loaded'
      );
    }
  }
  throw new Error('Some workspace folders could not be loaded');
}

function getSessionTreeFailedUpdated(sessionId: string): number | undefined {
  let updated: number | undefined;
  for (const treeSessionId of getSessionTreeIds(sessionId)) {
    const failedAt = state.failedSessionUpdatedAt[treeSessionId];
    if (failedAt !== undefined) updated = Math.max(updated ?? 0, failedAt);
  }
  return updated;
}

export function isSessionFailureUnread(sessionId: string): boolean {
  return isSessionUnread(
    sessionId,
    getSessionTreeFailedUpdated(sessionId) ?? getSessionTreeUpdated(sessionId)
  );
}

type SessionListGroupedSection = 'recent' | 'older' | 'archive' | 'recycle-bin';
type SessionRowSelection = 'selected' | 'unselected' | 'excluded';

type WorktreeSessionGroup = {
  key: string;
  directory: string;
  isWorktree: boolean;
  isMain: boolean;
  sessions: Session[];
};

type SessionListRowData =
  | { kind: 'session'; key: string; session: Session }
  | { kind: 'worktree'; key: string; group: WorktreeSessionGroup }
  | {
      kind: 'worktree-more';
      key: string;
      group: WorktreeSessionGroup;
      hiddenCount: number;
    };

const WORKTREE_GROUP_LIMIT = 5;

const actionResults = {
  archive: 'archived',
  unarchive: 'unarchived',
  delete: 'moved to Recycle Bin',
  restore: 'restored',
  'delete-permanently': 'permanently deleted',
} satisfies Record<SessionListAction, string>;

export function getSessionListFilterLabel(filter: SessionListFilter | null) {
  switch (filter) {
    case 'running':
      return 'Running';
    case 'pending':
      return 'Pending';
    case 'attention':
      return 'Needs attention';
    case 'failed':
      return 'Failed';
    case 'plan-ready':
      return 'Plan ready';
    case 'completed':
      return 'Completed';
    default:
      return null;
  }
}

export function getPrimarySessionsForFilter(
  sessions: typeof state.sessions,
  filter: SessionListFilter,
  isRunning: (sessionId: string) => boolean,
  isNeedingAttention: (sessionId: string) => boolean,
  isFailed: (sessionId: string) => boolean,
  isPlanReady: (session: (typeof state.sessions)[number]) => boolean,
  isCompleted: (session: (typeof state.sessions)[number]) => boolean,
  isPending: (sessionId: string) => boolean = () => false
) {
  return sessions.filter((session) => {
    if (!isPrimarySession(session)) return false;

    switch (filter) {
      case 'running':
        return !isPending(session.id) && (isRunning(session.id) || isNeedingAttention(session.id));
      case 'pending':
        return isPending(session.id);
      case 'attention':
        return isNeedingAttention(session.id);
      case 'failed':
        return isFailed(session.id);
      case 'plan-ready':
        return isPlanReady(session);
      case 'completed':
        return isCompleted(session);
    }
  });
}

export function getSubagentSessionsForParent(
  sessions: typeof state.sessions,
  parentSessionId: string | null
) {
  if (!parentSessionId) return [];
  const descendantIds = new Set(getSessionTreeIds(parentSessionId, sessions));
  descendantIds.delete(parentSessionId);
  return sessions.filter((session) => descendantIds.has(session.id));
}

/**
 * One connector column of a nested row: `through` continues an ancestor's branch past this
 * row, `branch` joins a sibling that has later siblings, and `last` closes its branch.
 */
export type SessionTreeGuide = 'none' | 'through' | 'branch' | 'last';
type ArrangedSubagentSessions = {
  sessions: typeof state.sessions;
  /** Connector columns of nested rows; top-level rows have no entry. */
  guides: Map<string, SessionTreeGuide[]>;
};

/**
 * Orders sub-agent sessions newest first. Flat sorts every session by its own update; tree
 * keeps each session above its descendants and sorts siblings by their branch's newest update,
 * so active branches rise. Sessions whose parent is not listed start their own branch.
 */
export function arrangeSubagentSessions(
  sessions: typeof state.sessions,
  view: SubagentListView,
  now: number
): ArrangedSubagentSessions {
  const guides = new Map<string, SessionTreeGuide[]>();
  if (view === 'flat') {
    return {
      sessions: sessions.toSorted((a, b) => compareSessionsByActivity(a, b, now)),
      guides,
    };
  }

  const listedIds = new Set(sessions.map((session) => session.id));
  const childrenByParent = new Map<string, Session[]>();
  const roots: Session[] = [];
  for (const session of sessions) {
    const parentID = session.parentID;
    if (!parentID || parentID === session.id || !listedIds.has(parentID)) {
      roots.push(session);
      continue;
    }
    const siblings = childrenByParent.get(parentID);
    if (siblings) siblings.push(session);
    else childrenByParent.set(parentID, [session]);
  }

  const branchUpdated = new Map<string, number>();
  const getBranchUpdated = (session: Session, visiting: Set<string>): number => {
    const cached = branchUpdated.get(session.id);
    if (cached !== undefined) return cached;
    visiting.add(session.id);
    let updated = session.time.updated;
    for (const child of childrenByParent.get(session.id) ?? []) {
      if (!visiting.has(child.id)) updated = Math.max(updated, getBranchUpdated(child, visiting));
    }
    branchUpdated.set(session.id, updated);
    return updated;
  };
  const branchActivity = (session: Session) => ({
    time: { created: session.time.created, updated: getBranchUpdated(session, new Set()) },
  });
  const sortSiblings = (siblings: Session[]) =>
    siblings.toSorted((a, b) =>
      compareSessionsByActivity(branchActivity(a), branchActivity(b), now)
    );

  const ordered: Session[] = [];
  const visited = new Set<string>();
  const visit = (session: Session, sessionGuides: SessionTreeGuide[]) => {
    if (visited.has(session.id)) return;
    visited.add(session.id);
    ordered.push(session);
    if (sessionGuides.length > 0) guides.set(session.id, sessionGuides);
    // A child inherits its parent's columns; the parent's own connector becomes a line
    // through the child when the parent has later siblings, or blank space when it closed.
    const inherited = sessionGuides.map((guide): SessionTreeGuide =>
      guide === 'branch' || guide === 'through' ? 'through' : 'none'
    );
    const children = sortSiblings(childrenByParent.get(session.id) ?? []);
    children.forEach((child, index) =>
      visit(child, [...inherited, index === children.length - 1 ? 'last' : 'branch'])
    );
  };
  for (const root of sortSiblings(roots)) visit(root, []);
  // Cyclic parent links never reach a root; keep them visible at the end.
  for (const session of sessions) if (!visited.has(session.id)) ordered.push(session);
  return { sessions: ordered, guides };
}

export function shouldShowSessionHeaderBadge(
  activeFilter: SessionListFilter | null,
  badgeFilter: SessionListFilter
) {
  return activeFilter !== badgeFilter;
}

export function getSessionStatusIndicatorKind(input: {
  isFailed: boolean;
  hasPendingInput: boolean;
  isRunning: boolean;
  isPending?: boolean;
  isCompacting?: boolean;
  isPlanReady: boolean;
  isCompleted: boolean;
}): SessionStatusIndicatorKind | null {
  if (input.isFailed) return 'failed';
  if (input.hasPendingInput) return 'attention';
  if (input.isCompacting) return 'compacting';
  if (input.isPending) return 'pending';
  if (input.isRunning) return 'running';
  if (input.isPlanReady) return 'plan-ready';
  if (input.isCompleted) return 'completed';
  return null;
}

export function getSessionStatusIndicatorClass(kind: SessionStatusIndicatorKind) {
  switch (kind) {
    case 'failed':
      return 'is-failed';
    case 'attention':
      return 'is-attention';
    case 'running':
      return 'is-running';
    case 'compacting':
      return 'is-compacting';
    case 'pending':
      return 'is-pending';
    case 'plan-ready':
      return 'is-plan-completed';
    case 'completed':
      return 'is-completed';
  }
}

function getSessionGroupIndicatorClass(indicator: SessionGroupIndicator) {
  if (indicator === 'todo') return 'is-todo';
  if (indicator === 'stuck') return 'is-pending is-stuck';
  return getSessionStatusIndicatorClass(indicator);
}

function getSessionGroupIndicatorTitle(indicator: SessionGroupIndicator) {
  if (indicator === 'todo') return 'ToDo';
  if (indicator === 'stuck') return 'Background process may be stuck';
  return getSessionStatusIndicatorTitle(indicator);
}

function getSessionGroupIndicatorIcon(indicator: SessionGroupIndicator) {
  switch (indicator) {
    case 'stuck':
      return warningCircleIcon;
    case 'compacting':
      return compressIcon;
    case 'pending':
      return hourglassIcon;
    case 'todo':
      return squareIcon;
    default:
      return null;
  }
}

export function getSessionStatusIndicatorTitle(
  kind: SessionStatusIndicatorKind,
  options?: { retrying?: boolean }
) {
  switch (kind) {
    case 'failed':
      return 'Failed';
    case 'attention':
      return 'Attention needed';
    case 'running':
      return options?.retrying ? 'Retrying' : 'Running';
    case 'compacting':
      return 'Compacting';
    case 'pending':
      return 'Pending background task';
    case 'plan-ready':
      return 'Plan ready';
    case 'completed':
      return 'Completed';
  }
}

export function getSessionSummaryStats(
  session: Pick<Session, 'summary'>,
  fallback?: SessionSummaryStats | null
): SessionSummaryStats | null {
  const summary = session.summary;
  if (!summary) return fallback ?? null;

  const diffs = Array.isArray(summary.diffs) ? summary.diffs : [];
  if (diffs.length > 0) {
    return getDiffSummaryStats(diffs);
  }

  const aggregate = {
    files: summary.files,
    filesTruncated: summary.diffsTruncated ? true : undefined,
    additions: summary.additions,
    deletions: summary.deletions,
  } satisfies SessionSummaryStats;
  return fallback && !hasSessionSummaryEdits(aggregate) ? fallback : aggregate;
}

export function getDiffSummaryStats(diffs: readonly unknown[]): SessionSummaryStats | null {
  if (diffs.length === 0) return null;

  const files = new Set<string>();
  let additions = 0;
  let deletions = 0;

  for (const diff of diffs) {
    if (!diff || !isObject(diff)) continue;
    // SAFETY: The surrounding shape or discriminator check establishes the UnknownRecord contract used below.
    const file = (diff as UnknownRecord).file;
    if (isString(file) && file) files.add(file);
    additions += readDiffCount(diff, 'additions', 'added');
    deletions += readDiffCount(diff, 'deletions', 'removed');
  }

  return {
    files: files.size || diffs.length,
    additions,
    deletions,
  } satisfies SessionSummaryStats;
}

function hasSessionSummaryEdits(stats: SessionSummaryStats) {
  return (
    stats.filesTruncated === true || stats.files > 0 || stats.additions > 0 || stats.deletions > 0
  );
}

function readDiffCount<T>(
  diff: T,
  primaryKey: 'additions' | 'deletions',
  fallbackKey: 'added' | 'removed'
): number {
  if (!diff || !isObject(diff)) return 0;
  // SAFETY: The surrounding shape or discriminator check establishes the UnknownRecord contract used below.
  const record = diff as UnknownRecord;
  const primary = record[primaryKey];
  if (isNumber(primary)) return primary;
  const fallback = record[fallbackKey];
  return isNumber(fallback) ? fallback : 0;
}

export function groupSessions(
  sessions: typeof state.sessions,
  isRunning: (sessionId: string) => boolean,
  isNeedingAttention: (sessionId: string) => boolean,
  isFailed: (sessionId: string) => boolean,
  isPlanReady: (session: (typeof state.sessions)[number]) => boolean,
  isNewlyCompleted: (session: (typeof state.sessions)[number]) => boolean,
  now: number,
  isPinned: (sessionId: string) => boolean = () => false,
  pinnedSessionIds: readonly string[] = []
): SessionGroups {
  const primaries: (typeof state.sessions)[number][] = [];
  const subagents: (typeof state.sessions)[number][] = [];

  for (const session of sessions) {
    if (session.parentID) subagents.push(session);
    else primaries.push(session);
  }

  primaries.sort((left, right) => compareSessionsByActivity(left, right, now));
  const failed: SessionGroups['failed'] = [];
  const pinned: SessionGroups['pinned'] = [];
  const planReady: SessionGroups['planReady'] = [];
  const attention: SessionGroups['attention'] = [];
  const running: SessionGroups['running'] = [];
  const newlyCompleted: SessionGroups['newlyCompleted'] = [];
  const surfacedOther: SessionGroups['surfacedOther'] = [];
  const overflowOther: SessionGroups['overflowOther'] = [];
  const archived: Session[] = [];
  const recentSessionCutoff = now - RECENT_SESSION_AGE_MS;

  for (const session of primaries) {
    if (isNumber(session.time.archived)) {
      archived.push(session);
      continue;
    }
    if (isPinned(session.id)) {
      pinned.push(session);
      continue;
    }
    switch (
      getSessionPriorityRank(
        session,
        isRunning,
        isNeedingAttention,
        isFailed,
        isPlanReady,
        isNewlyCompleted
      )
    ) {
      case 0:
        failed.push(session);
        break;
      case 1:
        planReady.push(session);
        break;
      case 2:
        attention.push(session);
        break;
      case 3:
        running.push(session);
        break;
      case 4:
        newlyCompleted.push(session);
        break;
      default:
        if (session.time.updated >= recentSessionCutoff) surfacedOther.push(session);
        else overflowOther.push(session);
        break;
    }
  }

  pinned.sort((left, right) => compareSessionsForDisplay(left, right, now, pinnedSessionIds));

  return {
    pinned,
    failed,
    planReady,
    newlyCompleted,
    running,
    attention,
    surfacedOther,
    overflowOther,
    archived,
    subagents,
  };
}

export function getRecentSessions(groups: SessionGroups): typeof state.sessions {
  return [
    ...groups.pinned,
    ...groups.failed,
    ...groups.planReady,
    ...groups.attention,
    ...groups.running,
    ...groups.newlyCompleted,
    ...groups.surfacedOther,
  ];
}

export function getRecycleBinSessionIds(entries: readonly RecycleBinEntry[]) {
  const ids = new Set<string>();
  for (const entry of entries) {
    ids.add(entry.rootID);
    if (entry.root?.id) ids.add(entry.root.id);
    for (const session of entry.sessions ?? []) ids.add(session.id);
  }
  return ids;
}

function getSessionPriorityRank(
  session: (typeof state.sessions)[number],
  isRunning: (sessionId: string) => boolean,
  isNeedingAttention: (sessionId: string) => boolean,
  isFailed: (sessionId: string) => boolean,
  isPlanReady: (session: (typeof state.sessions)[number]) => boolean,
  isNewlyCompleted: (session: (typeof state.sessions)[number]) => boolean
) {
  if (isFailed(session.id)) return 0;
  if (isPlanReady(session)) return 1;
  if (isNeedingAttention(session.id)) return 2;
  if (isRunning(session.id)) return 3;
  if (isNewlyCompleted(session)) return 4;
  return 5;
}

function sortSessionsForDisplay(sessions: typeof state.sessions, now: number) {
  return sessions.toSorted((left, right) =>
    compareSessionsForDisplay(left, right, now, state.pinnedSessionIds)
  );
}

async function reorderPinnedSession(sourceSessionId: string, targetSessionId: string) {
  if (sourceSessionId === targetSessionId) return;
  const previous = [...state.pinnedSessionIds];
  const syncRevision = getPinnedSessionsSyncRevision();
  const sourceIndex = previous.indexOf(sourceSessionId);
  const targetIndex = previous.indexOf(targetSessionId);
  if (sourceIndex < 0 || targetIndex < 0) return;

  const next = [...previous];
  const [sourceId] = next.splice(sourceIndex, 1);
  next.splice(targetIndex, 0, sourceId!);
  setState(storePath('pinnedSessionIds', next));

  const sourceSession = state.sessions.find((session) => session.id === sourceSessionId);
  const targetSession = state.sessions.find((session) => session.id === targetSessionId);
  try {
    const pinnedSessionIds = await client.varro.session.reorderPinned(
      sourceSessionId,
      targetSessionId,
      {
        directory: sourceSession?.directory,
        targetDirectory: targetSession?.directory,
      }
    );
    // A host snapshot received meanwhile is newer than this response.
    if (getPinnedSessionsSyncRevision() === syncRevision)
      setState(storePath('pinnedSessionIds', pinnedSessionIds));
  } catch (error) {
    if (getPinnedSessionsSyncRevision() === syncRevision)
      setState(storePath('pinnedSessionIds', previous));
    setError(error instanceof Error ? error.message : String(error));
  }
}

export async function archiveSessionGroup(
  sessions: typeof state.sessions,
  label: string,
  confirmArchive: (message: string) => boolean,
  archiveSession: (sessionId: string) => Promise<void>
) {
  if (sessions.length === 0) return false;
  if (
    !confirmArchive(
      `Archive ${sessions.length} session${sessions.length === 1 ? '' : 's'} in ${label}? This cannot be undone.`
    )
  ) {
    return false;
  }

  for (const session of sessions) {
    await archiveSession(session.id);
  }

  return true;
}

export function SessionListSectionHeader(props: {
  ref?: (el: HTMLDivElement) => void;
  title: string;
  count: number;
  incomplete?: boolean;
  expanded: boolean;
  onToggle: () => void;
  onArchive?: () => void;
  archiveLabel?: string;
  /** Identifies what the action applies to. A change withdraws an open confirmation. */
  archiveTargets?: string;
}) {
  const [isConfirmingArchive, setIsConfirmingArchive] = createSignal(false);
  createEffect(
    () => props.archiveTargets,
    () => {
      setIsConfirmingArchive(false);
    },
    { defer: true }
  );
  const archiveActionLabel = () => props.archiveLabel || 'Archive';
  const archiveTargetLabel = () =>
    archiveActionLabel().toLowerCase() === props.title.toLowerCase() ? 'sessions' : props.title;

  const confirmArchive = () => {
    setIsConfirmingArchive(false);
    props.onArchive?.();
  };

  return (
    <div ref={(el) => props.ref?.(el)} class="session-list-section-header">
      <button
        type="button"
        class="session-list-section-toggle"
        aria-expanded={ariaBoolean(props.expanded)}
        onClick={props.onToggle}
      >
        <span class="session-list-section-title">{props.title}</span>
        <Show when={props.count > 0 || !props.incomplete}>
          <span class="session-list-section-count">
            {props.count}
            {props.incomplete ? '+' : ''}
          </span>
        </Show>
      </button>
      <div class="session-list-section-actions">
        <Show when={props.onArchive !== undefined}>
          <Show
            when={isConfirmingArchive()}
            fallback={
              <button
                type="button"
                class="session-list-section-archive"
                onClick={() => setIsConfirmingArchive(true)}
                title={`${archiveActionLabel()} ${archiveTargetLabel()}`}
                aria-label={`${archiveActionLabel()} ${archiveTargetLabel()}`}
              >
                <UiIcon
                  source={archiveIcon}
                  class="session-list-section-archive-icon"
                  width={14}
                  height={14}
                />
              </button>
            }
          >
            <>
              <button
                type="button"
                class="session-list-section-confirm"
                onClick={confirmArchive}
                title={`Confirm ${archiveActionLabel().toLowerCase()} ${archiveTargetLabel()}`}
                aria-label={`Confirm ${archiveActionLabel().toLowerCase()} ${archiveTargetLabel()}`}
              >
                Confirm
              </button>
              <button
                type="button"
                class="session-list-section-cancel"
                onClick={() => setIsConfirmingArchive(false)}
                title={`Cancel ${archiveActionLabel().toLowerCase()} ${archiveTargetLabel()}`}
                aria-label={`Cancel ${archiveActionLabel().toLowerCase()} ${archiveTargetLabel()}`}
              >
                Cancel
              </button>
            </>
          </Show>
        </Show>
        <button
          type="button"
          class="session-list-section-chevron-button"
          onClick={props.onToggle}
          aria-label={`${props.expanded ? 'Collapse' : 'Expand'} ${props.title}`}
        >
          <UiIcon
            source={navArrowRightIcon}
            class={`session-list-section-chevron ${props.expanded ? 'expanded' : ''}`}
            width={12}
            height={12}
          />
        </button>
      </div>
    </div>
  );
}

function SessionListScroll(props: {
  grouped?: boolean;
  onOverflowChange: (overflow: boolean) => void;
  children: JSX.Element;
}) {
  let scroll!: HTMLDivElement;
  let rows!: HTMLDivElement;
  let grabOffset = 0;
  const invalidateScrollbarBounds = createScrollbarHover(() => scroll, 'sessions');
  const [height, setHeight] = createSignal(0);
  const [contentHeight, setContentHeight] = createSignal(0);
  const [top, setTop] = createSignal(0);
  const range = () => contentHeight() - height();
  // Scroll offsets can be fractional even though the measured heights are rounded.
  const hasAbove = createMemo(() => top() > 0);
  const hasBelow = createMemo(() => range() - top() > 0.5);
  const thumbHeight = () => Math.max(Math.min(24, height() / 2), height() ** 2 / contentHeight());
  const travel = () => height() - thumbHeight();
  const thumbTop = () => (top() / range()) * travel();

  onSettled(() => {
    const measure = () => {
      invalidateScrollbarBounds();
      const viewport = scroll.clientHeight;
      const content = rows.offsetHeight;
      setHeight(viewport);
      setContentHeight(content);
      setTop(scroll.scrollTop);
      props.onOverflowChange(content > viewport);
    };
    // Windowing replaces estimated gaps with measured rows without resizing the viewport.
    const observer = globalThis.ResizeObserver && new ResizeObserver(measure);
    observer?.observe(scroll);
    observer?.observe(rows);
    window.addEventListener('resize', measure);
    measure();
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      props.onOverflowChange(false);
    };
  });

  return (
    <div
      ref={(el) => {
        scroll = el;
      }}
      class={['session-list-scroll', { 'session-list-section-scroll': props.grouped }]}
      onScroll={() => setTop(scroll.scrollTop)}
    >
      <Show when={height() > 0 && range() > 0}>
        <div
          class={[
            'session-list-scroll-overlay',
            { 'has-above': hasAbove(), 'has-below': hasBelow() },
          ]}
          style={{ '--session-list-height': `${height()}px` }}
          aria-hidden="true"
        >
          <div
            class="session-list-scrollbar"
            onPointerDown={(event) => {
              if (event.button !== 0 || event.pointerType === 'touch') return;
              event.preventDefault();
              const track = event.currentTarget;
              const offset = event.clientY - track.getBoundingClientRect().top - thumbTop();
              if (event.target === track) {
                scroll.scrollTop += offset < 0 ? -height() : height();
                return;
              }
              grabOffset = offset;
              track.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
              const track = event.currentTarget;
              if (event.pointerType === 'touch' || !track.hasPointerCapture(event.pointerId))
                return;
              const y = event.clientY - track.getBoundingClientRect().top - grabOffset;
              scroll.scrollTop = (y / travel()) * range();
            }}
          >
            <div
              class="session-list-scrollbar-thumb"
              style={{ height: `${thumbHeight()}px`, transform: `translateY(${thumbTop()}px)` }}
            />
          </div>
        </div>
      </Show>
      <div
        ref={(el) => {
          rows = el;
        }}
        class="session-list-rows"
      >
        {props.children}
      </div>
    </div>
  );
}

function SessionListSkeleton(props: { empty: boolean; label: string; debounce?: number }) {
  const [visible, setVisible] = createSignal(false);
  const timer = setTimeout(() => setVisible(true), 150 + (props.debounce ?? 0));
  onCleanup(() => clearTimeout(timer));
  return (
    <Show when={visible()}>
      <div class="session-list-continuation-status" role="status" aria-label={props.label}>
        <For each={props.empty ? [1, 2, 3] : [1]}>
          {() => (
            <div class="session-list-skeleton-row" aria-hidden="true">
              <span class="session-list-skeleton-age" />
            </div>
          )}
        </For>
      </div>
    </Show>
  );
}

function SessionListPageError(props: { message: string; onRetry: () => void }) {
  return (
    <Notice
      tone="error"
      class="session-list-continuation-error"
      message={props.message}
      action={
        <button type="button" onClick={props.onRetry}>
          Retry
        </button>
      }
    />
  );
}

function SessionListContinuation(props: {
  empty: boolean;
  hasMore: boolean;
  loading: boolean;
  error: string | null;
  /** Capped groups keep the list short, so scrolling cannot tell when to load more. */
  manual?: boolean;
  onLoadMore: () => Promise<void>;
}) {
  let sentinelRef: HTMLDivElement | undefined;
  let observer: IntersectionObserver | undefined;
  const [nearEnd, setNearEnd] = createSignal(false);

  const loadNextPage = () => {
    if (!props.loading && props.hasMore) void props.onLoadMore();
  };

  const disconnectObserver = () => {
    observer?.disconnect();
    observer = undefined;
    sentinelRef = undefined;
  };

  const observeSentinel = (element: HTMLDivElement) => {
    disconnectObserver();
    sentinelRef = element;
    if (globalThis.IntersectionObserver === undefined) return;
    observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (!entry || entry.target !== sentinelRef) return;
        setNearEnd(entry.isIntersecting);
        if (entry.isIntersecting && !props.error && !props.manual) loadNextPage();
      },
      {
        root: sentinelRef.closest('.session-list-scroll'),
        rootMargin: '120px 0px',
      }
    );
    observer.observe(element);
  };

  // A page of subagents can leave the sentinel in place. Recheck after each
  // request (including a preload) without clearing the current intersection.
  createEffect(
    () => props.hasMore && !props.loading && !props.error && !props.manual,
    (ready) => {
      if (!ready || !observer || !sentinelRef) return;
      observer.unobserve(sentinelRef);
      observer.observe(sentinelRef);
    },
    { defer: true }
  );
  createEffect(
    () => props.hasMore || props.error,
    (hasContinuation) => {
      if (hasContinuation) return;
      disconnectObserver();
      setNearEnd(false);
    }
  );
  onCleanup(disconnectObserver);

  return (
    <Show when={props.hasMore || props.error}>
      <div ref={observeSentinel} class="session-list-continuation">
        <Show when={!props.error && (props.loading || (nearEnd() && !props.manual))}>
          <SessionListSkeleton empty={props.empty} label="Loading more sessions" />
        </Show>
        <Show when={props.manual && !props.error && !props.loading}>
          <button type="button" class="session-search-continue" onClick={loadNextPage}>
            Load more sessions
          </button>
        </Show>
        <Show when={props.error}>
          {(message) => <SessionListPageError message={message()} onRetry={loadNextPage} />}
        </Show>
      </div>
    </Show>
  );
}

function SessionListWorkspaceSelector(props: {
  selectedPath: string | null;
  onSelect: (path: string | null) => void;
}) {
  const [showPicker, setShowPicker] = createSignal(false);
  let buttonRef: HTMLButtonElement | undefined;
  let popoverRef: HTMLDivElement | undefined;

  createEffect(showPicker, (open) => {
    if (!open) return;
    const closeIfOutside = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (buttonRef?.contains(target) || popoverRef?.contains(target)) return;
      setShowPicker(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setShowPicker(false);
      buttonRef?.focus();
    };
    window.addEventListener('pointerdown', closeIfOutside, true);
    window.addEventListener('keydown', closeOnEscape, true);
    return () => {
      window.removeEventListener('pointerdown', closeIfOutside, true);
      window.removeEventListener('keydown', closeOnEscape, true);
    };
  });

  return (
    <Show when={(state.editorContext.workspaceFolders?.length ?? 0) > 1}>
      <div class="session-list-workspace-selector">
        <span class="session-list-workspace-label">Folder:</span>
        <div class="session-list-workspace-picker">
          <WorkspacePicker
            buttonRef={(element) => {
              buttonRef = element;
            }}
            popoverRef={(element) => {
              popoverRef = element;
            }}
            folders={state.editorContext.workspaceFolders ?? []}
            selectedPath={props.selectedPath}
            showIcon={false}
            allLabel="Workspace"
            popoverTitle="Session folder"
            showPicker={showPicker()}
            onToggle={() => setShowPicker((open) => !open)}
            onSelect={(path) => {
              setShowPicker(false);
              props.onSelect(path);
            }}
            onSelectAll={() => {
              setShowPicker(false);
              props.onSelect(null);
            }}
          />
        </div>
      </div>
    </Show>
  );
}

export function SessionListView(props: {
  rawSessionIndicators?: SessionIndicatorSets;
  sessionFilter?: SessionListFilter | null;
  subagentParentId?: string | null;
  onClearFilter?: () => void;
  onOpenSubagents?: (parentSessionId: string) => void;
  onActiveSessionReselect?: () => void;
  onPrimarySessionsCountChange?: (count: number) => void;
  onMarkAllReadChange?: (action: (() => void) | null) => void;
  embedded?: boolean;
  class?: string;
}) {
  const diffSummaryOwner = Symbol('session-list');
  const editorTabs = createMemo(() => {
    const tabs = new Map<string, 'background' | 'visible' | 'active'>();
    if (props.embedded || !supportsEditors()) return tabs;
    for (const id of state.openEditorSessionIds) tabs.set(id, 'background');
    for (const id of state.editorSessionIds) {
      tabs.set(id, state.activeEditorSessionId === id ? 'active' : 'visible');
    }
    return tabs;
  });
  const [visible, setVisible] = createSignal(!document.hidden);
  onSettled(() => {
    const cleanups: Array<() => void> = [];

    const update = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', update);
    cleanups.push(() => document.removeEventListener('visibilitychange', update));

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });
  const ageNow = useMinuteClock(visible);

  const [focusedIndex, setFocusedIndex] = createSignal(-1);
  // Only a selection made by the pointer ends when the pointer leaves its row.
  let pointerSelected = false;
  const [selectedIds, setSelectedIds] = createSignal<ReadonlyMap<string, 'manual' | 'auto'> | null>(
    null
  );
  const selecting = createMemo(() => selectedIds() !== null);
  const [actionPending, setActionPending] = createSignal(false);
  const [confirmingDelete, setConfirmingDelete] = createSignal(false);
  const [notice, setNotice] = createSignal<{ message: string; undo?: () => void } | null>(null);
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });
  createEffect(notice, (current) => {
    if (!current) return;
    const timer = setTimeout(() => setNotice(null), 6_000);
    return () => clearTimeout(timer);
  });
  const [activeGroupedSection, setActiveGroupedSection] = createSignal<
    SessionListGroupedSection | 'collapsed' | null
  >(null);
  const [worktreeMenu, setWorktreeMenu] = createSignal<{
    x: number;
    y: number;
    group: WorktreeSessionGroup;
    confirming?: boolean;
  } | null>(null);
  let worktreeMenuRef: HTMLDivElement | undefined;
  const [searchQuery, setSearchQuery] = createSignal('');
  const [folderFilter, setFolderFilter] = createSignal<string | null>(null);
  const [sessionHistoryScope, setSessionHistoryScope] =
    createSignal<SessionHistoryScope>('directory');
  const [historyProjectID, setHistoryProjectID] = createSignal<string>();
  const [historyWorktrees, setHistoryWorktrees] = createSignal<readonly string[]>([]);
  const [allSessionsForSubagent, setAllSessionsForSubagent] = createSignal<Session[] | null>(null);
  const [isResolvingSubagents, setIsResolvingSubagents] = createSignal(false);
  const [nativeSearchResults, setNativeSearchResults] = createSignal<Session[] | null>(null);
  const [isSearchingAllSessions, setIsSearchingAllSessions] = createSignal(false);
  const [showAllModelDetails, setShowAllModelDetails] = createSignal(false);
  const [frozenSessionOrder, setFrozenSessionOrder] = createSignal<string[] | null>(null);
  const [draggedPinnedSessionId, setDraggedPinnedSessionId] = createSignal<string | null>(null);
  const [dragOverPinnedSessionId, setDragOverPinnedSessionId] = createSignal<string | null>(null);
  const [hasScrollableContent, setHasScrollableContent] = createSignal(false);
  let containerRef: HTMLDivElement | undefined;
  let searchInputRef: HTMLInputElement | undefined;
  let hasPointerInteraction = false;

  const handleAltDown = (event: KeyboardEvent) => {
    if (event.key === 'Alt') setShowAllModelDetails(true);
  };
  const hideAllModelDetails = () => setShowAllModelDetails(false);
  const handleAltUp = (event: KeyboardEvent) => {
    if (event.key === 'Alt') hideAllModelDetails();
  };
  window.addEventListener('keydown', handleAltDown);
  window.addEventListener('keyup', handleAltUp);
  window.addEventListener('blur', hideAllModelDetails);
  onCleanup(() => {
    window.removeEventListener('keydown', handleAltDown);
    window.removeEventListener('keyup', handleAltUp);
    window.removeEventListener('blur', hideAllModelDetails);
  });

  const sessionActions = createSessionActionsState({
    onOpen: () => {
      setFocusedIndex(-1);
      setFrozenSessionOrder(visibleSessions().map((session) => session.id));
    },
    onClose: () => {
      setFrozenSessionOrder(null);
    },
  });

  createEffect(worktreeMenu, (menu) => {
    if (!menu) return;
    const closeOutside = (event: Event) => {
      if (event.target instanceof Node && worktreeMenuRef?.contains(event.target)) return;
      setWorktreeMenu(null);
    };
    window.addEventListener('pointerdown', closeOutside, true);
    window.addEventListener('contextmenu', closeOutside, true);
    window.addEventListener('focusin', closeOutside);
    queueMicrotask(() => {
      if (!worktreeMenuRef) return;
      clampPopupToViewport(worktreeMenuRef);
      worktreeMenuRef.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    });
    return () => {
      window.removeEventListener('pointerdown', closeOutside, true);
      window.removeEventListener('contextmenu', closeOutside, true);
      window.removeEventListener('focusin', closeOutside);
    };
  });

  const trimmedSearchQuery = createMemo(() => searchQuery().trim());
  const shouldShowSearch = createMemo(() => !props.subagentParentId && !props.sessionFilter);
  const sessionHistoryDirectory = createMemo(() => {
    const selectedFolder = folderFilter();
    if (selectedFolder) return selectedFolder;
    if ((state.editorContext.workspaceFolders?.length ?? 0) > 1) return null;
    return (
      state.editorContext.workspacePath ?? state.editorContext.workspaceFolders?.[0]?.path ?? null
    );
  });
  const sessionDirectoryFolders = createMemo<WorkspaceFolderContext[]>(() => {
    const folders = new Map<string, WorkspaceFolderContext>();
    for (const session of state.sessions) {
      if (folders.has(session.directory)) continue;
      folders.set(session.directory, {
        name: getDirectoryName(session.directory),
        path: session.directory,
      });
    }
    return [...folders.values()];
  });
  const worktreeGrouped = createMemo(() => sessionHistoryScope() === 'project');
  const worktreeExpansionKey = createMemo(() => {
    const directory = normalizeWorkspaceIdentity(sessionHistoryDirectory());
    if (directory) return `${STORAGE_KEYS.expandedWorktreeGroups}:${directory}`;
    const roots = (state.editorContext.workspaceFolders ?? []).map((folder) =>
      normalizeWorkspaceIdentity(folder.path)
    );
    return `${STORAGE_KEYS.expandedWorktreeGroups}:${JSON.stringify(roots.toSorted())}`;
  });
  const [expandedWorktreeGroups, setExpandedWorktreeGroups] = createSignal<ReadonlySet<string>>(
    () => new Set(worktreeGrouped() ? readStoredStringArray(worktreeExpansionKey()) : [])
  );
  const [worktreeGroupsShowingAll, setWorktreeGroupsShowingAll] = createSignal<ReadonlySet<string>>(
    new Set()
  );
  const isWorktreeGroupExpanded = (group: WorktreeSessionGroup) =>
    expandedWorktreeGroups().has(group.key);
  const arrangeWorktreeRows = (
    sessions: readonly Session[],
    emptyWorktreeDirectories: readonly string[] = []
  ) => {
    const mainDirectory = sessionHistoryDirectory() ?? state.editorContext.workspacePath ?? null;
    const pinnedIds = new Set(state.pinnedSessionIds);
    const pinnedSessions: Session[] = [];
    const groups = new Map<string, WorktreeSessionGroup>();
    for (const session of sessions) {
      if (pinnedIds.has(session.id)) {
        pinnedSessions.push(session);
        continue;
      }
      const key = normalizeWorkspaceIdentity(session.directory) ?? session.directory;
      const existing = groups.get(key);
      if (existing) {
        existing.sessions.push(session);
        if (session.isGitWorktree) existing.isWorktree = true;
        continue;
      }
      groups.set(key, {
        key,
        directory: session.directory,
        isWorktree: session.isGitWorktree === true,
        isMain: isSameWorkspacePath(session.directory, mainDirectory),
        sessions: [session],
      });
    }
    for (const directory of emptyWorktreeDirectories) {
      const key = normalizeWorkspaceIdentity(directory) ?? directory;
      groups.set(key, {
        key,
        directory,
        isWorktree: true,
        isMain: false,
        sessions: [],
      });
    }
    const orderedGroups = [...groups.values()].toSorted((left, right) => {
      if (left.isMain !== right.isMain) return left.isMain ? -1 : 1;
      const leftUpdated = Math.max(...left.sessions.map((session) => session.time.updated));
      const rightUpdated = Math.max(...right.sessions.map((session) => session.time.updated));
      if (leftUpdated !== rightUpdated) return rightUpdated - leftUpdated;
      return left.directory.localeCompare(right.directory);
    });
    const rows: SessionListRowData[] = pinnedSessions.map((session) => ({
      kind: 'session',
      key: session.id,
      session,
    }));
    const visibleSessions = [...pinnedSessions];
    const showingAll = worktreeGroupsShowingAll();
    for (const group of orderedGroups) {
      rows.push({ kind: 'worktree', key: `worktree:${group.key}`, group });
      if (!isWorktreeGroupExpanded(group)) continue;
      // Bulk actions must only target rows the user can see, so selection mode shows them all.
      const shown =
        selecting() || showingAll.has(group.key)
          ? group.sessions
          : group.sessions.slice(0, WORKTREE_GROUP_LIMIT);
      for (const session of shown) {
        rows.push({ kind: 'session', key: session.id, session });
        visibleSessions.push(session);
      }
      if (shown.length < group.sessions.length) {
        rows.push({
          kind: 'worktree-more',
          key: `worktree-more:${group.key}`,
          group,
          hiddenCount: group.sessions.length - shown.length,
        });
      }
    }
    return { rows, visibleSessions };
  };
  const toggleWorktreeGroup = (group: WorktreeSessionGroup) => {
    setWorktreeGroupsShowingAll(
      (current) => new Set([...current].filter((key) => key !== group.key))
    );
    setExpandedWorktreeGroups((current) => {
      const next = new Set(current);
      if (next.has(group.key)) next.delete(group.key);
      else next.add(group.key);
      writeStored(worktreeExpansionKey(), next.size ? [...next] : null);
      return next;
    });
  };
  const arrangeSection = (sessions: Session[]) =>
    worktreeGrouped() ? arrangeWorktreeRows(sessions).visibleSessions : sessions;
  const getSessionFolderLabel = (session: Session): string | null => {
    if (session.isGitWorktree)
      return (
        getWorkspaceCompactLabel(session.directory, state.editorContext.workspaceFolders ?? []) ??
        getDirectoryName(session.directory)
      );
    if (
      session.transfer &&
      !isSameWorkspacePath(session.directory, session.transfer.originDirectory)
    )
      return `Moved to ${getWorkspaceCompactLabel(session.directory, state.editorContext.workspaceFolders ?? []) ?? getDirectoryName(session.directory)}`;
    const currentDirectory = sessionHistoryDirectory();
    const showWorkspaceFolder =
      !folderFilter() && (state.editorContext.workspaceFolders?.length ?? 0) > 1;
    const showScopedFolder =
      sessionHistoryScope() !== 'directory' &&
      Boolean(currentDirectory) &&
      !isSameWorkspacePath(session.directory, currentDirectory);
    if (!showWorkspaceFolder && !showScopedFolder) return null;
    if (session.workspaceScope === 'workspace') return 'Workspace';
    return (
      getWorkspaceCompactLabel(session.directory, state.editorContext.workspaceFolders ?? []) ??
      getWorkspaceCompactLabel(session.directory, sessionDirectoryFolders()) ??
      getDirectoryName(session.directory)
    );
  };

  let resolutionRequestKey = 0;
  let resolutionRequestActive = false;
  let resolutionAbortController: AbortController | undefined;
  createEffect(
    () => Boolean(props.subagentParentId),
    (resolutionActive) => {
      if (!resolutionActive) {
        resolutionRequestActive = false;
        resolutionAbortController?.abort();
        resolutionAbortController = undefined;
        resolutionRequestKey += 1;
        setAllSessionsForSubagent(null);
        setIsResolvingSubagents(false);
        return;
      }
      if (resolutionRequestActive) return;

      resolutionRequestActive = true;
      const requestKey = ++resolutionRequestKey;
      const controller = new AbortController();
      resolutionAbortController = controller;
      setIsResolvingSubagents(true);
      void (async () => {
        let limit = SESSION_PAGE_SIZE;
        while (true) {
          if (requestKey !== resolutionRequestKey) return;
          const page = await listCompleteSessionPage({ limit, signal: controller.signal });
          if (requestKey !== resolutionRequestKey) return;
          setAllSessionsForSubagent(page.items);
          if (!page.hasMore) return;

          const nextLimit = Math.min(limit * 2, MAX_SESSION_LIST_LIMIT);
          if (nextLimit === limit) throw new Error('Session lookup exceeded the supported limit');
          limit = nextLimit;
        }
      })()
        .catch((error) => {
          if (requestKey !== resolutionRequestKey || controller.signal.aborted) return;
          setError(error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          if (requestKey === resolutionRequestKey) {
            resolutionAbortController = undefined;
            setIsResolvingSubagents(false);
          }
        });
    }
  );

  let searchRequestKey = 0;
  let searchAbortController: AbortController | undefined;
  let searchDebounceTimer: ReturnType<typeof setTimeout> | undefined;
  const [searchGeneration, setSearchGeneration] = createSignal(0);
  const [nextSearch, setNextSearch] = createSignal<{ continuation: number; hasMore: boolean }>();
  const wildcardDirectory = createMemo(() =>
    trimmedSearchQuery() === '*' && sessionHistoryScope() !== 'directory'
      ? sessionHistoryDirectory()
      : null
  );
  onCleanup(
    onMessage((message) => {
      if (message.type === 'session/transferred' || message.type === 'session/catalog-invalidated')
        setSearchGeneration((value) => value + 1);
    })
  );
  const searchPage = async (
    query: string,
    directory: string | undefined,
    continuation?: number
  ) => {
    const requestKey = searchRequestKey;
    const controller = new AbortController();
    searchAbortController = controller;
    setIsSearchingAllSessions(true);
    try {
      const page = await listCompleteSessionPage({
        limit: SESSION_SEARCH_LIMIT,
        search: query,
        roots: true,
        directory,
        continuation,
        signal: controller.signal,
      });
      if (requestKey !== searchRequestKey || controller.signal.aborted) return;
      setNativeSearchResults((previous) => {
        if (!previous || continuation === undefined) return page.items;
        const merged = new Map(previous.map((item) => [item.id, item]));
        for (const item of page.items) merged.set(item.id, item);
        return [...merged.values()];
      });
      setNextSearch(
        page.continuation === undefined
          ? undefined
          : {
              continuation: page.continuation,
              hasMore: page.hasMore,
            }
      );
    } catch (error) {
      if (requestKey !== searchRequestKey || controller.signal.aborted) return;
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      if (requestKey === searchRequestKey) setIsSearchingAllSessions(false);
    }
  };
  createEffect(
    () => ({
      query: trimmedSearchQuery(),
      showSearch: shouldShowSearch(),
      directory: wildcardDirectory() ?? folderFilter() ?? undefined,
      generation: wildcardDirectory() && searchGeneration(),
      scope: wildcardDirectory() && sessionHistoryScope(),
      trash: wildcardDirectory() && state.recycleBinEntries?.length,
    }),
    ({ query, showSearch, directory }) => {
      if (searchDebounceTimer !== undefined) clearTimeout(searchDebounceTimer);
      searchDebounceTimer = undefined;
      searchAbortController?.abort();
      searchAbortController = undefined;
      searchRequestKey += 1;
      setNativeSearchResults(null);
      setNextSearch(undefined);
      if (!showSearch || !query) {
        setIsSearchingAllSessions(false);
        return;
      }

      setIsSearchingAllSessions(true);
      searchDebounceTimer = setTimeout(() => {
        searchDebounceTimer = undefined;
        void searchPage(query, directory);
      }, SESSION_SEARCH_DEBOUNCE_MS);
    }
  );
  onCleanup(() => {
    resolutionRequestKey += 1;
    resolutionAbortController?.abort();
    searchRequestKey += 1;
    if (searchDebounceTimer !== undefined) clearTimeout(searchDebounceTimer);
    searchAbortController?.abort();
  });

  const pendingBackgroundIds = createPendingBackgroundSessionIds(() =>
    props.rawSessionIndicators ? {} : state.sessionStatus
  );
  const indicatorSessions = createRecordSnapshots(() => state.sessions);
  const indicatorReads = mapArray(
    () => state.sessions,
    (session) => createMemo(() => [session.id, readSessionIndicatorState(session.id)] as const),
    { keyed: true }
  );
  const indicatorReadState = createMemo(() => new Map(indicatorReads().map((read) => read())));
  const rawSessionIndicators = createMemo(
    () =>
      props.rawSessionIndicators ??
      deriveSessionIndicators(indicatorSessions(), pendingBackgroundIds(), indicatorReadState())
  );
  const sessionIndicators = createStableSessionIndicators(rawSessionIndicators);
  const isAwaitingUser = (sessionId: string) => {
    const { attentionIds, permissionIds, questionIds } = sessionIndicators();
    return (
      attentionIds.has(sessionId) || permissionIds.has(sessionId) || questionIds.has(sessionId)
    );
  };
  const hasUnreadFailure = (sessionId: string) =>
    sessionIndicators().failedIds.has(sessionId) && isSessionFailureUnread(sessionId);
  /** The distinct marks that the rows of a group show. */
  const getGroupIndicators = (sessions: readonly Session[]): SessionGroupIndicator[] => {
    const indicators = sessionIndicators();
    const todoIds = new Set(state.todoSessionIds);
    const shown = new Set<SessionGroupIndicator>();
    for (const session of sessions) {
      const { id } = session;
      const isPlan = indicators.planReadyIds.has(id);
      const isUnreadCompletion =
        indicators.newlyCompletedIds.has(id) ||
        (isPlan && isSessionUnread(id, getSessionPlanUpdatedAt(id, session.time.updated)));
      const hasPendingInput = isAwaitingUser(id);
      const kind = getSessionStatusIndicatorKind({
        isFailed: hasUnreadFailure(id),
        hasPendingInput,
        isRunning: indicators.runningIds.has(id),
        isCompacting: indicators.compactingIds.has(id),
        isPending: indicators.pendingIds.has(id),
        isPlanReady: isPlan && isUnreadCompletion,
        isCompleted: isUnreadCompletion,
      });
      // A failed row hides its own pending request, but the group must still report the decision.
      if (hasPendingInput) shown.add('attention');
      if (
        kind === 'pending' &&
        findStuckBackgroundReason(getSessionTreeIds(id), state.sessionStatus)
      )
        shown.add('stuck');
      else if (kind) shown.add(kind);
      else if (todoIds.has(id)) shown.add('todo');
    }
    return SESSION_GROUP_INDICATOR_ORDER.filter((indicator) => shown.has(indicator));
  };
  const queuedMessageCounts = createMemo(() => {
    const counts = new Map<string, number>();
    for (const item of state.queuedMessages) {
      counts.set(item.sessionId, (counts.get(item.sessionId) ?? 0) + 1);
    }
    return counts;
  });
  const matchesFolderFilter = (
    session: Pick<Session, 'directory' | 'workspaceScope' | 'projectID' | 'transfer'>
  ) => {
    const selected = folderFilter();
    if (!selected) return true;
    if (session.transfer) return isSameWorkspacePath(session.transfer.originDirectory, selected);
    if (session.workspaceScope === 'workspace') return false;
    if (sessionHistoryScope() === 'descendants')
      return getRelativePathWithinWorkspace(session.directory, selected) !== null;
    if (sessionHistoryScope() === 'project' && historyProjectID())
      return session.projectID === historyProjectID();
    return isSameWorkspacePath(session.directory, selected);
  };
  const recycleBinEntries = createMemo(() =>
    (state.recycleBinEntries || []).filter((entry) => matchesFolderFilter(entry.root))
  );
  const recycleBinSessionIds = createMemo(() => getRecycleBinSessionIds(recycleBinEntries()));
  const recycleBinIdentity = createMemo(() =>
    recycleBinEntries()
      .map((entry) => `${entry.rootID}:${entry.deletedAt}`)
      .join(' ')
  );
  const isVisibleSession = (session: Session) => {
    if (isSessionTransferHidden(session, sessionHistoryDirectory())) return false;
    // After a failed reload the bin can still list chats that were restored. The loaded sessions
    // never include binned ones.
    if (!state.recycleBinLoadError && recycleBinSessionIds().has(session.id)) return false;
    return !shouldHideEmptySessionFromList(session, {
      isQueued: (sessionId) => queuedMessageCounts().has(sessionId),
      isAwaitingInput: isSessionAwaitingInput,
      isRunning: (sessionId) => sessionIndicators().runningIds.has(sessionId),
      needsAttention: (sessionId) => sessionIndicators().attentionIds.has(sessionId),
      isFailed: (sessionId) => sessionIndicators().failedIds.has(sessionId),
      isPlanReady: (item) => sessionIndicators().planReadyIds.has(item.id),
      preserve: Boolean(session.transfer) || ralphStore.isRalphSession(session.id),
      statusType: state.sessionStatus[session.id]?.type,
    });
  };
  const visibleSessionsForList = createMemo(() =>
    state.sessions.filter((session) => isVisibleSession(session) && matchesFolderFilter(session))
  );
  const emptyWorktrees = createMemo(() => {
    // After a failed load, missing rows do not mean that a worktree is empty.
    if (!worktreeGrouped() || !sessionHistoryDirectory() || state.sessionsLoadError) return [];
    const primary = visibleSessionsForList().filter(isPrimarySession);
    return historyWorktrees().filter(
      (directory) =>
        !primary.some(
          (session) => getRelativePathWithinWorkspace(session.directory, directory) !== null
        )
    );
  });
  createEffect(
    () =>
      props.onPrimarySessionsCountChange
        ? {
            notify: props.onPrimarySessionsCountChange,
            count: visibleSessionsForList().filter(isPrimarySession).length,
          }
        : null,
    (result) => {
      result?.notify(result.count);
    }
  );
  const groupedSessions = createMemo(() =>
    groupSessions(
      visibleSessionsForList(),
      (sessionId) => sessionIndicators().runningIds.has(sessionId),
      (sessionId) => sessionIndicators().attentionIds.has(sessionId),
      (sessionId) => sessionIndicators().failedIds.has(sessionId),
      (session) => sessionIndicators().planReadyIds.has(session.id),
      (session) => sessionIndicators().newlyCompletedIds.has(session.id),
      ageNow(),
      (sessionId) => state.pinnedSessionIds.includes(sessionId),
      state.pinnedSessionIds
    )
  );
  const olderSessions = () => groupedSessions().overflowOther;
  const archivedSessions = () => groupedSessions().archived;
  const recentSessions = createMemo(() => getRecentSessions(groupedSessions()));
  const resolvedSubagentSessions = createMemo(() => {
    const resolvedSessions = allSessionsForSubagent();
    if (!resolvedSessions) return visibleSessionsForList();

    const mergedSessions = new Map(resolvedSessions.map((session) => [session.id, session]));
    for (const session of state.sessions) mergedSessions.set(session.id, session);
    return [...mergedSessions.values()].filter(
      (session) => isVisibleSession(session) && matchesFolderFilter(session)
    );
  });
  const subagentSessions = createMemo(() =>
    getSubagentSessionsForParent(resolvedSubagentSessions(), props.subagentParentId ?? null)
  );
  const arrangedSubagentSessions = createMemo(() =>
    arrangeSubagentSessions(subagentSessions(), subagentListView(), ageNow())
  );
  // The header offers the tree/flat toggle only when some sub-agent has its own sub-agents.
  const hasNestedSubagentSessions = createMemo(() => {
    const parentId = props.subagentParentId;
    const sessions = subagentSessions();
    const ids = new Set(sessions.map((session) => session.id));
    return sessions.some(
      (session) => !!session.parentID && session.parentID !== parentId && ids.has(session.parentID)
    );
  });
  createEffect(
    () => (hasNestedSubagentSessions() ? (props.subagentParentId ?? null) : null),
    (parentId) => (parentId ? reportNestedSubagents(parentId) : undefined)
  );
  const NO_TREE_GUIDES: SessionTreeGuide[] = [];
  const getTreeGuides = (sessionId: string) =>
    props.subagentParentId
      ? (arrangedSubagentSessions().guides.get(sessionId) ?? NO_TREE_GUIDES)
      : NO_TREE_GUIDES;
  const searchResultSessions = createMemo(() => {
    const results = nativeSearchResults();
    if (!results) return [];
    const loadedSessions = new Map(state.sessions.map((session) => [session.id, session]));
    return results
      .map((session) => loadedSessions.get(session.id) ?? session)
      .filter(
        (session) =>
          isVisibleSession(session) && (wildcardDirectory() || matchesFolderFilter(session))
      );
  });
  const filteredSessions = createMemo(() =>
    props.sessionFilter
      ? getPrimarySessionsForFilter(
          recentSessions(),
          props.sessionFilter,
          (sessionId) => sessionIndicators().runningIds.has(sessionId),
          (sessionId) => sessionIndicators().attentionIds.has(sessionId),
          (sessionId) => sessionIndicators().failedIds.has(sessionId),
          (session) => sessionIndicators().planReadyIds.has(session.id),
          (session) => sessionIndicators().newlyCompletedIds.has(session.id),
          (sessionId) => sessionIndicators().pendingIds.has(sessionId)
        )
      : []
  );
  createEffect(
    () => {
      const filter = props.sessionFilter;
      const unreadSessions = props.subagentParentId
        ? []
        : filteredSessions().filter((session) => {
            switch (filter) {
              case 'completed':
                return isSessionCompletedResponseUnread(session.id);
              case 'plan-ready':
                return isSessionUnread(
                  session.id,
                  getSessionPlanUpdatedAt(session.id, session.time.updated)
                );
              case 'failed':
                return isSessionFailureUnread(session.id);
              default:
                return false;
            }
          });
      return unreadSessions;
    },
    (unreadSessions) => {
      props.onMarkAllReadChange?.(
        unreadSessions.length >= 2
          ? () => {
              (() => {
                for (const session of unreadSessions) {
                  markSessionSeen(
                    session.id,
                    Math.max(
                      Date.now(),
                      session.time.updated,
                      state.completedSessionResponses[session.id] ?? 0,
                      getSessionTreeFailedUpdated(session.id) ?? getSessionTreeUpdated(session.id)
                    )
                  );
                }
              })();
            }
          : null
      );
    }
  );
  const surfacedSessions = createMemo(() => sortSessionsForDisplay(recentSessions(), ageNow()));
  const availableGroupedSections = createMemo(() => {
    const sections: SessionListGroupedSection[] = [];
    if (surfacedSessions().length > 0 || emptyWorktrees().length > 0) sections.push('recent');
    if (olderSessions().length > 0 || state.sessionsHasMore) sections.push('older');
    if (archivedSessions().length > 0) sections.push('archive');
    if (recycleBinEntries().length > 0) sections.push('recycle-bin');
    return sections;
  });
  const expandedGroupedSection = createMemo<SessionListGroupedSection | null>(() => {
    const sections = availableGroupedSections();
    const active = activeGroupedSection();
    if (active === 'collapsed') return null;
    if (active && sections.includes(active)) return active;
    // Empty worktrees alone do not take the default view from older sessions.
    if (surfacedSessions().length === 0 && sections.includes('older')) return 'older';
    return sections[0] ?? null;
  });
  const isDefaultGroupedView = createMemo(
    () => !props.sessionFilter && !props.subagentParentId && !trimmedSearchQuery()
  );
  const hasSecondaryGroupedSection = createMemo(
    () =>
      isDefaultGroupedView() && availableGroupedSections().some((section) => section !== 'recent')
  );
  const shouldPreloadHistory = createMemo(
    () =>
      isDefaultGroupedView() &&
      expandedGroupedSection() !== 'archive' &&
      olderSessions().length + archivedSessions().length < SESSION_HISTORY_PRELOAD_TARGET &&
      state.sessionsHasMore &&
      !state.sessionsLoadingMore &&
      !state.sessionsPaginationError
  );
  createEffect(shouldPreloadHistory, (shouldPreload) => {
    if (shouldPreload) void loadMoreSessions();
  });
  const [archiveComplete, setArchiveComplete] = createSignal(false);
  const [archiveLoading, setArchiveLoading] = createSignal(false);
  const [archiveError, setArchiveError] = createSignal<string | null>(null);
  let archiveLimit = 0;
  let archiveRequest: AbortController | undefined;
  const cancelArchiveRequest = () => {
    archiveRequest?.abort();
    archiveRequest = undefined;
    setArchiveLoading(false);
    setArchiveError(null);
  };
  createEffect(
    // Editor selections also replace editorContext. Only a change of catalog
    // should discard a finished page or abort an in-flight archive request.
    () =>
      JSON.stringify([
        folderFilter(),
        sessionHistoryScope(),
        state.editorContext.workspacePath,
        state.editorContext.workspaceDirectory,
        state.editorContext.workspaceFolders?.map((folder) => folder.path),
        state.sessionsHasMore,
      ]),
    () => {
      cancelArchiveRequest();
      archiveLimit = 0;
      setArchiveComplete(false);
    }
  );
  createEffect(
    () =>
      isDefaultGroupedView() &&
      (archivedSessions().length === 0 || expandedGroupedSection() === 'archive'),
    (needed) => {
      if (!needed) cancelArchiveRequest();
    }
  );
  onCleanup(() => archiveRequest?.abort());
  const loadMoreArchivedSessions = async () => {
    if (archiveRequest || archiveComplete() || !state.sessionsHasMore) return;
    const controller = new AbortController();
    archiveRequest = controller;
    setArchiveLoading(true);
    setArchiveError(null);
    const loaded = Math.max(archiveLimit, archivedSessions().length);
    const limit = loaded === 0 ? 1 : Math.min(loaded + SESSION_PAGE_SIZE, MAX_SESSION_LIST_LIMIT);
    // A local unarchive or deletion during the request must win over this page.
    const known = new Set(state.sessions.map((session) => session.id));
    try {
      const page = await listCompleteSessionPage({
        limit,
        roots: true,
        archivedOnly: true,
        directory: folderFilter() ?? undefined,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      for (const session of state.sessions) known.add(session.id);
      const additions = page.items.filter(
        (session) => !session.parentID && isNumber(session.time.archived) && !known.has(session.id)
      );
      // Archive actions need canonical session rows, but this filtered result
      // cannot replace the catalog or advance its Older pagination window.
      if (additions.length) {
        hydrateSessionSelectedAgents(
          Object.fromEntries(
            additions.flatMap(({ id, agent }) => (agent ? [[id, agent] as const] : []))
          )
        );
        sessionStore.setSessions([...state.sessions, ...additions]);
      }
      archiveLimit = limit;
      setArchiveComplete(!page.hasMore || limit === MAX_SESSION_LIST_LIMIT);
    } catch (error) {
      if (!controller.signal.aborted)
        setArchiveError(
          error instanceof Error ? error.message : 'Failed to load archived sessions'
        );
    } finally {
      if (archiveRequest === controller) {
        archiveRequest = undefined;
        setArchiveLoading(false);
      }
    }
  };
  // The ordinary history window can end before the first archived root. Once
  // preloading settles, look for one without advancing the Older window.
  createEffect(
    () =>
      isDefaultGroupedView() &&
      state.sessionsHasMore &&
      !state.sessionsLoadingMore &&
      !shouldPreloadHistory() &&
      archivedSessions().length === 0 &&
      !archiveComplete() &&
      !archiveLoading() &&
      !archiveError(),
    (checkArchive) => {
      if (checkArchive) void untrack(loadMoreArchivedSessions);
    }
  );
  const directSessions = createMemo(() => {
    if (props.subagentParentId) return arrangedSubagentSessions().sessions;
    if (props.sessionFilter) return filteredSessions();
    return [];
  });
  const baseVisibleSessions = createMemo(() => {
    if (props.subagentParentId || props.sessionFilter) return directSessions();

    switch (expandedGroupedSection()) {
      case 'recent':
        return arrangeSection(surfacedSessions());
      case 'older':
        return arrangeSection(olderSessions());
      case 'archive':
        return arrangeSection(archivedSessions());
      case 'recycle-bin':
        return [];
      default:
        return [];
    }
  });
  const visibleSessions = createMemo(() => {
    if (shouldShowSearch() && trimmedSearchQuery()) return searchResultSessions();
    return baseVisibleSessions();
  });
  const selectionSection = () => (isDefaultGroupedView() ? expandedGroupedSection() : 'recent');
  const canSelect = (session: Session) =>
    session.transfer?.available !== false && !sessionIndicators().runningIds.has(session.id);
  // Use the whole loaded section, including rows outside the virtual window.
  const selectionCandidates = createMemo(() => {
    const sessions =
      selectionSection() === 'recycle-bin'
        ? recycleBinEntries().map((entry) => entry.root)
        : visibleSessions();
    return new Set(sessions.filter(canSelect).map((session) => session.id));
  });
  const automaticIds = createMemo(() => {
    const pinned = new Set(state.pinnedSessionIds);
    return [...selectionCandidates()].filter((id) => !pinned.has(id));
  });
  const allSelected = () => {
    const selected = selectedIds();
    return !!selected?.size && automaticIds().every((id) => selected.has(id));
  };
  const focusList = () => containerRef?.focus({ preventScroll: true });
  const exitSelection = () => {
    setSelectedIds(null);
    queueMicrotask(() => {
      if (!disposed)
        (shouldShowSearch() ? searchInputRef : containerRef)?.focus({ preventScroll: true });
    });
  };
  const canApplySessionListAction = (
    action: SessionListAction,
    id: string,
    fromSelection = false
  ) => {
    if (disposed) return false;
    if (fromSelection) return !!selectedIds()?.has(id) && selectionCandidates().has(id);
    if (action === 'restore') return recycleBinEntries().some((entry) => entry.rootID === id);
    const session = state.sessions.find((item) => item.id === id);
    return (
      !!session &&
      canSelect(session) &&
      isNumber(session.time.archived) === (action === 'unarchive')
    );
  };
  const runAction = async (action: SessionListAction, ids: string[], undoing = false) => {
    if (actionPending() || !ids.length) return;
    const fromSelection = selecting();
    setNotice(null);
    setConfirmingDelete(false);
    if (fromSelection) focusList();
    setActionPending(true);
    try {
      const completed = await applySessionListAction(action, ids, (id) =>
        canApplySessionListAction(action, id, fromSelection)
      );
      if (disposed || !completed) return;
      if (fromSelection) exitSelection();
      // Removing the last archive row resets the section. Undo should reveal
      // that row again unless the user has since picked a different section.
      if (undoing && action === 'archive' && isDefaultGroupedView() && !activeGroupedSection()) {
        setActiveGroupedSection('archive');
      }
      const inverse =
        action === 'archive'
          ? 'unarchive'
          : action === 'unarchive'
            ? 'archive'
            : action === 'delete'
              ? 'restore'
              : undefined;
      setNotice({
        message: `${ids.length} session${ids.length === 1 ? '' : 's'} ${actionResults[action]}`,
        undo: inverse && !undoing ? () => void runAction(inverse, ids, true) : undefined,
      });
    } catch (error) {
      if (!disposed) setError(error instanceof Error ? error.message : 'Failed to update sessions');
    } finally {
      if (!disposed) setActionPending(false);
    }
  };
  const runSelected = (action: SessionListAction) => {
    const ids = selectedIds();
    if (ids?.size) void runAction(action, [...ids.keys()]);
  };
  const actionableGroupSessionIds = (group: WorktreeSessionGroup) =>
    state.sessions
      .filter(
        (session) =>
          (normalizeWorkspaceIdentity(session.directory) ?? session.directory) === group.key &&
          !session.parentID &&
          !isNumber(session.time.archived) &&
          canSelect(session)
      )
      .map((session) => session.id);
  const isWorktreeRunning = (group: WorktreeSessionGroup) =>
    state.sessions.some(
      (session) =>
        (normalizeWorkspaceIdentity(session.directory) ?? session.directory) === group.key &&
        sessionIndicators().runningIds.has(session.id)
    );
  // The main group holds the workspace's own sessions, so it never offers bulk actions.
  const canArchiveGroup = (group: WorktreeSessionGroup) =>
    !group.isMain && actionableGroupSessionIds(group).length > 0;
  // V1 servers force-remove worktrees and delete their branches, so removal is V2-only.
  const canRemoveWorktree = (group: WorktreeSessionGroup) =>
    group.isWorktree &&
    !group.isMain &&
    group.sessions.length > 0 &&
    state.serverStatus.state === 'running' &&
    state.serverStatus.apiVersion === 2;
  const deleteWorktreeGroup = async (group: WorktreeSessionGroup) => {
    if (actionPending() || !canRemoveWorktree(group) || isWorktreeRunning(group)) return;
    const ids = actionableGroupSessionIds(group);
    setNotice(null);
    setActionPending(true);
    try {
      if (ids.length) {
        const archived = await applySessionListAction('archive', ids, (id) =>
          canApplySessionListAction('archive', id)
        );
        if (disposed || !archived) return;
      }
      const deleted = await deleteSessionWorktree(group.sessions[0]!.id, group.directory);
      if (disposed) return;
      if (!deleted) {
        if (ids.length)
          await applySessionListAction('unarchive', ids, (id) =>
            canApplySessionListAction('unarchive', id)
          ).catch(() => false);
        return;
      }
      setNotice({
        message: ids.length
          ? `Worktree removed, ${ids.length} session${ids.length === 1 ? '' : 's'} archived`
          : 'Worktree removed',
      });
    } catch (error) {
      if (!disposed) setError(error instanceof Error ? error.message : 'Failed to remove worktree');
    } finally {
      if (!disposed) setActionPending(false);
    }
  };
  const rowSelection = (id: string): SessionRowSelection | undefined => {
    const selected = selectedIds();
    if (!selected) return undefined;
    if (!selectionCandidates().has(id)) return 'excluded';
    return selected.has(id) ? 'selected' : 'unselected';
  };
  const toggleSelection = (id: string) => {
    if (actionPending() || !selectionCandidates().has(id)) return;
    if (!containerRef?.contains(document.activeElement)) focusList();
    setSelectedIds((current) => {
      if (!current) return null;
      const next = new Map(current);
      if (!next.delete(id)) next.set(id, 'manual');
      return next;
    });
  };
  createEffect(
    () => [selectedIds(), selectionSection() === 'recycle-bin' ? recycleBinIdentity() : ''],
    () => {
      setConfirmingDelete(false);
    }
  );
  createEffect(
    () => [
      expandedGroupedSection(),
      folderFilter(),
      sessionHistoryScope(),
      props.sessionFilter,
      props.subagentParentId,
    ],
    () => {
      setSelectedIds(null);
    },
    { defer: true }
  );
  createEffect(
    () =>
      selecting() && !inputText() && !searchQuery()
        ? { candidates: selectionCandidates(), automatic: new Set(automaticIds()) }
        : null,
    (scope) => {
      // Only an explicit click can include a pinned session.
      setSelectedIds((current) => {
        if (!current || !scope?.candidates.size) return null;
        const retained = new Map(
          [...current].filter(([id, source]) =>
            source === 'manual' ? scope.candidates.has(id) : scope.automatic.has(id)
          )
        );
        return retained.size === current.size ? current : retained;
      });
    }
  );
  const activeNow = useSecondClock(
    () =>
      visible() &&
      visibleSessions().some((session) => sessionIndicators().runningIds.has(session.id))
  );

  const startPinnedSessionDrag = (event: DragEvent, sessionId: string) => {
    if (!event.dataTransfer) return;
    event.stopPropagation();
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(PINNED_SESSION_DRAG_TYPE, sessionId);
    const handle = event.currentTarget;
    if (!(handle instanceof HTMLElement)) return;
    const row = handle.closest<HTMLElement>('.session-item');
    if (row) setHostDragImage(event.dataTransfer, row, 12, row.offsetHeight / 2);
    setDraggedPinnedSessionId(sessionId);
  };

  const dragOverPinnedSession = (event: DragEvent, targetSessionId: string) => {
    const sourceSessionId =
      draggedPinnedSessionId() || event.dataTransfer?.getData(PINNED_SESSION_DRAG_TYPE);
    if (!sourceSessionId || sourceSessionId === targetSessionId) return;
    if (!state.pinnedSessionIds.includes(targetSessionId)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    setDragOverPinnedSessionId(targetSessionId);
  };

  const dropPinnedSession = (event: DragEvent, targetSessionId: string) => {
    const sourceSessionId =
      draggedPinnedSessionId() || event.dataTransfer?.getData(PINNED_SESSION_DRAG_TYPE);
    if (!sourceSessionId) return;
    event.preventDefault();
    event.stopPropagation();
    setDraggedPinnedSessionId(null);
    setDragOverPinnedSessionId(null);
    void reorderPinnedSession(sourceSessionId, targetSessionId);
  };

  createEffect(
    () => new Set(visibleSessions().map((session) => session.id)),
    (ids) => updateRelevantDiffSummarySessions(diffSummaryOwner, ids)
  );
  onCleanup(() => updateRelevantDiffSummarySessions(diffSummaryOwner, null));

  createEffect(
    () => [props.sessionFilter, props.subagentParentId],
    () => {
      setActiveGroupedSection(null);
      setSearchQuery('');
      setFocusedIndex(-1);
    }
  );

  createEffect(folderFilter, () => {
    setActiveGroupedSection(null);
    setFocusedIndex(-1);
  });

  createEffect(
    () => {
      const selected = folderFilter();
      return (
        selected &&
        !(state.editorContext.workspaceFolders ?? []).some((folder) =>
          isSameWorkspacePath(folder.path, selected)
        )
      );
    },
    (missing) => {
      if (missing) setFolderFilter(null);
    }
  );

  createEffect(
    () => {
      const activeSection = activeGroupedSection();
      return (
        activeSection &&
        activeSection !== 'collapsed' &&
        !availableGroupedSections().includes(activeSection)
      );
    },
    (missing) => {
      if (missing) setActiveGroupedSection(null);
    }
  );

  createEffect(
    () => {
      const sessionId = sessionActions.sessionId();
      return sessionId && !state.sessions.some((session) => session.id === sessionId);
    },
    (missing) => {
      if (missing) sessionActions.close();
    }
  );

  let focusableIds: string[] = [];
  createEffect(
    () => visibleSessions().map((session) => session.id),
    (ids) => {
      const previousIds = focusableIds;
      focusableIds = ids;
      setFocusedIndex((current) => {
        if (current < 0) return current;
        // Follow the session when rows move. If it left the list, stay at the same position.
        const moved = ids.indexOf(previousIds[current] ?? '');
        return moved >= 0 ? moved : Math.min(current, ids.length - 1);
      });
    }
  );
  createEffect(
    () => [expandedGroupedSection(), folderFilter()],
    () => {
      setWorktreeGroupsShowingAll(new Set<string>());
    },
    { defer: true }
  );

  const toggleGroupedSection = (section: SessionListGroupedSection) => {
    setActiveGroupedSection(expandedGroupedSection() === section ? 'collapsed' : section);
  };

  const renderSessionItems = (
    sessions: () => typeof state.sessions,
    indexOffset = 0,
    separatePinnedSessions = false,
    reorderPinnedSessions = false,
    grouped = false,
    emptyWorktreeGroups: () => readonly string[] = () => []
  ) => {
    const orderedSessions = createMemo(() => {
      const items = sessions();
      const frozenOrder = frozenSessionOrder();
      if (!frozenOrder) return items;
      const positions = new Map(frozenOrder.map((sessionId, index) => [sessionId, index]));
      return items.toSorted((a, b) => {
        const aPosition = positions.get(a.id) ?? Number.MAX_SAFE_INTEGER;
        const bPosition = positions.get(b.id) ?? Number.MAX_SAFE_INTEGER;
        return aPosition - bPosition;
      });
    });
    const rows = createMemo<SessionListRowData[]>(() =>
      grouped
        ? arrangeWorktreeRows(orderedSessions(), emptyWorktreeGroups()).rows
        : orderedSessions().map((session) => ({
            kind: 'session' as const,
            key: session.id,
            session,
          }))
    );
    const rowsByKey = createMemo(() => new Map(rows().map((row) => [row.key, row])));
    const visibleOrderedSessions = createMemo(() =>
      rows().flatMap((row) => (row.kind === 'session' ? [row.session] : []))
    );
    const visiblePinnedSessionIds = createMemo(() =>
      visibleOrderedSessions()
        .filter((item) => state.pinnedSessionIds.includes(item.id))
        .map((item) => item.id)
    );

    return (
      <WindowedSessionItems
        items={rows().map((row) => ({
          key: row.key,
          sessionId: row.kind === 'session' ? row.session.id : undefined,
        }))}
        focusedIndex={focusedIndex() - indexOffset}
        retainedIds={[sessionActions.sessionId(), draggedPinnedSessionId()]}
      >
        {(rowKey, index, observe) => {
          const initial = untrack(() => rowsByKey().get(rowKey));
          if (initial?.kind === 'worktree') {
            return (
              <SessionWorktreeGroupHeader
                rowKey={rowKey}
                observe={observe}
                group={() => {
                  const current = rowsByKey().get(rowKey);
                  return current?.kind === 'worktree' ? current.group : initial.group;
                }}
                collapsed={() => {
                  const current = rowsByKey().get(rowKey);
                  return current?.kind === 'worktree'
                    ? !isWorktreeGroupExpanded(current.group)
                    : false;
                }}
                indicators={() => {
                  const current = rowsByKey().get(rowKey);
                  return current?.kind === 'worktree'
                    ? getGroupIndicators(current.group.sessions)
                    : [];
                }}
                onToggle={() => {
                  const current = rowsByKey().get(rowKey);
                  if (current?.kind === 'worktree') toggleWorktreeGroup(current.group);
                }}
                onNewSession={() => {
                  const current = rowsByKey().get(rowKey);
                  if (current?.kind === 'worktree') {
                    startNewChatDraft(current.group.directory, current.group.isWorktree);
                  }
                }}
                onContextMenu={(event, group) => {
                  event.preventDefault();
                  event.stopPropagation();
                  setWorktreeMenu({ x: event.clientX, y: event.clientY, group });
                }}
              />
            );
          }
          if (initial?.kind === 'worktree-more') {
            const hiddenCount = () => {
              const current = rowsByKey().get(rowKey);
              return current?.kind === 'worktree-more' ? current.hiddenCount : initial.hiddenCount;
            };
            const hiddenSummary = () => {
              const current = rowsByKey().get(rowKey);
              if (current?.kind !== 'worktree-more') return '';
              const hidden = current.group.sessions.slice(-current.hiddenCount);
              const waiting = hidden.filter(({ id }) => isAwaitingUser(id)).length;
              const failed = hidden.filter(({ id }) => hasUnreadFailure(id)).length;
              return [
                waiting ? ` · ${waiting} need${waiting === 1 ? 's' : ''} input` : '',
                failed ? ` · ${failed} failed` : '',
              ].join('');
            };
            return (
              <button
                type="button"
                ref={(element) => observe(element)}
                class="session-worktree-group-more"
                data-session-list-row={rowKey}
                onClick={() => {
                  focusList();
                  setWorktreeGroupsShowingAll((current) => new Set(current).add(initial.group.key));
                }}
              >
                Show {hiddenCount()} more
                {hiddenSummary()}
              </button>
            );
          }
          const sessionId = rowKey;
          const fallbackSession = initial?.kind === 'session' ? initial.session : undefined;
          const session = () => {
            const current = rowsByKey().get(rowKey);
            return current?.kind === 'session' ? current.session : fallbackSession!;
          };
          const diffSummary = createMemo(() => sessionDiffSummaryCache()[sessionId]);
          const canReorderPinned = () =>
            reorderPinnedSessions &&
            !selecting() &&
            state.pinnedSessionIds.includes(sessionId) &&
            visiblePinnedSessionIds().length > 1;
          const startsUnpinnedGroup = () => {
            if (!separatePinnedSessions || index() === 0) return false;
            const previousSession = visibleOrderedSessions()[index() - 1];
            return (
              !state.pinnedSessionIds.includes(sessionId) &&
              !!previousSession &&
              state.pinnedSessionIds.includes(previousSession.id)
            );
          };
          return (
            <SessionListItem
              observe={observe}
              session={session()}
              summaryUpdated={sessionDiffSummaries.getRevision(sessionId)}
              diffSummary={diffSummary()?.stats ?? null}
              isSummaryLoading={
                diffSummary()?.status === 'loading' && diffSummary()?.stats === null
              }
              summaryFailed={diffSummary()?.status === 'error'}
              tokens={
                diffSummary()?.stats?.historyStatsUnavailable
                  ? null
                  : (diffSummary()?.stats?.tokens ?? null)
              }
              durationMs={
                diffSummary()?.stats?.historyStatsUnavailable
                  ? null
                  : (diffSummary()?.stats?.durationMs ?? null)
              }
              activeStartedAt={
                diffSummary()?.stats?.historyStatsUnavailable
                  ? null
                  : (diffSummary()?.stats?.activeStartedAt ?? null)
              }
              itemIndex={() => indexOffset + index()}
              focusedIndex={focusedIndex}
              onButtonFocus={(fromKeyboard) => {
                if (fromKeyboard) pointerSelected = false;
                setFocusedIndex(indexOffset + index());
              }}
              onPointerSelect={() => {
                pointerSelected = true;
                setFocusedIndex(indexOffset + index());
              }}
              onPointerLeave={() => {
                if (pointerSelected && focusedIndex() === indexOffset + index())
                  setFocusedIndex(-1);
              }}
              selection={rowSelection(sessionId)}
              onToggleSelection={toggleSelection}
              onToggleArchive={
                !actionPending() && canSelect(session()) && !trimmedSearchQuery()
                  ? () =>
                      void runAction(isNumber(session().time.archived) ? 'unarchive' : 'archive', [
                        sessionId,
                      ])
                  : undefined
              }
              actions={sessionActions}
              ageNow={ageNow}
              activeNow={activeNow}
              queuedMessageCount={queuedMessageCounts().get(sessionId) ?? 0}
              subagentCount={sessionIndicators().subagentCounts.get(sessionId) || 0}
              treeGuides={getTreeGuides(sessionId)}
              hasPermissionRequest={sessionIndicators().permissionIds.has(sessionId)}
              hasQuestionRequest={sessionIndicators().questionIds.has(sessionId)}
              isRunning={sessionIndicators().runningIds.has(sessionId)}
              isCompacting={sessionIndicators().compactingIds.has(sessionId)}
              isPending={sessionIndicators().pendingIds.has(sessionId)}
              isFailed={sessionIndicators().failedIds.has(sessionId)}
              needsAttention={sessionIndicators().attentionIds.has(sessionId)}
              isNewlyCompleted={sessionIndicators().newlyCompletedIds.has(sessionId)}
              isCompletedPlanSession={sessionIndicators().planReadyIds.has(sessionId)}
              isPinned={state.pinnedSessionIds.includes(sessionId)}
              canReorderPinned={canReorderPinned()}
              isDraggingPinned={draggedPinnedSessionId() === sessionId}
              isDragOverPinned={dragOverPinnedSessionId() === sessionId}
              startsUnpinnedGroup={startsUnpinnedGroup()}
              folderLabel={
                grouped && !state.pinnedSessionIds.includes(sessionId)
                  ? null
                  : getSessionFolderLabel(session())
              }
              onHide={
                session().transfer &&
                !isSameWorkspacePath(session().directory, sessionHistoryDirectory())
                  ? async () => {
                      const directory = sessionHistoryDirectory();
                      const roots = directory
                        ? [directory]
                        : (state.editorContext.workspaceFolders ?? []).map((folder) => folder.path);
                      if (!roots.length) roots.push(session().transfer!.originDirectory);
                      try {
                        const hidden = await client.varro.session.hideTransfer(sessionId, {
                          directory: directory ?? undefined,
                        });
                        if (!hidden) throw new Error('Could not hide the moved session');
                        const hideLink = (item: Session): Session => {
                          if (item.id !== sessionId || !item.transfer) return item;
                          return {
                            ...item,
                            transfer: {
                              ...item.transfer,
                              hidden:
                                item.transfer.hidden ||
                                !roots.some((root) => isSameWorkspacePath(root, item.directory)),
                              hiddenOrigins: [
                                ...new Set([
                                  ...(item.transfer.hiddenOrigins ?? []),
                                  ...roots.filter(
                                    (root) => !isSameWorkspacePath(root, item.directory)
                                  ),
                                ]),
                              ],
                            },
                          };
                        };
                        (() => {
                          setState(storePath('sessions', (items) => items.map(hideLink)));
                          setNativeSearchResults((results) => results?.map(hideLink) ?? null);
                        })();
                        await reloadSessions();
                      } catch (error) {
                        setError(error instanceof Error ? error.message : String(error));
                      }
                    }
                  : undefined
              }
              onTogglePinned={async () => {
                try {
                  const pinnedSessionIds = await client.varro.session.setPinned(
                    sessionId,
                    !state.pinnedSessionIds.includes(sessionId),
                    { directory: session().directory }
                  );
                  setState(storePath('pinnedSessionIds', pinnedSessionIds));
                } catch (error) {
                  setError(error instanceof Error ? error.message : String(error));
                }
              }}
              onPinnedDragStart={(event) => startPinnedSessionDrag(event, sessionId)}
              onPinnedDragEnd={() => {
                setDraggedPinnedSessionId(null);
                setDragOverPinnedSessionId(null);
              }}
              onPinnedDragOver={(event) => dragOverPinnedSession(event, sessionId)}
              onPinnedDragLeave={() => {
                if (dragOverPinnedSessionId() === sessionId) setDragOverPinnedSessionId(null);
              }}
              onPinnedDrop={(event) => dropPinnedSession(event, sessionId)}
              onReorderPinned={(direction) => {
                const pinnedIds = visiblePinnedSessionIds();
                const pinnedIndex = pinnedIds.indexOf(sessionId);
                const targetSessionId = pinnedIds[pinnedIndex + direction];
                if (targetSessionId) void reorderPinnedSession(sessionId, targetSessionId);
              }}
              onOpenSubagents={props.onOpenSubagents}
              onActiveSessionReselect={props.onActiveSessionReselect}
              editorTab={editorTabs().get(sessionId)}
              embedded={props.embedded}
            />
          );
        }}
      </WindowedSessionItems>
    );
  };

  const renderScrollableContent = () => (
    <SessionListScroll onOverflowChange={setHasScrollableContent}>
      {renderSessionItems(visibleSessions)}
    </SessionListScroll>
  );

  const renderGroupedSection = (section: SessionListGroupedSection) => {
    const expanded = () => expandedGroupedSection() === section;

    switch (section) {
      case 'recent':
      case 'older':
      case 'archive': {
        const recent = section === 'recent';
        const archive = section === 'archive';
        const hasMore = () => !recent && state.sessionsHasMore && !(archive && archiveComplete());
        const items = recent
          ? surfacedSessions
          : section === 'older'
            ? olderSessions
            : archivedSessions;
        return (
          <div class={`session-list-section ${expanded() ? 'expanded' : ''}`}>
            <SessionListSectionHeader
              title={recent ? 'Recent' : section === 'older' ? 'Older' : 'Archive'}
              count={items().length}
              incomplete={hasMore()}
              expanded={expanded()}
              onToggle={() => toggleGroupedSection(section)}
            />
            <Show when={expanded()}>
              <SessionListScroll grouped onOverflowChange={setHasScrollableContent}>
                {renderSessionItems(
                  items,
                  0,
                  recent && !worktreeGrouped(),
                  recent,
                  worktreeGrouped(),
                  recent ? emptyWorktrees : undefined
                )}
                <Show when={!recent}>
                  <SessionListContinuation
                    empty={items().length === 0}
                    manual={worktreeGrouped()}
                    hasMore={hasMore()}
                    loading={archive ? archiveLoading() : state.sessionsLoadingMore}
                    error={archive ? archiveError() : state.sessionsPaginationError}
                    onLoadMore={archive ? loadMoreArchivedSessions : loadMoreSessions}
                  />
                </Show>
              </SessionListScroll>
            </Show>
          </div>
        );
      }
      case 'recycle-bin':
        return (
          <div class={`session-list-section ${expanded() ? 'expanded' : ''}`}>
            <SessionListSectionHeader
              title="Recycle Bin"
              count={recycleBinEntries().length}
              incomplete={(state.recycleBinEntries?.length ?? 0) >= MAX_RECYCLE_BIN_ENTRIES}
              expanded={expanded()}
              onToggle={() => toggleGroupedSection('recycle-bin')}
              onArchive={selecting() ? undefined : () => void emptyRecycleBin(recycleBinEntries())}
              archiveLabel="Empty"
              archiveTargets={recycleBinIdentity()}
            />
            <Show when={expanded()}>
              <SessionListScroll grouped onOverflowChange={setHasScrollableContent}>
                <For each={recycleBinEntries()}>
                  {(entry) => (
                    <RecycleBinListItem
                      entry={entry}
                      selection={rowSelection(entry.rootID)}
                      onToggleSelection={toggleSelection}
                      now={ageNow}
                      showFolder={
                        !folderFilter() && (state.editorContext.workspaceFolders?.length ?? 0) > 1
                      }
                    />
                  )}
                </For>
              </SessionListScroll>
            </Show>
          </div>
        );
    }
  };

  const renderGroupedSections = () => (
    <div class="session-list-sections">
      <For each={availableGroupedSections()}>{(section) => renderGroupedSection(section)}</For>
      <Show when={archivedSessions().length === 0 && archiveError()}>
        {(message) => (
          <SessionListPageError
            message={`Could not check archived sessions: ${message()}`}
            onRetry={() => void loadMoreArchivedSessions()}
          />
        )}
      </Show>
    </div>
  );

  function selectAllSessions(event: KeyboardEvent) {
    const focus = document.activeElement;
    if (!focus || focus !== event.target || !containerRef?.contains(focus)) return;
    const inList =
      focus === containerRef ||
      focus.matches(
        '.session-item-main, .recycle-bin-item, .session-list-scroll, .session-list-section-toggle, .session-list-section-chevron-button'
      );
    if (focus !== searchInputRef && !inList && !focus.closest('.session-list-selection')) return;
    if (props.subagentParentId || actionPending()) return;
    if (sessionActions.sessionId() || searchQuery() || readLatestDraftText()) return;
    if (shouldShowSearch() && searchInputRef?.value) return;

    if (!selectionCandidates().size) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    window.getSelection()?.removeAllRanges();
    setNotice(null);
    focusList();
    setSelectedIds((current) => {
      const next = new Map(current);
      if (current) {
        for (const id of automaticIds()) {
          if (!next.has(id)) next.set(id, 'auto');
        }
      }
      return next;
    });
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.defaultPrevented || e.isComposing) return;
    if (e.key.toLowerCase() === 'a' && e.ctrlKey !== e.metaKey && !e.altKey && !e.shiftKey) {
      selectAllSessions(e);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      if (selecting()) {
        exitSelection();
        return;
      }
      if (!props.embedded) setShowSessionPicker(false);
      return;
    }
    if (
      e.target instanceof Element &&
      e.target.closest(
        '.session-list-search button, .session-search-continue, .session-list-selection, .session-list-section-header, .session-worktree-group-header, .session-worktree-group-more, .session-selection-notice'
      )
    )
      return;
    const sessions = visibleSessions();
    if (sessions.length === 0) return;

    const scrollFocusedIntoView = () => {
      queueMicrotask(() => {
        containerRef
          ?.querySelector<HTMLElement>('.session-item.keyboard-focus')
          ?.scrollIntoView({ block: 'nearest' });
      });
    };

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      pointerSelected = false;
      setFocusedIndex((i) => {
        const next = i + 1;
        return next >= sessions.length ? 0 : next;
      });
      scrollFocusedIntoView();
      return;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      pointerSelected = false;
      setFocusedIndex((i) => {
        const next = i - 1;
        return next < 0 ? sessions.length - 1 : next;
      });
      scrollFocusedIntoView();
      return;
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      const idx = focusedIndex();
      if (idx >= 0 && idx < sessions.length) {
        const session = sessions[idx]!;
        if (selecting()) {
          toggleSelection(session.id);
          return;
        }
        activateSessionRow(session, sessionDiffSummaryCache()[session.id]?.stats ?? null, props);
      }
      return;
    }
  }

  onSettled(() => {
    if (props.embedded) return;
    const focusFrame = requestAnimationFrame(() => {
      if (hasPointerInteraction || document.activeElement === searchInputRef) return;
      if (!shouldShowSearch()) {
        focusList();
      } else if (
        !sessionSearchFocusKey() &&
        !trimmedSearchQuery() &&
        !hasVisibleContent() &&
        !loadErrorMessage()
      ) {
        requestComposerFocus();
      } else {
        searchInputRef?.focus();
      }
    });
    return () => cancelAnimationFrame(focusFrame);
  });

  createEffect(
    sessionSearchFocusKey,
    (key) => {
      if (key === 0) return;
      setSelectedIds(null);
      queueMicrotask(() => {
        if (shouldShowSearch()) searchInputRef?.focus();
      });
    },
    { defer: true }
  );

  const emptyView = () => {
    if (props.subagentParentId) return 'subagents';
    if (trimmedSearchQuery()) return 'search';
    return props.sessionFilter ?? (folderFilter() ? 'folder' : 'sessions');
  };
  const showAllSessions = () => {
    focusList();
    props.onClearFilter?.();
  };
  const loadErrorMessage = () =>
    props.subagentParentId || props.sessionFilter || trimmedSearchQuery()
      ? null
      : (state.sessionsLoadError ?? state.recycleBinLoadError);
  const [isRetryingLoad, setIsRetryingLoad] = createSignal(false);
  const retryLoadSessions = async () => {
    if (isRetryingLoad()) return;
    setIsRetryingLoad(true);
    try {
      await reloadSessions();
    } finally {
      setIsRetryingLoad(false);
    }
  };
  const hasVisibleContent = createMemo(() => {
    if (trimmedSearchQuery()) return visibleSessions().length > 0;
    if (props.subagentParentId) return subagentSessions().length > 0;
    if (props.sessionFilter) return filteredSessions().length > 0;
    const sections = availableGroupedSections();
    // Empty worktrees alone must not replace a load error and its Retry button.
    if (loadErrorMessage() && surfacedSessions().length === 0)
      return sections.some((section) => section !== 'recent');
    return sections.length > 0;
  });

  return (
    <div
      ref={(el) => {
        containerRef = el;
      }}
      class={`session-list-view ${showAllModelDetails() ? 'show-all-model-details' : ''} ${hasSecondaryGroupedSection() || hasScrollableContent() ? 'has-bottom-separator' : ''} ${props.class || ''}`.trim()}
      tabindex="-1"
      onPointerDown={() => {
        hasPointerInteraction = true;
      }}
      onKeyDown={handleKeydown}
    >
      <SessionListWorkspaceSelector
        selectedPath={folderFilter()}
        onSelect={(path) => {
          setFolderFilter(path);
          setManualWorkspaceSelection(path !== null);
          requestWorkspaceSelection(
            path && !isSameWorkspacePath(path, state.editorContext.workspacePath) ? path : null
          );
        }}
      />
      <Show when={selecting()}>
        <div class="session-list-search">
          <SessionSelectionToolbar
            section={selectionSection()}
            count={selectedIds()?.size ?? 0}
            allSelected={allSelected()}
            pending={actionPending()}
            confirmingDelete={confirmingDelete()}
            onClear={() => {
              focusList();
              setSelectedIds(new Map());
            }}
            onConfirmChange={(confirm) => {
              focusList();
              setConfirmingDelete(confirm);
            }}
            onAction={runSelected}
            onExit={exitSelection}
          />
        </div>
      </Show>
      <Show when={shouldShowSearch()}>
        <div class="session-list-search" hidden={selecting()}>
          <input
            ref={(el) => {
              searchInputRef = el;
            }}
            type="text"
            class="session-list-search-input"
            value={searchQuery()}
            onInput={(e) => setSearchQuery(e.currentTarget.value)}
            onFocus={() => setFocusedIndex(-1)}
            placeholder="Search sessions"
            aria-label="Search sessions"
            spellcheck={false}
          />
          <Show when={sessionHistoryDirectory()} keyed>
            {(directory) => (
              <SessionHistoryScopePicker
                directory={directory}
                hidden={selecting() || searchQuery().length > 0}
                onScopeChange={(scope, projectID) => {
                  setHistoryProjectID(projectID);
                  setSessionHistoryScope(scope);
                }}
                onWorktreesChange={(worktrees) => setHistoryWorktrees(worktrees)}
              />
            )}
          </Show>
          <Show when={searchQuery().length > 0}>
            <button
              type="button"
              class="session-list-search-clear"
              onClick={() => {
                setSearchQuery('');
                searchInputRef?.focus();
              }}
              aria-label="Clear search"
              title="Clear search"
            >
              <UiIcon
                source={xmarkIcon}
                class="session-list-search-clear-icon"
                width={10}
                height={10}
              />
            </button>
          </Show>
        </div>
      </Show>
      <div class="session-list-content">
        <Switch
          fallback={
            <SessionListEmpty
              view={emptyView()}
              onFocusComposer={
                !props.embedded && isDefaultGroupedView() ? requestComposerFocus : undefined
              }
              onClearFilter={
                props.onClearFilter && (props.sessionFilter || props.subagentParentId)
                  ? showAllSessions
                  : undefined
              }
            />
          }
        >
          <Match when={hasVisibleContent()}>
            <Show when={isDefaultGroupedView()} fallback={renderScrollableContent()}>
              {renderGroupedSections()}
            </Show>
          </Match>
          <Match when={loadErrorMessage()}>
            {(message) => (
              <Notice
                tone="error"
                class="session-load-error"
                message={message()}
                action={
                  <button
                    type="button"
                    disabled={isRetryingLoad()}
                    onClick={() => void retryLoadSessions()}
                  >
                    {isRetryingLoad() ? 'Retrying…' : 'Retry'}
                  </button>
                }
              />
            )}
          </Match>
          <Match when={isSearchingAllSessions()}>
            <SessionListSkeleton
              empty
              label="Searching sessions"
              debounce={SESSION_SEARCH_DEBOUNCE_MS}
            />
          </Match>
          <Match when={nextSearch()}>
            <div class="session-empty" role="status">
              No matches in the sessions checked so far.
            </div>
          </Match>
          <Match when={isResolvingSubagents()}>
            <SessionListSkeleton empty label="Loading sub-agent sessions" />
          </Match>
        </Switch>
        <Show when={nextSearch()}>
          {(next) => (
            <button
              type="button"
              class="session-search-continue"
              disabled={isSearchingAllSessions()}
              onClick={() =>
                void searchPage('*', wildcardDirectory() ?? undefined, next().continuation)
              }
            >
              {isSearchingAllSessions()
                ? 'Searching…'
                : next().hasMore
                  ? 'Load more'
                  : 'Search older sessions'}
            </button>
          )}
        </Show>
        <Show when={notice()}>
          {(item) => (
            <div class="session-selection-notice" role="status">
              <UiIcon source={checkCircleIcon} width={16} height={16} />
              <span>{item().message}</span>
              <Show when={item().undo}>
                <button type="button" onClick={() => item().undo?.()}>
                  Undo
                </button>
              </Show>
              <button type="button" aria-label="Dismiss" onClick={() => setNotice(null)}>
                <UiIcon source={xmarkIcon} width={14} height={14} />
              </button>
            </div>
          )}
        </Show>
      </div>
      <Show when={worktreeMenu()}>
        {(menu) => (
          <Portal>
            <div
              ref={(element) => {
                worktreeMenuRef = element;
              }}
              class="session-item-actions-menu context-menu"
              role="menu"
              aria-label="Worktree actions"
              style={{ left: `${menu().x}px`, top: `${menu().y}px` }}
              onKeyDown={(event) => {
                if (event.key !== 'Escape') return;
                event.preventDefault();
                setWorktreeMenu(null);
              }}
            >
              <Show
                when={menu().confirming}
                fallback={
                  <>
                    <Show
                      when={
                        !menu().group.isMain &&
                        menu().group.sessions.length > 0 &&
                        supportsEditors()
                      }
                    >
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          const current = menu();
                          setWorktreeMenu(null);
                          postMessage({
                            type: 'vscode/open-folder',
                            payload: {
                              sessionId: current.group.sessions[0]!.id,
                              directory: current.group.directory,
                            },
                          });
                        }}
                      >
                        Open in Editor
                      </button>
                    </Show>
                    <Show when={menu().group.sessions.length > 0 && supportsTerminals()}>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          const current = menu();
                          setWorktreeMenu(null);
                          void openSessionTerminal(
                            current.group.sessions[0]!.id,
                            current.group.directory
                          );
                        }}
                      >
                        Open in Terminal
                      </button>
                    </Show>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        const directory = menu().group.directory;
                        setWorktreeMenu(null);
                        void copySessionFolderPath(directory);
                      }}
                    >
                      Copy path
                    </button>
                    <Show
                      when={
                        menu().group.isWorktree &&
                        menu().group.sessions.length > 0 &&
                        canShowWorktreeFiles(menu().group.directory)
                      }
                    >
                      <div class="session-item-actions-separator" role="separator" />
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          const current = menu();
                          setWorktreeMenu(null);
                          void showWorktreeChanges(
                            current.group.sessions[0]!.id,
                            current.group.directory
                          );
                        }}
                      >
                        Worktree changes
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          const current = menu();
                          setWorktreeMenu(null);
                          void showWorktreeFiles(
                            current.group.sessions[0]!.id,
                            current.group.directory
                          );
                        }}
                      >
                        Worktree files
                      </button>
                    </Show>
                    <Show when={canArchiveGroup(menu().group) || canRemoveWorktree(menu().group)}>
                      <div class="session-item-actions-separator" role="separator" />
                      <Show when={canArchiveGroup(menu().group)}>
                        <button
                          type="button"
                          role="menuitem"
                          disabled={actionPending()}
                          onClick={() => {
                            const current = menu();
                            setWorktreeMenu(null);
                            void runAction('archive', actionableGroupSessionIds(current.group));
                          }}
                        >
                          Archive sessions
                        </button>
                      </Show>
                      <Show when={canRemoveWorktree(menu().group)}>
                        <button
                          type="button"
                          role="menuitem"
                          class="is-destructive"
                          disabled={actionPending() || isWorktreeRunning(menu().group)}
                          title={
                            isWorktreeRunning(menu().group)
                              ? 'Stop running sessions to remove this worktree'
                              : undefined
                          }
                          onClick={() => setWorktreeMenu({ ...menu(), confirming: true })}
                        >
                          Remove worktree…
                        </button>
                      </Show>
                      <Show when={!menu().group.isWorktree && canArchiveGroup(menu().group)}>
                        <button
                          type="button"
                          role="menuitem"
                          class="is-destructive"
                          disabled={actionPending()}
                          onClick={() => {
                            const current = menu();
                            setWorktreeMenu(null);
                            void runAction('delete', actionableGroupSessionIds(current.group));
                          }}
                        >
                          Move sessions to Recycle Bin
                        </button>
                      </Show>
                    </Show>
                  </>
                }
              >
                <button
                  type="button"
                  role="menuitem"
                  class="is-destructive"
                  disabled={actionPending()}
                  onClick={() => {
                    const current = menu();
                    setWorktreeMenu(null);
                    void deleteWorktreeGroup(current.group);
                  }}
                >
                  Remove worktree
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => setWorktreeMenu({ ...menu(), confirming: false })}
                >
                  Cancel
                </button>
              </Show>
            </div>
          </Portal>
        )}
      </Show>
    </div>
  );
}

function SessionWorktreeGroupHeader(props: {
  rowKey: string;
  observe: (element: HTMLElement) => void;
  group: () => WorktreeSessionGroup;
  collapsed: () => boolean;
  indicators: () => SessionGroupIndicator[];
  onToggle: () => void;
  onNewSession: () => void;
  onContextMenu: (event: MouseEvent, group: WorktreeSessionGroup) => void;
}) {
  const newSessionLabel = () => `New session in ${getDirectoryName(props.group().directory)}`;
  return (
    <div
      ref={(element) => props.observe(element)}
      class="session-worktree-group-header"
      data-session-list-row={props.rowKey}
      onContextMenu={(event) => props.onContextMenu(event, props.group())}
    >
      <button
        type="button"
        class="session-worktree-group-toggle"
        aria-expanded={ariaBoolean(!props.collapsed())}
        onClick={props.onToggle}
      >
        <UiIcon
          source={navArrowRightIcon}
          class={`session-list-section-chevron ${props.collapsed() ? '' : 'expanded'}`}
          width={12}
          height={12}
        />
        <UiIcon
          source={props.group().isWorktree ? gitIcon : folderIcon}
          class="session-worktree-group-icon"
          width={14}
          height={14}
        />
        <span class="session-worktree-group-label">
          <span class="session-worktree-group-name" title={props.group().directory}>
            {getDirectoryName(props.group().directory)}
          </span>{' '}
          {/* Unloaded pages may still hold sessions for a group that looks empty. */}
          <Show when={props.group().sessions.length > 0 || !state.sessionsHasMore}>
            <span class="session-worktree-group-count">({props.group().sessions.length})</span>
          </Show>
        </span>
        <span class="session-worktree-group-status">
          <For each={props.indicators()}>
            {(indicator) => (
              <span
                class={`session-worktree-group-indicator session-status-indicator ${getSessionGroupIndicatorClass(indicator)}`}
                title={getSessionGroupIndicatorTitle(indicator)}
                aria-label={getSessionGroupIndicatorTitle(indicator)}
              >
                <Show when={getSessionGroupIndicatorIcon(indicator)}>
                  {(icon) => <UiIcon source={icon()} width={12} height={12} />}
                </Show>
              </span>
            )}
          </For>
        </span>
      </button>
      <Tooltip content={newSessionLabel()} delay={500}>
        <button
          type="button"
          class="session-worktree-group-new"
          aria-label={newSessionLabel()}
          onClick={props.onNewSession}
        >
          <PlusIcon class="session-worktree-group-new-icon" strokeWidth={1} />
        </button>
      </Tooltip>
    </div>
  );
}

function SessionFolderIcon(props: { session: Session }) {
  return (
    <UiIcon
      source={
        props.session.isGitWorktree
          ? gitIcon
          : props.session.workspaceScope === 'workspace'
            ? folderSettingsIcon
            : folderIcon
      }
      class="session-item-folder-meta-icon"
      width={12}
      height={12}
      aria-label={props.session.isGitWorktree ? 'Git worktree' : undefined}
    />
  );
}

function SessionSelectionToolbar(props: {
  section: SessionListGroupedSection | null;
  count: number;
  allSelected: boolean;
  pending: boolean;
  confirmingDelete: boolean;
  onClear: () => void;
  onConfirmChange: (confirm: boolean) => void;
  onAction: (action: SessionListAction) => void;
  onExit: () => void;
}) {
  const inBin = () => props.section === 'recycle-bin';
  const primary = () =>
    inBin() ? 'restore' : props.section === 'archive' ? 'unarchive' : 'archive';
  const label = () => (inBin() ? 'Restore' : props.section === 'archive' ? 'Unarchive' : 'Archive');
  const deleteLabel = () => (inBin() ? 'Delete permanently' : 'Delete');
  const disabled = () => props.pending || props.count === 0;
  return (
    <div
      class="session-list-selection"
      role="group"
      aria-label="Session selection"
      aria-busy={ariaBoolean(props.pending)}
    >
      <Show
        when={!props.confirmingDelete}
        fallback={
          <>
            <span>Delete {props.count} permanently?</span>
            <button
              type="button"
              class="session-list-section-confirm"
              onClick={() => props.onAction('delete-permanently')}
              disabled={disabled()}
            >
              Confirm
            </button>
            <button
              type="button"
              class="session-list-section-cancel"
              onClick={() => props.onConfirmChange(false)}
            >
              Cancel
            </button>
          </>
        }
      >
        <button
          type="button"
          class="session-selection-all"
          aria-label="Clear selection"
          title="Clear selection"
          data-state={props.allSelected ? 'all' : props.count ? 'mixed' : 'none'}
          disabled={disabled()}
          onClick={props.onClear}
        >
          <SessionSelectionMark selection={props.allSelected ? 'selected' : 'unselected'} />
          <span aria-live="polite">{props.count} selected</span>
        </button>
        <button
          type="button"
          class="session-selection-primary"
          disabled={disabled()}
          aria-label={label()}
          title={label()}
          onClick={() => props.onAction(primary())}
        >
          <UiIcon
            source={primary() === 'archive' ? archiveIcon : undoIcon}
            width={16}
            height={16}
          />
          <span>{label()}</span>
        </button>
        <button
          type="button"
          class="session-selection-delete"
          disabled={disabled()}
          aria-label={deleteLabel()}
          title={inBin() ? deleteLabel() : 'Move to Recycle Bin'}
          onClick={() => (inBin() ? props.onConfirmChange(true) : props.onAction('delete'))}
        >
          <UiIcon source={trashIcon} width={16} height={16} />
        </button>
        <span class="session-selection-divider" aria-hidden="true" />
        <button
          type="button"
          class="session-selection-exit"
          aria-label="Exit selection mode"
          title="Exit selection mode (Esc)"
          onClick={props.onExit}
        >
          <UiIcon source={xmarkIcon} width={16} height={16} />
        </button>
      </Show>
    </div>
  );
}

function SessionSelectionMark(props: { selection?: SessionRowSelection }) {
  return (
    <Show when={props.selection && props.selection !== 'excluded'}>
      <span class="session-selection-mark" aria-hidden="true">
        <Show when={props.selection === 'selected'}>
          <UiIcon source={checkIcon} width={14} height={14} />
        </Show>
      </span>
    </Show>
  );
}

function RecycleBinListItem(props: {
  entry: RecycleBinEntry;
  selection?: SessionRowSelection;
  onToggleSelection: (id: string) => void;
  now: () => number;
  showFolder: boolean;
}) {
  const [isConfirmingDelete, setIsConfirmingDelete] = createSignal(false);
  const title = () => normalizeSessionTitle(props.entry.root?.title || props.entry.rootID);
  const deletedAge = () => {
    const age = formatRelativeAge(props.entry.deletedAt, props.now());
    return age === 'now' ? 'just now' : `${age} ago`;
  };
  const expiry = () => {
    // The shared minute clock can predate a newly deleted entry.
    const remaining = props.entry.expiresAt - Math.max(props.now(), props.entry.deletedAt);
    if (remaining <= 0) return 'expired';
    if (remaining < 60_000) return 'expires in <1m';
    return `expires in ${formatDuration(Math.floor(remaining / 60_000) * 60_000)}`;
  };
  const childCount = () => {
    const sessions = Array.isArray(props.entry.sessions) ? props.entry.sessions : [];
    return Math.max(0, sessions.length - 1);
  };

  const confirmDelete = async () => {
    setIsConfirmingDelete(false);
    await deleteSessionPermanently(props.entry.rootID);
  };

  return (
    <div
      class="session-item recycle-bin-item"
      data-selection={props.selection}
      role={props.selection ? 'checkbox' : undefined}
      aria-checked={ariaBoolean(props.selection && props.selection === 'selected')}
      aria-disabled={props.selection === 'excluded' ? 'true' : undefined}
      tabindex={props.selection ? 0 : undefined}
      onClick={() => {
        if (props.selection) props.onToggleSelection(props.entry.rootID);
      }}
      onKeyDown={(e) => {
        if (props.selection && (e.key === ' ' || e.key === 'Enter')) {
          e.preventDefault();
          props.onToggleSelection(props.entry.rootID);
        }
      }}
    >
      <SessionSelectionMark selection={props.selection} />
      <div class="session-item-main recycle-bin-item-main">
        <span class="session-item-indicator-spacer" />
        <div class="session-item-content">
          <span class="session-item-title">{title() || 'Untitled'}</span>
          <span class="session-item-meta">
            <Show when={props.showFolder}>
              <span class="session-item-folder" title={props.entry.root.directory}>
                <SessionFolderIcon session={props.entry.root} />
                <span>
                  {props.entry.root.workspaceScope === 'workspace'
                    ? 'Workspace'
                    : getWorkspaceCompactLabel(
                        props.entry.root.directory,
                        state.editorContext.workspaceFolders ?? []
                      )}
                </span>
              </span>
              {' · '}
            </Show>
            Deleted {deletedAge()}
            <Show when={childCount() > 0}>
              {' '}
              · {childCount()} sub-agent{childCount() === 1 ? '' : 's'}
            </Show>
            {' · '}
            {expiry()}
          </span>
        </div>
      </div>
      <div class="session-item-trailing" hidden={!!props.selection}>
        <Show
          when={isConfirmingDelete()}
          fallback={
            <>
              <button
                type="button"
                class="session-item-subagents recycle-bin-restore"
                onClick={() => void restoreSession(props.entry.rootID)}
                title="Restore"
                aria-label="Restore"
              >
                Restore
              </button>
              <button
                type="button"
                class="session-item-archive recycle-bin-delete"
                onClick={() => setIsConfirmingDelete(true)}
                title="Delete permanently"
                aria-label="Delete permanently"
              >
                <UiIcon
                  source={trashIcon}
                  class="session-item-archive-icon"
                  width={14}
                  height={14}
                />
              </button>
            </>
          }
        >
          <>
            <button
              type="button"
              class="session-list-section-confirm"
              onClick={() => void confirmDelete()}
              title="Confirm permanent delete"
              aria-label="Confirm permanent delete"
            >
              Confirm
            </button>
            <button
              type="button"
              class="session-list-section-cancel"
              onClick={() => setIsConfirmingDelete(false)}
              title="Cancel delete"
              aria-label="Cancel delete"
            >
              Cancel
            </button>
          </>
        </Show>
      </div>
    </div>
  );
}

const EDITOR_TAB_LABELS = {
  background: 'Open in a background tab',
  visible: 'Visible in another editor group',
  active: 'Active editor',
};

function SessionListItem(props: {
  observe: (element: HTMLElement) => void;
  session: (typeof state.sessions)[number];
  summaryUpdated: number;
  diffSummary: SessionDiffSummary | null;
  isSummaryLoading: boolean;
  summaryFailed: boolean;
  tokens: number | null;
  durationMs: number | null;
  activeStartedAt: number | null;
  itemIndex: () => number;
  focusedIndex: () => number;
  onButtonFocus: (fromKeyboard: boolean) => void;
  onPointerSelect: () => void;
  onPointerLeave: () => void;
  selection?: SessionRowSelection;
  onToggleSelection: (id: string) => void;
  onToggleArchive?: () => void;
  actions: SessionActionsState;
  ageNow: () => number;
  activeNow: () => number;
  queuedMessageCount: number;
  subagentCount: number;
  /** Tree connector columns, one per nesting level; empty outside the sub-agent tree. */
  treeGuides: readonly SessionTreeGuide[];
  hasPermissionRequest: boolean;
  hasQuestionRequest: boolean;
  isRunning: boolean;
  isCompacting: boolean;
  isPending: boolean;
  isFailed: boolean;
  needsAttention: boolean;
  isNewlyCompleted: boolean;
  isCompletedPlanSession: boolean;
  isPinned: boolean;
  canReorderPinned: boolean;
  isDraggingPinned: boolean;
  isDragOverPinned: boolean;
  startsUnpinnedGroup: boolean;
  folderLabel: string | null;
  onTogglePinned: () => Promise<void>;
  onHide?: () => Promise<void>;
  onPinnedDragStart: (event: DragEvent) => void;
  onPinnedDragEnd: () => void;
  onPinnedDragOver: (event: DragEvent) => void;
  onPinnedDragLeave: () => void;
  onPinnedDrop: (event: DragEvent) => void;
  onReorderPinned: (direction: -1 | 1) => void;
  onOpenSubagents?: (parentSessionId: string) => void;
  onActiveSessionReselect?: () => void;
  editorTab?: keyof typeof EDITOR_TAB_LABELS;
  embedded?: boolean;
}) {
  let rowRef: HTMLDivElement | undefined;
  let sessionButtonRef: HTMLButtonElement | undefined;
  let actionsMenuRef: HTMLDivElement | undefined;
  let openedPointerId: number | null = null;
  let pointerClickTimer: ReturnType<typeof setTimeout> | undefined;
  const [shouldLoadSummary, setShouldLoadSummary] = createSignal(false);
  const isFocused = () => props.focusedIndex() === props.itemIndex();
  const isActive = () =>
    props.embedded ? state.activeSessionId === props.session.id : props.editorTab === 'active';
  const tabLabel = () => {
    if (props.editorTab) return EDITOR_TAB_LABELS[props.editorTab];
    return isActive() ? 'Active chat' : undefined;
  };
  const showActions = () => props.actions.sessionId() === props.session.id;
  const status = () => state.sessionStatus[props.session.id];
  const backgroundServices = createMemo(() => {
    return sessionStore.getBackgroundServiceCount(props.session.id);
  });
  const hasUnreadCompletion = () =>
    props.isNewlyCompleted ||
    (props.isCompletedPlanSession &&
      isSessionUnread(
        props.session.id,
        getSessionPlanUpdatedAt(props.session.id, props.session.time.updated)
      ));
  const hasUnreadFailure = () => props.isFailed && isSessionFailureUnread(props.session.id);
  const hasPendingInput = () =>
    props.hasPermissionRequest || props.hasQuestionRequest || props.needsAttention;
  const queuedMessageLabel = () =>
    `${props.queuedMessageCount} queued message${props.queuedMessageCount === 1 ? '' : 's'}`;
  const queuedMessageDescriptionId = createUniqueId();
  const hasSubagents = () => !!props.onOpenSubagents && props.subagentCount > 0;
  const showsPlanModeTag = () =>
    getSelectedAgentForSession(props.session.id) === 'plan' &&
    (props.isRunning || props.needsAttention || props.isCompletedPlanSession);
  const subagentLabel = () =>
    `Show ${props.subagentCount} sub-agent session${props.subagentCount === 1 ? '' : 's'}`;
  const ralphSummary = () => {
    const run = ralphStore.getRun(props.session.id);
    if (!run) return null;
    const unique = new Set<string>();
    for (const it of run.iterations) {
      for (const f of it.filesChanged) unique.add(f);
    }
    return { files: unique.size, iterations: run.iterations.length };
  };
  const summaryStats = () => {
    const summary = props.diffSummary;
    if (summary?.historyLimit === 'session' && summary.filesTruncated) {
      return getSessionSummaryStats(props.session, summary);
    }
    return summary ?? getSessionSummaryStats(props.session);
  };
  const sessionCost = () => {
    const summary = props.diffSummary;
    if (summary?.historyStatsUnavailable) return '';
    const breakdown = summary?.tokenBreakdown;
    if (!breakdown) return '';
    return formatTurnCost((breakdown.session.cost ?? 0) + (breakdown.subagents.cost ?? 0));
  };
  const workedDurationMs = () => {
    if (props.durationMs === null) return null;
    const activeDuration =
      props.isRunning && props.activeStartedAt !== null
        ? Math.max(0, props.activeNow() - props.activeStartedAt)
        : 0;
    return props.durationMs + activeDuration;
  };
  const modelDetails = createMemo(() => {
    const selectedModel = getSessionDisplayModel(props.session, props.diffSummary);
    const model = selectedModel
      ? {
          providerID: selectedModel.providerID,
          id: selectedModel.modelID,
          variant: selectedModel.variant,
        }
      : null;
    if (!model) return null;
    const provider = state.providers.find((item) => item.id === model.providerID);
    const modelName = getModelDisplayName(
      model.providerID,
      model.id,
      provider?.models[model.id]?.name || model.id
    );
    const reasoningLabel = model.variant ? formatVariantLabel(model.variant) : 'Default';
    const providerName = provider?.name || model.providerID;
    const mainIcon = getProviderIcon(model.providerID, providerName);
    const otherIcons = getOtherProviderIcons(model.providerID, props.diffSummary?.models);
    return {
      // Shown only when the main provider has no icon.
      providerLabel: mainIcon ? null : providerName,
      providerIcons: [...new Set(mainIcon ? [mainIcon, ...otherIcons] : otherIcons)],
      modelName,
      reasoningLabel,
    };
  });
  const indicatorKind = () =>
    getSessionStatusIndicatorKind({
      isFailed: hasUnreadFailure(),
      hasPendingInput: hasPendingInput(),
      isRunning: props.isRunning,
      isCompacting: props.isCompacting,
      isPending: props.isPending,
      isPlanReady: props.isCompletedPlanSession && hasUnreadCompletion(),
      isCompleted: hasUnreadCompletion(),
    });
  const isTodo = () => state.todoSessionIds.includes(props.session.id);
  const goalStatus = () => sessionGoalStore.status(props.session.id);
  const goalLabel = () => {
    const goal = goalStatus();
    if (goal === 'complete') return 'Goal complete';
    return goal === 'paused' ? 'Goal paused' : 'Goal active';
  };
  // Pending rolls up from subagents, so a stuck process anywhere in the tree marks the row.
  const backgroundStuck = createMemo(() =>
    findStuckBackgroundReason(
      [props.session.id, ...getSessionTreeIds(props.session.id)],
      state.sessionStatus
    )
  );
  const indicatorTitle = (kind: SessionStatusIndicatorKind) => {
    const stuck = backgroundStuck();
    if (kind === 'pending' && stuck) return `Background process may be stuck: ${stuck}`;
    if (kind === 'attention') {
      if (props.hasPermissionRequest && props.hasQuestionRequest) return 'Attention needed';
      if (props.hasPermissionRequest) return 'Permission request pending';
    }
    return getSessionStatusIndicatorTitle(kind, { retrying: status()?.type === 'retry' });
  };
  const openActions = (event: MouseEvent) => {
    if (props.selection) {
      event.preventDefault();
      return;
    }
    props.actions.open(props.session.id, event);
    queueMicrotask(() =>
      actionsMenuRef?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
    );
  };
  const openSession = (useOtherPlace = false) =>
    activateSessionRow(props.session, props.diffSummary, props, useOtherPlace);
  const handleRowClick = (event: MouseEvent) => {
    if (openedPointerId !== null) {
      openedPointerId = null;
      if (pointerClickTimer !== undefined) clearTimeout(pointerClickTimer);
      pointerClickTimer = undefined;
      return;
    }
    const target = event.target;
    if (!(target instanceof Element)) return;
    const interactive = target.closest('button, a, input, textarea, select');
    if (interactive && !interactive.classList.contains('session-item-main')) return;
    if (props.selection) {
      props.onToggleSelection(props.session.id);
      return;
    }
    openSession(event.altKey);
  };
  const handleRowPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || props.actions.sessionId() || props.selection) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const interactive = target.closest('button, a, input, textarea, select');
    if (interactive && !interactive.classList.contains('session-item-main')) return;
    const row = event.currentTarget;
    if (row instanceof HTMLElement) {
      try {
        row.setPointerCapture?.(event.pointerId);
      } catch {
        // Capture is best-effort; the pointer may already be released or inactive.
      }
    }
    if (event.pointerType === 'mouse') {
      event.preventDefault();
      openedPointerId = event.pointerId;
      openSession(event.altKey);
    }
  };
  const handleRowPointerUp = (event: PointerEvent) => {
    if (event.pointerId !== openedPointerId) return;
    if (pointerClickTimer !== undefined) clearTimeout(pointerClickTimer);
    pointerClickTimer = setTimeout(() => {
      openedPointerId = null;
      pointerClickTimer = undefined;
    }, 0);
  };
  const handleRowPointerCancel = (event: PointerEvent) => {
    if (event.pointerId !== openedPointerId) return;
    openedPointerId = null;
    if (pointerClickTimer !== undefined) clearTimeout(pointerClickTimer);
    pointerClickTimer = undefined;
  };

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    if (!rowRef || globalThis.IntersectionObserver === undefined) {
      setShouldLoadSummary(true);
      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    }

    cleanups.push(observeSessionSummary(rowRef, () => setShouldLoadSummary(true)));

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  createEffect(
    () =>
      shouldLoadSummary()
        ? {
            sessionId: props.session.id,
            directory: props.session.directory,
            updated: props.summaryUpdated,
          }
        : null,
    (request) => {
      if (request) enqueueDiffSummaryRequest(request);
    }
  );

  createEffect(
    () =>
      shouldLoadSummary() &&
      !props.session.parentID &&
      state.serverStatus.state === 'running' &&
      state.serverStatus.apiVersion === 2
        ? { sessionId: props.session.id, directory: props.session.directory }
        : null,
    (request) => {
      if (request) sessionGoalStore.request(request.sessionId, request.directory);
    }
  );

  onCleanup(() => {
    if (pointerClickTimer !== undefined) clearTimeout(pointerClickTimer);
  });

  createEffect(showActions, (open) => {
    if (!open) return;
    let dismissOnSessionClick = false;
    const closeIfOutside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && actionsMenuRef?.contains(target)) return;
      if (
        event.type === 'pointerdown' &&
        event instanceof PointerEvent &&
        event.button === 0 &&
        target instanceof Element &&
        target.closest('.session-item')
      ) {
        dismissOnSessionClick = true;
        return;
      }
      if (
        event.type === 'focusin' &&
        dismissOnSessionClick &&
        target instanceof Element &&
        target.closest('.session-item')
      ) {
        return;
      }
      dismissOnSessionClick = false;
      props.actions.close();
    };
    const dismissSessionClick = (event: MouseEvent) => {
      if (!dismissOnSessionClick) return;
      dismissOnSessionClick = false;
      const target = event.target;
      if (!(target instanceof Element) || !target.closest('.session-item')) return;
      event.preventDefault();
      event.stopPropagation();
      props.actions.close();
    };
    window.addEventListener('contextmenu', closeIfOutside, true);
    window.addEventListener('pointerdown', closeIfOutside, true);
    window.addEventListener('focusin', closeIfOutside);
    window.addEventListener('click', dismissSessionClick, true);
    return () => {
      window.removeEventListener('contextmenu', closeIfOutside, true);
      window.removeEventListener('pointerdown', closeIfOutside, true);
      window.removeEventListener('focusin', closeIfOutside);
      window.removeEventListener('click', dismissSessionClick, true);
    };
  });

  return (
    <div
      ref={(element) => {
        rowRef = element;
        props.observe(element);
      }}
      class={`session-item ${isActive() ? 'active' : ''} ${props.isPinned ? 'is-pinned' : ''} ${props.isDraggingPinned ? 'is-dragging-pinned' : ''} ${props.isDragOverPinned ? 'is-drag-over-pinned' : ''} ${props.startsUnpinnedGroup ? 'starts-unpinned-group' : ''} ${showActions() ? 'is-context-selected' : ''} ${props.actions.sessionId() && !showActions() ? 'is-context-obscured' : ''} ${isFocused() ? 'keyboard-focus' : ''} ${modelDetails() ? 'has-model-details' : ''}`}
      data-session-id={props.session.id}
      data-editor-tab={props.editorTab}
      data-selection={props.selection}
      data-tree-depth={props.treeGuides.length > 0 ? props.treeGuides.length : undefined}
      inert={props.actions.sessionId() ? true : undefined}
      onMouseMove={() => {
        if (!props.actions.sessionId()) props.onPointerSelect();
      }}
      onMouseLeave={() => {
        // Rows moving under a resting pointer also fire this, after the keyboard chose a row.
        if (!props.actions.sessionId()) props.onPointerLeave();
      }}
      onPointerDown={handleRowPointerDown}
      onPointerUp={handleRowPointerUp}
      onPointerCancel={handleRowPointerCancel}
      onContextMenu={openActions}
      onClick={handleRowClick}
      onDragEnter={props.onPinnedDragOver}
      onDragOver={props.onPinnedDragOver}
      onDragLeave={(event) => {
        if (
          event.relatedTarget instanceof Node &&
          event.currentTarget.contains(event.relatedTarget)
        ) {
          return;
        }
        props.onPinnedDragLeave();
      }}
      onDrop={props.onPinnedDrop}
    >
      <SessionSelectionMark selection={props.selection} />
      <span
        class={[
          `session-item-leading ${indicatorKind() || isTodo() ? 'has-status' : ''}`,
          { 'can-reorder': props.canReorderPinned },
        ]}
      >
        <Show
          when={indicatorKind()}
          fallback={
            <Show when={isTodo()}>
              <span
                class="session-item-indicator session-status-indicator is-todo"
                title="ToDo: the next prompt clears this mark"
                aria-label="ToDo"
              >
                <UiIcon source={squareIcon} width={12} height={12} />
              </span>
            </Show>
          }
        >
          {(kind) => (
            <span
              class={[
                `session-item-indicator session-status-indicator ${getSessionStatusIndicatorClass(kind())}`,
                { 'is-stuck': kind() === 'pending' && !!backgroundStuck() },
              ]}
              title={indicatorTitle(kind())}
              aria-label={indicatorTitle(kind())}
            >
              <Show when={kind() === 'pending'}>
                <UiIcon
                  source={backgroundStuck() ? warningCircleIcon : hourglassIcon}
                  width={12}
                  height={12}
                />
              </Show>
              <Show when={kind() === 'compacting'}>
                <UiIcon source={compressIcon} width={12} height={12} />
              </Show>
            </span>
          )}
        </Show>
        <Show when={props.canReorderPinned}>
          <button
            type="button"
            class="session-item-drag-handle"
            draggable="true"
            title="Drag to reorder pinned session"
            aria-label={`Reorder pinned session: ${normalizeSessionTitle(props.session.title) || 'Untitled'}`}
            onDragStart={props.onPinnedDragStart}
            onDragEnd={props.onPinnedDragEnd}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
              event.preventDefault();
              event.stopPropagation();
              props.onReorderPinned(event.key === 'ArrowUp' ? -1 : 1);
              // The list never moves the focused row's element, so the browser does not reveal it.
              queueMicrotask(() => rowRef?.scrollIntoView({ block: 'nearest' }));
            }}
          >
            <svg width="8" height="12" viewBox="0 0 8 12" fill="currentColor" aria-hidden="true">
              <circle cx="2" cy="2" r="1" />
              <circle cx="6" cy="2" r="1" />
              <circle cx="2" cy="6" r="1" />
              <circle cx="6" cy="6" r="1" />
              <circle cx="2" cy="10" r="1" />
              <circle cx="6" cy="10" r="1" />
            </svg>
          </button>
        </Show>
      </span>
      <button
        ref={(element) => {
          sessionButtonRef = element;
        }}
        type="button"
        class="session-item-main"
        aria-current={isActive() ? 'page' : undefined}
        aria-pressed={ariaBoolean(props.selection && props.selection === 'selected')}
        aria-disabled={props.selection === 'excluded' ? 'true' : undefined}
        aria-describedby={props.queuedMessageCount > 0 ? queuedMessageDescriptionId : undefined}
        onFocus={(event) => {
          // Mouse clicks focus the button too, but only keyboard focus is `:focus-visible`.
          if (!props.actions.sessionId())
            props.onButtonFocus(event.currentTarget.matches(':focus-visible'));
        }}
      >
        <Show when={props.treeGuides.length > 0}>
          <span class="session-item-tree-guides" aria-hidden="true">
            {/* Deep branches keep their innermost columns so titles keep usable width. */}
            {props.treeGuides.slice(-MAX_SESSION_TREE_INDENT).map((guide) => (
              <span class={`session-item-tree-guide is-${guide}`} />
            ))}
          </span>
        </Show>
        <div class="session-item-content">
          <span class="session-item-title">
            <span class="session-item-title-text">
              {normalizeSessionTitle(props.session.title) || 'Untitled'}
            </span>
            <Show when={props.isPinned}>
              <span
                class="session-item-pinned-marker"
                title="Pinned session"
                aria-label="Pinned session"
              >
                <UiIcon source={pinIcon} class="session-item-pinned-icon" width={12} height={12} />
              </span>
            </Show>
            <Show when={props.session.share?.url}>
              <span
                class="session-item-shared-marker"
                title="Session is shared"
                aria-label="Session is shared"
              >
                <SharedSessionIcon />
              </span>
            </Show>
            <Show when={modelDetails()}>
              {(details) => (
                <>
                  <Show when={details().providerLabel}>
                    {(label) => <span class="session-item-provider-name">{label()}</span>}
                  </Show>
                  <For each={details().providerIcons}>
                    {(icon) => (
                      <span
                        class="provider-icon session-item-provider-icon"
                        style={{ '--provider-icon-mask': `url("${icon}")` }}
                        aria-hidden="true"
                      />
                    )}
                  </For>
                </>
              )}
            </Show>
          </span>
          <span class="session-item-meta session-item-stats-meta">
            <span class="session-item-stats-text">
              <Show when={props.folderLabel}>
                <span class="session-item-folder" title={props.session.directory}>
                  <SessionFolderIcon session={props.session} />
                  <span>{props.folderLabel}</span>
                </span>
                {' · '}
              </Show>
              <Show
                when={ralphSummary()}
                fallback={
                  <Show
                    when={!props.isSummaryLoading}
                    fallback={
                      <span
                        class="session-item-meta-skeleton"
                        role="status"
                        aria-label="Loading session statistics"
                      />
                    }
                  >
                    <Show
                      when={summaryStats()}
                      fallback={props.summaryFailed ? 'Statistics unavailable' : null}
                    >
                      {(summary) => (
                        <Show
                          when={!summary().filesTruncated}
                          fallback={
                            props.diffSummary?.historyLimit === 'session'
                              ? 'Session too large to summarize'
                              : 'Large change set'
                          }
                        >
                          <Show when={props.diffSummary?.historyLimit === 'subagent'}>
                            <span title="Some subagent histories were too large to include in file and token totals">
                              Partial
                            </span>
                            {' · '}
                          </Show>
                          {summary().files} file
                          {summary().files !== 1 ? 's' : ''}
                          <Show when={summary().additions > 0 || summary().deletions > 0}>
                            {' · '}
                            <span class="diff-lines-added">
                              +{formatEditCount(summary().additions)}
                            </span>{' '}
                            <span class="diff-lines-removed">
                              -{formatEditCount(summary().deletions)}
                            </span>
                          </Show>
                        </Show>
                      )}
                    </Show>
                  </Show>
                }
              >
                {(summary) => (
                  <>
                    {summary().files} file{summary().files !== 1 ? 's' : ''} changed
                    {' · '}
                    {summary().iterations} iteration{summary().iterations !== 1 ? 's' : ''}
                  </>
                )}
              </Show>
              <Show when={props.tokens !== null}>
                {' · '}
                <span>{formatSessionTokens(props.tokens!)} tokens</span>
              </Show>
              <Show when={workedDurationMs()}>
                {(durationMs) => (
                  <>
                    {' · '}
                    <span title={`${formatDuration(durationMs())} total time worked`}>
                      {formatDuration(durationMs())}
                    </span>
                  </>
                )}
              </Show>
              <Show when={sessionCost()}>
                {(cost) => (
                  <>
                    {' · '}
                    <span class="session-item-cost" title="Total cost including subagents">
                      ${cost()}
                    </span>
                  </>
                )}
              </Show>
              <Show when={modelDetails()}>
                {(details) => (
                  <span class="session-item-model-meta">
                    {' · '}
                    <FormattedModelName name={details().modelName} showFastTooltip={false} />
                    {` · ${details().reasoningLabel}`}
                  </span>
                )}
              </Show>
            </span>
            <Show when={tabLabel()}>
              {(label) => (
                <span class="session-item-editor-tab" role="img" aria-label={label()}>
                  <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
                    <path
                      d="M1.5 3.5a1 1 0 0 1 1-1h11a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1zM8 2.5v3h6.5"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.2"
                      stroke-linejoin="round"
                    />
                    <path
                      d="M2 3h6v3h6v7H2z"
                      fill={props.editorTab === 'background' ? 'none' : 'currentColor'}
                    />
                  </svg>
                </span>
              )}
            </Show>
          </span>
        </div>
      </button>
      <div class="session-item-trailing">
        <Show when={ralphStore.isRalphSession(props.session.id)}>
          <span class="session-item-ralph-tag" title="Ralph loop" aria-label="Ralph loop">
            Ralph
          </span>
        </Show>
        <Show when={showsPlanModeTag()}>
          <span class="session-item-plan-tag" title="Plan mode" aria-label="Plan mode">
            Plan
          </span>
        </Show>
        <Show when={goalStatus()}>
          {(goal) => (
            <span
              class={`session-item-queued-counter session-item-goal is-${goal()}`}
              data-goal-status={goal()}
              title={goalLabel()}
              aria-label={goalLabel()}
            >
              <UiIcon
                source={goal() === 'complete' ? clipboardCheckIcon : pasteClipboardIcon}
                class="session-item-queued-icon"
                width={16}
                height={16}
              />
            </span>
          )}
        </Show>
        <Show when={props.queuedMessageCount > 0}>
          <span
            id={queuedMessageDescriptionId}
            class="session-item-queued-counter"
            data-session-id={props.session.id}
            data-queued-message-count={props.queuedMessageCount}
            title={queuedMessageLabel()}
            aria-label={queuedMessageLabel()}
          >
            <UiIcon
              source={forwardMessageIcon}
              class="session-item-queued-icon"
              width={16}
              height={16}
            />
            <span class="session-item-queued-count">{props.queuedMessageCount}</span>
          </span>
        </Show>
        <Show when={backgroundServices() > 0}>
          <span
            class="session-item-subagents session-item-subagents-counter session-item-background-services"
            title={`${backgroundServices()} running background ${backgroundServices() === 1 ? 'service' : 'services'}`}
            aria-label={`${backgroundServices()} running background ${backgroundServices() === 1 ? 'service' : 'services'}`}
          >
            <UiIcon
              source={terminalIcon}
              class="session-item-subagents-icon"
              width={16}
              height={16}
            />
            <span class="session-item-subagents-count">{backgroundServices()}</span>
          </span>
        </Show>
        <Show when={hasSubagents() && !props.selection}>
          <button
            type="button"
            class="session-item-subagents session-item-subagents-counter"
            onClick={() => props.onOpenSubagents?.(props.session.id)}
            title={subagentLabel()}
            aria-label={subagentLabel()}
          >
            <UiIcon
              source={cableTagIcon}
              class="session-item-subagents-icon"
              width={16}
              height={16}
            />
            <span class="session-item-subagents-count">{props.subagentCount}</span>
          </button>
        </Show>
        <span
          class="session-item-age"
          title={new Date(props.session.time.updated).toLocaleString()}
        >
          {formatRelativeAge(props.session.time.updated, props.ageNow())}
        </span>
      </div>
      <Show when={showActions()}>
        <SessionActionsMenu
          session={props.session}
          state={props.actions}
          isPinned={props.isPinned}
          showOpenInSidebar
          showOpenAsEditor
          showLocationActions
          inputIdPrefix="session-rename"
          onMenuRef={(element) => {
            actionsMenuRef = element;
          }}
          onEscape={() => sessionButtonRef?.focus()}
          onTogglePinned={() => props.onTogglePinned()}
          onToggleArchive={props.onToggleArchive}
          onDelete={(sessionId) => deleteSession(sessionId)}
          onHide={props.onHide}
        />
      </Show>
    </div>
  );
}

function formatSessionTokens(tokens: number): string {
  if (tokens < 1_000) return String(tokens);
  if (tokens < 10_000) return `${(tokens / 1_000).toFixed(1)}k`;
  if (tokens < 1_000_000) return `${Math.round(tokens / 1_000)}k`;
  return `${(tokens / 1_000_000).toFixed(1)}M`;
}

function rootSessionId(sessionId: string) {
  return getSessionTreeRootId(sessionId) || sessionId;
}

function readSessionIndicatorState(sessionId: string) {
  return {
    selectedAgent: getSelectedAgentForSession(sessionId),
    completedUnread: isSessionCompletedResponseUnread(sessionId),
    interruptedUnread: isSessionInterruptedResponseUnread(sessionId),
  };
}

export function deriveSessionIndicators(
  sessions: typeof state.sessions,
  pendingBackgroundIds: ReadonlySet<string> = new Set(),
  readState?: ReadonlyMap<string, ReturnType<typeof readSessionIndicatorState>>
): SessionIndicatorSets {
  const subagentCounts = new Map<string, number>();
  const failedSessionIds = new Set(state.failedSessionIds);
  const compactingSessionIds = new Set(state.compactingSessionIds);
  for (const session of sessions) {
    if (session.time.compacting) compactingSessionIds.add(session.id);
  }
  const editorSessionIds = new Set(state.editorSessionIds);
  const ralphChildToManager = new Map<string, string>();
  const ralphManagerManualStopIds = new Set<string>();
  const childSessionIdsByParent = new Map<string, string[]>();
  const permissionIds = new Set<string>();
  for (const permission of state.permissions) {
    permissionIds.add(permission.sessionID);
    permissionIds.add(rootSessionId(permission.sessionID));
  }
  const questionIds = new Set<string>();
  for (const question of state.questions) {
    questionIds.add(question.sessionID);
    questionIds.add(rootSessionId(question.sessionID));
  }
  const questionResponsePendingIds = new Set<string>();
  for (const sessionId of state.questionResponsePendingSessionIds) {
    questionResponsePendingIds.add(sessionId);
    questionResponsePendingIds.add(rootSessionId(sessionId));
  }
  const runningIds = new Set<string>();
  const compactingIds = new Set<string>();
  const pendingIds = new Set<string>();
  const activelyRunningIds = new Set<string>();
  const failedIds = new Set<string>();
  const attentionIds = new Set<string>();
  const planReadyIds = new Set<string>();
  const newlyCompletedIds = new Set<string>();
  const descendantSubagentCountBySession = new Map<string, number>();
  const isManuallyStoppedRalphManager = (sessionId: string) =>
    ralphManagerManualStopIds.has(sessionId);
  const isFailed = (sessionId: string) => {
    if (isManuallyStoppedRalphManager(sessionId)) return false;
    if (hasActiveUsageLimit(sessionId)) return true;
    return (
      state.sessionStatus[sessionId]?.type !== 'busy' &&
      !compactingSessionIds.has(sessionId) &&
      failedSessionIds.has(sessionId)
    );
  };
  const isRunning = (sessionId: string, rootId: string) => {
    if (hasActiveUsageLimit(sessionId)) return false;
    if (permissionIds.has(rootId) || questionIds.has(rootId)) return false;
    if (questionResponsePendingIds.has(rootId)) return true;
    const ralphRun = ralphStore.getRun(rootId);
    if (ralphRun && ralphRun.status !== 'running') return false;
    const type = state.sessionStatus[sessionId]?.type;
    return (
      type === 'busy' ||
      type === 'retry' ||
      compactingSessionIds.has(sessionId) ||
      (sessionId === state.activeSessionId && isLoading())
    );
  };

  for (const run of ralphStore.getAllRuns()) {
    if (run.stopReason === 'manual_stop') {
      ralphManagerManualStopIds.add(run.config.managerSessionId);
    }
    for (const iteration of run.iterations) {
      if (iteration.childSessionId) {
        ralphChildToManager.set(iteration.childSessionId, run.config.managerSessionId);
      }
      for (const repairSessionId of iteration.repairSessionIds || []) {
        ralphChildToManager.set(repairSessionId, run.config.managerSessionId);
      }
    }
  }

  for (const session of sessions) {
    if (session.parentID) {
      const existingChildren = childSessionIdsByParent.get(session.parentID);
      if (existingChildren) existingChildren.push(session.id);
      else childSessionIdsByParent.set(session.parentID, [session.id]);
    }

    const sessionId = session.id;
    const displaySessionId = rootSessionId(sessionId);
    const failed = isFailed(sessionId);
    const hasPrompt = permissionIds.has(displaySessionId) || questionIds.has(displaySessionId);
    const needsAttention = !failed && hasPrompt;
    const running = !needsAttention && isRunning(sessionId, displaySessionId);

    if (failed) {
      if (!isManuallyStoppedRalphManager(displaySessionId)) {
        failedIds.add(displaySessionId);
      }
      failedIds.add(sessionId);
      const managerSessionId = ralphChildToManager.get(sessionId);
      if (managerSessionId && !ralphManagerManualStopIds.has(managerSessionId)) {
        failedIds.add(managerSessionId);
      }
      continue;
    }
    const sessionReadState = readState?.get(sessionId);
    if (
      (sessionReadState?.interruptedUnread ?? isSessionInterruptedResponseUnread(sessionId)) &&
      !running &&
      !needsAttention
    )
      continue;
    if (needsAttention) {
      attentionIds.add(displaySessionId);
      attentionIds.add(sessionId);
      continue;
    }
    if (running) {
      runningIds.add(displaySessionId);
      runningIds.add(sessionId);
      const compacting = compactingSessionIds.has(sessionId);
      if (compacting) {
        compactingIds.add(displaySessionId);
        compactingIds.add(sessionId);
      }
      const targetIds =
        !compacting && pendingBackgroundIds.has(sessionId) ? pendingIds : activelyRunningIds;
      targetIds.add(displaySessionId);
      targetIds.add(sessionId);
      const managerSessionId = ralphChildToManager.get(sessionId);
      if (managerSessionId && !failedIds.has(managerSessionId)) {
        runningIds.add(managerSessionId);
        if (compacting) compactingIds.add(managerSessionId);
        targetIds.add(managerSessionId);
      }
      continue;
    }
    const completedUnread =
      sessionReadState?.completedUnread ?? isSessionCompletedResponseUnread(sessionId);
    // An editor tab already shows its chat, unless the reply arrived with nobody there to read it.
    if (editorSessionIds.has(displaySessionId) && (!completedUnread || isViewAttended())) continue;
    const selectedAgent = sessionReadState
      ? sessionReadState.selectedAgent
      : getSelectedAgentForSession(sessionId);
    if (selectedAgent === 'plan') {
      // An empty session cannot contain a plan; the plan agent may have been
      // registered for it merely by selecting the session in the list.
      if (
        !isEmptySession(session) &&
        !isSkippedPlanSession(sessionId, getSessionPlanUpdatedAt(sessionId, session.time.updated))
      ) {
        planReadyIds.add(sessionId);
      }
      continue;
    }
    if (!completedUnread) continue;
    newlyCompletedIds.add(sessionId);
  }

  for (const failedId of failedIds) planReadyIds.delete(failedId);
  for (const id of compactingIds) {
    planReadyIds.delete(id);
    newlyCompletedIds.delete(id);
  }
  for (const id of pendingIds) {
    if (activelyRunningIds.has(id) || failedIds.has(id) || attentionIds.has(id))
      pendingIds.delete(id);
  }

  const countDescendants = (sessionId: string): number => {
    const cachedCount = descendantSubagentCountBySession.get(sessionId);
    if (cachedCount !== undefined) return cachedCount;

    const visiting = new Set<string>();
    const stack: Array<{ expanded: boolean; sessionId: string }> = [{ expanded: false, sessionId }];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (descendantSubagentCountBySession.has(current.sessionId)) continue;
      if (current.expanded) {
        visiting.delete(current.sessionId);
        let count = 0;
        for (const childId of childSessionIdsByParent.get(current.sessionId) || []) {
          const childCount = descendantSubagentCountBySession.get(childId);
          if (childCount !== undefined && childId !== current.sessionId) {
            count += 1 + childCount;
          }
        }
        descendantSubagentCountBySession.set(current.sessionId, count);
        continue;
      }

      visiting.add(current.sessionId);
      stack.push({ expanded: true, sessionId: current.sessionId });
      const children = childSessionIdsByParent.get(current.sessionId) || [];
      for (let index = children.length - 1; index >= 0; index -= 1) {
        const childId = children[index]!;
        if (
          childId === current.sessionId ||
          visiting.has(childId) ||
          descendantSubagentCountBySession.has(childId)
        ) {
          continue;
        }
        stack.push({ expanded: false, sessionId: childId });
      }
    }
    return descendantSubagentCountBySession.get(sessionId) ?? 0;
  };

  for (const session of sessions) {
    const count = countDescendants(session.id);
    if (count > 0) {
      subagentCounts.set(session.id, count);
    }
  }

  return {
    subagentCounts,
    permissionIds,
    questionIds,
    runningIds,
    compactingIds,
    pendingIds,
    failedIds,
    attentionIds,
    planReadyIds,
    newlyCompletedIds,
  };
}

export function isFailedSession(sessionId: string) {
  const ralphRun = ralphStore.getRun(sessionId);
  if (ralphRun?.stopReason === 'manual_stop') return false;
  if (hasActiveUsageLimit(sessionId)) return true;
  return (
    state.sessionStatus[sessionId]?.type !== 'busy' &&
    !isSessionCompacting(sessionId) &&
    state.failedSessionIds.includes(sessionId)
  );
}

export function isRunningSession(sessionId: string, compacting = isSessionCompacting(sessionId)) {
  if (hasActiveUsageLimit(sessionId)) return false;
  if (isSessionAwaitingInput(sessionId)) return false;
  const ralphRun = ralphStore.getRun(getSessionTreeRootId(sessionId) || sessionId);
  if (ralphRun && ralphRun.status !== 'running') return false;
  const type = state.sessionStatus[sessionId]?.type;
  return type === 'busy' || type === 'retry' || compacting;
}

export function isPrimarySession(session: (typeof state.sessions)[number]) {
  return !session.parentID;
}
