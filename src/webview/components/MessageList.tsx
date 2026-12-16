import {
  createRenderEffect,
  Show,
  createEffect,
  createMemo,
  createSignal,
  flush,
  onCleanup,
  onSettled,
  untrack,
  type Accessor,
} from 'solid-js';
import {
  isAbortedAssistantError,
  isPermissionRejectedToolError,
  isQuestionSkippedToolError,
} from '../../shared/error-classification';
import {
  isSessionAwaitingInput,
  state,
  isLoading,
  hasActiveQuestion,
  hasActivePermission,
  isSessionCompacting,
  loadingStartedAt,
  messageListScrollRequestKey,
  messageListScrollTargetMessageId,
  requestComposerFocus,
  requestMessageListScrollToBottom,
  getActiveUsageLimitNotice,
  isActiveSessionWorking,
  isSessionStatusWorking,
  isSessionTreeStatusWorking,
  getSessionTreeIds,
  getSessionTreeRootId,
  getPermissionGroupMembers,
  messageStructureVersion,
  messageInfoVersion,
  onBeforeMessageListScrollToBottom,
  onBeforeShowThinkingPreferenceChange,
  onBeforeShowFileDiffsPreferenceChange,
  onBeforeGroupActiveEditsPreferenceChange,
  expandThinking,
  groupActiveEdits,
  showModelPicker,
  showThinking,
  showFileDiffs,
  getChildRunsByParentId,
} from '../lib/state';
import {
  getAssistantActivityPartKey,
  getAssistantActivityGroupMap,
  isAssistantActivityPart,
  isAssistantActivityPartRunning,
  isAssistantEditActivityPart,
  isUnmatchedStepFilesPart,
  preserveAssistantActivityGroupKeys,
  shouldCompactAssistantActivityPart,
  type AssistantActivityGroupInfo,
  type AssistantActivityPart,
} from '../lib/assistant-activity';
import { isAssistantMessage, isContinuationAssistantFinish } from '../lib/message-metrics';
import {
  registerPermissionRemovalHandler,
  registerQueuedMessageRemovalHandler,
  registerTodoCollapseHandler,
  registerComposerCollapseHandler,
  registerMessageBlockRemovalHandler,
  registerInlineDiffLoadHandler,
  registerPresentationFlushHandler,
} from '../lib/message-list-layout';
import {
  getFinalAssistantTextPartId,
  isPendingEditAwaitingMerge,
  isWorkspaceDirectoryText,
  shouldShowAssistantPartInline,
} from '../lib/part-utils';
import { shouldDisplayUsageLimitNotice } from '../lib/usage-limit';
import {
  collectSessionProgress,
  getSessionPauseMapFromProgress,
  type SessionProgress,
} from '../lib/session-pauses';
import { isSessionResumeMessage, readSessionPauses } from '../../shared/session-pauses';
import { normalizeSessionTitle } from '../../shared/session-title';
import { collectSteeringMessages } from '../lib/message-steering';
import type { SteeringMessages } from '../lib/message-steering';
import type { AssistantMessage, MessageEntry, Part, ToolPart } from '../types';
import {
  hasUserMessageContent,
  parseUserMessageContent,
  projectAutomaticActionMessage,
} from './message/UserMessageContent';
import { editingMessage } from '../lib/message-edit-state';
import { hasExpandedDiffOverlay } from '../lib/diff-overlay-state';
import type { QuotaResetSection } from './ChatInput';
import {
  getPrefetchedSessionHistory,
  getSessionHistoryCursor,
  getSessionHistoryPromptCursor,
  getSessionHistoryPromptEntries,
  getSessionMessageWindowStateVersion,
  isSessionHistoryLoadFailed,
  isSessionHistoryTruncated,
  isSessionMessageWindowResetPending,
  markSessionHistoryLoadFailed,
  mergeOlderHistory,
} from '../lib/message-window';
import { loadOlderSessionHistoryPage, loadOlderSessionPrompts } from '../hooks/useOpenCode';
import { getPendingMeasuredEntranceHeight } from '../lib/measured-entrance';
import { modelSupportsReasoning } from '../lib/model-capabilities';
import { createRecordSnapshots } from '../lib/record-snapshots';
import { useMessageSnapshots } from '../lib/message-snapshots';
import { navArrowDownIcon } from '../lib/ui-icons';
import { findStuckBackgroundReason } from '../lib/background-session-status';
import { formatLabelWithProvider, formatModelName, formatVariantLabel } from '../lib/format';
import {
  collapseLeadingDuplicateFileEvents,
  collapseLeadingFileEventsInOrder,
  getTrailingFileEventSignature,
} from '../lib/message-event-collapse';
import {
  collectFileEditTotals,
  publishFileEditTotals,
  sameFileEditTotalsMap,
  type FileEditTotals,
} from '../lib/file-edit-totals';
import {
  buildPermissionRequestLookup,
  buildQuestionRequestLookup,
  samePermissionMatch,
  sameToolCallLookup,
  getToolCallLookupKey,
} from '../lib/tool-call-matching';
import {
  getAssistantErrorDetailsExpansionKey,
  getMessageBlockExpanded,
  trackMessageBlockExpansionState,
} from '../lib/tool-call-expansion-state';
import {
  ChatContentBottomFade,
  LoadingRow,
  PendingActionRows,
  StickyUserMessagePreviewCard,
  TurnNavigationRail,
} from './message-list/MessageListChrome';
import { Tooltip } from './Tooltip';
import { UiIcon } from './UiIcon';
import { EmptyChat } from './message-list/EmptyChat';
import { SessionSearch } from './message-list/SessionSearch';
import {
  getSubagentSessionIds,
  getStickyUserMessagePreview,
  getUserMessageNavigationPreviews,
  isMessageHiddenBehindStickyPreview,
  STICKY_PREVIEW_MIN_VIEWPORT_HEIGHT_PX,
  shouldShowStickyUserMessagePreview,
  type StickyUserMessagePreview,
} from './message-list/sticky-preview';
import {
  findStreamingPart,
  getCommittedVisibleTextLastPartKey,
  hasVisibleBlockingStreamingPart,
} from './message-list/streaming';
import {
  alignBlockSizeToPixel,
  buildVirtualMetrics,
  calculateVirtualRangeFromMetrics,
  getFirstVisibleMessageIndexFromVirtualMetrics,
  pruneMeasuredHeights,
  VIRTUALIZE_THRESHOLD,
  type VisibleRange,
  type VirtualMetrics,
} from './message-list/virtualization';
import { RetainedRowHeights } from './message-list/retained-row-heights';
import {
  captureExpansionScrollAnchor,
  getDistanceFromBottom,
  performScrollToBottom,
  BottomFollowMotion,
  recoverScrollAnchorDescendant,
  resolveAutoScrollOnUserScroll,
  restoreExpansionScrollAnchor as restoreExpansionScrollAnchorFromState,
  type ExpansionScrollAnchor,
} from './message-list/scrolling';
import { VirtualizedContent } from './message-list/VirtualizedContent';
import { AssistantDialogSummaryForMessage, type ModelChangeInfo } from './message-list/MessageRows';
import { FollowupSuggestions } from './message-list/FollowupSuggestions';
import { deduplicateFileEdits } from './message/AssistantMessageContent';
import {
  getLinkedToolCallKeys,
  getStandalonePermissionPrompts,
  getStandaloneQuestionPrompts,
  reconcilePendingPermissionSequence,
  type PendingPermissionSequence,
} from './message-list/pending-prompts';
import {
  getRenderedMessages,
  getVisibleThreadMessages,
  isMessageBehindStagedRevert,
  hasVisibleRunningToolPart,
} from './message-list/thread-visibility';
import {
  getLatestPlanImplementationMessageId,
  isPlanImplementationMessage,
} from './message-list/plan-actions';
import { getFollowupActionTitle } from '../../shared/followups';
import {
  sameAssistantRetryScanState,
  scanAssistantRetryStates,
  type AssistantRetryScanState,
  type AssistantRetryState,
} from './message-list/assistant-retry';
import {
  flushesAssistantDialog,
  getAssistantDialogSummaryMap,
  type AssistantDialogSummaryInfo,
} from './message-list/assistant-dialog';
import {
  getChangedInlinePreviewMessageIds,
  getAssistantFlowSpacingSize,
  getBorderedAdjacencyLayoutSegment,
  getCompactActivityDisclosureLayoutSignatures,
  getCompactActivityLayoutSignatures,
  getErrorDetailsLayoutSignatures,
  getInlinePreviewLayoutSignatures,
  getMessageBlockBoundaryMap,
  sameMessageBlockBoundaries,
  getRenderEmptyMessageIds,
  getThinkingLayoutSignatures,
  hasVisibleProjectedText,
} from './message-list/row-layout';
import {
  deriveHistoryActivity,
  deriveHistoryBoundaries,
  getFrozenSegmentBoundary,
  getHistorySegmentEnd,
  type HistoryActivity,
  type HistoryBoundaries,
  mergeSegmentMaps,
  sameFrozenSegmentBoundary,
  type FrozenSegmentBoundary,
  restrictMessageIds,
  restrictPartKeys,
  restrictStreamingProjection,
  sameChildRuns,
  sameDialogSessions,
  sameEntries,
  sameKeys,
  sameStreamingProjection,
  sameValues,
} from './message-list/history-segments';
import { isNumber, isFunction, isRecord, isString } from '../lib/runtime-values';
import { readStored, STORAGE_KEYS, writeStored } from '../lib/state-storage';
import { onAfterChatFontConfigChange, onBeforeChatFontConfigChange } from '../lib/chat-font-config';
import {
  StreamingPresentation,
  getPresentationPartKey,
} from './message-list/streaming-presentation';
import type { PresentationItem } from './message-list/streaming-presentation';
import type { StreamingLayoutProjection } from './message-list/row-layout';

type RejectedCall = Pick<ToolPart, 'sessionID' | 'messageID' | 'callID'>;
const MAX_RESTORED_REJECTIONS = 128;

function readRejectedCalls(): RejectedCall[] {
  const stored = readStored<unknown>(STORAGE_KEYS.rejectedToolCalls);
  if (!Array.isArray(stored)) return [];
  const calls: RejectedCall[] = [];
  for (const item of stored.slice(-MAX_RESTORED_REJECTIONS)) {
    if (!isRecord(item)) continue;
    const { sessionID, messageID, callID } = item;
    if (isString(sessionID) && isString(messageID) && isString(callID)) {
      calls.push({ sessionID, messageID, callID });
    }
  }
  return calls;
}

function showTruncatedHistoryBanner() {
  return !editingMessage() && isSessionHistoryTruncated(state.activeSessionId);
}

function historyLoadFailed() {
  return !editingMessage() && isSessionHistoryLoadFailed(state.activeSessionId);
}

const STICKY_PREVIEW_DISPLAY_DEBOUNCE_MS = 90;
const STICKY_PREVIEW_COLLISION_BUFFER_PX = 8;
const STICKY_NAVIGATION_SETTLE_FRAME_LIMIT = 32;
const STRUCTURAL_ANCHOR_SETTLE_FRAME_LIMIT = 24;
const NEW_TURN_ALIGNMENT_FRAME_LIMIT = 64;
const NEW_TURN_ALIGNMENT_MAX_STEP_PX = 24;
const BOTTOM_FOLLOW_SETTLE_FRAME_COUNT = 2;
const BOTTOM_FOLLOW_RESUME_GAP_MS = 1000;
// Paced text may trail the viewport by at most this much before the follower catches up.
const STREAMING_FOLLOW_MAX_LAG_PX = 64;
const WIDTH_RESIZE_SETTLE_MS = 100;
const WIDTH_RESIZE_ANCHOR_INSET_PX = 20;
const INITIAL_HISTORY_HYDRATION_BATCH_SIZE = 16;
const HISTORY_LOAD_THRESHOLD_PX = 24;
const APPEND_SCROLL_TRANSITION_MS = 180;
const APPEND_SCROLL_MAX_FRAME_MS = 20;
const EXPANSION_SCROLL_ANCHOR_WINDOW_MS = 250;
const LOADING_ROW_REAPPEAR_DELAY_MS = 600;
const LOADING_ROW_RESERVE_RELEASE_DELAY_MS = 600;
const THINKING_AUTO_EXPAND_DELAY_MS = 2_000;
// Only offer "jump to latest" when at least this much content is hidden
// below the viewport; a barely-scrolled list doesn't need the button.
const JUMP_TO_LATEST_MIN_HIDDEN_CONTENT_PX = 240;

function getFontLayoutSignature(element: HTMLElement): string {
  const styles = getComputedStyle(element);
  return JSON.stringify([styles.fontSize, styles.fontFamily]);
}

function getAssistantFlowSpacingForElements(elements: readonly Element[], gap: number): number {
  const flow = elements[0]?.parentElement;
  return getAssistantFlowSpacingSize(
    elements.map((element) => ({
      startsBordered: element.classList.contains('assistant-flow-block-starts-bordered'),
      endsBordered: element.classList.contains('assistant-flow-block-ends-bordered'),
      permissionPrompt: element.classList.contains('permission-prompt'),
      startsSummary: element.classList.contains('assistant-flow-block-starts-summary'),
    })),
    gap,
    flow
      ? Number.parseFloat(
          getComputedStyle(flow).getPropertyValue('--assistant-summary-after-bordered-gap')
        ) || 0
      : 0
  );
}

export function canWidthResizeOwnAnchor(owners: {
  bottomFollow: boolean;
  diffFocus: boolean;
  editing: boolean;
  expansion: boolean;
  history: boolean;
  stickyNavigation: boolean;
  structuralReconciliation: boolean;
}): boolean {
  return !Object.values(owners).some(Boolean);
}

type VisibleScrollAnchor = {
  messageId: string;
  top: number;
  topPad: number;
  messageTop?: number;
  activityGroupKey?: string;
  renderKey?: string;
  element?: HTMLElement;
  elementTag?: string;
  elementOrdinal?: number;
  elementText?: string;
  diffHideDeficitEpoch?: number;
};

type PaintedScrollAnchorSelection = {
  candidate: { element: HTMLElement; renderItem: HTMLElement | null; rect: DOMRect } | null;
};

type ActivityExitSummaryAnchor = {
  sessionId: string;
  element: HTMLElement;
  groupKey?: string;
  top: number;
};

function visibleRangesEqual(previous: VisibleRange, next: VisibleRange) {
  return (
    previous.start === next.start &&
    previous.end === next.end &&
    previous.topPad === next.topPad &&
    previous.bottomPad === next.bottomPad &&
    previous.coreStart === next.coreStart &&
    previous.coreEnd === next.coreEnd &&
    previous.pinnedIndex === next.pinnedIndex &&
    previous.pinnedGapStart === next.pinnedGapStart &&
    previous.pinnedGapEnd === next.pinnedGapEnd
  );
}

const EDIT_REVEAL_BOTTOM_MARGIN_PX = 12;

function waitForAnimationFrame() {
  return new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

/** The message before trailing metadata-only user records, or null when none trail it. */
function getMessageBeforeProvisionalUsers(messages: readonly MessageEntry[]): string | null {
  let index = messages.length - 1;
  while (index >= 0) {
    const { info, parts } = messages[index]!;
    if (
      info.role !== 'user' ||
      isSessionResumeMessage(parts) ||
      hasUserMessageContent(parseUserMessageContent(parts))
    ) {
      break;
    }
    index -= 1;
  }
  return index >= 0 && index < messages.length - 1 ? messages[index]!.info.id : null;
}

export function getNewlyAppendedMessageIds(
  previousIds: readonly string[],
  currentIds: readonly string[]
) {
  if (currentIds.length <= previousIds.length) return [];
  if (!previousIds.every((id, index) => currentIds[index] === id)) return [];
  return currentIds.slice(previousIds.length);
}

export function getPromptNumberMap(messages: readonly MessageEntry[]) {
  return numberPrompts(messages).numbers;
}

type PromptNumbers = {
  numbers: Map<string, number>;
  labels: Map<string, string>;
  lastNumber: number;
  turnsBySessionId: Map<string, { number: number; steeringCount: number }>;
  steering: SteeringMessages;
};

/** Carry turn identities and steering ordinals across history segment boundaries. */
function numberPrompts(messages: readonly MessageEntry[], previous?: PromptNumbers): PromptNumbers {
  const numbers = new Map<string, number>();
  const labels = new Map<string, string>();
  let promptNumber = previous?.lastNumber ?? 0;
  const turnsBySessionId = new Map(previous?.turnsBySessionId);
  const steering = collectSteeringMessages(messages, previous?.steering);
  for (const message of messages) {
    if (message.info.role !== 'user' || message.info.pendingDelivery) continue;
    if (isSessionResumeMessage(message.parts)) continue;
    if (getFollowupActionTitle(message.info, message.parts) !== null) continue;
    const parsed = parseUserMessageContent(message.parts);
    if (!hasUserMessageContent(parsed)) continue;
    if (steering.ids.has(message.info.id)) {
      const turn = turnsBySessionId.get(message.info.sessionID);
      // A partial page cannot invent a new turn for steering whose root is not loaded yet.
      if (!turn) continue;
      const steeringCount = turn.steeringCount + 1;
      turnsBySessionId.set(message.info.sessionID, { ...turn, steeringCount });
      numbers.set(message.info.id, turn.number);
      labels.set(message.info.id, `${turn.number}.${steeringCount}`);
      continue;
    }
    promptNumber += 1;
    turnsBySessionId.set(message.info.sessionID, { number: promptNumber, steeringCount: 0 });
    numbers.set(message.info.id, promptNumber);
    labels.set(message.info.id, String(promptNumber));
  }
  return { numbers, labels, lastNumber: promptNumber, turnsBySessionId, steering };
}

export function getActiveTurnMessageId(
  messages: readonly MessageEntry[],
  firstVisibleIndex: number | null,
  stickyTurnId: string | null,
  fallbackTurnId: string | null
): string | null {
  if (firstVisibleIndex === null) return stickyTurnId ?? fallbackTurnId;
  const firstVisibleMessage = messages[firstVisibleIndex];
  if (firstVisibleMessage?.info.role === 'user') return firstVisibleMessage.info.id;
  if (stickyTurnId) return stickyTurnId;
  for (let index = firstVisibleIndex; index >= 0; index -= 1) {
    if (messages[index]?.info.role === 'user') return messages[index]!.info.id;
  }
  return fallbackTurnId;
}

export function getActiveTurnNavigationMessageId(
  turns: readonly StickyUserMessagePreview[],
  viewportTurnId: string | null,
  selectedTurnId: string | null
): string | null {
  if (!selectedTurnId || !viewportTurnId) return selectedTurnId ?? viewportTurnId;
  const selectedIndex = turns.findIndex((turn) => turn.id === selectedTurnId);
  const viewportIndex = turns.findIndex((turn) => turn.id === viewportTurnId);
  return viewportIndex > selectedIndex ? viewportTurnId : selectedTurnId;
}

const retainedRowHeights = new RetainedRowHeights();

/**
 * Row gap around a block above the composer. Grouped blocks sit in `display: contents` slots,
 * so the gap belongs to the nearest ancestor that lays them out.
 */
function composerBlockRowGap(element: HTMLElement) {
  let parent = element.parentElement;
  while (parent && getComputedStyle(parent).display === 'contents') parent = parent.parentElement;
  return parent ? Number.parseFloat(getComputedStyle(parent).rowGap) || 0 : 0;
}

export function MessageList(props: { quotaResetSection?: QuotaResetSection | null } = {}) {
  const isMac = /Macintosh|Mac OS X/.test(navigator.userAgent);
  const virtualScrollRepaint = isMac
    ? 'always'
    : /Linux/.test(navigator.userAgent)
      ? 'pointer'
      : undefined;
  type HistoryLoadingOwner = { windowVersion: number };
  type PendingOlderHistoryAnchor = {
    anchor: VisibleScrollAnchor | null;
    firstMessageId: string | undefined;
    anchorIndex: number | undefined;
    generation: number;
    invalidated: boolean;
    batchNativePrependMounts?: true;
    owner: 'history' | 'edit';
    previousScrollHeight: number;
    previousScrollTop: number;
    ownershipEpoch: number;
    inputEpoch: number;
    releaseAlignment?: () => void;
    windowVersion: number;
  };

  // oxlint-disable-next-line no-unassigned-vars
  let containerRef: HTMLDivElement | undefined;
  // oxlint-disable-next-line no-unassigned-vars
  let trackRef: HTMLDivElement | undefined;
  const [autoScroll, publishAutoScroll] = createSignal(true);
  // Gestures and send requests can replace one another before Solid commits the UI.
  let followRequested = true;
  let reattachedBottom: { sessionId: string; inputEpoch: number; top: number } | null = null;
  function setAutoScroll(enabled: boolean) {
    followRequested = enabled;
    if (!enabled) reattachedBottom = null;
    publishAutoScroll(enabled);
  }
  const [showPromptNumbers, setShowPromptNumbers] = createSignal(false);
  const [suppressTimestampAnimations, setSuppressTimestampAnimations] = createSignal(false);
  // Rows clear their hover from cleanup when they unmount.
  const [workedSummaryPromptMessageId, setWorkedSummaryPromptMessageId] = createSignal<
    string | null
  >(null, { ownedWrite: true });
  const presentation = new StreamingPresentation({
    awaitingTextAdmission: (part, scope) =>
      untrack(() => {
        if (!trailingActivityTurnState().messageIds.has(part.messageID)) return false;
        const input = presentationSource();
        return !!input && input.scope === scope && input.live && !input.immediate;
      }),
    beforeExit: (keys) => {
      if (keys.size === 1) reserveActivityExitSpace([...keys][0]!);
      else reserveCollapsedActivityTraySpace(keys, true);
    },
    beforeGroup: (keys) => reserveCollapsedActivityTraySpace(keys),
    beforeTrayChange: captureTrayChange,
    beforeReplaceActivity: (key) => {
      const separator = key.lastIndexOf('\u0000');
      // Replacing an already-painted preview consumes its entrance before mounting.
      claimAssistantItemReveal(
        key.slice(0, separator),
        `active-activity:${key.slice(separator + 1)}`
      );
    },
    beforeLastExit: () => preserveActivityExitReserve(),
    afterShow: (painted) => queueMicrotask(() => requestAnimationFrame(painted)),
    afterExit: (_key, complete) => queueMicrotask(complete),
  });
  onCleanup(() => presentation.dispose());
  onCleanup(
    registerPresentationFlushHandler((sessionId) => {
      if (sessionId === state.activeSessionId) presentation.flush();
    })
  );
  const retainedActivityPartKeys = presentation.retainedActivity;
  const exitingActivityPartKeys = presentation.exitingActivity;
  const visibleActiveActivityPartKeys = presentation.visibleActivity;
  const renderedVisibleActiveActivityPartKeys = visibleActiveActivityPartKeys;
  const renderedRetainedActivityPartKeys = retainedActivityPartKeys;
  const renderedExitingActivityPartKeys = exitingActivityPartKeys;
  const hasVisibleActivityTrayRows = () =>
    visibleActiveActivityPartKeys().size > 0 ||
    retainedActivityPartKeys().size > 0 ||
    exitingActivityPartKeys().size > 0;
  const [promptNumberReadySessionIds, setPromptNumberReadySessionIds] = createSignal<
    ReadonlySet<string>
  >(new Set());
  const promptNumberLoads = new Map<
    string,
    {
      isActive: () => boolean;
      owner: { generation: number };
      windowVersion: number;
      promise: Promise<void>;
    }
  >();
  const promptNumberReadyWindowVersions = new Map<string, number>();
  let promptNumberSessionId: string | null = null;
  let promptNumberSessionWindowVersion = 0;
  let promptNumberHoldGeneration = 0;
  let timestampAnimationSuppressionTimer: ReturnType<typeof setTimeout> | undefined;
  const suppressAltMenu = /Windows/.test(navigator.userAgent);
  let altHeld = false;
  let disposed = false;

  // Imperative: reads the current list state. Callers decide when it runs, so it never subscribes
  // the effect or handler that calls it.
  function ensurePromptNumbersReady(...args: Parameters<typeof ensurePromptNumbersReadyNow>) {
    return untrack(() => ensurePromptNumbersReadyNow(...args));
  }
  function ensurePromptNumbersReadyNow(
    sessionId: string,
    generation = promptNumberHoldGeneration
  ): Promise<void> {
    const windowVersion = getSessionMessageWindowStateVersion(sessionId);
    const existing = promptNumberLoads.get(sessionId);
    if (existing?.windowVersion === windowVersion) {
      if (existing.isActive()) {
        existing.owner.generation = generation;
        return existing.promise;
      }
      promptNumberLoads.delete(sessionId);
    }

    const owner = { generation };
    let active = true;
    const ownsLoad = () =>
      !disposed &&
      altHeld &&
      owner.generation === promptNumberHoldGeneration &&
      state.activeSessionId === sessionId &&
      getSessionMessageWindowStateVersion(sessionId) === windowVersion;
    const pendingLoad = (async () => {
      try {
        while (ownsLoad() && (await loadOlderSessionPrompts(sessionId, ownsLoad))) {
          // Continue until the prompt cursor reaches the beginning of the session.
        }
        if (
          !ownsLoad() ||
          isSessionMessageWindowResetPending(sessionId) ||
          getSessionHistoryPromptCursor(sessionId)
        ) {
          return;
        }
        promptNumberReadyWindowVersions.set(sessionId, windowVersion);
        setPromptNumberReadySessionIds((current) => new Set(current).add(sessionId));
      } finally {
        active = false;
      }
    })();
    const load = pendingLoad.finally(() => {
      if (promptNumberLoads.get(sessionId)?.promise === load) promptNumberLoads.delete(sessionId);
      if (
        owner.generation !== generation &&
        ownsLoad() &&
        getSessionHistoryPromptCursor(sessionId)
      ) {
        void ensurePromptNumbersReady(sessionId, owner.generation);
      }
    });
    promptNumberLoads.set(sessionId, {
      isActive: () => active,
      owner,
      windowVersion,
      promise: load,
    });
    return load;
  }

  function promptNumbersReady(sessionId: string) {
    return (
      promptNumberReadySessionIds().has(sessionId) &&
      promptNumberReadyWindowVersions.get(sessionId) ===
        getSessionMessageWindowStateVersion(sessionId) &&
      !getSessionHistoryPromptCursor(sessionId)
    );
  }

  function showPromptNumbersForAlt() {
    if (altHeld) return;
    altHeld = true;
    if (timestampAnimationSuppressionTimer) {
      clearTimeout(timestampAnimationSuppressionTimer);
      timestampAnimationSuppressionTimer = undefined;
    }
    setSuppressTimestampAnimations(true);
    promptNumberHoldGeneration += 1;
    setShowPromptNumbers(true);
    const sessionId = state.activeSessionId;
    if (sessionId && !state.messagesLoading) void ensurePromptNumbersReady(sessionId);
  }

  function hidePromptNumbersForAlt() {
    if (!altHeld) return;
    altHeld = false;
    setShowPromptNumbers(false);
    if (timestampAnimationSuppressionTimer) clearTimeout(timestampAnimationSuppressionTimer);
    timestampAnimationSuppressionTimer = setTimeout(() => {
      timestampAnimationSuppressionTimer = undefined;
      setSuppressTimestampAnimations(false);
    }, 50);
  }

  const handleAltDown = (event: KeyboardEvent) => {
    if (event.key !== 'Alt') return;
    if (suppressAltMenu && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      event.preventDefault();
    }
    showPromptNumbersForAlt();
  };
  const handleAltUp = (event: KeyboardEvent) => {
    if (event.key !== 'Alt') return;
    if (suppressAltMenu && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      event.preventDefault();
    }
    hidePromptNumbersForAlt();
  };
  const syncAltState = (event: MouseEvent) => {
    if (event.altKey) showPromptNumbersForAlt();
    else hidePromptNumbersForAlt();
  };
  // Cancel bare Alt before the webview host forwards it to the Windows menu bar.
  window.addEventListener('keydown', handleAltDown, true);
  window.addEventListener('keyup', handleAltUp, true);
  window.addEventListener('mousemove', syncAltState);
  window.addEventListener('blur', hidePromptNumbersForAlt);
  onCleanup(() => {
    disposed = true;
    altHeld = false;
    cancelPendingScroll();
    clearActivityExitSummaryAnchor();
    if (timestampAnimationSuppressionTimer) clearTimeout(timestampAnimationSuppressionTimer);
    window.removeEventListener('keydown', handleAltDown, true);
    window.removeEventListener('keyup', handleAltUp, true);
    window.removeEventListener('mousemove', syncAltState);
    window.removeEventListener('blur', hidePromptNumbersForAlt);
  });
  createEffect(
    () => {
      const sessionId = state.activeSessionId;
      const windowVersion = sessionId ? getSessionMessageWindowStateVersion(sessionId) : 0;
      return {
        sessionId,
        windowVersion,
        needsNumbers:
          showPromptNumbers() &&
          !!sessionId &&
          !state.messagesLoading &&
          !isSessionMessageWindowResetPending(sessionId) &&
          !promptNumbersReady(sessionId),
      };
    },
    ({ sessionId, windowVersion, needsNumbers }) => {
      if (
        sessionId !== promptNumberSessionId ||
        windowVersion !== promptNumberSessionWindowVersion
      ) {
        const sessionChanged = sessionId !== promptNumberSessionId;
        promptNumberSessionId = sessionId;
        promptNumberSessionWindowVersion = windowVersion;
        if (sessionChanged) {
          promptNumberLoads.clear();
          promptNumberReadyWindowVersions.clear();
          setPromptNumberReadySessionIds(new Set<string>());
        } else if (sessionId) {
          promptNumberReadyWindowVersions.delete(sessionId);
          setPromptNumberReadySessionIds((current) => {
            if (!current.has(sessionId)) return current;
            const next = new Set(current);
            next.delete(sessionId);
            return next;
          });
        }
      }
      if (!needsNumbers || !sessionId) return;
      void ensurePromptNumbersReady(sessionId);
    }
  );
  const absolutePromptNumbersReady = createMemo(() => {
    const sessionId = state.activeSessionId;
    return (
      !!sessionId &&
      !state.messagesLoading &&
      !isSessionMessageWindowResetPending(sessionId) &&
      !getSessionHistoryPromptCursor(sessionId)
    );
  });
  const promptNumbersVisible = createMemo(() => {
    const sessionId = state.activeSessionId;
    return (
      !!sessionId &&
      showPromptNumbers() &&
      absolutePromptNumbersReady() &&
      promptNumbersReady(sessionId)
    );
  });
  const handleWorkedSummaryHoverChange = (promptMessageId: string, hovering: boolean) => {
    setWorkedSummaryPromptMessageId((current) => {
      if (hovering) return promptMessageId;
      return current === promptMessageId ? null : current;
    });
  };
  let expectedScrollTop = -1;
  let ignoreScrollUntil = 0;
  let lastObservedScrollTop = 0;
  // Direct-input epoch when lastObservedScrollTop last matched the live position.
  let lastObservedScrollInputEpoch = 0;
  // A layout clamp observed as a scroll event before the resize observer saw the growth.
  let layoutClampedScroll: { from: number; to: number; at: number; inputEpoch: number } | null =
    null;
  let pendingInitialScrollSessionId: string | null = null;
  let pendingInitialHistoryFillSessionId: string | null = null;
  const [initialPositioningSessionId, setInitialPositioningSessionId] = createSignal<string | null>(
    untrack(() => (editingMessage() ? null : state.activeSessionId))
  );
  const [openingRange, setOpeningRange] = createSignal<'tail' | 'viewport' | 'buffer'>('tail');
  const [initialFollowupRestore, setInitialFollowupRestore] = createSignal<{
    sessionId: string;
  } | null>(null);
  let initialScrollRafId = 0;
  let appendScrollRafId = 0;
  let appendScrollMessageId: string | null = null;
  let appendScrollSessionId: string | null = null;
  let pendingMeasuredAppendScroll: 'append' | 'virtualization-start' | null = null;
  let pendingMeasuredAppendAnchor: VisibleScrollAnchor | null = null;
  let pendingScrollToBottomRequest = false;
  let pendingNewTurnMessageId: string | null = null;
  let newTurnAlignmentRafId = 0;
  let newTurnReserveSessionId: string | null = null;
  let deferredScrollToBottomRequestKey: number | null = null;
  let followModeLocked = false;
  let previousStickyPreviewId: string | null = null;
  let previousStickyPreviewBounds: { top: number; bottom: number } | null = null;
  let upwardStickyHandoff: {
    preview: StickyUserMessagePreview;
    messageId: string;
    acceptsBoundaryEntry: boolean;
    sourceEntered: boolean;
    lastInputAt: number;
  } | null = null;
  let upwardStickyHandoffReleaseTimer: ReturnType<typeof setTimeout> | 0 = 0;
  let stickyJumpSettleEpoch = 0;
  const [stickyNavigationInProgress, setStickyNavigationInProgress] = createSignal(false);
  const [activeTurnNavigationTargetId, setActiveTurnNavigationTargetId] = createSignal<
    string | null
  >(null);
  let pendingTurnNavigationAnimationMessageId: string | null = null;
  let turnNavigationAnimationEpoch = 0;
  const [searchNavigationTargetId, setSearchNavigationTargetId] = createSignal<string | null>(null);
  let searchDestination: HTMLElement | null = null;
  let searchDestinationTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => {
    clearTimeout(searchDestinationTimer);
    searchDestination?.classList.remove('session-search-destination');
  });
  let editRevealEpoch = 0;
  let historyOwnedEdit: { messageId: string; sessionId: string } | null = null;
  let pendingExpansionScrollAnchor:
    | (ExpansionScrollAnchor & { resumeBottomFollow: boolean })
    | null = null;
  let stickyPreviewDebounceTimer: ReturnType<typeof setTimeout> | 0 = 0;
  let firstVisibleMessageObserver: IntersectionObserver | null = null;
  let measuredRowObserver: ResizeObserver | null = null;
  let measurementRafId = 0;
  let measurementScheduled = false;
  let pendingMeasurementAfterResize = false;
  let pendingMeasurementAfterWidthResize = false;
  let pendingMeasurementAfterContentResize = false;
  let suppressSyncScrollTop = false;
  let stickyPreviewFrameRafId = 0;
  let stickyPreviewFrameScheduled = false;
  let stickyPreviewViewportStatePending = false;
  let pendingStickyPreviewScrollTop = 0;
  let pendingStickyPreviewViewportHeight = 0;
  let stickyPreviewGeometryRefreshPending = false;
  let forceStickyPreviewGeometryRefresh = false;
  let lastScrollbarInset = -1;
  let lastContainerClientHeight = -1;
  let lastHostViewportWidth = -1;
  let lastHostViewportHeight = -1;
  let lastHostDevicePixelRatio = -1;
  let hostViewportResizeActiveUntil = Number.NEGATIVE_INFINITY;
  let lastContainerFontSignature = '';
  let lastTrackInlineSize = -1;
  let lastAutoScrolledTrackHeight = 0;
  let lastAutoScrolledBottomScrollTop = 0;
  let activityExitBottomTarget: number | null = null;
  let activityExitSummaryAnchor: ActivityExitSummaryAnchor | null = null;
  let activityExitSummaryObserver: MutationObserver | null = null;
  let activityExitSummarySettleRafId = 0;
  let activityExitSummarySettleFrames = 0;
  let activityExitHeldResponseContentSignature: string | null = null;
  let activityCollapseSettleRafId = 0;
  let lastWheelAt = Number.NEGATIVE_INFINITY;
  let lastUserScrollAt = Number.NEGATIVE_INFINITY;
  let lastUserOwnedScrollMovementAt = Number.NEGATIVE_INFINITY;
  let lastWheelUpAt = Number.NEGATIVE_INFINITY;
  let lastScrollInputAt = Number.NEGATIVE_INFINITY;
  let virtualPlaceholderReleaseBlockedUntil = Number.NEGATIVE_INFINITY;
  let directScrollInputEpoch = 0;
  let touchScrollEpoch = -1;
  let userScrollOwnershipEpoch = 0;
  let activeSessionGeneration = 0;
  let historyAnchorSettleOwner: {
    sessionId: string;
    generation: number;
    windowVersion: number;
  } | null = null;
  let previousAutoScrollEnabled = true;
  let pinnedToBottom = true;
  let activeFollowLoopSessionId: string | null = null;
  let bottomFollowSettleFrames = 0;
  let bottomFollowObservedStreaming = false;
  let bottomFollowPreservesNearBottomOffset = false;
  let bottomFollowResumePending = false;
  let restoreLayoutObserver: MutationObserver | null = null;
  let lastBottomScrollFrameAt: number | null = null;
  const activeOlderHistoryLoads = new Map<
    string,
    { generation: number; windowVersion: number; promise: Promise<void>; initialFill: boolean }
  >();
  const pendingOlderHistoryAnchors = new Map<string, PendingOlderHistoryAnchor>();
  let restoringPendingHistoryAnchor = false;
  function getCurrentPendingHistoryAnchor(sessionId: string) {
    const pendingAnchor = pendingOlderHistoryAnchors.get(sessionId);
    return pendingAnchor?.generation === activeSessionGeneration &&
      pendingAnchor.windowVersion === getSessionMessageWindowStateVersion(sessionId)
      ? pendingAnchor
      : undefined;
  }
  let pendingStructuralScrollAnchor: {
    anchor: VisibleScrollAnchor;
    sessionId: string | null;
    ownershipEpoch: number;
    preserveBottom: boolean;
    attempts: number;
    stableFrames: number;
    rafId: number;
    observer: MutationObserver | null;
  } | null = null;
  let pointerScrollOwnershipActive = false;
  let nativeScrollbarActive = false;
  let scrollTouch: { identifier: number; x: number; y: number; listeners: AbortController } | null =
    null;
  let pointerScrollRange = 0;
  let coldPrefixReserve = 0;
  let trackStartPadding = 0;
  let heldScrollFloor = 0;
  let pendingScrollFloor: MutationObserver | null = null;
  let wheelListenerPassive = true;
  let diffFocusPauseActive = false;
  let resumeAutoScrollAfterDiffFocus = false;
  let diffFocusResumeRafId = 0;
  let widthResizeActive = false;
  let widthResizeIncludesFontChange = false;
  let widthResizeSettleTimer: ReturnType<typeof setTimeout> | 0 = 0;
  let widthResizeEpoch = 0;
  let pendingWidthMeasurementPublish = false;
  let pendingWidthStickyRefresh = false;
  let pendingWidthFollowCorrection = false;
  let widthResizeAnchor: VisibleScrollAnchor | null = null;
  const [widthResizePinnedMessageId, setWidthResizePinnedMessageId] = createSignal<string | null>(
    null
  );
  let lastDetachedVisibleAnchor: VisibleScrollAnchor | null = null;
  let lastDetachedVisibleAnchorScrollTop = 0;
  let lastDetachedVisibleAnchorClientWidth = 0;
  let directMovementAnchor: { anchor: VisibleScrollAnchor; scrollTop: number } | null = null;
  let pendingWheelResizeAnchor: { anchor: VisibleScrollAnchor; scrollTop: number } | null = null;
  let detachedAnchorRefreshRafId = 0;
  let keydownDestinationRafId = 0;
  let pendingThinkingLayoutAnchor: VisibleScrollAnchor | null = null;
  let thinkingReadingAnchor: { anchor: VisibleScrollAnchor; inputEpoch: number } | null = null;
  const AUTO_SCROLL_THRESHOLD_PX = 60;
  const REATTACH_THRESHOLD_PX = 10;
  const PROGRAMMATIC_SCROLL_WINDOW_MS = 200;
  const ACTIVE_WHEEL_WINDOW_MS = 180;
  const SCROLL_INPUT_WINDOW_MS = 500;
  const OVERLAY_SCROLLBAR_HIT_WIDTH_PX = 16;
  const USER_SCROLL_IDLE_MS = 240;

  const [scrollTop, setScrollTop] = createSignal(0);
  const [fastThumbJump, setFastThumbJump] = createSignal<'measure' | 'held' | null>(null);
  const [viewportHeight, setViewportHeight] = createSignal(0);
  // Removed blocks reserve scroll range from cleanup, before layout clamps it.
  const [appendBottomReserve, setAppendBottomReserve] = createSignal(0, { ownedWrite: true });
  const [activityExitBottomReserve, setActivityExitBottomReserve] = createSignal(0);
  const [measurementVersion, setMeasurementVersion] = createSignal(0);
  const [trackLayoutVersion, setTrackLayoutVersion] = createSignal(0);
  const [stickyPreviewGeometryVersion, setStickyPreviewGeometryVersion] = createSignal(0);
  const [stickyUserMessagePreview, setStickyUserMessagePreview] =
    createSignal<StickyUserMessagePreview | null>(null);
  type StickyJump = {
    sessionId: string;
    preview: StickyUserMessagePreview;
    windowVersion: number;
    loadingOwner?: HistoryLoadingOwner;
  };
  let activeStickyJump: StickyJump | null = null;
  const [pendingStickyJump, publishStickyJump] = createSignal<StickyJump | null>(null);
  function setPendingStickyJump(jump: StickyJump | null) {
    activeStickyJump = jump;
    publishStickyJump(jump);
  }
  const displayedStickyUserMessagePreview = createMemo(
    () => pendingStickyJump()?.preview ?? stickyUserMessagePreview()
  );
  const stagedRevertBoundary = createMemo(
    () => state.sessions.find((session) => session.id === state.activeSessionId)?.revert?.messageID
  );
  createEffect(
    () => {
      const jump = pendingStickyJump();
      return (
        jump &&
        (state.activeSessionId !== jump.sessionId ||
          getSessionMessageWindowStateVersion(jump.sessionId) !== jump.windowVersion ||
          // A rewound prompt never mounts, so its jump would page to the start of the session.
          isMessageBehindStagedRevert(jump.preview.id, stagedRevertBoundary()))
      );
    },
    (stale) => {
      if (stale) cancelStickyNavigation();
    }
  );

  function stickyNavigationOwnsScroll() {
    return stickyNavigationInProgress() || pendingStickyJump() !== null;
  }
  createEffect(
    () => {
      const sessionId = state.activeSessionId;
      return sessionId ? getSessionMessageWindowStateVersion(sessionId) : null;
    },
    () => {
      if (untrack(searchNavigationTargetId)) cancelStickyNavigation();
    },
    { defer: true }
  );
  const [stickyPreviewScrollTop, setStickyPreviewScrollTop] = createSignal(0);
  const [stickyPreviewViewportHeight, setStickyPreviewViewportHeight] = createSignal(0);
  const [reserveLoadingRow, setReserveLoadingRow] = createSignal(false);
  const [showLoadingRow, setShowLoadingRow] = createSignal(false);
  const [transferredLoadingRowSessionId, setTransferredLoadingRowSessionId] = createSignal<
    string | null
  >(null);
  const [loadingRowCommittedTextKey, setLoadingRowCommittedTextKey] = createSignal<string | null>(
    null
  );
  const [trailingSummarySettled, setTrailingSummarySettled] = createSignal(true);
  const [trailingSummaryOwner, setTrailingSummaryOwner] = createSignal<{
    sessionId: string;
    messageId: string;
  } | null>(null);
  const [loadingOlderHistoryOwners, setLoadingOlderHistoryOwners] = createSignal<
    ReadonlyMap<string, HistoryLoadingOwner>
  >(new Map());
  const activeUsageLimit = createMemo(() => {
    const notice = getActiveUsageLimitNotice(state.activeSessionId);
    return notice && shouldDisplayUsageLimitNotice(notice) ? notice : null;
  });
  const isManagedChild = createMemo(() =>
    state.sessions.some((session) => session.id === state.activeSessionId && !!session.parentID)
  );
  const managedChildWorking = createMemo(() => {
    const id = state.activeSessionId;
    if (!id || !isManagedChild()) return false;
    return (
      isSessionStatusWorking(state.sessionStatus[id]) ||
      getSessionTreeIds(id).some((childId) => isSessionStatusWorking(state.sessionStatus[childId]))
    );
  });
  // The global loading flag follows the orchestration tree, including the parent
  // and siblings. A child transcript must only reflect its own work.
  const activeSessionWorking = createMemo(() =>
    isManagedChild() ? managedChildWorking() || isSessionCompacting() : isActiveSessionWorking()
  );
  const subagentsWorking = createMemo(() =>
    getSessionTreeIds(state.activeSessionId).some(
      (id) => id !== state.activeSessionId && isSessionStatusWorking(state.sessionStatus[id])
    )
  );
  const runningSubagentTitles = createMemo(
    () => {
      const sessionId = state.activeSessionId;
      const running = new Set(
        getSessionTreeIds(sessionId).filter(
          (id) => id !== sessionId && isSessionStatusWorking(state.sessionStatus[id])
        )
      );
      if (running.size === 0) return [];
      return state.sessions
        .filter((session) => running.has(session.id))
        .map((session) => normalizeSessionTitle(session.title) || 'Untitled');
    },
    { equals: (a, b) => a.length === b.length && a.every((title, index) => title === b[index]) }
  );
  const backgroundScopeIds = createMemo(() => {
    const sessionId = state.activeSessionId;
    if (!sessionId) return [];
    const scopeId = isManagedChild() ? sessionId : getSessionTreeRootId(sessionId) || sessionId;
    return [...new Set([sessionId, scopeId, ...getSessionTreeIds(scopeId)])];
  });
  const backgroundWorkPending = createMemo(() =>
    backgroundScopeIds().some((id) => {
      const status = state.sessionStatus[id];
      return status?.type === 'busy' && status.background === true;
    })
  );
  const backgroundWorkStartedAt = createMemo(() => {
    const starts = backgroundScopeIds().flatMap((id) => {
      const status = state.sessionStatus[id];
      return status?.type === 'busy' &&
        status.background &&
        status.backgroundStartedAt !== undefined
        ? [status.backgroundStartedAt]
        : [];
    });
    return starts.length > 0 ? Math.min(...starts) : undefined;
  });
  const backgroundWorkLead = createMemo(
    () => {
      for (const id of backgroundScopeIds()) {
        const status = state.sessionStatus[id];
        if (status?.type === 'busy' && status.background && status.backgroundCommand)
          return {
            command: status.backgroundCommand,
            kind: status.backgroundKind,
            sessionID: status.backgroundSessionID,
          };
      }
      return undefined;
    },
    {
      equals: (a, b) =>
        a?.command === b?.command && a?.kind === b?.kind && a?.sessionID === b?.sessionID,
    }
  );
  const backgroundWorkStuck = createMemo(() =>
    findStuckBackgroundReason(backgroundScopeIds(), state.sessionStatus)
  );
  const activePermissionReviewInFlight = createMemo(() => {
    const sessionId = state.activeSessionId;
    if (!sessionId) return false;
    const rootId = getSessionTreeRootId(sessionId) || sessionId;
    return getSessionTreeIds(rootId).some(
      (candidateSessionId) =>
        (state.sessionAutoPermissionCounts[candidateSessionId]?.inFlight ?? 0) > 0
    );
  });
  const observedVisibleMessageBounds = new Map<string, { top: number; bottom: number }>();
  const mountedMessageRows = new Map<string, HTMLDivElement>();
  const pendingMountedRowMeasurements = new Map<string, HTMLDivElement>();
  let pendingPlaceholderHydration = false;
  let mountedRowMeasurementScheduled = false;
  let batchingScrollMounts = false;
  let mountedStickyPreviewCheckPending = false;
  onCleanup(() => pendingMountedRowMeasurements.clear());
  let previousVisibleStructureSessionId: string | null = null;
  let previousVisibleStructureMessageIds: readonly string[] | null = null;
  const canonicalMessageSnapshots = useMessageSnapshots();
  // Filter the scan views once. Rows and dialogs share the same per-record
  // snapshots rather than deep-tracking every tool again for each projection.
  const messageSnapshots = createMemo(() => {
    messageStructureVersion();
    return getVisibleThreadMessages(
      canonicalMessageSnapshots(),
      state.activeSessionId,
      state.sessions
    );
  });
  const messageIds = createMemo(() => messageSnapshots().map((msg) => msg.info.id));
  const messages = createMemo(() => {
    const sessionId = state.activeSessionId;
    const snapshots = canonicalMessageSnapshots();
    const visibleSnapshots = new Set(messageSnapshots());
    // Snapshot order matches the canonical collection. Keep the original objects in rows and
    // anchors while visibility subscribes to per-message snapshots, not every nested field.
    const visibleMessages = untrack(() =>
      state.messages.filter((_entry, index) => visibleSnapshots.has(snapshots[index]!))
    );
    const currentIds = messageIds();
    // Anchor capture reads layout state such as visibleRange(), which derives from these
    // messages. Tracking it here forms a dependency cycle that Solid re-ranks forever.
    untrack(() => {
      const previousIds = previousVisibleStructureMessageIds;
      const structureChanged =
        previousIds !== null &&
        (previousIds.length !== currentIds.length ||
          previousIds.some((id, index) => id !== currentIds[index]));
      const pureAppend =
        previousIds !== null &&
        currentIds.length >= previousIds.length &&
        previousIds.every((id, index) => currentIds[index] === id);
      const nonAppendStructuralChange = structureChanged && !pureAppend;
      if (
        pureAppend &&
        previousVisibleStructureSessionId === sessionId &&
        previousIds.length > 0 &&
        previousIds.length < VIRTUALIZE_THRESHOLD &&
        currentIds.length >= VIRTUALIZE_THRESHOLD &&
        followRequested &&
        containerRef?.clientHeight
      ) {
        pendingMeasuredAppendAnchor = captureVirtualizationStart(
          previousIds,
          containerRef.getBoundingClientRect()
        );
        pendingMeasuredAppendScroll = 'virtualization-start';
      } else if (
        pureAppend &&
        structureChanged &&
        previousVisibleStructureSessionId === sessionId &&
        previousIds.length >= VIRTUALIZE_THRESHOLD &&
        followRequested &&
        visibleMessages[previousIds.length]?.info.role === 'user'
      ) {
        // The trailing summary moves into the previous answer when a prompt arrives.
        // Reading layout between its removal and remount captures a clamped viewport.
        pendingMeasuredAppendAnchor ??= captureMountedVisibleScrollAnchor();
      }
      const canCaptureAnchor =
        nonAppendStructuralChange &&
        previousVisibleStructureMessageIds !== null &&
        previousVisibleStructureSessionId === sessionId &&
        untrack(() => genericStructuralAnchorCanOwnScroll(sessionId));
      // Capture before rendering publishes the changed rows, while the old geometry is still mounted.
      const visibleAnchor = canCaptureAnchor ? captureMountedVisibleScrollAnchor() : null;
      previousVisibleStructureSessionId = sessionId;
      previousVisibleStructureMessageIds = currentIds;

      const structuralAnchor = nonAppendStructuralChange
        ? (captureLastRetainedVisibleScrollAnchor(previousIds, currentIds) ?? visibleAnchor)
        : null;
      if (structuralAnchor && !pendingStructuralScrollAnchor) {
        const preserveBottom = !!containerRef && getDistanceFromBottom(containerRef) <= 2;
        scheduleStructuralScrollAnchorRestore(structuralAnchor, sessionId, preserveBottom);
      }
      const pendingStructure = pendingStructuralScrollAnchor;
      if (structureChanged && pendingStructure) {
        queueMicrotask(() => {
          if (
            pendingStructuralScrollAnchor !== pendingStructure ||
            state.activeSessionId !== pendingStructure.sessionId ||
            userScrollOwnershipEpoch !== pendingStructure.ownershipEpoch ||
            !genericStructuralAnchorCanOwnScroll(pendingStructure.sessionId)
          ) {
            return;
          }
          restoreVisibleScrollAnchor(pendingStructure.anchor, {
            useMessageOffsetFallback: true,
            reserveBottomOverflow: pendingStructure.preserveBottom,
          });
        });
      }
    });
    return visibleMessages;
  });
  // Both derive from the same visible thread instead of refiltering the whole transcript.
  const lastAssistantID = createMemo(() => {
    const msgs = messages();
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (isAssistantMessage(msgs[i]!.info)) return msgs[i]!.info.id;
    }
    return null;
  });
  const shouldShowEmptyChat = createMemo(() => {
    if (state.messagesLoading) return false;
    const sessionId = state.activeSessionId;
    if (messages().length > 0) return false;
    if (!sessionId) return true;

    const session = state.sessions.find((candidate) => candidate.id === sessionId);
    if (!session) return false;
    if (state.queuedMessages.some((item) => item.sessionId === sessionId)) return false;
    if (isSessionAwaitingInput(sessionId)) return false;

    const statusType = state.sessionStatus[sessionId]?.type;
    if (statusType === 'busy' || statusType === 'retry') return false;

    return session.time.created === session.time.updated;
  });
  const latestPlanImplementationMessageId = createMemo(() => {
    messageInfoVersion();
    const visibleMessages = messages();
    return untrack(() => getLatestPlanImplementationMessageId(visibleMessages));
  });
  // Settled history before the last user message is derived once and reused while the trailing
  // turn streams. A sticky frozen boundary splits it again, so a new turn only rederives the
  // recent segment. Segment derivations must read their restricted views, not trailing-turn state.
  const historySegmentEnd = createMemo(() => getHistorySegmentEnd(messageSnapshots()));
  const historyMessages = createMemo(() => messages().slice(0, historySegmentEnd()), {
    equals: sameEntries,
  });
  const tailMessages = createMemo(
    () => {
      const snapshots = messageSnapshots();
      const start = historySegmentEnd();
      return messages()
        .slice(start)
        .map((entry, index) => {
          const view = snapshots[start + index]!;
          // Completed steps can use cached scan views. Unfinished steps must retain their
          // canonical identity and fine-grained fields throughout presentation and measurement.
          return view.info.role === 'assistant' && view.info.time.completed ? view : entry;
        });
    },
    { equals: sameEntries }
  );
  // Presentation probes need canonical live parts. A derived snapshot may settle after the
  // structural-version notification and cannot be the authority for an in-flight stream.
  const liveTailMessages = createMemo(() => messages().slice(historySegmentEnd()));
  const errorActionMessageID = createMemo(
    () => tailMessages().findLast((message) => isAssistantMessage(message.info))?.info.id ?? null
  );
  const frozenSegmentBoundary = createMemo<FrozenSegmentBoundary>(
    (previous = { entry: null, index: 0 }) =>
      getFrozenSegmentBoundary(messages(), historySegmentEnd(), previous),
    { equals: sameFrozenSegmentBoundary }
  );
  const createHistorySegment = (range: Accessor<readonly [number, number]>) => {
    const entries = createMemo(() => messageSnapshots().slice(...range()), { equals: sameEntries });
    const segmentIds = createMemo<ReadonlySet<string>>(
      () => new Set(entries().map((message) => message.info.id)),
      { equals: sameKeys }
    );
    // First occurrence wins, matching a forward transcript scan.
    const partsById = createMemo(() => {
      const parts = new Map<string, Part>();
      for (const message of entries()) {
        for (const part of message.parts) if (!parts.has(part.id)) parts.set(part.id, part);
      }
      return parts;
    });
    const partIds = createMemo<ReadonlySet<string>>(() => new Set(partsById().keys()), {
      equals: sameKeys,
    });
    return {
      entries,
      offset: () => range()[0],
      messageIds: segmentIds,
      partsById,
      restrictParts: (keys: Accessor<ReadonlySet<string>>) =>
        createMemo<ReadonlySet<string>>(() => restrictPartKeys(keys(), segmentIds()), {
          equals: sameKeys,
        }),
      restrictMessages: (ids: Accessor<Iterable<string>>) =>
        createMemo<ReadonlySet<string>>(() => restrictMessageIds(ids(), segmentIds()), {
          equals: sameKeys,
        }),
      restrictStreaming: (projection: Accessor<StreamingLayoutProjection>) =>
        createMemo<StreamingLayoutProjection>(
          () => restrictStreamingProjection(projection(), partIds(), segmentIds()),
          { equals: sameStreamingProjection }
        ),
    };
  };
  type HistorySegment = ReturnType<typeof createHistorySegment>;
  // Frozen history first, then recent history; each continues from the one before it.
  const historySegments: readonly HistorySegment[] = [
    createHistorySegment(() => [0, frozenSegmentBoundary().index]),
    createHistorySegment(() => [frozenSegmentBoundary().index, historySegmentEnd()]),
  ];
  const mapHistorySegments = <T,>(derive: (segment: HistorySegment, index: number) => T) =>
    historySegments.map(derive);
  /** Chains a derivation through the segments, each seeded by the previous segment's result. */
  const chainHistorySegments = <T,>(
    derive: (segment: HistorySegment, previous: Accessor<T> | null) => Accessor<T>
  ) => {
    const results: Accessor<T>[] = [];
    for (const segment of historySegments) {
      results.push(derive(segment, results.at(-1) ?? null));
    }
    return results;
  };
  const mergeHistorySegmentMaps = <T,>(maps: readonly Accessor<ReadonlyMap<string, T>>[]) =>
    createMemo(() =>
      maps.reduce<Map<string, T>>((merged, map) => mergeSegmentMaps(merged, map()), new Map())
    );
  const streamingPart = createMemo(() => {
    const streamingPartId = state.streamingPartId;
    messageStructureVersion();
    const historyParts = historySegments.map((segment) => segment.partsById());
    const tail = liveTailMessages();
    return untrack(
      () =>
        (streamingPartId &&
          historyParts
            .map((parts) => parts.get(streamingPartId))
            .find((part) => part !== undefined)) ||
        findStreamingPart(tail, streamingPartId)
    );
  });
  const streamingTextLength = createMemo(() => state.streamingText.length);
  const streamingLayoutProjection = createMemo<StreamingLayoutProjection>(
    () => {
      const partId = state.streamingPartId;
      const text = state.streamingText;
      const projectedText =
        text.trim().length === 0
          ? ''
          : isWorkspaceDirectoryText(text)
            ? '[Working directory:'
            : 'x';
      return {
        partId,
        text: projectedText,
        textByPartId: presentation.textGeometry(),
        hiddenPartKeys: presentation.hiddenParts(),
      };
    },
    {
      equals: (previous, current) =>
        previous.partId === current.partId &&
        previous.text === current.text &&
        previous.textByPartId === current.textByPartId &&
        previous.hiddenPartKeys === current.hiddenPartKeys,
    }
  );
  const historySegmentPresentation = mapHistorySegments((segment) => ({
    visibleActive: segment.restrictParts(visibleActiveActivityPartKeys),
    retained: segment.restrictParts(retainedActivityPartKeys),
    exiting: segment.restrictParts(exitingActivityPartKeys),
    hiddenParts: segment.restrictParts(() => presentation.hiddenParts()),
    streaming: segment.restrictStreaming(streamingLayoutProjection),
  }));
  // Only while it is still the last visible part of the latest, unfinished reply.
  const interruptedStreamingTextPart = createMemo(() => {
    const partId = state.interruptedStreamingPartId;
    if (!partId) return null;
    const { info, parts } = messages().at(-1) ?? {};
    if (!info || info.role !== 'assistant' || info.time.completed !== undefined || info.error)
      return null;
    const lastVisible = parts?.findLast((candidate) => shouldShowAssistantPartInline(candidate));
    return lastVisible?.id === partId ? lastVisible : null;
  });
  const visibleBlockingStreamingPart = createMemo(() => {
    const part = streamingPart();
    // Arriving text groups the preceding tool preview before its first paced chunk paints.
    // Count the queued text as visible so Thinking cannot flash for the frames between them.
    const streamingText =
      (part && (presentation.textForPart(part) || presentation.targetTextForPart(part))) ??
      state.streamingText;
    if (hasVisibleBlockingStreamingPart(streamingPart(), streamingText)) return true;
    // A history merge ends the live stream, but the reply's text is still arriving.
    return hasVisibleBlockingStreamingPart(interruptedStreamingTextPart(), '');
  });
  // History scans are tracked so they stay current whenever the untracked tail scan runs.
  const historyVisibleRunningToolPart = mapHistorySegments((segment) =>
    createMemo(() => hasVisibleRunningToolPart(segment.entries()))
  );
  const visibleRunningToolPart = createMemo(() => {
    messageStructureVersion();
    const historyRunning = historyVisibleRunningToolPart.map((running) => running());
    const tail = liveTailMessages();
    return untrack(() => historyRunning.some(Boolean) || hasVisibleRunningToolPart(tail));
  });
  // Thinking hands off only to an edit the transcript renders, so scan the same collapsed parts.
  const scanVisibleRunningInlineFileEdit = (
    entries: readonly MessageEntry[],
    initialSignature: string | null,
    keepEditInline: boolean
  ) => {
    const collapsed = collapseLeadingFileEventsInOrder(entries, initialSignature);
    return {
      running: collapsed.parts.some((parts) =>
        parts.some(
          (part, index) =>
            part.type === 'tool' &&
            (part.state.status === 'pending' || part.state.status === 'running') &&
            shouldShowAssistantPartInline(part) &&
            !isPendingEditAwaitingMerge(parts, index) &&
            isAssistantEditActivityPart(part) &&
            !shouldCompactAssistantActivityPart(part, {
              keepEditInline,
              keepReasoningInline: false,
              groupActiveEdits: !keepEditInline,
            })
        )
      ),
      trailingSignature: collapsed.trailingSignature,
    };
  };
  const historyVisibleRunningInlineFileEdit = chainHistorySegments<
    ReturnType<typeof scanVisibleRunningInlineFileEdit>
  >((segment, previous) =>
    createMemo(() =>
      scanVisibleRunningInlineFileEdit(
        segment.entries(),
        previous?.().trailingSignature ?? null,
        !groupActiveEdits()
      )
    )
  );
  const visibleRunningInlineFileEdit = createMemo(() => {
    messageStructureVersion();
    const history = historyVisibleRunningInlineFileEdit.map((scan) => scan());
    const tail = liveTailMessages();
    const keepEditInline = !groupActiveEdits();
    return untrack(
      () =>
        history.some((scan) => scan.running) ||
        scanVisibleRunningInlineFileEdit(
          tail,
          history.at(-1)?.trailingSignature ?? null,
          keepEditInline
        ).running
    );
  });
  const committedTextBlockKey = createMemo(() => {
    messageStructureVersion();
    const currentStreamingPartId = state.streamingPartId;
    const currentLoadingStartedAt = loadingStartedAt();
    const visibleMessages = messages();
    return untrack(() =>
      getCommittedVisibleTextLastPartKey(
        visibleMessages,
        currentStreamingPartId,
        currentLoadingStartedAt
      )
    );
  });
  const committedTextBlocksReappear = createMemo(() => {
    const key = committedTextBlockKey();
    return !subagentsWorking() && key !== null && loadingRowCommittedTextKey() !== key;
  });
  const messageIndexById = createMemo(() => {
    const result = new Map<string, number>();
    for (const [index, id] of messageIds().entries()) result.set(id, index);
    return result;
  });
  const historySubagentSessionIds = mapHistorySegments((segment) =>
    createMemo(() => getSubagentSessionIds(segment.entries()))
  );
  const subagentSessionIds = createMemo<ReadonlySet<string>>(
    () =>
      new Set([
        ...historySubagentSessionIds.flatMap((ids) => [...ids()]),
        ...getSubagentSessionIds(tailMessages()),
      ]),
    { equals: sameKeys }
  );
  // Older prompt pages only change numbering and positions when they add prompts the loaded
  // transcript lacks; otherwise the transcript splits like the message list.
  const olderPromptsOutsideTranscript = createMemo(
    () => {
      const sessionId = state.activeSessionId;
      const cachedPrompts = getSessionHistoryPromptEntries(sessionId);
      if (!cachedPrompts.length) return null;
      const olderPrompts = getVisibleThreadMessages(cachedPrompts, sessionId, state.sessions);
      const indexes = messageIndexById();
      const visible = messages();
      if (
        !olderPrompts.some((prompt) => {
          const index = indexes.get(prompt.info.id);
          return index === undefined || visible[index]?.info.sessionID !== prompt.info.sessionID;
        })
      ) {
        return null;
      }
      return olderPrompts.length === cachedPrompts.length ? cachedPrompts : olderPrompts;
    },
    {
      equals: (previous, next) =>
        previous === next ||
        (!!previous &&
          !!next &&
          previous.length === next.length &&
          previous.every((entry, index) => entry === next[index])),
    }
  );
  const olderPromptSnapshots = createRecordSnapshots(() => olderPromptsOutsideTranscript() ?? []);
  // Numbering, navigation and hover groups all need the same deduplicated order.
  const extendedPromptHistory = createMemo(() =>
    olderPromptsOutsideTranscript()
      ? mergeOlderHistory(messageSnapshots(), olderPromptSnapshots())
      : null
  );
  const historyPromptNumbers = chainHistorySegments<ReturnType<typeof numberPrompts>>(
    (segment, previous) => createMemo(() => numberPrompts(segment.entries(), previous?.()))
  );
  const promptNumbers = createMemo(() => {
    const extended = extendedPromptHistory();
    const history = extended ? [] : historyPromptNumbers.map((numbers) => numbers());
    const segments = extended
      ? [numberPrompts(extended)]
      : [...history, numberPrompts(tailMessages(), history.at(-1))];
    return {
      total: segments.at(-1)?.lastNumber ?? 0,
      numbers: segments.reduce(
        (merged, segment) => mergeSegmentMaps(merged, segment.numbers),
        new Map<string, number>()
      ),
      labels: segments.reduce(
        (merged, segment) => mergeSegmentMaps(merged, segment.labels),
        new Map<string, string>()
      ),
      steeringIds: new Set(segments.flatMap((segment) => [...segment.steering.ids])),
    };
  });
  const promptNumberMap = createMemo(() => promptNumbers().numbers);
  const promptNumberLabels = createMemo(() => promptNumbers().labels);
  const steeringMessageIds = createMemo<ReadonlySet<string>>(() => promptNumbers().steeringIds, {
    equals: sameKeys,
  });
  const promptGroupFirstMessageIds = createMemo(() => {
    const firstIds = new Map<number, string>();
    const groups = new Map<string, string>();
    for (const [id, number] of promptNumberMap()) {
      if (!firstIds.has(number)) firstIds.set(number, id);
      groups.set(id, firstIds.get(number)!);
    }
    return groups;
  });
  const historyNavigationPreviews = mapHistorySegments((segment) =>
    createMemo(() =>
      getUserMessageNavigationPreviews(segment.entries(), subagentSessionIds(), segment.offset())
    )
  );
  const ungroupedNavigationPreviews = createMemo(() => {
    const extended = extendedPromptHistory();
    if (extended) return getUserMessageNavigationPreviews(extended, subagentSessionIds());
    return [
      ...historyNavigationPreviews.flatMap((previews) => previews()),
      ...getUserMessageNavigationPreviews(
        tailMessages(),
        subagentSessionIds(),
        historyMessages().length
      ),
    ];
  });

  const turnNavigationPreviews = createMemo(() =>
    ungroupedNavigationPreviews().filter(
      (preview) => promptGroupFirstMessageIds().get(preview.id) === preview.id
    )
  );

  const messagePromptGroupIds = createMemo(() => {
    const entries = extendedPromptHistory() ?? messageSnapshots();
    const groups = promptGroupFirstMessageIds();
    const result = new Map<string, string>();
    let groupId: string | undefined;
    for (const entry of entries) {
      groupId = groups.get(entry.info.id) ?? groupId;
      if (groupId) result.set(entry.info.id, groupId);
    }
    return result;
  });
  // Rows clear their hover from cleanup when they unmount.
  const [hoveredTurnMessageId, setHoveredTurnMessageId] = createSignal<string | null>(null, {
    ownedWrite: true,
  });
  const [hoveredDotTurnId, setHoveredDotTurnId] = createSignal<string | null>(null, {
    ownedWrite: true,
  });
  const [hoveredResponseMessageId, setHoveredResponseMessageId] = createSignal<string | null>(
    null,
    { ownedWrite: true }
  );
  const hoveredTurnId = createMemo(() => {
    const id = hoveredTurnMessageId();
    return hoveredDotTurnId() ?? (id ? (messagePromptGroupIds().get(id) ?? null) : null);
  });
  const handleTurnHoverChange = (messageId: string, hovering: boolean) => {
    setHoveredTurnMessageId((current) =>
      hovering ? messageId : current === messageId ? null : current
    );
  };
  const handleDotHoverChange = (messageId: string, hovering: boolean) => {
    setHoveredDotTurnId((current) =>
      hovering ? messageId : current === messageId ? null : current
    );
  };
  const hoveredNavigationTurnId = createMemo(() => {
    const responseId = hoveredResponseMessageId();
    return (
      hoveredTurnId() ?? (responseId ? (messagePromptGroupIds().get(responseId) ?? null) : null)
    );
  });
  const handleResponseHoverChange = (messageId: string, hovering: boolean) => {
    setHoveredResponseMessageId((current) =>
      hovering ? messageId : current === messageId ? null : current
    );
  };
  createEffect(
    () => state.activeSessionId,
    () => {
      setHoveredTurnMessageId(null);
      setHoveredDotTurnId(null);
      setHoveredResponseMessageId(null);
    }
  );

  function clearObservedVisibleMessages() {
    observedVisibleMessageBounds.clear();
  }

  function syncObservedVisibleMessages() {
    if (!firstVisibleMessageObserver || !containerRef || shouldVirtualize()) return;
    firstVisibleMessageObserver.disconnect();
    clearObservedVisibleMessages();
    for (const row of mountedMessageRows.values()) {
      firstVisibleMessageObserver.observe(row);
    }
  }

  function cancelScheduledStickyPreviewFrame() {
    stickyPreviewFrameScheduled = false;
    stickyPreviewViewportStatePending = false;
    stickyPreviewGeometryRefreshPending = false;
    forceStickyPreviewGeometryRefresh = false;
    if (!stickyPreviewFrameRafId) return;
    cancelAnimationFrame(stickyPreviewFrameRafId);
    stickyPreviewFrameRafId = 0;
  }

  function syncViewportForcedVirtualContent() {
    if (!containerRef) return;
    const placeholders = containerRef.querySelectorAll<HTMLElement>(
      '.interactive-item-virtual-placeholder'
    );
    if (placeholders.length === 0 && viewportForcedVirtualContentMessageIds.size === 0) return;

    const containerRect = containerRef.getBoundingClientRect();
    const nextForcedMessageIds = new Set<string>();
    const retainIfVisible = (row: HTMLElement) => {
      const messageId = row.dataset.msgId;
      if (!messageId) return;
      const rect = row.getBoundingClientRect();
      if (rect.bottom > containerRect.top && rect.top < containerRect.bottom) {
        nextForcedMessageIds.add(messageId);
      }
    };
    for (const messageId of viewportForcedVirtualContentMessageIds) {
      const row = mountedMessageRows.get(messageId);
      if (row) retainIfVisible(row);
    }
    for (const row of placeholders) retainIfVisible(row);

    if (
      nextForcedMessageIds.size === viewportForcedVirtualContentMessageIds.size &&
      [...nextForcedMessageIds].every((messageId) =>
        viewportForcedVirtualContentMessageIds.has(messageId)
      )
    ) {
      return;
    }
    viewportForcedVirtualContentMessageIds.clear();
    for (const messageId of nextForcedMessageIds) {
      viewportForcedVirtualContentMessageIds.add(messageId);
    }
    setMeasurementVersion((version) => version + 1);
  }

  function flushStickyPreviewFrame() {
    stickyPreviewFrameScheduled = false;
    stickyPreviewFrameRafId = 0;
    syncViewportForcedVirtualContent();
    const viewportStatePending = stickyPreviewViewportStatePending;
    stickyPreviewViewportStatePending = false;
    const geometryRefreshPending = stickyPreviewGeometryRefreshPending;
    stickyPreviewGeometryRefreshPending = false;
    const forceRefresh = forceStickyPreviewGeometryRefresh;
    forceStickyPreviewGeometryRefresh = false;
    const viewportChanged =
      viewportStatePending &&
      (pendingStickyPreviewScrollTop !== untrack(stickyPreviewScrollTop) ||
        pendingStickyPreviewViewportHeight !== untrack(stickyPreviewViewportHeight));
    const publishGeometry = geometryRefreshPending && (!widthResizeActive || forceRefresh);

    if (geometryRefreshPending && !publishGeometry) {
      pendingWidthStickyRefresh = true;
    }

    if (viewportChanged || publishGeometry) {
      (() => {
        if (viewportChanged) {
          setStickyPreviewScrollTop(pendingStickyPreviewScrollTop);
          setStickyPreviewViewportHeight(pendingStickyPreviewViewportHeight);
        }
        if (publishGeometry) {
          setStickyPreviewGeometryVersion((version) => version + 1);
        }
      })();
      return;
    }

    if (geometryRefreshPending && widthResizeActive) {
      const current = untrack(stickyUserMessagePreview);
      if (!current || !shouldHideStickyUserMessagePreviewAfterLayout(current)) return;

      setStickyUserMessagePreview(null);
      previousStickyPreviewId = current.id;
      previousStickyPreviewBounds = null;
      if (stickyPreviewDebounceTimer) {
        clearTimeout(stickyPreviewDebounceTimer);
        stickyPreviewDebounceTimer = 0;
      }
    }
  }

  function scheduleStickyPreviewFrame() {
    if (stickyPreviewFrameScheduled) return;

    stickyPreviewFrameScheduled = true;
    const rafId = requestAnimationFrame(flushStickyPreviewFrame);
    stickyPreviewFrameRafId = stickyPreviewFrameScheduled ? rafId : 0;
  }

  function scheduleStickyPreviewViewportState(nextScrollTop: number, nextViewportHeight: number) {
    pendingStickyPreviewScrollTop = nextScrollTop;
    pendingStickyPreviewViewportHeight = nextViewportHeight;
    stickyPreviewViewportStatePending = true;
    scheduleStickyPreviewFrame();
  }

  function scheduleStickyPreviewGeometryRefresh(options?: { force?: boolean }) {
    if (options?.force) forceStickyPreviewGeometryRefresh = true;
    stickyPreviewGeometryRefreshPending = true;
    scheduleStickyPreviewFrame();
  }

  function publishPendingWidthMeasurements(options?: { preserveVisibleAnchor?: boolean }) {
    if (!pendingWidthMeasurementPublish) return false;
    const anchor = options?.preserveVisibleAnchor === false ? null : widthResizeAnchor;
    pendingWidthMeasurementPublish = false;
    if (!anchor) {
      publishMeasurementVersion(options);
      return true;
    }

    publishMeasurementVersion({ preserveVisibleAnchor: false });
    queueMicrotask(() => {
      if (disposed || !widthResizeCanOwnScroll()) {
        return;
      }
      // The final range can mount fractional rows above the reader. Align them before
      // restoring the anchor, since the resize owner has already released it.
      if (!widthResizeActive) alignRowsBeforeScrollDestination();
      restoreVisibleScrollAnchor(anchor, { useMessageOffsetFallback: true });
    });
    return true;
  }

  function finishWidthResize(epoch: number) {
    if (epoch !== widthResizeEpoch) return;
    widthResizeSettleTimer = 0;
    widthResizeActive = false;
    widthResizeIncludesFontChange = false;
    const settledAnchor = widthResizeAnchor;

    const refreshStickyPreview = pendingWidthStickyRefresh;
    const correctBottom = pendingWidthFollowCorrection;
    pendingWidthStickyRefresh = false;
    pendingWidthFollowCorrection = false;
    publishPendingWidthMeasurements();
    if (settledAnchor && widthResizeCanOwnScroll()) {
      restoreVisibleScrollAnchor(settledAnchor);
      rememberDetachedVisibleAnchor(settledAnchor);
      if (thinkingReadingAnchor?.inputEpoch !== directScrollInputEpoch) {
        rememberThinkingReadingAnchor(captureThinkingResponseAnchor(settledAnchor));
      }
    }
    widthResizeAnchor = null;
    queueMicrotask(() => {
      if (epoch === widthResizeEpoch && !widthResizeActive) {
        setWidthResizePinnedMessageId(null);
      }
    });

    if (refreshStickyPreview) {
      scheduleStickyPreviewGeometryRefresh({ force: true });
    }

    if (!correctBottom) return;
    // PageDown can restore follow inside the recent-input window. Place this
    // reflow immediately unless a newer gesture has taken ownership.
    const inputEpoch = directScrollInputEpoch;
    const canCorrectBottom = () =>
      epoch === widthResizeEpoch &&
      autoScroll() &&
      !stickyNavigationOwnsScroll() &&
      !editingMessage();
    // The settled publication can mount rows from this timer task. Re-pin after their mount
    // measurement so no task observes the followed transcript above its new bottom.
    queueMicrotask(() => {
      if (!disposed && canCorrectBottom()) {
        performScroll({ force: inputEpoch === directScrollInputEpoch, immediate: true });
      }
    });
    requestAnimationFrame(() => {
      if (!canCorrectBottom()) return;
      performScroll({ force: inputEpoch === directScrollInputEpoch, immediate: true });
      const sessionId = state.activeSessionId;
      if (sessionId) startFollowLoop(sessionId);
    });
  }

  function beginWidthResize(options?: {
    fontChanged?: boolean;
    anchor?: VisibleScrollAnchor | null;
  }) {
    const canOwnScroll = widthResizeCanOwnScroll();
    if (!canOwnScroll && widthResizeAnchor) {
      widthResizeAnchor = null;
      setWidthResizePinnedMessageId(null);
    }
    if (!widthResizeAnchor && options?.anchor && canOwnScroll) {
      widthResizeAnchor = options.anchor;
      setWidthResizePinnedMessageId(widthResizeAnchor.messageId);
      restoreWidthResizeAnchor();
    }
    if (!widthResizeAnchor && canOwnScroll) {
      const pendingWheelAnchor = pendingWheelResizeAnchor;
      const wheelAnchor = pendingWheelAnchor?.anchor ?? null;
      const containerRect = containerRef?.getBoundingClientRect();
      // A reflow can move the predicted element before this callback. Verify that native scrolling
      // reached the predicted destination rather than comparing already-invalidated geometry.
      const wheelAnchorElement = wheelAnchor ? getMountedScrollAnchorElement(wheelAnchor) : null;
      const wheelAnchorRect = wheelAnchorElement?.getBoundingClientRect();
      const wheelAnchorIsVisible = !!(
        wheelAnchor &&
        pendingWheelAnchor &&
        wheelAnchorElement &&
        containerRef?.contains(wheelAnchorElement) &&
        wheelAnchorElement.isConnected &&
        containerRect &&
        wheelAnchorRect &&
        wheelAnchorRect.bottom > containerRect.top &&
        wheelAnchorRect.top < containerRect.bottom &&
        Math.abs(containerRef.scrollTop - pendingWheelAnchor.scrollTop) <= 1
      );
      const usableWheelAnchor = wheelAnchorIsVisible ? wheelAnchor : null;
      pendingWheelResizeAnchor = null;
      const rememberedElement = lastDetachedVisibleAnchor
        ? getMountedScrollAnchorElement(lastDetachedVisibleAnchor)
        : null;
      const rememberedRect = rememberedElement?.getBoundingClientRect();
      const rememberedTargetTop = lastDetachedVisibleAnchor
        ? rememberedElement?.dataset.msgId === lastDetachedVisibleAnchor.messageId
          ? (lastDetachedVisibleAnchor.messageTop ?? lastDetachedVisibleAnchor.top)
          : lastDetachedVisibleAnchor.top
        : 0;
      const rememberedElementIsCurrent = !!(
        rememberedRect &&
        containerRect &&
        rememberedRect.bottom > containerRect.top &&
        rememberedRect.top < containerRect.bottom &&
        Math.abs(rememberedRect.top - containerRect.top - rememberedTargetTop) <= 1
      );
      const hostGeometryChanged =
        window.innerWidth !== lastHostViewportWidth ||
        window.devicePixelRatio !== lastHostDevicePixelRatio;
      const localWidthChangedWithoutMovement = !!(
        containerRef &&
        Math.abs(containerRef.scrollTop - lastDetachedVisibleAnchorScrollTop) <= 1 &&
        Math.abs(containerRef.clientWidth - lastDetachedVisibleAnchorClientWidth) > 0.5
      );
      // Host resize events arrive after layout, so a painted descendant may already be offscreen.
      const rememberedAnchor =
        lastDetachedVisibleAnchor &&
        rememberedElement &&
        (rememberedElementIsCurrent ||
          localWidthChangedWithoutMovement ||
          (hostGeometryChanged && lastDetachedVisibleAnchor.element))
          ? lastDetachedVisibleAnchor
          : null;
      // Native layout may have clamped the scroller before the host resize arrives.
      // Pair the old prefixes with the last observed position unless newer input owns it.
      const virtualAnchor =
        containerRef && shouldVirtualize()
          ? captureDetachedVisibleScrollAnchor(
              hostGeometryChanged && lastObservedScrollInputEpoch === directScrollInputEpoch
                ? lastObservedScrollTop
                : containerRef.scrollTop
            )
          : null;
      widthResizeAnchor =
        usableWheelAnchor ??
        rememberedAnchor ??
        virtualAnchor ??
        captureWidthResizeVisibleScrollAnchor();
      setWidthResizePinnedMessageId(widthResizeAnchor?.messageId ?? null);
      restoreWidthResizeAnchor();
    }
    widthResizeActive = true;
    widthResizeIncludesFontChange ||= !!options?.fontChanged;
    pendingWidthStickyRefresh = true;
    if (autoScroll()) pendingWidthFollowCorrection = true;
    const contentFollowRequired = !!(
      state.streamingPartId ||
      state.streamingText.length > 0 ||
      visibleRunningToolPart() ||
      activeSessionWorking() ||
      pendingExpansionScrollAnchor
    );
    if (!contentFollowRequired && activeFollowLoopSessionId && initialScrollRafId) {
      cancelAnimationFrame(initialScrollRafId);
      initialScrollRafId = 0;
      activeFollowLoopSessionId = null;
    }
    if (widthResizeSettleTimer) clearTimeout(widthResizeSettleTimer);
    const epoch = widthResizeEpoch;
    widthResizeSettleTimer = setTimeout(() => finishWidthResize(epoch), WIDTH_RESIZE_SETTLE_MS);
  }

  function cancelWidthResize(pinnedMessageId: string | null = null) {
    widthResizeEpoch += 1;
    if (widthResizeSettleTimer) clearTimeout(widthResizeSettleTimer);
    widthResizeSettleTimer = 0;
    widthResizeActive = false;
    widthResizeIncludesFontChange = false;
    pendingWidthMeasurementPublish = false;
    pendingWidthStickyRefresh = false;
    pendingWidthFollowCorrection = false;
    widthResizeAnchor = null;
    setWidthResizePinnedMessageId(pinnedMessageId);
  }

  function widthResizeCanOwnScroll() {
    const sessionId = state.activeSessionId;
    return canWidthResizeOwnAnchor({
      bottomFollow: autoScroll(),
      diffFocus: diffFocusPauseActive,
      editing: !!editingMessage(),
      expansion: !!pendingExpansionScrollAnchor,
      history: !!(sessionId && getCurrentPendingHistoryAnchor(sessionId)),
      stickyNavigation: stickyNavigationOwnsScroll(),
      structuralReconciliation: !!pendingStructuralScrollAnchor,
    });
  }

  function restoreWidthResizeAnchor() {
    if (!containerRef || !widthResizeAnchor || !widthResizeCanOwnScroll()) return;
    // Publishing a corrected position can synchronously change the virtual core and
    // reflow a remounted row. Settle that feedback before yielding to the next paint.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const previousTop = containerRef.scrollTop;
      restoreVisibleScrollAnchor(widthResizeAnchor);
      if (Math.abs(containerRef.scrollTop - previousTop) <= 0.5) break;
    }
  }

  /**
   * The corrected position can unmount a rewrapped row whose new height is not published yet.
   * Its spacer still has the old height, so restore the anchor again before the next paint.
   * Only resize delivery may queue this: rows it mounts are measured, and could repeat it forever.
   */
  function queueWidthResizeAnchorSettle() {
    queueMicrotask(() => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (disposed || !widthResizeActive || !containerRef) return;
        flush();
        const previousTop = containerRef.scrollTop;
        restoreWidthResizeAnchor();
        if (Math.abs(containerRef.scrollTop - previousTop) <= 0.5) return;
      }
    });
  }

  function finishWidthResizeNow() {
    if (!widthResizeActive) return;
    if (widthResizeSettleTimer) clearTimeout(widthResizeSettleTimer);
    finishWidthResize(widthResizeEpoch);
  }

  const measuredHeights = new Map<string, number>();
  const zeroHeightRenderGeometrySignatures = new Map<string, string>();
  const forcedVirtualContentMessageIds = new Set<string>();
  const viewportForcedVirtualContentMessageIds = new Set<string>();
  const measuredRowInlineSizes = new WeakMap<HTMLElement, number>();
  const widthResizeNewlyMountedRows = new WeakSet<HTMLElement>();
  const appliedRowHeightCorrections = new WeakMap<HTMLElement, number>();
  const pendingRowHeightCorrections = new Map<HTMLElement, number>();
  let rowHeightCorrectionScheduled = false;
  let rowHeightCorrectionFrame = 0;
  let lastTrackHeight = 0;
  let cachedVirtualMetrics: VirtualMetrics | null = null;
  let cachedVirtualMetricsItemIds: string[] | null = null;
  let cachedVirtualZeroIds: ReadonlySet<string> | null = null;
  let dirtyVirtualMetricsFromIndex = Number.POSITIVE_INFINITY;
  let lastVirtualContentOrigin = 0;
  let previousResizeMessageIds: readonly string[] | null = null;
  let loadingRowReappearTimer: ReturnType<typeof setTimeout> | 0 = 0;
  let loadingRowCommittedTextTimer: ReturnType<typeof setTimeout> | 0 = 0;
  let loadingRowCommittedTextTimerKey: string | null = null;
  let loadingRowReserveReleaseTimer: ReturnType<typeof setTimeout> | 0 = 0;
  let loadingRowHiddenByVisibleStream = false;
  let loadingRowReservedForMessageHydration = false;
  let appendBottomReserveTarget = 0;
  let editRemovalReserve: {
    edit: NonNullable<ReturnType<typeof editingMessage>>;
    target: number;
    inputEpoch: number;
  } | null = null;
  let appendReserveReconcileFrame = 0;
  let permissionRemovalBottomTarget: {
    createdAt: number;
    permissionIds: Set<string>;
    sessionId: string;
    scrollTop: number;
  } | null = null;

  function getVirtualContentOrigin() {
    if (!containerRef) return lastVirtualContentOrigin;
    if (!trackRef) return lastVirtualContentOrigin;

    const trackOffset =
      trackRef.getBoundingClientRect().top -
      containerRef.getBoundingClientRect().top +
      containerRef.scrollTop;
    // Synthetic/no-layout environments often return a fixed track rect while scrollTop changes.
    // That is not a content origin and must not be allowed to shift every virtual prefix.
    if (!Number.isFinite(trackOffset) || Math.abs(trackOffset) > 1) return 0;

    const trackStyles = getComputedStyle(trackRef);
    let origin = trackOffset + (Number.parseFloat(trackStyles.paddingTop) || 0);
    const historyBanner = trackRef.querySelector<HTMLElement>('.message-history-banner');
    if (historyBanner) {
      const bannerStyles = getComputedStyle(historyBanner);
      origin +=
        historyBanner.getBoundingClientRect().height +
        (Number.parseFloat(bannerStyles.marginTop) || 0) +
        (Number.parseFloat(bannerStyles.marginBottom) || 0);
    }
    if (Number.isFinite(origin)) lastVirtualContentOrigin = origin;
    return lastVirtualContentOrigin;
  }

  function getVirtualScrollTop(containerScrollTop: number) {
    return containerScrollTop - getVirtualContentOrigin();
  }

  function getContainerScrollTopForVirtualOffset(offset: number) {
    return offset + getVirtualContentOrigin();
  }

  function flushRowHeightCorrections() {
    rowHeightCorrectionScheduled = false;
    rowHeightCorrectionFrame = 0;
    if (disposed || pendingRowHeightCorrections.size === 0) return;
    // Rounding is a layout mutation too. Preserve an explicit view-change or
    // width owner without competing with ordinary measurement compensation.
    const detachedAnchor = widthResizeCanOwnScroll()
      ? (pendingThinkingLayoutAnchor ?? widthResizeAnchor)
      : null;
    // Account for pending rounding reductions before they shrink the physical scroll range.
    reconcileAppendBottomReserve();
    if (!trackRef?.querySelector('.append-scroll-bottom-reserve')) {
      for (const [element, correction] of pendingRowHeightCorrections) {
        if (!element.isConnected || correction >= (appliedRowHeightCorrections.get(element) ?? 0))
          continue;
        // A consumed reserve has no mounted spacer to grow imperatively. Commit its
        // replacement before a smaller correction can clamp the viewport backward.
        flush();
        // Effects committed above can enqueue more rounding. The mounted spacer can
        // now absorb that additional reduction before any correction writes.
        reconcileAppendBottomReserve();
        break;
      }
    }
    let changed = false;
    for (const [element, correction] of pendingRowHeightCorrections) {
      if (!element.isConnected) continue;
      if (Math.abs((appliedRowHeightCorrections.get(element) ?? 0) - correction) < 0.001) {
        continue;
      }
      if (correction > 0) {
        element.style.setProperty('--interactive-item-block-correction', `${correction}px`);
      } else {
        element.style.removeProperty('--interactive-item-block-correction');
      }
      appliedRowHeightCorrections.set(element, correction);
      changed = true;
    }
    pendingRowHeightCorrections.clear();
    if (changed && detachedAnchor && widthResizeCanOwnScroll()) {
      restoreVisibleScrollAnchor(detachedAnchor);
    }
    // A deferred correction can finish a virtual range change after the track observer followed.
    // Reconcile its bottom target before the next paint, including immediate reduced-motion follow.
    if (changed && shouldCorrectBottomAfterResize()) {
      // The range can publish another batch of rounded heights after the preview
      // settled. An empty step has no motion of its own to preserve yet.
      const emptyAppend =
        !!appendScrollRafId &&
        !!appendScrollMessageId &&
        inlinePreviewBottomFollow?.settling &&
        inlinePreviewOwnsBottom() &&
        mountedMessageRows.get(appendScrollMessageId)?.getBoundingClientRect().height === 0;
      performScroll({ force: true, duringAppend: emptyAppend });
    }
  }

  function alignRowsBeforeScrollDestination() {
    if (pendingRowHeightCorrections.size === 0) return;
    if (rowHeightCorrectionFrame) cancelAnimationFrame(rowHeightCorrectionFrame);
    flushRowHeightCorrections();
  }

  function alignMeasuredRowBlockSize(
    element: HTMLElement,
    measuredBlockSize: number,
    deferCorrection = false
  ) {
    const appliedCorrection = appliedRowHeightCorrections.get(element) ?? 0;
    const naturalBlockSize = Math.max(0, measuredBlockSize - appliedCorrection);
    const alignedBlockSize = alignBlockSizeToPixel(naturalBlockSize);
    const correction = Math.max(0, alignedBlockSize - naturalBlockSize);
    const pendingCorrection = pendingRowHeightCorrections.get(element);
    if (pendingCorrection !== undefined && Math.abs(pendingCorrection - correction) < 0.001) {
      return alignedBlockSize;
    }
    // At fractional editor zoom an integer CSS height can fall between two
    // representable sizes. Chasing ResizeObserver's last 1/64 px then flips
    // the spacer back and forth every frame. Still align new rows exactly.
    const tolerance = deferCorrection && appliedCorrection > 0 && correction > 0 ? 1 / 64 : 0.001;
    if (pendingCorrection === undefined && Math.abs(appliedCorrection - correction) <= tolerance) {
      return alignedBlockSize;
    }
    pendingRowHeightCorrections.set(element, correction);
    if (!deferCorrection && (!rowHeightCorrectionScheduled || rowHeightCorrectionFrame)) {
      // Mount and explicit layout measurements must align before paint. Deferring these by a frame
      // publishes integer prefixes while the mounted rows still have fractional heights.
      if (rowHeightCorrectionFrame) cancelAnimationFrame(rowHeightCorrectionFrame);
      rowHeightCorrectionFrame = 0;
      rowHeightCorrectionScheduled = true;
      queueMicrotask(flushRowHeightCorrections);
      return alignedBlockSize;
    }
    if (!rowHeightCorrectionScheduled) {
      rowHeightCorrectionScheduled = true;
      // A microtask still runs inside resize delivery. Correcting the observed row there
      // invalidates both its size and the shallower track observer in the same delivery loop.
      rowHeightCorrectionFrame = requestAnimationFrame(flushRowHeightCorrections);
    }
    return alignedBlockSize;
  }

  function clearLoadingRowReappearTimer() {
    if (!loadingRowReappearTimer) return;
    clearTimeout(loadingRowReappearTimer);
    loadingRowReappearTimer = 0;
  }

  function clearLoadingRowCommittedTextTimer() {
    if (loadingRowCommittedTextTimer) clearTimeout(loadingRowCommittedTextTimer);
    loadingRowCommittedTextTimer = 0;
    loadingRowCommittedTextTimerKey = null;
  }

  function clearLoadingRowReserveReleaseTimer() {
    if (!loadingRowReserveReleaseTimer) return;
    clearTimeout(loadingRowReserveReleaseTimer);
    loadingRowReserveReleaseTimer = 0;
  }

  function markVirtualMetricsDirty(messageId: string) {
    if (dirtyVirtualMetricsFromIndex === 0) return;
    const index = messageIndexById().get(messageId);
    if (!isNumber(index)) return;
    if (index < dirtyVirtualMetricsFromIndex) {
      dirtyVirtualMetricsFromIndex = index;
    }
  }

  createEffect(autoScroll, (enabled) => {
    if (enabled && !previousAutoScrollEnabled) {
      lastAutoScrolledTrackHeight = trackRef?.getBoundingClientRect().height ?? lastTrackHeight;
    }
    previousAutoScrollEnabled = enabled;
  });

  const rowHeightSessionKey = () => {
    const sessionId = state.activeSessionId;
    return sessionId ? `${sessionId}:${getSessionMessageWindowStateVersion(sessionId)}` : null;
  };
  let estimatedHeightSessionKey: string | null = null;
  let restoredRowHeights: Map<string, number> | null = null;
  const estimatedRowHeights = createMemo(() => {
    const sessionKey = rowHeightSessionKey();
    if (estimatedHeightSessionKey !== sessionKey) {
      estimatedHeightSessionKey = sessionKey;
      restoredRowHeights = null;
    }
    return (restoredRowHeights ??= retainedRowHeights.restore(sessionKey, messageIds()));
  });
  let lastVirtualSnapshot: {
    sessionKey: string;
    itemIds: string[];
    metrics: VirtualMetrics;
  } | null = null;
  function retainVirtualSnapshot() {
    if (!lastVirtualSnapshot) return;
    const { sessionKey, itemIds, metrics } = lastVirtualSnapshot;
    retainedRowHeights.remember(sessionKey, itemIds, metrics);
    lastVirtualSnapshot = null;
  }
  onCleanup(retainVirtualSnapshot);
  const claimedEntranceMessageIds = new Set<string>();
  const revealedFlowItemKeys = new Map<string, Set<string>>();

  // Eager computation: entering ids must be captured per update flush. A lazy memo
  // would collapse "appended while scrolled up" and "scrolled back down" into one
  // recompute and wrongly animate the off-screen message when it mounts.
  const [enteringMessageIds, setEnteringMessageIds] = createSignal<ReadonlySet<string>>(new Set());
  let entranceSessionId: string | null = null;
  let previousEntranceMessageIds: readonly string[] = [];
  let awaitingInitialTranscriptPopulation = false;
  let revealSessionId: string | null = null;
  let assistantItemRevealReady = false;
  let assistantItemRevealReadyVersion = 0;

  function syncAssistantItemRevealSession(sessionId: string | null) {
    if (revealSessionId === sessionId) return;
    revealSessionId = sessionId;
    revealedFlowItemKeys.clear();
    assistantItemRevealReady = false;
    assistantItemRevealReadyVersion += 1;
  }

  function scheduleAssistantItemRevealReady(sessionId: string | null) {
    const version = ++assistantItemRevealReadyVersion;
    queueMicrotask(() => {
      if (version !== assistantItemRevealReadyVersion || state.activeSessionId !== sessionId)
        return;
      assistantItemRevealReady = true;
    });
  }

  createEffect(
    () => [state.activeSessionId, messageIds()] as const,
    ([sessionId, currentMessageIds]) => {
      if (sessionId !== entranceSessionId) {
        entranceSessionId = sessionId;
        previousEntranceMessageIds = currentMessageIds;
        awaitingInitialTranscriptPopulation = currentMessageIds.length === 0;
        claimedEntranceMessageIds.clear();
        syncAssistantItemRevealSession(sessionId);
        if (!awaitingInitialTranscriptPopulation) {
          scheduleAssistantItemRevealReady(sessionId);
        }
        setEnteringMessageIds(new Set<string>());
        return;
      }

      if (awaitingInitialTranscriptPopulation && currentMessageIds.length > 0) {
        awaitingInitialTranscriptPopulation = false;
        previousEntranceMessageIds = currentMessageIds;
        assistantItemRevealReady = false;
        scheduleAssistantItemRevealReady(sessionId);
        setEnteringMessageIds(new Set<string>());
        return;
      }

      // Only animate appends in unmeasured lists. A height animation would feed
      // intermediate sizes into virtual metrics while bottom-follow is settling.
      const appendedMessageIds = followRequested
        ? getNewlyAppendedMessageIds(previousEntranceMessageIds, currentMessageIds)
        : [];
      if (appendedMessageIds.length > 0 && currentMessageIds.length >= VIRTUALIZE_THRESHOLD) {
        pendingMeasuredAppendScroll ??= 'append';
        if (!appendScrollRafId) appendScrollMessageId = appendedMessageIds[0]!;
        pendingMeasuredAppendAnchor ??= untrack(captureVisibleScrollAnchor);
      }
      const appendedIds = currentMessageIds.length < VIRTUALIZE_THRESHOLD ? appendedMessageIds : [];
      previousEntranceMessageIds = currentMessageIds;
      setEnteringMessageIds(new Set(appendedIds));
    }
  );

  createEffect(messageIds, (ids) => {
    const currentIds = new Set(ids);
    for (const id of claimedEntranceMessageIds) {
      if (!currentIds.has(id)) claimedEntranceMessageIds.delete(id);
    }
    for (const id of revealedFlowItemKeys.keys()) {
      if (!currentIds.has(id)) revealedFlowItemKeys.delete(id);
    }
  });

  function claimMessageEntrance(messageId: string) {
    if (!enteringMessageIds().has(messageId) || claimedEntranceMessageIds.has(messageId)) {
      return false;
    }
    claimedEntranceMessageIds.add(messageId);
    return true;
  }

  function claimAssistantItemReveal(messageId: string, renderKey: string) {
    // A row can claim its initial parts before the session effect applies.
    syncAssistantItemRevealSession(state.activeSessionId);
    let keys = revealedFlowItemKeys.get(messageId);
    if (!keys) {
      keys = new Set();
      revealedFlowItemKeys.set(messageId, keys);
    }
    if (keys.has(renderKey)) return false;
    keys.add(renderKey);
    // Claim history mounted by the thumb without playing a streamed entrance.
    return (
      assistantItemRevealReady && (!nativeScrollbarActive || mountedMessageRows.has(messageId))
    );
  }

  let inlinePreviewLayoutAnchor: { anchor: VisibleScrollAnchor; inputEpoch: number } | null = null;
  let hiddenPreviewPrompt: { anchor: VisibleScrollAnchor; inputEpoch: number } | null = null;
  function captureInlinePreviewAnchor(container: HTMLElement): VisibleScrollAnchor | null {
    // Hiding a diff above the first visible prompt can expose the end of the previous
    // turn. Don't switch turns when showing it again if the prompt is still in place.
    const saved = hiddenPreviewPrompt;
    if (!showFileDiffs() && saved?.inputEpoch === directScrollInputEpoch) {
      const element = getMountedScrollAnchorElement(saved.anchor);
      if (element && Math.abs(mountedAnchorDelta(saved.anchor, element, container)) <= 1) {
        return saved.anchor;
      }
    }
    return (
      captureExactPaintedVisibleScrollAnchor(0, false, true) ??
      captureDetachedVisibleScrollAnchor(container.scrollTop)
    );
  }
  const heldPreviewRows = new Map<HTMLElement, string>();
  function releaseHeldPreviewRows() {
    for (const [row, messageId] of heldPreviewRows) {
      if (!inlineDiffHeightHolds.has(messageId)) row.style.removeProperty('min-height');
    }
    heldPreviewRows.clear();
  }
  onCleanup(
    onBeforeShowFileDiffsPreferenceChange(() => {
      if (nativeScrollbarActive) {
        // The fixed track keeps the thumb stable, but hiding a viewport of previews can
        // leave every row above it. Keep the space on the rows, not below the transcript.
        if (showFileDiffs()) {
          const previews = [...mountedMessageRows]
            .filter(([, row]) => row.querySelector('.file-change-inline-diffs'))
            .map(([messageId, row]) => ({
              messageId,
              row,
              height: row.getBoundingClientRect().height,
            }));
          for (const { messageId, row, height } of previews) {
            heldPreviewRows.set(row, messageId);
            row.style.minHeight = `${height}px`;
          }
        } else {
          releaseHeldPreviewRows();
        }
        return;
      }
      // Capture at the mutation boundary, before preview removal can clamp the
      // browser's range. This must not depend on reactive effect scheduling.
      const anchor =
        containerRef?.isConnected && !autoScroll()
          ? captureInlinePreviewAnchor(containerRef)
          : null;
      hiddenPreviewPrompt =
        showFileDiffs() && anchor?.element?.classList.contains('user-message-card')
          ? { anchor: { ...anchor, element: undefined }, inputEpoch: directScrollInputEpoch }
          : null;
      if (anchor && showFileDiffs() && appendBottomReserve() === 0) {
        anchor.diffHideDeficitEpoch = directScrollInputEpoch;
      }
      inlinePreviewLayoutAnchor = anchor ? { anchor, inputEpoch: directScrollInputEpoch } : null;
      // An edit flushed with the toggle can invalidate other rows after the range clamps.
      // All passes in this batch need the same pre-toggle anchor.
      if (anchor) {
        requestAnimationFrame(() => {
          if (inlinePreviewLayoutAnchor?.anchor === anchor) inlinePreviewLayoutAnchor = null;
        });
      }
    })
  );
  const inlinePreviewLayoutSignatures = createMemo(() =>
    getInlinePreviewLayoutSignatures(messages(), showFileDiffs())
  );
  let previousInlinePreviewLayoutSignatures = new Map<string, string>();
  let previousCompactActivityLayoutSignatures = new Map<string, string>();
  const [changedLayoutAnchor, setChangedLayoutAnchor] = createSignal<VisibleScrollAnchor | null>(
    null
  );
  let changedLayoutAnchorInputEpoch = -1;
  let hydratedInputDestination: VisibleScrollAnchor | null = null;
  let nativeKeyScrollEpoch = -1;
  let resumeChangedLayoutAnchor: ((source?: 'mount') => void) | null = null;
  // True from a detached settle pass run as a frame callback until that frame has painted.
  let changedLayoutSettledThisFrame = false;
  let changedLayoutFrameEnd: MessageChannel | null = null;
  function markChangedLayoutSettledThisFrame() {
    changedLayoutSettledThisFrame = true;
    if (!changedLayoutFrameEnd) {
      changedLayoutFrameEnd = new MessageChannel();
      changedLayoutFrameEnd.port1.addEventListener('message', () => {
        changedLayoutSettledThisFrame = false;
      });
      changedLayoutFrameEnd.port1.start();
    }
    // Tasks posted from a frame callback run only after that frame's rendering.
    changedLayoutFrameEnd.port2.postMessage(null);
  }
  onCleanup(() => {
    changedLayoutFrameEnd?.port1.close();
    changedLayoutFrameEnd = null;
  });
  let deferredLayoutInputAnchor: {
    anchor: VisibleScrollAnchor;
    scrollTop: number;
    inputEpoch: number;
    sessionId: string | null;
  } | null = null;
  function cancelDeferredLayoutAnchor(
    preserveDestination = false,
    previousEpoch = directScrollInputEpoch - 1
  ) {
    const previousInputAnchor = deferredLayoutInputAnchor;
    const anchor = untrack(changedLayoutAnchor);
    deferredLayoutInputAnchor =
      preserveDestination &&
      pendingInlineDiffLoads.size > 0 &&
      anchor &&
      changedLayoutAnchorInputEpoch === previousEpoch
        ? {
            anchor,
            // Passive wheel delivery may already include the native movement.
            // The last observed coordinate still describes the retained destination.
            scrollTop: lastObservedScrollTop,
            inputEpoch: directScrollInputEpoch,
            sessionId: state.activeSessionId,
          }
        : preserveDestination &&
            previousInputAnchor?.inputEpoch === previousEpoch &&
            previousInputAnchor.sessionId === state.activeSessionId
          ? { ...previousInputAnchor, inputEpoch: directScrollInputEpoch }
          : null;
    if (!anchor && !resumeChangedLayoutAnchor) return;
    changedLayoutAnchorInputEpoch = -1;
    hydratedInputDestination = null;
    resumeChangedLayoutAnchor = null;
    setChangedLayoutAnchor(null);
  }
  let inlinePreviewBottomFollow: {
    sessionId: string;
    inputEpoch: number;
    /** False while it only waits for details. Other growth then follows normally. */
    settling: boolean;
    resume: (source: 'mount' | 'release') => void;
  } | null = null;
  function inlinePreviewOwnsBottom() {
    return (
      inlinePreviewBottomFollow?.sessionId === state.activeSessionId &&
      inlinePreviewBottomFollow.inputEpoch === directScrollInputEpoch
    );
  }
  const pendingInlineDiffLoads = new Set<object>();
  // A remount can rewrap the prose before the preview body is available. Retain
  // the rest of the loaded row (including gaps) before pixel alignment.
  const inlineDiffFootprints = new Map<string, { width: number; nonProse: number }>();
  function inlineDiffProseHeight(row: HTMLElement) {
    let height = 0;
    for (const block of row.querySelectorAll('.assistant-message-flow-item > .rendered-markdown')) {
      height += block.getBoundingClientRect().height;
    }
    return height;
  }
  function rememberInlineDiffFootprint(
    row: HTMLElement,
    messageId: string,
    measuredHeight: number
  ) {
    if (!previousInlinePreviewLayoutSignatures.has(messageId)) return;
    const naturalHeight = measuredHeight - (appliedRowHeightCorrections.get(row) ?? 0);
    const width = measuredRowInlineSizes.get(row);
    if (
      width &&
      naturalHeight > 0 &&
      !heldPreviewRows.has(row) &&
      row.querySelector('.file-change-inline-diffs')
    ) {
      const prose = inlineDiffProseHeight(row);
      if (prose > 0 && prose < naturalHeight) {
        inlineDiffFootprints.set(messageId, { width, nonProse: naturalHeight - prose });
        return;
      }
    }
    inlineDiffFootprints.delete(messageId);
  }
  const inlineDiffHeightHolds = new Map<
    string,
    { loads: Set<object>; height: number; followEpoch: number | null; generation: number }
  >();
  const pendingDiffReleases = new Set<string>();
  function releaseInlineDiffHeights() {
    const releasing = [...pendingDiffReleases];
    pendingDiffReleases.clear();
    if (disposed) return;
    const rows = [];
    for (const messageId of releasing) {
      const hold = inlineDiffHeightHolds.get(messageId);
      if (!hold || hold.loads.size) continue;
      inlineDiffHeightHolds.delete(messageId);
      const element = mountedMessageRows.get(messageId);
      if (!element?.isConnected || heldPreviewRows.has(element)) continue;
      if (hold.height > 0) {
        reserveInlineDiffHeightRelease(element);
        // Publishing reserve may admit another deferred load on this row.
        if (inlineDiffHeightHolds.has(messageId)) continue;
        element.style.removeProperty('min-height');
      }
      // A live edit can hydrate long after its summary settled, without a setting
      // change owning the bottom. Only replace a settled view: a moving append or
      // a reader who took over during the request keeps their own destination.
      if (
        hold.followEpoch === directScrollInputEpoch &&
        hold.generation === activeSessionGeneration &&
        !inlinePreviewOwnsBottom() &&
        canPreserveFollowPrefix() &&
        !bottomFollowMotion.active &&
        distanceFromBottom() > untrack(appendBottomReserve) + 1
      ) {
        startInlinePreviewBottomFollow('live-edit');
      }
      rows.push({ element, messageId });
    }
    // Publish the whole loaded batch before range reconciliation can evict a
    // sibling and overwrite its measured height with the short summary.
    if (rows.length) measureMountedRows(rows);
    resumeChangedLayoutAnchor?.();
  }
  let pendingPreviewMount: { element: HTMLElement; messageId: string } | null = null;
  function onInlineDiffMount(element: HTMLElement, messageId: string) {
    if (!inlineDiffHeightHolds.has(messageId)) {
      // An inline edit can commit before the first paced text tick. Use the idle
      // spring's first step in this layout, before an already queued frame reader.
      if (followRequested && !bottomFollowMotion.active && !initialPositioningSessionId()) {
        const epoch = directScrollInputEpoch;
        const sessionId = state.activeSessionId;
        queueMicrotask(() => {
          const growingAppend =
            appendScrollSessionId === sessionId && appendScrollMessageId === messageId;
          if (
            !sessionId ||
            sessionId !== state.activeSessionId ||
            !element.isConnected ||
            epoch !== directScrollInputEpoch ||
            !canPreserveFollowPrefix(growingAppend) ||
            inlinePreviewOwnsBottom() ||
            bottomFollowResumePending ||
            pendingNewTurnMessageId ||
            bottomFollowMotion.active ||
            reducedMotion() ||
            distanceFromBottom() <= STREAMING_FOLLOW_MAX_LAG_PX
          )
            return;
          // Charge at most one frame of idle time. The queued rAF continues
          // from this timeline tick, not from a second, overlapping interval.
          const frame = Number(document.timeline?.currentTime ?? performance.now());
          const elapsedMs = Math.min(16, frame - lastBottomMotionAt);
          if (elapsedMs <= 0) return;
          // Hand the new row to the spring now rather than spending another
          // paint easing towards the original, nearly empty append target.
          if (growingAppend) cancelAppendScrollTransition();
          startFollowLoop(sessionId);
          performScroll({ elapsedMs });
          if (bottomFollowMotion.active) lastBottomScrollFrameAt = frame;
        });
      }
      return;
    }
    inlinePreviewBottomFollow?.resume('mount');
    if (!resumeChangedLayoutAnchor) return;
    const queued = pendingPreviewMount !== null;
    pendingPreviewMount = { element, messageId };
    if (queued) return;
    const sessionId = state.activeSessionId;
    const inputEpoch = directScrollInputEpoch;
    const ownershipEpoch = userScrollOwnershipEpoch;
    queueMicrotask(() => {
      const mount = pendingPreviewMount;
      pendingPreviewMount = null;
      const anchor = untrack(changedLayoutAnchor);
      if (
        !disposed &&
        mount &&
        anchor &&
        resumeChangedLayoutAnchor &&
        sessionId === state.activeSessionId &&
        inputEpoch === directScrollInputEpoch &&
        ownershipEpoch === userScrollOwnershipEpoch &&
        changedLayoutAnchorInputEpoch === inputEpoch &&
        !autoScroll() &&
        !pointerScrollOwnershipActive &&
        !editingMessage() &&
        !stickyNavigationOwnsScroll() &&
        !diffFocusPauseActive &&
        !pendingExpansionScrollAnchor &&
        !pendingStructuralScrollAnchor &&
        mountedMessageRows.get(mount.messageId)?.contains(mount.element)
      ) {
        // Partial growth before a gesture belongs to its native handoff. Once the
        // gesture has established a destination, align it on every sibling commit.
        if (
          anchor === hydratedInputDestination ||
          !inlineDiffHeightHolds.get(mount.messageId)?.loads.size
        )
          restoreVisibleScrollAnchor(anchor, {
            useMessageOffsetFallback: true,
            reserveBottomOverflow: true,
          });
        // Otherwise the settle pass owns it. Frame-published details can commit after that
        // pass already ran in this frame; the pass then repeats before paint.
        else resumeChangedLayoutAnchor('mount');
      }
    });
  }
  onCleanup(
    registerInlineDiffLoadHandler((sessionId, messageId) => {
      if (getSessionTreeRootId(sessionId) !== getSessionTreeRootId(state.activeSessionId ?? ''))
        return;
      const token = {};
      pendingInlineDiffLoads.add(token);
      const hold = inlineDiffHeightHolds.get(messageId) ?? {
        loads: new Set<object>(),
        height: measuredHeights.get(messageId) ?? 0,
        followEpoch: followRequested && pinnedToBottom ? directScrollInputEpoch : null,
        generation: activeSessionGeneration,
      };
      hold.loads.add(token);
      inlineDiffHeightHolds.set(messageId, hold);
      const row = mountedMessageRows.get(messageId);
      if (row && hold.height > 0) row.style.minHeight = `${hold.height}px`;
      return () => {
        pendingInlineDiffLoads.delete(token);
        hold.loads.delete(token);
        // Finish after the loaded diff replaces its summary, including a same-batch reload.
        if (!pendingDiffReleases.size) queueMicrotask(releaseInlineDiffHeights);
        pendingDiffReleases.add(messageId);
        inlinePreviewBottomFollow?.resume('release');
      };
    }, onInlineDiffMount)
  );
  function reserveInlineDiffHeightRelease(row: HTMLElement) {
    if (!containerRef || inlinePreviewOwnsBottom()) return;
    const bounds = row.getBoundingClientRect();
    if (bounds.bottom <= containerRef.getBoundingClientRect().top) return;
    const styles = getComputedStyle(row);
    let bottom =
      bounds.top +
      (Number.parseFloat(styles.borderTopWidth) || 0) +
      (Number.parseFloat(styles.paddingTop) || 0);
    for (const child of row.children) {
      const childStyles = getComputedStyle(child);
      if (
        childStyles.display === 'none' ||
        (childStyles.position !== 'static' && childStyles.position !== 'relative')
      )
        continue;
      bottom = Math.max(
        bottom,
        child.getBoundingClientRect().bottom + (Number.parseFloat(childStyles.marginBottom) || 0)
      );
    }
    const naturalHeight =
      bottom -
      bounds.top +
      (Number.parseFloat(styles.paddingBottom) || 0) +
      (Number.parseFloat(styles.borderBottomWidth) || 0) +
      (appliedRowHeightCorrections.get(row) ?? 0);
    const lost = bounds.height - naturalHeight;
    if (lost <= 0.5) return;
    if (pointerScrollOwnershipActive) {
      reserveHeldScrollbarRange(lost);
    } else {
      const shortfall =
        containerRef.scrollTop - (containerRef.scrollHeight - containerRef.clientHeight - lost);
      if (shortfall <= 0.5) return;
      appendBottomReserveTarget = containerRef.scrollTop;
      setAppendBottomReserve((reserve) => reserve + Math.ceil(shortfall));
    }
    // Completion can remove the status card while this hold still supplies its height.
    // Publish the replacement space before releasing the hold, not after a browser clamp.
    flush();
  }
  // Unmounted rows remain provisional. Measure the mounted range exactly before paint rather
  // than mounting the entire initial page just to establish its offscreen heights.
  const shouldMeasureRows = createMemo(() => messages().length >= VIRTUALIZE_THRESHOLD);

  function hasUnmeasuredMountedRows() {
    const zeroHeightIds = knownZeroHeightMessageIds();
    for (const [id, row] of mountedMessageRows) {
      if (
        !measuredHeights.has(id) &&
        !zeroHeightIds.has(id) &&
        !row.classList.contains('interactive-item-virtual-placeholder')
      )
        return true;
    }
    return false;
  }

  const shouldVirtualize = shouldMeasureRows;

  function captureVirtualizationStart(
    previousIds: readonly string[],
    viewport: DOMRect
  ): VisibleScrollAnchor | null {
    // All previous rows are still mounted. Read them once before range selection drops the
    // head: below the threshold a width change does not refresh their measured heights.
    let anchor: VisibleScrollAnchor | null = null;
    for (const messageId of previousIds) {
      const row = mountedMessageRows.get(messageId);
      if (!row?.isConnected || row.classList.contains('interactive-item-virtual-placeholder'))
        continue;
      const rect = row.getBoundingClientRect();
      if (rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom && !anchor) {
        anchor = { messageId, top: rect.top - viewport.top, topPad: 0 };
      }
      if ((inlineDiffHeightHolds.get(messageId)?.height ?? 0) > 0) continue;
      if (rect.height > 0) {
        const naturalHeight = rect.height - (appliedRowHeightCorrections.get(row) ?? 0);
        measuredHeights.set(messageId, alignBlockSizeToPixel(naturalHeight));
      } else {
        // Only the current projection can certify a zero.
        measuredHeights.delete(messageId);
      }
    }
    dirtyVirtualMetricsFromIndex = 0;
    return anchor;
  }

  createEffect(messageIds, (currentMessageIds) => {
    const idsChanged =
      previousResizeMessageIds !== null &&
      (previousResizeMessageIds.length !== currentMessageIds.length ||
        previousResizeMessageIds.some((id, index) => id !== currentMessageIds[index]));
    previousResizeMessageIds = currentMessageIds;
    if (idsChanged && untrack(() => state.activeSessionId)) {
      // Yield to both the message and virtual-range reconciliations, but still correct before paint.
      queueMicrotask(() => {
        queueMicrotask(() => {
          restorePendingHistoryAnchorIfMounted();
        });
      });
    }
    if (idsChanged && widthResizeActive) {
      cancelWidthResize();
      scheduleStickyPreviewGeometryRefresh({ force: true });
    }
    if (pruneMeasuredHeights(measuredHeights, currentMessageIds)) {
      setMeasurementVersion((version) => version + 1);
    }
    const currentMessageIdSet = new Set(currentMessageIds);
    for (const messageId of inlineDiffFootprints.keys()) {
      if (!currentMessageIdSet.has(messageId)) inlineDiffFootprints.delete(messageId);
    }
    for (const messageId of zeroHeightRenderGeometrySignatures.keys()) {
      if (!currentMessageIdSet.has(messageId)) {
        zeroHeightRenderGeometrySignatures.delete(messageId);
      }
    }
    for (const messageId of forcedVirtualContentMessageIds) {
      if (!currentMessageIdSet.has(messageId)) forcedVirtualContentMessageIds.delete(messageId);
    }
    for (const messageId of viewportForcedVirtualContentMessageIds) {
      if (!currentMessageIdSet.has(messageId)) {
        viewportForcedVirtualContentMessageIds.delete(messageId);
      }
    }
  });

  function settleChangedLayoutAnchor(
    anchor: VisibleScrollAnchor,
    sessionId: string | null,
    ownershipEpoch: number,
    inputEpoch: number,
    fromDirectMovement = false
  ) {
    // A later layout pass can share this anchor; keep a gesture destination's status.
    hydratedInputDestination =
      fromDirectMovement || hydratedInputDestination === anchor ? anchor : null;
    changedLayoutAnchorInputEpoch = inputEpoch;
    setChangedLayoutAnchor(anchor);
    let frameId = 0;
    let attempts = 0;
    let queued = false;
    const finish = () => {
      if (hydratedInputDestination === anchor) hydratedInputDestination = null;
      if (resumeChangedLayoutAnchor === resume) resumeChangedLayoutAnchor = null;
      if (untrack(changedLayoutAnchor) === anchor) setChangedLayoutAnchor(null);
    };
    const settle = (frameTime?: number) => {
      frameId = 0;
      // A newer settle owner, possibly sharing this anchor, replaced or cancelled this pass.
      if (resumeChangedLayoutAnchor !== resume) return;
      if (frameTime !== undefined) markChangedLayoutSettledThisFrame();
      if (
        disposed ||
        state.activeSessionId !== sessionId ||
        untrack(changedLayoutAnchor) !== anchor ||
        userScrollOwnershipEpoch !== ownershipEpoch ||
        directScrollInputEpoch !== inputEpoch ||
        autoScroll() ||
        pendingScrollToBottomRequest ||
        editingMessage() ||
        diffFocusPauseActive ||
        pointerScrollOwnershipActive ||
        stickyNavigationOwnsScroll() ||
        pendingExpansionScrollAnchor
      ) {
        finish();
        return;
      }
      restoreVisibleScrollAnchor(anchor, {
        useMessageOffsetFallback: true,
        reserveBottomOverflow: true,
      });
      if (++attempts < 12) frameId = requestAnimationFrame(settle);
      // Keep the exact anchor while deferred previews load, without idle
      // frame polling. Detail completion resumes a bounded pre-paint settle.
      else if (pendingInlineDiffLoads.size === 0) finish();
    };
    const resume = (source?: 'mount') => {
      attempts = 0;
      // A preview that mounts after this frame's pass would paint uncompensated until the
      // scheduled frame. Unmounts from range churn still share that frame.
      if (source === 'mount' && frameId && changedLayoutSettledThisFrame) {
        cancelAnimationFrame(frameId);
        frameId = 0;
      }
      if (frameId || queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        settle();
      });
    };
    resumeChangedLayoutAnchor = resume;
    resume();
  }

  // Imperative: reads the current list state. Callers decide when it runs, so it never subscribes
  // the effect or handler that calls it.
  function scheduleChangedLayoutRowMeasurements(
    ...args: Parameters<typeof scheduleChangedLayoutRowMeasurementsNow>
  ) {
    return untrack(() => scheduleChangedLayoutRowMeasurementsNow(...args));
  }
  function scheduleChangedLayoutRowMeasurementsNow(
    previous: ReadonlyMap<string, string>,
    current: ReadonlyMap<string, string>,
    preferredAnchor?: VisibleScrollAnchor | null,
    layout?: 'activity-group'
  ) {
    // Only a layout signature change requests measurement; IDs filter its stale entries.
    const currentMessageIds = new Set(untrack(messageIds));
    const mountedRows: Array<{ element: HTMLDivElement; messageId: string }> = [];
    const unmountedMessageIds: string[] = [];

    for (const messageId of getChangedInlinePreviewMessageIds(
      previous,
      current,
      currentMessageIds
    )) {
      inlineDiffFootprints.delete(messageId);
      const mountedRow = trackRef?.querySelector<HTMLDivElement>(
        `[data-msg-id="${CSS.escape(messageId)}"]`
      );
      if (!mountedRow || mountedRow.classList.contains('interactive-item-virtual-placeholder')) {
        unmountedMessageIds.push(messageId);
        continue;
      }
      mountedRows.push({ element: mountedRow, messageId });
    }

    const invalidatedUnmountedHeight = unmountedMessageIds.some(
      (messageId) => measuredHeights.has(messageId) || estimatedRowHeights()?.has(messageId)
    );
    if (!mountedRows.length && !invalidatedUnmountedHeight) return;
    const activeSessionId = state.activeSessionId;
    const invalidatedAnchorOwnershipEpoch = userScrollOwnershipEpoch;
    // Native scroll movement is reported after wheel/key intent, so layout settling must yield to both.
    const invalidatedAnchorInputEpoch = directScrollInputEpoch;
    const settlingLayoutAnchor = changedLayoutAnchor();
    const preferredLayoutAnchor =
      preferredAnchor ??
      pendingThinkingLayoutAnchor ??
      (inlinePreviewLayoutAnchor?.inputEpoch === directScrollInputEpoch
        ? inlinePreviewLayoutAnchor.anchor
        : null) ??
      // A later change, such as a live edit below the reader, joins a view change that is still
      // settling or waiting for deferred previews. Recapturing the first visible row would let
      // that hydration push the reader's prose down.
      (settlingLayoutAnchor &&
      resumeChangedLayoutAnchor &&
      changedLayoutAnchorInputEpoch === directScrollInputEpoch &&
      getMountedScrollAnchorElement(settlingLayoutAnchor)
        ? settlingLayoutAnchor
        : null);
    // Bottom-follow can move a still-mounted detached anchor before a disclosure pauses follow.
    // Reuse its saved offset only while it still describes the current scroll position.
    // A held scrollbar owns ongoing movement, even when a layout change occurs after pointerdown.
    const invalidatedAnchor: VisibleScrollAnchor | null =
      (invalidatedUnmountedHeight || mountedRows.length > 0) &&
      !autoScroll() &&
      !followModeLocked &&
      !pendingScrollToBottomRequest &&
      appendScrollRafId === 0 &&
      !pointerScrollOwnershipActive &&
      !stickyNavigationOwnsScroll() &&
      !editingMessage() &&
      !pendingExpansionScrollAnchor &&
      !pendingStructuralScrollAnchor &&
      !diffFocusPauseActive &&
      !(activeSessionId && getCurrentPendingHistoryAnchor(activeSessionId))
        ? shouldVirtualize()
          ? (preferredLayoutAnchor ??
            (lastDetachedVisibleAnchor &&
            containerRef &&
            Math.abs(containerRef.scrollTop - lastDetachedVisibleAnchorScrollTop) <= 1 &&
            getMountedScrollAnchorElement(lastDetachedVisibleAnchor)
              ? lastDetachedVisibleAnchor
              : captureDetachedVisibleScrollAnchor(containerRef?.scrollTop ?? 0)))
          : captureVisibleScrollAnchor()
        : null;
    // Measurement compensation can itself reconcile the range before publication.
    if (invalidatedAnchor) {
      changedLayoutAnchorInputEpoch = invalidatedAnchorInputEpoch;
      setChangedLayoutAnchor(invalidatedAnchor);
    }
    for (const messageId of unmountedMessageIds) {
      const removedEstimate = estimatedRowHeights()?.delete(messageId);
      if (!measuredHeights.delete(messageId) && !removedEstimate) continue;
      zeroHeightRenderGeometrySignatures.delete(messageId);
      markVirtualMetricsDirty(messageId);
    }

    const publishChangedLayout = () => {
      const anchorRow = invalidatedAnchor
        ? mountedMessageRows.get(invalidatedAnchor.messageId)
        : undefined;
      const anchorElement = invalidatedAnchor
        ? getMountedScrollAnchorElement(invalidatedAnchor)
        : null;
      const anchorOffset =
        anchorRow && anchorElement
          ? anchorElement.getBoundingClientRect().top - anchorRow.getBoundingClientRect().top
          : 0;
      // This batch already owns an exact anchor; do not queue a competing row-level correction.
      (() => {
        // Invalidated offscreen heights can move the range past the reader before restoration.
        // Keep its exact row mounted while the new prefix and DOM settle.
        if (invalidatedAnchor) {
          changedLayoutAnchorInputEpoch = invalidatedAnchorInputEpoch;
          setChangedLayoutAnchor(invalidatedAnchor);
        }
        publishMeasurementVersion({ preserveVisibleAnchor: !invalidatedAnchor });
        if (invalidatedAnchor && anchorElement && shouldVirtualize()) {
          const index = messageIndexById().get(invalidatedAnchor.messageId);
          if (index !== undefined) {
            const targetTop =
              anchorElement === anchorRow
                ? (invalidatedAnchor.messageTop ?? invalidatedAnchor.top)
                : invalidatedAnchor.top;
            // Select the destination range with the new prefix, rather than mounting rows at the
            // old scroll coordinate and immediately throwing them away during DOM restoration.
            setScrollTop(
              Math.max(
                0,
                getContainerScrollTopForVirtualOffset(readVirtualMetrics().prefix.at(index) ?? 0) +
                  anchorOffset -
                  targetTop
              )
            );
          }
        }
      })();
      if (!invalidatedAnchor) return;
      queueMicrotask(() => {
        if (
          state.activeSessionId === activeSessionId &&
          untrack(changedLayoutAnchor) === invalidatedAnchor &&
          !followRequested &&
          userScrollOwnershipEpoch === invalidatedAnchorOwnershipEpoch &&
          changedLayoutAnchorInputEpoch === invalidatedAnchorInputEpoch &&
          directScrollInputEpoch === invalidatedAnchorInputEpoch &&
          !stickyNavigationOwnsScroll() &&
          !pendingExpansionScrollAnchor
        ) {
          restoreVisibleScrollAnchor(invalidatedAnchor, {
            useMessageOffsetFallback: true,
            reserveBottomOverflow: true,
          });
          // Mounting the deficit reserve can also replace the trailing summary slot.
          // Reconcile that geometry before paint, rather than waiting for the first settle frame.
          queueMicrotask(() => {
            if (
              untrack(changedLayoutAnchor) === invalidatedAnchor &&
              !followRequested &&
              changedLayoutAnchorInputEpoch === invalidatedAnchorInputEpoch &&
              directScrollInputEpoch === invalidatedAnchorInputEpoch &&
              state.activeSessionId === activeSessionId
            ) {
              restoreVisibleScrollAnchor(invalidatedAnchor, {
                useMessageOffsetFallback: true,
                reserveBottomOverflow: true,
              });
            }
          });
          settleChangedLayoutAnchor(
            invalidatedAnchor,
            activeSessionId,
            invalidatedAnchorOwnershipEpoch,
            invalidatedAnchorInputEpoch
          );
        } else if (untrack(changedLayoutAnchor) === invalidatedAnchor) {
          setChangedLayoutAnchor(null);
        }
      });
    };

    if (mountedRows.length === 0) {
      if (invalidatedUnmountedHeight) publishChangedLayout();
      return;
    }

    queueMicrotask(() =>
      (() => {
        const connectedRows = mountedRows.filter(
          ({ element, messageId }) =>
            element.isConnected && mountedMessageRows.get(messageId) === element
        );
        const measuredMountedHeight = measureMountedRows(connectedRows, false);
        if (!measuredMountedHeight && !invalidatedUnmountedHeight && !invalidatedAnchor) return;
        // An offscreen activity owner reverting to an estimate moves the whole answer.
        // Measure only across prefix publication: a tray in the answer may have just
        // collapsed and compensated its own height in a separate microtask.
        const canFollow = () =>
          state.activeSessionId === activeSessionId &&
          directScrollInputEpoch === invalidatedAnchorInputEpoch &&
          canPreserveFollowPrefix();
        const row =
          layout === 'activity-group' &&
          invalidatedUnmountedHeight &&
          activeSessionWorking() &&
          canFollow()
            ? connectedRows[0]?.element
            : undefined;
        const anchor =
          row && containerRef
            ? { top: row.getBoundingClientRect().top, scrollTop: containerRef.scrollTop }
            : null;
        publishChangedLayout();
        if (anchor && row) {
          queueMicrotask(() => {
            if (row.isConnected && canFollow())
              compensateFollowPrefix(anchor, row.getBoundingClientRect().top - anchor.top);
          });
        }
        scheduleStickyPreviewGeometryRefresh({ force: true });
        scheduleVisibleMeasurement({ afterResize: true });
      })()
    );
  }

  createEffect(inlinePreviewLayoutSignatures, (current) => {
    scheduleChangedLayoutRowMeasurements(previousInlinePreviewLayoutSignatures, current);
    previousInlinePreviewLayoutSignatures = new Map(current);
  });

  createEffect(showFileDiffs, (enabled, previous) => {
    if (previous === undefined || previous === enabled) return;
    return startInlinePreviewBottomFollow();
  });

  function startInlinePreviewBottomFollow(scope: 'view' | 'live-edit' = 'view') {
    return untrack(() => {
      const sessionId = state.activeSessionId;
      if (
        !sessionId ||
        !autoScroll() ||
        editingMessage() ||
        diffFocusPauseActive ||
        stickyNavigationOwnsScroll() ||
        pointerScrollOwnershipActive
      )
        return;

      const owner = {
        sessionId,
        inputEpoch: directScrollInputEpoch,
        settling: true,
        resume: (source: 'mount' | 'release') => {
          owner.settling = true;
          attempts = 0;
          stableFrames = 0;
          // A sibling can mount before the previous preview's settle frame. Position
          // its new content before frame observers run. Unmounts from range churn
          // still share the scheduled frame instead of chaining microtasks.
          if (source === 'mount' && frameId && !settleQueued) {
            cancelAnimationFrame(frameId);
            frameId = 0;
          }
          queueSettle();
        },
      };
      inlinePreviewBottomFollow = owner;
      cancelAppendScrollTransition();
      let frameId = 0;
      let attempts = 0;
      let stableFrames = 0;
      let previousHeight = -1;
      let previousStepOffset: number | null = null;
      let settleQueued = false;
      const runSettle = () => {
        // Range changes can synchronously unmount loading diffs and wake this owner again.
        // Coalesce those wakes with this pass and its next frame rather than starving paint.
        settleQueued = true;
        try {
          settle();
        } finally {
          settleQueued = false;
        }
      };
      const queueSettle = () => {
        if (settleQueued || frameId) return;
        settleQueued = true;
        queueMicrotask(runSettle);
      };
      const settle = () => {
        frameId = 0;
        if (
          disposed ||
          inlinePreviewBottomFollow !== owner ||
          state.activeSessionId !== sessionId ||
          directScrollInputEpoch !== owner.inputEpoch ||
          !autoScroll() ||
          editingMessage() ||
          diffFocusPauseActive ||
          stickyNavigationOwnsScroll() ||
          pointerScrollOwnershipActive
        ) {
          if (inlinePreviewBottomFollow === owner) inlinePreviewBottomFollow = null;
          return;
        }
        // View replacement should use its new physical bottom, not retain disappearing content.
        clearActivityExitReserve();
        appendBottomReserveTarget = 0;
        setAppendBottomReserve(0);
        // A step appended while details load may still be easing in. Its motion continues from here.
        // Details push that step down. Growth of the step alone belongs to its own motion.
        // Sibling rounding can move the step after its preview mounts. Include those
        // pixels before deciding that only the appending step is still growing.
        alignRowsBeforeScrollDestination();
        const stepOffset = getAppendingStepOffset();
        const detailsSettled =
          stepOffset !== null &&
          previousStepOffset !== null &&
          Math.abs(stepOffset - previousStepOffset) <= 1;
        previousStepOffset = stepOffset;
        if (!detailsSettled) performScroll({ force: true, immediate: true, duringAppend: true });
        const height = containerRef?.scrollHeight ?? 0;
        stableFrames =
          height === previousHeight && (detailsSettled || distanceFromBottom() <= 1)
            ? stableFrames + 1
            : 0;
        previousHeight = height;
        attempts += 1;
        if (stableFrames >= 2 || attempts >= 12) {
          // A view change waits for all pending previews without polling. A live
          // edit only owns this batch: sibling cards still need their removal reserve.
          if (scope === 'view' && pendingInlineDiffLoads.size > 0) owner.settling = false;
          else {
            inlinePreviewBottomFollow = null;
            startFollowLoop(sessionId);
          }
          return;
        }
        frameId = requestAnimationFrame(runSettle);
      };
      // Let the preview DOM replacement and row measurements finish before positioning.
      queueSettle();
      return () => {
        if (frameId) cancelAnimationFrame(frameId);
        if (inlinePreviewBottomFollow === owner) inlinePreviewBottomFollow = null;
      };
    });
  }

  // Imperative: reads the current list state. Callers decide when it runs, so it never subscribes
  // the effect or handler that calls it.
  function invalidateChangedZeroHeightRows(
    ...args: Parameters<typeof invalidateChangedZeroHeightRowsNow>
  ) {
    return untrack(() => invalidateChangedZeroHeightRowsNow(...args));
  }
  function invalidateChangedZeroHeightRowsNow(
    candidateMessageIds: Iterable<string>,
    streaming: StreamingLayoutProjection
  ) {
    let changed = false;
    for (const messageId of candidateMessageIds) {
      const previousSignature = zeroHeightRenderGeometrySignatures.get(messageId);
      if (previousSignature === undefined) continue;
      const currentSignature =
        historyMessageRenderGeometrySignatures().get(messageId) ??
        getMessageRenderGeometrySignature(messageId, streaming);
      if (currentSignature === previousSignature) continue;
      measuredHeights.delete(messageId);
      estimatedRowHeights()?.delete(messageId);
      zeroHeightRenderGeometrySignatures.delete(messageId);
      forcedVirtualContentMessageIds.add(messageId);
      markVirtualMetricsDirty(messageId);
      changed = true;
    }
    if (changed) publishMeasurementVersion();
  }

  const hasIncompleteLatestVisibleAssistantReply = createMemo(() => {
    messageInfoVersion();
    const latest = messages().at(-1)?.info;
    return !!latest && isAssistantMessage(latest) && !latest.time.completed && !latest.error;
  });

  const structurallyTrailingFinalResponseCandidateMessageId = createMemo(() => {
    messageStructureVersion();
    messageInfoVersion();

    const entries = messages();
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]!;
      if (entry.info.role === 'user') {
        if (
          !isSessionResumeMessage(entry.parts) &&
          !hasUserMessageContent(parseUserMessageContent(entry.parts))
        )
          continue;
        return null;
      }
      if (entry.info.mode === 'subagent') continue;
      if (isContinuationAssistantFinish(entry.info.finish)) return null;
      // A completed failed attempt does not finish the turn while its retry is active.
      if (entry.info.error && entry.info.retry && activeSessionWorking()) return null;

      const finalTextPartId = getFinalAssistantTextPartId(entry.parts, true);
      if (!finalTextPartId) return null;
      const finalTextPartIndex = entry.parts.findIndex((part) => part.id === finalTextPartId);
      const finalTextPart = entry.parts[finalTextPartIndex];
      return finalTextPart?.type === 'text' &&
        !isWorkspaceDirectoryText(finalTextPart.text.trimStart()) &&
        !entry.parts.slice(finalTextPartIndex + 1).some((part) => part.type === 'tool')
        ? entry.info.id
        : null;
    }
    return null;
  });
  const structurallyTrailingFinalResponseMessageId = createMemo(() => {
    const messageId = structurallyTrailingFinalResponseCandidateMessageId();
    if (!messageId) return null;
    const info = messages().find((entry) => entry.info.id === messageId)?.info;
    return info && isAssistantMessage(info) && info.time.completed ? messageId : null;
  });
  const trailingFinalResponseMessageId = createMemo(() => {
    if (state.streamingPartId || state.streamingText.length > 0 || presentation.pending())
      return null;
    return structurallyTrailingFinalResponseMessageId();
  });
  const structurallyTrailingRejectedInteractionMessageId = createMemo(() => {
    messageStructureVersion();
    messageInfoVersion();

    const entries = messages();
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]!;
      if (entry.info.role === 'user') return null;
      if (entry.info.mode === 'subagent') continue;
      return entry.info.time.completed &&
        entry.parts.some(
          (part) =>
            part.type === 'tool' &&
            (isPermissionRejectedToolError(part.state) || isQuestionSkippedToolError(part.state))
        )
        ? entry.info.id
        : null;
    }
    return null;
  });
  const structurallyTrailingInterruptedMessageId = createMemo(() => {
    messageStructureVersion();
    messageInfoVersion();

    const entries = messages();
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]!;
      if (entry.info.role === 'user') return null;
      if (entry.info.mode === 'subagent') continue;
      return isAbortedAssistantError(entry.info.error) ? entry.info.id : null;
    }
    return null;
  });
  const backgroundResponse = createMemo<{
    sessionId: string | null;
    messageId: string | null;
  } | null>((previous = null) => {
    if (backgroundWorkPending())
      return {
        sessionId: state.activeSessionId,
        messageId: structurallyTrailingFinalResponseCandidateMessageId(),
      };
    return previous?.sessionId === state.activeSessionId && activeSessionWorking()
      ? previous
      : null;
  });
  const waitingForBackground = createMemo(() => {
    if (backgroundWorkPending()) return true;
    const response = backgroundResponse();
    return (
      !!response?.messageId &&
      response.messageId === structurallyTrailingFinalResponseCandidateMessageId()
    );
  });
  const trailingTurnInProgress = createMemo(
    () =>
      activeSessionWorking() ||
      !!state.streamingPartId ||
      state.streamingText.length > 0 ||
      presentation.pending() ||
      waitingForBackground() ||
      subagentsWorking()
  );
  const trailingSummaryMessageId = createMemo(() =>
    trailingTurnInProgress()
      ? null
      : (structurallyTrailingInterruptedMessageId() ??
        structurallyTrailingRejectedInteractionMessageId() ??
        trailingSummaryOwner()?.messageId ??
        trailingFinalResponseMessageId() ??
        null)
  );

  const trailingAssistantTurn = createMemo(() => {
    messageInfoVersion();
    const visibleMessages = messages();
    let userMessageId: string | null = null;

    for (let index = visibleMessages.length - 1; index >= 0; index -= 1) {
      const { info, parts } = visibleMessages[index]!;
      if (info.role === 'user') {
        // Automatic notices and metadata-only arrivals do not start a new turn.
        // Switching away and back would requeue already-visible assistant content.
        if (
          !isSessionResumeMessage(parts) &&
          !hasUserMessageContent(parseUserMessageContent(parts))
        )
          continue;
        userMessageId = info.id;
        break;
      }
      if (info.mode !== 'subagent') {
        userMessageId = info.parentID;
        break;
      }
    }

    if (!userMessageId) return null;

    const assistantMessageIds = new Set<string>();
    let latestIndex = -1;
    for (const [index, entry] of messageSnapshots().entries()) {
      if (
        entry.info.role !== 'assistant' ||
        entry.info.mode === 'subagent' ||
        entry.info.parentID !== userMessageId
      ) {
        continue;
      }
      assistantMessageIds.add(entry.info.id);
      latestIndex = index;
    }

    // Keep the live reply reactive without subscribing to each historical step.
    const latest = visibleMessages[latestIndex]?.info;
    return {
      userMessageId,
      assistantMessageIds,
      latestAssistant: latest?.role === 'assistant' ? latest : null,
    };
  });

  const loadingRowEligible = createMemo(
    () =>
      !!state.activeSessionId &&
      (activeSessionWorking() ||
        activePermissionReviewInFlight() ||
        hasIncompleteLatestVisibleAssistantReply()) &&
      !hasActiveQuestion() &&
      !hasActivePermission() &&
      !activeUsageLimit()
  );

  const waitingForTools = createMemo(() => {
    if (!loadingRowEligible()) return false;
    const turn = trailingAssistantTurn();
    if (!turn) return false;
    const entries = messages();
    const indexes = messageIndexById();
    return [...turn.assistantMessageIds].some((messageId) => {
      const index = indexes.get(messageId);
      if (index === undefined) return false;
      const message = entries[index];
      if (!message || message.info.role !== 'assistant' || message.info.error) return false;
      // Match the rendered projection: a leading call may collapse into the previous message.
      // Grouped edits never merge, so their calls are always shown.
      const merge = !groupActiveEdits();
      const previous = entries[index - 1];
      const parts = collapseLeadingDuplicateFileEvents(
        message.parts,
        merge && previous && isAssistantMessage(previous.info)
          ? getTrailingFileEventSignature(previous.parts)
          : null
      );
      return parts.some(
        (part, partIndex) =>
          part.type === 'tool' &&
          (part.state.status === 'pending' || part.state.status === 'running') &&
          shouldShowAssistantPartInline(part) &&
          !(merge && isPendingEditAwaitingMerge(parts, partIndex))
      );
    });
  });

  const loadingTurnStartedAt = createMemo(() => {
    messageInfoVersion();
    const startedAt = loadingStartedAt();
    if (startedAt !== null) return startedAt;
    const turn = trailingAssistantTurn();
    const index = turn ? messageIndexById().get(turn.userMessageId) : undefined;
    return (
      (index === undefined ? undefined : messages()[index]?.info.time.created) ??
      turn?.latestAssistant?.time.created
    );
  });

  const loadingElapsedStartedAt = createMemo(() => {
    messageInfoVersion();
    const turn = trailingAssistantTurn();
    let completedAt: number | undefined;
    const entries = messageSnapshots();
    const indexes = messageIndexById();
    const recordCompletion = (end: number | undefined) => {
      if (end !== undefined && Number.isFinite(end)) {
        completedAt = Math.max(completedAt ?? end, end);
      }
    };
    for (const messageId of turn?.assistantMessageIds ?? []) {
      const index = indexes.get(messageId);
      const entry = index === undefined ? undefined : entries[index];
      if (!entry || entry.info.role !== 'assistant') continue;
      recordCompletion(entry.info.time.completed);
      for (const part of entry.parts) {
        if (part.type === 'text' || part.type === 'reasoning') {
          recordCompletion(part.time?.end);
        } else if (
          part.type === 'tool' &&
          (part.state.status === 'completed' || part.state.status === 'error')
        ) {
          recordCompletion(part.state.time.end);
        }
      }
    }
    return completedAt ?? loadingTurnStartedAt();
  });

  const shouldShowLoadingRow = createMemo(
    () =>
      loadingRowEligible() &&
      (managedChildWorking() ||
        (!visibleBlockingStreamingPart() &&
          !committedTextBlocksReappear() &&
          !visibleRunningInlineFileEdit() &&
          !hasVisibleActivityTrayRows()))
  );

  createEffect(
    () => ({
      showing: showLoadingRow() && shouldShowLoadingRow(),
      reserved: reserveLoadingRow(),
      sessionId: state.activeSessionId,
      transferred: transferredLoadingRowSessionId(),
    }),
    ({ showing, reserved, sessionId, transferred }) => {
      if (transferred && (showing || !reserved || transferred !== sessionId)) {
        setTransferredLoadingRowSessionId(null);
      }
    }
  );

  createEffect(
    () => {
      const loadingMessages = state.messagesLoading,
        hasMessages = messages().length > 0;
      return {
        loadingMessages,
        hasMessages,
        hydrating: loadingMessages && !!state.activeSessionId && !hasMessages,
        eligible: !loadingMessages && !hasMessages && loadingRowEligible(),
        isReserved: reserveLoadingRow(),
      };
    },
    ({ loadingMessages, hasMessages, hydrating, eligible, isReserved }) => {
      if (hydrating) {
        loadingRowReservedForMessageHydration = true;
        if (!isReserved) setReserveLoadingRow(true);
        return;
      }

      if (!loadingRowReservedForMessageHydration) return;
      if (hasMessages) {
        loadingRowReservedForMessageHydration = false;
        return;
      }
      if (loadingMessages) return;

      loadingRowReservedForMessageHydration = false;
      if (!eligible && isReserved) {
        setReserveLoadingRow(false);
      }
    }
  );

  createEffect(
    () => {
      const eligible = loadingRowEligible();
      const committedTextKey = committedTextBlockKey();
      const blockedByVisibleStream = eligible && visibleBlockingStreamingPart();
      const blockedByCommittedText = eligible && committedTextBlocksReappear();
      const blockedByVisibleInlineFileEdit = eligible && visibleRunningInlineFileEdit();
      const blockedByVisibleActivity = eligible && hasVisibleActivityTrayRows();
      const shouldShow = shouldShowLoadingRow();
      const isReserved = reserveLoadingRow();
      const isShowing = showLoadingRow();
      const background = eligible && (managedChildWorking() || waitingForBackground());
      const blocked =
        blockedByVisibleStream || blockedByVisibleInlineFileEdit || blockedByVisibleActivity;
      const sessionId =
        eligible && !background && !blocked && blockedByCommittedText && state.activeSessionId;
      return {
        eligible,
        committedTextKey,
        blockedByVisibleStream,
        blockedByCommittedText,
        blocked,
        shouldShow,
        isReserved,
        isShowing,
        background,
        committedTextSessionBusy:
          !!sessionId && isLoading() && isSessionTreeStatusWorking(sessionId),
        trailingSettled: !eligible && trailingSummarySettled(),
      };
    },
    ({
      eligible,
      committedTextKey,
      blockedByVisibleStream,
      blockedByCommittedText,
      blocked,
      shouldShow,
      isReserved,
      isShowing,
      background,
      committedTextSessionBusy,
      trailingSettled,
    }) => {
      if (!eligible) {
        clearLoadingRowReappearTimer();
        clearLoadingRowCommittedTextTimer();
        loadingRowHiddenByVisibleStream = false;
        setLoadingRowCommittedTextKey(null);
        if (isShowing) setShowLoadingRow(false);
        if (!trailingSettled) {
          clearLoadingRowReserveReleaseTimer();
          return;
        }
        if (!isReserved || loadingRowReserveReleaseTimer) return;
        loadingRowReserveReleaseTimer = setTimeout(() => {
          loadingRowReserveReleaseTimer = 0;
          if (!loadingRowEligible()) setReserveLoadingRow(false);
        }, LOADING_ROW_RESERVE_RELEASE_DELAY_MS);
        return;
      }

      if (background) {
        clearLoadingRowReappearTimer();
        clearLoadingRowCommittedTextTimer();
        clearLoadingRowReserveReleaseTimer();
        if (!isReserved) setReserveLoadingRow(true);
        if (!isShowing) setShowLoadingRow(true);
        return;
      }

      clearLoadingRowReserveReleaseTimer();
      if (!isReserved) setReserveLoadingRow(true);

      if (blocked) {
        clearLoadingRowReappearTimer();
        clearLoadingRowCommittedTextTimer();
        loadingRowHiddenByVisibleStream = blockedByVisibleStream;
        if (blockedByVisibleStream) {
          setLoadingRowCommittedTextKey(null);
        }
        if (isShowing) setShowLoadingRow(false);
        return;
      }

      if (blockedByCommittedText) {
        clearLoadingRowReappearTimer();
        loadingRowHiddenByVisibleStream = false;
        if (committedTextSessionBusy && committedTextKey) {
          if (loadingRowCommittedTextTimerKey !== committedTextKey) {
            clearLoadingRowCommittedTextTimer();
            loadingRowCommittedTextTimerKey = committedTextKey;
            loadingRowCommittedTextTimer = setTimeout(() => {
              loadingRowCommittedTextTimer = 0;
              loadingRowCommittedTextTimerKey = null;
              if (
                committedTextBlockKey() === committedTextKey &&
                loadingRowEligible() &&
                isLoading() &&
                !!state.activeSessionId &&
                isSessionTreeStatusWorking(state.activeSessionId) &&
                !visibleBlockingStreamingPart() &&
                !visibleRunningInlineFileEdit() &&
                !hasVisibleActivityTrayRows()
              ) {
                setLoadingRowCommittedTextKey(committedTextKey);
              }
            }, LOADING_ROW_REAPPEAR_DELAY_MS);
          }
        } else {
          clearLoadingRowCommittedTextTimer();
        }
        if (isShowing) setShowLoadingRow(false);
        return;
      }

      clearLoadingRowCommittedTextTimer();
      if (!committedTextKey) {
        setLoadingRowCommittedTextKey(null);
      }

      if (!shouldShow || isShowing || loadingRowReappearTimer) return;

      if (!loadingRowHiddenByVisibleStream) {
        setShowLoadingRow(true);
        return;
      }

      loadingRowReappearTimer = setTimeout(() => {
        loadingRowReappearTimer = 0;
        if (shouldShowLoadingRow()) setShowLoadingRow(true);
      }, LOADING_ROW_REAPPEAR_DELAY_MS);
    }
  );

  // An anchor transaction needs the updated prefix before its version signal commits.
  // Both readers share the same immutable prefix cache and dirty suffix.
  function readVirtualMetrics(): VirtualMetrics {
    const sessionKey = rowHeightSessionKey();
    if (lastVirtualSnapshot && lastVirtualSnapshot.sessionKey !== sessionKey)
      retainVirtualSnapshot();
    if (!shouldVirtualize()) {
      cachedVirtualMetrics = null;
      cachedVirtualMetricsItemIds = null;
      cachedVirtualZeroIds = null;
      dirtyVirtualMetricsFromIndex = Number.POSITIVE_INFINITY;
      return { prefix: [0], totalHeight: 0, itemCount: 0 } satisfies VirtualMetrics;
    }

    measurementVersion();
    const ids = messageIds();
    const zeroIds = knownZeroHeightMessageIds();
    // A disclosure can change heights without changing IDs. Invalidate the shared prefix
    // before its first read, not in the later effect that clears obsolete measurements.
    if (
      cachedVirtualZeroIds &&
      cachedVirtualZeroIds !== zeroIds &&
      cachedVirtualMetricsItemIds?.[0] === ids[0]
    ) {
      for (const id of cachedVirtualZeroIds) if (!zeroIds.has(id)) markVirtualMetricsDirty(id);
      for (const id of zeroIds) if (!cachedVirtualZeroIds.has(id)) markVirtualMetricsDirty(id);
    }
    const previous =
      cachedVirtualMetrics && cachedVirtualMetricsItemIds
        ? { metrics: cachedVirtualMetrics, itemIds: cachedVirtualMetricsItemIds }
        : undefined;
    const result = buildVirtualMetrics({
      itemIds: ids,
      measuredHeights,
      estimatedHeights: estimatedRowHeights() ?? undefined,
      knownZeroHeightIds: zeroIds,
      previous,
      dirtyFromIndex: previous ? Math.min(dirtyVirtualMetricsFromIndex, ids.length) : undefined,
    });
    cachedVirtualMetrics = result;
    cachedVirtualMetricsItemIds = ids;
    cachedVirtualZeroIds = zeroIds;
    dirtyVirtualMetricsFromIndex = ids.length;
    if (sessionKey) lastVirtualSnapshot = { sessionKey, itemIds: ids, metrics: result };
    return result;
  }
  // The complete row projection is defined below. Start range selection only after it exists.
  const virtualMetrics = createMemo(readVirtualMetrics, { lazy: true });

  let rangeMessageIds: readonly string[] | undefined;
  let heldPrependHeadId: string | undefined;
  const visibleRange = createMemo<VisibleRange>(
    (previous) => {
      const msgs = messages();
      const ids = messageIds();
      const sameRows = rangeMessageIds === ids;
      if (heldPrependHeadId !== ids[0]) heldPrependHeadId = undefined;
      const retainCoveredHead = heldPrependHeadId !== undefined;
      rangeMessageIds = ids;
      loadingOlderHistoryOwners();
      const sessionId = state.activeSessionId;
      const pendingAnchor = sessionId ? getCurrentPendingHistoryAnchor(sessionId) : undefined;
      if (
        nativeScrollbarActive &&
        pendingAnchor?.owner === 'history' &&
        !pendingAnchor.invalidated &&
        (pendingAnchor.firstMessageId !== msgs[0]?.info.id ||
          (pendingAnchor.anchor &&
            pendingAnchor.anchorIndex !== messageIndexById().get(pendingAnchor.anchor.messageId)))
      ) {
        // A prepend must not restore an old content coordinate against Chromium's held thumb.
        // Yield before pinning/mounting that obsolete viewport, and permanently invalidate this
        // owner so a release in the same update cannot replay its correction afterward.
        pendingAnchor.invalidated = true;
        pendingAnchor.batchNativePrependMounts = true;
        heldPrependHeadId = ids[0];
        pendingAnchor.releaseAlignment?.();
        // The prepend can change the painted rows without a scroll event. A later
        // resize must not restore the detached row remembered before the prepend.
        lastDetachedVisibleAnchor = null;
      }
      if (!shouldVirtualize() || msgs.length === 0) {
        return {
          start: 0,
          end: msgs.length,
          topPad: 0,
          bottomPad: 0,
          coreStart: 0,
          coreEnd: msgs.length,
        };
      }
      const metrics = virtualMetrics();
      // Initial follow opens at the tail. Keep its range there as provisional heights become
      // exact; selecting against scrollTop=0 would mount the head before immediately discarding it.
      const positioningAtBottom =
        !!sessionId && initialPositioningSessionId() === sessionId && autoScroll();
      // A width-only reflow pins the DOM to its new bottom before the new row heights are
      // published. Select the tail in the same prefix snapshot as the range, or the
      // new scrollTop can evict overscan rows inside ResizeObserver delivery.
      const resizingAtBottom =
        pendingWidthMeasurementPublish &&
        !widthResizeIncludesFontChange &&
        autoScroll() &&
        pinnedToBottom;
      const viewport = {
        metrics,
        scrollTop:
          positioningAtBottom || resizingAtBottom
            ? Math.max(0, metrics.totalHeight - viewportHeight())
            : getVirtualScrollTop(scrollTop()),
        viewportHeight: viewportHeight(),
      };
      const structuralAnchor =
        pendingStructuralScrollAnchor?.sessionId === sessionId &&
        pendingStructuralScrollAnchor.ownershipEpoch === userScrollOwnershipEpoch
          ? pendingStructuralScrollAnchor.anchor
          : null;
      const widthAnchorMessageId = widthResizePinnedMessageId();
      const layoutAnchor = changedLayoutAnchor();
      const layoutAnchorMessageId = layoutAnchor?.messageId;
      const editedMessageId = editingMessage()?.messageId;
      const anchorIndex = editedMessageId
        ? messageIndexById().get(editedMessageId)
        : pendingAnchor && !pendingAnchor.invalidated && pendingAnchor.anchor
          ? messageIndexById().get(pendingAnchor.anchor.messageId)
          : structuralAnchor
            ? messageIndexById().get(structuralAnchor.messageId)
            : widthAnchorMessageId
              ? messageIndexById().get(widthAnchorMessageId)
              : layoutAnchorMessageId
                ? messageIndexById().get(layoutAnchorMessageId)
                : undefined;
      // After a prepend the new prefix is ahead of scrollTop. Select the reader's
      // neighbors directly instead of mounting the page head and discarding it
      // when the DOM anchor restores. A held thumb keeps its numeric destination.
      const historyAnchor =
        pendingAnchor?.owner === 'history' &&
        !pendingAnchor.invalidated &&
        pendingAnchor.ownershipEpoch === userScrollOwnershipEpoch &&
        pendingAnchor.firstMessageId !== ids[0] &&
        !positioningAtBottom
          ? pendingAnchor.anchor
          : null;
      // Width reflow and partially loaded diffs can instead move scrollTop before
      // their new heights reach the prefix.
      const rangeAnchor =
        historyAnchor ??
        (widthAnchorMessageId
          ? widthResizeAnchor
          : pendingInlineDiffLoads.size > 0
            ? layoutAnchor
            : null);
      if (rangeAnchor && anchorIndex !== undefined && ids[anchorIndex] === rangeAnchor.messageId) {
        viewport.scrollTop =
          (metrics.prefix.at(anchorIndex) ?? 0) - (rangeAnchor.messageTop ?? rangeAnchor.top);
      }
      const opening = positioningAtBottom && anchorIndex === undefined ? openingRange() : 'buffer';
      // Keep the snapshot task small. The loader covers this single tail row
      // until its measurement, the rest of the viewport and the buffer settle.
      // A grouped tool can have no row of its own. In that case measure the
      // viewport so the activity owner is mounted on the first pass.
      if (opening === 'tail' && !knownZeroHeightMessageIds().has(ids[msgs.length - 1]!)) {
        const start = msgs.length - 1;
        return {
          start,
          end: msgs.length,
          coreStart: start,
          coreEnd: msgs.length,
          topPad: metrics.prefix.at(start) ?? 0,
          bottomPad: 0,
        };
      }
      const range = calculateVirtualRangeFromMetrics({
        ...viewport,
        // Measure the opening viewport before building the normal history
        // buffer. A tall tail can displace that entire buffer on first layout.
        overscan: opening !== 'buffer' ? 0 : undefined,
        retain:
          sameRows && anchorIndex === undefined && touchScrollEpoch === directScrollInputEpoch
            ? previous
            : undefined,
      });
      if (anchorIndex === undefined) {
        const jump = fastThumbJump();
        if (jump && range.end < msgs.length) {
          const compact = calculateVirtualRangeFromMetrics({ ...viewport, overscan: 1 });
          // Keep the head mounted through a cached prepend. The old head may be
          // replaced on the next task, so do not materialize a full page below it.
          if (range.start === 0) {
            // Short prepended rows consume the lower buffer. Once the new head
            // covers the viewport, don't mount another row just to refill it.
            // The track origin can put physical zero at a negative virtual top.
            if (
              retainCoveredHead &&
              viewport.scrollTop <= 0 &&
              previous?.start === 0 &&
              previous.end >= compact.coreEnd &&
              previous.end < compact.end
            ) {
              const end = previous.end;
              return { ...range, end, bottomPad: metrics.totalHeight - metrics.prefix.at(end)! };
            }
            return { ...range, end: compact.end, bottomPad: compact.bottomPad };
          }
          // Fill a probe gap through any retained overlap. A disjoint probe only
          // needs the corrected viewport, not every row after a tall answer.
          if (jump === 'held')
            return previous?.pinnedGapEnd !== undefined && previous.pinnedGapEnd < previous.end
              ? range
              : compact;
          const zeroHeightIds = knownZeroHeightMessageIds();
          // A single long answer can fill the entire provisional range. Limit the first
          // batch to roughly two characters per pixel of top overscan and viewport. This
          // only orders measurement; source length never enters the height cache.
          let budget = 2 * (viewport.scrollTop + viewport.viewportHeight - range.topPad);
          const snapshots = untrack(messageSnapshots);
          for (let i = range.start; i < compact.end; i++) {
            const id = ids[i]!;
            if (measuredHeights.has(id) || zeroHeightIds.has(id)) continue;
            for (const part of snapshots[i]!.parts) {
              if (part.type === 'text') budget -= part.text.length;
            }
            const end = i + 1;
            if (budget > 0 || end === compact.end) continue;
            // Keep any overlap with the previous viewport mounted. Only skip the
            // unmounted gap between the probe and those rows until the second pass.
            let gapEnd = end;
            while (gapEnd < range.end && !mountedMessageRows.has(ids[gapEnd]!)) gapEnd++;
            if (gapEnd === end) return range;
            return {
              ...range,
              coreStart: Math.min(i, range.coreStart),
              coreEnd: Math.min(end, range.coreEnd),
              pinnedGapStart: end,
              pinnedGapEnd: gapEnd,
            };
          }
          // Probe the same small window on the first traversal as on repeat jumps.
          return compact;
        }
        return range;
      }

      // A prepend can temporarily place the old viewport thousands of provisional pixels away.
      // Keep its real anchor mounted so exact DOM geometry is available before the next paint.
      const start = Math.min(range.start, anchorIndex);
      const end = Math.max(range.end, anchorIndex + 1);
      const pinnedGapStart =
        anchorIndex < range.start
          ? anchorIndex + 1
          : anchorIndex >= range.end
            ? range.end
            : undefined;
      const pinnedGapEnd =
        anchorIndex < range.start
          ? range.start
          : anchorIndex >= range.end
            ? anchorIndex
            : undefined;
      return {
        start,
        end,
        coreStart: range.coreStart,
        coreEnd: range.coreEnd,
        pinnedIndex: anchorIndex,
        pinnedGapStart,
        pinnedGapEnd,
        topPad: metrics.prefix.at(start) ?? 0,
        bottomPad: metrics.totalHeight - (metrics.prefix.at(end) ?? 0),
      };
    },
    { equals: visibleRangesEqual, lazy: true }
  );

  function widthResizeNeedsRangeRefresh() {
    if (!containerRef || !shouldVirtualize()) return false;
    const ids = untrack(messageIds);
    const range = untrack(visibleRange);
    const firstId = ids[range.start];
    const lastId = ids[range.end - 1];
    const firstRow = firstId ? mountedMessageRows.get(firstId) : undefined;
    const lastRow = lastId ? mountedMessageRows.get(lastId) : undefined;
    if (!firstRow || !lastRow) return true;

    const containerRect = containerRef.getBoundingClientRect();
    if (range.start > 0 && firstRow.getBoundingClientRect().top > containerRect.top + 1) {
      return true;
    }
    return (
      range.end < ids.length && lastRow.getBoundingClientRect().bottom < containerRect.bottom - 1
    );
  }
  const pendingPermissionSequence = createMemo<PendingPermissionSequence>((previous) =>
    reconcilePendingPermissionSequence(previous, state.permissions, state.activeSessionId)
  );
  createEffect(
    () => pendingPermissionSequence().activePermission?.id ?? null,
    (permissionId, previous) => {
      if (!permissionId || previous === undefined || permissionId === previous) return;

      queueMicrotask(() => {
        if (
          pendingPermissionSequence().activePermission?.id !== permissionId ||
          (!autoScroll() && !pinnedToBottom)
        ) {
          return;
        }
        requestMessageListScrollToBottom();
      });
    }
  );
  const activeSessionRootId = createMemo(
    () => getSessionTreeRootId(state.activeSessionId) || state.activeSessionId
  );

  createEffect(
    () => {
      const sessionId = state.activeSessionId;
      const owner = trailingSummaryOwner();
      const ownerMatchesCurrentResponse =
        !trailingTurnInProgress() &&
        owner &&
        owner.sessionId === sessionId &&
        owner.messageId === structurallyTrailingFinalResponseCandidateMessageId();
      if (ownerMatchesCurrentResponse)
        return { keepOwner: true as const, settled: trailingSummarySettled() };
      const messageId = trailingFinalResponseMessageId();
      const settled = !trailingTurnInProgress() && messageId !== null;
      const nextOwner = settled && sessionId && messageId ? { sessionId, messageId } : null;
      return {
        keepOwner: false as const,
        settled,
        nextOwner,
        releaseReserve: settled && !loadingRowEligible(),
      };
    },
    (next) => {
      if (next.keepOwner) {
        if (!next.settled) setTrailingSummarySettled(true);
        return;
      }
      setTrailingSummarySettled(next.settled);
      setTrailingSummaryOwner(next.nextOwner);
      if (next.releaseReserve) setReserveLoadingRow(false);
    }
  );

  const questionRequestsByToolCall = createMemo(
    () => buildQuestionRequestLookup(state.questions, activeSessionRootId()),
    { equals: (previous, next) => sameToolCallLookup(previous, next) }
  );
  const permissionRequestsByToolCall = createMemo(
    () => {
      const sequence = pendingPermissionSequence();
      return buildPermissionRequestLookup(
        state.permissions,
        activeSessionRootId(),
        sequence.position,
        sequence.total,
        sequence.activePermission?.id
      );
    },
    { equals: (previous, next) => sameToolCallLookup(previous, next, samePermissionMatch) }
  );

  function getQuestionRequestForTool(part: Extract<Part, { type: 'tool' }>) {
    if (state.messagesLoading) return null;
    const key = getToolCallLookupKey(activeSessionRootId(), part.messageID, part.callID);
    return key ? (questionRequestsByToolCall().get(key) ?? null) : null;
  }

  function getPermissionMatchForTool(part: Extract<Part, { type: 'tool' }>) {
    if (state.messagesLoading) return null;
    const key = getToolCallLookupKey(activeSessionRootId(), part.messageID, part.callID);
    return key ? (permissionRequestsByToolCall().get(key) ?? null) : null;
  }

  // Acknowledgement removes the prompt, but the tool can still be projected as running.
  // Keep just that call inline until its terminal update, even if its part object is replaced.
  const [rejectedCalls, setRejectedCalls] = createSignal(readRejectedCalls());
  // Restore before the first layout pass. A pending snapshot alone cannot distinguish
  // an approved tool from one waiting for its terminal rejection.
  createEffect(rejectedCalls, (calls, previous) => {
    if (!calls.length && !previous?.length) return;
    writeStored(
      STORAGE_KEYS.rejectedToolCalls,
      calls.length ? calls.slice(-MAX_RESTORED_REJECTIONS) : null
    );
  });
  function awaitingRejection(part: ToolPart) {
    return (
      isAssistantActivityPartRunning(part) &&
      rejectedCalls().some(
        (call) =>
          call.sessionID === part.sessionID &&
          call.messageID === part.messageID &&
          call.callID === part.callID
      )
    );
  }
  createEffect(
    () => {
      const calls = rejectedCalls();
      if (!calls.length || state.messagesLoading || !state.activeSessionId || !messages().length)
        return null;
      const pending = calls.filter((call) => {
        const index = messageIndexById().get(call.messageID);
        const entry = index === undefined ? undefined : messages()[index];
        return (
          entry?.info.sessionID === call.sessionID &&
          entry.parts.some(
            (part) =>
              part.type === 'tool' &&
              part.callID === call.callID &&
              isAssistantActivityPartRunning(part)
          )
        );
      });
      return pending.length === calls.length ? null : pending;
    },
    (pending) => {
      if (pending) setRejectedCalls(pending);
    }
  );

  const getCompactActivityLayoutSegment = (
    entries: readonly MessageEntry[],
    visibleActive: Accessor<ReadonlySet<string>>,
    retained: Accessor<ReadonlySet<string>>,
    exiting: Accessor<ReadonlySet<string>>
  ) => {
    // Read the shared lookups once per pass. Each reactive read inside the per-part callback
    // adds a subscription, and long transcripts have thousands of activity parts.
    const loading = state.messagesLoading;
    const rootId = activeSessionRootId();
    const questions = questionRequestsByToolCall();
    const permissions = permissionRequestsByToolCall();
    const active = visibleActive();
    const retainedKeys = retained();
    const exitingKeys = exiting();
    return getCompactActivityLayoutSignatures(entries, (part) => {
      const key = getAssistantActivityPartKey(part);
      if (part.type === 'tool' && !loading) {
        const lookupKey = getToolCallLookupKey(rootId, part.messageID, part.callID);
        const question = lookupKey ? questions.get(lookupKey) : undefined;
        if (question) return `question:${question.id}`;
        const permission = lookupKey ? permissions.get(lookupKey) : undefined;
        if (permission) {
          return `permission:${permission.permission.id}:${permission.isActive ? 'active' : 'queued'}`;
        }
        if (awaitingRejection(part)) return 'rejecting';
      }
      if (active.has(key)) return 'active';
      if (retainedKeys.has(key)) return 'retained';
      if (exitingKeys.has(key)) return 'exiting';
      return isAssistantActivityPartRunning(part) ? 'delayed' : 'grouped';
    });
  };
  const historyCompactActivityLayoutSignatures = mergeHistorySegmentMaps(
    mapHistorySegments((segment, index) =>
      createMemo(() =>
        getCompactActivityLayoutSegment(
          segment.entries(),
          historySegmentPresentation[index]!.visibleActive,
          historySegmentPresentation[index]!.retained,
          historySegmentPresentation[index]!.exiting
        )
      )
    )
  );
  const compactActivityLayoutSignatures = createMemo(() =>
    mergeSegmentMaps(
      historyCompactActivityLayoutSignatures(),
      getCompactActivityLayoutSegment(
        tailMessages(),
        visibleActiveActivityPartKeys,
        retainedActivityPartKeys,
        exitingActivityPartKeys
      )
    )
  );

  createEffect(compactActivityLayoutSignatures, (current) => {
    scheduleChangedLayoutRowMeasurements(previousCompactActivityLayoutSignatures, current);

    previousCompactActivityLayoutSignatures = new Map(current);
  });

  const stickyPreviewGeometry = createMemo(() => {
    // Sticky state must follow current painted geometry. IntersectionObserver bounds can remain
    // stale while a fully visible prompt moves or an assistant row grows. Geometry changes are
    // explicitly coalesced so row measurement publication does not rerun this DOM pass by itself.
    stickyPreviewGeometryVersion();
    const throttledViewportHeight = stickyPreviewViewportHeight();
    const currentViewportHeight =
      throttledViewportHeight > 0 ? throttledViewportHeight : viewportHeight();
    const currentScrollTop = throttledViewportHeight > 0 ? stickyPreviewScrollTop() : scrollTop();
    if (!containerRef || currentViewportHeight < STICKY_PREVIEW_MIN_VIEWPORT_HEIGHT_PX) {
      return null;
    }

    const virtualized = shouldVirtualize();
    // The pinned range already accounts for width compensation. Looking up the
    // corrected scrollTop in the old prefixes can briefly select an earlier prompt.
    const currentVisibleRange = untrack(() =>
      virtualized && !widthResizePinnedMessageId()
        ? (() => {
            const metrics = virtualMetrics();
            return calculateVirtualRangeFromMetrics({
              metrics,
              scrollTop: getVirtualScrollTop(currentScrollTop),
              viewportHeight: currentViewportHeight,
            });
          })()
        : visibleRange()
    );
    const containerRect = containerRef.getBoundingClientRect();
    let firstVisibleMessageIndex: number | null = null;
    const visibleMessages = messageSnapshots();
    const mountedStart = virtualized ? currentVisibleRange.start : 0;
    const mountedEnd = virtualized ? currentVisibleRange.end : visibleMessages.length;

    for (let index = mountedStart; index < mountedEnd; index += 1) {
      const row = mountedMessageRows.get(visibleMessages[index]?.info.id ?? '');
      if (!row) continue;
      const rowRect = row.getBoundingClientRect();
      const rowTop = rowRect.top - containerRect.top;
      const rowBottom = rowRect.bottom - containerRect.top;
      if (rowBottom <= 0 || rowTop >= currentViewportHeight) continue;
      firstVisibleMessageIndex =
        index > 0 && rowTop > 0 && visibleMessages[index]?.info.role === 'user' ? index - 1 : index;
      break;
    }

    if (firstVisibleMessageIndex === null && virtualized) {
      const metrics = untrack(virtualMetrics);
      firstVisibleMessageIndex = getFirstVisibleMessageIndexFromVirtualMetrics({
        metrics,
        scrollTop: getVirtualScrollTop(currentScrollTop),
      });
    }

    return {
      firstVisibleMessageIndex,
      virtualized,
      currentVisibleRange,
      containerRect,
      currentViewportHeight,
    };
  });
  const stickyFirstVisibleMessageIndex = createMemo(
    () => stickyPreviewGeometry()?.firstVisibleMessageIndex ?? null
  );
  // Scrolling within a row changes its geometry, not its prompt. Keep prompt parsing reactive
  // to content and history changes without repeating the transcript search on every frame.
  const stickyPreviewSelection = createMemo(() => {
    const firstVisibleMessageIndex = stickyFirstVisibleMessageIndex();
    const visibleMessages = messageSnapshots();
    let preview = getStickyUserMessagePreview(
      visibleMessages,
      firstVisibleMessageIndex,
      subagentSessionIds(),
      steeringMessageIds()
    );
    let usesBoundaryPrompt = false;
    if (
      !preview &&
      firstVisibleMessageIndex !== null &&
      visibleMessages[firstVisibleMessageIndex]
    ) {
      const loadedMessageIds = messageIndexById();
      const boundaryPrompts = (olderPromptsOutsideTranscript() ?? [])
        .filter((entry) => entry.info.role === 'user' && !loadedMessageIds.has(entry.info.id))
        .toSorted((left, right) => left.info.time.created - right.info.time.created);
      if (boundaryPrompts.length > 0) {
        const boundaryPreview = getStickyUserMessagePreview(
          [...boundaryPrompts, visibleMessages[firstVisibleMessageIndex]!],
          boundaryPrompts.length,
          subagentSessionIds(),
          steeringMessageIds()
        );
        if (boundaryPreview) {
          preview = { ...boundaryPreview, index: -1 };
          usesBoundaryPrompt = true;
        }
      }
    }
    return preview ? { preview, usesBoundaryPrompt } : null;
  });
  const stickyUserMessagePreviewCandidate = createMemo(() => {
    const geometry = stickyPreviewGeometry();
    const selection = stickyPreviewSelection();
    if (!geometry || !selection) return null;
    const { virtualized, currentVisibleRange, containerRect, currentViewportHeight } = geometry;
    const { preview, usesBoundaryPrompt } = selection;

    const previewElement = getStickyUserMessageSourceElement(preview.id);
    const rowRect = previewElement?.getBoundingClientRect();
    const currentPreviewIndex = messageIndexById().get(preview.id) ?? preview.index;
    const nextUserMessageTop = getStickyUserMessageNextUserMessageTop(
      currentPreviewIndex,
      containerRect
    );
    // On an upward handoff the preceding prompt can be selected while the later card
    // still crosses the overlay. Wait for that card to clear the last painted bounds.
    if (
      previousStickyPreviewId !== preview.id &&
      previousStickyPreviewBounds &&
      nextUserMessageTop !== null &&
      nextUserMessageTop <= previousStickyPreviewBounds.bottom
    ) {
      return null;
    }
    const stickyPreviewBounds =
      previousStickyPreviewId === preview.id
        ? (getStickyUserMessagePreviewBounds(containerRect) ?? previousStickyPreviewBounds)
        : null;
    const shouldShow = shouldShowStickyUserMessagePreview({
      preview,
      shouldVirtualize: virtualized || usesBoundaryPrompt,
      visibleRange: currentVisibleRange,
      rowTop: rowRect ? rowRect.top - containerRect.top : null,
      rowBottom: rowRect ? rowRect.bottom - containerRect.top : null,
      nextUserMessageTop,
      viewportHeight: currentViewportHeight,
      previousPreviewId: previousStickyPreviewId,
      stickyPreviewTop: stickyPreviewBounds?.top ?? null,
      stickyPreviewBottom: stickyPreviewBounds?.bottom ?? null,
    });
    // Collision/handoff effects must still run for new painted geometry, even when the
    // selected prompt is unchanged. Only the content lookup is cached.
    return shouldShow ? { ...preview } : null;
  });

  function getMessageRenderGeometrySignature(
    messageId: string,
    streaming = streamingLayoutProjection()
  ) {
    const index = messageIndexById().get(messageId);
    const message = index === undefined ? undefined : messages()[index];
    if (!message) return null;
    return getMessageEntryRenderGeometrySignature(message, {
      streaming,
      canCompact: canCompactActivityPart,
    });
  }
  function getMessageEntryRenderGeometrySignature(
    message: MessageEntry,
    context: {
      streaming: StreamingLayoutProjection;
      canCompact: (part: AssistantActivityPart) => boolean;
    }
  ) {
    const { streaming } = context;
    const summaryHasOmittedDiffs =
      message.info.role === 'user' &&
      !!message.info.summary &&
      message.info.summary.diffsOmitted === true;
    const errorProjection =
      isAssistantMessage(message.info) && message.info.error
        ? isAbortedAssistantError(message.info.error)
          ? 'aborted'
          : 'error'
        : 'ok';
    const infoProjection = `${message.info.role}:${summaryHasOmittedDiffs ? 1 : 0}:${errorProjection}`;
    const partProjection = message.parts
      .map((part) => {
        if (streaming.hiddenPartKeys?.has(getPresentationPartKey(part))) return `${part.id}:queued`;
        if (part.type === 'text') {
          return `${part.id}:text:${hasVisibleProjectedText(part, streaming) ? 1 : 0}`;
        }
        const visible = shouldShowAssistantPartInline(part);
        if (!isAssistantActivityPart(part)) return `${part.id}:${part.type}:${visible ? 1 : 0}`;
        return `${part.id}:${part.type}:${visible ? 1 : 0}:${context.canCompact(part) ? 1 : 0}:${isAssistantActivityPartRunning(part) ? 1 : 0}`;
      })
      .join('|');
    return `${infoProjection}|${partProjection}`;
  }
  function shouldAcceptRowHeight(
    element: HTMLElement,
    messageId: string,
    height: number,
    measuredHeight: number
  ) {
    // A placeholder's block size comes from virtual metrics; recording it as a measurement would
    // promote a provisional estimate to an exact content height.
    if (element.classList.contains('interactive-item-virtual-placeholder')) return false;
    // A reloading summary is not a new exact measurement of the previously painted diff.
    const hold = inlineDiffHeightHolds.get(messageId);
    if (hold && hold.height > 0) {
      const footprint = inlineDiffFootprints.get(messageId);
      const width = measuredRowInlineSizes.get(element);
      if (footprint && width && !heldPreviewRows.has(element)) {
        const reserved =
          Math.abs(width - footprint.width) <= 0.5
            ? measuredHeights.get(messageId)
            : alignBlockSizeToPixel(footprint.nonProse + inlineDiffProseHeight(element));
        if (reserved && reserved !== hold.height) {
          hold.height = reserved;
          element.style.minHeight = `${reserved}px`;
        }
      }
      return false;
    }
    rememberInlineDiffFootprint(element, messageId, measuredHeight);
    if (height !== 0) {
      zeroHeightRenderGeometrySignatures.delete(messageId);
      forcedVirtualContentMessageIds.delete(messageId);
      return true;
    }
    if (element.childElementCount > 0 || element.textContent?.trim()) return false;

    const signature = getMessageRenderGeometrySignature(messageId);
    if (signature === null) return false;
    zeroHeightRenderGeometrySignatures.set(messageId, signature);
    return true;
  }

  function measureVisibleItems() {
    if (!shouldMeasureRows()) return false;
    if (!trackRef) return;
    const items = trackRef.querySelectorAll<HTMLElement>('[data-msg-id]');
    const measuredRects = [...items].map((element) => element.getBoundingClientRect());
    const measuredHeightsFromLayout = measuredRects.map((rect) => rect.height);
    const hasLayoutMeasurements = measuredHeightsFromLayout.some((height) => height > 0);
    const noLayoutFallbackHeight = hasLayoutMeasurements
      ? 0
      : Math.max(1, Math.floor((containerRef?.scrollHeight || 0) / Math.max(1, items.length)));
    let changed = false;
    items.forEach((el, index) => {
      const id = el.dataset.msgId;
      if (!id) return;
      measuredRowInlineSizes.set(el, measuredRects[index]?.width ?? 0);
      const measuredHeight = hasLayoutMeasurements
        ? measuredHeightsFromLayout[index]!
        : noLayoutFallbackHeight;
      const h = alignMeasuredRowBlockSize(el, measuredHeight);
      if (!shouldAcceptRowHeight(el, id, h, measuredHeight)) return;
      if ((measuredHeights.get(id) ?? -1) !== h) {
        measuredHeights.set(id, h);
        markVirtualMetricsDirty(id);
        changed = true;
      }
    });
    if (changed) scheduleMeasurementPublish('content');
    return changed;
  }

  function measureMountedRows(
    rows: Array<{ element: HTMLDivElement; messageId: string }>,
    publish = true,
    scrollDestination?: number
  ) {
    // Tests and no-layout environments may never deliver ResizeObserver entries, so virtualization
    // must not depend on observer callbacks alone.
    const rects = rows.map(({ element }) => element.getBoundingClientRect());
    const measurements = rows.flatMap(({ element, messageId }, index) => {
      const rect = rects[index]!;
      measuredRowInlineSizes.set(element, rect.width);
      // Collapsed cross-message activity can already be empty when the batch runs. Certify those
      // projected zeros too; ResizeObserver may not redeliver a zero after its cache was invalidated.
      if (rect.height <= 0 && !knownZeroHeightMessageIds().has(messageId)) return [];
      const height = alignMeasuredRowBlockSize(element, rect.height);
      if (!shouldAcceptRowHeight(element, messageId, height, rect.height)) return [];
      return [{ messageId, height }];
    });
    const result = applyRowHeightMeasurements(measurements, { scrollDestination });
    if (!result.changed) return false;
    if (publish) scheduleMeasurementPublish('content', result.scrollAdjusted);
    return true;
  }

  function applyRowHeightMeasurements(
    measurements: Array<{ messageId: string; height: number }>,
    options?: { widthReflow?: boolean; scrollDestination?: number }
  ) {
    // ResizeObserver reports after layout. Use the old prefix metrics to offset growth above the
    // viewport before paint, including while the user is actively scrolling.
    const metricsBefore = containerRef && shouldVirtualize() ? virtualMetrics() : null;
    const activeSessionId = state.activeSessionId;
    const pendingHistory = activeSessionId ? getCurrentPendingHistoryAnchor(activeSessionId) : null;
    // A wheel step can mount shorter rows before onScroll refreshes the pending
    // anchor. Compensate that step against its own destination, not the old row.
    const historyOwnsAnchor =
      pendingHistory?.anchor && pendingHistory.ownershipEpoch === userScrollOwnershipEpoch;
    let firstVisibleIndex: number | null = null;
    let measurementScrollTop = 0;
    let mountedDetachedAnchorAlreadyPreserved = false;
    // Chromium keeps its own thumb destination until release. Prefix compensation writes
    // fight that destination and the next native move reverses them. Touch and wheel
    // scrolling still need compensation for newly measured content above their destination.
    const thumbTop = nativeScrollbarActive ? options?.scrollDestination : undefined;
    if (
      metricsBefore &&
      thumbTop !== undefined &&
      thumbTop < lastObservedScrollTop - 0.5 &&
      !historyOwnsAnchor
    ) {
      firstVisibleIndex = getFirstVisibleMessageIndexFromVirtualMetrics({
        metrics: metricsBefore,
        scrollTop: getVirtualScrollTop(thumbTop),
      });
    } else if (
      metricsBefore &&
      containerRef &&
      !autoScroll() &&
      !historyOwnsAnchor &&
      !nativeScrollbarActive
    ) {
      const top = containerRef.scrollTop;
      const destination = options?.scrollDestination;
      // Mounting estimated rows can shorten the range before the spacer is reconciled.
      // Use the pre-clamp destination for both the prefix lookup and the scroll correction.
      const clamped =
        destination !== undefined &&
        destination > top + 0.5 &&
        getDistanceFromBottom(containerRef) <= 1;
      measurementScrollTop = clamped ? destination : top;
      const detachedAnchorElement = lastDetachedVisibleAnchor
        ? getMountedScrollAnchorElement(lastDetachedVisibleAnchor)
        : null;
      const detachedAnchorTargetTop = lastDetachedVisibleAnchor
        ? detachedAnchorElement?.dataset.msgId === lastDetachedVisibleAnchor.messageId
          ? (lastDetachedVisibleAnchor.messageTop ?? lastDetachedVisibleAnchor.top)
          : lastDetachedVisibleAnchor.top
        : 0;
      mountedDetachedAnchorAlreadyPreserved = !!(
        !options?.widthReflow &&
        lastDetachedVisibleAnchor &&
        detachedAnchorElement &&
        Math.abs(measurementScrollTop - lastDetachedVisibleAnchorScrollTop) <= 1 &&
        Math.abs(
          detachedAnchorElement.getBoundingClientRect().top -
            containerRef.getBoundingClientRect().top -
            detachedAnchorTargetTop
        ) <= 1
      );
      firstVisibleIndex =
        options?.widthReflow && widthResizeAnchor
          ? (messageIndexById().get(widthResizeAnchor.messageId) ?? null)
          : !clamped && lastDetachedVisibleAnchor && detachedAnchorElement
            ? (messageIndexById().get(lastDetachedVisibleAnchor.messageId) ?? null)
            : getFirstVisibleMessageIndexFromVirtualMetrics({
                metrics: metricsBefore,
                scrollTop: getVirtualScrollTop(measurementScrollTop),
              });
    }
    let scrollAdjustment = 0;
    let changed = false;

    for (const { messageId, height } of measurements) {
      const previousHeight = measuredHeights.get(messageId);
      if ((previousHeight ?? -1) === height) continue;

      if (height > 0) {
        zeroHeightRenderGeometrySignatures.delete(messageId);
      }

      if (firstVisibleIndex !== null) {
        const index = messageIndexById().get(messageId);
        if (index !== undefined && index < firstVisibleIndex) {
          const previousEffectiveHeight =
            previousHeight ??
            (metricsBefore
              ? metricsBefore.prefix.at(index + 1)! - metricsBefore.prefix.at(index)!
              : undefined);
          if (previousEffectiveHeight !== undefined) {
            scrollAdjustment += height - previousEffectiveHeight;
          }
        }
      }

      measuredHeights.set(messageId, height);
      markVirtualMetricsDirty(messageId);
      changed = true;
    }

    const scrollAdjusted =
      thumbTop === undefined &&
      !mountedDetachedAnchorAlreadyPreserved &&
      Math.abs(scrollAdjustment) > 0.5;
    if (thumbTop !== undefined) {
      updateColdPrefixReserve(thumbTop, scrollAdjustment);
    } else if (scrollAdjusted) {
      setPreservedScrollTop(measurementScrollTop + scrollAdjustment);
    }
    if (widthResizeActive && widthResizeAnchor && widthResizeCanOwnScroll()) {
      restoreVisibleScrollAnchor(widthResizeAnchor);
    }

    return { changed, scrollAdjusted };
  }

  function setMeasuredHeightsFor(entries: ResizeObserverEntry[]) {
    const measurements: Array<{ messageId: string; height: number }> = [];
    let everyInlineSizeChanged = entries.length > 0;
    for (const entry of entries) {
      // SAFETY: The surrounding shape or discriminator check establishes the HTMLDivElement contract used below.
      const element = entry.target as HTMLDivElement;
      const messageId = element.dataset.msgId;
      const borderBoxSize = entry.borderBoxSize?.[0];
      const rect = borderBoxSize ? null : element.getBoundingClientRect();
      const measuredHeight = borderBoxSize?.blockSize ?? rect?.height ?? 0;
      const inlineSize = borderBoxSize?.inlineSize ?? rect?.width ?? 0;
      if (
        !messageId ||
        !element.isConnected ||
        mountedMessageRows.get(messageId) !== element ||
        measuredHeight < 0
      ) {
        continue;
      }

      const previousInlineSize = measuredRowInlineSizes.get(element);
      const inlineSizeChanged =
        previousInlineSize !== undefined && Math.abs(previousInlineSize - inlineSize) > 0.5;
      measuredRowInlineSizes.set(element, inlineSize);

      const height = alignMeasuredRowBlockSize(element, measuredHeight, true);
      if (!shouldAcceptRowHeight(element, messageId, height, measuredHeight)) continue;
      const heightChanged = (measuredHeights.get(messageId) ?? -1) !== height;
      if (
        !inlineSizeChanged &&
        !(widthResizeActive && !heightChanged && widthResizeNewlyMountedRows.has(element))
      ) {
        everyInlineSizeChanged = false;
      }

      measurements.push({
        messageId,
        height,
      });
    }

    let fontChanged = false;
    if (!everyInlineSizeChanged && containerRef) {
      const currentFontSignature = getFontLayoutSignature(containerRef);
      fontChanged = currentFontSignature !== lastContainerFontSignature;
      if (fontChanged) {
        lastContainerFontSignature = currentFontSignature;
        beginWidthResize({ fontChanged: true });
      }
    }
    let widthReflowOnly =
      measurements.length > 0 &&
      (everyInlineSizeChanged || fontChanged || widthResizeIncludesFontChange);

    if (state.streamingPartId || state.streamingText.length > 0 || pendingExpansionScrollAnchor) {
      widthReflowOnly = false;
    }

    if (widthReflowOnly) beginWidthResize();
    const result = applyRowHeightMeasurements(measurements, { widthReflow: widthReflowOnly });
    if (!result.changed) return;
    if (widthReflowOnly) queueWidthResizeAnchorSettle();

    scheduleMeasurementPublish(widthReflowOnly ? 'width' : 'content', result.scrollAdjusted);
    restorePendingHistoryAnchorIfMounted();
    scheduleStickyPreviewGeometryRefresh({ force: !widthReflowOnly });
    scheduleVisibleMeasurement({ afterResize: true, widthResize: widthReflowOnly });
  }

  function scheduleMeasurementPublish(reason: 'content' | 'width', scrollAdjusted = false) {
    if (reason === 'width' && shouldVirtualize()) {
      pendingWidthMeasurementPublish = true;
      beginWidthResize();
      return;
    }

    pendingWidthMeasurementPublish = false;
    publishMeasurementVersion({ skipGenericAnchor: scrollAdjusted });
  }

  function captureMountedVisibleScrollAnchorWithTopPad(
    topPad: number,
    preferStableRenderItem = false,
    options?: {
      maxRenderItemTopClip?: number;
      restrictToFirstVisibleRow?: boolean;
      skipThinkingRenderItems?: boolean;
    }
  ) {
    if (!containerRef) return null;

    const containerRect = containerRef.getBoundingClientRect();
    let firstVisibleRow: VisibleScrollAnchor | null = null;
    for (const row of containerRef.querySelectorAll<HTMLElement>('[data-msg-id]')) {
      const rect = row.getBoundingClientRect();
      if (rect.top >= containerRect.bottom) break;
      if (rect.bottom <= containerRect.top) continue;
      const messageId = row.dataset.msgId;
      if (!messageId) continue;
      const rowAnchor = {
        messageId,
        top: rect.top - containerRect.top,
        topPad,
      };
      if (row.classList.contains('interactive-request')) return rowAnchor;
      if (!preferStableRenderItem) return rowAnchor;
      firstVisibleRow ??= rowAnchor;

      // Compact activity summaries can move to an older owner after a prepend. Follow their
      // preserved group identity across rows; otherwise prefer stable transcript content.
      for (const element of row.querySelectorAll<HTMLElement>('[data-assistant-render-key]')) {
        if (options?.skipThinkingRenderItems && element.querySelector('.chat-thinking-box')) {
          continue;
        }
        const renderKey = element.dataset.assistantRenderKey;
        if (!renderKey || element.getClientRects().length === 0) continue;
        const elementRect = element.getBoundingClientRect();
        if (
          elementRect.bottom <= containerRect.top ||
          elementRect.top >= containerRect.bottom ||
          elementRect.height <= 0 ||
          elementRect.top <
            containerRect.top - (options?.maxRenderItemTopClip ?? Number.POSITIVE_INFINITY)
        ) {
          continue;
        }
        const activityGroupKey = element.dataset.assistantActivityGroupKey;
        if (renderKey.startsWith('activity-group:')) {
          if (!activityGroupKey) continue;
          return {
            messageId,
            activityGroupKey,
            top: elementRect.top - containerRect.top,
            messageTop: rowAnchor.top,
            topPad,
          };
        }
        return {
          messageId,
          renderKey,
          top: elementRect.top - containerRect.top,
          messageTop: rowAnchor.top,
          topPad,
        };
      }
      if (options?.restrictToFirstVisibleRow) return firstVisibleRow;
    }
    return firstVisibleRow;
  }

  function captureWidthResizeVisibleScrollAnchor(
    predictedMovement = 0,
    preferFullyVisible = false
  ) {
    if (!containerRef) return null;

    if (!preferFullyVisible) {
      const exactAnchor = captureExactPaintedVisibleScrollAnchor(predictedMovement);
      if (exactAnchor) return exactAnchor;
    }

    const containerRect = containerRef.getBoundingClientRect();
    let firstVisibleRow: VisibleScrollAnchor | null = null;
    for (const row of containerRef.querySelectorAll<HTMLElement>('[data-msg-id]')) {
      const rect = row.getBoundingClientRect();
      const predictedTop = rect.top - predictedMovement;
      const predictedBottom = rect.bottom - predictedMovement;
      if (predictedBottom <= containerRect.top || predictedTop >= containerRect.bottom) continue;
      const messageId = row.dataset.msgId;
      if (!messageId) continue;
      const anchor = {
        messageId,
        top: predictedTop - containerRect.top,
        topPad: 0,
      };
      firstVisibleRow ??= anchor;
      if (!preferFullyVisible) break;
      if (predictedTop >= containerRect.top && predictedBottom <= containerRect.bottom) {
        return { ...anchor, element: row };
      }
    }

    return refineTallRenderItemScrollAnchor(firstVisibleRow, WIDTH_RESIZE_ANCHOR_INSET_PX, {
      includeCompact: true,
    });
  }

  function captureExactPaintedVisibleScrollAnchor(
    predictedMovement = 0,
    skipThinking = false,
    belowStickyPrompt = false,
    scope?: HTMLElement
  ): VisibleScrollAnchor | null {
    if (!containerRef) return null;
    const root = scope ?? containerRef;
    const containerRect = containerRef.getBoundingClientRect();
    // A paragraph behind the sticky prompt is not a painted destination. Pinning it
    // during deferred hydration lets its growing diff push the visible prose below it.
    // The fade and collision safety margin still expose transcript content.
    // Only diff-preview owners opt in: width reflow and thinking anchors must keep the
    // topmost transcript block, or a resize after PageDown moves the reader's text.
    const stickySolidGap = belowStickyPrompt
      ? containerRef.querySelector<HTMLElement>(
          '.latest-user-message-sticky-overlay .latest-user-message-sticky-bottom-solid'
        )
      : null;
    const visibleTop = Math.max(
      containerRect.top + 8,
      stickySolidGap?.getBoundingClientRect().bottom ?? containerRect.top
    );
    const selector = 'p, h1, h2, h3, h4, h5, h6, pre, table, li';
    const selection: PaintedScrollAnchorSelection = { candidate: null };
    const consider = (element: HTMLElement, renderItem: HTMLElement | null) => {
      const rect = element.getBoundingClientRect();
      if (
        rect.top - predictedMovement >= visibleTop &&
        rect.bottom - predictedMovement <= containerRect.bottom - 8 &&
        rect.height > 8 &&
        (!selection.candidate || rect.top < selection.candidate.rect.top)
      ) {
        selection.candidate = { element, renderItem, rect };
      }
    };
    // Preserve assistant-before-user ordering for ties without sorting or rereading rectangles.
    for (const renderItem of root.querySelectorAll<HTMLElement>('[data-assistant-render-key]')) {
      for (const element of renderItem.querySelectorAll<HTMLElement>(selector)) {
        if (!skipThinking || !element.closest('.chat-thinking-box')) consider(element, renderItem);
      }
    }
    for (const element of root.querySelectorAll<HTMLElement>('.user-message-card')) {
      consider(element, null);
    }
    const selected = selection.candidate;
    const row = selected?.element.closest<HTMLElement>('[data-msg-id]');
    const messageId = row?.dataset.msgId;
    if (!selected || !row || !messageId) return null;

    const rect = selected.rect;
    const sameTag = selected.renderItem
      ? Array.from(selected.renderItem.querySelectorAll<HTMLElement>(selected.element.tagName))
      : [];
    return {
      messageId,
      renderKey: selected.renderItem?.dataset.assistantRenderKey,
      element: selected.element,
      elementTag: selected.renderItem ? selected.element.tagName : undefined,
      elementOrdinal: selected.renderItem ? sameTag.indexOf(selected.element) : undefined,
      elementText: selected.renderItem
        ? (selected.element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
        : undefined,
      top: rect.top - predictedMovement - containerRect.top,
      messageTop: row.getBoundingClientRect().top - predictedMovement - containerRect.top,
      topPad: 0,
    };
  }

  function rememberThinkingReadingAnchor(anchor: VisibleScrollAnchor | null) {
    thinkingReadingAnchor = anchor?.elementTag
      ? { anchor: { ...anchor, element: undefined }, inputEpoch: directScrollInputEpoch }
      : null;
  }

  function captureThinkingVisibleScrollAnchor() {
    const viewport = containerRef?.getBoundingClientRect();
    const saved =
      thinkingReadingAnchor?.inputEpoch === directScrollInputEpoch
        ? thinkingReadingAnchor.anchor
        : null;
    if (saved && viewport) {
      const element = getMountedScrollAnchorElement(saved);
      const bounds = element?.getBoundingClientRect();
      // Toggling can expose earlier content. Keep the same reading block on the
      // inverse toggle if it still paints at the saved position.
      if (
        element &&
        element.tagName === saved.elementTag &&
        !element.closest('.chat-thinking-box') &&
        bounds &&
        bounds.top >= viewport.top + 8 &&
        bounds.bottom <= viewport.bottom - 8 &&
        Math.abs(bounds.top - viewport.top - saved.top) <= 1
      ) {
        return saved;
      }
    }
    const painted = captureExactPaintedVisibleScrollAnchor(0, true);
    return captureThinkingResponseAnchor(painted) ?? painted;
  }

  function captureThinkingResponseAnchor(prompt: VisibleScrollAnchor | null) {
    if (
      !prompt?.element?.classList.contains('user-message-card') ||
      prompt.top <= getMessageJumpTopInset() + 1
    ) {
      return null;
    }
    // Keep a prompt aligned for reading at the top. Farther down, if a Thinking box can
    // shift that prompt's visible answer, keep the answer rather than the prompt above it.
    const promptIndex = messageIndexById().get(prompt.messageId);
    if (promptIndex === undefined) return null;
    const entries = messages();
    for (let index = promptIndex + 1; index < entries.length; index += 1) {
      const response = entries[index]!;
      const row = mountedMessageRows.get(response.info.id);
      if (!row || response.info.role === 'user') break;
      if (
        response.info.parentID !== prompt.messageId ||
        getThinkingLayoutSignatures([response], true).size === 0
      ) {
        continue;
      }
      const readingAnchor = captureExactPaintedVisibleScrollAnchor(0, true, false, row);
      if (readingAnchor) return readingAnchor;
    }
    return null;
  }

  function replaceClippedRequestWidthResizeAnchor(anchor: VisibleScrollAnchor | null) {
    if (!anchor) return null;
    const row = mountedMessageRows.get(anchor.messageId);
    const anchorTop = anchor.messageTop ?? anchor.top;
    return row?.classList.contains('interactive-request') && anchorTop < 0
      ? (captureWidthResizeVisibleScrollAnchor(0, true) ?? anchor)
      : anchor;
  }

  function rememberDetachedVisibleAnchor(anchor: VisibleScrollAnchor | null) {
    lastDetachedVisibleAnchor = anchor;
    lastDetachedVisibleAnchorScrollTop = containerRef?.scrollTop ?? 0;
    lastDetachedVisibleAnchorClientWidth = containerRef?.clientWidth ?? 0;
  }

  function captureVisibleScrollAnchor(options?: { preferStableRenderItem?: boolean }) {
    if (!containerRef) return null;

    const mountedAnchor = captureMountedVisibleScrollAnchorWithTopPad(
      visibleRange().topPad,
      options?.preferStableRenderItem
    );
    if (mountedAnchor) return mountedAnchor;

    if (observedVisibleMessageBounds.size > 0) {
      const ids = messageIds();
      const range = visibleRange();
      for (let i = range.start; i < range.end && i < ids.length; i += 1) {
        const id = ids[i]!;
        const bounds = observedVisibleMessageBounds.get(id);
        if (bounds && bounds.bottom > 0) {
          return { messageId: id, top: bounds.top, topPad: range.topPad };
        }
      }
    }

    if (!shouldVirtualize()) return null;

    const metrics = virtualMetrics();
    const index = getFirstVisibleMessageIndexFromVirtualMetrics({
      metrics,
      scrollTop: getVirtualScrollTop(containerRef.scrollTop),
    });
    const messageId = index === null ? null : messageIds()[index];
    if (index !== null && messageId) {
      return {
        messageId,
        top:
          getContainerScrollTopForVirtualOffset(metrics.prefix.at(index) ?? 0) -
          containerRef.scrollTop,
        topPad: visibleRange().topPad,
      };
    }
    return null;
  }

  function captureMountedVisibleScrollAnchor() {
    return captureMountedVisibleScrollAnchorWithTopPad(0);
  }

  function captureLastRetainedVisibleScrollAnchor(
    previousIds: readonly string[] | null,
    currentIds: readonly string[]
  ) {
    if (!containerRef || !previousIds) return null;
    let sharedPrefixLength = 0;
    while (
      sharedPrefixLength < previousIds.length &&
      previousIds[sharedPrefixLength] === currentIds[sharedPrefixLength]
    ) {
      sharedPrefixLength += 1;
    }

    const containerRect = containerRef.getBoundingClientRect();
    for (let index = sharedPrefixLength - 1; index >= 0; index -= 1) {
      const messageId = previousIds[index];
      if (!messageId) continue;
      const row =
        mountedMessageRows.get(messageId) ??
        containerRef.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(messageId)}"]`);
      if (!row) continue;
      const rect = row.getBoundingClientRect();
      if (rect.bottom <= containerRect.top || rect.top >= containerRect.bottom) continue;
      return captureMessageScrollAnchor(messageId);
    }
    return null;
  }

  function captureDetachedVisibleScrollAnchor(containerScrollTop: number) {
    if (!shouldVirtualize()) return captureMountedVisibleScrollAnchor();

    const metrics = virtualMetrics();
    const index = getFirstVisibleMessageIndexFromVirtualMetrics({
      metrics,
      scrollTop: containerScrollTop - lastVirtualContentOrigin,
    });
    const messageId = index === null ? null : messageIds()[index];
    if (index === null || !messageId) return null;
    return {
      messageId,
      top: lastVirtualContentOrigin + (metrics.prefix.at(index) ?? 0) - containerScrollTop,
      topPad: 0,
    };
  }

  function capturePaintedVisibleScrollAnchorFromIndex(startIndex: number) {
    if (!containerRef) return null;
    const startMessageId = messageIds()[startIndex];
    if (!startMessageId) return null;
    const containerRect = containerRef.getBoundingClientRect();
    let fallback: VisibleScrollAnchor | null = null;
    // Prefix lookup can land on a row whose gap is visible after its content has cleared the viewport.
    let row: HTMLElement | null = mountedMessageRows.get(startMessageId) ?? null;
    while (row) {
      const rowRect = row.getBoundingClientRect();
      if (rowRect.top >= containerRect.bottom) break;
      const messageId = row.dataset.msgId;
      if (messageId && rowRect.bottom > containerRect.top) {
        fallback ??= { messageId, top: rowRect.top - containerRect.top, topPad: 0 };
        for (const element of row.querySelectorAll<HTMLElement>('[data-assistant-render-key]')) {
          const renderKey = element.dataset.assistantRenderKey;
          if (!renderKey) continue;
          const elementRect = element.getBoundingClientRect();
          if (
            elementRect.height <= 0 ||
            elementRect.bottom <= containerRect.top ||
            elementRect.top >= containerRect.bottom
          ) {
            continue;
          }
          const activityGroupKey = element.dataset.assistantActivityGroupKey;
          return {
            messageId,
            ...(renderKey.startsWith('activity-group:') && activityGroupKey
              ? { activityGroupKey }
              : { renderKey }),
            top: elementRect.top - containerRect.top,
            messageTop: rowRect.top - containerRect.top,
            topPad: 0,
          };
        }
        for (const child of row.children) {
          if (!(child instanceof HTMLElement)) continue;
          const childRect = child.getBoundingClientRect();
          if (
            childRect.height > 0 &&
            childRect.bottom > containerRect.top &&
            childRect.top < containerRect.bottom
          ) {
            return { messageId, top: rowRect.top - containerRect.top, topPad: 0 };
          }
        }
      }
      row = row.nextElementSibling instanceof HTMLElement ? row.nextElementSibling : null;
    }
    return fallback;
  }

  function captureVisibleUserMessageScrollAnchor() {
    if (!containerRef) return null;
    const containerRect = containerRef.getBoundingClientRect();
    for (const card of containerRef.querySelectorAll<HTMLElement>('.user-message-card')) {
      const row = card.closest<HTMLElement>('[data-msg-id]');
      const messageId = row?.dataset.msgId;
      if (!row || !messageId) continue;
      const cardRect = card.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      if (
        cardRect.bottom <= containerRect.top ||
        cardRect.top >= containerRect.top + containerRef.clientHeight / 3 ||
        cardRect.bottom <= rowRect.top ||
        cardRect.top >= rowRect.bottom
      ) {
        continue;
      }
      return {
        messageId,
        element: card,
        top: cardRect.top - containerRect.top,
        messageTop: rowRect.top - containerRect.top,
        topPad: 0,
      };
    }
    return null;
  }

  function refineTallRenderItemScrollAnchor(
    anchor: VisibleScrollAnchor | null,
    preferredViewportOffset = 0,
    options?: { includeCompact?: boolean }
  ) {
    if (!containerRef || !anchor) return anchor;
    const containerRect = containerRef.getBoundingClientRect();
    const preferredTop = Math.min(
      containerRect.bottom - 1,
      containerRect.top + Math.max(0, preferredViewportOffset)
    );
    // Refine within the whole render item. Keeping the descendant recovery tag would
    // resolve the old block again and prevent advancing after it scrolls out of view.
    const renderItem = getMountedScrollAnchorElement({
      ...anchor,
      element: undefined,
      elementTag: undefined,
    });
    if (
      !renderItem ||
      (!options?.includeCompact &&
        renderItem.getBoundingClientRect().height <= containerRef.clientHeight)
    ) {
      return anchor;
    }
    if (!options?.includeCompact) {
      for (const userCard of containerRef.querySelectorAll<HTMLElement>('.user-message-card')) {
        const rect = userCard.getBoundingClientRect();
        if (rect.bottom > containerRect.top && rect.top < containerRect.bottom) return anchor;
      }
    }

    const candidates = Array.from(
      renderItem.querySelectorAll<HTMLElement>(
        '.rendered-markdown :is(p, li, pre, table, blockquote, h1, h2, h3, h4, h5, h6)'
      )
    );
    let low = 0;
    let high = candidates.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (candidates[middle]!.getBoundingClientRect().bottom <= preferredTop) low = middle + 1;
      else high = middle;
    }
    let element = candidates[low];
    if (!element) return anchor;
    let rect = element.getBoundingClientRect();
    while (rect.top <= preferredTop && candidates[low + 1]) {
      const next = candidates[low + 1]!;
      const nextRect = next.getBoundingClientRect();
      if (nextRect.top >= containerRect.bottom) break;
      low += 1;
      element = next;
      rect = nextRect;
    }
    if (rect.height <= 0 || rect.top >= containerRect.bottom) return anchor;

    const row = mountedMessageRows.get(anchor.messageId);
    const sameTag = Array.from(renderItem.querySelectorAll<HTMLElement>(element.tagName));
    return {
      ...anchor,
      element,
      elementTag: element.tagName,
      elementOrdinal: sameTag.indexOf(element),
      elementText: (element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120),
      top: rect.top - containerRect.top,
      messageTop: row ? row.getBoundingClientRect().top - containerRect.top : undefined,
    };
  }

  function genericStructuralAnchorCanOwnScroll(sessionId: string | null) {
    return !(
      disposed ||
      !containerRef ||
      autoScroll() ||
      followModeLocked ||
      pendingScrollToBottomRequest ||
      appendScrollRafId !== 0 ||
      stickyNavigationOwnsScroll() ||
      editingMessage() ||
      pendingExpansionScrollAnchor ||
      diffFocusPauseActive ||
      (sessionId && getCurrentPendingHistoryAnchor(sessionId))
    );
  }

  function scheduleStructuralScrollAnchorRestore(
    anchor: VisibleScrollAnchor,
    sessionId: string | null,
    preserveBottom: boolean
  ) {
    const pending: NonNullable<typeof pendingStructuralScrollAnchor> = {
      anchor,
      sessionId,
      ownershipEpoch: userScrollOwnershipEpoch,
      preserveBottom,
      attempts: 0,
      stableFrames: 0,
      rafId: 0,
      observer: null,
    };
    pendingStructuralScrollAnchor = pending;

    // A replacement can temporarily shorten the track and clamp scrollTop. Restore on each DOM
    // mutation before paint; the frame loop below bounds ownership and handles measurement-only work.
    if (trackRef && globalThis.MutationObserver !== undefined) {
      const observer = new globalThis.MutationObserver(() => {
        if (
          pendingStructuralScrollAnchor !== pending ||
          state.activeSessionId !== sessionId ||
          userScrollOwnershipEpoch !== pending.ownershipEpoch ||
          !genericStructuralAnchorCanOwnScroll(sessionId)
        ) {
          clearPendingStructuralScrollAnchor(pending);
          return;
        }
        restoreVisibleScrollAnchor(anchor, {
          useMessageOffsetFallback: true,
          reserveBottomOverflow: preserveBottom,
        });
      });
      pending.observer = observer;
      observer.observe(trackRef, {
        attributes: true,
        attributeFilter: ['class', 'style'],
        childList: true,
        subtree: true,
      });
    }

    const settle = () => {
      pending.rafId = 0;
      if (pendingStructuralScrollAnchor !== pending) return;
      if (
        state.activeSessionId !== sessionId ||
        userScrollOwnershipEpoch !== pending.ownershipEpoch ||
        !genericStructuralAnchorCanOwnScroll(sessionId)
      ) {
        clearPendingStructuralScrollAnchor(pending);
        return;
      }

      pending.attempts += 1;
      restoreVisibleScrollAnchor(anchor, {
        useMessageOffsetFallback: true,
        reserveBottomOverflow: preserveBottom,
      });

      const element = getMountedScrollAnchorElement(anchor);
      if (element && containerRef) {
        const targetTop =
          element.dataset.msgId === anchor.messageId
            ? (anchor.messageTop ?? anchor.top)
            : anchor.top;
        const currentTop =
          element.getBoundingClientRect().top - containerRef.getBoundingClientRect().top;
        pending.stableFrames =
          Math.abs(currentTop - targetTop) <= 0.5 ? pending.stableFrames + 1 : 0;
      } else {
        pending.stableFrames = 0;
      }

      const stableLongEnough =
        pending.stableFrames >= 2 &&
        (!preserveBottom || pending.attempts >= STRUCTURAL_ANCHOR_SETTLE_FRAME_LIMIT);
      if (stableLongEnough || pending.attempts >= STRUCTURAL_ANCHOR_SETTLE_FRAME_LIMIT) {
        clearPendingStructuralScrollAnchor(pending);
        if (preserveBottom && sessionId) {
          appendBottomReserveTarget = 0;
          if (untrack(appendBottomReserve) > 0.5) setAppendBottomReserve(0);
          pinnedToBottom = true;
          setAutoScroll(true);
          queueMicrotask(() => {
            if (state.activeSessionId !== sessionId || !autoScroll()) return;
            performScroll({ force: true });
            startFollowLoop(sessionId);
          });
        }
        return;
      }

      pending.rafId = requestAnimationFrame(settle);
    };

    queueMicrotask(settle);
  }

  function clearPendingStructuralScrollAnchor(pending = pendingStructuralScrollAnchor) {
    if (!pending || pendingStructuralScrollAnchor !== pending) return;
    pending.observer?.disconnect();
    if (pending.rafId) cancelAnimationFrame(pending.rafId);
    pendingStructuralScrollAnchor = null;
  }

  function captureMessageScrollAnchor(messageId: string) {
    if (!containerRef) return null;
    const row =
      mountedMessageRows.get(messageId) ??
      containerRef.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(messageId)}"]`);
    if (!row) return null;
    return {
      messageId,
      top: row.getBoundingClientRect().top - containerRef.getBoundingClientRect().top,
      topPad: visibleRange().topPad,
    };
  }

  function refreshPendingHistoryAnchor(options?: {
    sessionId?: string;
    messageId?: string;
    owner?: 'history' | 'edit';
    advanceOwnership?: boolean;
  }) {
    const sessionId = options?.sessionId ?? state.activeSessionId;
    if (!sessionId || !containerRef) return false;
    const pendingAnchor = getCurrentPendingHistoryAnchor(sessionId);
    if (!pendingAnchor) return false;
    if (pendingAnchor.invalidated && options?.owner !== 'edit') return false;
    if (options?.advanceOwnership) userScrollOwnershipEpoch += 1;
    if (options?.owner) pendingAnchor.owner = options.owner;
    if (options?.owner === 'edit') pendingAnchor.invalidated = false;

    const editing = editingMessage();
    const preferredMessageId =
      options?.messageId ??
      (pendingAnchor.owner === 'edit' && editing?.sessionId === sessionId
        ? editing.messageId
        : undefined);
    const anchor = preferredMessageId
      ? captureMessageScrollAnchor(preferredMessageId)
      : captureVisibleScrollAnchor();
    if (!anchor && preferredMessageId) return false;
    pendingAnchor.anchor = anchor;
    pendingAnchor.firstMessageId = messageIds()[0];
    pendingAnchor.anchorIndex = anchor ? messageIndexById().get(anchor.messageId) : undefined;
    pendingAnchor.previousScrollHeight = containerRef.scrollHeight;
    pendingAnchor.previousScrollTop = containerRef.scrollTop;
    pendingAnchor.ownershipEpoch = userScrollOwnershipEpoch;
    return true;
  }

  function getMountedScrollAnchorElement(anchor: VisibleScrollAnchor) {
    if (!containerRef) return null;
    if (anchor.element?.isConnected && containerRef.contains(anchor.element)) return anchor.element;
    const row =
      mountedMessageRows.get(anchor.messageId) ??
      containerRef.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(anchor.messageId)}"]`);
    const renderItem = anchor.activityGroupKey
      ? (row?.querySelector<HTMLElement>(
          `[data-assistant-activity-group-key="${CSS.escape(anchor.activityGroupKey)}"]`
        ) ?? row)
      : anchor.renderKey
        ? (row?.querySelector<HTMLElement>(
            `[data-assistant-render-key="${CSS.escape(anchor.renderKey)}"]`
          ) ?? row)
        : row;
    if (renderItem && anchor.elementTag) {
      return (
        recoverScrollAnchorDescendant({
          renderItem,
          elementTag: anchor.elementTag,
          elementOrdinal: anchor.elementOrdinal,
          elementText: anchor.elementText,
        }) ?? renderItem
      );
    }
    return renderItem;
  }

  function restorePendingHistoryAnchorIfMounted() {
    if (restoringPendingHistoryAnchor || nativeScrollbarActive) return false;
    const sessionId = state.activeSessionId;
    if (!sessionId) return false;
    const pendingAnchor = getCurrentPendingHistoryAnchor(sessionId);
    if (
      !pendingAnchor ||
      pendingAnchor.invalidated ||
      pendingAnchor.ownershipEpoch !== userScrollOwnershipEpoch ||
      !pendingAnchor.anchor ||
      !getMountedScrollAnchorElement(pendingAnchor.anchor)
    ) {
      return false;
    }
    restoringPendingHistoryAnchor = true;
    try {
      return restoreVisibleScrollAnchor(pendingAnchor.anchor);
    } finally {
      // Solid flushes row mounts after the setter returns, so cover the rest of this update turn.
      queueMicrotask(() => {
        restoringPendingHistoryAnchor = false;
      });
    }
  }

  function mountedAnchorDelta(
    anchor: VisibleScrollAnchor,
    element: HTMLElement,
    container: HTMLElement
  ) {
    const targetTop =
      element.dataset.msgId === anchor.messageId ? (anchor.messageTop ?? anchor.top) : anchor.top;
    return element.getBoundingClientRect().top - container.getBoundingClientRect().top - targetTop;
  }

  function restoreVisibleScrollAnchor(
    anchor: VisibleScrollAnchor | null,
    options?: { useMessageOffsetFallback?: boolean; reserveBottomOverflow?: boolean }
  ) {
    if (!containerRef) return false;
    // Native key animation can advance before its scroll notification reaches us.
    // Let onScroll translate that destination before treating its movement as reflow.
    if (
      anchor &&
      anchor === hydratedInputDestination &&
      nativeKeyScrollEpoch === directScrollInputEpoch &&
      Math.abs(containerRef.scrollTop - lastObservedScrollTop) > 0.5
    ) {
      return false;
    }
    let delta: number | null = null;
    if (anchor) {
      const element = getMountedScrollAnchorElement(anchor);
      if (element) {
        delta = mountedAnchorDelta(anchor, element, containerRef);
      } else if (shouldVirtualize()) {
        if (options?.useMessageOffsetFallback) {
          const index = messageIndexById().get(anchor.messageId);
          if (index !== undefined) {
            const metrics = virtualMetrics();
            delta =
              getContainerScrollTopForVirtualOffset(metrics.prefix.at(index) ?? 0) -
              containerRef.scrollTop -
              anchor.top;
          }
        } else {
          delta = visibleRange().topPad - anchor.topPad;
        }
      }
    }

    if (delta === null) return false;
    if (Math.abs(delta) > 0.5) {
      const nextScrollTop = containerRef.scrollTop + delta;
      let waitForReserveMount = false;
      if (options?.reserveBottomOverflow) {
        // Keep the target reachable while replacement content consumes the temporary deficit.
        const currentReserve = untrack(appendBottomReserve);
        const unreservedBottom = Math.max(0, bottomScrollTop() - currentReserve);
        const requiredReserve = Math.max(0, nextScrollTop - unreservedBottom);
        if (requiredReserve > 0.5) {
          appendBottomReserveTarget = Math.max(appendBottomReserveTarget, nextScrollTop);
        }
        if (requiredReserve > currentReserve + 0.5) {
          setAppendBottomReserve(requiredReserve);
          waitForReserveMount = true;
        }
      }
      if (waitForReserveMount) {
        queueMicrotask(() => {
          if (!disposed) {
            setPreservedScrollTop(nextScrollTop);
          }
        });
      } else {
        setPreservedScrollTop(nextScrollTop);
      }
    }
    expectedScrollTop = -1;
    ignoreScrollUntil = 0;
    return true;
  }

  // Imperative: reads the current list state. Callers decide when it runs, so it never subscribes
  // the effect or handler that calls it.
  function publishMeasurementVersion(...args: Parameters<typeof publishMeasurementVersionNow>) {
    return untrack(() => publishMeasurementVersionNow(...args));
  }
  function publishMeasurementVersionNow(options?: {
    preserveVisibleAnchor?: boolean;
    skipGenericAnchor?: boolean;
  }) {
    if (!containerRef || options?.preserveVisibleAnchor === false) {
      setMeasurementVersion((version) => version + 1);
      return;
    }

    // A slow page can outlive direct input. Its exact history anchor still owns measurements;
    // generic per-mount anchors must not queue competing restorations after the prepend.
    const sessionId = state.activeSessionId;
    const layoutAnchor = untrack(changedLayoutAnchor);
    if (layoutAnchor) {
      const inputEpoch = changedLayoutAnchorInputEpoch;
      setMeasurementVersion((version) => version + 1);
      // Newly mounted rows may shrink again before the next frame. Preserve the layout owner's
      // target after this reconciliation too, rather than painting a clamped intermediate position.
      queueMicrotask(() => {
        if (
          !disposed &&
          state.activeSessionId === sessionId &&
          untrack(changedLayoutAnchor) === layoutAnchor &&
          directScrollInputEpoch === inputEpoch
        ) {
          restoreVisibleScrollAnchor(layoutAnchor, {
            useMessageOffsetFallback: true,
            reserveBottomOverflow: true,
          });
        }
      });
      return;
    }
    if (
      diffFocusPauseActive ||
      pendingStructuralScrollAnchor ||
      (sessionId && getCurrentPendingHistoryAnchor(sessionId)?.anchor)
    ) {
      setMeasurementVersion((version) => version + 1);
      return;
    }

    const capturedAutoScroll = autoScroll();
    // Prefix compensation has already moved scrollTop, but its spacer has not
    // been published yet. Capturing that intermediate DOM position would restore
    // the same height delta a second time after publication, especially when a
    // slow mount outlives the direct-input window. Explicit owners above still win.
    if (
      options?.skipGenericAnchor ||
      nativeScrollbarActive ||
      capturedAutoScroll ||
      stickyNavigationOwnsScroll() ||
      userScrollRecentlyActive()
    ) {
      setMeasurementVersion((version) => version + 1);
      return;
    }

    const anchor = pendingThinkingLayoutAnchor ?? captureVisibleScrollAnchor();

    setMeasurementVersion((version) => version + 1);

    queueMicrotask(() => {
      if (!nativeScrollbarActive && !stickyNavigationOwnsScroll() && !userScrollRecentlyActive()) {
        restoreVisibleScrollAnchor(pendingThinkingLayoutAnchor ?? anchor);
      }
    });
  }

  function reconcileMountedStickyPreview() {
    const currentStickyPreview = untrack(stickyUserMessagePreview);
    if (
      currentStickyPreview &&
      shouldHideStickyUserMessagePreviewAfterLayout(currentStickyPreview)
    ) {
      setStickyUserMessagePreview(null);
      previousStickyPreviewId = currentStickyPreview.id;
    }
  }

  function flushPendingMountedRowMeasurements(scrollDestination?: number) {
    // Replacing a group of tall placeholders can clamp scrollTop before the first
    // measurement. Compensate from the last destination, just as for a scroll batch.
    if (
      pendingPlaceholderHydration &&
      !nativeScrollbarActive &&
      lastObservedScrollInputEpoch === directScrollInputEpoch
    ) {
      scrollDestination ??= lastObservedScrollTop;
    }
    pendingPlaceholderHydration = false;
    const checkStickyPreview = mountedStickyPreviewCheckPending;
    mountedStickyPreviewCheckPending = false;
    if (disposed || !shouldMeasureRows()) {
      pendingMountedRowMeasurements.clear();
      return;
    }
    const rows = [...pendingMountedRowMeasurements].flatMap(([messageId, element]) =>
      element.isConnected &&
      mountedMessageRows.get(messageId) === element &&
      !element.classList.contains('interactive-item-virtual-placeholder')
        ? [{ element, messageId }]
        : []
    );
    pendingMountedRowMeasurements.clear();
    if (rows.length === 0) {
      if (nativeScrollbarActive && coldPrefixReserve && scrollDestination !== undefined) {
        updateColdPrefixReserve(scrollDestination, 0);
      }
      return;
    }
    if (
      checkStickyPreview &&
      rows.some(({ element }) => element.classList.contains('interactive-request'))
    ) {
      // Match the scroll-handler batch: read sticky geometry before row-height corrections,
      // rather than forcing another layout immediately after those writes.
      reconcileMountedStickyPreview();
    }
    measureMountedRows(rows, true, scrollDestination);
    restorePendingHistoryAnchorIfMounted();
  }

  function observeMeasuredRow(element: HTMLDivElement, messageId: string, active: boolean) {
    if (!active) {
      if (heldPreviewRows.delete(element)) {
        // The held size described the old preview, not the summary that will remount.
        element.style.removeProperty('min-height');
        measuredHeights.delete(messageId);
        estimatedRowHeights()?.delete(messageId);
        markVirtualMetricsDirty(messageId);
      }
      if (mountedMessageRows.get(messageId) === element) mountedMessageRows.delete(messageId);
      if (pendingMountedRowMeasurements.get(messageId) === element) {
        pendingMountedRowMeasurements.delete(messageId);
      }
      measuredRowObserver?.unobserve(element);
      return;
    }

    // MessageRow re-registers the same element after its placeholder hydrates.
    const hydrating = mountedMessageRows.get(messageId) === element;
    mountedMessageRows.set(messageId, element);
    const inlineDiffHeight = inlineDiffHeightHolds.get(messageId)?.height ?? 0;
    if (inlineDiffHeight > 0) element.style.minHeight = `${inlineDiffHeight}px`;
    if (widthResizeActive) widthResizeNewlyMountedRows.add(element);
    const historyOwner = state.activeSessionId
      ? getCurrentPendingHistoryAnchor(state.activeSessionId)
      : undefined;
    // Only the exact prepend that retired its history anchor may batch held-thumb mounts.
    // Other cancellations, streaming mounts, and wheel/touch compensation keep their timing.
    const batchNativePrependMounts =
      nativeScrollbarActive &&
      shouldVirtualize() &&
      historyOwner?.owner === 'history' &&
      historyOwner.batchNativePrependMounts === true &&
      historyOwner.invalidated;
    if (element.classList.contains('interactive-request')) {
      if (batchingScrollMounts || batchNativePrependMounts || hydrating)
        mountedStickyPreviewCheckPending = true;
      else reconcileMountedStickyPreview();
    }
    if (!shouldMeasureRows() && element.classList.contains('interactive-request')) {
      scheduleStickyPreviewGeometryRefresh();
    }
    if (!shouldMeasureRows()) return;

    if (
      shouldVirtualize() &&
      userScrollRecentlyActive() &&
      !hydrating &&
      !batchingScrollMounts &&
      !batchNativePrependMounts
    ) {
      // A first correction can bring another overscan row into range. Its shorter
      // layout may already have clamped the DOM to bottom. Measure from the corrected
      // destination that selected this range, or the clamp is counted a second time.
      const destination =
        !nativeScrollbarActive && lastObservedScrollInputEpoch === directScrollInputEpoch
          ? untrack(scrollTop)
          : undefined;
      measureMountedRows([{ element, messageId }], true, destination);
      restorePendingHistoryAnchorIfMounted();
      if (element.isConnected && mountedMessageRows.get(messageId) === element) {
        measuredRowObserver?.observe(element);
      }
      return;
    }

    // Solid mounts a whole range in one update. Publishing each row's measurement synchronously
    // reconciles that range again and interleaves layout reads with DOM/scroll writes for every row.
    // One microtask measures the connected batch and aligns its history owner before paint.
    if (hydrating) pendingPlaceholderHydration = true;
    pendingMountedRowMeasurements.set(messageId, element);
    if (!mountedRowMeasurementScheduled) {
      mountedRowMeasurementScheduled = true;
      queueMicrotask(() => {
        mountedRowMeasurementScheduled = false;
        flushPendingMountedRowMeasurements();
      });
    }
    if (element.isConnected && mountedMessageRows.get(messageId) === element) {
      measuredRowObserver?.observe(element);
    }
  }

  function cancelScheduledMeasurement() {
    if (measurementRafId) cancelAnimationFrame(measurementRafId);
    measurementRafId = 0;
    measurementScheduled = false;
    pendingMeasurementAfterResize = false;
    pendingMeasurementAfterWidthResize = false;
    pendingMeasurementAfterContentResize = false;
  }

  function scheduleVisibleMeasurement(options?: { afterResize?: boolean; widthResize?: boolean }) {
    if (options?.afterResize) {
      pendingMeasurementAfterResize = true;
      if (options.widthResize) pendingMeasurementAfterWidthResize = true;
      else pendingMeasurementAfterContentResize = true;
    }
    if (measurementScheduled) return;

    measurementScheduled = true;
    const rafId = requestAnimationFrame(() => {
      measurementScheduled = false;
      measurementRafId = 0;
      const hadResize = pendingMeasurementAfterResize;
      const hadWidthResize = pendingMeasurementAfterWidthResize;
      const hadContentResize = pendingMeasurementAfterContentResize;
      pendingMeasurementAfterResize = false;
      pendingMeasurementAfterWidthResize = false;
      pendingMeasurementAfterContentResize = false;
      if (shouldMeasureRows() && hasUnmeasuredMountedRows()) measureVisibleItems();
      if (
        hadWidthResize &&
        !hadContentResize &&
        pendingWidthMeasurementPublish &&
        widthResizeNeedsRangeRefresh()
      ) {
        publishPendingWidthMeasurements();
      }
      const previousTrackHeight = lastTrackHeight;
      lastTrackHeight = trackRef?.getBoundingClientRect().height ?? previousTrackHeight;
      // Follow mode owns the viewport; restoring a collapsing control would scroll away from bottom.
      if (hadResize && pendingExpansionScrollAnchor && autoScroll()) {
        pendingExpansionScrollAnchor = null;
        performScroll({ force: true });
        if (hadWidthResize && !hadContentResize && widthResizeActive) {
          pendingWidthFollowCorrection = true;
          return;
        }
        const sessionId = state.activeSessionId;
        if (sessionId) startFollowLoop(sessionId);
        return;
      }
      if (hadResize && restoreExpansionScrollAnchor()) {
        return;
      }
      if (shouldCorrectBottomAfterResize()) {
        performScroll();
        if (hadWidthResize && !hadContentResize && widthResizeActive) {
          pendingWidthFollowCorrection = true;
          return;
        }
        const sessionId = state.activeSessionId;
        if (sessionId) startFollowLoop(sessionId);
      }
    });
    measurementRafId = measurementScheduled ? rafId : 0;
  }

  function getStickyUserMessagePreviewBounds(containerRect: DOMRect) {
    if (!containerRef) return null;
    // The solid gap and fade paint below the card. Leave room for a row measurement that settles
    // between the scroll event and the next paint so the prompt cannot enter the overlay for a frame.
    const sticky = containerRef.querySelector<HTMLElement>('.latest-user-message-sticky-overlay');
    const stickyRect = sticky?.getBoundingClientRect();
    if (!stickyRect) return null;

    return {
      top: stickyRect.top - containerRect.top,
      bottom: stickyRect.bottom - containerRect.top + STICKY_PREVIEW_COLLISION_BUFFER_PX,
    };
  }

  function handleStickyPreviewGeometryChange() {
    scheduleStickyPreviewGeometryRefresh();
  }

  function getStickyUserMessageSourceElement(messageId: string) {
    const row = mountedMessageRows.get(messageId);
    return row?.querySelector<HTMLElement>('.user-message-card') ?? row;
  }

  function beginUpwardStickyHandoff(
    preview: StickyUserMessagePreview,
    sourceEntered: boolean,
    acceptsBoundaryEntry = false
  ) {
    if (upwardStickyHandoff?.messageId === preview.id) {
      upwardStickyHandoff.preview = preview;
      upwardStickyHandoff.acceptsBoundaryEntry ||= acceptsBoundaryEntry;
      upwardStickyHandoff.sourceEntered ||= sourceEntered;
      upwardStickyHandoff.lastInputAt = performance.now();
      return;
    }
    upwardStickyHandoff = {
      preview,
      messageId: preview.id,
      acceptsBoundaryEntry,
      sourceEntered,
      lastInputAt: performance.now(),
    };
  }

  function clearUpwardStickyHandoff() {
    upwardStickyHandoff = null;
    if (!upwardStickyHandoffReleaseTimer) return;
    clearTimeout(upwardStickyHandoffReleaseTimer);
    upwardStickyHandoffReleaseTimer = 0;
  }

  function scheduleUpwardStickyHandoffRelease() {
    if (upwardStickyHandoffReleaseTimer) clearTimeout(upwardStickyHandoffReleaseTimer);
    upwardStickyHandoffReleaseTimer = setTimeout(() => {
      upwardStickyHandoffReleaseTimer = 0;
      if (upwardStickyHandoff) scheduleStickyPreviewGeometryRefresh({ force: true });
    }, ACTIVE_WHEEL_WINDOW_MS);
  }

  // Imperative: reads the current list state. Callers decide when it runs, so it never subscribes
  // the effect or handler that calls it.
  function shouldDeferStickyDuringUpwardHandoff(
    ...args: Parameters<typeof shouldDeferStickyDuringUpwardHandoffNow>
  ) {
    return untrack(() => shouldDeferStickyDuringUpwardHandoffNow(...args));
  }
  function shouldDeferStickyDuringUpwardHandoffNow() {
    const handoff = upwardStickyHandoff;
    if (!handoff || !containerRef) return false;
    const elapsed = performance.now() - handoff.lastInputAt;

    const source = getStickyUserMessageSourceElement(handoff.messageId);
    if (!source) {
      clearUpwardStickyHandoff();
      return false;
    }
    if (getStickyUserMessagePreviewHideReason(handoff.preview) === 'next-prompt') {
      clearUpwardStickyHandoff();
      setStickyUserMessagePreview(null);
      previousStickyPreviewId = handoff.messageId;
      return false;
    }

    const containerRect = containerRef.getBoundingClientRect();
    const sourceRect = source.getBoundingClientRect();
    if (handoff.preview.index === 0 && sourceRect.top >= containerRect.top) {
      clearUpwardStickyHandoff();
      setStickyUserMessagePreview(null);
      previousStickyPreviewId = handoff.messageId;
      return false;
    }
    const stickyOverlay = containerRef.querySelector<HTMLElement>(
      '.latest-user-message-sticky-overlay'
    );
    const stickyOverlayRect = stickyOverlay?.getBoundingClientRect();
    if (stickyOverlayRect && sourceRect.bottom > stickyOverlayRect.bottom) {
      clearUpwardStickyHandoff();
      setStickyUserMessagePreview(null);
      previousStickyPreviewId = handoff.messageId;
      return false;
    }
    if (sourceRect.bottom >= containerRect.top) {
      handoff.sourceEntered = true;
      return true;
    }
    if (handoff.sourceEntered || elapsed > ACTIVE_WHEEL_WINDOW_MS) {
      clearUpwardStickyHandoff();
      return false;
    }
    return true;
  }

  function getStickyUserMessageNextUserMessageTop(messageIndex: number, containerRect: DOMRect) {
    if (!containerRef) return null;
    const currentMessages = messageSnapshots();
    const steeringIds = steeringMessageIds();
    for (let index = messageIndex + 1; index < currentMessages.length; index += 1) {
      const nextMessage = currentMessages[index];
      if (nextMessage?.info.role !== 'user') continue;
      if (steeringIds.has(nextMessage.info.id)) continue;
      if (isPlanImplementationMessage(nextMessage.info, nextMessage.parts)) continue;
      if (getFollowupActionTitle(nextMessage.info, nextMessage.parts) !== null) continue;

      const nextRow = mountedMessageRows.get(nextMessage.info.id);
      if (!nextRow) return null;
      // Inline editing replaces the prompt card but still blocks the preceding sticky preview.
      // Automatic notices and child-session handoffs have neither prompt surface.
      const nextElement = nextRow.querySelector<HTMLElement>(
        '.user-message-card, .inline-edit-composer-slot'
      );
      if (!nextElement) continue;
      const nextRect = nextElement?.getBoundingClientRect();
      if (!nextRect) return null;

      const nextTop = nextRect.top - containerRect.top;
      const nextBottom = nextRect.bottom - containerRect.top;
      if (nextBottom <= 0) continue;

      return nextTop;
    }

    return null;
  }

  function getNextMountedUserMessageTop(messageId: string, containerRect: DOMRect) {
    if (!containerRef) return null;
    const steeringIds = steeringMessageIds();
    for (const row of containerRef.querySelectorAll<HTMLElement>('.interactive-request')) {
      const rowMessageId = row.dataset.msgId;
      if (rowMessageId === messageId) continue;
      if (rowMessageId && steeringIds.has(rowMessageId)) continue;
      const rowMessageIndex = rowMessageId ? messageIndexById().get(rowMessageId) : undefined;
      const rowMessage = rowMessageIndex === undefined ? undefined : messages()[rowMessageIndex];
      if (rowMessage && isPlanImplementationMessage(rowMessage.info, rowMessage.parts)) continue;
      if (rowMessage && getFollowupActionTitle(rowMessage.info, rowMessage.parts) !== null)
        continue;
      const source = row.querySelector<HTMLElement>(
        '.user-message-card, .inline-edit-composer-slot'
      );
      if (!source) continue;
      const rect = source.getBoundingClientRect();
      if (rect.bottom <= containerRect.top) continue;
      return rect.top - containerRect.top;
    }
    return null;
  }

  function updateScrollbarInset() {
    if (!containerRef) return;
    const scrollbarInset = Math.max(0, containerRef.offsetWidth - containerRef.clientWidth);
    if (scrollbarInset === lastScrollbarInset) return;

    lastScrollbarInset = scrollbarInset;
    containerRef.parentElement?.style.setProperty(
      '--interactive-list-scrollbar-inset',
      `${scrollbarInset}px`
    );
  }

  function restoreExpansionScrollAnchor() {
    const anchor = pendingExpansionScrollAnchor;
    pendingExpansionScrollAnchor = null;
    suppressSyncScrollTop = true;
    const restored = restoreExpansionScrollAnchorFromState({
      anchor,
      container: containerRef,
      now: performance.now(),
      programmaticScrollWindowMs: PROGRAMMATIC_SCROLL_WINDOW_MS,
    });
    suppressSyncScrollTop = false;
    if (!restored) return false;

    const nextScrollTop = restored.nextScrollTop;
    expectedScrollTop = nextScrollTop;
    ignoreScrollUntil = restored.nextIgnoreScrollUntil;
    setScrollTop(nextScrollTop);
    lastObservedScrollTop = nextScrollTop;
    refreshPendingHistoryAnchor({ advanceOwnership: true });
    if (
      anchor?.resumeBottomFollow &&
      distanceFromBottom() <= 1 &&
      !stickyNavigationOwnsScroll() &&
      !editingMessage() &&
      !diffFocusPauseActive
    ) {
      // If the disclosure leaves the latest content visible, keep following later output.
      // Direct input cancels this one-shot handoff by clearing the expansion anchor.
      pinnedToBottom = true;
      setAutoScroll(true);
      const sessionId = state.activeSessionId;
      if (sessionId) startFollowLoop(sessionId);
    }
    return true;
  }

  function getStickyUserMessagePreviewHideReason(
    preview: StickyUserMessagePreview | null,
    geometry?: {
      containerRect: DOMRect;
      stickyBounds: { top: number; bottom: number };
    }
  ): 'next-prompt' | 'source' | null {
    if (!containerRef || !preview) return null;

    const containerRect = geometry?.containerRect ?? containerRef.getBoundingClientRect();
    const stickyBounds = geometry?.stickyBounds ?? getStickyUserMessagePreviewBounds(containerRect);
    if (!stickyBounds) return null;

    const currentPreviewIndex = messageIndexById().get(preview.id) ?? preview.index;
    const nextUserMessageTop =
      getNextMountedUserMessageTop(preview.id, containerRect) ??
      getStickyUserMessageNextUserMessageTop(currentPreviewIndex, containerRect);
    if (
      nextUserMessageTop !== null &&
      nextUserMessageTop !== undefined &&
      nextUserMessageTop <= stickyBounds.bottom
    ) {
      return 'next-prompt';
    }

    const row = getStickyUserMessageSourceElement(preview.id);
    if (!row) return null;

    if (containerRef.clientHeight <= 0) return null;

    const rowRect = row.getBoundingClientRect();
    const rowBottom = rowRect.bottom - containerRect.top;
    return isMessageHiddenBehindStickyPreview({
      rowBottom,
      nextUserMessageTop,
      stickyPreviewBottom: stickyBounds.bottom,
    })
      ? null
      : 'source';
  }

  function shouldHideStickyUserMessagePreviewImmediately(
    preview: StickyUserMessagePreview | null,
    geometry?: {
      containerRect: DOMRect;
      stickyBounds: { top: number; bottom: number };
    }
  ) {
    return getStickyUserMessagePreviewHideReason(preview, geometry) !== null;
  }

  // Imperative: reads the current list state. Callers decide when it runs, so it never subscribes
  // the effect or handler that calls it.
  function shouldHideStickyUserMessagePreviewAfterLayout(
    ...args: Parameters<typeof shouldHideStickyUserMessagePreviewAfterLayoutNow>
  ) {
    return untrack(() => shouldHideStickyUserMessagePreviewAfterLayoutNow(...args));
  }
  function shouldHideStickyUserMessagePreviewAfterLayoutNow(
    preview: StickyUserMessagePreview | null,
    geometry?: {
      containerRect: DOMRect;
      stickyBounds: { top: number; bottom: number };
    }
  ) {
    const reason = getStickyUserMessagePreviewHideReason(preview, geometry);
    if (reason !== 'source') return reason === 'next-prompt';
    if (preview?.index === 0 && containerRef) {
      const source = getStickyUserMessageSourceElement(preview.id);
      if (
        source &&
        source.getBoundingClientRect().top >= containerRef.getBoundingClientRect().top
      ) {
        return true;
      }
    }
    return !(activeSessionWorking() && !userScrollRecentlyActive());
  }

  function distanceFromBottom() {
    if (activityExitBottomTarget !== null && containerRef) {
      return Math.max(0, activityExitBottomTarget - containerRef.scrollTop);
    }
    return getDistanceFromBottom(containerRef);
  }

  function setPreservedScrollTop(nextScrollTop: number) {
    if (!containerRef) return;
    const inputDestination = hydratedInputDestination;
    if (inputDestination && nativeKeyScrollEpoch === directScrollInputEpoch) {
      // Measurement may compensate before the native key's scroll event arrives.
      // Preserve that movement before this write advances lastObservedScrollTop.
      const movement = lastObservedScrollTop - containerRef.scrollTop;
      if (Math.abs(movement) > 0.5) {
        inputDestination.top += movement;
        if (inputDestination.messageTop !== undefined) inputDestination.messageTop += movement;
      }
    }
    suppressSyncScrollTop = true;
    containerRef.scrollTop = Math.max(0, nextScrollTop);
    suppressSyncScrollTop = false;
    if (directMovementAnchor) {
      // Row measurement compensation preserves the user's painted destination. Do not
      // count its scroll-coordinate change as another gesture on the next scroll event.
      directMovementAnchor.scrollTop = containerRef.scrollTop;
    }
    lastObservedScrollTop = containerRef.scrollTop;
    lastObservedScrollInputEpoch = directScrollInputEpoch;
    (() => {
      setScrollTop(containerRef!.scrollTop);
      setViewportHeight(containerRef!.clientHeight);
    })();
    scheduleStickyPreviewViewportState(containerRef.scrollTop, containerRef.clientHeight);
  }

  function bottomScrollTop() {
    if (!containerRef) return 0;
    if (activityExitBottomTarget !== null) return activityExitBottomTarget;

    return Math.max(0, containerRef.scrollHeight - containerRef.clientHeight);
  }

  // During a burst the follower can trail the physical bottom by more than the space a tool
  // exit or tray collapse removes. That removal cannot clamp the viewport, so freezing the follower
  // behind a collapse target or summary anchor would only discard its momentum on every completed
  // tool, and each restart from rest lets the lag grow again. Settled following keeps those owners.
  let removalOutrunInTask = 0;
  function easingFollowerOutrunsRemoval(reserve: number) {
    if (
      !containerRef ||
      !bottomFollowMotion.active ||
      activeFollowLoopSessionId !== state.activeSessionId ||
      !untrack(autoScroll) ||
      pointerScrollOwnershipActive ||
      userScrollRecentlyActive()
    )
      return false;
    // Entrances mounted in this update start from zero before paint, and earlier removals in the
    // same task may not have reached layout yet. Either shrinks the range like the removal itself.
    const room =
      getDistanceFromBottom(containerRef) -
      getPendingMeasuredEntranceHeight(containerRef) -
      removalOutrunInTask;
    if (room <= reserve + 1) return false;
    if (!removalOutrunInTask) queueMicrotask(() => (removalOutrunInTask = 0));
    removalOutrunInTask += Math.max(reserve, 0.5);
    return true;
  }

  // Standalone questions sit below the activity tray. While following, keep the
  // answer controls at the bottom instead of preserving the departing tool's slot.
  function followingQuestion() {
    return (
      followRequested && !pointerScrollOwnershipActive && untrack(standaloneQuestions).length > 0
    );
  }

  function reserveActivityExitSpace(key: string) {
    if (followingQuestion()) return;
    if (isDetachedReader()) {
      reserveCollapsedActivityTraySpace(new Set([key]));
      return;
    }
    if (
      !containerRef ||
      containerRef.scrollTop <= 0 ||
      (!pointerScrollOwnershipActive &&
        (!autoScroll() || (!pinnedToBottom && getDistanceFromBottom(containerRef) > 2))) ||
      stickyNavigationOwnsScroll()
    ) {
      return;
    }
    const partId = key.slice(key.lastIndexOf('\u0000') + 1);
    const item = containerRef.querySelector<HTMLElement>(
      `[data-activity-part-id="${CSS.escape(partId)}"]`
    );
    if (!item) return;
    const preserveCurrentBottomTarget = () => {
      activityExitBottomTarget ??= containerRef!.scrollTop;
      if (containerRef!.scrollTop > activityExitBottomTarget + 0.5) {
        setPreservedScrollTop(activityExitBottomTarget);
      }
    };

    const tray = item.closest<HTMLElement>('.assistant-active-activity-tray');
    const trayStyles = tray ? getComputedStyle(tray) : null;
    const gap = Number.parseFloat(trayStyles?.rowGap || '') || 0;
    const summary = tray?.querySelector<HTMLElement>('.assistant-active-activity-summary');
    const itemViewport = tray?.querySelector<HTMLElement>('.assistant-active-activity-items');
    const remainingItems = tray?.querySelectorAll(
      ':scope > .assistant-active-activity-items > .assistant-active-activity-item:not(.is-exiting)'
    );
    const maxVisibleItems = Number.parseInt(itemViewport?.dataset.maxVisibleItems || '', 10);
    if (
      remainingItems &&
      Number.isFinite(maxVisibleItems) &&
      remainingItems.length > maxVisibleItems
    ) {
      // The tray keeps its height; a held thumb must not gain a target that pulls it back.
      // Neither may an easing follower, which no flow change here can clamp.
      if (pointerScrollOwnershipActive || easingFollowerOutrunsRemoval(0)) return;
      preserveCurrentBottomTarget();
      const target = activityExitBottomTarget;
      requestAnimationFrame(() => {
        if (
          target === null ||
          activityExitBottomTarget !== target ||
          !containerRef ||
          userScrollRecentlyActive()
        ) {
          return;
        }
        setPreservedScrollTop(target);
      });
      return;
    }

    let reserve = item.getBoundingClientRect().height + gap;
    if (trayStyles && remainingItems?.length === 1 && remainingItems[0] === item) {
      // The wrapper disappears after its last item finishes exiting. Its own padding is
      // outside the measured item and must be reserved once, before publishing exit membership.
      reserve +=
        (Number.parseFloat(trayStyles.paddingTop) || 0) +
        (Number.parseFloat(trayStyles.paddingBottom) || 0);
    }
    // The CSS sibling selector drops the next surviving item's leading padding when the first
    // non-exiting item leaves. Measure that space BEFORE changing exiting membership: subsequent
    // completions otherwise see already-shrunken siblings and permanently under-reserve the tray.
    // Preserve this with scroll-activity-collapse.spec.ts, including its amplified-spacing case.
    const nextItem = remainingItems?.[0] === item ? remainingItems[1] : undefined;
    const nextContent = nextItem?.querySelector<HTMLElement>(
      '.assistant-active-activity-item-content'
    );
    if (nextItem && nextContent && nextItem.getClientRects().length > 0) {
      reserve += Number.parseFloat(getComputedStyle(nextContent).paddingTop) || 0;
    }
    if (tray && summary) {
      if (remainingItems?.length === 1 && remainingItems[0] === item) {
        reserve += Number.parseFloat(getComputedStyle(summary).marginBottom) || 0;
      }
    }
    if (tray && !tray.querySelector('.assistant-active-activity-summary')) {
      const flow = tray.parentElement;
      const visibleFlowItems = flow
        ? [...flow.children].filter((element) => element.getClientRects().length > 0)
        : [];
      if (remainingItems?.length === 1 && remainingItems[0] === item) {
        // A separate Explored summary survives this tray. Reserve the disappearing flow gap
        // before removal, rather than letting the browser clamp and a later frame restore it.
        const flowGap = flow ? Number.parseFloat(getComputedStyle(flow).rowGap) || 0 : 0;
        reserve +=
          getAssistantFlowSpacingForElements(visibleFlowItems, flowGap) -
          getAssistantFlowSpacingForElements(
            visibleFlowItems.filter((element) => element !== tray),
            flowGap
          );
        if (visibleFlowItems.length === 1) {
          const row = tray.closest<HTMLElement>('.interactive-item-container');
          if (row) {
            reserve += Math.max(
              0,
              row.getBoundingClientRect().height - tray.getBoundingClientRect().height
            );
          }
        }
      }
    }
    // An explicit row measurement can release its rounding correction while the tray exits.
    // Keep that already-painted space too, before the next layout can clamp the fixed target.
    const row = item.closest<HTMLElement>('.interactive-item-container');
    if (row) reserve += appliedRowHeightCorrections.get(row) ?? 0;
    if (reserve <= 0.5) return;
    if (pointerScrollOwnershipActive) {
      reserveHeldScrollbarRange(reserve);
      return;
    }
    if (easingFollowerOutrunsRemoval(reserve)) return;

    preserveCurrentBottomTarget();
    captureActivityExitSummaryAnchor();
    if (activityExitSummaryAnchor) {
      startActivityExitSummaryObserver(activityExitSummaryAnchor);
      startActivityExitSummarySettle(activityExitSummaryAnchor);
    }
    setActivityExitBottomReserve((current) => current + reserve);
    queueMicrotask(() => {
      lastAutoScrolledTrackHeight = trackRef?.getBoundingClientRect().height ?? lastTrackHeight;
      lastAutoScrolledBottomScrollTop = activityExitBottomTarget ?? lastAutoScrolledBottomScrollTop;
    });
  }

  function isDetachedReader() {
    return (
      !untrack(autoScroll) &&
      !pointerScrollOwnershipActive &&
      !diffFocusPauseActive &&
      !untrack(editingMessage)
    );
  }

  function hasActivityTrayBeforeSummary(summary: HTMLElement) {
    // A tray collapsing above a separate summary moves that summary up while the bottom reserve
    // holds the viewport. Anchoring its old top would scroll the transcript back by the tray.
    // The tray can belong to an earlier assistant step, outside the summary's own flow.
    return [
      ...(containerRef?.querySelectorAll<HTMLElement>('.assistant-active-activity-tray') ?? []),
    ].some(
      (tray) =>
        tray.getClientRects().length > 0 &&
        !tray.contains(summary) &&
        (tray.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    );
  }

  function hasUserCardAfterSummary(summary: HTMLElement) {
    // Steering admission can group the running tool after its card has already mounted below the
    // summary. That card is the new bottom content; holding the summary would keep it below the
    // fold until an unrelated mutation, because its text is already part of the held signature.
    const cards = containerRef?.querySelectorAll<HTMLElement>('.user-message-card');
    const card = cards?.[cards.length - 1];
    return (
      !!card && (summary.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    );
  }

  function captureActivityExitSummaryAnchor() {
    const sessionId = state.activeSessionId;
    if (!containerRef || !sessionId) return;
    if (activityExitSummaryAnchor?.sessionId === sessionId) return;
    const summaries = containerRef.querySelectorAll<HTMLElement>('.assistant-activity-summary');
    const summary = summaries[summaries.length - 1];
    if (!summary || hasActivityTrayBeforeSummary(summary) || hasUserCardAfterSummary(summary))
      return;
    activityExitSummaryAnchor = {
      sessionId,
      element: summary,
      groupKey: summary.dataset.activitySummaryGroupKey,
      top: summary.getBoundingClientRect().top - containerRef.getBoundingClientRect().top,
    };
    activityExitHeldResponseContentSignature = getResponseContentSignature();
  }

  function startActivityExitSummaryObserver(anchor: ActivityExitSummaryAnchor) {
    if (!trackRef || activityExitSummaryObserver) return;
    activityExitSummaryObserver = new MutationObserver(() => {
      // New standalone content or admitted steering ends the collapse owner's hold.
      // Steering continues the turn without restarting loading, so its card must also
      // release the obsolete summary target and let the existing follower advance.
      if (
        activityExitHeldResponseContentSignature !== null &&
        activityExitBottomTarget === null &&
        exitingActivityPartKeys().size === 0 &&
        (isLoading() || presentation.pending() || presentation.canSmoothFollow()) &&
        getResponseContentSignature() !== activityExitHeldResponseContentSignature
      ) {
        transferLoadingRowReserve(anchor.sessionId);
        clearActivityExitSummaryAnchor();
        performScroll({ force: true });
        startFollowLoop(anchor.sessionId, { observedStreaming: true });
        return;
      }
      cancelAppendScrollTransition();
      if (initialScrollRafId) cancelAnimationFrame(initialScrollRafId);
      initialScrollRafId = 0;
      activeFollowLoopSessionId = null;
      restoreActivityExitSummaryAnchor(anchor);
      startActivityExitSummarySettle(anchor);
    });
    activityExitSummaryObserver.observe(trackRef, {
      attributes: true,
      attributeFilter: ['class', 'style'],
      childList: true,
      subtree: true,
    });
  }

  // Imperative handoff: snapshot the current geometry/state without subscribing its caller.
  function transferLoadingRowReserve(sessionId: string) {
    untrack(() => transferLoadingRowReserveNow(sessionId));
  }

  function transferLoadingRowReserveNow(sessionId: string) {
    if (
      state.activeSessionId !== sessionId ||
      shouldShowLoadingRow() ||
      transferredLoadingRowSessionId() === sessionId ||
      untrack(appendBottomReserve) <= 0.5
    ) {
      return;
    }
    // The hidden Thinking slot is replacement space too. Transfer it into the same
    // consumable reserve before releasing the summary owner, rather than retaining
    // a second blank row beside the entering continuation.
    const reservedLoadingRow = trackRef?.querySelector<HTMLElement>(
      ':scope > .interactive-loading-row:not(.trailing-assistant-summary-row):not(.is-background-waiting)'
    );
    const loadingHeight = reservedLoadingRow?.getBoundingClientRect().height ?? 0;
    if (loadingHeight <= 0.5) return;
    setTransferredLoadingRowSessionId(sessionId);
    setAppendBottomReserve((current) => current + loadingHeight);
    // Callers scroll next, and reserve reconciliation reads the committed reserve and layout.
    // Publish the collapse and its replacement space together, or reconciliation drops the
    // transferred height and the collapsed slot clamps the viewport backward.
    flush();
  }

  function startActivityExitSummarySettle(anchor: ActivityExitSummaryAnchor) {
    if (activityExitSummaryAnchor !== anchor) return;
    activityExitSummarySettleFrames = Math.max(activityExitSummarySettleFrames, 30);
    if (activityExitSummarySettleRafId) return;
    lastBottomScrollFrameAt ??= performance.now();
    const settle = (frameTime: number) => {
      activityExitSummarySettleRafId = 0;
      if (
        disposed ||
        !containerRef ||
        state.activeSessionId !== anchor.sessionId ||
        activityExitSummaryAnchor !== anchor
      ) {
        return;
      }
      observeBottomScrollFrame(frameTime);
      if (releaseSuspendedBottomReserve()) {
        performScroll({ force: true, immediate: true });
        startFollowLoop(anchor.sessionId);
        return;
      }
      restoreActivityExitSummaryAnchor(anchor);
      if (activityExitSummaryAnchor !== anchor) return;
      activityExitSummarySettleFrames = Math.max(0, activityExitSummarySettleFrames - 1);
      if (
        activityExitSummarySettleFrames > 0 ||
        activityExitBottomTarget !== null ||
        exitingActivityPartKeys().size > 0
      ) {
        activityExitSummarySettleRafId = requestAnimationFrame(settle);
      } else if (isLoading() && untrack(appendBottomReserve) > 0.5) {
        // Keep ownership without a hot frame loop until completion or response content arrives.
        activityExitSummarySettleFrames = 0;
        activityExitHeldResponseContentSignature = getResponseContentSignature();
        if (!initialScrollRafId) lastBottomScrollFrameAt = null;
      } else {
        clearActivityExitSummaryAnchor();
        if (!initialScrollRafId) lastBottomScrollFrameAt = null;
      }
    };
    activityExitSummarySettleRafId = requestAnimationFrame(settle);
  }

  function restoreActivityExitSummaryAnchor(anchor: ActivityExitSummaryAnchor) {
    if (
      !containerRef ||
      containerRef.clientHeight <= 0 ||
      state.activeSessionId !== anchor.sessionId ||
      activityExitSummaryAnchor !== anchor
    )
      return;
    if (exitingActivityPartKeys().size > 0 && activityExitBottomTarget !== null) {
      // Keep the fixed exit target reachable, but do not reserve for summary drift:
      // that cannot move the summary and would feed back through spacer mutations.
      const shortfall =
        activityExitBottomTarget -
        Math.max(0, containerRef.scrollHeight - containerRef.clientHeight);
      if (shortfall > 0.5) {
        appendBottomReserveTarget = activityExitBottomTarget;
        setAppendBottomReserve((current) => current + shortfall);
      }
      setPreservedScrollTop(activityExitBottomTarget);
      return;
    }
    const summary = anchor.element.isConnected
      ? anchor.element
      : anchor.groupKey
        ? containerRef.querySelector<HTMLElement>(
            `.assistant-activity-summary[data-activity-summary-group-key="${CSS.escape(anchor.groupKey)}"]`
          )
        : null;
    if (!summary) return;
    if (hasActivityTrayBeforeSummary(summary)) {
      // A newly admitted earlier preview must spend the existing reserve, not move the
      // viewport to hold a later summary. Keep the painted scroll target while it grows.
      clearActivityExitSummaryAnchor();
      reconcileAppendBottomReserve();
      performScroll({ force: true });
      startFollowLoop(anchor.sessionId, { observedStreaming: true });
      return;
    }
    anchor.element = summary;
    const currentTop =
      summary.getBoundingClientRect().top - containerRef.getBoundingClientRect().top;
    const delta = currentTop - anchor.top;
    if (Math.abs(delta) <= 0.5) return;

    const nextScrollTop = containerRef.scrollTop + delta;
    appendBottomReserveTarget = nextScrollTop;
    // Growth above the summary already extends the scroll range. Reserve only an
    // actual shortfall, not that same growth again as accumulating empty space.
    setPreservedScrollTop(nextScrollTop);
    const shortfall = nextScrollTop - containerRef.scrollTop;
    if (shortfall <= 0.5) return;

    setAppendBottomReserve((current) => current + shortfall);
    queueMicrotask(() => {
      if (!containerRef || state.activeSessionId !== anchor.sessionId) return;
      setPreservedScrollTop(nextScrollTop);
    });
  }

  function clearActivityExitSummaryAnchor() {
    activityExitSummaryAnchor = null;
    activityExitHeldResponseContentSignature = null;
    stopActivityExitSummaryObserver();
  }

  function getResponseContentSignature() {
    if (!trackRef) return '';
    return [
      ...trackRef.querySelectorAll<HTMLElement>(
        '.assistant-message-flow-item[data-assistant-render-key^="part:"], .assistant-message-flow-item[data-assistant-render-key^="file-edit-stack:"], .user-message-card.user-message-steering'
      ),
    ]
      .filter((element) => (element.textContent?.length ?? 0) > 0)
      .map((element) => {
        // Steering, inline edits and other standalone parts consume the reserve just like prose.
        // Exclude activity groups/trays: their own collapse must keep its summary anchor.
        const key =
          element.dataset.assistantRenderKey ??
          element.closest<HTMLElement>('[data-msg-id]')?.dataset.msgId ??
          '';
        return `${key}:${element.textContent?.length ?? 0}`;
      })
      .join('|');
  }

  function stopActivityExitSummaryObserver() {
    activityExitSummaryObserver?.disconnect();
    activityExitSummaryObserver = null;
    if (activityExitSummarySettleRafId) cancelAnimationFrame(activityExitSummarySettleRafId);
    activityExitSummarySettleRafId = 0;
    activityExitSummarySettleFrames = 0;
  }

  /** Height that leaves the flow when these assistant flow items unmount, including spacing. */
  function measureFlowItemCollapse(disappearingElements: ReadonlySet<HTMLElement>) {
    const elementsByFlow = new Map<HTMLElement, Set<HTMLElement>>();
    for (const element of disappearingElements) {
      const flow = element.parentElement;
      if (!flow) continue;
      const elements = elementsByFlow.get(flow);
      if (elements) elements.add(element);
      else elementsByFlow.set(flow, new Set([element]));
    }
    let collapseHeight = 0;
    for (const [flow, elements] of elementsByFlow) {
      const visibleChildren = [...flow.children].filter(
        (element): element is HTMLElement =>
          element instanceof HTMLElement && element.getClientRects().length > 0
      );
      const disappearingChildren = visibleChildren.filter((element) => elements.has(element));
      collapseHeight += disappearingChildren.reduce(
        (total, element) => total + element.getBoundingClientRect().height,
        0
      );
      const survivingChildren = visibleChildren.filter((element) => !elements.has(element));
      const gap = Number.parseFloat(getComputedStyle(flow).rowGap) || 0;
      collapseHeight +=
        getAssistantFlowSpacingForElements(visibleChildren, gap) -
        getAssistantFlowSpacingForElements(survivingChildren, gap);
      if (
        survivingChildren.length === 0 &&
        disappearingChildren.length === visibleChildren.length
      ) {
        const row = flow.closest<HTMLElement>('.interactive-item-container');
        if (row) {
          collapseHeight += Math.max(
            0,
            row.getBoundingClientRect().height - flow.getBoundingClientRect().height
          );
        }
      }
    }
    return collapseHeight;
  }

  function reserveBottomCollapseSpace(
    reserve: number,
    targetScrollTop?: number,
    options?: { captureSummary?: boolean }
  ) {
    if (!containerRef || reserve <= 0.5) return;
    if (pointerScrollOwnershipActive) {
      reserveHeldScrollbarRange(reserve);
      return;
    }
    if (easingFollowerOutrunsRemoval(reserve)) return;

    const collapseTarget =
      targetScrollTop ??
      Math.max(containerRef.scrollTop, lastObservedScrollTop, lastAutoScrolledBottomScrollTop);
    // At the top, removing flow content cannot clamp the viewport backward. Reserving it would
    // accumulate invisible height in short chats until later activity briefly creates overflow.
    if (collapseTarget <= 0) return;

    if (options?.captureSummary !== false) {
      captureActivityExitSummaryAnchor();
      if (activityExitSummaryAnchor) {
        startActivityExitSummaryObserver(activityExitSummaryAnchor);
        startActivityExitSummarySettle(activityExitSummaryAnchor);
      }
    }
    appendBottomReserveTarget = collapseTarget;
    // Replacement trays may grow and collapse without a painted reconciliation between them.
    // Keep only the range this collapse would remove below the existing target, not its full height.
    // A replacement card mounted in this update still has its final height here, but its measured
    // entrance starts at zero before paint, so it cannot hold the range yet.
    const shortfall = Math.max(
      0,
      collapseTarget -
        (containerRef.scrollHeight -
          containerRef.clientHeight -
          reserve -
          getPendingMeasuredEntranceHeight(containerRef))
    );
    if (shortfall > 0.5) setAppendBottomReserve((current) => current + shortfall);
    activityExitBottomTarget = collapseTarget;
    if (activityCollapseSettleRafId) cancelAnimationFrame(activityCollapseSettleRafId);
    activityCollapseSettleRafId = requestAnimationFrame(() => {
      activityCollapseSettleRafId = 0;
      if (
        !containerRef ||
        activityExitBottomTarget !== collapseTarget ||
        exitingActivityPartKeys().size > 0
      ) {
        return;
      }
      activityExitBottomTarget = null;
      reconcileAppendBottomReserve();
      // Coalescing groups can finish while a retained summary still owns the viewport.
      // Do not jump to the collapse target and let that owner undo it on the next frame.
      if (activityExitSummaryAnchor) restoreActivityExitSummaryAnchor(activityExitSummaryAnchor);
      else setPreservedScrollTop(collapseTarget);
      lastAutoScrolledBottomScrollTop = containerRef.scrollTop;
      const sessionId = state.activeSessionId;
      if (sessionId) startFollowLoop(sessionId);
    });
  }

  function reserveCollapsedActivityGroupSpace(groupKeys: ReadonlySet<string>) {
    if (
      groupKeys.size === 0 ||
      followingQuestion() ||
      !containerRef ||
      (!pointerScrollOwnershipActive &&
        (!autoScroll() || (!pinnedToBottom && getDistanceFromBottom(containerRef) > 2))) ||
      stickyNavigationOwnsScroll()
    ) {
      return;
    }

    const groupsByFlow = new Map<HTMLElement, Set<HTMLElement>>();
    for (const key of groupKeys) {
      const group = containerRef.querySelector<HTMLElement>(
        `[data-assistant-activity-group-key="${CSS.escape(encodeURIComponent(key))}"]`
      );
      const flow = group?.parentElement;
      if (!group || !flow || group.getClientRects().length === 0) continue;
      const groups = groupsByFlow.get(flow);
      if (groups) groups.add(group);
      else groupsByFlow.set(flow, new Set([group]));
    }

    let reserve = 0;
    for (const [flow, groups] of groupsByFlow) {
      const visibleChildren = [...flow.children].filter(
        (element): element is HTMLElement =>
          element instanceof HTMLElement && element.getClientRects().length > 0
      );
      const disappearing = visibleChildren.filter((element) => groups.has(element));
      reserve += disappearing.reduce(
        (total, element) => total + element.getBoundingClientRect().height,
        0
      );
      const survivingChildren = visibleChildren.filter((element) => !groups.has(element));
      const gap = Number.parseFloat(getComputedStyle(flow).rowGap) || 0;
      reserve +=
        getAssistantFlowSpacingForElements(visibleChildren, gap) -
        getAssistantFlowSpacingForElements(survivingChildren, gap);
      if (survivingChildren.length === 0 && disappearing.length === visibleChildren.length) {
        const row = flow.closest<HTMLElement>('.interactive-item-container');
        if (row) {
          reserve += Math.max(
            0,
            row.getBoundingClientRect().height - flow.getBoundingClientRect().height
          );
        }
      }
    }
    reserveBottomCollapseSpace(reserve);
  }

  function reserveCollapsedActivityTraySpace(keys: ReadonlySet<string>, animated = false) {
    // Detached thumbs need the same pre-removal reservation as bottom-follow. ResizeObserver
    // runs after native scrollbar geometry has already seen the shorter range.
    const detached = isDetachedReader();
    if (
      keys.size === 0 ||
      followingQuestion() ||
      !containerRef ||
      containerRef.scrollTop <= 0 ||
      (!detached &&
        !pointerScrollOwnershipActive &&
        (!autoScroll() || (!pinnedToBottom && getDistanceFromBottom(containerRef) > 2))) ||
      stickyNavigationOwnsScroll()
    ) {
      return;
    }

    const containerTop = containerRef.getBoundingClientRect().top;
    const partIds = new Set([...keys].map((key) => key.slice(key.lastIndexOf('\u0000') + 1)));
    const trays = new Set<HTMLElement>();
    for (const item of containerRef.querySelectorAll<HTMLElement>('[data-activity-part-id]')) {
      if (!partIds.has(item.dataset.activityPartId || '')) continue;
      if (item.getClientRects().length === 0) continue;
      const tray = item.closest<HTMLElement>('.assistant-active-activity-tray');
      // A tray above the reader is compensated by scroll anchoring, not by space below.
      if (!tray || (detached && tray.getBoundingClientRect().bottom <= containerTop)) continue;
      if (
        trayChange?.element.parentElement === tray.parentElement &&
        (trayChange.waiting || tray.getBoundingClientRect().bottom <= containerTop)
      )
        continue;
      trays.add(tray);
    }
    let reserve = 0;
    const collapsingTrays: Array<{
      tray: HTMLElement;
      summary: HTMLElement | null;
      flow: HTMLElement;
    }> = [];
    for (const tray of trays) {
      const itemViewport = tray.querySelector<HTMLElement>('.assistant-active-activity-items');
      const items = [
        ...(itemViewport?.querySelectorAll<HTMLElement>(
          ':scope > .assistant-active-activity-item'
        ) ?? []),
      ].filter((item) => item.getClientRects().length > 0);
      const collapsingItems = items.filter((item) =>
        partIds.has(item.dataset.activityPartId || '')
      );
      if (collapsingItems.length < items.length) {
        const collapsingItemSet = new Set(collapsingItems);
        const firstSurvivingItem = items.find((item) => !collapsingItemSet.has(item));
        const firstSurvivingIndex = firstSurvivingItem ? items.indexOf(firstSurvivingItem) : -1;
        const lostContentHeight =
          collapsingItems.reduce((total, item) => total + item.getBoundingClientRect().height, 0) +
          (firstSurvivingItem && firstSurvivingIndex > 0
            ? Number.parseFloat(
                getComputedStyle(
                  firstSurvivingItem.querySelector<HTMLElement>(
                    '.assistant-active-activity-item-content'
                  ) ?? firstSurvivingItem
                ).paddingTop
              ) || 0
            : 0);
        const itemViewportHeight = itemViewport?.getBoundingClientRect().height ?? 0;
        const contentHeight = itemViewport?.scrollHeight ?? 0;
        reserve += Math.max(
          0,
          itemViewportHeight -
            Math.min(itemViewportHeight, Math.max(0, contentHeight - lostContentHeight))
        );
        continue;
      }
      const summary = tray.querySelector<HTMLElement>('.assistant-active-activity-summary');
      const flow = tray.parentElement;
      if (flow) collapsingTrays.push({ tray, summary, flow });
    }

    reserve += collapsingTrays.reduce(
      (total, { tray, summary }) =>
        total +
        Math.max(
          0,
          tray.getBoundingClientRect().height - (summary?.getBoundingClientRect().height ?? 0)
        ),
      0
    );
    const traysByFlow = new Map<HTMLElement, typeof collapsingTrays>();
    for (const tray of collapsingTrays) {
      const flowTrays = traysByFlow.get(tray.flow);
      if (flowTrays) flowTrays.push(tray);
      else traysByFlow.set(tray.flow, [tray]);
    }
    for (const [flow, flowTrays] of traysByFlow) {
      const visibleChildren = [...flow.children].filter(
        (element) => element.getClientRects().length > 0
      );
      const collapsingTrayElements = new Set(flowTrays.map(({ tray }) => tray));
      const survivingChildren = visibleChildren.filter((element) => {
        // SAFETY: The surrounding shape or discriminator check establishes the HTMLElement contract used below.
        if (!collapsingTrayElements.has(element as HTMLElement)) return true;
        return flowTrays.some(({ tray, summary }) => tray === element && summary !== null);
      });
      const gap = Number.parseFloat(getComputedStyle(flow).rowGap) || 0;
      reserve +=
        getAssistantFlowSpacingForElements(visibleChildren, gap) -
        getAssistantFlowSpacingForElements(survivingChildren, gap);

      if (survivingChildren.length === 0 && visibleChildren.length === flowTrays.length) {
        const row = flow.closest<HTMLElement>('.interactive-item-container');
        if (row) {
          reserve += Math.max(
            0,
            row.getBoundingClientRect().height - flow.getBoundingClientRect().height
          );
        }
      }
    }
    if (pointerScrollOwnershipActive) reserveHeldScrollbarRange(reserve);
    // Keep the reader's position reachable without arming an owner that could undo their next
    // movement. Otherwise the browser clamps them down as the tray shrinks.
    else if (detached) reserveDisclosureCollapse(Math.ceil(reserve));
    else if (easingFollowerOutrunsRemoval(reserve)) return;
    else if (animated) {
      activityExitBottomTarget ??= containerRef.scrollTop;
      captureActivityExitSummaryAnchor();
      if (activityExitSummaryAnchor) {
        startActivityExitSummaryObserver(activityExitSummaryAnchor);
        startActivityExitSummarySettle(activityExitSummaryAnchor);
      }
      setActivityExitBottomReserve((current) => current + reserve);
    } else reserveBottomCollapseSpace(reserve);
  }

  // Chromium maps a held thumb's pixel position through the scroll range, so every range change
  // while it is held remaps the thumb, sometimes backward. A reserve published after a removal
  // reaches the page a frame after a replacement row arrives, so hold the track at its grabbed
  // height instead: shrinking and regrowing content then lands in one layout with no range change.
  function holdScrollFloor() {
    if (!trackRef) return;
    heldScrollFloor = trackRef.getBoundingClientRect().height;
    // At an interior position Chromium can discard the first native thumb move
    // if pointerdown forces layout, even when the range stays exactly the same.
    // Leave existing spacers in place until the floor takes over their height.
    if (
      nativeScrollbarActive &&
      containerRef &&
      containerRef.scrollTop > 0 &&
      getDistanceFromBottom(containerRef) > 0
    ) {
      pendingScrollFloor = new MutationObserver(applyPendingScrollFloor);
      pendingScrollFloor.observe(trackRef, {
        childList: true,
        subtree: true,
        characterData: true,
        attributeFilter: ['class', 'style'],
      });
      return;
    }
    applyScrollFloor();
  }

  function applyScrollFloor() {
    pendingScrollFloor?.disconnect();
    pendingScrollFloor = null;
    setHeldTrackHeight(heldScrollFloor);
    // The floor covers any reserve the hold started with.
    appendBottomReserveTarget = 0;
    if (untrack(appendBottomReserve) > 0.5) setAppendBottomReserve(0);
    if (untrack(activityExitBottomReserve) > 0.5) setActivityExitBottomReserve(0);
  }

  function applyPendingScrollFloor() {
    if (pendingScrollFloor) applyScrollFloor();
  }

  function heldTrackContentHeight(stopBelow = Number.POSITIVE_INFINITY) {
    if (!trackRef) return 0;
    const trackBox = trackRef.getBoundingClientRect();
    const trackStyle = getComputedStyle(trackRef);
    let bottom = trackBox.top + (Number.parseFloat(trackStyle.paddingTop) || 0);
    // Out-of-flow children, such as the screen-reader status, do not extend the content. A sticky
    // header leads the rows, but it paints where it sticks, which can be below the real content.
    // Touch moves only need to know whether the entire flow is above the viewport.
    // Start at the tail so one in-flow box usually proves it isn't. Release and native
    // thumb mapping still measure the exact maximum.
    for (let child = trackRef.lastElementChild; child; child = child.previousElementSibling) {
      const style = getComputedStyle(child);
      if (style.position !== 'static' && style.position !== 'relative') continue;
      const childBottom =
        child.getBoundingClientRect().bottom + (Number.parseFloat(style.marginBottom) || 0);
      if (childBottom > bottom) bottom = childBottom;
      if (bottom > stopBelow) break;
    }
    return bottom + (Number.parseFloat(trackStyle.paddingBottom) || 0) - trackBox.top;
  }

  function setHeldTrackHeight(height: number) {
    if (!trackRef) return;
    trackRef.style.minHeight = `${height}px`;
    // A thumb maps through a fixed range. A pan follows content, so a prepend must
    // be able to grow the track and restore the row under the finger before release.
    if (!nativeScrollbarActive) return;
    trackRef.style.maxHeight = `${height}px`;
    trackRef.style.overflowY = 'clip';
  }

  function releaseScrollFloor() {
    if (pendingScrollFloor) {
      // A stationary click never transferred the reserve or constrained the track.
      pendingScrollFloor.disconnect();
      pendingScrollFloor = null;
      heldScrollFloor = 0;
      return;
    }
    if (!trackRef || heldScrollFloor <= 0) return;
    // Keep the released position reachable: hand the floor's blank space to the bottom reserve,
    // which release cleanup trims to the part that still intersects the viewport.
    const blank = heldScrollFloor - heldTrackContentHeight();
    heldScrollFloor = 0;
    if (blank > 0.5 && containerRef) {
      appendBottomReserveTarget = containerRef.scrollTop;
      setAppendBottomReserve((current) => current + blank);
      flush();
    }
    trackRef.style.removeProperty('min-height');
    trackRef.style.removeProperty('max-height');
    trackRef.style.removeProperty('overflow-y');
  }

  // A held thumb owns scrolling, and a downward drag leaves bottom-follow pinned. Keep only the
  // range a collapse removes: an exit target or summary anchor armed here would capture the grab
  // position and restore it against the drag, then again after release.
  function reserveHeldScrollbarRange(reserve: number) {
    applyPendingScrollFloor();
    // The held floor already keeps the range; a reserve on top would overshoot it on regrowth.
    if (heldScrollFloor > 0) return;
    // At the top, removed flow content cannot clamp the thumb backward.
    if (!containerRef || reserve <= 0.5 || containerRef.scrollTop <= 0) return;
    appendBottomReserveTarget = Math.max(appendBottomReserveTarget, containerRef.scrollTop);
    setAppendBottomReserve((current) => current + reserve);
  }

  function clearActivityExitReserve() {
    if (activityCollapseSettleRafId) cancelAnimationFrame(activityCollapseSettleRafId);
    activityCollapseSettleRafId = 0;
    activityExitBottomTarget = null;
    clearActivityExitSummaryAnchor();
    if (untrack(activityExitBottomReserve) > 0.5) setActivityExitBottomReserve(0);
  }

  function preserveActivityExitReserve() {
    const target = activityExitBottomTarget;
    const reserve = untrack(activityExitBottomReserve);
    activityExitBottomTarget = null;
    const canPreserveTarget =
      target !== null &&
      !!containerRef &&
      autoScroll() &&
      (pinnedToBottom || getDistanceFromBottom(containerRef) <= 2) &&
      !stickyNavigationOwnsScroll();
    if (!canPreserveTarget) {
      if (reserve > 0.5) setActivityExitBottomReserve(0);
      return;
    }
    if (reserve <= 0.5) {
      const sessionId = state.activeSessionId;
      requestAnimationFrame(() => {
        if (
          !containerRef ||
          state.activeSessionId !== sessionId ||
          !autoScroll() ||
          userScrollRecentlyActive()
        ) {
          return;
        }
        setPreservedScrollTop(target);
      });
      return;
    }

    captureActivityExitSummaryAnchor();
    appendBottomReserveTarget = Math.min(target, containerRef.scrollTop);
    (() => {
      setAppendBottomReserve((current) => current + reserve);
      setActivityExitBottomReserve(0);
    })();
  }

  function shouldCorrectBottomAfterResize() {
    if (
      !containerRef ||
      !autoScroll() ||
      stickyNavigationOwnsScroll() ||
      activityExitBottomTarget !== null
    )
      return false;

    const nextBottomScrollTop = bottomScrollTop();
    return (
      nextBottomScrollTop > containerRef.scrollTop + 1 ||
      (nextBottomScrollTop < lastAutoScrolledBottomScrollTop - 1 &&
        containerRef.scrollTop < lastObservedScrollTop - 1 &&
        Math.abs(containerRef.scrollTop - nextBottomScrollTop) <= 1)
    );
  }

  function userScrollRecentlyActive() {
    const now = performance.now();
    return (
      now - lastWheelAt <= USER_SCROLL_IDLE_MS ||
      now - lastUserScrollAt <= USER_SCROLL_IDLE_MS ||
      now - lastScrollInputAt <= USER_SCROLL_IDLE_MS
    );
  }

  function hideStickyPreviewAfterProgrammaticDownwardScroll(previousScrollTop: number) {
    if (!containerRef || containerRef.scrollTop <= previousScrollTop + 0.5) return;

    const currentStickyPreview = untrack(stickyUserMessagePreview);
    if (
      currentStickyPreview &&
      !shouldDeferStickyDuringUpwardHandoff() &&
      shouldHideStickyUserMessagePreviewImmediately(currentStickyPreview)
    ) {
      setStickyUserMessagePreview(null);
      previousStickyPreviewId = currentStickyPreview.id;
    }
  }

  const bottomFollowMotion = new BottomFollowMotion();
  let lastBottomMotionAt = Number.NEGATIVE_INFINITY;
  const [holdingTraySpace, setHoldingTraySpace] = createSignal(false);
  type TrayChange = {
    element: HTMLElement;
    top: number;
    scrollTop: number;
    waiting: boolean;
    inputEpoch: number;
  };
  let trayChange: TrayChange | null = null;
  let traySpace: HTMLElement | null = null;

  function clearTraySpace() {
    if (!disposed) setHoldingTraySpace(false);
    traySpace?.style.removeProperty('margin-top');
    traySpace = null;
  }

  function canPreserveFollowPrefix(allowAppend = false) {
    return (
      !disposed &&
      followRequested &&
      pinnedToBottom &&
      !pointerScrollOwnershipActive &&
      !stickyNavigationOwnsScroll() &&
      !editingMessage() &&
      !diffFocusPauseActive &&
      !widthResizeActive &&
      (allowAppend || !appendScrollRafId) &&
      !document.hidden
    );
  }

  function followedTextBlock({ key, partId }: Pick<PresentationItem, 'key' | 'partId'>) {
    if (
      !containerRef ||
      !canPreserveFollowPrefix() ||
      containerRef.scrollHeight <= containerRef.clientHeight
    )
      return;
    const messageId = key.slice(0, key.lastIndexOf('\u0000'));
    const row =
      mountedMessageRows.get(messageId) ??
      containerRef.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(messageId)}"]`);
    return row?.querySelector<HTMLElement>(
      `[data-assistant-render-key="${CSS.escape(`part:${partId}`)}"]`
    );
  }

  function captureTrayChange(item: Pick<PresentationItem, 'key' | 'partId'>, waiting: boolean) {
    const element = followedTextBlock(item);
    if (!containerRef || !element) return;
    const top = element.getBoundingClientRect().top;
    if (top >= containerRef.getBoundingClientRect().bottom) return;
    setHoldingTraySpace(waiting);
    trayChange = {
      element,
      top,
      scrollTop: containerRef.scrollTop,
      waiting,
      inputEpoch: directScrollInputEpoch,
    };
  }

  createEffect(presentation.version, () => {
    const anchor = trayChange;
    trayChange = null;
    if (!anchor) {
      // A queued preview can finish without ever occupying the slot.
      if (traySpace && !presentation.hiddenParts().size) clearTraySpace();
      return;
    }
    // The tray populates its keyed children in a separate render effect.
    queueMicrotask(() => restoreTrayChange(anchor));
  });

  function restoreTrayChange(anchor: TrayChange) {
    traySpace?.style.removeProperty('margin-top');
    traySpace = null;
    if (
      !containerRef ||
      !anchor.element.isConnected ||
      anchor.inputEpoch !== directScrollInputEpoch ||
      !canPreserveFollowPrefix()
    )
      return clearTraySpace();
    const top = anchor.element.getBoundingClientRect().top;
    const delta = top - anchor.top;
    // Keep the slot in its original place while the next preview waits for its paint deadline.
    const lostHeight = anchor.scrollTop - containerRef.scrollTop - delta;
    if (anchor.waiting && lostHeight > 0.5) {
      traySpace = anchor.element;
      traySpace.style.marginTop = `${lostHeight}px`;
      if (containerRef.scrollTop < anchor.scrollTop) setPreservedScrollTop(anchor.scrollTop);
      return;
    }
    if (anchor.waiting) setHoldingTraySpace(false);
    compensateFollowPrefix(anchor, delta);
  }

  function compensateFollowPrefix(anchor: Pick<TrayChange, 'top' | 'scrollTop'>, delta: number) {
    // Above the viewport the whole answer moved. Layout may already have clamped
    // part of the way, so compensate only the residual viewport displacement.
    if (!containerRef || anchor.top > containerRef.getBoundingClientRect().top) return;
    if (Math.abs(delta) > 0.5) setPreservedScrollTop(containerRef.scrollTop + delta);
    const offset = containerRef.scrollTop - anchor.scrollTop;
    lastAutoScrolledBottomScrollTop += offset;
    bottomFollowMotion.translate(offset);
  }

  // Imperative: reads the current list state. Callers decide when it runs, so it never subscribes
  // the effect or handler that calls it.
  function performScroll(...args: Parameters<typeof performScrollNow>) {
    return untrack(() => performScrollNow(...args));
  }
  function performScrollNow(options?: {
    force?: boolean;
    immediate?: boolean;
    elapsedMs?: number;
    visibilityRestore?: boolean;
    reconcileReserve?: boolean;
    duringAppend?: boolean;
  }) {
    const releasedOnReveal = releaseSuspendedBottomReserve() && options?.visibilityRestore;
    if (releasedOnReveal && trackRef) {
      // Solid removes these spacers after the visibility event. Measure the bottom without
      // their retired height now, and leave a later owner's style alone at commit.
      const spacers = trackRef.querySelectorAll<HTMLElement>(
        ':scope > .append-scroll-bottom-reserve, :scope > .activity-exit-bottom-reserve'
      );
      for (const spacer of spacers) {
        const style = spacer.style;
        const previous = style.maxHeight;
        const priority = style.getPropertyPriority('max-height');
        style.setProperty('max-height', '0px', priority);
        queueMicrotask(() => {
          if (style.maxHeight === '0px' && style.getPropertyPriority('max-height') === priority) {
            style.setProperty('max-height', previous, priority);
          }
        });
      }
    }
    if (
      pointerScrollOwnershipActive ||
      stickyNavigationOwnsScroll() ||
      activityExitBottomTarget !== null ||
      activityExitSummaryAnchor
    ) {
      bottomFollowMotion.reset();
      return;
    }
    if (
      (appendScrollRafId && !options?.duringAppend) ||
      (!options?.force && userScrollRecentlyActive() && !followModeLocked)
    ) {
      bottomFollowMotion.reset();
      return;
    }

    // Ease new bottom growth even when no text was paced recently. Width reflow,
    // position restoration, and browser clamp corrections synchronize immediately.
    const currentBottom = bottomScrollTop();
    if (
      reattachedBottom &&
      (reattachedBottom.sessionId !== state.activeSessionId ||
        reattachedBottom.inputEpoch !== directScrollInputEpoch ||
        currentBottom > reattachedBottom.top + 1)
    ) {
      reattachedBottom = null;
    }
    const followsGrowth =
      !reattachedBottom &&
      !options?.immediate &&
      !document.hidden &&
      !bottomFollowResumePending &&
      !widthResizeActive &&
      !(inlinePreviewBottomFollow?.settling && inlinePreviewOwnsBottom()) &&
      currentBottom > lastAutoScrolledBottomScrollTop + 1 &&
      autoScroll() &&
      !editingMessage() &&
      !diffFocusPauseActive &&
      !pendingNewTurnMessageId &&
      initialPositioningSessionId() !== state.activeSessionId &&
      !pendingInitialScrollSessionId &&
      !pendingInitialHistoryFillSessionId;
    // Reduced motion skips the easing, not the frame boundary. Scrolling here would measure a
    // reserve spacer that this update has not committed yet, then clamp back or overshoot.
    const smooth = followsGrowth && !reducedMotion();
    if (followsGrowth && options?.elapsedMs === undefined) {
      const sessionId = state.activeSessionId;
      if (sessionId) startFollowLoop(sessionId);
      return;
    }

    if (!releasedOnReveal && options?.reconcileReserve !== false) {
      reconcileAppendBottomReserve();
      // While the reserve still covers growth, stay at its target. Reconciliation
      // can also grow the spacer synchronously ahead of a pending rounding write.
      // Following that temporary bottom would add a pixel on every measurement.
      if (
        !options?.immediate &&
        containerRef &&
        untrack(appendBottomReserve) > 0 &&
        appendBottomReserveTarget === containerRef.scrollTop &&
        bottomScrollTop() > appendBottomReserveTarget
      ) {
        bottomFollowMotion.reset();
        return;
      }
      // The whole jump lands in this frame, so the spacer must match the reconciled reserve first.
      if (followsGrowth && !smooth) flush();
    }
    // Reveal alone should not move painted text to close the follower's last pixel.
    if (
      options?.visibilityRestore &&
      !releasedOnReveal &&
      bottomBeforeHide &&
      bottomBeforeHide.sessionId === state.activeSessionId &&
      containerRef?.scrollHeight === bottomBeforeHide.scrollHeight &&
      containerRef.clientHeight === bottomBeforeHide.clientHeight &&
      distanceFromBottom() <= 1
    )
      return;
    const now = performance.now();
    const previousScrollTop = containerRef?.scrollTop ?? 0;
    suppressSyncScrollTop = true;
    const result = performScrollToBottom({
      container: containerRef,
      now,
      programmaticScrollWindowMs: PROGRAMMATIC_SCROLL_WINDOW_MS,
      elapsedMs: smooth ? options?.elapsedMs : undefined,
      motion: bottomFollowMotion,
      maxLagPx: presentation.canSmoothFollow() ? STREAMING_FOLLOW_MAX_LAG_PX : undefined,
      burstLagPx: STREAMING_FOLLOW_MAX_LAG_PX,
    });
    suppressSyncScrollTop = false;
    if (!result) return;
    if (smooth) lastBottomMotionAt = now;

    expectedScrollTop = result.nextScrollTop;
    ignoreScrollUntil = result.nextIgnoreScrollUntil;
    lastObservedScrollTop = result.nextScrollTop;
    lastAutoScrolledTrackHeight = trackRef?.getBoundingClientRect().height ?? lastTrackHeight;
    lastAutoScrolledBottomScrollTop = result.nextScrollTop;
    pinnedToBottom = true;
    (() => {
      setScrollTop(result.nextScrollTop);
      if (containerRef) setViewportHeight(containerRef.clientHeight);
    })();
    hideStickyPreviewAfterProgrammaticDownwardScroll(previousScrollTop);
  }

  /** Content height above the step that is easing in, or null without such a step. */
  function getAppendingStepOffset() {
    const row =
      appendScrollRafId && appendScrollMessageId
        ? mountedMessageRows.get(appendScrollMessageId)
        : undefined;
    if (!row || !trackRef) return null;
    return row.getBoundingClientRect().top - trackRef.getBoundingClientRect().top;
  }

  function cancelAppendScrollTransition() {
    pendingMeasuredAppendScroll = null;
    pendingMeasuredAppendAnchor = null;
    appendScrollSessionId = null;
    if (!appendScrollRafId) return;
    cancelAnimationFrame(appendScrollRafId);
    appendScrollRafId = 0;
  }

  function fontReflowOwnsBottom() {
    return (
      widthResizeIncludesFontChange &&
      autoScroll() &&
      pinnedToBottom &&
      !editingMessage() &&
      !diffFocusPauseActive &&
      !pointerScrollOwnershipActive &&
      !stickyNavigationOwnsScroll() &&
      !appendScrollRafId &&
      !pendingNewTurnMessageId &&
      activityExitBottomTarget === null &&
      !activityExitSummaryAnchor
    );
  }

  // Imperative: reads the current list state. Callers decide when it runs, so it never subscribes
  // the effect or handler that calls it.
  function reconcileAppendBottomReserve(
    ...args: Parameters<typeof reconcileAppendBottomReserveNow>
  ) {
    return untrack(() => reconcileAppendBottomReserveNow(...args));
  }
  function reconcileAppendBottomReserveNow() {
    if (!containerRef) return;
    // Diff replacement and font reflow follow the new physical bottom. Deferred rounding
    // must not recreate the old target between frames.
    if (inlinePreviewOwnsBottom() || fontReflowOwnsBottom()) return;
    const reserve = untrack(appendBottomReserve);
    // Deferred row rounding can still remove height from an entering replacement tool, or from a
    // row whose tray just collapsed under a fixed exit target. Keep that space until the
    // correction lands so neither consuming reserve nor the correction can clamp the viewport.
    let pendingHeightReduction = 0;
    for (const [element, correction] of pendingRowHeightCorrections) {
      if (element.isConnected)
        pendingHeightReduction += Math.max(
          0,
          (appliedRowHeightCorrections.get(element) ?? 0) - correction
        );
    }
    // A deferred row correction writes directly to the DOM. Publish its compensating
    // growth on the mounted spacer before that write can clamp the painted bottom.
    const publishReserve = (next: number) => {
      setAppendBottomReserve(next);
      if (pendingHeightReduction <= 0 || pointerScrollOwnershipActive || next <= reserve) return;
      const spacer = trackRef?.querySelector<HTMLElement>('.append-scroll-bottom-reserve');
      if (spacer && Number.parseFloat(spacer.style.height) < next)
        spacer.style.height = `${next}px`;
    };
    if (reserve <= 0) {
      // Replacement growth can consume the last reserve before the next rounding write.
      // Keep the painted bottom reachable even when there is no existing spacer to grow.
      // At zero, rounding cannot clamp the viewport backward. Track min-height can mask
      // unused room, so reserving there would accumulate a pixel on each tool collapse.
      if (
        pendingHeightReduction <= 0 ||
        containerRef.scrollTop <= 0 ||
        // Host reflow follows the new physical bottom. A rounding spacer here would
        // be removed by the track observer during its own resize delivery.
        (widthResizeActive && performance.now() <= hostViewportResizeActiveUntil) ||
        !autoScroll() ||
        !pinnedToBottom ||
        stickyNavigationOwnsScroll() ||
        pointerScrollOwnershipActive
      ) {
        return;
      }
      appendBottomReserveTarget = containerRef.scrollTop;
    }
    // Exit space temporarily overlaps the departing tray; it is not replacement content.
    if (activityExitBottomTarget !== null || untrack(exitingActivityPartKeys).size > 0) {
      if (activityExitBottomTarget === null || pendingHeightReduction <= 0) return;
      const shortfall =
        activityExitBottomTarget -
        (containerRef.scrollHeight - containerRef.clientHeight - pendingHeightReduction);
      if (shortfall > 0) publishReserve(reserve + Math.ceil(shortfall));
      return;
    }
    if (
      activityExitSummaryAnchor &&
      isLoading() &&
      !state.streamingPartId &&
      state.streamingText.length === 0 &&
      !hasVisibleActivityTrayRows() &&
      getResponseContentSignature() === activityExitHeldResponseContentSignature
    ) {
      // Thinking fills part of the departed tray. The surplus sits past the held position, so
      // releasing it keeps the transcript in place and leaves the viewport at the real bottom.
      const heldTop = Math.max(containerRef.scrollTop, appendBottomReserveTarget);
      const surplus =
        containerRef.scrollHeight - containerRef.clientHeight - pendingHeightReduction - heldTop;
      if (reserve > 0 && surplus > 0.5 && pinnedToBottom && !pointerScrollOwnershipActive)
        publishReserve(Math.max(0, reserve - surplus));
      return;
    }

    // A short transcript also needs reserve for the space below its natural content.
    // Clamping this to zero drops that space before an entering block has grown into it.
    const unreservedBottom =
      containerRef.scrollHeight - reserve - containerRef.clientHeight - pendingHeightReduction;
    const anchor = reserve > 0 && untrack(changedLayoutAnchor);
    if (
      anchor &&
      anchor.diffHideDeficitEpoch === directScrollInputEpoch &&
      changedLayoutAnchorInputEpoch === directScrollInputEpoch &&
      !autoScroll() &&
      !pointerScrollOwnershipActive &&
      !stickyNavigationOwnsScroll() &&
      !editingMessage()
    ) {
      // Rows above the reader can shrink in successive commits. Keep the same screen
      // position reachable, not the larger scrollTop it needed before those rows shrank.
      const element = getMountedScrollAnchorElement(anchor);
      if (element)
        appendBottomReserveTarget =
          containerRef.scrollTop + mountedAnchorDelta(anchor, element, containerRef);
    } else if (autoScroll() && pinnedToBottom && !stickyNavigationOwnsScroll()) {
      // A newer follow position is a lower bound, including while deferred rounding settles.
      appendBottomReserveTarget = Math.max(appendBottomReserveTarget, containerRef.scrollTop);
    }
    // During a drag the whole range matters, including reserve below the current viewport.
    const reserveTarget = pointerScrollOwnershipActive
      ? Math.max(appendBottomReserveTarget, pointerScrollRange)
      : appendBottomReserveTarget;
    const nextReserve = Math.max(0, Math.ceil(reserveTarget - unreservedBottom));
    if (Math.abs(nextReserve - reserve) <= 0.5) return;
    publishReserve(nextReserve);
    if (nextReserve <= 0.5) {
      appendBottomReserveTarget = 0;
    }
  }

  function reserveLostBottomSpace() {
    if (!containerRef || !autoScroll() || !pinnedToBottom || stickyNavigationOwnsScroll()) return;

    const previousBottomTarget = Math.max(lastAutoScrolledBottomScrollTop, lastObservedScrollTop);
    const currentBottomTarget = bottomScrollTop();
    if (currentBottomTarget >= previousBottomTarget - 0.5) return;

    appendBottomReserveTarget = previousBottomTarget;
    setAppendBottomReserve((reserve) => reserve + previousBottomTarget - currentBottomTarget);
    // Layout already clamped scrollTop when the scrollport grew. Commit the spacer before
    // restoring it; writing against the uncommitted range keeps the clamp for a painted frame.
    flush();
    setPreservedScrollTop(previousBottomTarget);
  }

  // A detached reader within the growth of the bottom is clamped by layout too. Keep only that
  // shortfall reachable at the reader's own position, without arming bottom-follow. Returns
  // whether it took ownership of this resize.
  function reserveClampedDetachedSpace(growth: number) {
    const sessionId = state.activeSessionId;
    const clamp = layoutClampedScroll;
    layoutClampedScroll = null;
    if (
      !containerRef ||
      !trackRef ||
      (autoScroll() && pinnedToBottom) ||
      // Recent direct input may already have moved past the last observed position. Older input
      // without a scroll event, such as a horizontal or at-limit wheel, moved nothing.
      (lastObservedScrollInputEpoch !== directScrollInputEpoch &&
        performance.now() - Math.max(lastWheelAt, lastScrollInputAt) <= USER_SCROLL_IDLE_MS) ||
      pointerScrollOwnershipActive ||
      stickyNavigationOwnsScroll() ||
      widthResizeActive ||
      !!editingMessage() ||
      // Opening a diff from its preview or header hides the composer panels. Keep
      // the reader's position reachable behind the overlay without restarting follow.
      ((diffFocusPauseActive || pendingExpansionScrollAnchor) && !hasExpandedDiffOverlay()) ||
      !!pendingStructuralScrollAnchor ||
      !!(sessionId && getCurrentPendingHistoryAnchor(sessionId))
    ) {
      return false;
    }
    // If the clamp's scroll event already arrived, the last observed position is the clamped one.
    const target =
      clamp &&
      clamp.inputEpoch === directScrollInputEpoch &&
      Math.abs(clamp.to - lastObservedScrollTop) <= 0.5 &&
      performance.now() - clamp.at <= USER_SCROLL_IDLE_MS
        ? clamp.from
        : lastObservedScrollTop;
    const lost = target - containerRef.scrollTop;
    const clientHeight = containerRef.clientHeight;
    // scrollHeight and clientHeight round separately at fractional zoom; scrollTop does not.
    if (
      lost <= 0.5 ||
      lost > growth + 1 ||
      containerRef.scrollTop < containerRef.scrollHeight - clientHeight - 1
    ) {
      return false;
    }
    const reserve = untrack(appendBottomReserve);
    // Track min-height hides unused room once content no longer overflows. Measure the
    // in-flow content instead, so the reserve makes the reader's position reachable again.
    const unreservedScrollHeight =
      containerRef.scrollHeight > clientHeight + 0.5
        ? containerRef.scrollHeight - reserve
        : trackRef.getBoundingClientRect().top -
          containerRef.getBoundingClientRect().top -
          containerRef.clientTop +
          containerRef.scrollTop +
          heldTrackContentHeight() -
          reserve;
    // Keep another owner's reachable target; a target without any reserve is stale.
    appendBottomReserveTarget =
      reserve > 0.5 ? Math.max(appendBottomReserveTarget, target) : target;
    const nextReserve = Math.ceil(
      appendBottomReserveTarget - (unreservedScrollHeight - clientHeight)
    );
    if (nextReserve > reserve + 0.5) {
      setAppendBottomReserve(nextReserve);
      flush();
    }
    setPreservedScrollTop(target);
    return true;
  }

  function releaseBottomReserveForViewportReset() {
    if (!containerRef) return;

    const reserve = untrack(appendBottomReserve);
    const nextBottom = Math.max(0, containerRef.scrollHeight - reserve - containerRef.clientHeight);
    appendBottomReserveTarget = 0;
    if (reserve > 0.5) setAppendBottomReserve(0);
    if (!autoScroll() || !pinnedToBottom || stickyNavigationOwnsScroll()) return;

    setPreservedScrollTop(nextBottom);
    lastAutoScrolledBottomScrollTop = nextBottom;
  }

  function releaseSuspendedBottomReserve() {
    if (
      !bottomFollowResumePending ||
      document.hidden ||
      !containerRef ||
      !autoScroll() ||
      editingMessage() ||
      diffFocusPauseActive ||
      pointerScrollOwnershipActive ||
      stickyNavigationOwnsScroll()
    ) {
      return false;
    }
    if (
      activityExitBottomTarget === null &&
      !activityExitSummaryAnchor &&
      untrack(activityExitBottomReserve) <= 0.5 &&
      untrack(appendBottomReserve) <= 0.5
    ) {
      return false;
    }

    // Collapse targets preserve an already-painted position, not space accumulated while hidden.
    // Retire the old owner before following; otherwise it can block restore or pin an empty bottom.
    // Keep doing this through late restore measurements until the resumed follower settles.
    clearActivityExitReserve();
    releaseBottomReserveForViewportReset();
    // A trailing row can commit after resize delivery but before the next follow tick.
    // Keep the resumed follower at the physical bottom through that commit.
    if (trackRef && !restoreLayoutObserver && globalThis.MutationObserver !== undefined) {
      const sessionId = state.activeSessionId;
      const inputEpoch = directScrollInputEpoch;
      restoreLayoutObserver = new MutationObserver(() => {
        if (
          !bottomFollowResumePending ||
          !autoScroll() ||
          state.activeSessionId !== sessionId ||
          directScrollInputEpoch !== inputEpoch ||
          editingMessage() ||
          diffFocusPauseActive ||
          pointerScrollOwnershipActive ||
          stickyNavigationOwnsScroll()
        ) {
          stopRestoreLayoutObserver();
          return;
        }
        if (document.hidden || distanceFromBottom() <= 1) return;
        performScroll({ force: true, immediate: true });
        bottomFollowSettleFrames = 0;
      });
      restoreLayoutObserver.observe(trackRef, {
        childList: true,
        subtree: true,
        characterData: true,
        attributeFilter: ['class', 'style'],
      });
    }
    return true;
  }

  function stopRestoreLayoutObserver() {
    restoreLayoutObserver?.disconnect();
    restoreLayoutObserver = null;
  }

  function consumeBottomReserve(amount: number) {
    if (amount <= 0.5) return;
    const reserve = untrack(appendBottomReserve);
    if (reserve <= 0.5) return;

    const nextReserve = Math.max(0, reserve - amount);
    setAppendBottomReserve(nextReserve);
    if (nextReserve <= 0.5) appendBottomReserveTarget = 0;
  }

  function releaseOffscreenBottomReserve() {
    if (!containerRef || pointerScrollOwnershipActive || untrack(appendBottomReserve) <= 0.5)
      return;
    const reserveElement = trackRef?.querySelector<HTMLElement>('.append-scroll-bottom-reserve');
    if (!reserveElement) return;
    // At the top of content that fits without it, the reserve is only blank scroll range.
    const unneededAtTop =
      containerRef.scrollTop <= 0.5 &&
      containerRef.scrollHeight - untrack(appendBottomReserve) <= containerRef.clientHeight + 0.5;
    if (
      !unneededAtTop &&
      reserveElement.getBoundingClientRect().top < containerRef.getBoundingClientRect().bottom
    ) {
      return;
    }

    appendBottomReserveTarget = 0;
    setAppendBottomReserve(0);
  }

  function releaseEmptyPointerScrollRange(scrolling = false) {
    if (!containerRef || !pointerScrollOwnershipActive) return;
    if (trackRef && heldScrollFloor > 0) {
      const viewport = containerRef.getBoundingClientRect();
      const content = heldTrackContentHeight(
        nativeScrollbarActive ? undefined : viewport.top + 0.5
      );
      const contentBottom = trackRef.getBoundingClientRect().top + content;
      const step = containerRef.scrollTop - lastObservedScrollTop;
      const blank = heldScrollFloor - content;
      if (nativeScrollbarActive && scrolling && step > 0 && blank > 0.5) {
        // Cold rows shortened the flow, not the grabbed range. Distribute the
        // shortfall over the remaining downward travel before choosing the
        // virtual range. Shrinking the track here makes the thumb outrun the cursor.
        const travel = step + getDistanceFromBottom(containerRef);
        setColdPrefixReserve(
          Math.min(containerRef.scrollTop, coldPrefixReserve + Math.round((blank * step) / travel))
        );
      } else if (contentBottom <= viewport.top + 0.5) {
        // A measurement can also land after the last movement. Restore the
        // real tail without changing the range under a stationary thumb.
        if (nativeScrollbarActive) {
          setColdPrefixReserve(coldPrefixReserve + Math.round(viewport.bottom - contentBottom));
        } else {
          heldScrollFloor = content;
          setHeldTrackHeight(content);
        }
      }
    }
    const reserve = untrack(appendBottomReserve);
    if (reserve <= 0.5) return;
    const reserveElement = trackRef?.querySelector<HTMLElement>('.append-scroll-bottom-reserve');
    if (
      !reserveElement ||
      reserveElement.getBoundingClientRect().top > containerRef.getBoundingClientRect().top
    ) {
      return;
    }
    // Measurement can shorten a virtual prefix by more than a viewport. Keeping that obsolete
    // range must not let a native drag leave every message above the viewport. There is no painted
    // anchor to preserve here; let the browser clamp to real content, without a competing scroll write.
    pointerScrollRange = Math.max(0, bottomScrollTop() - reserve);
    appendBottomReserveTarget = 0;
    setAppendBottomReserve(0);
  }

  function startAppendScrollTransition(sessionId: string) {
    if (!containerRef || stickyNavigationOwnsScroll()) return;
    const startsVirtualization = pendingMeasuredAppendScroll === 'virtualization-start';
    pendingMeasuredAppendScroll = null;
    if (appendScrollRafId) {
      cancelAnimationFrame(appendScrollRafId);
      appendScrollRafId = 0;
      appendScrollSessionId = null;
    }
    // The old scrollTop belongs to the unvirtualized list. Only the painted row and
    // its viewport offset carry across; a shorter virtual prefix is not lost bottom space.
    if (!startsVirtualization) reserveLostBottomSpace();
    const appendAnchor = pendingMeasuredAppendAnchor;
    pendingMeasuredAppendAnchor = null;
    restoreVisibleScrollAnchor(appendAnchor, { useMessageOffsetFallback: true });
    if (startsVirtualization) lastAutoScrolledBottomScrollTop = containerRef.scrollTop;
    if (
      document.hidden ||
      bottomFollowResumePending ||
      (isFunction(window.matchMedia) &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches)
    ) {
      performScroll({ force: true });
      startFollowLoop(sessionId);
      return;
    }
    if (initialScrollRafId) cancelAnimationFrame(initialScrollRafId);
    initialScrollRafId = 0;
    activeFollowLoopSessionId = null;

    let previousFrame = performance.now();
    let elapsed = 0;
    const startTop = containerRef.scrollTop;
    const appendTarget = bottomScrollTop();
    appendScrollSessionId = sessionId;
    followModeLocked = true;
    pinnedToBottom = true;

    // Rows keep their final measured height; only the viewport coordinate moves during the reveal.
    const tick = (now: number) => {
      const container = containerRef;
      if (
        !container ||
        appendScrollSessionId !== sessionId ||
        state.activeSessionId !== sessionId ||
        !autoScroll() ||
        stickyNavigationOwnsScroll()
      ) {
        appendScrollRafId = 0;
        appendScrollSessionId = null;
        return;
      }

      reconcileAppendBottomReserve();
      // Only the original append has earned this frame's progress. New text and tool
      // previews join the ordinary follower from the current painted position.
      const bottom = bottomScrollTop();
      const target = Math.min(appendTarget, bottom);
      // A missed paint must not advance several frames at once. A suspended editor
      // still catches up immediately on return, just like the ordinary follower.
      const interval = Math.max(0, now - previousFrame);
      previousFrame += interval;
      elapsed += Math.min(interval, APPEND_SCROLL_MAX_FRAME_MS);
      const progress =
        interval >= BOTTOM_FOLLOW_RESUME_GAP_MS
          ? 1
          : Math.min(1, elapsed / APPEND_SCROLL_TRANSITION_MS);
      const interpolatedTop = startTop + (target - startTop) * progress;
      const nextTop = Math.min(bottom, Math.max(container.scrollTop, interpolatedTop));
      const previousTop = container.scrollTop;
      suppressSyncScrollTop = true;
      container.scrollTop = nextTop;
      suppressSyncScrollTop = false;
      lastObservedScrollTop = container.scrollTop;
      expectedScrollTop = target;
      ignoreScrollUntil = now + PROGRAMMATIC_SCROLL_WINDOW_MS;
      (() => {
        setScrollTop(container.scrollTop);
        setViewportHeight(container.clientHeight);
      })();
      hideStickyPreviewAfterProgrammaticDownwardScroll(previousTop);
      scheduleStickyPreviewViewportState(container.scrollTop, container.clientHeight);

      // The diff owner needs the appending row's offset to distinguish a late
      // preview above it from new growth in the row itself.
      if (
        (progress < 1 && bottom <= appendTarget + 1) ||
        (inlinePreviewBottomFollow?.settling &&
          inlinePreviewBottomFollow.sessionId === sessionId &&
          inlinePreviewBottomFollow.inputEpoch === directScrollInputEpoch)
      ) {
        appendScrollRafId = requestAnimationFrame(tick);
        return;
      }

      appendScrollRafId = 0;
      appendScrollSessionId = null;
      lastAutoScrolledBottomScrollTop = container.scrollTop;
      performScroll({ force: true });
      startFollowLoop(sessionId);
    };

    appendScrollRafId = requestAnimationFrame(tick);
  }

  function startPendingAppendScrollTransition(sessionId: string) {
    if (
      pointerScrollOwnershipActive ||
      activityExitBottomTarget !== null ||
      activityExitSummaryAnchor
    ) {
      // New assistant steps must not restore an append anchor or animate the viewport
      // against a held scrollbar or the current activity-collapse owner.
      cancelAppendScrollTransition();
      return false;
    }
    if (appendScrollSessionId === sessionId && appendScrollRafId) {
      pendingMeasuredAppendScroll = null;
      const appendAnchor = pendingMeasuredAppendAnchor;
      pendingMeasuredAppendAnchor = null;
      restoreVisibleScrollAnchor(appendAnchor, { useMessageOffsetFallback: true });
      return true;
    }
    if (!pendingMeasuredAppendScroll) return false;
    startAppendScrollTransition(sessionId);
    return true;
  }

  function cancelPendingScroll() {
    clearTraySpace();
    stopRestoreLayoutObserver();
    lastBottomScrollFrameAt = null;
    if (stickyPreviewDebounceTimer) {
      clearTimeout(stickyPreviewDebounceTimer);
      stickyPreviewDebounceTimer = 0;
    }
    if (initialScrollRafId) {
      cancelAnimationFrame(initialScrollRafId);
      initialScrollRafId = 0;
      activeFollowLoopSessionId = null;
    }
    cancelScheduledMeasurement();
    if (activeFollowLoopSessionId) {
      activeFollowLoopSessionId = null;
    }
    pendingNewTurnMessageId = null;
    if (newTurnAlignmentRafId) {
      cancelAnimationFrame(newTurnAlignmentRafId);
      newTurnAlignmentRafId = 0;
    }
    cancelAppendScrollTransition();
  }

  function startNewTurnAlignment(sessionId: string, messageId: string) {
    if (!containerRef || !trackRef || state.activeSessionId !== sessionId) return false;
    pendingNewTurnMessageId = messageId;
    reserveLostBottomSpace();
    const appendAnchor = pendingMeasuredAppendAnchor;
    cancelAppendScrollTransition();
    restoreVisibleScrollAnchor(appendAnchor, { useMessageOffsetFallback: true });
    if (initialScrollRafId) cancelAnimationFrame(initialScrollRafId);
    initialScrollRafId = 0;
    activeFollowLoopSessionId = null;
    if (newTurnAlignmentRafId) cancelAnimationFrame(newTurnAlignmentRafId);

    const inputEpoch = directScrollInputEpoch;
    let attempts = 0;
    let stableFrames = 0;
    const tick = () => {
      newTurnAlignmentRafId = 0;
      if (
        !containerRef ||
        !trackRef ||
        state.activeSessionId !== sessionId ||
        pendingNewTurnMessageId !== messageId ||
        directScrollInputEpoch !== inputEpoch ||
        stickyNavigationOwnsScroll() ||
        editingMessage()
      ) {
        if (pendingNewTurnMessageId === messageId) pendingNewTurnMessageId = null;
        return;
      }

      attempts += 1;
      const row = mountedMessageRows.get(messageId);
      const card = row?.querySelector<HTMLElement>('.user-message-card');
      if (!row || !card || row.classList.contains('interactive-item-virtual-placeholder')) {
        if (attempts < NEW_TURN_ALIGNMENT_FRAME_LIMIT) {
          newTurnAlignmentRafId = requestAnimationFrame(tick);
        } else {
          pendingNewTurnMessageId = null;
          performScroll({ force: true });
          startFollowLoop(sessionId);
        }
        return;
      }

      const currentReserve = untrack(appendBottomReserve);
      if (
        containerRef.scrollTop <= 0.5 &&
        containerRef.scrollHeight - currentReserve <= containerRef.clientHeight
      ) {
        // A first turn that fits needs no synthetic scroll destination. Track min-height
        // hides a small reserve, so an unreachable alignment target would accumulate on
        // later reconciliations until empty space creates overflow.
        appendBottomReserveTarget = 0;
        if (currentReserve > 0.5) setAppendBottomReserve(0);
        pendingNewTurnMessageId = null;
        performScroll({ force: true, immediate: true });
        startFollowLoop(sessionId);
        return;
      }

      const containerRect = containerRef.getBoundingClientRect();
      const offset =
        card.getBoundingClientRect().top - containerRect.top - getMessageJumpTopInset();
      const targetScrollTop = Math.max(0, containerRef.scrollTop + offset);
      const unreservedBottom = Math.max(
        0,
        containerRef.scrollHeight - currentReserve - containerRef.clientHeight
      );
      const requiredReserve = Math.max(0, targetScrollTop - unreservedBottom);
      appendBottomReserveTarget = targetScrollTop;
      if (Math.abs(requiredReserve - currentReserve) > 0.5) {
        const preservedScrollTop = containerRef.scrollTop;
        setAppendBottomReserve(requiredReserve);
        setPreservedScrollTop(preservedScrollTop);
      }
      if (requiredReserve > 0.5) {
        newTurnReserveSessionId = sessionId;
      }

      if (requiredReserve <= currentReserve + 0.5) {
        const scrollDelta = targetScrollTop - containerRef.scrollTop;
        const nextScrollTop =
          containerRef.scrollTop +
          Math.sign(scrollDelta) * Math.min(Math.abs(scrollDelta), NEW_TURN_ALIGNMENT_MAX_STEP_PX);
        setPreservedScrollTop(nextScrollTop);
        expectedScrollTop = nextScrollTop;
        ignoreScrollUntil = performance.now() + PROGRAMMATIC_SCROLL_WINDOW_MS;
        lastAutoScrolledTrackHeight = trackRef.getBoundingClientRect().height;
        lastAutoScrolledBottomScrollTop = targetScrollTop;
        pinnedToBottom = true;
      }

      const alignedOffset =
        card.getBoundingClientRect().top -
        containerRef.getBoundingClientRect().top -
        getMessageJumpTopInset();
      stableFrames = Math.abs(alignedOffset) <= 0.5 ? stableFrames + 1 : 0;
      if (stableFrames >= 2 || attempts >= NEW_TURN_ALIGNMENT_FRAME_LIMIT) {
        pendingNewTurnMessageId = null;
        startFollowLoop(sessionId);
        return;
      }
      newTurnAlignmentRafId = requestAnimationFrame(tick);
    };

    newTurnAlignmentRafId = requestAnimationFrame(tick);
    return true;
  }

  function disengageBottomFollow() {
    bottomFollowResumePending = false;
    setInitialPositioningSessionId(null);
    pendingInitialScrollSessionId = null;
    pendingScrollToBottomRequest = false;
    pendingExpansionScrollAnchor = null;
    followModeLocked = false;
    pinnedToBottom = false;
    pendingWidthFollowCorrection = false;
    expectedScrollTop = -1;
    ignoreScrollUntil = 0;
    clearActivityExitReserve();
    cancelPendingScroll();
    setAutoScroll(false);
  }

  function observeBottomScrollFrame(frameTime: number) {
    const elapsedMs = Math.max(1, frameTime - (lastBottomScrollFrameAt ?? frameTime));
    lastBottomScrollFrameAt = frameTime;
    // The summary owner can cancel and restart the follower while the document is occluded.
    // Both owners must keep the same pending-frame clock until a frame actually runs.
    if (elapsedMs >= BOTTOM_FOLLOW_RESUME_GAP_MS) {
      bottomFollowResumePending = true;
      bottomFollowMotion.reset();
    }
    return elapsedMs;
  }

  // Imperative: reads the current list state. Callers decide when it runs, so it never subscribes
  // the effect or handler that calls it.
  function startFollowLoop(...args: Parameters<typeof startFollowLoopNow>) {
    return untrack(() => startFollowLoopNow(...args));
  }
  function startFollowLoopNow(
    sessionId: string,
    options?: {
      immediate?: boolean;
      observedStreaming?: boolean;
      preserveNearBottomOffset?: boolean;
    }
  ) {
    if (appendScrollRafId) return;
    if (stickyNavigationOwnsScroll()) {
      activeFollowLoopSessionId = null;
      return;
    }
    bottomFollowSettleFrames = 0;
    const currentlyStreaming =
      state.streamingText.length > 0 || !!state.streamingPartId || presentation.pending();
    if (activeFollowLoopSessionId === sessionId) {
      if (currentlyStreaming || options?.observedStreaming) bottomFollowObservedStreaming = true;
      if (options?.preserveNearBottomOffset) bottomFollowPreservesNearBottomOffset = true;
      return;
    }
    if (initialScrollRafId) cancelAnimationFrame(initialScrollRafId);

    activeFollowLoopSessionId = sessionId;
    bottomFollowMotion.reset();
    lastBottomScrollFrameAt ??= performance.now();
    bottomFollowObservedStreaming = currentlyStreaming || !!options?.observedStreaming;
    bottomFollowPreservesNearBottomOffset = !!options?.preserveNearBottomOffset;

    if (options?.immediate) {
      tick();
      return;
    }

    initialScrollRafId = requestAnimationFrame(tick);

    function tick(frameTime = performance.now()) {
      initialScrollRafId = 0;
      const now = frameTime;
      if (!containerRef || !trackRef || stickyNavigationOwnsScroll()) {
        activeFollowLoopSessionId = null;
        return;
      }
      if (state.activeSessionId !== sessionId) {
        activeFollowLoopSessionId = null;
        return;
      }
      if (!autoScroll()) {
        activeFollowLoopSessionId = null;
        return;
      }

      const elapsedMs = observeBottomScrollFrame(now);
      const releasedSuspendedReserve = releaseSuspendedBottomReserve();

      ignoreScrollUntil = Math.max(
        ignoreScrollUntil,
        performance.now() + PROGRAMMATIC_SCROLL_WINDOW_MS
      );

      const currentHeight = trackRef.getBoundingClientRect().height;
      const currentBottomScrollTop = Math.max(
        0,
        containerRef.scrollHeight - containerRef.clientHeight
      );
      // Chromium can round a fractional spring step to a one-pixel gap while the
      // spring is still farther away. Finish it so a later live edit lands immediately.
      const belowBottomTarget =
        containerRef.scrollTop < currentBottomScrollTop - (bottomFollowMotion.active ? 0 : 1);
      const trackGrew = currentHeight > lastAutoScrolledTrackHeight + 1;
      // Mounted measurements can shrink the provisional tail after the last follow write.
      // The browser already clamped to the new bottom; settle against that geometry.
      if (
        initialPositioningSessionId() === sessionId &&
        !belowBottomTarget &&
        currentHeight < lastAutoScrolledTrackHeight - 1 &&
        activityExitBottomTarget === null
      ) {
        lastAutoScrolledTrackHeight = currentHeight;
        lastAutoScrolledBottomScrollTop = currentBottomScrollTop;
        bottomFollowSettleFrames = 0;
      }
      const preservesNearBottomOffset =
        bottomFollowPreservesNearBottomOffset &&
        !trackGrew &&
        currentBottomScrollTop <= lastAutoScrolledBottomScrollTop + 1 &&
        distanceFromBottom() <= 2;
      if (
        (belowBottomTarget && !preservesNearBottomOffset) ||
        trackGrew ||
        releasedSuspendedReserve
      ) {
        bottomFollowPreservesNearBottomOffset = false;
        performScroll({ force: true, elapsedMs });
      }

      const isStreaming =
        !!state.streamingText.length || !!state.streamingPartId || presentation.pending();
      const isWorking = !!visibleRunningToolPart() || activeSessionWorking();
      if (isStreaming) bottomFollowObservedStreaming = true;
      // A prepend can restart the follower before the initial page walk has finished.
      // Its completion positions the full snapshot and restarts the follower itself.
      if (
        initialPositioningSessionId() === sessionId &&
        activeOlderHistoryLoads.get(sessionId)?.initialFill
      ) {
        activeFollowLoopSessionId = null;
        return;
      }
      const shouldFillInitialViewport =
        pendingInitialHistoryFillSessionId === sessionId &&
        isSessionHistoryTruncated(sessionId) &&
        !isSessionHistoryLoadFailed(sessionId) &&
        containerRef.clientHeight > 1 &&
        containerRef.scrollHeight > 1 &&
        containerRef.scrollHeight <= containerRef.clientHeight + 1;
      // Expand the buffer while the opening snapshot still owns the bottom.
      // Newly measured rows above the viewport can change its physical offset.
      // Give those measurements a frame before revealing even a live turn.
      if (
        initialPositioningSessionId() === sessionId &&
        !state.messagesLoading &&
        shouldVirtualize() &&
        openingRange() !== 'buffer'
      ) {
        // The first callback can be part of the same rendering update as
        // mounting the viewport. Let the loader paint between the two batches.
        setOpeningRange(openingRange() === 'tail' ? 'viewport' : 'buffer');
        initialScrollRafId = requestAnimationFrame(tick);
        return;
      }
      // A live turn need not settle, but a short page of compact tools isn't ready to show.
      if ((isStreaming || isWorking) && !shouldFillInitialViewport)
        setInitialPositioningSessionId(null);
      const stable =
        Math.abs(currentHeight - lastAutoScrolledTrackHeight) <= 1 &&
        Math.abs(currentBottomScrollTop - lastAutoScrolledBottomScrollTop) <= 1 &&
        (distanceFromBottom() <= 1 || preservesNearBottomOffset);
      if (
        stable &&
        !releasedSuspendedReserve &&
        (!belowBottomTarget || preservesNearBottomOffset) &&
        !trackGrew
      ) {
        bottomFollowSettleFrames += 1;
      } else {
        bottomFollowSettleFrames = 0;
      }

      // Initial row measurements can arrive after the first stable frame. Keep their
      // corrections immediate until consecutive frames agree on the hydrated layout.
      const settleFrameCount =
        pendingInitialHistoryFillSessionId === sessionId ||
        bottomFollowResumePending ||
        bottomFollowObservedStreaming ||
        isWorking
          ? BOTTOM_FOLLOW_SETTLE_FRAME_COUNT
          : 1;
      if (
        bottomFollowSettleFrames >= settleFrameCount &&
        initialFollowupRestore()?.sessionId !== sessionId
      ) {
        // The final cold-range rounding can add one pixel inside the normal follow tolerance.
        // Finish initial positioning at the physical bottom before revealing the transcript.
        if (
          initialPositioningSessionId() === sessionId &&
          !preservesNearBottomOffset &&
          distanceFromBottom() > 0
        ) {
          performScroll({ force: true, immediate: true });
        }
        bottomFollowResumePending = false;
        stopRestoreLayoutObserver();
        pendingInitialHistoryFillSessionId = null;
        if (shouldFillInitialViewport) {
          const generation = activeSessionGeneration;
          activeFollowLoopSessionId = null;
          if (!activityExitSummarySettleRafId) lastBottomScrollFrameAt = null;
          void handleLoadOlderHistory({ requireExactFill: true })?.then(() => {
            if (
              generation !== activeSessionGeneration ||
              state.activeSessionId !== sessionId ||
              !autoScroll()
            ) {
              return;
            }
            pendingInitialHistoryFillSessionId = null;
            performScroll({ force: true, immediate: true });
            startFollowLoop(sessionId);
          });
          return;
        }
        expectedScrollTop = -1;
        followModeLocked = false;
        activeFollowLoopSessionId = null;
        if (!activityExitSummarySettleRafId) lastBottomScrollFrameAt = null;
        setInitialPositioningSessionId(null);
        return;
      }

      initialScrollRafId = requestAnimationFrame(tick);
    }
  }

  function getEditMaxScrollTop(top: number) {
    if (!containerRef) return null;
    const editing = editingMessage();
    if (!editing) return null;
    const row = [...containerRef.querySelectorAll<HTMLElement>('[data-msg-id]')].find(
      (element) => element.dataset.msgId === editing.messageId
    );
    if (!row) return null;

    const containerRect = containerRef.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    return Math.max(0, top + rowRect.top - containerRect.top - getMessageJumpTopInset());
  }

  async function keepEditingMessageVisible(
    messageId: string,
    revealEpoch: number,
    inputEpoch: number
  ) {
    let stableFrames = 0;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      if (attempt > 0) await waitForAnimationFrame();
      if (
        directScrollInputEpoch !== inputEpoch ||
        editRevealEpoch !== revealEpoch ||
        editingMessage()?.messageId !== messageId
      )
        return;

      const container = containerRef;
      const row = mountedMessageRows.get(messageId);
      if (!container || !row) return;
      const minimumTop = getMessageJumpTopInset();
      const containerTop = container.getBoundingClientRect().top;
      const rowRect = row.getBoundingClientRect();
      const rowTop = rowRect.top - containerTop;
      // The relocated composer is taller than the prompt card it replaces. Reveal its bottom
      // when it lands below the fold, but never move the row top above the jump inset.
      const composerMounted = !!row.querySelector(
        '.inline-edit-composer-slot .interactive-input-part'
      );
      const bottomOverflow = composerMounted
        ? rowRect.bottom - containerTop + EDIT_REVEAL_BOTTOM_MARGIN_PX - container.clientHeight
        : 0;
      const delta =
        rowTop < minimumTop - 0.5
          ? rowTop - minimumTop
          : Math.min(Math.max(0, bottomOverflow), rowTop - minimumTop);
      const previousScrollTop = container.scrollTop;
      if (Math.abs(delta) > 0.5) {
        setPreservedScrollTop(previousScrollTop + delta);
        refreshPendingHistoryAnchor({ messageId, owner: 'edit' });
      }
      if (Math.abs(container.scrollTop - previousScrollTop) > 0.5 || !composerMounted) {
        stableFrames = 0;
        continue;
      }
      stableFrames += 1;
      if (stableFrames >= 2) return;
    }
  }

  function clampEditScrollTop(top: number) {
    if (!containerRef) return top;
    const maxScrollTop = getEditMaxScrollTop(top);
    if (maxScrollTop !== null && top > maxScrollTop + 1) {
      containerRef.scrollTop = maxScrollTop;
      return maxScrollTop;
    }
    return top;
  }

  function scheduleDetachedVisibleAnchorRefresh() {
    if (detachedAnchorRefreshRafId || !containerRef) return;
    const sessionId = state.activeSessionId;
    const clientWidth = containerRef.clientWidth;
    detachedAnchorRefreshRafId = requestAnimationFrame(() => {
      detachedAnchorRefreshRafId = 0;
      if (
        !containerRef ||
        state.activeSessionId !== sessionId ||
        autoScroll() ||
        stickyNavigationOwnsScroll() ||
        editingMessage()
      ) {
        return;
      }
      if (Math.abs(containerRef.clientWidth - clientWidth) > 0.5) {
        if (!widthResizeActive) beginWidthResize({ anchor: lastDetachedVisibleAnchor });
        return;
      }
      if (directMovementAnchor || widthResizeActive) return;
      const anchor = replaceClippedRequestWidthResizeAnchor(
        captureWidthResizeVisibleScrollAnchor()
      );
      if (
        anchor &&
        window.innerWidth === lastHostViewportWidth &&
        window.devicePixelRatio === lastHostDevicePixelRatio
      ) {
        rememberDetachedVisibleAnchor(anchor);
      }
    });
  }

  function isClampedLayoutDestination(top: number) {
    if (
      pointerScrollOwnershipActive ||
      nativeKeyScrollEpoch === directScrollInputEpoch ||
      top >= lastObservedScrollTop ||
      appendBottomReserveTarget < lastObservedScrollTop - 1
    )
      return false;
    const physicalBottom = bottomScrollTop();
    return lastObservedScrollTop > physicalBottom + 1 && top >= physicalBottom - 1;
  }

  function setColdPrefixReserve(height: number) {
    if (!trackRef || height === coldPrefixReserve) return;
    if (!coldPrefixReserve)
      trackStartPadding = Number.parseFloat(getComputedStyle(trackRef).paddingTop) || 0;
    coldPrefixReserve = height;
    if (height) trackRef.style.paddingTop = `${trackStartPadding + height}px`;
    else trackRef.style.removeProperty('padding-top');
  }

  function updateColdPrefixReserve(top: number, adjustment: number) {
    if (!containerRef || top >= lastObservedScrollTop || (!coldPrefixReserve && adjustment >= 0))
      return;
    // A cold overscan row can shrink more than the thumb moved. Keep the excess
    // in the track padding, already included in getVirtualContentOrigin. Leave
    // at least a quarter of each upward step for visible progress. Bound new
    // corrections to one viewport, but unwind a larger downward offset gradually.
    const step = lastObservedScrollTop - top;
    const remaining = coldPrefixReserve - Math.floor(step * 0.75);
    const corrected = Math.min(
      remaining - adjustment,
      Math.floor(top / 2),
      containerRef.clientHeight
    );
    setColdPrefixReserve(Math.max(0, Math.min(top, Math.max(remaining, corrected))));
  }

  // Leave the painted destination alone at pointerup. Convert any remaining
  // space back to normal list coordinates before the next independent input.
  function releaseColdPrefixReserve() {
    if (!coldPrefixReserve || pointerScrollOwnershipActive || !containerRef) return;
    const top = containerRef.scrollTop - coldPrefixReserve;
    setColdPrefixReserve(0);
    setPreservedScrollTop(top);
  }

  function flushScrollMounts(scrollDestination?: number) {
    // Collect the whole range before reading its geometry. Measuring one mount at a
    // time walks a scrollbar jump away from its native destination.
    batchingScrollMounts = true;
    try {
      flush();
    } finally {
      batchingScrollMounts = false;
    }
    if (mountedStickyPreviewCheckPending) {
      mountedStickyPreviewCheckPending = false;
      reconcileMountedStickyPreview();
    }
    flushPendingMountedRowMeasurements(scrollDestination);
  }

  function onScroll() {
    if (!containerRef) return;
    applyPendingScrollFloor();
    if (
      coldPrefixReserve &&
      !pointerScrollOwnershipActive &&
      containerRef.scrollTop <= coldPrefixReserve
    ) {
      releaseColdPrefixReserve();
    }
    releaseEmptyPointerScrollRange(true);
    const autoScrollEnabled = autoScroll();
    const now = performance.now();
    const top = clampEditScrollTop(containerRef.scrollTop);
    const currentViewportHeight = containerRef.clientHeight;
    const scrollDelta = top - lastObservedScrollTop;
    const userScrollInputActive =
      pointerScrollOwnershipActive ||
      now - lastWheelAt <= ACTIVE_WHEEL_WINDOW_MS ||
      now - lastScrollInputAt <= SCROLL_INPUT_WINDOW_MS ||
      now - lastUserOwnedScrollMovementAt <= USER_SCROLL_IDLE_MS;
    // Layout can acquire an anchor between a wheel/key event and its native movement.
    // Let the actual destination replace that pre-movement anchor.
    if (
      (nativeKeyScrollEpoch === directScrollInputEpoch ||
        now - lastWheelAt <= ACTIVE_WHEEL_WINDOW_MS) &&
      changedLayoutAnchorInputEpoch === directScrollInputEpoch &&
      untrack(changedLayoutAnchor) &&
      userScrollInputActive &&
      !suppressSyncScrollTop &&
      Math.abs(scrollDelta) > 0.5 &&
      // Range shrinkage can clamp the exact destination while the diff's deficit
      // reserve is mounting. A clamped scroll is not another wheel/key step.
      !isClampedLayoutDestination(top)
    ) {
      cancelDeferredLayoutAnchor(true, directScrollInputEpoch);
    }
    const inputAnchor = deferredLayoutInputAnchor;
    const movedLayoutAnchor: VisibleScrollAnchor | null =
      inputAnchor &&
      inputAnchor.inputEpoch === directScrollInputEpoch &&
      inputAnchor.sessionId === state.activeSessionId &&
      !suppressSyncScrollTop &&
      Math.abs(scrollDelta) > 0.5
        ? {
            ...inputAnchor.anchor,
            top: inputAnchor.anchor.top + inputAnchor.scrollTop - top,
            messageTop:
              inputAnchor.anchor.messageTop === undefined
                ? undefined
                : inputAnchor.anchor.messageTop + inputAnchor.scrollTop - top,
          }
        : null;
    if (movedLayoutAnchor) deferredLayoutInputAnchor = null;
    const layoutAnchorSettling =
      !!untrack(changedLayoutAnchor) && changedLayoutAnchorInputEpoch === directScrollInputEpoch;
    const mountedDetachedAnchor = (() => {
      if (layoutAnchorSettling) return null;
      if (suppressSyncScrollTop || Math.abs(scrollDelta) <= 0.5) return null;
      if (widthResizeActive || stickyNavigationOwnsScroll() || editingMessage()) return null;
      if (directMovementAnchor) {
        const movement = directMovementAnchor.scrollTop - top;
        const movedAnchor = {
          ...directMovementAnchor.anchor,
          top: directMovementAnchor.anchor.top + movement,
          messageTop:
            directMovementAnchor.anchor.messageTop !== undefined
              ? directMovementAnchor.anchor.messageTop + movement
              : undefined,
        };
        const anchor =
          refineTallRenderItemScrollAnchor(movedAnchor, WIDTH_RESIZE_ANCHOR_INSET_PX, {
            includeCompact: true,
          }) ?? movedAnchor;
        const anchorElement = getMountedScrollAnchorElement(anchor);
        const anchorRect = anchorElement?.getBoundingClientRect();
        const containerRect = containerRef!.getBoundingClientRect();
        // An earlier response can enter above a still-visible assistant anchor.
        // Keep deliberate user-card anchoring and defer prefix reads until needed.
        const anchorRowRect =
          scrollDelta < -0.5 && anchor.renderKey
            ? mountedMessageRows.get(anchor.messageId)?.getBoundingClientRect()
            : null;
        const anchorRowStillVisible =
          !!anchorRowRect &&
          anchorRowRect.bottom > containerRect.top &&
          anchorRowRect.top < containerRect.bottom;
        const metrics = anchorRowStillVisible && shouldVirtualize() ? virtualMetrics() : null;
        let index = metrics
          ? getFirstVisibleMessageIndexFromVirtualMetrics({
              metrics,
              scrollTop: getVirtualScrollTop(top),
            })
          : null;
        const anchorIndex = index === null ? undefined : messageIndexById().get(anchor.messageId);
        const revealedEarlierRow =
          index !== null && anchorIndex !== undefined && index < anchorIndex;
        if (
          revealedEarlierRow ||
          !anchorRect ||
          anchorRect.bottom <= containerRect.top ||
          anchorRect.top >= containerRect.bottom
        ) {
          if (!metrics && shouldVirtualize()) {
            index = getFirstVisibleMessageIndexFromVirtualMetrics({
              metrics: virtualMetrics(),
              scrollTop: getVirtualScrollTop(top),
            });
          }
          const replacement = refineTallRenderItemScrollAnchor(
            index === null
              ? captureVisibleScrollAnchor({ preferStableRenderItem: true })
              : capturePaintedVisibleScrollAnchorFromIndex(index),
            WIDTH_RESIZE_ANCHOR_INSET_PX,
            { includeCompact: true }
          );
          // Once the destination has painted, a pre-wheel prediction must not pin a
          // later row through width reflow while newly revealed content moves above it.
          if (replacement && revealedEarlierRow) pendingWheelResizeAnchor = null;
          directMovementAnchor = replacement ? { anchor: replacement, scrollTop: top } : null;
          return replacement;
        }
        directMovementAnchor = { anchor, scrollTop: top };
        return anchor;
      }
      const remembered = lastDetachedVisibleAnchor;
      const rememberedElement = remembered ? getMountedScrollAnchorElement(remembered) : null;
      const containerRect = containerRef!.getBoundingClientRect();
      if (remembered && rememberedElement) {
        const rect = rememberedElement.getBoundingClientRect();
        if (rect.bottom > containerRect.top && rect.top < containerRect.bottom) {
          const row = mountedMessageRows.get(remembered.messageId);
          return {
            ...remembered,
            top: rect.top - containerRect.top,
            messageTop:
              remembered.messageTop !== undefined && row
                ? row.getBoundingClientRect().top - containerRect.top
                : undefined,
          };
        }
      }
      return refineTallRenderItemScrollAnchor(captureMountedVisibleScrollAnchor());
    })();
    const distance = distanceFromBottom();
    const bottomTargetStable = Math.abs(bottomScrollTop() - lastAutoScrolledBottomScrollTop) <= 1;
    let historyAnchorSettling =
      historyAnchorSettleOwner?.sessionId === state.activeSessionId &&
      historyAnchorSettleOwner.generation === activeSessionGeneration &&
      historyAnchorSettleOwner.windowVersion ===
        getSessionMessageWindowStateVersion(historyAnchorSettleOwner.sessionId);
    let structuralAnchorSettling =
      pendingStructuralScrollAnchor?.sessionId === state.activeSessionId &&
      pendingStructuralScrollAnchor.ownershipEpoch === userScrollOwnershipEpoch;
    const actualScrollMovement = !suppressSyncScrollTop && Math.abs(scrollDelta) > 0.5;
    if (actualScrollMovement && scrollDelta < 0 && userScrollInputActive) {
      setActiveTurnNavigationTargetId(null);
    }
    if (actualScrollMovement && historyAnchorSettling && userScrollInputActive) {
      historyAnchorSettleOwner = null;
      historyAnchorSettling = false;
    }
    if (actualScrollMovement && structuralAnchorSettling && userScrollInputActive) {
      clearPendingStructuralScrollAnchor();
      structuralAnchorSettling = false;
    }
    // Layout-driven scroll events during history settling belong to the history anchor, not the
    // wheel gesture that originally reached the boundary. Structural reconciliation has the same
    // ownership until direct input supersedes it.
    if (
      actualScrollMovement &&
      !historyAnchorSettling &&
      !structuralAnchorSettling &&
      !layoutAnchorSettling
    ) {
      userScrollOwnershipEpoch += 1;
    }
    if (
      actualScrollMovement &&
      userScrollInputActive &&
      !historyAnchorSettling &&
      !structuralAnchorSettling
    ) {
      lastUserOwnedScrollMovementAt = now;
      releaseOffscreenBottomReserve();
    }
    // Reflow can clamp a followed destination before ResizeObserver runs. The prior
    // PageDown is still recent, but the clamp is not a new upward gesture.
    const clampedAtBottom =
      autoScrollEnabled &&
      scrollDelta < -0.5 &&
      lastObservedScrollInputEpoch === directScrollInputEpoch &&
      !pointerScrollOwnershipActive &&
      top >= containerRef.scrollHeight - currentViewportHeight - 1;
    const userScrolledUp =
      !clampedAtBottom &&
      !inlinePreviewOwnsBottom() &&
      (now - lastWheelUpAt <= 160 ||
        (scrollDelta < -0.5 &&
          (pointerScrollOwnershipActive || now - lastScrollInputAt <= SCROLL_INPUT_WINDOW_MS)));
    const confirmedManualUpwardMovement = scrollDelta < 0 && userScrolledUp;
    const upwardWheelMovement =
      confirmedManualUpwardMovement && now - lastWheelUpAt <= ACTIVE_WHEEL_WINDOW_MS;
    if (!autoScrollEnabled || now - lastWheelAt <= ACTIVE_WHEEL_WINDOW_MS || userScrolledUp) {
      lastUserScrollAt = now;
    }
    if (!suppressSyncScrollTop) {
      // Mount the whole range before reading its geometry, but apply corrections
      // within this scroll event, before remembering the user's destination.
      const scrollDestination =
        actualScrollMovement && userScrollInputActive ? containerRef.scrollTop : undefined;
      // Chromium can follow a thumb jump with a one-pixel rounding adjustment.
      if (nativeScrollbarActive && Math.abs(scrollDelta) > 1) {
        heldPrependHeadId = undefined;
        // The last step to the history boundary can be shorter than a viewport.
        // Keep the compact buffer through the prepend while this thumb owns it.
        const finishingAscent =
          fastThumbJump() && scrollDelta < 0 && top <= HISTORY_LOAD_THRESHOLD_PX;
        setFastThumbJump(
          finishingAscent || Math.abs(scrollDelta) > 2 * currentViewportHeight ? 'measure' : null
        );
      }
      setScrollTop(top);
      setViewportHeight(currentViewportHeight);
      flushScrollMounts(scrollDestination);
      if (fastThumbJump() === 'measure') {
        // Recompute from actual heights before saving an anchor or allowing a paint.
        // Even a very long Markdown source may render as a single short line.
        setFastThumbJump('held');
        flushScrollMounts();
        // A batch of short rows can expose another provisional suffix. Measure
        // those rows together instead of letting each mount force its own layout.
        const lastCoreId = messageIds()[visibleRange().coreEnd - 1];
        if (lastCoreId && !mountedMessageRows.has(lastCoreId)) flushScrollMounts();
      }
    }
    scheduleStickyPreviewViewportState(top, currentViewportHeight);
    const pendingStickyHandoff = upwardStickyHandoff;
    const pendingStickySource = pendingStickyHandoff
      ? getStickyUserMessageSourceElement(pendingStickyHandoff.messageId)
      : null;
    if (
      pendingStickyHandoff &&
      pendingStickySource &&
      !pendingStickyHandoff.acceptsBoundaryEntry &&
      pendingStickySource.getBoundingClientRect().bottom <= containerRef.getBoundingClientRect().top
    ) {
      clearUpwardStickyHandoff();
      setStickyUserMessagePreview(pendingStickyHandoff.preview);
      previousStickyPreviewId = pendingStickyHandoff.preview.id;
    }
    const currentStickyPreview = untrack(stickyUserMessagePreview);
    const currentStickySource = currentStickyPreview
      ? getStickyUserMessageSourceElement(currentStickyPreview.id)
      : null;
    // Do not wait for the coalesced sticky pass when a slow scroll reveals the source card.
    if (
      confirmedManualUpwardMovement &&
      currentStickyPreview &&
      currentStickySource &&
      (currentStickySource.getBoundingClientRect().bottom >
        containerRef.getBoundingClientRect().top ||
        ((!pendingStickyHandoff || pendingStickyHandoff.acceptsBoundaryEntry) &&
          currentStickySource.getBoundingClientRect().bottom >=
            containerRef.getBoundingClientRect().top))
    ) {
      beginUpwardStickyHandoff(currentStickyPreview, true);
      if (shouldDeferStickyDuringUpwardHandoff()) scheduleUpwardStickyHandoffRelease();
      previousStickyPreviewId = currentStickyPreview.id;
    } else if (
      actualScrollMovement &&
      scrollDelta > 0.5 &&
      currentStickyPreview &&
      !shouldDeferStickyDuringUpwardHandoff() &&
      shouldHideStickyUserMessagePreviewImmediately(currentStickyPreview)
    ) {
      setStickyUserMessagePreview(null);
      previousStickyPreviewId = currentStickyPreview.id;
    }
    const activeSessionId = state.activeSessionId;
    const pendingHistoryAnchor = activeSessionId
      ? pendingOlderHistoryAnchors.get(activeSessionId)
      : undefined;
    if (
      activeSessionId &&
      pendingHistoryAnchor &&
      !pendingHistoryAnchor.invalidated &&
      !suppressSyncScrollTop &&
      pendingHistoryAnchor.ownershipEpoch !== userScrollOwnershipEpoch
    ) {
      refreshPendingHistoryAnchor({ sessionId: activeSessionId });
    }
    if (userScrolledUp && distance > REATTACH_THRESHOLD_PX) {
      lastWheelUpAt = Number.NEGATIVE_INFINITY;
      lastScrollInputAt = Number.NEGATIVE_INFINITY;
    }
    // Resize corrections can look like downward movement after an upward wheel.
    const shouldReattachToBottom =
      !layoutAnchorSettling &&
      !stickyNavigationOwnsScroll() &&
      !editingMessage() &&
      !autoScrollEnabled &&
      !userScrolledUp &&
      distance <= REATTACH_THRESHOLD_PX &&
      scrollDelta > 1;
    const decision = resolveAutoScrollOnUserScroll({
      top,
      distanceFromBottom: distance,
      nearBottom:
        distance < AUTO_SCROLL_THRESHOLD_PX && (autoScrollEnabled || shouldReattachToBottom),
      autoScroll: autoScroll(),
      userScrolledUp,
      bottomTargetStable,
      followModeLocked,
      expectedScrollTop,
      lastObservedScrollTop,
      ignoreScrollUntil,
      now,
      autoScrollThresholdPx: AUTO_SCROLL_THRESHOLD_PX,
    });
    if (decision.shouldCancelPendingScroll) {
      pendingScrollToBottomRequest = false;
      pinnedToBottom = false;
    } else if (
      distance < AUTO_SCROLL_THRESHOLD_PX &&
      (autoScrollEnabled || shouldReattachToBottom)
    ) {
      pinnedToBottom = true;
    }
    // A forced layout before the frame can clamp the reader and dispatch this event before the
    // resize observer sees the growth. Upward movement without new input that lands exactly on
    // the maximum is that clamp; remember the reader's position for the observer pass.
    layoutClampedScroll =
      !suppressSyncScrollTop &&
      scrollDelta < -0.5 &&
      lastObservedScrollInputEpoch === directScrollInputEpoch &&
      !pointerScrollOwnershipActive &&
      currentViewportHeight > lastContainerClientHeight &&
      top >= containerRef.scrollHeight - containerRef.clientHeight - 1
        ? { from: lastObservedScrollTop, to: top, at: now, inputEpoch: directScrollInputEpoch }
        : null;
    lastObservedScrollTop = decision.nextLastObservedScrollTop;
    lastObservedScrollInputEpoch = directScrollInputEpoch;
    expectedScrollTop = decision.nextExpectedScrollTop;
    ignoreScrollUntil = decision.nextIgnoreScrollUntil;
    followModeLocked = decision.nextFollowModeLocked;
    if (confirmedManualUpwardMovement) resumeAutoScrollAfterDiffFocus = false;
    if (decision.shouldCancelPendingScroll) cancelPendingScroll();
    if (decision.nextAutoScroll !== null) setAutoScroll(decision.nextAutoScroll);
    if (shouldReattachToBottom) {
      const sessionId = state.activeSessionId;
      const inputEpoch = directScrollInputEpoch;
      // Virtual tail reconciliation can briefly clamp a destination the user already reached.
      reattachedBottom = sessionId && distance <= 1 ? { sessionId, inputEpoch, top } : null;
      setAutoScroll(true);
      queueMicrotask(() => {
        if (
          (sessionId && state.activeSessionId !== sessionId) ||
          directScrollInputEpoch !== inputEpoch ||
          !autoScroll()
        )
          return;
        // End can remount previews measured at a different width. Their eventual
        // reflow belongs to this bottom destination, not to new streamed content.
        if (reattachedBottom && pendingInlineDiffLoads.size > 0) startInlinePreviewBottomFollow();
        performScroll({ force: true, immediate: true });
        if (sessionId) startFollowLoop(sessionId);
      });
    }
    if (
      autoScroll() &&
      pinnedToBottom &&
      (distance <= 1 || (actualScrollMovement && scrollDelta > 0.5 && userScrollInputActive)) &&
      activityExitBottomTarget === null &&
      !pointerScrollOwnershipActive &&
      !editingMessage() &&
      !diffFocusPauseActive
    ) {
      // Protect the remaining exit height at a newer downward destination, including one
      // inside the reserved range rather than at its bottom. A held scrollbar
      // already owns scrolling; layout-driven bottom events must not reclaim its exit anchor.
      reserveCollapsedActivityTraySpace(exitingActivityPartKeys(), true);
    }
    if (!autoScroll() && !widthResizeActive && !stickyNavigationOwnsScroll() && !editingMessage()) {
      // Scroll compensation used rounded heights. Capture the destination with those same
      // row boxes so a later patch cannot restore a fractional offset from before paint.
      alignRowsBeforeScrollDestination();
      if (mountedDetachedAnchor) {
        rememberDetachedVisibleAnchor(
          replaceClippedRequestWidthResizeAnchor(mountedDetachedAnchor)
        );
      } else if (
        !lastDetachedVisibleAnchor ||
        !getMountedScrollAnchorElement(lastDetachedVisibleAnchor)
      ) {
        rememberDetachedVisibleAnchor(captureDetachedVisibleScrollAnchor(top));
      }
      scheduleDetachedVisibleAnchorRefresh();
      if (
        (pendingInlineDiffLoads.size > 0 || movedLayoutAnchor) &&
        actualScrollMovement &&
        userScrollInputActive &&
        !layoutAnchorSettling &&
        !historyAnchorSettling &&
        !structuralAnchorSettling &&
        !pointerScrollOwnershipActive &&
        !diffFocusPauseActive &&
        !pendingExpansionScrollAnchor
      ) {
        let anchor = movedLayoutAnchor;
        if (anchor) {
          // Reconcile unpresented partial growth against the user's actual movement
          // before deciding whether that gesture exposed an earlier paragraph.
          restoreVisibleScrollAnchor(anchor, {
            useMessageOffsetFallback: true,
            reserveBottomOverflow: true,
          });
          const element = getMountedScrollAnchorElement(anchor);
          const targetTop =
            element?.dataset.msgId === anchor.messageId
              ? (anchor.messageTop ?? anchor.top)
              : anchor.top;
          // A bottom reserve may still be mounting. Do not recapture until the
          // saved destination is reachable and its partial growth is corrected.
          if (
            element &&
            Math.abs(
              element.getBoundingClientRect().top -
                containerRef.getBoundingClientRect().top -
                targetTop
            ) <= 0.5
          ) {
            anchor = captureExactPaintedVisibleScrollAnchor(0, false, true) ?? anchor;
          }
        } else {
          anchor = captureExactPaintedVisibleScrollAnchor(0, false, true);
        }
        if (anchor) {
          if (movedLayoutAnchor) {
            directMovementAnchor = { anchor, scrollTop: containerRef.scrollTop };
            pendingWheelResizeAnchor = null;
            rememberDetachedVisibleAnchor(anchor);
          }
          // The input cancelled the old view-change owner. Preserve its actual
          // new painted destination through the still-pending detail arrivals.
          settleChangedLayoutAnchor(
            anchor,
            state.activeSessionId,
            userScrollOwnershipEpoch,
            directScrollInputEpoch,
            true
          );
        }
      }
    }
    // Start a wheel prepend while the reader still has content to scroll through.
    // Leave room for the normal overscan and the distance covered during the
    // request. Thumb jumps must keep their numeric destination at the boundary.
    const approachingHistory =
      upwardWheelMovement &&
      actualScrollMovement &&
      !pointerScrollOwnershipActive &&
      top <= 3 * currentViewportHeight &&
      !historyLoadFailed();
    if (
      (top <= HISTORY_LOAD_THRESHOLD_PX || approachingHistory) &&
      showTruncatedHistoryBanner() &&
      !stickyNavigationOwnsScroll() &&
      (!autoScrollEnabled || decision.nextAutoScroll === false)
    ) {
      void handleLoadOlderHistory();
    }
  }

  function onWheel(event: WheelEvent) {
    if (event.ctrlKey) return;
    if (stickyNavigationOwnsScroll()) cancelStickyNavigation();
    // A purely horizontal gesture cannot move the transcript's vertical scroll position.
    if (event.deltaY === 0) return;
    if (nestedScrollerWillConsumeWheel(event)) return;
    releaseColdPrefixReserve();
    if (widthResizeActive) {
      publishPendingWidthMeasurements({ preserveVisibleAnchor: false });
      widthResizeAnchor = null;
      finishWidthResizeNow();
    }
    pendingExpansionScrollAnchor = null;
    directMovementAnchor = null;
    pendingWheelResizeAnchor = null;
    // The container viewport rect cannot change while this handler runs, so read it at most
    // once instead of forcing layout again for the sticky handoff check below.
    let wheelContainerRect: DOMRect | null = null;
    const getWheelContainerRect = () => {
      wheelContainerRect ??= containerRef!.getBoundingClientRect();
      return wheelContainerRect;
    };
    if (containerRef && !editingMessage()) {
      const metrics = shouldVirtualize() ? virtualMetrics() : null;
      const index = metrics
        ? getFirstVisibleMessageIndexFromVirtualMetrics({
            metrics,
            scrollTop: getVirtualScrollTop(containerRef.scrollTop),
          })
        : null;
      const anchor =
        captureVisibleUserMessageScrollAnchor() ??
        refineTallRenderItemScrollAnchor(
          index === null ? null : capturePaintedVisibleScrollAnchorFromIndex(index),
          WIDTH_RESIZE_ANCHOR_INSET_PX,
          { includeCompact: true }
        );
      if (anchor) {
        directMovementAnchor = {
          anchor,
          scrollTop: containerRef.scrollTop,
        };
        rememberDetachedVisibleAnchor(anchor);
      }
    }
    clearActivityExitReserve();
    historyAnchorSettleOwner = null;
    const deltaY = getWheelDeltaPixels(event);
    if (containerRef && directMovementAnchor) {
      const targetScrollTop = Math.min(
        Math.max(0, containerRef.scrollHeight - containerRef.clientHeight),
        Math.max(0, containerRef.scrollTop + deltaY)
      );
      const movement = targetScrollTop - containerRef.scrollTop;
      const predictedAnchor = {
        ...directMovementAnchor.anchor,
        top: directMovementAnchor.anchor.top - movement,
        messageTop:
          directMovementAnchor.anchor.messageTop !== undefined
            ? directMovementAnchor.anchor.messageTop - movement
            : undefined,
      };
      pendingWheelResizeAnchor =
        Math.abs(movement) > 1.5
          ? {
              anchor:
                (directMovementAnchor.anchor.element?.classList.contains('user-message-card') &&
                (predictedAnchor.messageTop ?? predictedAnchor.top) < 0
                  ? captureWidthResizeVisibleScrollAnchor(movement, true)
                  : null) ?? predictedAnchor,
              scrollTop: targetScrollTop,
            }
          : null;
    }
    if (containerRef && deltaY < -0.5) {
      const currentStickyPreview = untrack(stickyUserMessagePreview);
      const currentStickySource = currentStickyPreview
        ? getStickyUserMessageSourceElement(currentStickyPreview.id)
        : null;
      const currentStickySourceRect = currentStickySource?.getBoundingClientRect();
      if (
        currentStickyPreview &&
        currentStickySource &&
        currentStickySourceRect &&
        (currentStickySourceRect.bottom - deltaY > getWheelContainerRect().top ||
          (Math.abs(deltaY) < 1 &&
            currentStickySourceRect.bottom - deltaY >= getWheelContainerRect().top - 0.5))
      ) {
        beginUpwardStickyHandoff(currentStickyPreview, false, Math.abs(deltaY) < 1);
        previousStickyPreviewId = currentStickyPreview.id;
        const handoff = upwardStickyHandoff;
        const stickyOverlayRect = containerRef
          .querySelector<HTMLElement>('.latest-user-message-sticky-overlay')
          ?.getBoundingClientRect();
        const firstPromptWillReachTop =
          currentStickyPreview.index === 0 &&
          currentStickySourceRect.top - deltaY >= getWheelContainerRect().top;
        if (
          handoff &&
          (firstPromptWillReachTop ||
            (stickyOverlayRect &&
              currentStickySourceRect.bottom - deltaY > stickyOverlayRect.bottom))
        ) {
          clearUpwardStickyHandoff();
          setStickyUserMessagePreview(null);
        }
      }
    }
    if (containerRef && deltaY > 0.5) {
      if (upwardStickyHandoff?.sourceEntered) {
        upwardStickyHandoff.lastInputAt = performance.now();
        scheduleUpwardStickyHandoffRelease();
      } else {
        clearUpwardStickyHandoff();
      }
      const top = containerRef.scrollTop;
      const maxScrollTop = getEditMaxScrollTop(top);
      if (maxScrollTop !== null && top + deltaY >= maxScrollTop - 1) {
        containerRef.scrollTop = maxScrollTop;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      // At the physical bottom there is no scroll event to reattach a disclosure-paused follow.
      // Treat the downward wheel as an explicit request, without interrupting an active follow.
      if (distanceFromBottom() <= 1) {
        if (!autoScroll() && !editingMessage() && !diffFocusPauseActive) {
          requestMessageListScrollToBottom();
        }
        return;
      }
    }
    lastWheelAt = performance.now();
    directScrollInputEpoch += 1;
    cancelDeferredLayoutAnchor(true);
    virtualPlaceholderReleaseBlockedUntil = lastWheelAt + USER_SCROLL_IDLE_MS;
    if (deltaY > 0.5) lastWheelUpAt = Number.NEGATIVE_INFINITY;
    if (initialScrollRafId) {
      cancelAnimationFrame(initialScrollRafId);
      initialScrollRafId = 0;
      activeFollowLoopSessionId = null;
    }
    // Subpixel trackpad input must release follow before native movement is rounded
    // or a streamed update queues another bottom correction.
    if (deltaY < 0) {
      lastWheelUpAt = lastWheelAt;
      // Diff focus has already paused follow; wheel intent must cancel its deferred resume too.
      resumeAutoScrollAfterDiffFocus = false;
      if (upwardStickyHandoff) {
        upwardStickyHandoff.lastInputAt = lastWheelAt;
        scheduleUpwardStickyHandoffRelease();
      }
      if (followRequested || pinnedToBottom || followModeLocked) {
        // Commit the first upward step with the ownership handoff. Chromium can otherwise
        // add an already-submitted follow write to the native wheel destination afterward.
        const applyWheelMovement = !wheelListenerPassive && event.cancelable && !!containerRef;
        if (applyWheelMovement) event.preventDefault();
        disengageBottomFollow();
        if (applyWheelMovement && containerRef) {
          containerRef.scrollTop = Math.max(0, containerRef.scrollTop + deltaY);
        }
      }
      if (
        containerRef &&
        containerRef.scrollTop <= HISTORY_LOAD_THRESHOLD_PX &&
        showTruncatedHistoryBanner() &&
        !stickyNavigationOwnsScroll()
      ) {
        void handleLoadOlderHistory();
      }
    }
  }

  function getWheelDeltaPixels(event: WheelEvent) {
    let deltaY = event.deltaY;
    if (event.deltaMode === 1) {
      const styles = containerRef ? getComputedStyle(containerRef) : null;
      deltaY *=
        Number.parseFloat(styles?.lineHeight || '') ||
        (Number.parseFloat(styles?.fontSize || '') || 13) * 1.35;
    } else if (event.deltaMode === 2) {
      deltaY *= containerRef?.clientHeight || 0;
    }
    return deltaY;
  }

  function getHorizontalWheelDeltaPixels(event: WheelEvent) {
    let deltaX = event.deltaX;
    if (event.deltaMode === 1) {
      const styles = containerRef ? getComputedStyle(containerRef) : null;
      deltaX *=
        Number.parseFloat(styles?.lineHeight || '') ||
        (Number.parseFloat(styles?.fontSize || '') || 13) * 1.35;
    } else if (event.deltaMode === 2) {
      deltaX *= containerRef?.clientWidth || 0;
    }
    return deltaX;
  }

  function nestedScrollerWillConsumeWheel(event: WheelEvent) {
    return nestedScrollerWillConsumeMovement(
      event.target,
      getWheelDeltaPixels(event),
      getHorizontalWheelDeltaPixels(event)
    );
  }

  function nestedScrollerWillConsumeMovement(
    target: EventTarget | null,
    deltaY: number,
    deltaX: number
  ) {
    if (!containerRef || !(target instanceof Element)) return false;
    for (let element: Element | null = target; element && element !== containerRef;) {
      // Most ancestors cannot scroll at all. Checking overflowing geometry first keeps
      // getComputedStyle - which forces a style recalculation - off the wheel hot path.
      if (element instanceof HTMLElement && element.scrollHeight > element.clientHeight + 1) {
        const styles = getComputedStyle(element);
        const overflowY = styles.overflowY;
        const scrollable = overflowY === 'auto' || overflowY === 'scroll';
        if (
          scrollable &&
          (styles.overscrollBehaviorY === 'contain' ||
            styles.overscrollBehaviorY === 'none' ||
            (deltaY < 0 && element.scrollTop > 0) ||
            (deltaY > 0 && element.scrollTop + element.clientHeight < element.scrollHeight - 1))
        ) {
          return true;
        }
      }
      if (
        element instanceof HTMLElement &&
        Math.abs(deltaX) >= Math.abs(deltaY) &&
        Math.abs(deltaX) > 0.5 &&
        element.scrollWidth > element.clientWidth + 1
      ) {
        const styles = getComputedStyle(element);
        const overflowX = styles.overflowX;
        const scrollable = overflowX === 'auto' || overflowX === 'scroll';
        const canMoveHorizontally =
          (deltaX < 0 && element.scrollLeft > 0) ||
          (deltaX > 0 && element.scrollLeft + element.clientWidth < element.scrollWidth - 1);
        if (scrollable && (Math.abs(deltaY) <= 0.5 || canMoveHorizontally)) return true;
      }
      element = element.parentElement;
    }
    return false;
  }

  function isTranscriptScrollKey(event: KeyboardEvent) {
    if (event.defaultPrevented) return false;
    const target = event.target;
    if (!containerRef || !(target instanceof Element) || !containerRef.contains(target))
      return false;
    if (
      target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')
    ) {
      return false;
    }
    // Space activates interactive controls instead of scrolling the list; arming scroll
    // ownership for it would misattribute later programmatic scrolls to user input.
    if (
      event.key === ' ' &&
      target !== containerRef &&
      target.closest('button, a, label, summary, [role="button"], [role="tab"], [role="option"]')
    ) {
      return false;
    }
    if (
      event.key !== 'ArrowUp' &&
      event.key !== 'ArrowDown' &&
      event.key !== 'PageUp' &&
      event.key !== 'PageDown' &&
      event.key !== 'Home' &&
      event.key !== 'End' &&
      event.key !== ' '
    ) {
      return false;
    }
    return true;
  }

  function handleKeyDownCapture(event: KeyboardEvent) {
    if (!isTranscriptScrollKey(event)) return;
    releaseColdPrefixReserve();
    if (window.innerWidth !== lastHostViewportWidth || widthResizeActive) {
      // Host reflow can precede its resize notification. Align mounted rows before
      // the key establishes a destination, not in a later frame that reverses it.
      measureVisibleItems();
    }
    alignRowsBeforeScrollDestination();
  }

  function handleKeyDown(event: KeyboardEvent) {
    if (!isTranscriptScrollKey(event) || !containerRef) return;
    const target = event.target;
    pendingExpansionScrollAnchor = null;
    historyAnchorSettleOwner = null;
    if (stickyNavigationOwnsScroll()) cancelStickyNavigation();
    // Keyboard movement must release an old exit target without collapsing its reserved range.
    preserveActivityExitReserve();
    clearActivityExitSummaryAnchor();
    pendingWheelResizeAnchor = null;
    if (widthResizeActive) {
      publishPendingWidthMeasurements({ preserveVisibleAnchor: false });
      widthResizeAnchor = null;
      finishWidthResizeNow();
    }
    // Chromium can coalesce PageUp and PageDown into one scroll event. Measure
    // the second key from the first destination so returning to bottom reattaches.
    if (target === containerRef && keydownDestinationRafId) {
      lastObservedScrollTop = containerRef.scrollTop;
      lastObservedScrollInputEpoch = directScrollInputEpoch;
    }
    lastScrollInputAt = performance.now();
    directScrollInputEpoch += 1;
    nativeKeyScrollEpoch =
      target !== containerRef && pendingInlineDiffLoads.size > 0 ? directScrollInputEpoch : -1;
    cancelDeferredLayoutAnchor(true);
    virtualPlaceholderReleaseBlockedUntil = lastScrollInputAt + USER_SCROLL_IDLE_MS;
    const metrics = shouldVirtualize() ? virtualMetrics() : null;
    const index = metrics
      ? getFirstVisibleMessageIndexFromVirtualMetrics({
          metrics,
          scrollTop: getVirtualScrollTop(containerRef.scrollTop),
        })
      : null;
    const inputAnchor = refineTallRenderItemScrollAnchor(
      index === null ? null : capturePaintedVisibleScrollAnchorFromIndex(index)
    );
    directMovementAnchor = inputAnchor
      ? {
          anchor: inputAnchor,
          scrollTop: containerRef.scrollTop,
        }
      : null;
    if (target === containerRef) {
      const pageSize = containerRef.clientHeight;
      const maximumScrollTop = Math.max(0, containerRef.scrollHeight - pageSize);
      let nextScrollTop = containerRef.scrollTop;
      if (event.key === 'ArrowUp') nextScrollTop -= 40;
      else if (event.key === 'ArrowDown') nextScrollTop += 40;
      else if (event.key === 'PageUp' || (event.key === ' ' && event.shiftKey)) {
        nextScrollTop -= pageSize;
      } else if (event.key === 'PageDown' || event.key === ' ') {
        nextScrollTop += pageSize;
      } else if (event.key === 'Home') nextScrollTop = 0;
      else if (event.key === 'End') nextScrollTop = maximumScrollTop;
      event.preventDefault();
      const resolvedScrollTop = Math.min(maximumScrollTop, Math.max(0, nextScrollTop));
      const movedDown = resolvedScrollTop > containerRef.scrollTop + 0.5;
      if (resolvedScrollTop < containerRef.scrollTop - 0.5) {
        disengageBottomFollow();
        resumeAutoScrollAfterDiffFocus = false;
      }
      containerRef.scrollTop = resolvedScrollTop;
      // Reserve before the next animation frame can shrink the range under this destination.
      if (movedDown) reserveCollapsedActivityTraySpace(exitingActivityPartKeys(), true);
      directMovementAnchor = null;
      // Host resize can arrive before the destination frame. It must restore the
      // keyboard destination, not the detached anchor from before this movement.
      rememberDetachedVisibleAnchor(captureWidthResizeVisibleScrollAnchor());
      const sessionId = state.activeSessionId;
      if (keydownDestinationRafId) cancelAnimationFrame(keydownDestinationRafId);
      keydownDestinationRafId = requestAnimationFrame(() => {
        keydownDestinationRafId = 0;
        if (disposed || !containerRef || state.activeSessionId !== sessionId) return;
        // Keep the same exact painted-anchor policy after the destination mounts.
        // A clipped prompt above it can wrap without moving the visible response.
        const anchor = captureWidthResizeVisibleScrollAnchor();
        if (!anchor) return;
        directMovementAnchor = {
          anchor,
          scrollTop: containerRef.scrollTop,
        };
        rememberDetachedVisibleAnchor(anchor);
      });
    }
  }

  function cancelStickyNavigation() {
    const jump = activeStickyJump;
    if (jump?.loadingOwner) {
      setLoadingOlderHistory(jump.sessionId, false, jump.loadingOwner);
      delete jump.loadingOwner;
    }
    deferredScrollToBottomRequestKey = null;
    stickyJumpSettleEpoch += 1;
    pendingWheelResizeAnchor = null;
    setStickyNavigationInProgress(false);
    pendingTurnNavigationAnimationMessageId = null;
    setActiveTurnNavigationTargetId(null);
    setPendingStickyJump(null);
    setSearchNavigationTargetId(null);
  }

  function handlePointerDown(event: PointerEvent) {
    const pointerTarget = event.target;
    if (
      pointerTarget instanceof Element &&
      (pointerTarget.closest('.user-message-card') ||
        (searchNavigationTargetId() &&
          pointerTarget.closest('[data-msg-id]')?.getAttribute('data-msg-id') ===
            searchNavigationTargetId()))
    ) {
      cancelStickyNavigation();
    }
    if (
      !containerRef ||
      event.button !== 0 ||
      event.isPrimary === false ||
      containerRef.scrollHeight <= containerRef.clientHeight
    ) {
      return;
    }
    pendingExpansionScrollAnchor = null;
    directMovementAnchor = null;
    pendingWheelResizeAnchor = null;
    if (event.pointerType !== 'touch') {
      if (event.target !== containerRef) return;

      const rect = containerRef.getBoundingClientRect();
      const layoutWidth = containerRef.offsetWidth;
      if (layoutWidth <= 0 || rect.width <= 0) return;

      const scale = rect.width / layoutWidth;
      const scrollbarInset = Math.max(0, layoutWidth - containerRef.clientWidth);
      const gutterWidth = Math.min(
        rect.width,
        (scrollbarInset || OVERLAY_SCROLLBAR_HIT_WIDTH_PX) * scale
      );
      const inScrollbarGutter =
        getComputedStyle(containerRef).direction === 'rtl'
          ? event.clientX >= rect.left && event.clientX <= rect.left + gutterWidth
          : event.clientX >= rect.right - gutterWidth && event.clientX <= rect.right;
      if (!inScrollbarGutter) return;
    } else {
      releaseColdPrefixReserve();
    }
    if (widthResizeActive) {
      publishPendingWidthMeasurements({ preserveVisibleAnchor: false });
      widthResizeAnchor = null;
      finishWidthResizeNow();
    }
    if (stickyNavigationOwnsScroll()) cancelStickyNavigation();
    historyAnchorSettleOwner = null;
    // Release the collapse owner without shrinking the scrollbar range under the grabbed thumb.
    preserveActivityExitReserve();
    clearActivityExitSummaryAnchor();
    if (activityCollapseSettleRafId) cancelAnimationFrame(activityCollapseSettleRafId);
    activityCollapseSettleRafId = 0;
    pointerScrollOwnershipActive = true;
    nativeScrollbarActive = event.pointerType !== 'touch';
    holdScrollFloor();
    pointerScrollRange = bottomScrollTop();
    containerRef.dataset.pointerScrollOwned = '';
    // Browser anchoring can otherwise adjust a detached, non-virtualized list
    // while the native thumb is held, then the next pointer move restores the
    // thumb's position. Let the pointer alone own scrolling until release.
    containerRef.style.overflowAnchor = 'none';
    // The measured append animation writes directly, bypassing performScroll's pointer guard.
    cancelAppendScrollTransition();
    // Touch contact alone is not vertical movement. handleTouchMove records that input.
    if (event.pointerType !== 'touch') lastScrollInputAt = performance.now();
    directScrollInputEpoch += 1;
    // A second finger-down can stop a fling before the first reverse touchmove.
    // Keep the previous rows available across that handoff.
    if (event.pointerType === 'touch') touchScrollEpoch = directScrollInputEpoch;
    cancelDeferredLayoutAnchor();
    virtualPlaceholderReleaseBlockedUntil = lastScrollInputAt + USER_SCROLL_IDLE_MS;
  }

  function handleTouchStart(event: TouchEvent) {
    if (!pointerScrollOwnershipActive || event.touches.length !== 1) return;
    const touch = event.touches[0];
    const target = event.target;
    if (!touch || !target) return;
    // Touch events stay on the starting element. If a row or sticky preview unmounts
    // mid-pan, even touchend no longer bubbles to the list or document.
    scrollTouch?.listeners.abort();
    const listeners = new AbortController();
    scrollTouch = { identifier: touch.identifier, x: touch.clientX, y: touch.clientY, listeners };
    const options = { passive: true, signal: listeners.signal };
    target.addEventListener('touchmove', handleTouchMove, options);
    target.addEventListener('touchend', handleTouchEnd, options);
    target.addEventListener('touchcancel', handleTouchEnd, options);
  }

  function handleTouchMove(event: Event) {
    if (!scrollTouch || !(event instanceof TouchEvent) || event.touches.length !== 1) return;
    const touch = event.touches[0];
    if (!touch || touch.identifier !== scrollTouch.identifier) return;
    const deltaX = scrollTouch.x - touch.clientX;
    const deltaY = scrollTouch.y - touch.clientY;
    scrollTouch.x = touch.clientX;
    scrollTouch.y = touch.clientY;
    if (
      Math.abs(deltaY) <= Math.abs(deltaX) ||
      nestedScrollerWillConsumeMovement(event.target, deltaY, deltaX)
    )
      return;
    lastScrollInputAt = performance.now();
    directScrollInputEpoch += 1;
    touchScrollEpoch = directScrollInputEpoch;
    cancelDeferredLayoutAnchor();
    virtualPlaceholderReleaseBlockedUntil = lastScrollInputAt + USER_SCROLL_IDLE_MS;
    // Release follow before the browser delivers movement, including after pointercancel
    // hands the gesture to native scrolling. Momentum must remain detached after touchend.
    if (deltaY < 0) {
      resumeAutoScrollAfterDiffFocus = false;
      disengageBottomFollow();
    }
  }

  function handleTouchEnd(event: Event) {
    if (!scrollTouch || !(event instanceof TouchEvent)) return;
    for (const touch of Array.from(event.touches)) {
      if (touch.identifier === scrollTouch.identifier) return;
    }
    scrollTouch.listeners.abort();
    scrollTouch = null;
    releasePointerScrollOwnership();
  }

  function releasePointerScrollOwnership(event?: PointerEvent) {
    // A wheel destination can arrive between pointerdown and click. Keep the
    // pressed button mounted until the browser has dispatched (or cancelled) the click.
    const press = jumpToLatestPress();
    if (press && event?.pointerId === press.pointerId) {
      requestAnimationFrame(() => {
        if (!disposed && jumpToLatestPress() === press) setJumpToLatestPress(null);
      });
    }
    // Native panning cancels the pointer, not the touch. Keep the gesture's range
    // and scroll ownership until touchend/touchcancel, even during a long swipe.
    if (event?.pointerType === 'touch' && scrollTouch) return;
    const ownedScroll = pointerScrollOwnershipActive;
    if (heldPreviewRows.size) releaseHeldPreviewRows();
    releaseEmptyPointerScrollRange();
    // One physical thumb pixel can span many content pixels. Include releases
    // that already reattached follow just short of the exact endpoint.
    const normalizeBottom =
      nativeScrollbarActive &&
      coldPrefixReserve &&
      containerRef &&
      ((autoScroll() && pinnedToBottom) || getDistanceFromBottom(containerRef) <= 1);
    releaseScrollFloor();
    pointerScrollOwnershipActive = false;
    nativeScrollbarActive = false;
    heldPrependHeadId = undefined;
    const restoreOverscan = fastThumbJump() !== null;
    const thumbAnchor =
      restoreOverscan && !autoScroll() ? captureMountedVisibleScrollAnchor() : null;
    setFastThumbJump(null);
    pointerScrollRange = 0;
    containerRef?.style.removeProperty('overflow-anchor');
    if (containerRef) delete containerRef.dataset.pointerScrollOwned;
    // Restoring cold overscan can change the prefix above the painted row. Apply
    // one correction after the thumb releases, rather than one per newly mounted row.
    if (restoreOverscan) {
      flushScrollMounts(containerRef?.scrollTop);
      if (thumbAnchor) {
        alignRowsBeforeScrollDestination();
        restoreVisibleScrollAnchor(thumbAnchor, { useMessageOffsetFallback: true });
      }
    }
    // Retire the translated origin before another grab can inherit it. The
    // same offset comes off scrollTop, including when growth was clipped.
    if (normalizeBottom && containerRef) {
      releaseColdPrefixReserve();
      if (untrack(appendBottomReserve) > 0.5) appendBottomReserveTarget = containerRef.scrollTop;
    }
    // Scroll events deliberately retain the whole range while the thumb is held. Release its
    // offscreen reserve now: pointerup need not produce another scroll or resize event, and a
    // subsequent drag would otherwise grab that stale range and land below every message.
    if (ownedScroll) releaseOffscreenBottomReserve();
    // Follow writes were blocked while the thumb owned a range that cold measurements
    // may have shortened. A later append must not reserve the obsolete follow target.
    if (ownedScroll && containerRef && autoScroll() && pinnedToBottom) {
      lastAutoScrolledBottomScrollTop = containerRef.scrollTop;
      lastAutoScrolledTrackHeight = trackRef?.getBoundingClientRect().height ?? lastTrackHeight;
    }
  }

  function handleFocusIn(event: FocusEvent) {
    const target = event.target;
    if (!(target instanceof Element) || !target.closest('.diff-view-lines')) return;

    if (!diffFocusPauseActive) {
      resumeAutoScrollAfterDiffFocus = autoScroll() || followModeLocked || pinnedToBottom;
    }
    diffFocusPauseActive = true;
    pendingExpansionScrollAnchor = null;
    disengageBottomFollow();
  }

  function handleFocusOut(event: FocusEvent) {
    const target = event.target;
    if (!(target instanceof Element) || !target.closest('.diff-view-lines')) return;

    const sessionId = state.activeSessionId;
    const inputEpoch = directScrollInputEpoch;
    if (diffFocusResumeRafId) cancelAnimationFrame(diffFocusResumeRafId);
    // Native blur can occur in a wheel's capture phase, before the list sees that input.
    // Wait until the event finishes propagating before deciding whether to resume follow.
    diffFocusResumeRafId = requestAnimationFrame(() => {
      diffFocusResumeRafId = 0;
      if (disposed || state.activeSessionId !== sessionId) return;
      const activeElement = document.activeElement;
      if (
        containerRef &&
        activeElement instanceof Element &&
        containerRef.contains(activeElement) &&
        activeElement.closest('.diff-view-lines')
      ) {
        return;
      }

      diffFocusPauseActive = false;
      // A preview click moves focus to the overlay's close button. Expansion
      // disengages follow just as it does when activated from the diff header.
      const shouldResume =
        resumeAutoScrollAfterDiffFocus &&
        directScrollInputEpoch === inputEpoch &&
        !hasExpandedDiffOverlay();
      resumeAutoScrollAfterDiffFocus = false;
      if (shouldResume) requestMessageListScrollToBottom();
    });
  }

  function handleClickCapture(event: MouseEvent) {
    if (!containerRef) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest('.user-message-card')) {
      cancelStickyNavigation();
    }
    if (target.closest('.diff-view-filename')) return;
    if (target.closest('.diff-view-item-expandable, .diff-view-lines-shell-expandable')) {
      // End at the bottom advances the input epoch without a scroll event. Capture
      // the actual destination before the overlay can clamp it in layout.
      lastObservedScrollTop = containerRef.scrollTop;
      lastObservedScrollInputEpoch = directScrollInputEpoch;
    }
    const control = target.closest<HTMLElement>('[aria-expanded], .diff-view-item-expandable');
    if (!control || !containerRef.contains(control)) return;
    // Explored mouse presses already dispatched their activation click on mousedown.
    if (control.matches('.assistant-activity-summary') && event.detail !== 0) return;
    // Details disappear below their summary. Keep the current destination reachable
    // before removal so Chromium cannot clamp it backward while collapsing.
    if (
      control.matches('.assistant-activity-summary') &&
      control.getAttribute('aria-expanded') === 'true'
    ) {
      pendingExpansionScrollAnchor = null;
      const group = control.closest<HTMLElement>('.assistant-activity-group');
      reserveDisclosureCollapse(
        group
          ? Math.max(
              0,
              group.getBoundingClientRect().bottom - control.getBoundingClientRect().bottom
            )
          : 0
      );
      return;
    }
    // Tool details likewise disappear below their header. Reserve the range first; the expansion
    // anchor captured below then keeps the header fixed instead of letting the clamp move it.
    if (
      control.matches('.tool-invocation-header') &&
      control.getAttribute('aria-expanded') === 'true'
    ) {
      const detailId = control.getAttribute('aria-controls');
      const detail = detailId ? document.getElementById(detailId) : null;
      if (detail && containerRef.contains(detail)) {
        reserveDisclosureCollapse(detail.getBoundingClientRect().height);
      }
    }
    const isDiffToggle = control.matches('.diff-view-toggle, .diff-view-item-expandable');
    const anchor = isDiffToggle
      ? (control.closest<HTMLElement>('.diff-view-item') ?? control)
      : control;
    const expandsCompactActivity =
      control.matches('.assistant-activity-summary') &&
      control.getAttribute('aria-expanded') === 'false';
    const activityItem = control.closest<HTMLElement>('[data-activity-part-id]');
    const activityMessageId = activityItem?.closest<HTMLElement>('[data-msg-id]')?.dataset.msgId;
    const activityKey =
      activityMessageId && activityItem?.dataset.activityPartId
        ? `${activityMessageId}\u0000${activityItem.dataset.activityPartId}`
        : null;
    const expandsActiveActivity =
      !!activityKey && control.getAttribute('aria-expanded') === 'false';
    const expandsToolDetails =
      control.matches('.tool-invocation-header') &&
      control.getAttribute('aria-expanded') === 'false';
    const resumeBottomFollow =
      (expandsCompactActivity || expandsActiveActivity || expandsToolDetails) &&
      (autoScroll() || pinnedToBottom || followModeLocked);
    // A running tool at the followed bottom grows its details below the fold. Keep following so
    // expanding it reveals that output, instead of anchoring the header above hidden content.
    if (
      activityKey &&
      expandsActiveActivity &&
      expandsToolDetails &&
      resumeBottomFollow &&
      !stickyNavigationOwnsScroll() &&
      !editingMessage() &&
      !diffFocusPauseActive
    ) {
      pendingExpansionScrollAnchor = null;
      pinnedToBottom = true;
      setAutoScroll(true);
      const sessionId = state.activeSessionId;
      if (sessionId) startFollowLoop(sessionId);
      presentation.inspectActivity(activityKey, true);
      return;
    }
    const expansionAnchor = captureExpansionScrollAnchor({
      anchor,
      container: containerRef,
      now: performance.now(),
      windowMs: EXPANSION_SCROLL_ANCHOR_WINDOW_MS,
    });

    if (stickyNavigationOwnsScroll()) cancelStickyNavigation();
    if (isDiffToggle) {
      resumeAutoScrollAfterDiffFocus = false;
      disengageBottomFollow();
    } else if (resumeBottomFollow) {
      // The disclosure owns this geometry change so its details open below the clicked summary.
      const expansionScrollTop = containerRef.scrollTop;
      preserveActivityExitReserve();
      if (untrack(appendBottomReserve) > 0.5) appendBottomReserveTarget = expansionScrollTop;
      disengageBottomFollow();
    }

    pendingExpansionScrollAnchor = {
      ...expansionAnchor,
      resumeBottomFollow,
    };
    if (activityKey) presentation.inspectActivity(activityKey, expandsActiveActivity);
  }

  function reserveDisclosureCollapse(disappearingHeight: number) {
    if (!containerRef) return;
    const shortfall =
      containerRef.scrollTop -
      (containerRef.scrollHeight - containerRef.clientHeight - disappearingHeight);
    if (containerRef.scrollTop > 0.5 && shortfall > 0.5) {
      appendBottomReserveTarget = containerRef.scrollTop;
      setAppendBottomReserve((reserve) => reserve + shortfall);
    }
  }

  function reserveExternalBottomCollapse(collapseHeight: number) {
    if (
      !containerRef ||
      collapseHeight <= 0.5 ||
      !autoScroll() ||
      !pinnedToBottom ||
      stickyNavigationOwnsScroll()
    )
      return;

    const existingReserve = untrack(appendBottomReserve);
    const projectedClientHeight = containerRef.clientHeight + collapseHeight;
    if (containerRef.scrollHeight - existingReserve <= projectedClientHeight + 0.5) {
      appendBottomReserveTarget = 0;
      if (existingReserve > 0.5) setAppendBottomReserve(0);
      return;
    }

    if (existingReserve <= 0.5) appendBottomReserveTarget = bottomScrollTop();
    setAppendBottomReserve((reserve) => reserve + collapseHeight);
  }

  function prepareForPermissionRemoval(
    permissionId: string,
    removeGroup: boolean,
    rejected: boolean
  ) {
    if (!containerRef) return;
    const permission = state.permissions.find((candidate) =>
      getPermissionGroupMembers(candidate).some((member) => member.id === permissionId)
    );
    if (!permission) return;

    const members = getPermissionGroupMembers(permission);
    const removedMembers = removeGroup
      ? members
      : members.filter((member) => member.id === permissionId);
    if (removedMembers.length === 0) return;
    if (
      permissionRemovalBottomTarget?.sessionId !== permission.sessionID ||
      permissionRemovalBottomTarget.createdAt !== permission.time.created ||
      !permissionRemovalBottomTarget.permissionIds.has(permissionId)
    ) {
      permissionRemovalBottomTarget = {
        createdAt: permission.time.created,
        permissionIds: new Set(members.map((member) => member.id)),
        sessionId: permission.sessionID,
        scrollTop: containerRef.scrollTop,
      };
    }

    const removedParts: Array<Extract<AssistantActivityPart, { type: 'tool' }>> = [];
    const disappearingElements = new Set<HTMLElement>();
    for (const member of removedMembers) {
      const message = messages().find(
        (entry) => entry.info.id === member.messageID && entry.info.sessionID === member.sessionID
      );
      const part = message?.parts.find(
        (candidate): candidate is Extract<Part, { type: 'tool' }> =>
          candidate.type === 'tool' && candidate.callID === member.callID
      );
      if (!part) continue;
      if (rejected) {
        if (isAssistantActivityPartRunning(part)) {
          const { sessionID, messageID, callID } = part;
          setRejectedCalls((calls) => [...calls, { sessionID, messageID, callID }]);
        }
        // Only the prompt disappears. The card retains its height and never takes a tray slot.
        continue;
      }
      removedParts.push(part);
      const element = containerRef.querySelector<HTMLElement>(
        `[data-msg-id="${CSS.escape(part.messageID)}"] [data-assistant-render-key="${CSS.escape(`part:${part.id}`)}"]`
      );
      if (element?.getClientRects().length) disappearingElements.add(element);
    }

    const activePermission = pendingPermissionSequence().activePermission;
    const activeMemberIds = new Set(
      activePermission ? getPermissionGroupMembers(activePermission).map((member) => member.id) : []
    );
    let promptCollapse = 0;
    if (removedMembers.some((member) => activeMemberIds.has(member.id))) {
      const prompt = containerRef.querySelector<HTMLElement>('.permission-prompt');
      const remaining = members.length - removedMembers.length;
      if (remaining === 0 && prompt?.getClientRects().length) {
        disappearingElements.add(prompt);
      } else if (prompt && remaining > 0) {
        // A new leader resets the review to ordinary actions. Reserve the fields and
        // their spacing, but not the action row that replaces the review buttons.
        if (permission.id === permissionId) {
          const review = prompt.querySelector('.permission-approval-review');
          const actions = review?.querySelector('.permission-prompt-actions');
          if (review && actions) {
            promptCollapse +=
              review.getBoundingClientRect().height - actions.getBoundingClientRect().height;
          }
        }
        const note = remaining === 1 && prompt.querySelector('.permission-prompt-group-note');
        if (note && note.getClientRects().length) {
          const styles = getComputedStyle(note);
          promptCollapse +=
            note.getBoundingClientRect().height +
            (Number.parseFloat(styles.marginTop) || 0) +
            (Number.parseFloat(styles.marginBottom) || 0);
        }
      }
    }

    reserveBottomCollapseSpace(
      measureFlowItemCollapse(disappearingElements) + Math.ceil(promptCollapse),
      permissionRemovalBottomTarget.scrollTop,
      { captureSummary: false }
    );

    (() => {
      for (const part of removedParts) {
        if (
          !isAssistantActivityPartRunning(part) ||
          !activeToolActivityMessageIds().has(part.messageID) ||
          !shouldCompactAssistantActivityPart(part, {
            keepEditInline: inlineEditMessageIds().has(part.messageID),
            keepReasoningInline: inlineThinkingMessageIds().has(part.messageID),
            groupActiveEdits: groupActiveEdits(),
          }) ||
          getQuestionRequestForTool(part)
        ) {
          continue;
        }
        const key = getAssistantActivityPartKey(part);
        claimAssistantItemReveal(part.messageID, `active-activity:${part.id}`);
        presentation.showActivity(key);
      }
    })();
  }

  function handleExternalLayoutClickCapture(event: MouseEvent) {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const todoToggle = target.closest<HTMLElement>('.todo-block-header[aria-expanded="true"]');
    const todoList = todoToggle
      ?.closest('.todo-block')
      ?.querySelector<HTMLElement>('.todo-block-list');
    if (!todoList) return;

    const styles = getComputedStyle(todoList);
    const collapseHeight =
      todoList.getBoundingClientRect().height +
      (parseFloat(styles.marginTop) || 0) +
      (parseFloat(styles.marginBottom) || 0);
    reserveExternalBottomCollapse(collapseHeight);
  }

  function reserveQueuedMessageRemoval(queuedMessageId: string) {
    const row = [...document.querySelectorAll<HTMLElement>('[data-queued-message-id]')].find(
      (element) => element.dataset.queuedMessageId === queuedMessageId
    );
    const queue = row?.closest<HTMLElement>('.chat-queue-container');
    const list = row?.closest<HTMLElement>('.chat-queue-list');
    // A queue behind another composer tab has no box, so its removal frees no space.
    if (!row || !queue || !list || queue.getClientRects().length === 0) return;

    const rows = list.querySelectorAll('[data-queued-message-id]');
    if (rows.length === 1) {
      const styles = getComputedStyle(queue);
      reserveExternalBottomCollapse(
        queue.getBoundingClientRect().height +
          (parseFloat(styles.marginTop) || 0) +
          (parseFloat(styles.marginBottom) || 0) +
          composerBlockRowGap(queue)
      );
      return;
    }

    reserveExternalBottomCollapse(
      Math.max(0, list.clientHeight - (list.scrollHeight - row.offsetHeight))
    );
  }

  // Release live follow before the compositor applies upward movement. A passive listener
  // lets an in-flight follow frame write over the gesture before wheel intent arrives.
  const passiveWheel = createMemo(
    () =>
      !editingMessage() &&
      !(
        autoScroll() &&
        (activeSessionWorking() ||
          visibleRunningToolPart() ||
          state.streamingPartId ||
          state.streamingText.length > 0 ||
          presentation.pending())
      )
  );
  createEffect(passiveWheel, (passive) => {
    const container = containerRef;
    if (!container) return;
    wheelListenerPassive = passive;
    const options = { passive };
    container.addEventListener('wheel', onWheel, options);
    return () => container.removeEventListener('wheel', onWheel);
  });

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    if (!containerRef)
      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    cleanups.push(
      onBeforeMessageListScrollToBottom((targetMessageId, options) =>
        untrack(() => {
          scrollRequestInputEpoch = directScrollInputEpoch;
          immediateScrollRequest = !targetMessageId && !!options?.immediate;
          const sessionId = state.activeSessionId;
          if (
            !targetMessageId ||
            !sessionId ||
            !containerRef?.isConnected ||
            state.messagesLoading ||
            messages().length === 0 ||
            autoScroll() ||
            editingMessage() ||
            diffFocusPauseActive ||
            stickyNavigationOwnsScroll() ||
            pointerScrollOwnershipActive
          ) {
            return;
          }
          // Send requests precede the optimistic append, even inside a Solid batch.
          // Skip the old history immediately; only the incoming card should ease into view.
          userScrollOwnershipEpoch += 1;
          invalidatePendingHistoryRestoration(sessionId);
          setChangedLayoutAnchor(null);
          clearPendingStructuralScrollAnchor();
          cancelAppendScrollTransition();
          performScroll({ force: true, immediate: true });
          setAutoScroll(true);
        })
      )
    );
    const stopCapturingFontChange = onBeforeChatFontConfigChange(() => {
      if (!containerRef) return;
      beginWidthResize({
        fontChanged: true,
        anchor: widthResizeCanOwnScroll() ? captureWidthResizeVisibleScrollAnchor() : null,
      });
    });
    const stopRestoringFontChange = onAfterChatFontConfigChange(() => {
      if (widthResizeActive && widthResizeAnchor && widthResizeCanOwnScroll()) {
        restoreVisibleScrollAnchor(widthResizeAnchor);
      } else if (fontReflowOwnsBottom()) {
        // The font also resizes the composer. Record the new bottom before its observer
        // mistakes the shorter transcript for lost composer space and reserves it again.
        releaseBottomReserveForViewportReset();
      }
    });
    cleanups.push(stopCapturingFontChange);
    cleanups.push(stopRestoringFontChange);
    const unregisterQueuedMessageRemoval = registerQueuedMessageRemovalHandler(
      reserveQueuedMessageRemoval
    );
    cleanups.push(unregisterQueuedMessageRemoval);
    cleanups.push(
      registerComposerCollapseHandler((element, height) =>
        untrack(() => {
          if (
            !containerRef?.isConnected ||
            state.messagesLoading ||
            editingMessage() ||
            diffFocusPauseActive ||
            element.closest('.chat-main-column-shell') !==
              containerRef.closest('.chat-main-column-shell')
          )
            return;
          if (height <= 0 || !autoScroll() || !pinnedToBottom || stickyNavigationOwnsScroll())
            return;
          // The borderless scrollport's clientHeight is integer-rounded. A fractional
          // composer slice may not change it at all; rounding the slice up instead can
          // create a pixel of reserve which the follower then treats as real growth.
          const projectedClientHeight = Math.round(
            containerRef.getBoundingClientRect().height + height
          );
          const shortfall =
            containerRef.scrollTop - (containerRef.scrollHeight - projectedClientHeight);
          if (shortfall <= 0) return;
          appendBottomReserveTarget = containerRef.scrollTop;
          setAppendBottomReserve((reserve) => reserve + Math.ceil(shortfall));
        })
      )
    );
    cleanups.push(
      registerMessageBlockRemovalHandler((element) =>
        untrack(() => {
          if (
            !containerRef?.isConnected ||
            !containerRef.contains(element) ||
            state.messagesLoading ||
            diffFocusPauseActive ||
            stickyNavigationOwnsScroll() ||
            // Diff-view replacement follows its new physical bottom. A departing
            // summary must not arm a collapse owner or reserve its old geometry.
            inlinePreviewOwnsBottom()
          )
            return;
          const bounds = element.getBoundingClientRect();
          if (bounds.top < containerRef.getBoundingClientRect().top) return;
          const styles = getComputedStyle(element);
          const parentStyles = element.parentElement
            ? getComputedStyle(element.parentElement)
            : null;
          const next = element.nextElementSibling;
          const previewMargin =
            element.classList.contains('file-change-card') &&
            next?.classList.contains('file-change-inline-diffs')
              ? Number.parseFloat(getComputedStyle(next).marginTop) || 0
              : 0;
          const collapseHeight =
            bounds.height +
            (Number.parseFloat(styles.marginTop) || 0) +
            (Number.parseFloat(styles.marginBottom) || 0) +
            (Number.parseFloat(parentStyles?.rowGap || '') || 0) +
            previewMargin;
          if (pointerScrollOwnershipActive) {
            reserveHeldScrollbarRange(collapseHeight);
            return;
          }
          const edit = editingMessage();
          if (edit || !autoScroll() || !pinnedToBottom) {
            // Protect editing and detached readers before removal can clamp the scroll range.
            // Do not arm a collapse scroll owner that could undo their next wheel or key movement.
            const shortfall =
              containerRef.scrollTop -
              (containerRef.scrollHeight - containerRef.clientHeight - collapseHeight);
            if (shortfall <= 0) return;
            const target = containerRef.scrollTop;
            const inputEpoch = directScrollInputEpoch;
            if (edit && appendBottomReserve() <= 0.5 && activityExitBottomTarget === null) {
              editRemovalReserve = { edit, target, inputEpoch };
            }
            appendBottomReserveTarget = target;
            setAppendBottomReserve((reserve) => reserve + Math.ceil(shortfall));
            if (edit) {
              // The summary can leave flow before Solid mounts the reserve. Undo only that clamp.
              queueMicrotask(() => {
                if (
                  disposed ||
                  !containerRef?.isConnected ||
                  editingMessage() !== edit ||
                  state.activeSessionId !== edit.sessionId ||
                  directScrollInputEpoch !== inputEpoch ||
                  appendBottomReserveTarget !== target
                )
                  return;
                const lost = target - containerRef.scrollTop;
                if (lost > 0.5 && lost <= Math.ceil(shortfall) + 1) setPreservedScrollTop(target);
              });
            }
            return;
          }
          reserveBottomCollapseSpace(collapseHeight, undefined, { captureSummary: false });
        })
      )
    );
    cleanups.push(
      registerTodoCollapseHandler((element) =>
        untrack(() => {
          if (
            !containerRef?.isConnected ||
            state.messagesLoading ||
            editingMessage() ||
            diffFocusPauseActive
          )
            return;
          if (
            element.closest('.chat-main-column-shell') !==
            containerRef.closest('.chat-main-column-shell')
          )
            return;
          // Todos behind another composer tab have no box, so their removal frees no space.
          if (element.getClientRects().length === 0) return;
          const styles = getComputedStyle(element);
          reserveExternalBottomCollapse(
            element.getBoundingClientRect().height +
              (Number.parseFloat(styles.marginTop) || 0) +
              (Number.parseFloat(styles.marginBottom) || 0) +
              composerBlockRowGap(element)
          );
        })
      )
    );
    const unregisterPermissionRemoval = registerPermissionRemovalHandler(
      prepareForPermissionRemoval
    );
    cleanups.push(unregisterPermissionRemoval);
    const stopCapturingThinkingAnchor = onBeforeShowThinkingPreferenceChange(() => {
      const canPreserveAnchor =
        !autoScroll() &&
        !stickyNavigationOwnsScroll() &&
        !editingMessage() &&
        !pendingExpansionScrollAnchor;
      const widthAnchorElement =
        canPreserveAnchor && widthResizeAnchor
          ? getMountedScrollAnchorElement(widthResizeAnchor)
          : null;
      const detachedAnchorElement =
        canPreserveAnchor && lastDetachedVisibleAnchor
          ? getMountedScrollAnchorElement(lastDetachedVisibleAnchor)
          : null;
      const detachedAnchorTargetTop = lastDetachedVisibleAnchor
        ? detachedAnchorElement?.dataset.msgId === lastDetachedVisibleAnchor.messageId
          ? (lastDetachedVisibleAnchor.messageTop ?? lastDetachedVisibleAnchor.top)
          : lastDetachedVisibleAnchor.top
        : 0;
      const detachedAnchorIsCurrent = !!(
        containerRef &&
        lastDetachedVisibleAnchor &&
        detachedAnchorElement &&
        ((lastDetachedVisibleAnchor.renderKey && lastDetachedVisibleAnchor.elementTag) ||
          detachedAnchorElement.classList.contains('user-message-card')) &&
        Math.abs(
          detachedAnchorElement.getBoundingClientRect().top -
            containerRef.getBoundingClientRect().top -
            detachedAnchorTargetTop
        ) <= 1
      );
      const anchor: VisibleScrollAnchor | null = canPreserveAnchor
        ? (captureThinkingVisibleScrollAnchor() ??
          (widthAnchorElement && !widthAnchorElement.closest('.chat-thinking-box')
            ? widthResizeAnchor
            : null) ??
          (detachedAnchorIsCurrent && !detachedAnchorElement.closest('.chat-thinking-box')
            ? lastDetachedVisibleAnchor
            : null) ??
          captureMountedVisibleScrollAnchorWithTopPad(0, true, {
            maxRenderItemTopClip: WIDTH_RESIZE_ANCHOR_INSET_PX,
            restrictToFirstVisibleRow: true,
            skipThinkingRenderItems: true,
          }))
        : null;
      pendingThinkingLayoutAnchor = anchor;
      rememberThinkingReadingAnchor(anchor);
      if (widthResizeActive) {
        publishPendingWidthMeasurements({ preserveVisibleAnchor: false });
        cancelWidthResize(anchor?.messageId ?? null);
        restoreVisibleScrollAnchor(anchor);
      } else {
        setWidthResizePinnedMessageId(anchor?.messageId ?? null);
      }
    });
    cleanups.push(stopCapturingThinkingAnchor);
    // SAFETY: The surrounding shape or discriminator check establishes the EventListener contract used below.
    containerRef.addEventListener('click', handleClickCapture as EventListener, true);
    containerRef.addEventListener('focusin', handleFocusIn);
    containerRef.addEventListener('focusout', handleFocusOut);
    containerRef.addEventListener('pointerdown', handlePointerDown);
    containerRef.addEventListener('touchstart', handleTouchStart, { passive: true });
    document.addEventListener('click', handleExternalLayoutClickCapture, true);
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('keydown', handleKeyDownCapture, true);
    document.addEventListener('pointerup', releasePointerScrollOwnership);
    document.addEventListener('pointercancel', releasePointerScrollOwnership);
    lastContainerClientHeight = containerRef.clientHeight;
    lastHostViewportWidth = window.innerWidth;
    lastHostViewportHeight = window.innerHeight;
    lastHostDevicePixelRatio = window.devicePixelRatio;
    const handleHostViewportResize = () => {
      if (
        (window.innerWidth !== lastHostViewportWidth ||
          window.devicePixelRatio !== lastHostDevicePixelRatio) &&
        lastDetachedVisibleAnchor
      ) {
        beginWidthResize();
        const anchor = widthResizeAnchor;
        requestAnimationFrame(() => {
          if (widthResizeActive && widthResizeAnchor === anchor) {
            restoreVisibleScrollAnchor(anchor);
          }
        });
      }
      lastHostViewportWidth = window.innerWidth;
      lastHostViewportHeight = window.innerHeight;
      lastHostDevicePixelRatio = window.devicePixelRatio;
      hostViewportResizeActiveUntil = performance.now() + WIDTH_RESIZE_SETTLE_MS;
    };
    window.addEventListener('resize', handleHostViewportResize);
    lastContainerFontSignature = getFontLayoutSignature(containerRef);
    updateScrollbarInset();
    setViewportHeight(containerRef.clientHeight);
    setScrollTop(containerRef.scrollTop);
    setStickyPreviewViewportHeight(containerRef.clientHeight);
    setStickyPreviewScrollTop(containerRef.scrollTop);

    if (globalThis.IntersectionObserver !== undefined) {
      // These cached bounds are only a best-effort scroll anchor. Sticky selection and collision
      // must read live DOM rects because observer thresholds do not report in-viewport movement.
      firstVisibleMessageObserver = new IntersectionObserver(
        (entries) => {
          if (!containerRef) return;
          for (const entry of entries) {
            // SAFETY: The surrounding shape or discriminator check establishes the HTMLElement contract used below.
            const messageId = (entry.target as HTMLElement).dataset.msgId;
            if (!messageId) continue;

            if (!entry.isIntersecting) {
              observedVisibleMessageBounds.delete(messageId);
              continue;
            }

            const rootBounds = entry.rootBounds ?? containerRef.getBoundingClientRect();
            observedVisibleMessageBounds.set(messageId, {
              top: entry.boundingClientRect.top - rootBounds.top,
              bottom: entry.boundingClientRect.bottom - rootBounds.top,
            });
          }
        },
        {
          root: containerRef,
          threshold: [0, 1],
        }
      );

      queueMicrotask(() => {
        syncObservedVisibleMessages();
      });
    }

    if (globalThis.ResizeObserver !== undefined) {
      measuredRowObserver = new ResizeObserver((entries) => {
        setMeasuredHeightsFor(entries);
      });
    }

    lastObservedScrollTop = containerRef.scrollTop ?? 0;
    lastObservedScrollInputEpoch = directScrollInputEpoch;
    if (!trackRef)
      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    lastTrackHeight = trackRef.getBoundingClientRect().height;
    lastTrackInlineSize = trackRef.getBoundingClientRect().width;
    lastAutoScrolledTrackHeight = lastTrackHeight;
    const observer = new ResizeObserver((entries) => {
      if (!containerRef) return;
      const containerChanged =
        entries.length === 0 || entries.some((entry) => entry.target === containerRef);
      const trackChanged =
        entries.length === 0 || entries.some((entry) => entry.target === trackRef);
      const currentHostViewportWidth = window.innerWidth;
      const currentHostViewportHeight = window.innerHeight;
      const hostViewportResizing =
        performance.now() <= hostViewportResizeActiveUntil ||
        currentHostViewportWidth !== lastHostViewportWidth ||
        currentHostViewportHeight !== lastHostViewportHeight;
      lastHostViewportWidth = currentHostViewportWidth;
      lastHostViewportHeight = currentHostViewportHeight;
      const currentContainerClientHeight = containerRef.clientHeight;
      const containerHeightDelta = currentContainerClientHeight - lastContainerClientHeight;
      const containerHeightChanged = currentContainerClientHeight !== lastContainerClientHeight;
      lastContainerClientHeight = currentContainerClientHeight;
      const currentContainerFontSignature = containerChanged
        ? getFontLayoutSignature(containerRef)
        : lastContainerFontSignature;
      const fontChanged =
        containerChanged && currentContainerFontSignature !== lastContainerFontSignature;
      const trackEntry = entries.find((entry) => entry.target === trackRef);
      const currentTrackInlineSize =
        trackEntry?.borderBoxSize?.[0]?.inlineSize ?? trackRef?.getBoundingClientRect().width ?? 0;
      const trackInlineSizeChanged = Math.abs(currentTrackInlineSize - lastTrackInlineSize) > 0.5;
      const widthChanged =
        trackInlineSizeChanged ||
        fontChanged ||
        ((containerChanged || trackChanged) && widthResizeActive && widthResizeIncludesFontChange);
      if (hostViewportResizing) {
        clearActivityExitReserve();
        releaseBottomReserveForViewportReset();
      } else if (containerHeightDelta > 0.5) {
        // Width reflow owns a combined resize through its painted anchor.
        if (widthChanged || !reserveClampedDetachedSpace(containerHeightDelta)) {
          const reserve = untrack(appendBottomReserve);
          if (containerRef.scrollHeight - reserve <= currentContainerClientHeight + 0.5) {
            appendBottomReserveTarget = 0;
            if (reserve > 0.5) setAppendBottomReserve(0);
          } else {
            reserveLostBottomSpace();
          }
        }
      } else if (containerHeightDelta < -0.5) {
        consumeBottomReserve(-containerHeightDelta);
      }
      if (pointerScrollOwnershipActive) {
        const range = bottomScrollTop();
        if (range < pointerScrollRange - 0.5) {
          // Detached trays can shrink without creating a pinned exit reservation.
          // Keep the native thumb's range stable without restoring any scrollTop.
          reserveHeldScrollbarRange(pointerScrollRange - range);
        }
        // Replacement content consumes reserve. Counting both as new range would retain another
        // tray's height on every completion throughout the hold.
        pointerScrollRange = Math.max(pointerScrollRange, range - untrack(appendBottomReserve));
        releaseEmptyPointerScrollRange();
      }
      if (trackChanged && !appendReserveReconcileFrame) {
        // Consuming a reserve changes the observed track itself. A microtask still runs
        // inside resize delivery, so coalesce that write into the next animation frame.
        appendReserveReconcileFrame = requestAnimationFrame(() => {
          appendReserveReconcileFrame = 0;
          if (!disposed) reconcileAppendBottomReserve();
        });
      }
      if (trackChanged && shouldMeasureRows() && !autoScroll()) {
        setTrackLayoutVersion((version) => version + 1);
      }
      if (widthChanged) {
        lastTrackInlineSize = currentTrackInlineSize;
        lastContainerFontSignature = currentContainerFontSignature;
        beginWidthResize({ fontChanged });
      }
      // Below the virtualization threshold rows have no individual ResizeObserver. Keep an active
      // sticky preview collision-aware even when bottom-follow owns scrolling and moves a prompt.
      const shouldRefreshUnmeasuredSticky =
        !autoScroll() || untrack(stickyUserMessagePreview) !== null;
      if (trackChanged && !shouldMeasureRows() && shouldRefreshUnmeasuredSticky) {
        if (widthResizeActive && widthChanged) pendingWidthMeasurementPublish = true;
        else setMeasurementVersion((version) => version + 1);
        scheduleStickyPreviewGeometryRefresh({ force: !widthChanged });
      }
      if (containerChanged) {
        // Keep offscreen heights as provisional estimates while mounted row observers reconcile
        // wrapping changes. Clearing the map here would disable virtualization and remount the full
        // transcript on every frame of a live panel resize.
        if (widthChanged) handleStickyPreviewGeometryChange();
        updateScrollbarInset();
        setViewportHeight(currentContainerClientHeight);
        scheduleStickyPreviewViewportState(containerRef.scrollTop, currentContainerClientHeight);
      }
      if (trackChanged || containerHeightChanged || widthChanged) {
        const localViewportShrinking =
          containerHeightDelta < -0.5 && !hostViewportResizing && !widthChanged;
        if ((trackChanged || localViewportShrinking) && shouldCorrectBottomAfterResize()) {
          // Composer growth removes viewport space, so keep the bottom aligned before paint.
          // Width reflow also bypasses easing in performScroll while measurements settle.
          // Follow after the queued reserve consumption, not to a temporary reserved bottom.
          if (!trackChanged || untrack(appendBottomReserve) <= 0) {
            performScroll({
              force: true,
              immediate: localViewportShrinking || followingQuestion(),
              // The track observer already queued this layout mutation for the next frame.
              // Consuming reserve here would resize the same track during observer delivery.
              reconcileReserve: false,
            });
          }
          if (widthChanged && widthResizeActive) {
            pendingWidthFollowCorrection = true;
          } else {
            const sessionId = state.activeSessionId;
            if (sessionId) startFollowLoop(sessionId);
          }
        }
        scheduleVisibleMeasurement({ afterResize: true, widthResize: widthChanged });
      }
    });
    observer.observe(containerRef);
    observer.observe(trackRef);
    cleanups.push(() => {
      resetPendingHistoryGeneration();
      // SAFETY: The surrounding shape or discriminator check establishes the EventListener contract used below.
      containerRef?.removeEventListener('click', handleClickCapture as EventListener, true);
      containerRef?.removeEventListener('focusin', handleFocusIn);
      containerRef?.removeEventListener('focusout', handleFocusOut);
      if (diffFocusResumeRafId) cancelAnimationFrame(diffFocusResumeRafId);
      diffFocusResumeRafId = 0;
      containerRef?.removeEventListener('pointerdown', handlePointerDown);
      pendingScrollFloor?.disconnect();
      pendingScrollFloor = null;
      containerRef?.removeEventListener('touchstart', handleTouchStart);
      scrollTouch?.listeners.abort();
      scrollTouch = null;
      document.removeEventListener('click', handleExternalLayoutClickCapture, true);
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('keydown', handleKeyDownCapture, true);
      document.removeEventListener('pointerup', releasePointerScrollOwnership);
      document.removeEventListener('pointercancel', releasePointerScrollOwnership);
      window.removeEventListener('resize', handleHostViewportResize);
      observer.disconnect();
      stopRestoreLayoutObserver();
      firstVisibleMessageObserver?.disconnect();
      firstVisibleMessageObserver = null;
      measuredRowObserver?.disconnect();
      measuredRowObserver = null;
      if (rowHeightCorrectionFrame) cancelAnimationFrame(rowHeightCorrectionFrame);
      rowHeightCorrectionFrame = 0;
      if (appendReserveReconcileFrame) cancelAnimationFrame(appendReserveReconcileFrame);
      appendReserveReconcileFrame = 0;
      pendingRowHeightCorrections.clear();
      mountedMessageRows.clear();
      clearObservedVisibleMessages();
      if (stickyPreviewDebounceTimer) clearTimeout(stickyPreviewDebounceTimer);
      clearUpwardStickyHandoff();
      clearLoadingRowReappearTimer();
      clearLoadingRowCommittedTextTimer();
      clearLoadingRowReserveReleaseTimer();
      if (initialScrollRafId) cancelAnimationFrame(initialScrollRafId);
      if (detachedAnchorRefreshRafId) cancelAnimationFrame(detachedAnchorRefreshRafId);
      if (keydownDestinationRafId) cancelAnimationFrame(keydownDestinationRafId);
      cancelScheduledMeasurement();
      cancelScheduledStickyPreviewFrame();
      cancelWidthResize();
      cancelAppendScrollTransition();
      clearPendingStructuralScrollAnchor();
      activeFollowLoopSessionId = null;
    });

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  createEffect(
    () => {
      messageIds();
      return shouldVirtualize();
    },
    (virtualized) => {
      queueMicrotask(() => {
        if (!firstVisibleMessageObserver) return;
        if (virtualized) {
          firstVisibleMessageObserver.disconnect();
          clearObservedVisibleMessages();
          return;
        }
        syncObservedVisibleMessages();
      });
    }
  );

  createEffect(shouldMeasureRows, (measuring, wasMeasuring) => {
    if (wasMeasuring === measuring) return;

    queueMicrotask(() => {
      if (disposed || shouldMeasureRows() !== measuring) return;
      const rows: Array<{ element: HTMLDivElement; messageId: string }> = [];
      for (const [messageId, row] of mountedMessageRows) {
        if (measuring) {
          if (!row.isConnected) continue;
          if (!row.classList.contains('interactive-item-virtual-placeholder')) {
            rows.push({ element: row, messageId });
          }
          measuredRowObserver?.observe(row);
        } else {
          measuredRowObserver?.unobserve(row);
        }
      }
      if (measuring) measureMountedRows(rows);
    });
  });

  createEffect(editingMessage, (editing, previous) => {
    const revealEpoch = ++editRevealEpoch;
    const reserve = editRemovalReserve;
    editRemovalReserve = null;
    if (
      !editing &&
      reserve &&
      reserve.edit === previous &&
      state.activeSessionId === previous.sessionId &&
      directScrollInputEpoch === reserve.inputEpoch &&
      appendBottomReserveTarget === reserve.target &&
      activityExitBottomTarget === null &&
      !messageIndexById().has(previous.messageId)
    ) {
      // Replacement owns the new bottom. A cancelled edit keeps its original message and range.
      appendBottomReserveTarget = 0;
      setAppendBottomReserve(0);
    }
    if (!editing) {
      if (historyOwnedEdit) invalidatePendingHistoryRestoration(historyOwnedEdit.sessionId);
      historyOwnedEdit = null;
      return;
    }
    historyOwnedEdit = { messageId: editing.messageId, sessionId: editing.sessionId };
    finishWidthResizeNow();
    resumeAutoScrollAfterDiffFocus = false;
    untrack(() =>
      refreshPendingHistoryAnchor({
        sessionId: editing.sessionId,
        messageId: editing.messageId,
        owner: 'edit',
        advanceOwnership: true,
      })
    );
    untrack(disengageBottomFollow);
    const inputEpoch = directScrollInputEpoch;
    queueMicrotask(() => {
      if (directScrollInputEpoch !== inputEpoch || editRevealEpoch !== revealEpoch) return;
      refreshPendingHistoryAnchor({
        sessionId: editing.sessionId,
        messageId: editing.messageId,
        owner: 'edit',
      });
      void keepEditingMessageVisible(editing.messageId, revealEpoch, inputEpoch);
    });
  });

  createEffect(
    () =>
      [
        stickyUserMessagePreviewCandidate(),
        stickyNavigationOwnsScroll(),
        state.activeSessionId && isSessionHistoryTruncated(state.activeSessionId),
        stagedRevertBoundary(),
      ] as const,
    ([candidate, navigating, truncated, revertBoundary]) => {
      // Compare against the last published overlay without making it select itself.
      const current = untrack(stickyUserMessagePreview);
      // A staged rewind hides this prompt even when it is still on an unloaded page.
      const currentRewound = !!current && isMessageBehindStagedRevert(current.id, revertBoundary);

      // Navigation already handed the overlay to its source. Coalesced viewport geometry can
      // still nominate the old preview while measurements settle; do not paint it again.
      if (!current && navigating) return;

      if (current && !currentRewound && shouldDeferStickyDuringUpwardHandoff()) return;

      if (
        current?.id === candidate?.id &&
        current?.index === candidate?.index &&
        current?.text === candidate?.text &&
        current?.attachmentCount === candidate?.attachmentCount &&
        current?.imageCount === candidate?.imageCount
      ) {
        previousStickyPreviewId = current?.id ?? null;
        if (stickyPreviewDebounceTimer) {
          clearTimeout(stickyPreviewDebounceTimer);
          stickyPreviewDebounceTimer = 0;
        }
        return;
      }

      if (stickyPreviewDebounceTimer) {
        clearTimeout(stickyPreviewDebounceTimer);
        stickyPreviewDebounceTimer = 0;
      }

      if (candidate) {
        if (upwardStickyHandoff && upwardStickyHandoff.messageId !== candidate.id) {
          clearUpwardStickyHandoff();
        }
        if (previousStickyPreviewId !== candidate.id) {
          previousStickyPreviewBounds = null;
        }
        setStickyUserMessagePreview(candidate);
        previousStickyPreviewId = candidate.id;
        return;
      }

      if (currentRewound || shouldHideStickyUserMessagePreviewAfterLayout(current)) {
        setStickyUserMessagePreview(null);
        previousStickyPreviewId = current?.id ?? null;
        return;
      }

      // Boundary prompts can be several unloaded pages above an assistant-only window. Keep the
      // existing overlay while that prompt cache refreshes unless mounted geometry says to hide it.
      if (
        current?.index === -1 &&
        truncated &&
        (containerRef?.clientHeight ?? 0) >= STICKY_PREVIEW_MIN_VIEWPORT_HEIGHT_PX &&
        !getStickyUserMessageSourceElement(current.id)
      ) {
        return;
      }

      stickyPreviewDebounceTimer = setTimeout(() => {
        stickyPreviewDebounceTimer = 0;
        setStickyPreviewGeometryVersion((version) => version + 1);
        if (untrack(stickyUserMessagePreviewCandidate)) return;
        if (stickyPreviewDebounceTimer) {
          clearTimeout(stickyPreviewDebounceTimer);
          stickyPreviewDebounceTimer = 0;
        }
        const activePreview = untrack(stickyUserMessagePreview);
        if (!activePreview) return;
        if (
          containerRef &&
          containerRef.clientHeight >= STICKY_PREVIEW_MIN_VIEWPORT_HEIGHT_PX &&
          !shouldHideStickyUserMessagePreviewAfterLayout(activePreview)
        ) {
          return;
        }
        setStickyUserMessagePreview(null);
        previousStickyPreviewId = null;
        previousStickyPreviewBounds = null;
      }, STICKY_PREVIEW_DISPLAY_DEBOUNCE_MS);
    }
  );

  createEffect(stickyUserMessagePreview, (current) => {
    if (!current) return;

    queueMicrotask(() => {
      const activePreview = stickyUserMessagePreview();
      if (!activePreview || activePreview.id !== current.id || !containerRef) return;

      const containerRect = containerRef.getBoundingClientRect();
      const stickyBounds = getStickyUserMessagePreviewBounds(containerRect);
      previousStickyPreviewBounds = stickyBounds;
      if (
        !stickyBounds ||
        !shouldHideStickyUserMessagePreviewAfterLayout(activePreview, {
          containerRect,
          stickyBounds,
        })
      ) {
        return;
      }

      setStickyUserMessagePreview(null);
      previousStickyPreviewId = activePreview.id;
    });
  });

  createEffect(
    () => state.activeSessionId,
    (sessionId) => {
      reattachedBottom = null;
      const editingAtSessionStart = untrack(editingMessage);
      touchScrollEpoch = -1;
      resetPendingHistoryGeneration();
      cancelScheduledStickyPreviewFrame();
      cancelWidthResize();
      setAppendBottomReserve(0);
      if (appendReserveReconcileFrame) cancelAnimationFrame(appendReserveReconcileFrame);
      appendReserveReconcileFrame = 0;
      clearActivityExitReserve();
      appendBottomReserveTarget = 0;
      newTurnReserveSessionId = null;
      setColdPrefixReserve(0);
      lastVirtualContentOrigin = 0;
      rememberDetachedVisibleAnchor(null);
      deferredLayoutInputAnchor = null;
      directMovementAnchor = null;
      pendingWheelResizeAnchor = null;
      measuredHeights.clear();
      inlineDiffFootprints.clear();
      zeroHeightRenderGeometrySignatures.clear();
      forcedVirtualContentMessageIds.clear();
      viewportForcedVirtualContentMessageIds.clear();
      setMeasurementVersion((version) => version + 1);
      pendingInitialScrollSessionId = editingAtSessionStart ? null : sessionId;
      pendingInitialHistoryFillSessionId = editingAtSessionStart ? null : sessionId;
      setOpeningRange('tail');
      setInitialFollowupRestore(null);
      thinkingReadingAnchor = null;
      inlinePreviewLayoutAnchor = null;
      hiddenPreviewPrompt = null;
      setInitialPositioningSessionId(
        !editingAtSessionStart && untrack(() => state.messagesLoading || messages().length > 0)
          ? sessionId
          : null
      );
      cancelPendingScroll();
      pendingScrollToBottomRequest = false;
      bottomFollowResumePending = false;
      deferredScrollToBottomRequestKey = null;
      expectedScrollTop = -1;
      ignoreScrollUntil = 0;
      followModeLocked = false;
      lastScrollInputAt = Number.NEGATIVE_INFINITY;
      lastUserOwnedScrollMovementAt = Number.NEGATIVE_INFINITY;
      pinnedToBottom = !editingAtSessionStart;
      diffFocusPauseActive = false;
      resumeAutoScrollAfterDiffFocus = false;
      setPendingStickyJump(null);
      setStickyNavigationInProgress(false);
      setSearchNavigationTargetId(null);
      clearTimeout(searchDestinationTimer);
      searchDestination?.classList.remove('session-search-destination');
      searchDestination = null;
      setStickyUserMessagePreview(null);
      previousStickyPreviewId = null;
      previousStickyPreviewBounds = null;
      clearUpwardStickyHandoff();
      setAutoScroll(!editingAtSessionStart);
      if (!editingAtSessionStart && !untrack(() => state.messagesLoading)) {
        queueMicrotask(() => performScroll());
      }
    }
  );

  // A staged rewind hides every loaded message when its prompt is on an older page. Nothing is left
  // to scroll, so load the pages before the boundary through the ordinary history owner.
  const rewindHidesLoadedHistory = createMemo(
    () => {
      const sessionId = state.activeSessionId;
      const boundary = stagedRevertBoundary();
      if (!sessionId || !boundary || state.messagesLoading || messages().length > 0) return null;
      return {
        sessionId,
        boundary,
        truncated: isSessionHistoryTruncated(sessionId),
        windowVersion: getSessionMessageWindowStateVersion(sessionId),
      };
    },
    {
      equals: (a, b) =>
        a?.sessionId === b?.sessionId &&
        a?.boundary === b?.boundary &&
        a?.truncated === b?.truncated &&
        a?.windowVersion === b?.windowVersion,
    }
  );
  createEffect(rewindHidesLoadedHistory, (hidden, previous) => {
    if (hidden) {
      // A failed page waits for Retry or the next upward gesture instead of looping here.
      if (hidden.truncated && !untrack(() => isSessionHistoryLoadFailed(hidden.sessionId))) {
        void untrack(() => handleLoadOlderHistory());
      }
      return;
    }
    if (
      !previous ||
      pendingNewTurnMessageId ||
      untrack(
        () =>
          state.activeSessionId !== previous.sessionId ||
          state.messagesLoading ||
          messages().length === 0
      )
    ) {
      return;
    }
    // The empty view had no reading position, even if the user scrolled it. Open at the end of the
    // visible transcript and fill the viewport like a newly opened session.
    pendingInitialScrollSessionId = previous.sessionId;
    pendingInitialHistoryFillSessionId = previous.sessionId;
    pinnedToBottom = true;
    setAutoScroll(true);
  });

  createEffect(
    () => [state.activeSessionId, messages().length, state.messagesLoading] as const,
    ([sessionId, length, loading]) => {
      if (loading) return;
      if (length === 0) {
        setInitialPositioningSessionId(null);
        return;
      }
      queueMicrotask(() => {
        if (state.activeSessionId !== sessionId) return;
        scheduleVisibleMeasurement();
        if (stickyNavigationOwnsScroll()) return;
        if (sessionId && pendingInitialScrollSessionId === sessionId) {
          pendingInitialScrollSessionId = null;
          performScroll({ immediate: true });
          startFollowLoop(sessionId);
          return;
        }

        if (sessionId && (followRequested || pendingScrollToBottomRequest)) {
          if (pendingScrollToBottomRequest) {
            pendingScrollToBottomRequest = false;
            setAutoScroll(true);
          }
          if (
            pendingNewTurnMessageId &&
            startNewTurnAlignment(sessionId, pendingNewTurnMessageId)
          ) {
            return;
          }
          if (startPendingAppendScrollTransition(sessionId)) return;
          performScroll();
          startFollowLoop(sessionId);
        }
      });
    }
  );

  createEffect(
    () => {
      const sessionId = state.activeSessionId;
      const currentStreamingTextLength = streamingTextLength();
      const presentationVersion = presentation.version();
      if (
        !sessionId ||
        state.messagesLoading ||
        stickyNavigationOwnsScroll() ||
        (currentStreamingTextLength === 0 && presentationVersion === 0) ||
        (!autoScroll() && !pinnedToBottom)
      )
        return null;
      return sessionId;
    },
    (sessionId) => {
      if (!sessionId) return;
      queueMicrotask(() => {
        if (
          state.activeSessionId !== sessionId ||
          state.messagesLoading ||
          stickyNavigationOwnsScroll() ||
          (!autoScroll() && !pinnedToBottom)
        )
          return;
        followModeLocked = true;
        setAutoScroll(true);
        startFollowLoop(sessionId);
      });
    }
  );

  let previousScrollRequestKey: number | undefined;
  let scrollRequestInputEpoch = directScrollInputEpoch;
  // The before-request listener records the option; the key keeps it with a deferred request.
  let immediateScrollRequest = false;
  let immediateScrollRequestKey: number | null = null;
  createEffect(
    () => ({
      sessionId: state.activeSessionId,
      requestKey: messageListScrollRequestKey(),
      targetMessageId: messageListScrollTargetMessageId(),
      navigating: stickyNavigationOwnsScroll(),
    }),
    ({ sessionId, requestKey, targetMessageId, navigating }) => {
      const previousRequestKey = previousScrollRequestKey;
      previousScrollRequestKey = requestKey;
      if (previousRequestKey === undefined) return;
      if (!sessionId || !containerRef) return;
      const requestChanged = requestKey !== previousRequestKey;
      if (requestChanged) {
        immediateScrollRequestKey = immediateScrollRequest ? requestKey : null;
        immediateScrollRequest = false;
      }
      if (!requestChanged && deferredScrollToBottomRequestKey !== requestKey) return;
      if (scrollRequestInputEpoch !== directScrollInputEpoch) return;
      invalidatePendingHistoryRestoration(sessionId);
      if (navigating) {
        if (requestChanged) deferredScrollToBottomRequestKey = requestKey;
        return;
      }
      deferredScrollToBottomRequestKey = null;
      if (diffFocusPauseActive) {
        resumeAutoScrollAfterDiffFocus = true;
        return;
      }

      // Existing chats keep the preceding response visible.
      // Only an empty chat may top-align its first turn.
      const measuredRows = untrack(shouldMeasureRows);
      const shouldAlignNewTurn =
        !!targetMessageId && !measuredRows && untrack(() => messages().length) === 1;
      pendingScrollToBottomRequest = true;
      pendingNewTurnMessageId = shouldAlignNewTurn ? targetMessageId : null;
      followModeLocked = true;
      if (measuredRows) {
        pendingMeasuredAppendAnchor ??= untrack(captureVisibleScrollAnchor);
        requestAnimationFrame(() => {
          if (
            disposed ||
            messageListScrollRequestKey() !== requestKey ||
            pendingMeasuredAppendScroll
          ) {
            return;
          }
          pendingMeasuredAppendAnchor = null;
        });
      }
      lastWheelAt = Number.NEGATIVE_INFINITY;
      lastUserScrollAt = Number.NEGATIVE_INFINITY;
      lastWheelUpAt = Number.NEGATIVE_INFINITY;
      lastScrollInputAt = Number.NEGATIVE_INFINITY;
      const inputEpoch = directScrollInputEpoch;
      if (!targetMessageId) {
        // An explicit return starts at the detached viewport, even when the
        // transcript has not grown since the last bottom-follow position.
        lastAutoScrolledBottomScrollTop = containerRef.scrollTop;
        bottomFollowMotion.reset();
      }
      setAutoScroll(true);
      if (!targetMessageId) {
        if (immediateScrollRequestKey === requestKey) {
          // Reopening the active chat lands like a session open: rows measured after the jump
          // snap to the bottom until the follower settles instead of easing into view.
          immediateScrollRequestKey = null;
          bottomFollowResumePending = true;
        }
        performScroll({ force: true, immediate: true });
        startFollowLoop(sessionId);
        return;
      }
      queueMicrotask(() => {
        if (
          state.activeSessionId !== sessionId ||
          messageListScrollRequestKey() !== requestKey ||
          directScrollInputEpoch !== inputEpoch ||
          !autoScroll() ||
          (shouldAlignNewTurn && pendingNewTurnMessageId !== targetMessageId)
        ) {
          return;
        }
        if (shouldAlignNewTurn && startNewTurnAlignment(sessionId, targetMessageId)) return;
        if (startPendingAppendScrollTransition(sessionId)) return;
        // Detached sends already jumped before the append. Ease only their new content.
        performScroll({ force: true });
        startFollowLoop(sessionId);
      });
    }
  );

  let prevLoading = untrack(isLoading);
  let previousWorkingSessionId = untrack(() =>
    activeSessionWorking() ? state.activeSessionId : null
  );
  createEffect(
    () => [state.activeSessionId, activeSessionWorking()] as const,
    ([sessionId, working]) => {
      const completedSessionId = previousWorkingSessionId;
      previousWorkingSessionId = working ? sessionId : null;
      if (working || !sessionId || completedSessionId !== sessionId || !untrack(autoScroll)) return;

      queueMicrotask(() => {
        if (state.activeSessionId !== sessionId || activeSessionWorking() || !autoScroll()) return;
        startFollowLoop(sessionId, {
          observedStreaming: true,
          preserveNearBottomOffset: distanceFromBottom() <= 2,
        });
      });
    }
  );
  createEffect(
    () => {
      presentation.version();
      const replacementStreaming =
        !!state.streamingPartId || state.streamingText.length > 0 || presentation.canSmoothFollow();
      return replacementStreaming && exitingActivityPartKeys().size === 0;
    },
    (clear) => {
      if (clear) {
        if (activityExitSummaryAnchor)
          transferLoadingRowReserve(activityExitSummaryAnchor.sessionId);
        clearActivityExitSummaryAnchor();
      }
    }
  );
  createEffect(isLoading, (loading) => {
    if (!prevLoading && loading) {
      clearActivityExitSummaryAnchor();
    }
    if (prevLoading && !loading && untrack(autoScroll)) {
      const sessionId = untrack(() => state.activeSessionId);
      const summaryAnchor =
        activityExitSummaryAnchor?.sessionId === sessionId ? activityExitSummaryAnchor : null;
      const activityReserveOwnsCompletion = !!summaryAnchor;
      if (activityReserveOwnsCompletion) {
        startActivityExitSummaryObserver(summaryAnchor);
        if (initialScrollRafId) cancelAnimationFrame(initialScrollRafId);
        initialScrollRafId = 0;
        activeFollowLoopSessionId = null;
      }
      if (sessionId && newTurnReserveSessionId === sessionId) {
        pendingNewTurnMessageId = null;
        if (newTurnAlignmentRafId) cancelAnimationFrame(newTurnAlignmentRafId);
        newTurnAlignmentRafId = 0;
        newTurnReserveSessionId = null;
        if (!activityReserveOwnsCompletion) {
          // A short reply may still depend on this space. Removing it clamps the
          // viewport backward before the completion follow loop can restore it.
          appendBottomReserveTarget = containerRef?.scrollTop ?? 0;
          if (appendBottomReserveTarget > 0.5) reconcileAppendBottomReserve();
          else if (untrack(appendBottomReserve) > 0.5) setAppendBottomReserve(0);
        }
      }
      queueMicrotask(() => {
        if (!sessionId || state.activeSessionId !== sessionId) return;
        if (activityReserveOwnsCompletion) {
          let attempts = 0;
          const settle = () => {
            if (
              disposed ||
              !containerRef ||
              state.activeSessionId !== sessionId ||
              activityExitSummaryAnchor !== summaryAnchor
            ) {
              return;
            }
            const summaries = containerRef.querySelectorAll<HTMLElement>(
              '.assistant-activity-summary'
            );
            const summary = summaries[summaries.length - 1];
            if (!summary) return;
            restoreActivityExitSummaryAnchor(summaryAnchor);
            attempts += 1;
            if (attempts < 12) requestAnimationFrame(settle);
            else {
              clearActivityExitSummaryAnchor();
            }
          };
          settle();
          return;
        }
        if (startPendingAppendScrollTransition(sessionId)) return;
        const preserveNearBottomOffset = distanceFromBottom() <= 2;
        if (!preserveNearBottomOffset) performScroll();
        startFollowLoop(sessionId, { observedStreaming: true, preserveNearBottomOffset });
      });
    }
    prevLoading = loading;
  });

  const getModelChangeSegment = (
    entries: readonly MessageEntry[],
    providerMap: ReadonlyMap<string, (typeof state.providers)[number]>,
    initialPrevious: AssistantMessage | undefined
  ) => {
    const result = new Map<string, ModelChangeInfo>();
    let previous = initialPrevious;
    for (const msg of entries) {
      if (!isAssistantMessage(msg.info)) continue;
      // SAFETY: The surrounding shape or discriminator check establishes the AssistantMessage contract used below.
      const cur = msg.info as AssistantMessage;
      if (cur.mode === 'subagent') continue;
      if (msg.parts.some((part) => part.type === 'compaction')) continue;
      // Model-less status rows neither announce a switch nor replace the last known model.
      if (!cur.providerID || !cur.modelID) continue;
      if (
        previous &&
        (previous.providerID !== cur.providerID ||
          previous.modelID !== cur.modelID ||
          previous.variant !== cur.variant)
      ) {
        const previousProvider = providerMap.get(previous.providerID);
        const currentProvider = providerMap.get(cur.providerID);
        const fromProvider = previousProvider?.name || previous.providerID;
        const toProvider = currentProvider?.name || cur.providerID;
        const fromModel = formatModelName(
          previousProvider?.models[previous.modelID]?.name || previous.modelID
        );
        const toModel = formatModelName(currentProvider?.models[cur.modelID]?.name || cur.modelID);
        const fromReasoning = previous.variant
          ? formatVariantLabel(previous.variant)
          : modelSupportsReasoning(previous.providerID, previous.modelID, state.providers)
            ? 'Default'
            : 'No thinking';
        const toReasoning = cur.variant
          ? formatVariantLabel(cur.variant)
          : modelSupportsReasoning(cur.providerID, cur.modelID, state.providers)
            ? 'Default'
            : 'No thinking';
        const providerChanged = previous.providerID !== cur.providerID;
        const modelChanged = previous.modelID !== cur.modelID;
        const reasoningChanged = fromReasoning !== toReasoning;

        if (providerChanged || modelChanged || reasoningChanged) {
          const normalFrom = providerChanged
            ? formatLabelWithProvider(`${fromModel} ${fromReasoning}`, fromProvider)
            : `${fromModel} ${fromReasoning}`;
          const normalTo = providerChanged
            ? formatLabelWithProvider(`${toModel} ${toReasoning}`, toProvider)
            : modelChanged
              ? `${toModel} ${toReasoning}`
              : toReasoning;
          const narrowFrom = providerChanged
            ? formatLabelWithProvider(fromModel, fromProvider)
            : modelChanged
              ? fromModel
              : fromReasoning;
          const narrowTo = providerChanged
            ? formatLabelWithProvider(
                `${toModel}${reasoningChanged ? ` ${toReasoning}` : ''}`,
                toProvider
              )
            : modelChanged
              ? `${toModel}${reasoningChanged ? ` ${toReasoning}` : ''}`
              : toReasoning;
          result.set(msg.info.id, {
            normalFrom,
            normalTo,
            narrowFrom,
            narrowTo,
            from: formatLabelWithProvider(`${fromModel} ${fromReasoning}`, fromProvider),
            to: formatLabelWithProvider(`${toModel} ${toReasoning}`, toProvider),
          });
        }
      }
      previous = cur;
    }
    return { result, previous };
  };
  // Tracked so it is current whenever the version-driven tail pass reads it.
  const historyModelChangeSegments = chainHistorySegments<ReturnType<typeof getModelChangeSegment>>(
    (segment, previous) =>
      createMemo(() =>
        getModelChangeSegment(
          segment.entries(),
          new Map(state.providers.map((p) => [p.id, p])),
          previous?.().previous
        )
      )
  );
  const historyModelChanges = createMemo(() => ({
    result: historyModelChangeSegments.reduce(
      (merged, segment) => mergeSegmentMaps(merged, segment().result),
      new Map<string, ModelChangeInfo>()
    ),
    previous: historyModelChangeSegments.at(-1)!().previous,
  }));
  const modelChangeMap = createMemo(() => {
    messageInfoVersion();
    const providerMap = new Map(state.providers.map((p) => [p.id, p]));
    const tail = tailMessages();
    // Tracked: a new user record moves the boundary, and an untracked read in that flush
    // returns history from before the move and never reruns when it settles.
    const history = historyModelChanges();
    return untrack(() => {
      return mergeSegmentMaps(
        history.result,
        getModelChangeSegment(tail, providerMap, history.previous).result
      );
    });
  });

  const getTrailingFileEventSignatureSegment = (
    entries: readonly MessageEntry[],
    initialSignature: string | null
  ) => {
    const result = new Map<string, string | null>();
    let previousTrailingSignature = initialSignature;

    for (const msg of entries) {
      result.set(msg.info.id, previousTrailingSignature);

      if (!isAssistantMessage(msg.info)) {
        previousTrailingSignature = null;
        continue;
      }

      previousTrailingSignature = getTrailingFileEventSignature(msg.parts);
    }

    return { result, trailingSignature: previousTrailingSignature };
  };
  // Tracked so it is current whenever the version-driven tail pass reads it.
  const historyTrailingFileEventSignatureSegments = chainHistorySegments<
    ReturnType<typeof getTrailingFileEventSignatureSegment>
  >((segment, previous) =>
    createMemo(() =>
      getTrailingFileEventSignatureSegment(
        segment.entries(),
        previous?.().trailingSignature ?? null
      )
    )
  );
  const historyTrailingFileEventSignatures = createMemo(() => ({
    result: historyTrailingFileEventSignatureSegments.reduce(
      (merged, segment) => mergeSegmentMaps(merged, segment().result),
      new Map<string, string | null>()
    ),
    trailingSignature: historyTrailingFileEventSignatureSegments.at(-1)!().trailingSignature,
  }));
  const noTrailingFileEventSignatures = new Map<string, string | null>();
  const previousTrailingFileEventSignatureMap = createMemo(() => {
    // Grouped edits behave like other tools: a leading same-file edit keeps its own activity row
    // instead of collapsing into the previous step's edit.
    if (groupActiveEdits()) return noTrailingFileEventSignatures;
    messageStructureVersion();
    const tail = tailMessages();
    // Tracked for the same reason as modelChangeMap: a new user record moves the boundary.
    const history = historyTrailingFileEventSignatures();
    return untrack(() => {
      return mergeSegmentMaps(
        history.result,
        getTrailingFileEventSignatureSegment(tail, history.trailingSignature).result
      );
    });
  });
  // Combined counts for edit cards. Settled history keeps its results while the tail updates, and a
  // tail edit that collapses into a history card overrides that card's entry.
  const historyFileEditTotals = chainHistorySegments<ReturnType<typeof collectFileEditTotals>>(
    (segment, previous) =>
      createMemo((prior?: ReturnType<typeof collectFileEditTotals>) =>
        collectFileEditTotals(
          segment.entries(),
          previous?.().chain ?? null,
          prior?.totals,
          !groupActiveEdits()
        )
      )
  );
  const fileEditTotals = createMemo(
    (previous?: ReadonlyMap<string, FileEditTotals>) => {
      messageStructureVersion();
      const history = historyFileEditTotals.map((segment) => segment());
      const tail = tailMessages();
      const merge = !groupActiveEdits();
      return untrack(() =>
        mergeSegmentMaps(
          history.reduce<ReadonlyMap<string, FileEditTotals>>(
            (merged, segment) => mergeSegmentMaps(merged, segment.totals),
            new Map()
          ),
          collectFileEditTotals(tail, history.at(-1)?.chain ?? null, previous, merge).totals
        )
      );
    },
    { equals: sameFileEditTotalsMap }
  );
  createEffect(fileEditTotals, (totals) => publishFileEditTotals(totals));
  onCleanup(() => publishFileEditTotals(null));
  const inlineActivityRetention = createMemo<{
    sessionId: string | null;
    userMessageId: string | null;
    messageIds: ReadonlySet<string>;
    settledAssistantId?: string;
  }>((previous = { sessionId: null, userMessageId: null, messageIds: new Set<string>() }) => {
    const sessionId = state.activeSessionId;
    const turn = trailingAssistantTurn();
    const empty = {
      sessionId,
      userMessageId: null,
      messageIds: new Set<string>(),
    };
    if (!sessionId || messages().length === 0) return empty;
    const retainedMessageIds =
      previous.sessionId === sessionId ? previous.messageIds : new Set<string>();
    const retained = {
      sessionId,
      userMessageId: previous.sessionId === sessionId ? previous.userMessageId : null,
      messageIds: retainedMessageIds,
    };
    if (!turn || turn.assistantMessageIds.size === 0) return retained;

    const awaitingInput = isSessionAwaitingInput(sessionId);
    const treeWorking = isSessionTreeStatusWorking(sessionId);
    const settledWithError = !!turn.latestAssistant?.error && !treeWorking && !awaitingInput;
    if (settledWithError) return retained;
    // Busy can arrive before the new prompt's content. Only protect an answer we
    // already saw idle. A session opened while working still needs its inline edits.
    if (
      turn.latestAssistant?.time.completed &&
      turn.latestAssistant.finish === 'stop' &&
      retained.userMessageId !== turn.userMessageId &&
      ((!treeWorking && !awaitingInput) ||
        (previous.sessionId === sessionId &&
          previous.settledAssistantId === turn.latestAssistant.id))
    )
      return { ...retained, settledAssistantId: turn.latestAssistant.id };
    if (treeWorking || awaitingInput) {
      return {
        sessionId,
        userMessageId: turn.userMessageId,
        messageIds: new Set([...retainedMessageIds, ...turn.assistantMessageIds]),
      };
    }

    const sameTurnCompletedWhileOpen =
      previous.sessionId === sessionId &&
      previous.userMessageId === turn.userMessageId &&
      [...turn.assistantMessageIds].some((messageId) => retainedMessageIds.has(messageId)) &&
      !!turn.latestAssistant?.time.completed;
    return sameTurnCompletedWhileOpen
      ? {
          sessionId,
          userMessageId: turn.userMessageId,
          messageIds: new Set([...retainedMessageIds, ...turn.assistantMessageIds]),
        }
      : retained;
  });
  const keepInlineActivityMessageIds = createMemo(() => inlineActivityRetention().messageIds);
  const noInlineActivityMessageIds: ReadonlySet<string> = new Set();
  // `chat.groupActiveEdits` sends finished edits straight to Explored instead of retaining them.
  const inlineEditMessageIds = createMemo(() =>
    groupActiveEdits() ? noInlineActivityMessageIds : keepInlineActivityMessageIds()
  );
  // Toggling `chat.groupActiveEdits` moves every retained edit between its own row and Explored.
  // Capture geometry at the mutation boundary, as preview toggles do, so the reader stays put.
  let groupActiveEditsLayoutAnchor: VisibleScrollAnchor | null = null;
  onCleanup(
    onBeforeGroupActiveEditsPreferenceChange((grouped) => {
      groupActiveEditsLayoutAnchor = null;
      if (!containerRef?.isConnected) return;
      if (!autoScroll()) {
        groupActiveEditsLayoutAnchor =
          captureExactPaintedVisibleScrollAnchor(0, false, true) ??
          captureDetachedVisibleScrollAnchor(containerRef.scrollTop);
        return;
      }
      if (!grouped) return;
      const viewportTop = containerRef.getBoundingClientRect().top;
      const retained = keepInlineActivityMessageIds();
      const disappearing = new Set<HTMLElement>();
      for (const message of messages()) {
        if (!retained.has(message.info.id)) continue;
        const edits = message.parts.filter(
          (part): part is AssistantActivityPart =>
            isAssistantActivityPart(part) &&
            isAssistantEditActivityPart(part) &&
            shouldShowAssistantPartInline(part)
        );
        if (edits.length === 0) continue;
        // Prompts keep their edit inline. Reserve nothing rather than a stack that survives.
        if (
          edits.some(
            (part) =>
              part.type === 'tool' &&
              (getQuestionRequestForTool(part) || getPermissionMatchForTool(part))
          )
        )
          continue;
        const editKeys = new Set(edits.map((part) => `part:${part.id}`));
        const row = containerRef.querySelector<HTMLElement>(
          `[data-msg-id="${CSS.escape(message.info.id)}"]`
        );
        for (const element of row?.querySelectorAll<HTMLElement>('[data-assistant-render-key]') ??
          []) {
          const key = element.dataset.assistantRenderKey ?? '';
          if (!key.startsWith('file-edit-stack:') && !editKeys.has(key)) continue;
          // Removal above the viewport cannot clamp a bottom-pinned transcript backward.
          if (element.getBoundingClientRect().bottom <= viewportTop) continue;
          if (element.getClientRects().length) disappearing.add(element);
        }
        // A running edit was already painted, so it takes the tray now instead of after collection.
        if (!activeToolActivityMessageIds().has(message.info.id)) continue;
        for (const part of edits) {
          if (!isAssistantActivityPartRunning(part)) continue;
          claimAssistantItemReveal(part.messageID, `active-activity:${part.id}`);
          presentation.showActivity(getAssistantActivityPartKey(part));
        }
      }
      reserveBottomCollapseSpace(measureFlowItemCollapse(disappearing), containerRef.scrollTop, {
        captureSummary: false,
      });
    })
  );
  // Offscreen retained rows change height too. Mounted rows report their own resize, so
  // invalidate only placeholders, once per toggle.
  createEffect(groupActiveEdits, (grouped, previous) => {
    if (previous === undefined || previous === grouped) return;
    const anchor = groupActiveEditsLayoutAnchor;
    groupActiveEditsLayoutAnchor = null;
    const offscreenMessageIds = [...untrack(keepInlineActivityMessageIds)].filter((messageId) => {
      const row = mountedMessageRows.get(messageId);
      return !row?.isConnected || row.classList.contains('interactive-item-virtual-placeholder');
    });
    if (offscreenMessageIds.length === 0) return;
    scheduleChangedLayoutRowMeasurements(
      new Map(offscreenMessageIds.map((messageId) => [messageId, String(previous)])),
      new Map(offscreenMessageIds.map((messageId) => [messageId, String(grouped)])),
      anchor
    );
  });
  // Thoughts follow the same rule as file edits: whatever ran while this chat was open stays in place
  // through later prompts, and folds into Explored when the chat is reopened.
  const noThinkingMessageIds = noInlineActivityMessageIds;
  const inlineThinkingMessageIds = createMemo(() =>
    expandThinking() ? keepInlineActivityMessageIds() : noThinkingMessageIds
  );
  const streamingThinkingTurnKey = createMemo(() => {
    const sessionId = state.activeSessionId;
    const turn = trailingAssistantTurn();
    if (!expandThinking() || !sessionId || !turn || turn.assistantMessageIds.size === 0)
      return null;
    if (!isSessionTreeStatusWorking(sessionId) && !isSessionAwaitingInput(sessionId)) return null;

    const hasStreamingReasoning = messages().some(
      (message) =>
        turn.assistantMessageIds.has(message.info.id) &&
        message.parts.some((part) => part.type === 'reasoning' && part.time.end === undefined)
    );
    return hasStreamingReasoning ? `${sessionId}\u0000${turn.userMessageId}` : null;
  });
  const [autoExpandedThinkingTurnKey, setAutoExpandedThinkingTurnKey] = createSignal<string | null>(
    null
  );
  createEffect(streamingThinkingTurnKey, (turnKey) => {
    setAutoExpandedThinkingTurnKey(null);
    if (!turnKey) return;

    const timer = window.setTimeout(() => {
      setAutoExpandedThinkingTurnKey(turnKey);
    }, THINKING_AUTO_EXPAND_DELAY_MS);
    return () => window.clearTimeout(timer);
  });
  const expandedThinkingMessageIds = createMemo<ReadonlySet<string>>(() => {
    const turnKey = streamingThinkingTurnKey();
    return turnKey !== null && autoExpandedThinkingTurnKey() === turnKey
      ? (trailingAssistantTurn()?.assistantMessageIds ?? noThinkingMessageIds)
      : noThinkingMessageIds;
  });
  const historyThinkingLayoutSignatures = mergeHistorySegmentMaps(
    mapHistorySegments((segment) => {
      const expandedMessageIds = segment.restrictMessages(expandedThinkingMessageIds);
      return createMemo(() =>
        getThinkingLayoutSignatures(segment.entries(), showThinking(), expandedMessageIds())
      );
    })
  );
  const thinkingLayoutSignatures = createMemo(() =>
    mergeSegmentMaps(
      historyThinkingLayoutSignatures(),
      getThinkingLayoutSignatures(tailMessages(), showThinking(), expandedThinkingMessageIds())
    )
  );
  createRenderEffect(
    () => (state.remoteImages === 'off' ? 'off' : 'enabled'),
    (mode, previous) => {
      if (previous === undefined || mode === previous) return;
      // Capture before fixed image frames disappear. Invalidate offscreen rows too,
      // but scan Markdown candidates only on an explicit setting change, never on a delta.
      const anchor =
        containerRef?.isConnected && !autoScroll()
          ? captureDetachedVisibleScrollAnchor(containerRef.scrollTop)
          : null;
      const ids = untrack(messages)
        .filter((message) =>
          message.parts.some(
            (part) =>
              ((part.type === 'text' || part.type === 'reasoning') && part.text.includes('![')) ||
              (part.type === 'tool' &&
                part.state.status === 'completed' &&
                part.state.output.includes('!['))
          )
        )
        .map((message) => message.info.id);
      queueMicrotask(() =>
        scheduleChangedLayoutRowMeasurements(
          new Map(ids.map((id) => [id, previous])),
          new Map(ids.map((id) => [id, mode])),
          anchor
        )
      );
    }
  );
  let previousThinkingLayoutSignatures = new Map<string, string>();
  createEffect(thinkingLayoutSignatures, (current) => {
    const preferredAnchor = pendingThinkingLayoutAnchor;
    scheduleChangedLayoutRowMeasurements(
      previousThinkingLayoutSignatures,
      current,
      preferredAnchor
    );
    requestAnimationFrame(() => {
      if (pendingThinkingLayoutAnchor === preferredAnchor) {
        if (
          !widthResizeActive &&
          preferredAnchor &&
          untrack(widthResizePinnedMessageId) === preferredAnchor.messageId
        ) {
          setWidthResizePinnedMessageId(null);
          // Releasing the pin can hydrate a different virtual range in this same frame.
          restoreVisibleScrollAnchor(preferredAnchor);
        }
        pendingThinkingLayoutAnchor = null;
      }
    });

    previousThinkingLayoutSignatures = new Map(current);
  });
  // Retry states scan newest to oldest: the tail scan seeds the cached history scan.
  const tailAssistantRetryScan = createMemo(() => {
    messageInfoVersion();
    return scanAssistantRetryStates(tailMessages(), state.sessionStatus);
  });
  const retainRetryScanState = (scanState: Accessor<AssistantRetryScanState>) =>
    createMemo<AssistantRetryScanState>(scanState, { equals: sameAssistantRetryScanState });
  // Newest segment first: each older segment continues from the state its newer neighbor left.
  const historyAssistantRetryScans: Accessor<ReturnType<typeof scanAssistantRetryStates>>[] = [];
  let newerRetryScanState = retainRetryScanState(() => tailAssistantRetryScan().state);
  for (let index = historySegments.length - 1; index >= 0; index -= 1) {
    const segment = historySegments[index]!;
    const seed = newerRetryScanState;
    const scan = createMemo(() =>
      scanAssistantRetryStates(segment.entries(), state.sessionStatus, seed())
    );
    historyAssistantRetryScans[index] = scan;
    newerRetryScanState = retainRetryScanState(() => scan().state);
  }
  const historyAssistantRetryStates = createMemo(() =>
    historyAssistantRetryScans.reduceRight<Map<string, AssistantRetryState>>(
      (merged, scan) => mergeSegmentMaps(merged, scan().states),
      new Map()
    )
  );
  const assistantRetryStates = createMemo(() =>
    mergeSegmentMaps(tailAssistantRetryScan().states, historyAssistantRetryStates())
  );
  const getErrorDetailsLayoutSegment = (
    entries: readonly MessageEntry[],
    retries: ReadonlyMap<string, string>
  ) => {
    trackMessageBlockExpansionState();
    const expandedMessageIds = new Set(
      entries.flatMap((message) =>
        getMessageBlockExpanded(getAssistantErrorDetailsExpansionKey(message.info.id))
          ? [message.info.id]
          : []
      )
    );
    const signatures = getErrorDetailsLayoutSignatures(entries, expandedMessageIds);
    for (const [id, signature] of signatures) {
      signatures.set(id, `${signature}:${retries.get(id) ?? 'error'}`);
    }
    return signatures;
  };
  const historyErrorDetailsLayoutSignatures = mergeHistorySegmentMaps(
    mapHistorySegments((segment, index) =>
      createMemo(() =>
        getErrorDetailsLayoutSegment(segment.entries(), historyAssistantRetryScans[index]!().states)
      )
    )
  );
  const errorDetailsLayoutSignatures = createMemo(() => {
    const signatures = mergeSegmentMaps(
      historyErrorDetailsLayoutSignatures(),
      getErrorDetailsLayoutSegment(tailMessages(), tailAssistantRetryScan().states)
    );
    const actionMessageID = errorActionMessageID();
    if (actionMessageID && signatures.has(actionMessageID)) {
      signatures.set(
        actionMessageID,
        `${signatures.get(actionMessageID)}:action:${state.selectedModel?.providerID ?? ''}`
      );
    }
    return signatures;
  });
  let previousErrorDetailsLayoutSignatures = new Map<string, string>();
  createEffect(errorDetailsLayoutSignatures, (current) => {
    scheduleChangedLayoutRowMeasurements(previousErrorDetailsLayoutSignatures, current);
    previousErrorDetailsLayoutSignatures = new Map(current);
  });
  const projectCompactActivityMessages = (
    entries: readonly MessageEntry[],
    previousSignatures: ReadonlyMap<string, string | null>
  ) =>
    entries.map((message) =>
      isAssistantMessage(message.info)
        ? {
            info: message.info,
            parts: deduplicateFileEdits(
              collapseLeadingDuplicateFileEvents(
                message.parts,
                previousSignatures.get(message.info.id) ?? null
              )
            ),
          }
        : projectAutomaticActionMessage(message)
    );
  const historyCompactActivityMessages = mapHistorySegments((segment) => {
    const trailingFileEventSignatures = createMemo<ReadonlyMap<string, string | null>>(
      () => {
        const signatures = previousTrailingFileEventSignatureMap();
        const segmentIds = segment.messageIds();
        const restricted = new Map<string, string | null>();
        for (const [messageId, signature] of signatures) {
          if (segmentIds.has(messageId)) restricted.set(messageId, signature);
        }
        return restricted;
      },
      { equals: sameValues }
    );
    return createMemo(() =>
      projectCompactActivityMessages(segment.entries(), trailingFileEventSignatures())
    );
  });
  const tailCompactActivityMessages = createMemo(() =>
    projectCompactActivityMessages(tailMessages(), previousTrailingFileEventSignatureMap())
  );
  const compactActivityMessages = createMemo(() => [
    ...historyCompactActivityMessages.flatMap((segmentMessages) => segmentMessages()),
    ...tailCompactActivityMessages(),
  ]);
  const trailingActivityTurnState = createMemo<{
    sessionId: string | null;
    userMessageId: string | null;
    hasWorked: boolean;
    messageIds: ReadonlySet<string>;
  }>(
    (
      previous = {
        sessionId: null,
        userMessageId: null,
        hasWorked: false,
        messageIds: new Set<string>(),
      }
    ) => {
      const sessionId = state.activeSessionId;
      const turn = trailingAssistantTurn();
      const userMessageId = turn?.userMessageId ?? null;
      const working = activeSessionWorking();
      return {
        sessionId,
        userMessageId,
        hasWorked:
          working ||
          (previous.sessionId === sessionId &&
            previous.userMessageId === userMessageId &&
            previous.hasWorked),
        messageIds: turn?.assistantMessageIds ?? new Set<string>(),
      };
    }
  );
  const activeActivityMessageIds = createMemo<ReadonlySet<string>>(() => {
    if (!activeSessionWorking()) return new Set<string>();
    return trailingActivityTurnState().messageIds;
  });
  const activeToolActivityMessageIds = createMemo<ReadonlySet<string>>(() => {
    const turn = trailingActivityTurnState();
    return activeSessionWorking() || !turn.hasWorked ? turn.messageIds : new Set<string>();
  });
  createEffect(exitingActivityPartKeys, (keys) => {
    if (keys.size === 0) preserveActivityExitReserve();
  });

  // Read the shared state once per segment, not once per tool in each layout pass.
  const createCanCompactActivityPart = (
    keepEditInlineMessageIds: Accessor<ReadonlySet<string>>,
    keepReasoningInlineMessageIds: Accessor<ReadonlySet<string>>
  ) => {
    const predicate = createMemo(() => {
      const edits = keepEditInlineMessageIds();
      const reasoning = keepReasoningInlineMessageIds();
      const groupEdits = groupActiveEdits();
      const questions = questionRequestsByToolCall();
      const permissions = permissionRequestsByToolCall();
      const rootId = activeSessionRootId();
      const checkRequests = !state.messagesLoading && (questions.size > 0 || permissions.size > 0);
      return (part: AssistantActivityPart) => {
        if (!shouldShowAssistantPartInline(part)) return false;
        if (part.type === 'tool' && awaitingRejection(part)) return false;
        if (checkRequests && part.type === 'tool') {
          const key = getToolCallLookupKey(rootId, part.messageID, part.callID);
          if (key && (questions.has(key) || permissions.has(key))) return false;
        }
        return shouldCompactAssistantActivityPart(part, {
          keepEditInline: edits.has(part.messageID),
          keepReasoningInline: reasoning.has(part.messageID),
          groupActiveEdits: groupEdits,
        });
      };
    });
    return predicate;
  };
  const tailCompaction = createCanCompactActivityPart(
    inlineEditMessageIds,
    inlineThinkingMessageIds
  );
  const canCompactActivityPart = (part: AssistantActivityPart) => tailCompaction()(part);
  const historySegmentActivity = mapHistorySegments((segment, index) => {
    const compaction = createCanCompactActivityPart(
      segment.restrictMessages(inlineEditMessageIds),
      segment.restrictMessages(inlineThinkingMessageIds)
    );
    const activity = {
      ...historySegmentPresentation[index]!,
      activeMessageIds: segment.restrictMessages(activeActivityMessageIds),
      canCompact: (part: AssistantActivityPart) => compaction()(part),
    };
    // Compaction can leave completed steps of the active turn in history. Only a running
    // part in that turn needs the presentation queue's per-part membership lookup.
    const hasRunningActivity = createMemo(() => {
      const active = activity.activeMessageIds();
      return (
        active.size > 0 &&
        segment
          .entries()
          .some(
            (entry) =>
              active.has(entry.info.id) &&
              entry.parts.some(
                (part) => isAssistantActivityPart(part) && isAssistantActivityPartRunning(part)
              )
          )
      );
    });
    // Only settled history can skip per-part reads. Keep their reactive inputs subscribed
    // even when the new prefix has no tools, reasoning, or expanded groups.
    const settledPresentation = createMemo(() => {
      trackMessageBlockExpansionState();
      showThinking();
      compaction();
      activity.activeMessageIds();
      const streaming = activity.streaming();
      if (
        hasRunningActivity() ||
        activity.hiddenParts().size ||
        activity.visibleActive().size ||
        activity.retained().size ||
        activity.exiting().size ||
        streaming.partId !== null ||
        streaming.hiddenPartKeys?.size ||
        permissionRequestsByToolCall().size ||
        questionRequestsByToolCall().size
      )
        return null;
      return Symbol();
    });
    return { ...activity, settledPresentation };
  });
  const historyMessageRenderGeometrySignatures = mergeHistorySegmentMaps(
    mapHistorySegments((segment, index) => {
      return createMemo(() => {
        const context = {
          streaming: historySegmentActivity[index]!.streaming(),
          canCompact: historySegmentActivity[index]!.canCompact,
        };
        return new Map(
          segment
            .entries()
            .map((message) => [
              message.info.id,
              getMessageEntryRenderGeometrySignature(message, context),
            ])
        );
      });
    })
  );

  // Register geometry readers after their history memo exists, including during eager effect setup.
  createEffect(
    () => [messageStructureVersion(), messageInfoVersion()] as const,
    () => {
      // This pass owns structural and metadata changes; the next effect owns stream changes.
      untrack(() =>
        invalidateChangedZeroHeightRows(
          zeroHeightRenderGeometrySignatures.keys(),
          streamingLayoutProjection()
        )
      );
    }
  );

  let previousStreamingMessageId: string | null = null;
  createEffect(
    () => [streamingLayoutProjection(), streamingPart()?.messageID ?? null] as const,
    ([streaming, currentStreamingMessageId]) => {
      const candidateMessageIds = new Set<string>();
      if (previousStreamingMessageId) candidateMessageIds.add(previousStreamingMessageId);
      if (currentStreamingMessageId) candidateMessageIds.add(currentStreamingMessageId);
      previousStreamingMessageId = currentStreamingMessageId;

      invalidateChangedZeroHeightRows(candidateMessageIds, streaming);
    }
  );

  // Existing placeholders must hydrate when their row projection changes; newly prepended rows stay inert.
  let previousMessageRenderGeometrySignatures = new Map<string, string | null>();
  createEffect(messageStructureVersion, () => {
    // Compare the projections at structural boundaries, never on each token of prose.
    const current = untrack(() => {
      const signatures = new Map<string, string | null>(historyMessageRenderGeometrySignatures());
      for (const message of tailMessages()) {
        signatures.set(message.info.id, getMessageRenderGeometrySignature(message.info.id));
      }
      return signatures;
    });
    let changed = false;
    for (const [messageId, signature] of current) {
      if (
        !previousMessageRenderGeometrySignatures.has(messageId) ||
        previousMessageRenderGeometrySignatures.get(messageId) === signature
      ) {
        continue;
      }
      const row = mountedMessageRows.get(messageId);
      if (!row?.classList.contains('interactive-item-virtual-placeholder')) continue;
      measuredHeights.delete(messageId);
      estimatedRowHeights()?.delete(messageId);
      forcedVirtualContentMessageIds.add(messageId);
      markVirtualMetricsDirty(messageId);
      changed = true;
    }
    previousMessageRenderGeometrySignatures = current;
    if (changed) publishMeasurementVersion();
  });

  const presentationMessages = createMemo(() => {
    const turn = trailingAssistantTurn();
    let inTurn = false;
    return compactActivityMessages().filter((message) => {
      const isTurnAssistant = turn?.assistantMessageIds.has(message.info.id) ?? false;
      if (message.info.id === turn?.userMessageId || isTurnAssistant) inTurn = true;
      // Compaction paints outside assistant rows, but still ends preceding activity previews.
      // Keep it in transcript order without replacing the real prompt's presentation identity.
      return (
        isTurnAssistant ||
        (inTurn &&
          message.info.role === 'user' &&
          message.parts.some((part) => part.type === 'compaction'))
      );
    });
  });
  const presentationActivityGroups = createMemo(() =>
    getAssistantActivityGroupMap(presentationMessages(), canCompactActivityPart, (part) =>
      part.type === 'text' ? part.text.trim() !== '' : shouldShowAssistantPartInline(part)
    )
  );
  const expandedPresentationActivityKeys = createMemo(() => {
    trackMessageBlockExpansionState();
    const keys = new Set<string>();
    for (const group of new Set([...presentationActivityGroups().values()].flat())) {
      if (!getMessageBlockExpanded(group.key)) continue;
      for (const part of group.parts) {
        if (!isAssistantActivityPartRunning(part)) keys.add(getPresentationPartKey(part));
      }
    }
    return keys;
  });
  let previousPresentationLayout: Map<string, readonly string[]> | null = null;
  let previousPresentationStructureVersion = -1;
  createEffect(
    () => {
      const structureVersion = messageStructureVersion();
      const hidden = presentation.hiddenParts();
      const current = new Map(
        presentationMessages().map((message) => [
          message.info.id,
          message.parts.flatMap((part) => [
            `${part.id}:${hidden.has(getPresentationPartKey(part)) ? 'queued' : 'visible'}`,
            presentation.textForPart(part) ?? '',
          ]),
        ])
      );
      return { current, structureVersion };
    },
    ({ current, structureVersion }) => {
      if (
        previousPresentationLayout === null ||
        previousPresentationStructureVersion !== structureVersion
      ) {
        // Canonical structural changes already have a row reconciliation owner.
        previousPresentationStructureVersion = structureVersion;
        previousPresentationLayout = current;
        return;
      }
      const invalidated = new Map<string, string>();
      for (const messageId of new Set([...previousPresentationLayout.keys(), ...current.keys()])) {
        const before = previousPresentationLayout.get(messageId);
        const after = current.get(messageId);
        if (
          before?.length === after?.length &&
          before?.every((value, index) => value === after?.[index])
        )
          continue;
        const row = mountedMessageRows.get(messageId);
        // Mounted rows report actual Markdown commits through ResizeObserver. Offscreen caches must
        // become provisional when a queued suffix or standalone part is released without a server event.
        if (
          measuredHeights.has(messageId) &&
          (!row || row.classList.contains('interactive-item-virtual-placeholder'))
        ) {
          invalidated.set(messageId, 'presentation');
        }
      }
      previousPresentationLayout = current;
      if (invalidated.size > 0)
        untrack(() => scheduleChangedLayoutRowMeasurements(new Map(), invalidated));
    }
  );
  const [presentationHidden, setPresentationHidden] = createSignal(document.hidden);
  const motionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  const [reducedMotion, setReducedMotion] = createSignal(motionQuery?.matches ?? false);
  let lastVisibilityHidden = document.hidden;
  let bottomBeforeHide:
    | { sessionId: string | null; scrollHeight: number; clientHeight: number }
    | undefined;
  const onVisibilityChange = () => {
    // Native events can arrive back-to-back before the presentation signal commits.
    const wasHidden = lastVisibilityHidden;
    const hidden = document.hidden;
    lastVisibilityHidden = hidden;
    const canResumeFollow =
      autoScroll() &&
      !editingMessage() &&
      !diffFocusPauseActive &&
      !pointerScrollOwnershipActive &&
      !stickyNavigationOwnsScroll();
    if (hidden && !wasHidden && canResumeFollow && containerRef) {
      bottomBeforeHide = {
        sessionId: state.activeSessionId,
        scrollHeight: containerRef.scrollHeight,
        clientHeight: containerRef.clientHeight,
      };
    }
    if (canResumeFollow && (hidden || wasHidden)) {
      // Set this before flushing presentation so its layout corrections cannot ease.
      bottomFollowResumePending = true;
      bottomFollowMotion.reset();
      cancelAppendScrollTransition();
    }
    setPresentationHidden(hidden);
    const sessionId = state.activeSessionId;
    if (!hidden && wasHidden && canResumeFollow && sessionId) {
      performScroll({ immediate: true, visibilityRestore: true });
      startFollowLoop(sessionId);
    }
    if (!hidden) bottomBeforeHide = undefined;
  };
  const onMotionChange = () => setReducedMotion(motionQuery?.matches ?? false);
  document.addEventListener('visibilitychange', onVisibilityChange);
  motionQuery?.addEventListener?.('change', onMotionChange);
  onCleanup(() => {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    motionQuery?.removeEventListener?.('change', onMotionChange);
  });
  // Edits that already finished inline when `chat.groupActiveEdits` turns on were seen in full, so
  // they join Explored at once. Edits that finish later still preview like any other activity.
  const noSettledEditPartKeys: ReadonlySet<string> = new Set();
  const settledEditPartKeys = createMemo<ReadonlySet<string>>(() => {
    if (!groupActiveEdits()) return noSettledEditPartKeys;
    return untrack(() => {
      const keys = new Set<string>();
      for (const message of presentationMessages()) {
        for (const part of message.parts) {
          if (
            isAssistantActivityPart(part) &&
            isAssistantEditActivityPart(part) &&
            !isAssistantActivityPartRunning(part)
          )
            keys.add(getPresentationPartKey(part));
        }
      }
      return keys;
    });
  });
  const presentationSource = createMemo(() => {
    if (state.messagesLoading) {
      return null;
    }
    const turn = trailingActivityTurnState();
    const sessionId = state.activeSessionId;
    const entries = presentationMessages();
    const items: PresentationItem[] = [];
    // A history page can extend the same live turn. Only the new prefix is a snapshot;
    // keep the existing tail's queued text and concurrent live arrivals paced.
    const boundary = sessionId && getCurrentPendingHistoryAnchor(sessionId)?.firstMessageId;
    const firstLoadedIndex = boundary ? messageIndexById().get(boundary) : undefined;
    let historyItemCount = 0;
    const expandedActivityKeys = expandedPresentationActivityKeys();
    const settledEditKeys = settledEditPartKeys();
    const accumulateEdits = groupActiveEdits();
    for (const message of entries) {
      for (const part of message.parts) {
        const key = getPresentationPartKey(part);
        if (part.type === 'text') {
          const text =
            part.id === state.streamingPartId ? state.streamingText || part.text : part.text;
          items.push({
            key,
            partId: part.id,
            kind: 'text',
            text,
            streamingMessageId:
              part.time?.end === undefined &&
              message.info.role === 'assistant' &&
              !message.info.time.completed
                ? part.messageID
                : undefined,
          });
        } else if (isUnmatchedStepFilesPart(part)) {
          // Unexplained step changes group quietly; they never take a preview slot.
          continue;
        } else if (isAssistantActivityPart(part) && canCompactActivityPart(part)) {
          items.push({
            key,
            partId: part.id,
            kind: 'activity',
            running: isAssistantActivityPartRunning(part),
            animateExit: part.type === 'reasoning',
            settled: settledEditKeys.has(key),
            // Parallel edits in one step share a tray block instead of replacing each other.
            accumulateKey:
              accumulateEdits && isAssistantEditActivityPart(part)
                ? `edits:${part.messageID}`
                : undefined,
            startedAt:
              part.type === 'tool' && part.state.status === 'running'
                ? part.state.time.start
                : undefined,
            durationMs:
              part.type === 'tool' &&
              (part.state.status === 'completed' || part.state.status === 'error')
                ? Math.max(0, part.state.time.end - part.state.time.start)
                : undefined,
            active: (part.type === 'reasoning'
              ? activeActivityMessageIds()
              : activeToolActivityMessageIds()
            ).has(part.messageID),
            expanded: expandedActivityKeys.has(key),
          });
        } else if (shouldShowAssistantPartInline(part)) {
          items.push({ key, partId: part.id, kind: 'instant' });
        }
      }
      if (
        firstLoadedIndex &&
        (messageIndexById().get(message.info.id) ?? Infinity) < firstLoadedIndex
      ) {
        historyItemCount = items.length;
      }
    }
    return {
      scope: sessionId
        ? `${sessionId}\u0000${getSessionMessageWindowStateVersion(sessionId)}`
        : null,
      turn: turn.userMessageId,
      items,
      historyItemCount,
      live: turn.hasWorked || !!state.streamingPartId,
      // Grouping is final, so a tool grouped while hidden would stay missing after the view returns.
      // Reduced motion drops pacing and rotation, not the running tool itself.
      keepRunningVisible:
        presentationHidden() || reducedMotion() || hasActivePermission() || hasActiveQuestion(),
      immediate:
        presentationHidden() ||
        reducedMotion() ||
        hasActivePermission() ||
        hasActiveQuestion() ||
        entries.some((entry) => entry.info.role === 'assistant' && !!entry.info.error),
    };
  });
  createEffect(presentationSource, (input) => {
    if (!input || input.immediate) clearTraySpace();
    if (input) presentation.update(input);
    else presentation.reset();
  });
  type ActivitySegmentState = {
    activeMessageIds: Accessor<ReadonlySet<string>>;
    canCompact: (part: AssistantActivityPart) => boolean;
    hiddenParts: Accessor<ReadonlySet<string>>;
    visibleActive: Accessor<ReadonlySet<string>>;
    retained: Accessor<ReadonlySet<string>>;
    exiting: Accessor<ReadonlySet<string>>;
    streaming: Accessor<StreamingLayoutProjection>;
  };
  const tailActivitySegmentState: ActivitySegmentState = {
    activeMessageIds: activeActivityMessageIds,
    canCompact: canCompactActivityPart,
    hiddenParts: () => presentation.hiddenParts(),
    visibleActive: visibleActiveActivityPartKeys,
    retained: retainedActivityPartKeys,
    exiting: exitingActivityPartKeys,
    streaming: streamingLayoutProjection,
  };
  // Both segments preserve keys against the latest combined map, as one full pass would.
  let previousAssistantActivityGroupMap: ReadonlyMap<
    string,
    readonly AssistantActivityGroupInfo[]
  > = new Map();
  const getAssistantActivityGroupSegment = (
    activityMessages: readonly MessageEntry[],
    segment: ActivitySegmentState,
    claimedKeys?: ReadonlySet<string>
  ) => {
    trackMessageBlockExpansionState();
    const activeMessageIds = segment.activeMessageIds();
    const streaming = segment.streaming();
    const hiddenParts = segment.hiddenParts();
    const isBoundaryPart = (part: Part) =>
      isAssistantActivityPart(part) && segment.canCompact(part)
        ? false
        : part.type === 'text'
          ? hasVisibleProjectedText(part, streaming)
          : shouldShowAssistantPartInline(part);
    const isNormallyIncluded = (part: AssistantActivityPart) => {
      if (!segment.canCompact(part)) return false;
      const key = getAssistantActivityPartKey(part);
      if (hiddenParts.has(key)) return false;
      return (
        !isAssistantActivityPartRunning(part) ||
        !activeMessageIds.has(part.messageID) ||
        segment.visibleActive().has(key) ||
        // Stop groups the preview before the part ends. Late progress can make the
        // turn active again, but the grouped part no longer has a tray to return to.
        presentation.isGroupedActivity(key)
      );
    };
    const ownerIsTransitioning = (group: AssistantActivityGroupInfo) => {
      const ownerKey = `${group.ownerMessageId}\u0000${group.ownerPartId}`;
      return segment.retained().has(ownerKey) || segment.exiting().has(ownerKey);
    };
    // Every group is indexed under each message it spans, so this segment's own entries hold
    // every previous group that can match one of its parts.
    const previous = new Map<string, readonly AssistantActivityGroupInfo[]>();
    for (const message of activityMessages) {
      const groups = previousAssistantActivityGroupMap.get(message.info.id);
      if (groups) previous.set(message.info.id, groups);
    }
    return preserveAssistantActivityGroupKeys(
      getAssistantActivityGroupMap(activityMessages, isNormallyIncluded, isBoundaryPart),
      previous,
      { pinPreviousOwner: ownerIsTransitioning, claimedKeys }
    );
  };
  const getRenderEmptySegment = (
    activityMessages: readonly MessageEntry[],
    groups: ReadonlyMap<string, readonly AssistantActivityGroupInfo[]>,
    segment: ActivitySegmentState
  ) =>
    getRenderEmptyMessageIds(
      activityMessages,
      groups,
      (key) => getMessageBlockExpanded(key) ?? false,
      {
        delayed: segment.hiddenParts(),
        visibleActive: segment.visibleActive(),
        retained: segment.retained(),
        exiting: segment.exiting(),
      },
      segment.streaming()
    );
  // Each segment treats keys claimed by earlier groups as taken, as one full pass would.
  const historyActivity: Accessor<HistoryActivity>[] = [];
  let historyActivityGroupKeys: Accessor<ReadonlySet<string>> = () => new Set<string>();
  for (const index of historySegments.keys()) {
    const claimedKeys = historyActivityGroupKeys;
    const segment = historySegmentActivity[index]!;
    const activity = createMemo<HistoryActivity>((previous) => {
      trackMessageBlockExpansionState();
      const claimed = claimedKeys();
      return deriveHistoryActivity(
        previous,
        historySegments[index]!.entries(),
        historyCompactActivityMessages[index]!(),
        segment.settledPresentation(),
        claimed,
        previousAssistantActivityGroupMap,
        (entries) => getAssistantActivityGroupSegment(entries, segment, claimed),
        (entries, groups) => getRenderEmptySegment(entries, groups, segment)
      );
    });
    historyActivity.push(activity);
    historyActivityGroupKeys = createMemo<ReadonlySet<string>>(
      () =>
        new Set([
          ...claimedKeys(),
          ...[...activity().groups.values()].flatMap((segmentGroups) =>
            segmentGroups.map(({ key }) => key)
          ),
        ]),
      { equals: sameKeys }
    );
  }
  const historyAssistantActivityGroupMap = mergeHistorySegmentMaps(
    historyActivity.map((activity) => () => activity().groups)
  );
  const tailAssistantActivityGroupMap = createMemo(() =>
    getAssistantActivityGroupSegment(
      tailCompactActivityMessages(),
      tailActivitySegmentState,
      historyActivityGroupKeys()
    )
  );
  const assistantActivityGroupMap = createMemo(() => {
    const current = mergeSegmentMaps(
      historyAssistantActivityGroupMap(),
      tailAssistantActivityGroupMap()
    );
    previousAssistantActivityGroupMap = current;
    return current;
  });
  type ActivityGroupMaps = Record<
    'history' | 'tail' | 'combined',
    ReadonlyMap<string, readonly AssistantActivityGroupInfo[]>
  >;
  let previousActivityGroupMaps: ActivityGroupMaps = {
    history: new Map(),
    tail: new Map(),
    combined: new Map(),
  };
  createRenderEffect(
    () => {
      const previous = previousActivityGroupMaps;
      const current = assistantActivityGroupMap();
      const history = historyAssistantActivityGroupMap();
      const tail = tailAssistantActivityGroupMap();
      // Unchanged history keeps its group objects and keys, so only tail groups can disappear.
      const historyUnchanged = history === previous.history;
      const currentGroups = new Set([...(historyUnchanged ? tail : current).values()].flat());
      const currentKeys = new Set([...currentGroups].map(({ key }) => key));
      if (historyUnchanged) for (const key of historyActivityGroupKeys()) currentKeys.add(key);
      const currentPartKeys = new Set(
        [...currentGroups].flatMap((group) => group.parts.map(getAssistantActivityPartKey))
      );
      const disappearedKeys = new Set<string>();
      const previousGroups = historyUnchanged ? previous.tail : previous.combined;
      for (const group of new Set([...previousGroups.values()].flat())) {
        if (
          !currentKeys.has(group.key) &&
          group.parts.every((part) => currentPartKeys.has(getAssistantActivityPartKey(part)))
        ) {
          disappearedKeys.add(group.key);
        }
      }
      return { history, tail, combined: current, disappearedKeys };
    },
    ({ disappearedKeys, ...maps }) => {
      reserveCollapsedActivityGroupSpace(disappearedKeys);
      previousActivityGroupMaps = maps;
    }
  );
  const getCompactActivityDisclosureLayoutSegment = (
    groups: ReadonlyMap<string, readonly AssistantActivityGroupInfo[]>,
    segment: ActivitySegmentState
  ) => {
    trackMessageBlockExpansionState();
    return getCompactActivityDisclosureLayoutSignatures(
      groups,
      (key) => getMessageBlockExpanded(key) ?? false,
      (part) => {
        const key = getAssistantActivityPartKey(part);
        if (segment.visibleActive().has(key)) return 'active';
        if (segment.retained().has(key)) return 'retained';
        if (segment.exiting().has(key)) return 'exiting';
        return 'grouped';
      }
    );
  };
  const historyCompactActivityDisclosureLayoutSignatures = mergeHistorySegmentMaps(
    mapHistorySegments((_segment, index) =>
      createMemo(() =>
        getCompactActivityDisclosureLayoutSegment(
          historyActivity[index]!().groups,
          historySegmentActivity[index]!
        )
      )
    )
  );
  const compactActivityDisclosureLayoutSignatures = createMemo(() =>
    mergeSegmentMaps(
      historyCompactActivityDisclosureLayoutSignatures(),
      getCompactActivityDisclosureLayoutSegment(
        tailAssistantActivityGroupMap(),
        tailActivitySegmentState
      )
    )
  );
  let previousCompactActivityDisclosureLayoutSignatures = new Map<string, string>();

  createEffect(compactActivityDisclosureLayoutSignatures, (current) => {
    scheduleChangedLayoutRowMeasurements(
      previousCompactActivityDisclosureLayoutSignatures,
      current,
      undefined,
      'activity-group'
    );
    previousCompactActivityDisclosureLayoutSignatures = new Map(current);
  });

  const prefetchedMessages = createRecordSnapshots(() =>
    getPrefetchedSessionHistory(state.activeSessionId)
  );
  const assistantDialogMessages = createMemo(() => {
    messageStructureVersion();
    return mergeOlderHistory(canonicalMessageSnapshots(), prefetchedMessages());
  });

  const collectingLeadingDialogStats = createMemo(() => {
    const sessionId = state.activeSessionId;
    if (!sessionId || !isSessionHistoryTruncated(sessionId)) return false;
    const firstVisible = state.messages.find((entry) => entry.info.sessionID === sessionId);
    if (!firstVisible || firstVisible.info.role === 'user') return false;
    return !prefetchedMessages().some((entry) => entry.info.role === 'user');
  });

  const projectDialogSessions = () =>
    state.sessions.map((session) => ({
      id: session.id,
      parentID: session.parentID,
      title: session.title,
      time: { created: session.time.created },
      cost: session.cost,
      tokens: session.tokens
        ? { input: session.tokens.input, output: session.tokens.output }
        : undefined,
    }));
  // Settled dialogs are summarized per history segment and reused until something they read
  // changes: their messages, subagent runs, pauses, or the projected sessions.
  const dialogSessions = createMemo(projectDialogSessions, { equals: sameDialogSessions });
  const dialogChildRuns = createMemo<Map<string, Array<MessageEntry<AssistantMessage>>>>(
    () => {
      messageStructureVersion();
      const dialogMessages = assistantDialogMessages();
      return untrack(() => getChildRunsByParentId(dialogMessages));
    },
    { equals: sameChildRuns }
  );
  const dialogPauses = createMemo(
    () =>
      readSessionPauses(
        state.sessions.find((session) => session.id === state.activeSessionId)?.metadata
      ),
    {
      equals: (previous, next) =>
        previous.length === next.length &&
        previous.every(
          (pause, index) =>
            pause.messageId === next[index]!.messageId && pause.pausedAt === next[index]!.pausedAt
        ),
    }
  );
  const dialogFlushes = (entry: MessageEntry) =>
    flushesAssistantDialog(entry, state.activeSessionId ?? undefined);
  const dialogHistoryEnd = createMemo(() => {
    const dialogMessages = assistantDialogMessages();
    for (let index = dialogMessages.length - 1; index > 0; index -= 1) {
      if (dialogFlushes(dialogMessages[index]!)) return index;
    }
    return 0;
  });
  const dialogFrozenBoundary = createMemo<FrozenSegmentBoundary>(
    (previous = { entry: null, index: 0 }) =>
      getFrozenSegmentBoundary(
        assistantDialogMessages(),
        dialogHistoryEnd(),
        previous,
        dialogFlushes
      ),
    { equals: sameFrozenSegmentBoundary }
  );
  const dialogCreatedAt = (index: Accessor<number>) =>
    createMemo(() => assistantDialogMessages()[index()]?.info.time.created);
  const dialogFrozenNextCreated = dialogCreatedAt(() => dialogFrozenBoundary().index);
  const dialogHistoryNextCreated = dialogCreatedAt(dialogHistoryEnd);
  const dialogFrozenPrefix = createMemo(
    () => assistantDialogMessages().slice(0, dialogFrozenBoundary().index),
    { equals: sameEntries }
  );
  const dialogHistoryPrefix = createMemo(
    () => assistantDialogMessages().slice(0, dialogHistoryEnd()),
    { equals: sameEntries }
  );
  // First occurrences, matching the summary's own lookup over the full transcript.
  const firstEntriesById = (
    entries: readonly MessageEntry[],
    base = new Map<string, MessageEntry>()
  ) => {
    const entriesById = new Map(base);
    for (const entry of entries) {
      if (!entriesById.has(entry.info.id)) entriesById.set(entry.info.id, entry);
    }
    return entriesById;
  };
  const dialogFrozenEntriesById = createMemo(() => firstEntriesById(dialogFrozenPrefix()));
  const dialogHistoryEntriesById = createMemo(() =>
    firstEntriesById(
      dialogHistoryPrefix().slice(dialogFrozenBoundary().index),
      dialogFrozenEntriesById()
    )
  );
  const settledDialogOptions = () => ({
    sessions: dialogSessions(),
    primarySessionId: state.activeSessionId ?? undefined,
    collectLeadingSummaryStats: collectingLeadingDialogStats(),
    pauses: dialogPauses(),
    childRunsByParentId: dialogChildRuns(),
  });
  const frozenDialogSummaries = createMemo(() => {
    const end = dialogFrozenBoundary().index;
    const nextUserRequestCreated = dialogFrozenNextCreated();
    if (end === 0 || nextUserRequestCreated === undefined) {
      return new Map<string, AssistantDialogSummaryInfo>();
    }
    return getAssistantDialogSummaryMap(dialogFrozenPrefix(), undefined, {
      ...settledDialogOptions(),
      range: { start: 0, end, nextUserRequestCreated },
    });
  });
  const recentDialogSummaries = createMemo(() => {
    const start = dialogFrozenBoundary().index;
    const end = dialogHistoryEnd();
    const nextUserRequestCreated = dialogHistoryNextCreated();
    if (end <= start || nextUserRequestCreated === undefined) {
      return new Map<string, AssistantDialogSummaryInfo>();
    }
    return getAssistantDialogSummaryMap(dialogHistoryPrefix(), undefined, {
      ...settledDialogOptions(),
      entriesById: dialogFrozenEntriesById(),
      range: { start, end, nextUserRequestCreated },
    });
  });
  const tailAssistantDialogSummaryMap = createMemo(
    () => {
      messageStructureVersion();
      messageInfoVersion();
      const suppressTrailingSummary = trailingSummaryMessageId() === null;
      const sessions = projectDialogSessions();
      const dialogMessages = assistantDialogMessages();
      const collectLeadingSummaryStats = collectingLeadingDialogStats();
      const pauses = readSessionPauses(
        state.sessions.find((session) => session.id === state.activeSessionId)?.metadata
      );
      return untrack(() =>
        getAssistantDialogSummaryMap(dialogMessages, undefined, {
          sessions,
          primarySessionId: state.activeSessionId ?? undefined,
          suppressTrailingSummary,
          collectLeadingSummaryStats,
          pauses,
          entriesById: dialogHistoryEntriesById(),
          range: { start: dialogHistoryEnd(), end: dialogMessages.length },
        })
      );
    },
    { equals: sameValues }
  );
  const historyDialogSummaries = createMemo(() =>
    mergeSegmentMaps(frozenDialogSummaries(), recentDialogSummaries())
  );
  const assistantDialogSummaryMap = createMemo(() =>
    mergeSegmentMaps(historyDialogSummaries(), tailAssistantDialogSummaryMap())
  );
  const historyRenderEmptyMessageIds = () =>
    historyActivity.flatMap((activity) => [...activity().empty]);
  // Rows whose message content paints nothing, before row-local chrome is considered.
  const contentEmptyMessageIds = createMemo(
    () => {
      messageStructureVersion();
      trackMessageBlockExpansionState();
      return new Set([
        ...historyRenderEmptyMessageIds(),
        ...getRenderEmptySegment(
          tailCompactActivityMessages(),
          tailAssistantActivityGroupMap(),
          tailActivitySegmentState
        ),
      ]);
    },
    { equals: sameKeys }
  );
  // A model change on a row without visible content, such as a response interrupted before
  // its first output, introduces the next response. It follows that row's summary instead.
  const modelChangeAfterSummaryMessageIds = createMemo(
    () => {
      const contentEmpty = contentEmptyMessageIds();
      return new Set([...modelChangeMap().keys()].filter((id) => contentEmpty.has(id)));
    },
    { equals: sameKeys }
  );
  const trailingAssistantDialogSummary = createMemo<{
    message: MessageEntry;
    summary: AssistantDialogSummaryInfo;
  } | null>((previous) => {
    const messageId = trailingSummaryMessageId();
    if (!messageId) return null;
    // The summary must paint above the row's model change, so keep it in that measured row.
    if (modelChangeAfterSummaryMessageIds().has(messageId)) return null;
    const summary = assistantDialogSummaryMap().get(messageId);
    const visibleMessages = messages();
    const messageIndex = visibleMessages.findIndex((entry) => entry.info.id === messageId);
    const message = visibleMessages[messageIndex];
    // Manual compaction is a separate action after the completed turn. Keep
    // that turn's summary in its measured row, before the compaction action.
    if (
      visibleMessages
        .slice(messageIndex + 1)
        .some((entry) => entry.parts.some((part) => part.type === 'compaction' && !part.auto))
    ) {
      return null;
    }
    if (message && summary) return { message, summary };
    return previous?.message.info.id === messageId && message
      ? { message, summary: previous.summary }
      : null;
  });
  const historySessionProgressSegments = chainHistorySegments<SessionProgress>(
    (segment, previous) =>
      createMemo(() => collectSessionProgress(segment.entries(), segment.offset(), previous?.()))
  );
  const historySessionProgress = () => historySessionProgressSegments.at(-1)!();
  const sessionPauseMap = createMemo(() =>
    getSessionPauseMapFromProgress(
      state.sessions,
      collectSessionProgress(tailMessages(), historyMessages().length, historySessionProgress())
    )
  );
  const rowSessionPauseMap = createMemo(() => {
    const pauses = sessionPauseMap();
    if (editingMessage()) return pauses;
    const trailingId = trailingAssistantDialogSummary()?.message.info.id;
    if (!trailingId || !pauses.has(trailingId)) return pauses;
    const rowPauses = new Map(pauses);
    rowPauses.delete(trailingId);
    return rowPauses;
  });
  let previousPauseLayoutSignatures = new Map<string, string>();
  createEffect(
    () =>
      new Map(
        [...rowSessionPauseMap()].map(([messageId, pause]) => [
          messageId,
          `${pause.pausedAt}:${pause.resumed}`,
        ])
      ),
    (current) => {
      scheduleChangedLayoutRowMeasurements(previousPauseLayoutSignatures, current);
      previousPauseLayoutSignatures = current;
    }
  );
  // A string memo, so streaming structure changes do not rebuild the row summary map.
  const provisionalPromptAnchorId = createMemo(() => getMessageBeforeProvisionalUsers(messages()));
  const rowAssistantDialogSummaryMap = createMemo<Map<string, AssistantDialogSummaryInfo>>(
    (previous) => {
      const summaries = assistantDialogSummaryMap();
      if (editingMessage()) return summaries;
      const trailing = trailingAssistantDialogSummary();
      let rowSummaries = summaries;
      if (trailing && summaries.has(trailing.message.info.id)) {
        const withoutTrailing = new Map(summaries);
        withoutTrailing.delete(trailing.message.info.id);
        rowSummaries = withoutTrailing;
      }
      // A prompt first arrives as a metadata-only record, which marks the session busy and
      // suppresses the trailing dialog summary until its text arrives. Keep a summary this
      // row already painted for that window, so the row does not collapse and clamp scrolling.
      const retainedId = provisionalPromptAnchorId();
      const retained = retainedId ? previous?.get(retainedId) : undefined;
      if (
        !retainedId ||
        !retained ||
        rowSummaries.has(retainedId) ||
        trailing?.message.info.id === retainedId
      ) {
        return rowSummaries;
      }
      const withRetained = new Map(rowSummaries);
      withRetained.set(retainedId, retained);
      return withRetained;
    }
  );
  let previousModelChangeOrderLayoutSignatures = new Map<string, string>();
  createEffect(
    () => {
      const summaries = rowAssistantDialogSummaryMap();
      return new Map(
        [...modelChangeAfterSummaryMessageIds()]
          .filter((messageId) => summaries.has(messageId))
          .map((messageId) => [messageId, 'after-summary'])
      );
    },
    (current) => {
      scheduleChangedLayoutRowMeasurements(previousModelChangeOrderLayoutSignatures, current);
      previousModelChangeOrderLayoutSignatures = current;
    }
  );
  // The first prefix and the first render of a prepended page must agree on which
  // rows are empty. A later signal write would mount collapsed members for one pass.
  const knownZeroHeightMessageIds = createMemo<ReadonlySet<string>>(
    () => {
      const candidates = contentEmptyMessageIds();
      const modelChanges = modelChangeMap();
      const dialogSummaries = rowAssistantDialogSummaryMap();
      const pauses = rowSessionPauseMap();
      return new Set(
        [...candidates].filter(
          (messageId) =>
            !modelChanges.has(messageId) &&
            !dialogSummaries.has(messageId) &&
            !pauses.has(messageId)
        )
      );
    },
    { equals: sameKeys }
  );
  createEffect(knownZeroHeightMessageIds, (next, previous) => {
    if (!previous) return;
    untrack(() => {
      let forcedContentChanged = false;
      for (const messageId of previous) {
        if (next.has(messageId) || !messageIndexById().has(messageId)) continue;
        measuredHeights.delete(messageId);
        estimatedRowHeights()?.delete(messageId);
        zeroHeightRenderGeometrySignatures.delete(messageId);
        forcedVirtualContentMessageIds.add(messageId);
        markVirtualMetricsDirty(messageId);
        forcedContentChanged = true;
      }
      if (forcedContentChanged) publishMeasurementVersion();
    });
  });

  createEffect(
    () => (shouldMeasureRows() ? visibleRange() : null),
    (range) => {
      if (!range) return;
      queueMicrotask(() => {
        if (!shouldMeasureRows()) return;
        scheduleVisibleMeasurement();
        scheduleStickyPreviewGeometryRefresh();
      });
    }
  );
  // A short physical range can span hundreds of collapsed records. Reuse the existing
  // scan views and index tools only while a pending prompt needs its placement checked.
  const linkedToolCalls = createMemo(
    () => {
      messageStructureVersion();
      measurementVersion();
      const activePermissionMessageId = pendingPermissionSequence().activePermission?.messageID;
      const rendered = getRenderedMessages(
        messageSnapshots(),
        visibleRange(),
        shouldVirtualize(),
        (messageId) =>
          forcedVirtualContentMessageIds.has(messageId) ||
          viewportForcedVirtualContentMessageIds.has(messageId) ||
          displayedStickyUserMessagePreview()?.id === messageId ||
          searchNavigationTargetId() === messageId ||
          activePermissionMessageId === messageId ||
          editingMessage()?.messageId === messageId
      );
      return getLinkedToolCallKeys(rendered);
    },
    { lazy: true }
  );
  const standalonePermissions = createMemo(() => {
    if (state.messagesLoading) return [];
    const activePermission = pendingPermissionSequence().activePermission;
    if (!activePermission) return [];
    return getStandalonePermissionPrompts(
      untrack(() => state.messages),
      [activePermission],
      state.activeSessionId,
      linkedToolCalls()
    );
  });
  const standaloneQuestions = createMemo(() => {
    // Without a pending question, scrolling needn't index every tool in the rendered range.
    if (state.messagesLoading || state.questions.length === 0) return [];
    return getStandaloneQuestionPrompts(
      untrack(() => state.messages),
      state.questions,
      state.activeSessionId,
      linkedToolCalls()
    );
  });
  const getMessageBlockBoundarySegment = (
    activityMessages: readonly MessageEntry[],
    groups: ReadonlyMap<string, readonly AssistantActivityGroupInfo[]>,
    segment: ActivitySegmentState,
    rowIds: {
      renderEmpty: ReadonlySet<string>;
      modelChanges: ReadonlySet<string>;
      dialogSummaries: ReadonlySet<string>;
    }
  ) => {
    trackMessageBlockExpansionState();
    const waitingActivityPartKeys = new Set<string>();
    const trailingPermissionMessageIds = new Set<string>();
    const checkPermissions = !state.messagesLoading && permissionRequestsByToolCall().size > 0;
    for (const message of checkPermissions ? activityMessages : []) {
      if (!isAssistantMessage(message.info)) continue;
      for (const part of message.parts) {
        if (part.type !== 'tool') continue;
        const match = getPermissionMatchForTool(part);
        if (!match) continue;
        waitingActivityPartKeys.add(getAssistantActivityPartKey(part));
        if (!getQuestionRequestForTool(part) && match.isActive && match.isPrimaryOwner) {
          trailingPermissionMessageIds.add(message.info.id);
        }
      }
    }
    return getMessageBlockBoundaryMap(activityMessages, groups, {
      delayedActivityPartKeys: segment.hiddenParts(),
      expandedActivityGroup: (key) => getMessageBlockExpanded(key) ?? false,
      renderEmptyMessageIds: rowIds.renderEmpty,
      showThinking: showThinking(),
      streaming: segment.streaming(),
      visibleActiveActivityPartKeys: segment.visibleActive(),
      retainedActivityPartKeys: segment.retained(),
      trailingPermissionMessageIds,
      exitingActivityPartKeys: segment.exiting(),
      waitingActivityPartKeys,
      modelChangeMessageIds: rowIds.modelChanges,
      dialogSummaryMessageIds: rowIds.dialogSummaries,
    });
  };
  const historyMessageBlockBoundarySegments = mapHistorySegments((segment, index) => {
    const renderEmpty = segment.restrictMessages(knownZeroHeightMessageIds);
    const modelChanges = segment.restrictMessages(() => modelChangeMap().keys());
    const dialogSummaries = segment.restrictMessages(() => rowAssistantDialogSummaryMap().keys());
    const layout = createMemo<HistoryBoundaries>((previous) => {
      const activity = historyActivity[index]!();
      return deriveHistoryBoundaries(
        previous,
        activity,
        historyCompactActivityMessages[index]!(),
        {
          renderEmpty: renderEmpty(),
          modelChanges: modelChanges(),
          dialogSummaries: dialogSummaries(),
        },
        (entries, rows) =>
          getMessageBlockBoundarySegment(
            entries,
            activity.groups,
            historySegmentActivity[index]!,
            rows
          )
      );
    });
    return { renderEmpty, boundaries: () => layout().boundaries };
  });
  const historyMessageBlockBoundaryMap = mergeHistorySegmentMaps(
    historyMessageBlockBoundarySegments.map(({ boundaries }) => boundaries)
  );
  // Paced text can change without changing row boundaries. Compare the bounded tail before
  // merging it with history, so those updates do not copy and invalidate the full transcript.
  const tailMessageBlockBoundaryMap = createMemo(
    () =>
      getMessageBlockBoundarySegment(
        tailCompactActivityMessages(),
        tailAssistantActivityGroupMap(),
        tailActivitySegmentState,
        {
          renderEmpty: knownZeroHeightMessageIds(),
          modelChanges: new Set(modelChangeMap().keys()),
          dialogSummaries: new Set(rowAssistantDialogSummaryMap().keys()),
        }
      ),
    { equals: sameMessageBlockBoundaries }
  );
  const messageBlockBoundaryMap = createMemo(() =>
    mergeSegmentMaps(historyMessageBlockBoundaryMap(), tailMessageBlockBoundaryMap())
  );
  const historyBorderedAdjacency = chainHistorySegments<
    ReturnType<typeof getBorderedAdjacencyLayoutSegment>
  >((segment, previous) => {
    const index = historySegments.indexOf(segment);
    const { boundaries, renderEmpty } = historyMessageBlockBoundarySegments[index]!;
    return createMemo(() =>
      getBorderedAdjacencyLayoutSegment(
        segment.entries(),
        boundaries(),
        renderEmpty(),
        previous?.().lastVisible ?? null
      )
    );
  });
  const borderedAdjacencyLayoutSignatures = createMemo(() => {
    const history = historyBorderedAdjacency.map((adjacency) => adjacency());
    return [
      ...history.map(({ signatures }) => signatures),
      getBorderedAdjacencyLayoutSegment(
        tailMessages(),
        messageBlockBoundaryMap(),
        knownZeroHeightMessageIds(),
        history.at(-1)?.lastVisible ?? null
      ).signatures,
    ].reduce<Map<string, string>>(
      (merged, signatures) => mergeSegmentMaps(merged, signatures),
      new Map()
    );
  });
  let previousBorderedAdjacencyLayoutSignatures: Map<string, string> | null = null;

  createEffect(borderedAdjacencyLayoutSignatures, (current) => {
    if (previousBorderedAdjacencyLayoutSignatures === null) {
      previousBorderedAdjacencyLayoutSignatures = new Map(current);
      return;
    }
    scheduleChangedLayoutRowMeasurements(previousBorderedAdjacencyLayoutSignatures, current);
    previousBorderedAdjacencyLayoutSignatures = new Map(current);
  });
  const hasBuildAgent = createMemo(() => state.agents.some((agent) => agent.name === 'build'));
  const [jumpToLatestPress, setJumpToLatestPress] = createSignal<{
    pointerId: number;
    button: HTMLButtonElement;
  } | null>(null);
  const showJumpToLatest = createMemo(() => {
    if (autoScroll() || messages().length === 0) return false;
    if (editingMessage()) return false;
    if (jumpToLatestPress()?.button.isConnected) return true;
    // Reactive triggers for the DOM-based distance read below; measurement
    // version covers content growing below the viewport without scrolling.
    scrollTop();
    viewportHeight();
    measurementVersion();
    trackLayoutVersion();
    return distanceFromBottom() > JUMP_TO_LATEST_MIN_HIDDEN_CONTENT_PX;
  });
  const readActiveTurnState = () => {
    scrollTop();
    stickyPreviewGeometryVersion();
    viewportHeight();
    measurementVersion();
    trackLayoutVersion();
    const visibleIds = new Set<string>();
    const groupIds = messagePromptGroupIds();
    const navigationTargetId = activeTurnNavigationTargetId();
    const sticky = stickyUserMessagePreviewCandidate();
    const visibleMessages = messageSnapshots();
    if (visibleMessages.length === 0) return { primary: null, visibleIds };
    const container = containerRef;
    let firstVisibleIndex: number | null = null;
    if (container) {
      const containerBounds = container.getBoundingClientRect();
      const visibleTop = containerBounds.top + getMessageJumpTopInset();
      const containerBottom = containerBounds.bottom;
      const range = visibleRange();
      const scanStart = shouldVirtualize() ? Math.max(0, range.coreStart - 1) : 0;
      const scanEnd = shouldVirtualize()
        ? Math.min(visibleMessages.length, range.coreEnd + 1)
        : visibleMessages.length;
      for (let index = scanStart; index < scanEnd; index += 1) {
        const entry = visibleMessages[index]!;
        const row = mountedMessageRows.get(entry.info.id);
        if (!row) continue;
        const bubble = row.querySelector<HTMLElement>('.chat-turn-content');
        if (!bubble) continue;
        const bounds = bubble.getBoundingClientRect();
        if (bounds.bottom <= visibleTop || bounds.top >= containerBottom) continue;
        firstVisibleIndex ??= index;
        const groupId = groupIds.get(entry.info.id);
        if (groupId) visibleIds.add(groupId);
      }
    }
    if (firstVisibleIndex === null && shouldVirtualize()) {
      firstVisibleIndex = getFirstVisibleMessageIndexFromVirtualMetrics({
        metrics: virtualMetrics(),
        scrollTop: getVirtualScrollTop(stickyPreviewScrollTop() || scrollTop()),
      });
    }
    const viewportTurnId = getActiveTurnMessageId(
      visibleMessages,
      firstVisibleIndex,
      sticky?.id ?? null,
      turnNavigationPreviews()[0]?.id ?? null
    );
    const primary = getActiveTurnNavigationMessageId(
      turnNavigationPreviews(),
      viewportTurnId ? (promptGroupFirstMessageIds().get(viewportTurnId) ?? viewportTurnId) : null,
      navigationTargetId
        ? (promptGroupFirstMessageIds().get(navigationTargetId) ?? navigationTargetId)
        : null
    );
    return { primary, visibleIds };
  };
  // Streaming publishes scroll and measurement changes several times per delta. Rail markers
  // rerun only when the primary turn or the set of highlighted turns actually changes.
  const activeTurnState = createMemo(readActiveTurnState, {
    equals: (previous, next) =>
      previous.primary === next.primary && sameKeys(previous.visibleIds, next.visibleIds),
  });

  async function waitForMessageRow(
    preview: { id: string },
    isCurrent: () => boolean = () => true
  ): Promise<HTMLElement | null> {
    finishWidthResizeNow();
    const container = containerRef;
    if (!container) return null;
    const sessionId = state.activeSessionId;
    const findRow = () => {
      const row = mountedMessageRows.get(preview.id);
      return row?.classList.contains('interactive-item-virtual-placeholder') ? undefined : row;
    };
    let previousMeasurementVersion = -1;
    let settleFrames = 0;
    while (state.activeSessionId === sessionId && isCurrent()) {
      const messageIndex = messages().findIndex((entry) => entry.info.id === preview.id);
      if (messageIndex < 0) return null;

      const row = findRow();
      if (!row) {
        previousMeasurementVersion = -1;
        if (shouldVirtualize()) {
          const metrics = virtualMetrics();
          const nextScrollTop =
            getContainerScrollTopForVirtualOffset(metrics.prefix.at(messageIndex) ?? 0) -
            getMessageJumpTopInset();
          container.scrollTop = nextScrollTop;
          setScrollTop(nextScrollTop);
          setStickyPreviewScrollTop(nextScrollTop);
        }
        settleFrames += 1;
        if (settleFrames >= STICKY_NAVIGATION_SETTLE_FRAME_LIMIT) return null;
        await waitForAnimationFrame();
        continue;
      }

      if (shouldMeasureRows()) alignMountedMessage(preview);

      const currentMeasurementVersion = measurementVersion();
      if (
        currentMeasurementVersion === previousMeasurementVersion ||
        settleFrames >= STICKY_NAVIGATION_SETTLE_FRAME_LIMIT - 1
      )
        return row;
      previousMeasurementVersion = currentMeasurementVersion;
      settleFrames += 1;
      await waitForAnimationFrame();
    }
    return null;
  }

  function alignMountedMessage(preview: { id: string }): boolean {
    const row = mountedMessageRows.get(preview.id);
    if (!row || row.classList.contains('interactive-item-virtual-placeholder')) return false;
    const target = row.querySelector<HTMLElement>('.user-message-card, .chat-turn-content') ?? row;
    if (containerRef && target) {
      const containerRect = containerRef.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const offset = targetRect.top - containerRect.top - getMessageJumpTopInset();
      if (Math.abs(offset) > 0.5) setPreservedScrollTop(containerRef.scrollTop + offset);
      return true;
    }
    row.scrollIntoView({ block: 'start' });
    return true;
  }

  function navigateToMountedMessage(preview: { id: string }): boolean {
    disengageBottomFollow();
    const aligned = alignMountedMessage(preview);
    if (aligned) {
      directMovementAnchor = null;
      rememberTurnNavigationAnchor(preview.id);
      animateTurnNavigationDestination(preview.id);
    }
    const currentPreview = untrack(stickyUserMessagePreview);
    if (aligned && currentPreview?.id === preview.id) {
      setStickyUserMessagePreview(null);
      previousStickyPreviewId = preview.id;
      previousStickyPreviewBounds = null;
    }
    return aligned;
  }

  function rememberTurnNavigationAnchor(messageId: string) {
    const target = getStickyUserMessageSourceElement(messageId);
    const row = mountedMessageRows.get(messageId);
    const containerRect = containerRef?.getBoundingClientRect();
    rememberDetachedVisibleAnchor(
      target && row && containerRect
        ? {
            messageId,
            element: target,
            top: target.getBoundingClientRect().top - containerRect.top,
            messageTop: row.getBoundingClientRect().top - containerRect.top,
            topPad: visibleRange().topPad,
          }
        : captureMessageScrollAnchor(messageId)
    );
  }

  function animateTurnNavigationDestination(messageId: string) {
    if (pendingTurnNavigationAnimationMessageId !== messageId) return;
    pendingTurnNavigationAnimationMessageId = null;
    const target = mountedMessageRows
      .get(messageId)
      ?.querySelector<HTMLElement>('.user-message-card');
    if (!target) return;
    const animationEpoch = ++turnNavigationAnimationEpoch;
    target.classList.remove('turn-navigation-destination');
    void target.offsetWidth;
    target.classList.add('turn-navigation-destination');
    const clear = () => {
      if (turnNavigationAnimationEpoch === animationEpoch) {
        target.classList.remove('turn-navigation-destination');
      }
    };
    target.addEventListener('animationend', clear, { once: true });
    setTimeout(clear, 1_000);
  }

  function handleStickyPreviewClick(preview: StickyUserMessagePreview) {
    if (stickyNavigationOwnsScroll()) cancelStickyNavigation();
    pendingWheelResizeAnchor = null;
    pendingTurnNavigationAnimationMessageId = preview.id;
    setActiveTurnNavigationTargetId(preview.id);
    finishWidthResizeNow();
    resumeAutoScrollAfterDiffFocus = false;
    disengageBottomFollow();
    if (messages().some((entry) => entry.info.id === preview.id)) {
      const settleEpoch = ++stickyJumpSettleEpoch;
      setStickyNavigationInProgress(true);
      const clearNavigation = () => {
        if (stickyJumpSettleEpoch !== settleEpoch) return;
        setStickyNavigationInProgress(false);
      };
      if (!navigateToMountedMessage(preview)) {
        void waitAndNavigateToMessage(preview, () => stickyJumpSettleEpoch === settleEpoch).finally(
          clearNavigation
        );
      } else if (shouldMeasureRows()) {
        const sessionId = state.activeSessionId;
        if (sessionId) {
          void settleMountedStickyPreviewJump(preview, sessionId, settleEpoch).finally(
            clearNavigation
          );
        } else {
          clearNavigation();
        }
      } else {
        clearNavigation();
      }
      return;
    }
    const sessionId = state.activeSessionId;
    if (sessionId) {
      const jump = {
        sessionId,
        preview,
        windowVersion: getSessionMessageWindowStateVersion(sessionId),
      };
      setPendingStickyJump(jump);
      void loadAndScrollToStickyPreview(jump);
    } else {
      setActiveTurnNavigationTargetId(null);
    }
  }

  async function settleMountedStickyPreviewJump(
    preview: { id: string },
    sessionId: string,
    settleEpoch: number
  ) {
    let stableFrames = 0;
    for (let attempt = 0; attempt < STICKY_NAVIGATION_SETTLE_FRAME_LIMIT; attempt += 1) {
      await waitForAnimationFrame();
      if (state.activeSessionId !== sessionId || stickyJumpSettleEpoch !== settleEpoch) return;

      const container = containerRef;
      const target = getStickyUserMessageSourceElement(preview.id);
      const row = mountedMessageRows.get(preview.id);
      if (!container || !target || !row) return;
      const targetRect = target.getBoundingClientRect();
      const offset =
        targetRect.top - container.getBoundingClientRect().top - getMessageJumpTopInset();
      if (Math.abs(offset) <= 0.5) {
        stableFrames += 1;
        if (stableFrames >= 2) {
          // The first alignment can synchronously remeasure the virtual core. Remember the
          // final painted destination, not that earlier position, for subsequent width reflow.
          rememberTurnNavigationAnchor(preview.id);
          return;
        }
        continue;
      }

      stableFrames = 0;
      setPreservedScrollTop(container.scrollTop + offset);
    }
    rememberTurnNavigationAnchor(preview.id);
  }

  function getMessageJumpTopInset() {
    if (!trackRef) return 8;
    const value = getComputedStyle(trackRef).getPropertyValue('--latest-user-message-sticky-gap');
    return Number.parseFloat(value) || 8;
  }

  async function waitAndNavigateToMessage(
    preview: { id: string },
    isCurrent?: () => boolean
  ): Promise<boolean> {
    disengageBottomFollow();
    if (!(await waitForMessageRow(preview, isCurrent))) return false;

    let stableMeasurementFrames = 0;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      if (isCurrent && !isCurrent()) return false;
      if (!navigateToMountedMessage(preview)) {
        stableMeasurementFrames = 0;
        await waitForAnimationFrame();
        continue;
      }

      const previousMeasurementVersion = measurementVersion();
      await waitForAnimationFrame();
      stableMeasurementFrames =
        measurementVersion() === previousMeasurementVersion ? stableMeasurementFrames + 1 : 0;
      if (stableMeasurementFrames >= 2) return true;
    }

    if (isCurrent && !isCurrent()) return false;
    return navigateToMountedMessage(preview);
  }

  async function handleSearchNavigate(messageId: string) {
    cancelStickyNavigation();
    const sessionId = state.activeSessionId;
    if (!sessionId) return;
    const windowVersion = getSessionMessageWindowStateVersion(sessionId);
    const epoch = ++stickyJumpSettleEpoch;
    const isCurrent = () =>
      !disposed &&
      state.activeSessionId === sessionId &&
      stickyJumpSettleEpoch === epoch &&
      getSessionMessageWindowStateVersion(sessionId) === windowVersion;
    setSearchNavigationTargetId(messageId);
    setStickyNavigationInProgress(true);
    pendingWheelResizeAnchor = null;
    resumeAutoScrollAfterDiffFocus = false;
    finishWidthResizeNow();
    disengageBottomFollow();
    const loadingOwner = { windowVersion };
    try {
      if (!messages().some((entry) => entry.info.id === messageId)) {
        setLoadingOlderHistory(sessionId, true, loadingOwner);
        while (isCurrent() && !messages().some((entry) => entry.info.id === messageId)) {
          const cursor = getSessionHistoryCursor(sessionId);
          if (!cursor) break;
          const loaded = await loadOlderSessionHistoryPage(sessionId);
          if (!loaded && getSessionHistoryCursor(sessionId) === cursor) break;
        }
      }
      if (!isCurrent()) return;
      if (!messages().some((entry) => entry.info.id === messageId)) {
        throw new Error('Could not load this message. Reopen search to retry.');
      }
      const aligned = await waitAndNavigateToMessage({ id: messageId }, isCurrent);
      if (!isCurrent()) return;
      if (!aligned) throw new Error('Could not navigate to this message. Try again.');
      clearTimeout(searchDestinationTimer);
      searchDestination?.classList.remove('session-search-destination');
      searchDestination = getStickyUserMessageSourceElement(messageId) ?? null;
      searchDestination?.classList.add('session-search-destination');
      searchDestinationTimer = setTimeout(() => {
        searchDestination?.classList.remove('session-search-destination');
        searchDestination = null;
      }, 1000);
    } finally {
      setLoadingOlderHistory(sessionId, false, loadingOwner);
      if (isCurrent()) {
        setStickyNavigationInProgress(false);
        setSearchNavigationTargetId(null);
      }
    }
  }

  async function loadAndScrollToStickyPreview(jump: {
    sessionId: string;
    preview: StickyUserMessagePreview;
    windowVersion: number;
    loadingOwner?: HistoryLoadingOwner;
  }) {
    const { sessionId, preview, windowVersion } = jump;
    const releaseLoadingOwner = () => {
      if (!jump.loadingOwner) return;
      setLoadingOlderHistory(sessionId, false, jump.loadingOwner);
      delete jump.loadingOwner;
    };
    const clearPendingJump = () => {
      releaseLoadingOwner();
      if (activeStickyJump !== jump) return;
      setPendingStickyJump(null);
    };
    const isCurrentJump = () =>
      activeStickyJump === jump &&
      state.activeSessionId === sessionId &&
      getSessionMessageWindowStateVersion(sessionId) === windowVersion;
    const historyLoad = activeOlderHistoryLoads.get(sessionId);
    if (
      historyLoad?.generation === activeSessionGeneration &&
      historyLoad.windowVersion === windowVersion
    ) {
      await historyLoad.promise;
    }
    if (!isCurrentJump()) {
      clearPendingJump();
      return;
    }

    const needsHistory = !messages().some((entry) => entry.info.id === preview.id);
    if (needsHistory && !loadingOlderHistory(sessionId)) {
      jump.loadingOwner = { windowVersion };
      setLoadingOlderHistory(sessionId, true, jump.loadingOwner);
    }
    if (needsHistory) {
      try {
        let staleRetryCount = 0;
        while (isCurrentJump() && !messages().some((entry) => entry.info.id === preview.id)) {
          const cursorBeforeLoad = getSessionHistoryCursor(sessionId);
          const loaded = await loadOlderSessionHistoryPage(sessionId);
          if (!isCurrentJump()) break;
          if (!loaded) {
            if (
              staleRetryCount >= 2 ||
              getSessionHistoryCursor(sessionId) !== cursorBeforeLoad ||
              !isSessionHistoryTruncated(sessionId) ||
              isSessionHistoryLoadFailed(sessionId)
            ) {
              break;
            }
            staleRetryCount += 1;
            await Promise.resolve();
            continue;
          }
          staleRetryCount = 0;
        }
      } finally {
        releaseLoadingOwner();
      }
    }
    if (!isCurrentJump()) {
      clearPendingJump();
      return;
    }
    try {
      const ready = await waitForMessageRow(preview, isCurrentJump);
      if (!ready || !isCurrentJump()) return;
      await waitForAnimationFrame();
      if (isCurrentJump()) {
        const settleEpoch = ++stickyJumpSettleEpoch;
        await waitAndNavigateToMessage(
          preview,
          () => isCurrentJump() && stickyJumpSettleEpoch === settleEpoch
        );
      }
    } finally {
      clearPendingJump();
    }
  }

  function loadingOlderHistory(sessionId = state.activeSessionId) {
    return (
      !!sessionId &&
      loadingOlderHistoryOwners().get(sessionId)?.windowVersion ===
        getSessionMessageWindowStateVersion(sessionId)
    );
  }

  function setLoadingOlderHistory(sessionId: string, loading: boolean, owner: HistoryLoadingOwner) {
    setLoadingOlderHistoryOwners((current) => {
      const currentOwner = current.get(sessionId);
      if (loading ? currentOwner === owner : currentOwner !== owner) {
        return current;
      }
      const next = new Map(current);
      if (loading) next.set(sessionId, owner);
      else next.delete(sessionId);
      return next;
    });
  }

  function resetPendingHistoryGeneration() {
    activeSessionGeneration += 1;
    heldPrependHeadId = undefined;
    pendingTurnNavigationAnimationMessageId = null;
    setActiveTurnNavigationTargetId(null);
    historyAnchorSettleOwner = null;
    for (const pendingAnchor of pendingOlderHistoryAnchors.values()) {
      pendingAnchor.invalidated = true;
      pendingAnchor.releaseAlignment?.();
    }
    pendingOlderHistoryAnchors.clear();
    activeOlderHistoryLoads.clear();
    setLoadingOlderHistoryOwners(new Map<string, HistoryLoadingOwner>());
  }

  function invalidatePendingHistoryRestoration(sessionId = state.activeSessionId) {
    if (!sessionId) return;
    const pendingAnchor = pendingOlderHistoryAnchors.get(sessionId);
    if (pendingAnchor) {
      pendingAnchor.invalidated = true;
      pendingAnchor.releaseAlignment?.();
    }
  }

  function handleLoadOlderHistory(options?: {
    requireExactFill?: boolean;
  }): Promise<void> | undefined {
    const sessionId = state.activeSessionId;
    const container = containerRef;
    if (!sessionId || !container) return;
    const generation = activeSessionGeneration;
    const windowVersion = getSessionMessageWindowStateVersion(sessionId);
    const existing = activeOlderHistoryLoads.get(sessionId);
    if (existing?.generation === generation && existing.windowVersion === windowVersion) {
      return existing.promise;
    }
    if (loadingOlderHistory(sessionId) && (!existing || existing.windowVersion === windowVersion)) {
      return;
    }
    const loadingOwner: HistoryLoadingOwner = { windowVersion };
    // A prefetched page can publish synchronously. Let the native wheel/scroll event finish first,
    // then capture history ownership before the cached page is allowed to mutate the DOM.
    const load = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() =>
      loadOlderHistoryPreservingScroll(
        sessionId,
        generation,
        windowVersion,
        loadingOwner,
        container,
        options?.requireExactFill === true
      )
    );
    const activeLoad = {
      generation,
      windowVersion,
      promise: load,
      initialFill: options?.requireExactFill === true,
    };
    activeOlderHistoryLoads.set(sessionId, activeLoad);
    const clearActiveLoad = () => {
      if (activeOlderHistoryLoads.get(sessionId) === activeLoad) {
        activeOlderHistoryLoads.delete(sessionId);
      }
    };
    void load.then(clearActiveLoad, clearActiveLoad);
    return load;
  }

  async function loadOlderHistoryPreservingScroll(
    sessionId: string,
    generation: number,
    windowVersion: number,
    loadingOwner: HistoryLoadingOwner,
    container: HTMLDivElement,
    requireExactFill: boolean
  ): Promise<void> {
    const isCurrentWindow = () =>
      generation === activeSessionGeneration &&
      state.activeSessionId === sessionId &&
      getSessionMessageWindowStateVersion(sessionId) === windowVersion;
    if (!isCurrentWindow()) return;
    markSessionHistoryLoadFailed(sessionId, false);
    const anchor = captureVisibleScrollAnchor({ preferStableRenderItem: true });
    const pendingAnchor: PendingOlderHistoryAnchor = {
      anchor,
      firstMessageId: messageIds()[0],
      anchorIndex: anchor ? messageIndexById().get(anchor.messageId) : undefined,
      generation,
      invalidated: false,
      owner: 'history' as const,
      previousScrollHeight: container.scrollHeight,
      previousScrollTop: container.scrollTop,
      ownershipEpoch: userScrollOwnershipEpoch,
      inputEpoch: directScrollInputEpoch,
      windowVersion,
    };
    pendingOlderHistoryAnchors.set(sessionId, pendingAnchor);
    setLoadingOlderHistory(sessionId, true, loadingOwner);
    let settleOwner: typeof historyAnchorSettleOwner = null;
    let historyRestoreRafId = 0;
    const initialMessageIds = messageIds();
    const historyStructureChanged = () => messageIds() !== initialMessageIds;
    const canAlignHistoryAnchor = () =>
      isCurrentWindow() &&
      pendingOlderHistoryAnchors.get(sessionId) === pendingAnchor &&
      !pendingAnchor.invalidated &&
      userScrollOwnershipEpoch === pendingAnchor.ownershipEpoch &&
      (!settleOwner || historyAnchorSettleOwner === settleOwner);
    let historyMutationObserver: MutationObserver | null = null;
    let historyAlignmentReleased = false;
    const releaseHistoryAlignment = () => {
      if (historyAlignmentReleased) return;
      historyAlignmentReleased = true;
      if (historyRestoreRafId) {
        cancelAnimationFrame(historyRestoreRafId);
        historyRestoreRafId = 0;
      }
      historyMutationObserver?.disconnect();
      if (pendingAnchor.releaseAlignment === releaseHistoryAlignment) {
        pendingAnchor.releaseAlignment = undefined;
      }
    };
    historyMutationObserver = new MutationObserver(() => {
      if (!canAlignHistoryAnchor()) {
        releaseHistoryAlignment();
        return;
      }
      if (!historyStructureChanged()) return;
      measureVisibleItems();
      restorePendingHistoryAnchorIfMounted();
      // The first mounted row can restore while Solid is still flushing the prepended range.
      // Recheck after that update turn so the complete reconciled geometry is aligned pre-paint.
      queueMicrotask(() => {
        if (canAlignHistoryAnchor()) restorePendingHistoryAnchorIfMounted();
      });
    });
    if (trackRef) historyMutationObserver.observe(trackRef, { childList: true, subtree: true });
    pendingAnchor.releaseAlignment = releaseHistoryAlignment;
    const keepHistoryAnchorAlignedBeforePaint = () => {
      historyRestoreRafId = requestAnimationFrame(() => {
        historyRestoreRafId = 0;
        if (!canAlignHistoryAnchor()) {
          releaseHistoryAlignment();
          return;
        }
        if (historyStructureChanged()) {
          measureVisibleItems();
          restorePendingHistoryAnchorIfMounted();
        }
        keepHistoryAnchorAlignedBeforePaint();
      });
    };
    keepHistoryAnchorAlignedBeforePaint();
    try {
      const exactRowsFillViewport = (ids: readonly string[]) => {
        let exactHeight = 0;
        for (const messageId of ids) {
          exactHeight += measuredHeights.get(messageId) ?? 0;
          if (exactHeight >= container.clientHeight - 1) return true;
        }
        return false;
      };
      const hydrateUntilExactFill = async (ids: readonly string[]) => {
        if (exactRowsFillViewport(ids)) return true;
        const unknownIds = ids.filter(
          (messageId) =>
            !measuredHeights.has(messageId) && !knownZeroHeightMessageIds().has(messageId)
        );
        let forcedIds: string[] = [];
        try {
          for (
            let offset = 0;
            offset < unknownIds.length;
            offset += INITIAL_HISTORY_HYDRATION_BATCH_SIZE
          ) {
            for (const messageId of forcedIds) forcedVirtualContentMessageIds.delete(messageId);
            forcedIds = unknownIds
              .slice(offset, offset + INITIAL_HISTORY_HYDRATION_BATCH_SIZE)
              .filter((messageId) => !forcedVirtualContentMessageIds.has(messageId));
            for (const messageId of forcedIds) forcedVirtualContentMessageIds.add(messageId);
            setMeasurementVersion((version) => version + 1);
            await waitForAnimationFrame();
            if (!isCurrentWindow()) return false;
            measureVisibleItems();
            if (exactRowsFillViewport(ids)) return true;
          }
          return false;
        } finally {
          for (const messageId of forcedIds) forcedVirtualContentMessageIds.delete(messageId);
          if (forcedIds.length > 0) setMeasurementVersion((version) => version + 1);
        }
      };
      let loadedAnyPage = false;
      let staleRetryCount = 0;
      while (true) {
        if (!isCurrentWindow()) return;
        const cursorBeforeLoad = getSessionHistoryCursor(sessionId);
        const idsBefore = messageIds();
        const loaded = await loadOlderSessionHistoryPage(sessionId, {
          prefetchBoundaryPrompts: !requireExactFill,
        });
        if (!isCurrentWindow()) return;
        if (!loaded) {
          if (
            staleRetryCount >= 2 ||
            getSessionHistoryCursor(sessionId) !== cursorBeforeLoad ||
            !isSessionHistoryTruncated(sessionId) ||
            isSessionHistoryLoadFailed(sessionId)
          ) {
            return;
          }
          staleRetryCount += 1;
          await Promise.resolve();
          continue;
        }

        loadedAnyPage = true;
        staleRetryCount = 0;
        const idsAfter = messageIds();
        const structureChanged =
          idsBefore.length !== idsAfter.length ||
          idsBefore.some((messageId, index) => messageId !== idsAfter[index]);
        if (!isSessionHistoryTruncated(sessionId)) break;
        if (structureChanged && container.scrollHeight > container.clientHeight + 1) {
          if (!requireExactFill) break;
          if (!shouldVirtualize() || (await hydrateUntilExactFill(idsAfter))) break;
        }
      }
      if (!loadedAnyPage) return;
      settleOwner = { sessionId, generation, windowVersion };
      historyAnchorSettleOwner = settleOwner;
      const canRestoreAnchor = () =>
        isCurrentWindow() &&
        historyAnchorSettleOwner === settleOwner &&
        !!containerRef &&
        !nativeScrollbarActive &&
        !stickyNavigationOwnsScroll() &&
        pendingOlderHistoryAnchors.get(sessionId) === pendingAnchor &&
        !pendingAnchor.invalidated &&
        userScrollOwnershipEpoch === pendingAnchor.ownershipEpoch;
      // The pinned range contains the old viewport. Replace provisional prefix heights and align
      // its stable render item synchronously so the browser never paints the estimated position.
      measureVisibleItems();
      restorePendingHistoryAnchorIfMounted();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await waitForAnimationFrame();
        if (!canRestoreAnchor()) return;
        measureVisibleItems();
        restorePendingHistoryAnchorIfMounted();
      }
      if (!canRestoreAnchor()) return;
      const currentContainer = containerRef;
      if (!currentContainer) return;
      if (!restoreVisibleScrollAnchor(pendingAnchor.anchor, { useMessageOffsetFallback: true })) {
        const heightDelta = currentContainer.scrollHeight - pendingAnchor.previousScrollHeight;
        setPreservedScrollTop(pendingAnchor.previousScrollTop + Math.max(0, heightDelta));
      }
    } finally {
      releaseHistoryAlignment();
      if (
        settleOwner &&
        historyAnchorSettleOwner === settleOwner &&
        userScrollOwnershipEpoch === pendingAnchor.ownershipEpoch &&
        directScrollInputEpoch === pendingAnchor.inputEpoch &&
        !pendingAnchor.invalidated
      ) {
        virtualPlaceholderReleaseBlockedUntil = Number.NEGATIVE_INFINITY;
      }
      if (settleOwner && historyAnchorSettleOwner === settleOwner) {
        historyAnchorSettleOwner = null;
      }
      if (pendingOlderHistoryAnchors.get(sessionId) === pendingAnchor) {
        pendingOlderHistoryAnchors.delete(sessionId);
      }
      setLoadingOlderHistory(sessionId, false, loadingOwner);
    }
  }

  const hydratingSession = () =>
    state.messagesLoading ||
    (!!state.activeSessionId && initialPositioningSessionId() === state.activeSessionId);

  // These renderer-local marks include the existing geometry/viewport-fill hold.
  // They observe readiness without shortening it or taking scroll ownership.
  let measuredHydration = false;
  createEffect(hydratingSession, (hydrating) => {
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Test renderers may omit the browser Performance Timeline API.
    if (typeof performance.mark !== 'function' || typeof performance.measure !== 'function') return;
    if (hydrating && !measuredHydration) {
      performance.clearMarks('varro.transcript.hydration-start');
      performance.clearMarks('varro.transcript.ready');
      performance.clearMeasures('varro.transcript.hydration');
      performance.mark('varro.transcript.hydration-start');
      measuredHydration = true;
    } else if (!hydrating && measuredHydration) {
      performance.mark('varro.transcript.ready');
      performance.measure(
        'varro.transcript.hydration',
        'varro.transcript.hydration-start',
        'varro.transcript.ready'
      );
      measuredHydration = false;
    }
  });

  return (
    <div class="interactive-list-shell min-h-0 flex-1">
      <SessionSearch
        sessionId={state.activeSessionId}
        directory={
          state.sessions.find((session) => session.id === state.activeSessionId)?.directory
        }
        messages={messages()}
        loading={state.messagesLoading}
        onNavigate={handleSearchNavigate}
        onClose={() => {
          if (searchNavigationTargetId()) cancelStickyNavigation();
        }}
      />
      <Show when={hydratingSession()}>
        <div class="chat-messages-loading" role="status" aria-label="Loading messages">
          <span class="chat-messages-loading-dot" />
          <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.3s' }} />
          <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.6s' }} />
        </div>
      </Show>
      <div
        ref={containerRef}
        class={`interactive-list min-h-0 flex-1 overflow-y-auto${showModelPicker() ? ' showing-model-picker' : ''}${autoScroll() || shouldMeasureRows() || loadingOlderHistory() || exitingActivityPartKeys().size > 0 ? ' managed-scroll-anchor' : ''}${editingMessage() ? ' editing-message' : ''}${hydratingSession() && messages().length > 0 ? ' is-session-hydrating' : ''}`}
        role="log"
        tabindex={0}
        aria-live="polite"
        aria-label="Chat messages"
        data-diff-overlay={hasExpandedDiffOverlay() ? 'true' : undefined}
        data-repaint-virtual-scroll={shouldVirtualize() ? virtualScrollRepaint : undefined}
        data-compact-history={
          knownZeroHeightMessageIds().size >= VIRTUALIZE_THRESHOLD && !(autoScroll() && isLoading())
            ? ''
            : undefined
        }
        data-first-loaded-message-id={messages()[0]?.info.id}
        onClick={(event) => {
          if (!shouldShowEmptyChat() || state.messagesLoading) return;
          if (event.target instanceof Element && event.target.closest('button, .chat-shortcuts'))
            return;
          requestComposerFocus();
        }}
        onScroll={onScroll}
      >
        <div
          ref={trackRef}
          class={`interactive-list-track${shouldVirtualize() ? ' virtualized' : ''}${editingMessage() ? ' editing-message' : ''}`}
        >
          <Show when={displayedStickyUserMessagePreview()}>
            {(preview) => (
              <StickyUserMessagePreviewCard
                preview={preview()}
                steering={steeringMessageIds().has(preview().id)}
                parts={messages()[messageIndexById().get(preview().id) ?? -1]?.parts}
                sentAt={messages()[messageIndexById().get(preview().id) ?? -1]?.info.time.created}
                showSentTimestamp={
                  showPromptNumbers() || workedSummaryPromptMessageId() === preview().id
                }
                suppressTimestampAnimation={suppressTimestampAnimations()}
                promptNumber={
                  promptNumbersVisible() ? promptNumberLabels().get(preview().id) : undefined
                }
                promptContinuation={promptGroupFirstMessageIds().get(preview().id) !== preview().id}
                loading={pendingStickyJump()?.preview.id === preview().id}
                onClick={handleStickyPreviewClick}
                onGeometryChange={handleStickyPreviewGeometryChange}
                onUserMessageHoverChange={handleWorkedSummaryHoverChange}
              />
            )}
          </Show>
          <Show
            when={
              !state.pendingSessionSelectionId &&
              (messages().length > 0 || rewindHidesLoadedHistory()) &&
              showTruncatedHistoryBanner()
            }
          >
            <Show
              when={historyLoadFailed()}
              fallback={
                <div
                  class={`message-history-banner${loadingOlderHistory() ? ' is-loading' : ''}`}
                  aria-hidden="true"
                />
              }
            >
              <div class="message-history-banner is-error" role="alert">
                <span class="message-history-banner-error-text">
                  Couldn't load earlier messages
                </span>
                <button
                  type="button"
                  class="message-history-banner-retry"
                  disabled={loadingOlderHistory()}
                  onClick={() => void handleLoadOlderHistory()}
                >
                  {loadingOlderHistory() ? 'Retrying…' : 'Retry'}
                </button>
              </div>
            </Show>
          </Show>
          <Show
            when={!state.pendingSessionSelectionId && messages().length > 0}
            fallback={
              <Show when={!state.messagesLoading && shouldShowEmptyChat()}>
                <EmptyChat />
              </Show>
            }
          >
            <VirtualizedContent
              presentation={presentation}
              messages={messages()}
              modelChangeMap={modelChangeMap()}
              modelChangeAfterSummaryMessageIds={modelChangeAfterSummaryMessageIds()}
              sessionPauseMap={rowSessionPauseMap()}
              promptNumberMap={promptNumberMap()}
              promptNumberLabels={promptNumberLabels()}
              steeringMessageIds={steeringMessageIds()}
              promptGroupFirstMessageIds={promptGroupFirstMessageIds()}
              messagePromptGroupIds={messagePromptGroupIds()}
              hoveredTurnId={hoveredTurnId()}
              onTurnHoverChange={handleTurnHoverChange}
              onResponseHoverChange={handleResponseHoverChange}
              showPromptNumbers={promptNumbersVisible()}
              showSentTimestamps={showPromptNumbers()}
              revealedSentTimestampMessageId={workedSummaryPromptMessageId()}
              revealedWorkedSummaryPromptMessageId={workedSummaryPromptMessageId()}
              showWorkedSummaryTimes={showPromptNumbers()}
              suppressTimestampAnimations={suppressTimestampAnimations()}
              lastAssistantID={lastAssistantID()}
              errorActionMessageID={errorActionMessageID()}
              quotaResetMessageId={props.quotaResetSection?.messageId()}
              assistantRetryStates={assistantRetryStates()}
              outerListVirtualized={shouldVirtualize()}
              previousTrailingFileEventSignatureMap={previousTrailingFileEventSignatureMap()}
              assistantDialogSummaryMap={rowAssistantDialogSummaryMap()}
              isFinalAssistantMessage={(messageId) => {
                // A terminal step does not finish the turn until execution and
                // its queued presentation have settled.
                if (structurallyTrailingFinalResponseCandidateMessageId() === messageId) {
                  return (
                    state.activeSessionId !== null &&
                    !activeSessionWorking() &&
                    !waitingForBackground() &&
                    trailingFinalResponseMessageId() === messageId
                  );
                }
                return assistantDialogSummaryMap().has(messageId);
              }}
              assistantActivityGroupMap={assistantActivityGroupMap()}
              messageBlockBoundaryMap={messageBlockBoundaryMap()}
              retainedActivityPartKeys={renderedRetainedActivityPartKeys()}
              exitingActivityPartKeys={renderedExitingActivityPartKeys()}
              visibleActiveActivityPartKeys={renderedVisibleActiveActivityPartKeys()}
              groupedActiveActivityPartKeys={visibleActiveActivityPartKeys()}
              inlineThinkingMessageIds={inlineThinkingMessageIds()}
              expandedThinkingMessageIds={expandedThinkingMessageIds()}
              hasBuildAgent={hasBuildAgent()}
              latestPlanImplementationMessageId={latestPlanImplementationMessageId()}
              visibleRange={visibleRange()}
              virtualMetrics={shouldVirtualize() ? virtualMetrics() : undefined}
              renderEmptyMessageIds={knownZeroHeightMessageIds()}
              forceVirtualContent={(messageId) => {
                measurementVersion();
                return (
                  forcedVirtualContentMessageIds.has(messageId) ||
                  viewportForcedVirtualContentMessageIds.has(messageId) ||
                  displayedStickyUserMessagePreview()?.id === messageId ||
                  searchNavigationTargetId() === messageId ||
                  pendingPermissionSequence().activePermission?.messageID === messageId ||
                  editingMessage()?.messageId === messageId
                );
              }}
              canReleaseVirtualPlaceholders={() =>
                performance.now() >= virtualPlaceholderReleaseBlockedUntil &&
                !pointerScrollOwnershipActive &&
                !stickyNavigationOwnsScroll() &&
                !editingMessage()
              }
              claimMessageEntrance={claimMessageEntrance}
              claimAssistantItemReveal={claimAssistantItemReveal}
              observeMeasuredRow={observeMeasuredRow}
              questionRequestForTool={getQuestionRequestForTool}
              permissionMatchForTool={getPermissionMatchForTool}
              awaitingRejection={awaitingRejection}
              onWorkedSummaryHoverChange={handleWorkedSummaryHoverChange}
              onUserMessageHoverChange={handleWorkedSummaryHoverChange}
            />
          </Show>
          <Show when={!editingMessage()}>
            <PendingActionRows
              questions={standaloneQuestions()}
              permissions={standalonePermissions()}
              permissionPosition={pendingPermissionSequence().position}
              permissionTotal={pendingPermissionSequence().total}
            />
          </Show>
          <Show
            when={!editingMessage() ? trailingAssistantDialogSummary() : null}
            fallback={
              <Show when={reserveLoadingRow() && !editingMessage() && !!state.activeSessionId}>
                <LoadingRow
                  compacting={isSessionCompacting()}
                  waiting={waitingForBackground()}
                  keepThinking={managedChildWorking()}
                  toolsRunning={waitingForTools()}
                  waitingStartedAt={backgroundWorkStartedAt()}
                  waitingCommand={backgroundWorkLead()?.command}
                  waitingKind={backgroundWorkLead()?.kind}
                  waitingSessionID={backgroundWorkLead()?.sessionID}
                  waitingStuck={backgroundWorkStuck()}
                  waitingSubagents={runningSubagentTitles()}
                  turnStartedAt={loadingTurnStartedAt()}
                  elapsedStartedAt={loadingElapsedStartedAt()}
                  visible={!state.messagesLoading && showLoadingRow()}
                  collapsed={
                    !!props.quotaResetSection?.messageId() ||
                    standaloneQuestions().length > 0 ||
                    hasVisibleActivityTrayRows() ||
                    holdingTraySpace() ||
                    transferredLoadingRowSessionId() === state.activeSessionId
                  }
                />
              </Show>
            }
          >
            {(trailing) => (
              <div class="interactive-item-container interactive-response interactive-loading-row trailing-assistant-summary-row">
                <AssistantDialogSummaryForMessage
                  summary={trailing().summary}
                  pause={sessionPauseMap().get(trailing().message.info.id)}
                  msg={trailing().message}
                  hasBuildAgent={hasBuildAgent()}
                  latestPlanImplementationMessageId={latestPlanImplementationMessageId()}
                  onWorkedSummaryHoverChange={handleWorkedSummaryHoverChange}
                  showCompletedTime={
                    showPromptNumbers() ||
                    workedSummaryPromptMessageId() === trailing().summary.promptMessageId
                  }
                  suppressTimestampAnimation={suppressTimestampAnimations()}
                />
              </div>
            )}
          </Show>
          <FollowupSuggestions
            onRestoreStart={() => {
              const sessionId = state.activeSessionId;
              if (!sessionId || initialPositioningSessionId() !== sessionId || !autoScroll())
                return;
              // Keep the existing loading cover until the cache lookup and final geometry settle.
              // Do not hide an already-open transcript or hold it while generating new suggestions.
              const restore = { sessionId };
              setInitialFollowupRestore(restore);
              return () => {
                if (initialFollowupRestore() === restore) setInitialFollowupRestore(null);
              };
            }}
            finalMessageId={
              !activeSessionWorking() && !waitingForBackground() && !subagentsWorking()
                ? trailingFinalResponseMessageId()
                : null
            }
            turnId={trailingAssistantTurn()?.userMessageId ?? null}
            working={activeSessionWorking()}
            blocked={
              !!editingMessage() ||
              hasActiveQuestion() ||
              hasActivePermission() ||
              isSessionCompacting() ||
              isLoading() ||
              state.queuedMessages.some(
                (item) => item.sessionId === state.activeSessionId && !item.paused
              )
            }
          />
          <Show when={props.quotaResetSection?.messageId()}>
            <section class="chat-quota-reset-section" aria-label="Quota reset">
              {props.quotaResetSection?.render()}
            </section>
          </Show>
          <Show when={appendBottomReserve() > 0.5}>
            <div
              class="append-scroll-bottom-reserve"
              style={{ height: `${appendBottomReserve()}px` }}
              aria-hidden="true"
            />
          </Show>
          <Show when={activityExitBottomReserve() > 0.5}>
            <div
              class="activity-exit-bottom-reserve"
              style={{ height: `${activityExitBottomReserve()}px` }}
              aria-hidden="true"
            />
          </Show>
        </div>
      </div>
      <Show
        when={turnNavigationPreviews().length > 1 && !editingMessage() && !hasExpandedDiffOverlay()}
      >
        <TurnNavigationRail
          turns={turnNavigationPreviews()}
          numbering={absolutePromptNumbersReady() ? promptNumbers() : undefined}
          activeTurnId={activeTurnState().primary}
          visibleTurnIds={activeTurnState().visibleIds}
          hoveredTurnId={hoveredNavigationTurnId()}
          onTurnHoverChange={handleDotHoverChange}
          loadingTurnId={pendingStickyJump()?.preview.id}
          onSelect={handleStickyPreviewClick}
        />
      </Show>
      <ChatContentBottomFade />
      <Show when={showJumpToLatest() && !hasExpandedDiffOverlay()}>
        <Tooltip content="Scroll to latest message">
          <button
            type="button"
            class="jump-to-latest-button"
            aria-label="Scroll to latest message"
            onPointerDown={(event) => {
              if (event.button === 0)
                setJumpToLatestPress({ pointerId: event.pointerId, button: event.currentTarget });
            }}
            onClick={() => requestMessageListScrollToBottom()}
          >
            <Show
              when={activeSessionWorking()}
              fallback={
                <UiIcon source={navArrowDownIcon} width="14" height="14" aria-hidden="true" />
              }
            >
              <span class="jump-to-latest-activity" aria-hidden="true">
                <span />
                <span />
                <span />
              </span>
            </Show>
          </button>
        </Tooltip>
      </Show>
    </div>
  );
}
