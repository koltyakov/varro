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
import { isAbortedAssistantError } from '../../shared/error-classification';
import {
  isSessionAwaitingInput,
  state,
  isLoading,
  hasActiveQuestion,
  hasActivePermission,
  isSessionCompacting,
  messageListScrollRequestKey,
  messageListScrollTargetMessageId,
  requestComposerFocus,
  requestMessageListScrollToBottom,
  isSessionTreeStatusWorking,
  getSessionTreeRootId,
  getPermissionGroupMembers,
  getMessagePartById,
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
} from '../lib/state';
import {
  getAssistantActivityPartKey,
  getAssistantActivityGroupMap,
  isAssistantActivityPart,
  isAssistantActivityPartRunning,
  isAssistantEditActivityPart,
  isUnmatchedStepFilesPart,
  shouldCompactAssistantActivityPart,
  type AssistantActivityPart,
} from '../lib/assistant-activity';
import { isAssistantMessage } from '../lib/message-metrics';
import { createScrollbarHover } from '../lib/scrollbar-hover';
import {
  registerPermissionRemovalHandler,
  registerQueuedMessageRemovalHandler,
  registerTodoCollapseHandler,
  registerComposerCollapseHandler,
  registerMessageBlockRemovalHandler,
  registerInlineDiffLoadHandler,
  registerMissedTranscriptHandler,
  registerTranscriptSyncHandler,
  registerPresentationFlushHandler,
} from '../lib/message-list-layout';
import {
  forgetReadingPosition,
  getReadingPosition,
  saveReadingPosition,
  type ReadingPosition,
  type ReadingTail,
} from '../lib/reading-positions';
import { getFinalAssistantTextPartId, shouldShowAssistantPartInline } from '../lib/part-utils';
import { holdsTextOnReturn } from '../host/extensions';
import type { MessageEntry, Part } from '../types';
import { editingMessage } from '../lib/message-edit-state';
import { hasExpandedDiffOverlay } from '../lib/diff-overlay-state';
import type { QuotaResetSection } from './ChatInput';
import {
  getSessionHistoryCursor,
  getSessionMessageWindowStateVersion,
  isSessionHistoryLoadFailed,
  isSessionHistoryTruncated,
} from '../lib/message-window';
import { loadOlderSessionHistoryPage } from '../hooks/useOpenCode';
import { getPendingMeasuredEntranceHeight } from '../lib/measured-entrance';
import { useMessageSnapshots } from '../lib/message-snapshots';
import { navArrowDownIcon } from '../lib/ui-icons';
import { getToolCallLookupKey } from '../lib/tool-call-matching';
import {
  getFollowupExpansionKey,
  getMessageBlockExpanded,
  getMessageBlockHeight,
  getPromptExpansionKey,
  setMessageBlockHeight,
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
import { createBackgroundServicePlacement } from './message-list/background-service-placement';
import { EmptyChat } from './message-list/EmptyChat';
import { SessionSearch } from './message-list/SessionSearch';
import {
  STICKY_PREVIEW_MIN_VIEWPORT_HEIGHT_PX,
  type StickyUserMessagePreview,
} from './message-list/sticky-preview';
import {
  alignBlockSizeToPixel,
  getFirstVisibleMessageIndexFromVirtualMetrics,
  pruneMeasuredHeights,
  VIRTUALIZE_THRESHOLD,
} from './message-list/virtualization';
import {
  captureExpansionScrollAnchor,
  getDistanceFromBottom,
  performScrollToBottom,
  BottomFollowMotion,
  resolveAutoScrollOnUserScroll,
  restoreExpansionScrollAnchor as restoreExpansionScrollAnchorFromState,
  type ExpansionScrollAnchor,
  waitForAnimationFrame,
} from './message-list/scrolling';
import { VirtualizedContent } from './message-list/VirtualizedContent';
import { AssistantDialogSummaryForMessage } from './message-list/MessageRows';
import { FollowupSuggestions } from './message-list/FollowupSuggestions';
import {
  getLinkedToolCallKeys,
  getStandalonePermissionPrompts,
  getStandaloneQuestionPrompts,
} from './message-list/pending-prompts';
import {
  getRenderedMessages,
  getVisibleThreadMessages,
  isMessageBehindStagedRevert,
} from './message-list/thread-visibility';
import {
  getChangedInlinePreviewMessageIds,
  getAssistantFlowSpacingSize,
  getCompactActivityLayoutSignatures,
  getInlinePreviewLayoutSignatures,
  getThinkingLayoutSignatures,
  hasVisibleProjectedText,
} from './message-list/row-layout';
import { mergeSegmentMaps, sameKeys } from './message-list/history-segments';
import { isFunction } from '../lib/runtime-values';
import { onAfterChatFontConfigChange, onBeforeChatFontConfigChange } from '../lib/chat-font-config';
import {
  StreamingPresentation,
  getPresentationPartKey,
} from './message-list/streaming-presentation';
import type { PresentationItem } from './message-list/streaming-presentation';
import type { StreamingLayoutProjection } from './message-list/row-layout';
import { createRequests } from './message-list/pending-requests';
import { createStickySelection } from './message-list/sticky-selection';
import {
  STICKY_NAVIGATION_SETTLE_FRAME_LIMIT,
  createTurnDestination,
} from './message-list/turn-destination';
import type { VisibleScrollAnchor } from './message-list/anchor-capture';
import {
  WIDTH_RESIZE_ANCHOR_INSET_PX,
  canWidthResizeOwnAnchor,
  createAnchorCapture,
} from './message-list/anchor-capture';
import type {
  HistoryLoadingOwner,
  PendingOlderHistoryAnchor,
} from './message-list/history-loading';
import { createHistoryLoading } from './message-list/history-loading';
import { createLoadingRow } from './message-list/loading-row';
import { SelectionHold } from './message-list/selection-hold';
import { createVirtualWindow } from './message-list/virtual-range';
import { createDialogSummaries } from './message-list/dialog-summaries';
import { createItemEntrances } from './message-list/item-entrances';
import {
  getActiveTurnMessageId,
  getActiveTurnNavigationMessageId,
  createTurnPreviews,
} from './message-list/turn-previews';
import { createCodeRowEstimates, createRowMetrics } from './message-list/row-metrics';
import { createActivityGroups } from './message-list/activity-groups';
import { createPromptVisibility } from './message-list/prompt-visibility';
import { createSessionActivity } from './message-list/session-activity';
import { createSegments } from './message-list/transcript-segments';
import { createResponseStatus } from './message-list/response-status';
import { createInputGeometry } from './message-list/input-geometry';
import { createRowMetadata } from './message-list/row-metadata';
import { createRetryLayout } from './message-list/retry-layout';
import { createActivityLayout } from './message-list/activity-layout';
import { createRowBoundaries } from './message-list/row-boundaries';
import { createScrollFloor } from './message-list/scroll-floor';
import { createRowAlignment } from './message-list/row-alignment';
export { getNewlyAppendedMessageIds } from './message-list/item-entrances';
export { canWidthResizeOwnAnchor } from './message-list/anchor-capture';
export { getPromptNumberMap } from './message-list/turn-previews';
export { getActiveTurnMessageId } from './message-list/turn-previews';
export { getActiveTurnNavigationMessageId } from './message-list/turn-previews';

function canLoadTruncatedHistory() {
  return !editingMessage() && isSessionHistoryTruncated(state.activeSessionId);
}

function historyLoadFailed() {
  return !editingMessage() && isSessionHistoryLoadFailed(state.activeSessionId);
}

const STICKY_PREVIEW_DISPLAY_DEBOUNCE_MS = 90;

const STRUCTURAL_ANCHOR_SETTLE_FRAME_LIMIT = 24;

const NEW_TURN_ALIGNMENT_FRAME_LIMIT = 64;

const NEW_TURN_ALIGNMENT_MAX_STEP_PX = 24;

const BOTTOM_FOLLOW_SETTLE_FRAME_COUNT = 2;

const BOTTOM_FOLLOW_RESUME_GAP_MS = 1000;

// Paced text may trail the viewport by at most this much before the follower catches up.
const STREAMING_FOLLOW_MAX_LAG_PX = 64;

const WIDTH_RESIZE_SETTLE_MS = 100;

const HISTORY_LOAD_THRESHOLD_PX = 24;
/** How much further a fling travels, as time at its current speed. Measured on Chrome for Android. */
const TOUCH_GLIDE_MS = 700;
/** Loaded content that a resting reader needs above, so that an ordinary fling stays within it. */
const TOUCH_HISTORY_RESERVE_PX = 7000;
/** One scroll event is too short to tell the speed: two can follow within a millisecond. */
const TOUCH_SPEED_WINDOW_MS = 50;
const TOUCH_REST_MS = 120;

const APPEND_SCROLL_TRANSITION_MS = 180;

const APPEND_SCROLL_MAX_FRAME_MS = 20;

const EXPANSION_SCROLL_ANCHOR_WINDOW_MS = 250;

const THINKING_AUTO_EXPAND_DELAY_MS = 2_000;

// Only offer "jump to latest" when at least this much content is hidden
// below the viewport; a barely-scrolled list doesn't need the button.
const JUMP_TO_LATEST_MIN_HIDDEN_CONTENT_PX = 240;
/** Missed output below this share of the viewport is followed instead of held, see `ReturnHold`. */
const RETURN_HOLD_MIN_VIEWPORT_SHARE = 1 / 3;
/** Older pages loaded to find a saved reading position before opening at the latest message. */
const READING_RESTORE_PAGE_LIMIT = 2;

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

/** The reply below an open follow-up panel gets extra top padding, which closing the panel removes. */
function getFollowupReplyExtraPadding(followupRow: HTMLElement): number {
  let reply = followupRow.nextElementSibling;
  while (reply?.matches('.interactive-item-render-empty, :empty')) reply = reply.nextElementSibling;
  if (!reply?.classList.contains('interactive-response-follows-request')) return 0;
  const styles = getComputedStyle(reply);
  const base = Number.parseFloat(styles.getPropertyValue('--interactive-item-block-padding'));
  return Math.max(0, Number.parseFloat(styles.paddingTop) - base || 0);
}

type ActivityExitSummaryAnchor = {
  sessionId: string;
  element: HTMLElement;
  groupKey?: string;
  top: number;
};

const EDIT_REVEAL_BOTTOM_MARGIN_PX = 12;

/**
 * Row gap around a block above the composer. Grouped blocks sit in `display: contents` slots,
 * so the gap belongs to the nearest ancestor that lays them out.
 */
function composerBlockRowGap(element: HTMLElement) {
  let parent = element.parentElement;
  while (parent && getComputedStyle(parent).display === 'contents') parent = parent.parentElement;
  return parent ? Number.parseFloat(getComputedStyle(parent).rowGap) || 0 : 0;
}
export function MessageList(
  props: {
    quotaResetSection?: QuotaResetSection | null;
    /** Mounted together with the chat, so its first load continues the startup screens. */
    atStartup?: boolean;
  } = {}
) {
  const isMac = /Macintosh|Mac OS X/.test(navigator.userAgent);
  const virtualScrollRepaint = isMac
    ? 'always'
    : /Linux/.test(navigator.userAgent)
      ? 'pointer'
      : undefined;

  // oxlint-disable-next-line no-unassigned-vars
  let containerRef: HTMLDivElement | undefined;
  // oxlint-disable-next-line no-unassigned-vars
  let trackRef: HTMLDivElement | undefined;
  // Settles a reopened chat on the place its reader left, behind the loading cover.
  type ReadingRestore = {
    sessionId: string;
    position: ReadingPosition;
    /** Direct-input epoch once positioning starts; `null` until the transcript has loaded. */
    inputEpoch: number | null;
  };
  function openReadingRestore(sessionId: string | null): ReadingRestore | null {
    const position = sessionId && !editingMessage() ? getReadingPosition(sessionId) : null;
    return sessionId && position ? { sessionId, position, inputEpoch: null } : null;
  }
  // A remount already has its rows, so choose the opening range before the first render.
  const mountReadingRestore = untrack(() => openReadingRestore(state.activeSessionId));
  const [readingRestore, setReadingRestore] = createSignal<ReadingRestore | null>(
    mountReadingRestore
  );
  const readingAnchor = () => readingRestore()?.position.anchor ?? null;
  const [autoScroll, publishAutoScroll] = createSignal(!mountReadingRestore);
  /**
   * Keeps the text that a follower had on screen in place, from the moment the page is hidden, or
   * just before output missed during a disconnection is applied, until that output has settled.
   */
  type ReturnHold = {
    sessionId: string;
    anchor: VisibleScrollAnchor;
    inputEpoch: number;
    scrollHeight: number;
  };
  let returnHold: ReturnHold | null = null;
  // Gestures and send requests can replace one another before Solid commits the UI.
  let followRequested = !mountReadingRestore;
  let reattachedBottom: { sessionId: string; inputEpoch: number; top: number } | null = null;
  function setAutoScroll(enabled: boolean) {
    followRequested = enabled;
    if (enabled) returnHold = null;
    else reattachedBottom = null;
    publishAutoScroll(enabled);
  }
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

  const {
    showPromptNumbers,
    suppressTimestampAnimations,
    absolutePromptNumbersReady,
    promptNumbersVisible,
  } = createPromptVisibility({
    onDispose: () => {
      disposed = true;
      cancelPendingScroll();
      clearActivityExitSummaryAnchor();
    },
  });

  let disposed = false;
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
  const [unreadTail, setUnreadTail] = createSignal<{
    sessionId: string;
    tail: ReadingTail;
  } | null>(null);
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
  /** Follow paused by opening a disclosure. Scroll input advances the epoch, which voids it. */
  let pausedDisclosureFollow: {
    inputEpoch: number;
    /** Details of tools opened before this pause, which must not hold it. */
    alreadyLoading: Set<Element>;
    /** Tools opened since. Their parts keep their IDs when they remount in Explored. */
    openedTools: Array<{ messageId: string; partId: string }>;
    /** Set when follow was still moving to output that had already arrived. */
    interrupted: { output: string; expanded: Set<Element> } | null;
    observer?: MutationObserver;
  } | null = null;
  function clearPausedDisclosureFollow() {
    pausedDisclosureFollow?.observer?.disconnect();
    pausedDisclosureFollow = null;
  }
  onCleanup(clearPausedDisclosureFollow);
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
  const invalidateScrollbarBounds = createScrollbarHover(() => containerRef, 'chat');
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
  let touchMomentumRafId = 0;
  let touchSpeed = 0;
  let touchSpeedSample = { at: 0, travel: 0 };
  let touchHistoryTimerId: ReturnType<typeof setTimeout> | undefined;
  let lastWheelUpAt = Number.NEGATIVE_INFINITY;
  let lastScrollInputAt = Number.NEGATIVE_INFINITY;
  let virtualPlaceholderReleaseBlockedUntil = Number.NEGATIVE_INFINITY;
  let directScrollInputEpoch = 0;
  let touchScrollEpoch = -1;
  let upwardTouchEpoch = -1;
  let downwardTouchEpoch = -1;
  let followWrite: { requested: number; actual: number } | null = null;
  let unheardPanEpoch = -1;
  /** Signed distance of movement without a known cause, until it is clear whose it is. */
  let unheardPanTravel = 0;
  let unheardPanRafId = 0;
  let unheardPanHeldFollow = false;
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
  /**
   * Which reserved space a resumed follower keeps. An explicit jump keeps none. A view coming back
   * keeps only the space that was on screen, and once frames run again, whatever is added next.
   */
  let resumedReserve: 'none' | 'painted' | 'all' = 'none';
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
  let scrollTouch: {
    identifier: number;
    x: number;
    y: number;
    /** Its press was not registered: the transcript could not scroll yet, or the event got lost. */
    early: boolean;
    listeners: AbortController;
  } | null = null;
  let pointerScrollRange = 0;
  let coldPrefixReserve = 0;
  let trackStartPadding = 0;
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
  /** What a finger or its fling moves, and its place in the content, which scrolling doesn't change. */
  let touchReadingText: { element: Element; offset: number } | null = null;
  /** Reports the rows of a chat that is too short to be measured. */
  let shortTouchObserver: ResizeObserver | undefined;
  let directMovementAnchor: { anchor: VisibleScrollAnchor; scrollTop: number } | null = null;
  let pendingWheelResizeAnchor: { anchor: VisibleScrollAnchor; scrollTop: number } | null = null;
  let detachedAnchorRefreshRafId = 0;
  let detachedAnchorRefreshEpoch = -1;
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
  const UNHEARD_PAN_HOLD_MS = 200;
  const UNHEARD_PAN_HOLD_FRAMES = 4;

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

  const sessionActivity = createSessionActivity();
  const {
    managedChildWorking,
    activeSessionWorking,
    subagentsWorking,
    runningSubagentTitles,
    backgroundWorkStartedAt,
    backgroundWorkLead,
    backgroundWorkStuck,
  } = sessionActivity;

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
  const codeRowHeights = createCodeRowEstimates(messageSnapshots);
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
    const virtualizeShortChat = codeRowHeights() !== null;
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
        !virtualizeShortChat &&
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
        (previousIds.length >= VIRTUALIZE_THRESHOLD || virtualizeShortChat) &&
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

  const segments = createSegments({
    presentation,
    retainedActivityPartKeys,
    exitingActivityPartKeys,
    visibleActiveActivityPartKeys,
    loadingRowCommittedTextKey,
    subagentsWorking,
    messageSnapshots,
    messageIds,
    messages,
  });
  const {
    lastAssistantID,
    shouldShowEmptyChat,
    latestPlanImplementationMessageId,
    tailMessages,
    errorActionMessageID,
    mapHistorySegments,
    mergeHistorySegmentMaps,
    streamingPart,
    streamingTextLength,
    streamingLayoutProjection,
    historySegmentPresentation,
    visibleRunningToolPart,
    messageIndexById,
  } = segments;

  const turnPreviews = createTurnPreviews({ segments, messageSnapshots, messages });
  const {
    promptNumbers,
    promptNumberMap,
    promptNumberLabels,
    steeringMessageIds,
    promptGroupFirstMessageIds,
    turnNavigationPreviews,
    messagePromptGroupIds,
    hoveredTurnId,
    handleTurnHoverChange,
    handleDotHoverChange,
    hoveredNavigationTurnId,
    handleResponseHoverChange,
  } = turnPreviews;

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
      structuralReconciliation: !!pendingStructuralScrollAnchor || !!readingRestore(),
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
  let lastTrackHeight = 0;
  let lastVirtualContentOrigin = 0;
  let previousResizeMessageIds: readonly string[] | null = null;
  let appendBottomReserveTarget = 0;
  /** The append reserve in the last painted frame. Space added while frames are suspended is not. */
  let paintedBottomReserve = 0;
  let paintedBottomReserveFrame = 0;
  /** The reserve and position to return to if the host restores its size around the same content. */
  let hostResizeHold: {
    sessionId: string | null;
    inputEpoch: number;
    contentHeight: number;
    reserve: number;
    top: number;
  } | null = null;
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

  const rowAlignment = createRowAlignment({
    get trackRef() {
      return trackRef;
    },
    get disposed() {
      return disposed;
    },
    get widthResizeAnchor() {
      return widthResizeAnchor;
    },
    get pendingThinkingLayoutAnchor() {
      return pendingThinkingLayoutAnchor;
    },
    widthResizeCanOwnScroll,
    restoreVisibleScrollAnchor,
    reconcileAppendBottomReserve,
    onAligned: () => {
      // A deferred correction can finish a virtual range change after the track observer followed.
      // Reconcile its bottom target before the next paint, including immediate reduced-motion follow.
      if (shouldCorrectBottomAfterResize()) {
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
    },
  });
  const {
    appliedRowHeightCorrections,
    pendingRowHeightCorrections,
    alignRowsBeforeScrollDestination,
    alignMeasuredRowBlockSize,
  } = rowAlignment;

  createEffect(autoScroll, (enabled) => {
    if (enabled && !previousAutoScrollEnabled) {
      lastAutoScrolledTrackHeight = trackRef?.getBoundingClientRect().height ?? lastTrackHeight;
    }
    previousAutoScrollEnabled = enabled;
  });

  const shouldMeasureRows = createMemo(
    () => messages().length >= VIRTUALIZE_THRESHOLD || codeRowHeights() !== null
  );
  const rowMetrics = createRowMetrics({
    segments,
    measurementVersion,
    messageIds,
    codeRowHeights,
    measuredHeights,
    shouldVirtualize: () => shouldVirtualize(),
    knownZeroHeightMessageIds: () => knownZeroHeightMessageIds(),
  });
  const { markVirtualMetricsDirty, estimatedRowHeights, readVirtualMetrics } = rowMetrics;

  const { claimMessageEntrance, claimAssistantItemReveal } = createItemEntrances({
    get followRequested() {
      return followRequested;
    },
    get nativeScrollbarActive() {
      return nativeScrollbarActive;
    },
    get awaitingMissedTranscript() {
      return untrack(awaitingMissedTranscript);
    },
    mountedMessageRows,
    messageIds,
    shouldMeasureRows,
    onMeasuredAppend: (messageId) => {
      pendingMeasuredAppendScroll ??= 'append';
      if (!appendScrollRafId) appendScrollMessageId = messageId;
      pendingMeasuredAppendAnchor ??= untrack(captureVisibleScrollAnchor);
    },
  });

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
    {
      loads: Set<object>;
      height: number;
      followEpoch: number | null;
      generation: number;
      preview?: HTMLElement;
    }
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
      // A live edit can hydrate long after its summary settled. An active glide
      // keeps its momentum when the diff replaces the shorter summary.
      if (
        hold.followEpoch === directScrollInputEpoch &&
        hold.generation === activeSessionGeneration &&
        !inlinePreviewOwnsBottom() &&
        canPreserveFollowPrefix()
      ) {
        if (bottomFollowMotion.active) {
          if (hold.preview) followRepeatedPreview(messageId, hold.preview);
        } else if (distanceFromBottom() > untrack(appendBottomReserve) + 1) {
          startInlinePreviewBottomFollow('live-edit');
        }
      }
      rows.push({ element, messageId });
    }
    // Publish the whole loaded batch before range reconciliation can evict a
    // sibling and overwrite its measured height with the short summary.
    if (rows.length) measureMountedRows(rows);
    resumeChangedLayoutAnchor?.();
  }
  function followRepeatedPreview(messageId: string, preview: HTMLElement) {
    if (
      appendScrollRafId ||
      !bottomFollowMotion.canStartPreviewCatchUp(STREAMING_FOLLOW_MAX_LAG_PX)
    )
      return;
    // A lone preview after prose stays on ordinary easing. Require an earlier
    // preview in this same reply, including when a deferred load remounted it.
    const row = mountedMessageRows.get(messageId);
    if (!row?.contains(preview)) return;
    const first = row.querySelector('.file-change-inline-diffs');
    if (first && first !== preview) performScroll({ previewCommit: true });
  }
  let pendingPreviewMount: { element: HTMLElement; messageId: string } | null = null;
  function onInlineDiffMount(element: HTMLElement, messageId: string) {
    const hold = inlineDiffHeightHolds.get(messageId);
    if (!hold) {
      // An inline edit can commit before the first paced text tick. Use the idle
      // spring's first step in this layout, before an already queued frame reader.
      if (followRequested && !initialPositioningSessionId()) {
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
            (bottomFollowMotion.active &&
              !bottomFollowMotion.canStartPreviewCatchUp(STREAMING_FOLLOW_MAX_LAG_PX)) ||
            reducedMotion() ||
            !containerRef ||
            distanceFromBottom() <= STREAMING_FOLLOW_MAX_LAG_PX
          )
            return;
          if (bottomFollowMotion.active) {
            followRepeatedPreview(messageId, element);
            return;
          }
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
    hold.preview = element;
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
          restoreChangedLayoutAnchor(anchor);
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
    rowMetrics.invalidateAll();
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

  function restoreChangedLayoutAnchor(anchor: VisibleScrollAnchor) {
    restoreVisibleScrollAnchor(anchor, {
      useMessageOffsetFallback: true,
      reserveBottomOverflow: true,
    });
    if (!containerRef || containerRef.scrollTop > 0.5 || anchor !== hydratedInputDestination)
      return;
    const element = getMountedScrollAnchorElement(anchor);
    if (!element || mountedAnchorDelta(anchor, element, containerRef) >= -0.5) return;
    // Rows that mounted shorter than estimated put this gesture's destination above the start of
    // the list. The reader stopped at the start instead. Hold what is painted there: an older page
    // makes room above, and restoring the old row would then move the reader.
    const painted = captureExactPaintedVisibleScrollAnchor(0, false, true);
    if (!painted) {
      cancelDeferredLayoutAnchor();
      return;
    }
    directMovementAnchor = { anchor: painted, scrollTop: containerRef.scrollTop };
    rememberDetachedVisibleAnchor(painted);
    settleChangedLayoutAnchor(
      painted,
      state.activeSessionId,
      userScrollOwnershipEpoch,
      directScrollInputEpoch,
      true
    );
  }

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
      restoreChangedLayoutAnchor(anchor);
      if (resumeChangedLayoutAnchor !== resume) return;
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
      !untrack(readingRestore) &&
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

  const responseStatus = createResponseStatus({
    sessionActivity,
    segments,
    presentation,
    hasVisibleActivityTrayRows,
    trailingSummaryOwner,
    messageSnapshots,
    messages,
  });
  const {
    structurallyTrailingFinalResponseCandidateMessageId,
    trailingFinalResponseMessageId,
    waitingForBackground,
    trailingSummaryMessageId,
    trailingAssistantTurn,
    waitingForTools,
    loadingTurnStartedAt,
    loadingElapsedStartedAt,
    shouldShowLoadingRow,
  } = responseStatus;

  const loadingRow = createLoadingRow({
    segments,
    responseStatus,
    hasVisibleActivityTrayRows,
    reserveLoadingRow,
    setReserveLoadingRow,
    showLoadingRow,
    setShowLoadingRow,
    transferredLoadingRowSessionId,
    setTransferredLoadingRowSessionId,
    setLoadingRowCommittedTextKey,
    trailingSummarySettled,
    managedChildWorking,
    messages,
  });

  // The complete row projection is defined below. Start range selection only after it exists.
  const virtualMetrics = createMemo(readVirtualMetrics, { lazy: true });
  let heldPrependHeadId: string | undefined;

  const selectionHold = new SelectionHold({
    container: () => containerRef,
    track: () => trackRef,
    mountedMessageRows,
    messageIds,
    shouldVirtualize,
    mountHeldRows,
  });
  const { visibleRange, beginPrepend, advancePrepend, finishPrepend } = createVirtualWindow({
    segments,
    autoScroll,
    initialPositioningSessionId,
    openingRange,
    readingAnchor,
    get directScrollInputEpoch() {
      return directScrollInputEpoch;
    },
    get touchScrollEpoch() {
      return touchScrollEpoch;
    },
    get userScrollOwnershipEpoch() {
      return userScrollOwnershipEpoch;
    },
    get pinnedToBottom() {
      return pinnedToBottom;
    },
    getCurrentPendingHistoryAnchor,
    get pendingStructuralScrollAnchor() {
      return pendingStructuralScrollAnchor;
    },
    get nativeScrollbarActive() {
      return nativeScrollbarActive;
    },
    get widthResizeIncludesFontChange() {
      return widthResizeIncludesFontChange;
    },
    get pendingWidthMeasurementPublish() {
      return pendingWidthMeasurementPublish;
    },
    get widthResizeAnchor() {
      return widthResizeAnchor;
    },
    widthResizePinnedMessageId,
    scrollTop,
    fastThumbJump,
    viewportHeight,
    loadingOlderHistoryOwners,
    mountedMessageRows,
    messageSnapshots,
    messageIds,
    messages,
    measuredHeights,
    getVirtualScrollTop,
    changedLayoutAnchor,
    pendingInlineDiffLoads,
    shouldVirtualize,
    virtualMetrics,
    selectedRows: selectionHold.rows,
    get heldPrependHeadId() {
      return heldPrependHeadId;
    },
    set heldPrependHeadId(value) {
      heldPrependHeadId = value;
    },
    knownZeroHeightMessageIds: () => knownZeroHeightMessageIds(),
    forgetDetachedAnchor: () => {
      lastDetachedVisibleAnchor = null;
    },
  });

  const backgroundServicePlacement = createBackgroundServicePlacement({
    container: () => containerRef,
    mountedMessageRows,
    messages,
    messageIds,
    messageIndexById,
    shouldVirtualize,
    virtualMetrics,
    measurementVersion,
    viewportHeight,
  });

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

  const requests = createRequests({
    segments,
    responseStatus,
    autoScroll,
    get pinnedToBottom() {
      return pinnedToBottom;
    },
    setReserveLoadingRow,
    trailingSummarySettled,
    setTrailingSummarySettled,
    trailingSummaryOwner,
    setTrailingSummaryOwner,
    messages,
  });
  const {
    pendingPermissionSequence,
    activeSessionRootId,
    questionRequestsByToolCall,
    permissionRequestsByToolCall,
    getQuestionRequestForTool,
    getPermissionMatchForTool,
    setRejectedCalls,
    awaitingRejection,
  } = requests;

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

  const {
    stickyUserMessagePreviewCandidate,
    getStickyUserMessagePreviewBounds,
    handleStickyPreviewGeometryChange,
    getStickyUserMessageSourceElement,
    getStickyUserMessagePreviewHideReason,
    shouldHideStickyUserMessagePreviewImmediately,
    shouldHideStickyUserMessagePreviewAfterLayout,
  } = createStickySelection({
    segments,
    turnPreviews,
    get containerRef() {
      return containerRef;
    },
    get previousStickyPreviewId() {
      return previousStickyPreviewId;
    },
    get previousStickyPreviewBounds() {
      return previousStickyPreviewBounds;
    },
    widthResizePinnedMessageId,
    scrollTop,
    viewportHeight,
    stickyPreviewGeometryVersion,
    stickyPreviewScrollTop,
    stickyPreviewViewportHeight,
    activeSessionWorking,
    mountedMessageRows,
    messageSnapshots,
    messages,
    scheduleStickyPreviewGeometryRefresh,
    getVirtualScrollTop,
    shouldVirtualize,
    virtualMetrics,
    visibleRange,
    userScrollRecentlyActive,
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
      // A newly mounted row above the reader shifts the pre-clamp destination too.
      // The write itself can be clamped again while the spacers settle.
      if (layoutClampedScroll?.inputEpoch === directScrollInputEpoch) {
        layoutClampedScroll.from += scrollAdjustment;
        layoutClampedScroll.to = lastObservedScrollTop;
      }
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

  const anchorCapture = createAnchorCapture({
    segments,
    get containerRef() {
      return containerRef;
    },
    get directScrollInputEpoch() {
      return directScrollInputEpoch;
    },
    get thinkingReadingAnchor() {
      return thinkingReadingAnchor;
    },
    observedVisibleMessageBounds,
    mountedMessageRows,
    messageIds,
    messages,
    get lastVirtualContentOrigin() {
      return lastVirtualContentOrigin;
    },
    getVirtualScrollTop,
    getContainerScrollTopForVirtualOffset,
    shouldVirtualize,
    virtualMetrics,
    visibleRange,
    getMessageJumpTopInset,
  });
  const {
    captureMountedVisibleScrollAnchorWithTopPad,
    captureWidthResizeVisibleScrollAnchor,
    captureExactPaintedVisibleScrollAnchor,
    captureThinkingVisibleScrollAnchor,
    captureThinkingResponseAnchor,
    replaceClippedRequestWidthResizeAnchor,
    captureVisibleScrollAnchor,
    captureHistoryScrollAnchor,
    captureMountedVisibleScrollAnchor,
    captureLastRetainedVisibleScrollAnchor,
    captureDetachedVisibleScrollAnchor,
    capturePaintedVisibleScrollAnchorFromIndex,
    captureVisibleUserMessageScrollAnchor,
    refineTallRenderItemScrollAnchor,
    captureMessageScrollAnchor,
    getMountedScrollAnchorElement,
  } = anchorCapture;

  function rememberThinkingReadingAnchor(anchor: VisibleScrollAnchor | null) {
    thinkingReadingAnchor = anchor?.elementTag
      ? { anchor: { ...anchor, element: undefined }, inputEpoch: directScrollInputEpoch }
      : null;
  }

  function rememberDetachedVisibleAnchor(anchor: VisibleScrollAnchor | null) {
    lastDetachedVisibleAnchor = anchor;
    lastDetachedVisibleAnchorScrollTop = containerRef?.scrollTop ?? 0;
    lastDetachedVisibleAnchorClientWidth = containerRef?.clientWidth ?? 0;
  }

  function genericStructuralAnchorCanOwnScroll(sessionId: string | null) {
    return !(
      disposed ||
      !containerRef ||
      autoScroll() ||
      readingRestore() ||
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
        if (preserveBottom && sessionId && touchAllowsReattachment()) {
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
      : captureHistoryScrollAnchor();
    if (!anchor && preferredMessageId) return false;
    pendingAnchor.anchor = anchor;
    pendingAnchor.firstMessageId = messageIds()[0];
    pendingAnchor.anchorIndex = anchor ? messageIndexById().get(anchor.messageId) : undefined;
    pendingAnchor.previousScrollHeight = containerRef.scrollHeight;
    pendingAnchor.previousScrollTop = containerRef.scrollTop;
    pendingAnchor.ownershipEpoch = userScrollOwnershipEpoch;
    return true;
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
      return restoreVisibleScrollAnchor(pendingAnchor.anchor, { followsMovement: true });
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
    const bounds = element.getBoundingClientRect();
    const delta = bounds.top - container.getBoundingClientRect().top - targetTop;
    // If previews filled the viewport, the fallback offset can lie beyond the
    // shortened row. Don't create a blank viewport to preserve a vanished block.
    if (
      anchor.diffHideDeficitEpoch === directScrollInputEpoch &&
      !anchor.element &&
      targetTop + bounds.height <= 0
    ) {
      return Math.min(delta, getDistanceFromBottom(container));
    }
    return delta;
  }

  function restoreVisibleScrollAnchor(
    anchor: VisibleScrollAnchor | null,
    options?: {
      useMessageOffsetFallback?: boolean;
      reserveBottomOverflow?: boolean;
      /** The anchor moves along with the reader, so restoring it never undoes a movement. */
      followsMovement?: boolean;
    }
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
      if (!options?.followsMovement && undoesUnheardMovement(nextScrollTop)) return true;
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
          restoreChangedLayoutAnchor(layoutAnchor);
        }
      });
      return;
    }
    if (
      diffFocusPauseActive ||
      pendingStructuralScrollAnchor ||
      untrack(readingRestore) ||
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
      (touchReadingText && touchMovesTranscript()) ||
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
      scheduleStickyPreviewGeometryRefresh({ force: true });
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

  function updateScrollbarInset() {
    if (!containerRef) return;
    invalidateScrollbarBounds();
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
    if (!restored) {
      // A finished tool joins Explored as soon as it is closed, which removes its header.
      if (anchor?.resumeBottomFollow && !anchor.element.isConnected) resumeDisclosureFollow();
      return false;
    }

    const nextScrollTop = restored.nextScrollTop;
    expectedScrollTop = nextScrollTop;
    ignoreScrollUntil = restored.nextIgnoreScrollUntil;
    setScrollTop(containerRef!.scrollTop);
    lastObservedScrollTop = nextScrollTop;
    refreshPendingHistoryAnchor({ advanceOwnership: true });
    if (anchor?.resumeBottomFollow) resumeDisclosureFollow();
    return true;
  }

  function resumeDisclosureFollow(toolRemoved = false) {
    if (stickyNavigationOwnsScroll() || editingMessage() || diffFocusPauseActive) return;

    const pause = pausedDisclosureFollow;
    if (pause) {
      if (pause.inputEpoch !== directScrollInputEpoch) return;
      // The loading row can fit in a previous collapse's reserve even when the result won't.
      // Let the geometry anchor expire normally. Only the follow decision waits for the result.
      pause.observer?.disconnect();
      const loading = loadingToolDetails().find((detail) => !pause.alreadyLoading.has(detail));
      if (loading) {
        pause.observer = new MutationObserver((_, observer) => {
          observer.disconnect();
          requestAnimationFrame(() => {
            if (pausedDisclosureFollow === pause) resumeDisclosureFollow();
          });
        });
        pause.observer.observe(loading, { attributeFilter: ['aria-busy'] });
        return;
      }
    }
    // The track observer may still have the reserve adjustment queued for this frame.
    if (untrack(appendBottomReserve) > 0) {
      reconcileAppendBottomReserve();
      flush();
    }
    // The status row returns below a reader who has seen everything else.
    if (
      distanceFromBottom() > 1 &&
      !(toolRemoved && isLastOutputVisible()) &&
      !canFinishInterruptedFollow()
    )
      return;
    clearPausedDisclosureFollow();
    pinnedToBottom = true;
    setAutoScroll(true);
    const sessionId = state.activeSessionId;
    if (sessionId) startFollowLoop(sessionId);
  }

  function loadingToolDetails() {
    return [...(containerRef?.querySelectorAll('.tool-invocation-detail[aria-busy="true"]') ?? [])];
  }

  // Nobody can close a tool that was removed, so its removal resumes follow like closing does.
  createEffect(messageStructureVersion, () => {
    const pause = pausedDisclosureFollow;
    if (!pause) return;
    const remaining = pause.openedTools.filter((tool) =>
      getMessagePartById(tool.messageId, tool.partId)
    );
    if (remaining.length === pause.openedTools.length) return;
    pause.openedTools = remaining;
    requestAnimationFrame(() => {
      if (pausedDisclosureFollow === pause) resumeDisclosureFollow(true);
    });
  });

  /**
   * Opening a disclosure can stop follow before it reaches output that had already arrived. Once all
   * that opened since is closed again, nothing newer is below, so follow may finish that move.
   */
  function canFinishInterruptedFollow() {
    const interrupted = pausedDisclosureFollow?.interrupted;
    return (
      !!interrupted &&
      interrupted.output === outputMark() &&
      expandedControls().every((control) => interrupted.expanded.has(control))
    );
  }

  function expandedControls() {
    return [...(trackRef?.querySelectorAll('[aria-expanded="true"]') ?? [])];
  }

  /** Changes with new visible parts and streamed text, but not with the output of a running tool. */
  function outputMark() {
    return untrack(() => {
      const entries = messages();
      const last = entries.at(-1);
      let parts = 0;
      let text = 0;
      for (const part of last?.parts ?? []) {
        const live = part.id === state.streamingPartId ? state.streamingText : '';
        const painted =
          live && (part.type === 'text' || part.type === 'reasoning')
            ? { ...part, text: live }
            : part;
        if (!shouldShowAssistantPartInline(painted)) continue;
        parts += 1;
        if (painted.type === 'text' || painted.type === 'reasoning') text += painted.text.length;
      }
      return [entries.length, last?.info.id, parts, text].join(':');
    });
  }

  /** Whether all output ends in view. Only the status row, reserves and spacing may be below. */
  function isLastOutputVisible() {
    if (!containerRef || !trackRef) return false;
    const ends = [...trackRef.children]
      .filter(
        (row) =>
          !row.matches(
            '.interactive-loading-row, .append-scroll-bottom-reserve, .activity-exit-bottom-reserve'
          )
      )
      .map(
        (row) =>
          row.getBoundingClientRect().bottom -
          (Number.parseFloat(getComputedStyle(row).paddingBottom) || 0)
      );
    return Math.max(...ends) <= containerRef.getBoundingClientRect().bottom;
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
    // Reading the position can cost a layout, so only a touch pays for it.
    const touchedTop = touchReadingText ? containerRef.scrollTop : 0;
    suppressSyncScrollTop = true;
    containerRef.scrollTop = Math.max(0, nextScrollTop);
    suppressSyncScrollTop = false;
    // The write makes up for content that moved by as much.
    if (touchReadingText) touchReadingText.offset += containerRef.scrollTop - touchedTop;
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
      if (undoesUnheardMovement(activityExitBottomTarget)) return;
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
    if (undoesUnheardMovement(nextScrollTop)) return;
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

  const scrollFloor = createScrollFloor({
    get containerRef() {
      return containerRef;
    },
    get trackRef() {
      return trackRef;
    },
    get nativeScrollbarActive() {
      return nativeScrollbarActive;
    },
    appendBottomReserve,
    setAppendBottomReserve,
    activityExitBottomReserve,
    setActivityExitBottomReserve,
    get appendBottomReserveTarget() {
      return appendBottomReserveTarget;
    },
    set appendBottomReserveTarget(value) {
      appendBottomReserveTarget = value;
    },
  });
  const {
    holdScrollFloor,
    applyPendingScrollFloor,
    heldTrackContentHeight,
    releaseScrollFloor,
    reserveHeldScrollbarRange,
  } = scrollFloor;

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
      getDistanceFromBottom(containerRef) > 1 ||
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
    moveFollowPrefix(anchor.scrollTop, delta);
  }

  function moveFollowPrefix(previousScrollTop: number, delta: number) {
    if (!containerRef) return;
    if (Math.abs(delta) > 0.5) setPreservedScrollTop(containerRef.scrollTop + delta);
    const offset = containerRef.scrollTop - previousScrollTop;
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
    previewCommit?: boolean;
  }) {
    const releasedOnReveal = releaseSuspendedBottomReserve() && options?.visibilityRestore;
    if (releasedOnReveal && trackRef) {
      // Solid removes these spacers after the visibility event. Measure the bottom without
      // their retired height now, and leave a later owner's style alone at commit.
      const spacers = trackRef.querySelectorAll<HTMLElement>(
        ':scope > .append-scroll-bottom-reserve, :scope > .activity-exit-bottom-reserve'
      );
      for (const spacer of spacers) {
        // A reserve that still holds the painted position already has its final height.
        if (
          appendBottomReserveTarget > 0 &&
          spacer.classList.contains('append-scroll-bottom-reserve')
        )
          continue;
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
    if (unheardPanRafId) {
      unheardPanHeldFollow = true;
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

    // Explicit navigation goes to the physical bottom; only ordinary following keeps its place.
    if (!options?.immediate) reserveUnobservedViewportGrowth();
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
    if (followsGrowth && options?.elapsedMs === undefined && !options?.previewCommit) {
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
    if (options?.previewCommit) {
      // Share the normal ownership and reserve checks without charging a second
      // animation tick between the spring's last step and paint.
      if (smooth && containerRef && untrack(appendBottomReserve) <= 0) {
        const top = containerRef.scrollTop;
        if (
          bottomFollowMotion.beginPreviewCatchUp(
            top,
            bottomScrollTop(),
            STREAMING_FOLLOW_MAX_LAG_PX
          )
        )
          setPreservedScrollTop(top + 1);
      }
      return;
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
    followWrite = {
      requested: result.nextScrollTop,
      actual: containerRef?.scrollTop ?? result.nextScrollTop,
    };
    lastAutoScrolledTrackHeight = trackRef?.getBoundingClientRect().height ?? lastTrackHeight;
    lastAutoScrolledBottomScrollTop = result.nextScrollTop;
    pinnedToBottom = true;
    // Match the next scroll event. A fractional request can evict a prompt at the
    // overscan boundary, then remount it and clamp the viewport when the browser rounds down.
    setScrollTop(followWrite.actual);
    if (containerRef) setViewportHeight(containerRef.clientHeight);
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

  // Deferred row rounding can still remove height from an entering replacement tool, or from a
  // row whose tray just collapsed under a fixed exit target. Keep that space until the
  // correction lands so neither consuming reserve nor the correction can clamp the viewport.
  function getPendingRowHeightReduction() {
    let reduction = 0;
    for (const [element, correction] of pendingRowHeightCorrections) {
      if (element.isConnected)
        reduction += Math.max(0, (appliedRowHeightCorrections.get(element) ?? 0) - correction);
    }
    return reduction;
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
    const pendingHeightReduction = getPendingRowHeightReduction();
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
    if (unheardPanHeld()) {
      unheardPanHeldFollow = true;
      return;
    }

    appendBottomReserveTarget = previousBottomTarget;
    setAppendBottomReserve((reserve) => reserve + previousBottomTarget - currentBottomTarget);
    // Layout already clamped scrollTop when the scrollport grew. Commit the spacer before
    // restoring it; writing against the uncommitted range keeps the clamp for a painted frame.
    flush();
    setPreservedScrollTop(previousBottomTarget);
  }

  // A composer block can leave in the update that appends a message. The follow write for that
  // message runs before the container observer, and would record the clamped position as the
  // bottom, leaving the observer no lost space to restore. Reserve it before that write.
  function reserveUnobservedViewportGrowth() {
    if (
      !containerRef ||
      document.hidden ||
      bottomFollowResumePending ||
      widthResizeActive ||
      performance.now() <= hostViewportResizeActiveUntil ||
      window.innerWidth !== lastHostViewportWidth ||
      window.innerHeight !== lastHostViewportHeight ||
      initialPositioningSessionId() === state.activeSessionId ||
      pendingInitialScrollSessionId ||
      pendingInitialHistoryFillSessionId ||
      pendingNewTurnMessageId ||
      editingMessage() ||
      diffFocusPauseActive ||
      inlinePreviewOwnsBottom()
    )
      return;
    const clientHeight = containerRef.clientHeight;
    const growth = clientHeight - lastContainerClientHeight;
    if (lastContainerClientHeight <= 0 || growth <= 0.5) return;
    // Content that now fits has no lost position to keep reachable.
    if (containerRef.scrollHeight - appendBottomReserve() <= clientHeight + 0.5) return;
    // A larger loss means the transcript shrank as well. Follow that content to its new bottom.
    const lost =
      Math.max(lastAutoScrolledBottomScrollTop, lastObservedScrollTop) - bottomScrollTop();
    if (lost <= growth + 1) reserveLostBottomSpace();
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
    const observedClamp =
      clamp &&
      clamp.inputEpoch === directScrollInputEpoch &&
      Math.abs(clamp.to - lastObservedScrollTop) <= 0.5 &&
      performance.now() - clamp.at <= USER_SCROLL_IDLE_MS;
    const target = observedClamp ? clamp.from : lastObservedScrollTop;
    const clientHeight = containerRef.clientHeight;
    const maximum = containerRef.scrollHeight - clientHeight;
    // Reserve only the part of the destination that is still unreachable.
    const lost = target - (observedClamp ? maximum : containerRef.scrollTop);
    // scrollHeight and clientHeight round separately at fractional zoom; scrollTop does not.
    if (
      lost <= 0.5 ||
      lost > growth + 1 ||
      (!observedClamp && containerRef.scrollTop < maximum - 1)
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
    if (unheardPanHeld()) {
      unheardPanHeldFollow = true;
      return;
    }

    setPreservedScrollTop(nextBottom);
    lastAutoScrolledBottomScrollTop = nextBottom;
  }

  /** Resizes the reserve below `contentHeight` and keeps a follower at the bottom it leaves. */
  function setHeldBottomReserve(contentHeight: number, reserve: number) {
    if (!containerRef) return;
    const nextBottom = Math.max(0, contentHeight + reserve - containerRef.clientHeight);
    appendBottomReserveTarget = reserve > 0 ? nextBottom : 0;
    if (reserve !== untrack(appendBottomReserve)) setAppendBottomReserve(reserve);
    // The signal commits after this task. Later measurements in it must already see the new size.
    const spacer = trackRef?.querySelector<HTMLElement>('.append-scroll-bottom-reserve');
    if (spacer && reserve > 0) spacer.style.height = `${reserve}px`;
    else if (reserve > 0) flush();
    if (!autoScroll() || !pinnedToBottom || stickyNavigationOwnsScroll()) return;
    if (unheardPanHeld()) {
      unheardPanHeldFollow = true;
      return;
    }
    setPreservedScrollTop(nextBottom);
    lastAutoScrolledBottomScrollTop = nextBottom;
  }

  /** The part of `limit` that still keeps `top` reachable below content of this height. */
  function neededBottomReserve(contentHeight: number, top: number, limit: number) {
    // Content that fits has no scroll position to keep.
    if (!containerRef || contentHeight <= containerRef.clientHeight + 0.5) return 0;
    const shortfall = Math.ceil(top - (contentHeight - containerRef.clientHeight));
    return Math.min(limit, Math.max(0, shortfall));
  }

  // Releasing the reserve here would clamp the transcript backward by its whole height, even for
  // a one-pixel resize. Keep what the painted position needs and never add space of our own, so a
  // growing viewport still follows its bottom edge.
  function holdBottomReserveThroughHostResize() {
    if (!containerRef) return;
    const reserve = untrack(appendBottomReserve);
    const contentHeight = containerRef.scrollHeight - reserve;
    const sessionId = state.activeSessionId;
    if (
      hostResizeHold?.sessionId !== sessionId ||
      hostResizeHold.inputEpoch !== directScrollInputEpoch ||
      Math.abs(hostResizeHold.contentHeight - contentHeight) > 0.5
    ) {
      const following = autoScroll() && pinnedToBottom && !stickyNavigationOwnsScroll();
      hostResizeHold = {
        sessionId,
        inputEpoch: directScrollInputEpoch,
        contentHeight,
        reserve,
        top: following
          ? Math.max(appendBottomReserveTarget, containerRef.scrollTop)
          : containerRef.scrollTop,
      };
    }
    setHeldBottomReserve(
      contentHeight,
      neededBottomReserve(contentHeight, hostResizeHold.top, hostResizeHold.reserve)
    );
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
    const reserveLimit =
      resumedReserve === 'painted'
        ? paintedBottomReserve
        : resumedReserve === 'all'
          ? Number.POSITIVE_INFINITY
          : 0;
    if (resumedReserve === 'painted') resumedReserve = 'all';
    const reserve = untrack(appendBottomReserve);
    const exitReserve = untrack(activityExitBottomReserve);
    const exitOwnsBottom =
      activityExitBottomTarget !== null || !!activityExitSummaryAnchor || exitReserve > 0.5;
    if (!exitOwnsBottom && reserve <= 0.5) return false;

    // Space that was already on screen stays until new content fills it. Collapse targets preserve
    // that painted position, not space accumulated while hidden.
    const contentHeight = containerRef.scrollHeight - reserve - exitReserve;
    const heldReserve = neededBottomReserve(
      contentHeight,
      Math.max(appendBottomReserveTarget, containerRef.scrollTop),
      reserveLimit
    );
    if (!exitOwnsBottom && Math.abs(heldReserve - reserve) <= 0.5) return false;

    // Retire the old owner before following; otherwise it can block restore or pin an empty bottom.
    // Keep doing this through late restore measurements until the resumed follower settles.
    clearActivityExitReserve();
    setHeldBottomReserve(contentHeight, heldReserve);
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

    let nextReserve = Math.max(0, reserve - amount);
    if (
      containerRef &&
      appendBottomReserveTarget > 0 &&
      // Exit space overlaps the departing tray, so the scroll range cannot size this reserve.
      activityExitBottomTarget === null &&
      untrack(exitingActivityPartKeys).size === 0
    ) {
      // A follow write earlier in this frame can already have reconciled the reserve with the
      // smaller viewport. Size what is left from the fixed target instead of subtracting again.
      const unreservedBottom =
        containerRef.scrollHeight -
        reserve -
        containerRef.clientHeight -
        getPendingRowHeightReduction();
      const target = Math.max(appendBottomReserveTarget, containerRef.scrollTop);
      nextReserve = Math.min(reserve, Math.max(0, Math.ceil(target - unreservedBottom)));
    }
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
    if (trackRef && scrollFloor.height > 0) {
      const viewport = containerRef.getBoundingClientRect();
      const content = heldTrackContentHeight(
        nativeScrollbarActive ? undefined : viewport.top + 0.5
      );
      const contentBottom = trackRef.getBoundingClientRect().top + content;
      const step = containerRef.scrollTop - lastObservedScrollTop;
      const blank = scrollFloor.height - content;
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
          scrollFloor.resize(content);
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
      if (unheardPanRafId) {
        appendScrollRafId = requestAnimationFrame(tick);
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
    resumedReserve = 'none';
    clearPausedDisclosureFollow();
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
      resumedReserve = 'painted';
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
        getDistanceFromBottom(containerRef) > (bottomFollowMotion.active ? 0 : 1);
      const trackGrew = currentHeight > lastAutoScrolledTrackHeight + 1;
      // Mounted measurements can shrink the provisional tail after the last follow write, and a
      // departing composer block can grow the viewport without changing the track.
      // The browser already clamped to the new bottom; settle against that geometry.
      if (
        initialPositioningSessionId() === sessionId &&
        !belowBottomTarget &&
        (currentHeight < lastAutoScrolledTrackHeight - 1 ||
          currentBottomScrollTop < lastAutoScrolledBottomScrollTop - 1) &&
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
      // Leaving a busy chat can start the follower on the next chat's empty list.
      // The initial reply and any viewport-filling pages restart it with the actual rows.
      if (
        initialPositioningSessionId() === sessionId &&
        (state.messagesLoading ||
          state.pendingSessionSelectionId ||
          activeOlderHistoryLoads.get(sessionId)?.initialFill)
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
        // Output missed while away is still on its way, however long the layout has been stable.
        bottomFollowResumePending = awaitingMissedTranscript();
        if (!bottomFollowResumePending) resumedReserve = 'none';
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

  // Sticky navigation aligns the visible card. Measure its replacement inside
  // the positioned edit row, below the padding and any model change indicator.
  function editTopInset(row: HTMLElement) {
    const slot = row.querySelector<HTMLElement>('.inline-edit-composer-slot');
    return getMessageJumpTopInset() - (slot?.offsetTop ?? 0);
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
    return Math.max(0, top + rowRect.top - containerRect.top - editTopInset(row));
  }

  async function keepEditingMessageVisible(
    messageId: string,
    revealEpoch: number,
    inputEpoch: number
  ) {
    let stableFrames = 0;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      if (attempt > 0) await waitForAnimationFrame();
      while (unheardPanHeld()) await waitForAnimationFrame();
      if (
        directScrollInputEpoch !== inputEpoch ||
        editRevealEpoch !== revealEpoch ||
        editingMessage()?.messageId !== messageId
      )
        return;

      const container = containerRef;
      const row = mountedMessageRows.get(messageId);
      if (!container || !row) return;
      const minimumTop = editTopInset(row);
      const containerTop = container.getBoundingClientRect().top;
      const rowRect = row.getBoundingClientRect();
      const rowTop = rowRect.top - containerTop;
      // The relocated composer is taller than the prompt card it replaces. Reveal its bottom
      // when it lands below the fold, but never move the editor above the jump inset.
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

  /**
   * A wheel or native key step keeps the block it started from, even when it exposes content above.
   * A resize would then hold that lower block and move the text at the top of the viewport.
   */
  function movementExposedEarlierContent(
    remembered: VisibleScrollAnchor,
    element: HTMLElement,
    painted: VisibleScrollAnchor
  ) {
    const top = element.getBoundingClientRect().top;
    const view = containerRef!.getBoundingClientRect();
    if (top < view.top) {
      // A clipped row without a readable block of its own can re-wrap above the visible text.
      if (!remembered.element) return true;
      // So can the end of a prompt. One that still fills more of the view is what is being read.
      const card = element.closest('.user-message-card');
      if (card && card.getBoundingClientRect().bottom < view.top + containerRef!.clientHeight / 3)
        return true;
    }
    const paintedElement = getMountedScrollAnchorElement(painted);
    return !!paintedElement && paintedElement.getBoundingClientRect().top < top - 1;
  }

  function scheduleDetachedVisibleAnchorRefresh(retries = 3) {
    if (!containerRef) return;
    // A retry belongs to the step that displaced the block. A new gesture can take
    // ownership even before its first scroll event, or need its own retry budget.
    if (detachedAnchorRefreshRafId) {
      if (detachedAnchorRefreshEpoch === directScrollInputEpoch) return;
      cancelAnimationFrame(detachedAnchorRefreshRafId);
    }
    detachedAnchorRefreshEpoch = directScrollInputEpoch;
    const sessionId = state.activeSessionId;
    const clientWidth = containerRef.clientWidth;
    detachedAnchorRefreshRafId = requestAnimationFrame(() => {
      detachedAnchorRefreshRafId = 0;
      if (
        !containerRef ||
        detachedAnchorRefreshEpoch !== directScrollInputEpoch ||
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
      if (widthResizeActive) return;
      const remembered = directMovementAnchor ? lastDetachedVisibleAnchor : null;
      const rememberedElement = remembered ? getMountedScrollAnchorElement(remembered) : null;
      if (directMovementAnchor) {
        // Without a mounted element a resize already falls back to the first visible row.
        if (!remembered || !rememberedElement) return;
        // A pending row correction still has to restore this block. Replacing it now would
        // keep the displaced position, so look again once the block is back in place.
        if (Math.abs(mountedAnchorDelta(remembered, rememberedElement, containerRef)) > 1) {
          if (retries > 0) scheduleDetachedVisibleAnchorRefresh(retries - 1);
          return;
        }
      }
      const anchor = replaceClippedRequestWidthResizeAnchor(
        captureWidthResizeVisibleScrollAnchor()
      );
      if (
        anchor &&
        window.innerWidth === lastHostViewportWidth &&
        window.devicePixelRatio === lastHostDevicePixelRatio
      ) {
        if (remembered && rememberedElement) {
          if (!movementExposedEarlierContent(remembered, rememberedElement, anchor)) return;
          // The step has landed, so its prediction must not bring the old block back.
          if (
            pendingWheelResizeAnchor &&
            Math.abs(containerRef.scrollTop - pendingWheelResizeAnchor.scrollTop) <= 1
          ) {
            pendingWheelResizeAnchor = null;
          }
        }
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

  function mountHeldRows() {
    // Measurement already compensates a detached reader. A followed bottom would take the
    // rows mounted above it for new output, and ease toward the end of them.
    const row = autoScroll()
      ? mountedMessageRows.get(messageIds()[visibleRange().coreStart] ?? '')
      : undefined;
    const rowTop = row?.getBoundingClientRect().top ?? 0;
    const previousScrollTop = containerRef?.scrollTop ?? 0;
    flushScrollMounts();
    alignRowsBeforeScrollDestination();
    if (row?.isConnected)
      moveFollowPrefix(previousScrollTop, row.getBoundingClientRect().top - rowTop);
  }

  /**
   * A fling sends no input events, and the browser goes on scrolling while a long task keeps the
   * page from drawing. Count idle time from the frame after a movement, or a late scroll event
   * looks like a layout shift and the reader is put back where the task began.
   */
  function holdTouchMomentum() {
    cancelAnimationFrame(touchMomentumRafId);
    clearTimeout(touchHistoryTimerId);
    // Scroll events precede the callbacks of their own frame.
    touchMomentumRafId = requestAnimationFrame(() => {
      touchMomentumRafId = requestAnimationFrame(() => {
        touchMomentumRafId = 0;
        lastUserOwnedScrollMovementAt = performance.now();
        scheduleTouchHistoryReserve();
      });
    });
  }

  /** Prepares the next fling while the transcript rests, when adding a page interrupts nothing. */
  function scheduleTouchHistoryReserve() {
    clearTimeout(touchHistoryTimerId);
    if (upwardTouchEpoch !== directScrollInputEpoch) return;
    touchHistoryTimerId = setTimeout(() => {
      if (
        !containerRef ||
        upwardTouchEpoch !== directScrollInputEpoch ||
        touchMomentumRafId ||
        pointerScrollOwnershipActive ||
        containerRef.scrollTop > TOUCH_HISTORY_RESERVE_PX ||
        autoScroll() ||
        stickyNavigationOwnsScroll() ||
        !canLoadTruncatedHistory() ||
        historyLoadFailed()
      )
        return;
      void handleLoadOlderHistory()?.then(scheduleTouchHistoryReserve);
    }, TOUCH_REST_MS);
  }

  function releaseTouchMomentum() {
    cancelAnimationFrame(touchMomentumRafId);
    clearTimeout(touchHistoryTimerId);
    touchMomentumRafId = 0;
    upwardTouchEpoch = -1;
    unheardPanEpoch = -1;
    followWrite = null;
    releaseUnheardPan();
  }

  function unheardPanHeld() {
    return unheardPanRafId !== 0;
  }

  function releaseUnheardPan() {
    cancelAnimationFrame(unheardPanRafId);
    unheardPanRafId = 0;
    unheardPanTravel = 0;
    unheardPanHeldFollow = false;
  }

  function holdUnheardPan() {
    cancelAnimationFrame(unheardPanRafId);
    const startedAt = performance.now();
    let frames = 0;
    // Count frames too, or a long task ends this before the next movement can arrive.
    const tick = () => {
      frames += 1;
      if (frames < UNHEARD_PAN_HOLD_FRAMES || performance.now() - startedAt < UNHEARD_PAN_HOLD_MS) {
        unheardPanRafId = requestAnimationFrame(tick);
        return;
      }
      const resume = unheardPanHeldFollow && autoScroll();
      releaseUnheardPan();
      const sessionId = state.activeSessionId;
      if (resume && sessionId) startFollowLoop(sessionId);
    };
    unheardPanRafId = requestAnimationFrame(tick);
  }

  /**
   * Whether an anchor would only put back a movement that may be the reader's. Ask before reserving
   * space for the write. Without the write, each pass would find the space missing and add more.
   */
  function undoesUnheardMovement(nextScrollTop: number) {
    if (
      !unheardPanRafId ||
      !containerRef ||
      Math.abs(containerRef.scrollTop - unheardPanTravel - nextScrollTop) > 1
    )
      return false;
    unheardPanHeldFollow = true;
    return true;
  }

  function scrollInputActive(now: number) {
    return (
      pointerScrollOwnershipActive ||
      now - lastWheelAt <= ACTIVE_WHEEL_WINDOW_MS ||
      now - lastScrollInputAt <= SCROLL_INPUT_WINDOW_MS ||
      now - lastUserOwnedScrollMovementAt <= USER_SCROLL_IDLE_MS ||
      (touchMomentumRafId !== 0 && touchScrollEpoch === directScrollInputEpoch)
    );
  }

  /** Whether input that the page received explains a movement in this direction. */
  function explainsMovement(delta: number, now: number) {
    if (now - lastWheelAt <= ACTIVE_WHEEL_WINDOW_MS) return true;
    if (touchScrollEpoch !== directScrollInputEpoch)
      return now - lastScrollInputAt <= SCROLL_INPUT_WINDOW_MS;
    if (!scrollInputActive(now)) return false;
    // Upward input would have ended following. A finger that turned back would have said so.
    return delta < 0
      ? upwardTouchEpoch === directScrollInputEpoch && !autoScroll()
      : downwardTouchEpoch === directScrollInputEpoch;
  }

  /**
   * The browser scrolls on its own thread and can pan the transcript without sending the page any
   * event of the finger. Every write records its destination, so movement that starts elsewhere and
   * that the layout cannot explain is the reader's. Without this, following goes on under the finger
   * and pulls the transcript back on every swipe.
   */
  function claimUnheardPan() {
    if (
      !containerRef ||
      !(navigator.maxTouchPoints > 0) ||
      pointerScrollOwnershipActive ||
      suppressSyncScrollTop ||
      hydratingSession() ||
      stickyNavigationInProgress()
    )
      return;
    const top = containerRef.scrollTop;
    // Browsers round the destination of a write. That is not movement.
    const known =
      followWrite?.requested === lastObservedScrollTop ? followWrite.actual : lastObservedScrollTop;
    // A shorter range moves the transcript to its new end, and no further.
    const bottom = bottomScrollTop();
    const delta = top - Math.min(known, bottom);
    if (Math.abs(delta) < 0.1 || (delta < 0 && top >= bottom - 1)) return;
    const now = performance.now();
    if (explainsMovement(delta, now)) {
      if (unheardPanEpoch !== directScrollInputEpoch) return;
    } else {
      // One movement can still be a clamp that the layout has undone since. Hold automatic
      // scrolling until another one in the same direction tells. No clamp arrives at the end.
      const arrives = delta > 1 && top >= bottom - 1 && !scrollInputActive(now);
      const repeated = unheardPanTravel * delta > 0;
      unheardPanTravel = repeated ? unheardPanTravel + delta : delta;
      if (!arrives && (!repeated || Math.abs(unheardPanTravel) <= 1)) {
        holdUnheardPan();
        return;
      }
      pendingExpansionScrollAnchor = null;
      directMovementAnchor = null;
      pendingWheelResizeAnchor = null;
      takeDirectScroll(true);
      unheardPanEpoch = directScrollInputEpoch;
    }
    // Its movement is the only input this pan ever reports.
    lastScrollInputAt = now;
    if (delta > 0) {
      downwardTouchEpoch = directScrollInputEpoch;
      return;
    }
    upwardTouchEpoch = directScrollInputEpoch;
    resumeAutoScrollAfterDiffFocus = false;
    disengageBottomFollow();
  }

  // Once touch has detached the reader, proximity alone cannot reclaim the viewport.
  // Only a return pan or its momentum reaching the physical end can do that. Another
  // input source changes the epoch; explicit requests such as Send bypass this check.
  function touchAllowsReattachment(activeMovement = false) {
    return (
      touchScrollEpoch !== directScrollInputEpoch ||
      (activeMovement &&
        downwardTouchEpoch === directScrollInputEpoch &&
        getDistanceFromBottom(containerRef) <= 1)
    );
  }

  function touchMovesTranscript() {
    return (
      !!containerRef &&
      touchScrollEpoch === directScrollInputEpoch &&
      (pointerScrollOwnershipActive ? !nativeScrollbarActive : touchMomentumRafId !== 0) &&
      !autoScroll() &&
      !widthResizeActive &&
      !untrack(changedLayoutAnchor) &&
      !historyAnchorSettleOwner &&
      !pendingStructuralScrollAnchor &&
      !pendingExpansionScrollAnchor &&
      !stickyNavigationOwnsScroll() &&
      !editingMessage() &&
      !historyMovesTouchAnchor()
    );
  }

  /** An older page brings its own anchor. Until it arrives, that anchor misses changes inside its message. */
  function historyMovesTouchAnchor() {
    const pending = state.activeSessionId
      ? getCurrentPendingHistoryAnchor(state.activeSessionId)
      : null;
    return !!pending && (pending.owner !== 'history' || pending.firstMessageId !== messageIds()[0]);
  }

  function contentOffset(element: Element) {
    return (
      element.getBoundingClientRect().top -
      containerRef!.getBoundingClientRect().top +
      containerRef!.scrollTop
    );
  }

  function holdTouchReadingText() {
    const anchor = touchMovesTranscript() ? lastDetachedVisibleAnchor : null;
    let element: Element | null = anchor && getMountedScrollAnchorElement(anchor);
    if (element && element !== touchReadingText?.element) {
      // An image that turns out to be missing hides its paragraph.
      while (element?.matches('p:has(> [data-local-image])')) element = element.nextElementSibling;
      // Text in a box that scrolls by itself moves without any layout change.
      for (let box = element?.parentElement; box && box !== containerRef; box = box.parentElement) {
        if (
          box.scrollHeight > box.clientHeight + 1 &&
          /auto|scroll/.test(getComputedStyle(box).overflowY)
        )
          element = box;
      }
    }
    touchReadingText = element && { element, offset: contentOffset(element) };
  }

  /**
   * Content that renders late, such as a diagram, can push the text between two frames of a pan. The
   * scroll event precedes the resize observer and would remember the pushed text as the place that the
   * finger chose. The text then runs ahead of the finger or sticks. Move the coordinates by the same
   * amount first, so that only the finger's own movement is left.
   */
  function undoTouchLayoutShift() {
    if (!touchReadingText) return;
    // What is gone or hidden has no place.
    if (
      !containerRef ||
      touchReadingText.element.getClientRects().length === 0 ||
      !touchMovesTranscript()
    ) {
      touchReadingText = null;
      return;
    }
    const shift = contentOffset(touchReadingText.element) - touchReadingText.offset;
    if (Math.abs(shift) <= 0.5) return;
    const previousTop = containerRef.scrollTop;
    const observedTop = lastObservedScrollTop;
    const observedEpoch = lastObservedScrollInputEpoch;
    const anchorTop = directMovementAnchor?.scrollTop;
    // Near the end, a chat that got shorter was already scrolled back by the browser.
    const clamped =
      shift < 0 && getDistanceFromBottom(containerRef) <= 1
        ? Math.min(0, previousTop - observedTop)
        : 0;
    setPreservedScrollTop(previousTop + shift - clamped);
    const moved = containerRef.scrollTop - previousTop + clamped;
    touchReadingText.offset = contentOffset(touchReadingText.element);
    // The finger's movement has not been observed yet. Keep it for the scroll event.
    lastObservedScrollTop = observedTop + moved;
    lastObservedScrollInputEpoch = observedEpoch;
    lastDetachedVisibleAnchorScrollTop += moved;
    if (directMovementAnchor && anchorTop !== undefined)
      directMovementAnchor.scrollTop = anchorTop + moved;
    if (state.activeSessionId && getCurrentPendingHistoryAnchor(state.activeSessionId))
      refreshPendingHistoryAnchor();
  }

  function onScroll() {
    if (!containerRef) return;
    untrack(undoTouchLayoutShift);
    claimEarlyTouch('scroll');
    untrack(claimUnheardPan);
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
    const userScrollInputActive = scrollInputActive(now);
    // Layout can acquire an anchor between a wheel/key event and its native movement,
    // or while touch momentum goes on without any further input events.
    // Let the actual destination replace that pre-movement anchor.
    if (
      (nativeKeyScrollEpoch === directScrollInputEpoch ||
        touchScrollEpoch === directScrollInputEpoch ||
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
      if (touchScrollEpoch === directScrollInputEpoch) {
        touchSpeedSample.travel -= scrollDelta;
        const sampled = now - touchSpeedSample.at;
        if (sampled >= TOUCH_SPEED_WINDOW_MS) {
          touchSpeed = touchSpeedSample.travel / sampled;
          touchSpeedSample = { at: now, travel: 0 };
        }
        holdTouchMomentum();
      }
      releaseOffscreenBottomReserve();
    }
    // Reflow can clamp a followed destination before ResizeObserver runs. The prior
    // PageDown is still recent, but the clamp is not a new upward gesture. Neither is a held
    // thumb pulled back by a shrinking composer: a drag upward would leave the physical bottom.
    const clampedAtBottom =
      autoScrollEnabled &&
      scrollDelta < -0.5 &&
      lastObservedScrollInputEpoch === directScrollInputEpoch &&
      (!pointerScrollOwnershipActive || nativeScrollbarActive) &&
      top >= containerRef.scrollHeight - currentViewportHeight - 1;
    const userScrolledUp =
      !clampedAtBottom &&
      !unheardPanRafId &&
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
    // A forced layout can dispatch the clamp's scroll before resize delivery. Record
    // the old destination before mounting rows changes the range and corrects it.
    const observedBeforeMounts = lastObservedScrollTop;
    layoutClampedScroll =
      actualScrollMovement &&
      scrollDelta < -0.5 &&
      lastObservedScrollInputEpoch === directScrollInputEpoch &&
      !pointerScrollOwnershipActive &&
      currentViewportHeight > lastContainerClientHeight &&
      top >= containerRef.scrollHeight - currentViewportHeight - 1
        ? { from: observedBeforeMounts, to: top, at: now, inputEpoch: directScrollInputEpoch }
        : null;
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
    const mountsMovedScroll = lastObservedScrollTop !== observedBeforeMounts;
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
      scrollDelta > (touchScrollEpoch === directScrollInputEpoch ? 0 : 1) &&
      touchAllowsReattachment(userScrollInputActive);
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
    // Mount corrections already recorded their own destination. Restoring the older top would make
    // the scroll event they cause look like more wheel movement and apply the correction twice.
    if (!mountsMovedScroll) lastObservedScrollTop = decision.nextLastObservedScrollTop;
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
      untrack(holdTouchReadingText);
      // The final resize correction can emit a scroll event after the width pin is gone.
      // Keep the reader's block even if rewrapping has exposed an earlier prompt.
      if (actualScrollMovement || !lastDetachedVisibleAnchor?.element?.isConnected) {
        scheduleDetachedVisibleAnchorRefresh();
      }
      // One scroll event can cover far more than the wheel step that saved this row. Once the
      // row has left the mounted range, it no longer describes the reader's position.
      const savedDestination =
        movedLayoutAnchor && getMountedScrollAnchorElement(movedLayoutAnchor)
          ? movedLayoutAnchor
          : null;
      if (
        (pendingInlineDiffLoads.size > 0 || savedDestination) &&
        actualScrollMovement &&
        userScrollInputActive &&
        !layoutAnchorSettling &&
        !historyAnchorSettling &&
        !structuralAnchorSettling &&
        !pointerScrollOwnershipActive &&
        !diffFocusPauseActive &&
        !pendingExpansionScrollAnchor
      ) {
        let anchor: VisibleScrollAnchor | null = savedDestination;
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
          if (savedDestination) {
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
    // A fling stops for good at the last loaded row, but adding a page holds up drawing. Add one
    // in the middle of a fling only if the rest of it needs the room. The epoch ends this with
    // the gesture: a new press, a finger that turns back and nested scrolling do not renew it.
    const approachingTouchHistory =
      upwardTouchEpoch === directScrollInputEpoch &&
      userScrollInputActive &&
      actualScrollMovement &&
      scrollDelta < 0 &&
      top <= 1.5 * currentViewportHeight + touchSpeed * TOUCH_GLIDE_MS &&
      !historyLoadFailed();
    if (
      (top <= HISTORY_LOAD_THRESHOLD_PX || approachingHistory || approachingTouchHistory) &&
      canLoadTruncatedHistory() &&
      !stickyNavigationOwnsScroll() &&
      (!autoScrollEnabled || decision.nextAutoScroll === false)
    ) {
      void handleLoadOlderHistory();
    }
  }

  function preserveOpeningWheelDestination() {
    const sessionId = state.activeSessionId;
    if (
      !containerRef ||
      !sessionId ||
      initialPositioningSessionId() !== sessionId ||
      openingRange() === 'buffer' ||
      !shouldVirtualize() ||
      pointerScrollOwnershipActive ||
      deferredLayoutInputAnchor
    )
      return;

    // Until positioning reaches the bottom, the mounted tail can be far from
    // the viewport. Passive delivery may already include the first upward step.
    const movedUp = Math.max(0, lastObservedScrollTop - containerRef.scrollTop);
    if (getDistanceFromBottom(containerRef) > movedUp + 1) return;
    // The estimated first visible row can shrink when the buffer mounts. Use
    // the mounted row even if the wheel just moved it below the viewport.
    const id = messageIds()[visibleRange().coreStart];
    const anchor = id && captureMessageScrollAnchor(id);
    if (!anchor) return;
    const destination = {
      anchor,
      scrollTop: containerRef.scrollTop,
      inputEpoch: directScrollInputEpoch,
      sessionId,
    };
    deferredLayoutInputAnchor = destination;
    // Scroll notification can lag behind native movement. Process the actual
    // movement before the pending mounts can clamp it to the new bottom.
    queueMicrotask(() => {
      if (deferredLayoutInputAnchor !== destination) return;
      if (
        !disposed &&
        containerRef &&
        state.activeSessionId === sessionId &&
        directScrollInputEpoch === destination.inputEpoch &&
        !followRequested &&
        containerRef.scrollTop < lastObservedScrollTop - 0.5
      )
        onScroll();
      else deferredLayoutInputAnchor = null;
    });
  }

  function onWheel(event: WheelEvent) {
    if (
      !wheelListenerPassive &&
      state.answerScrollGestures &&
      handleAnswerWheel(event, jumpToAnswerBoundary)
    )
      return;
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
          // End can cancel the predicted movement before paint. A coalesced scroll
          // at the previous offset won't refresh the preview, so check again at idle.
          scheduleUpwardStickyHandoffRelease();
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
    // A gesture that started in the previous chat keeps reaching this list while its transcript is
    // still covered. Downward input agrees with initial positioning, and nothing would reschedule
    // the frame that takes the cover down. Upward input releases the cover below.
    if (initialScrollRafId && initialPositioningSessionId() !== state.activeSessionId) {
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
        preserveOpeningWheelDestination();
        disengageBottomFollow();
        if (applyWheelMovement && containerRef) {
          containerRef.scrollTop = Math.max(0, containerRef.scrollTop + deltaY);
        }
      }
      if (
        containerRef &&
        containerRef.scrollTop <= HISTORY_LOAD_THRESHOLD_PX &&
        canLoadTruncatedHistory() &&
        !stickyNavigationOwnsScroll()
      ) {
        void handleLoadOlderHistory();
      }
    }
  }

  const {
    answerModifierHeld,
    handleAnswerWheel,
    getWheelDeltaPixels,
    nestedScrollerWillConsumeWheel,
    nestedScrollerWillConsumeMovement,
    isTranscriptScrollKey,
  } = createInputGeometry({
    isMac,
    get containerRef() {
      return containerRef;
    },
  });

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
        (stickyNavigationOwnsScroll() && pointerTarget.closest('.assistant-message-flow-item')) ||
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
    }
    const touch = event.pointerType === 'touch';
    const previousEpoch = directScrollInputEpoch;
    beginPointerScroll(touch);
    // A tap can close a disclosure. A vertical pan advances the epoch again in handleTouchMove.
    if (touch && pausedDisclosureFollow?.inputEpoch === previousEpoch) {
      pausedDisclosureFollow.inputEpoch = directScrollInputEpoch;
    }
  }

  function beginPointerScroll(touch: boolean) {
    const container = containerRef;
    if (!container) return;
    takeDirectScroll(touch, () => {
      pointerScrollOwnershipActive = true;
      nativeScrollbarActive = !touch;
      if (touch && !shouldMeasureRows() && globalThis.ResizeObserver !== undefined) {
        shortTouchObserver ??= new ResizeObserver(() => untrack(undoTouchLayoutShift));
        for (const row of mountedMessageRows.values()) shortTouchObserver.observe(row);
      }
      holdScrollFloor();
      pointerScrollRange = bottomScrollTop();
      container.dataset.pointerScrollOwned = '';
      // Browser anchoring can otherwise adjust a detached, non-virtualized list
      // while the native thumb is held, then the next pointer move restores the
      // thumb's position. Let the pointer alone own scrolling until release.
      container.style.overflowAnchor = 'none';
    });
  }

  /** Ends every layout and navigation scroll in favor of one that the reader started. */
  function takeDirectScroll(touch: boolean, own?: () => void) {
    releaseUnheardPan();
    if (touch) releaseColdPrefixReserve();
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
    own?.();
    // The measured append animation writes directly, bypassing performScroll's pointer guard.
    cancelAppendScrollTransition();
    // Touch contact alone is not vertical movement. handleTouchMove records that input.
    if (!touch) lastScrollInputAt = performance.now();
    directScrollInputEpoch += 1;
    // A second finger-down can stop a fling before the first reverse touchmove.
    // Keep the previous rows available across that handoff.
    if (touch) touchScrollEpoch = directScrollInputEpoch;
    cancelDeferredLayoutAnchor();
    virtualPlaceholderReleaseBlockedUntil = lastScrollInputAt + USER_SCROLL_IDLE_MS;
  }

  /**
   * An opening transcript is empty at first and then covered until it is at its end. A finger that
   * comes down meanwhile has nothing to scroll, but the browser pans the transcript with it as soon
   * as it can. A press can also be lost or not count as the primary pointer. Let the finger own the
   * movement in each case, or following pulls the transcript back under it.
   */
  function claimEarlyTouch(source: 'scroll' | 'touchmove') {
    if (
      !scrollTouch?.early ||
      pointerScrollOwnershipActive ||
      !containerRef ||
      hydratingSession() ||
      // Follow records its destination before the scroll event. Allow for browser rounding.
      (source === 'scroll' &&
        (suppressSyncScrollTop || Math.abs(containerRef.scrollTop - lastObservedScrollTop) < 2)) ||
      containerRef.scrollHeight <= containerRef.clientHeight
    )
      return;
    pendingExpansionScrollAnchor = null;
    directMovementAnchor = null;
    pendingWheelResizeAnchor = null;
    beginPointerScroll(true);
  }

  function handleTouchStart(event: TouchEvent) {
    if (event.touches.length !== 1) return;
    const touch = event.touches[0];
    if (touch) trackScrollTouch(touch, event.target);
  }

  function trackScrollTouch(touch: Touch, target: EventTarget | null) {
    if (!containerRef || !(target instanceof Node)) return false;
    // The covered transcript is hidden, so the shell around it gets the touch.
    if (target !== containerRef.parentElement && !containerRef.contains(target)) return false;
    // Touch events stay on the starting element. If a row or sticky preview unmounts
    // mid-pan, even touchend no longer bubbles to the list or document.
    scrollTouch?.listeners.abort();
    const listeners = new AbortController();
    scrollTouch = {
      identifier: touch.identifier,
      x: touch.clientX,
      y: touch.clientY,
      early: !pointerScrollOwnershipActive,
      listeners,
    };
    const options = { passive: true, signal: listeners.signal };
    target.addEventListener('touchmove', handleTouchMove, options);
    target.addEventListener('touchend', handleTouchEnd, options);
    target.addEventListener('touchcancel', handleTouchEnd, options);
    return true;
  }

  function handleTouchMove(event: Event) {
    if (!scrollTouch || !(event instanceof TouchEvent) || event.touches.length !== 1) return;
    const touch = event.touches[0];
    if (!touch || touch.identifier !== scrollTouch.identifier) return;
    const deltaX = scrollTouch.x - touch.clientX;
    const deltaY = scrollTouch.y - touch.clientY;
    scrollTouch.x = touch.clientX;
    scrollTouch.y = touch.clientY;
    claimEarlyTouch('touchmove');
    if (scrollTouch.early && !pointerScrollOwnershipActive) return;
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
    if (deltaY > 0) {
      downwardTouchEpoch = directScrollInputEpoch;
    } else {
      // Release follow before the browser delivers movement, including after pointercancel
      // hands the gesture to native scrolling. Momentum must remain detached after touchend.
      upwardTouchEpoch = directScrollInputEpoch;
      resumeAutoScrollAfterDiffFocus = false;
      // The browser may not pan with an early finger. Then the transcript stays at its end and keeps
      // following. Otherwise its first scroll event releases it.
      if (!scrollTouch.early) disengageBottomFollow();
    }
  }

  function handleTouchEnd(event: Event) {
    if (!scrollTouch || !(event instanceof TouchEvent)) return;
    const remaining = Array.from(event.touches);
    if (remaining.some((touch) => touch.identifier === scrollTouch?.identifier)) return;
    // The remaining finger gets no new pointerdown. Rebind to its original target and
    // use its current position as the baseline without releasing the scroll range.
    for (const touch of remaining) {
      if (trackScrollTouch(touch, touch.target)) return;
    }
    scrollTouch.listeners.abort();
    scrollTouch = null;
    releasePointerScrollOwnership();
    scheduleTouchHistoryReserve();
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
    shortTouchObserver?.disconnect();
    const releasedThumb = nativeScrollbarActive;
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
      // The hold clips cold rows that measured taller, so its bottom can be tens of thousands of
      // pixels short of the real one. That is the destination the user dragged to, not new output:
      // land there and keep late measurements immediate until the layout settles.
      const sessionId = state.activeSessionId;
      // Commit the reserve released above first, so blank range does not count as clipped rows.
      if (releasedThumb) flush();
      if (
        releasedThumb &&
        sessionId &&
        getDistanceFromBottom(containerRef) > containerRef.clientHeight
      ) {
        bottomFollowResumePending = true;
        performScroll({ force: true, immediate: true });
        startFollowLoop(sessionId);
      }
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
        !unheardPanHeld() &&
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
    // Several disclosures can open and close before the reader scrolls. Each may hand the
    // viewport back to follow. Tools can move into a group meanwhile, so don't track which.
    const followPaused = pausedDisclosureFollow?.inputEpoch === directScrollInputEpoch;
    // Details disappear below their summary. Keep the current destination reachable
    // before removal so Chromium cannot clamp it backward while collapsing.
    const groupKey = control.dataset.activitySummaryGroupKey ?? null;
    if (groupKey && control.getAttribute('aria-expanded') === 'true') {
      pendingExpansionScrollAnchor = null;
      // A group can continue in later messages, whose details disappear as well.
      const last = [
        ...containerRef.querySelectorAll(`[data-activity-group-key="${CSS.escape(groupKey)}"]`),
      ].at(-1);
      // Virtualization can leave its end unmounted. Then reserve for all content below the
      // summary. The surplus is past the held position and is released with the collapse.
      const end = last?.closest('[data-activity-continues]')
        ? containerRef.getBoundingClientRect().top +
          containerRef.scrollHeight -
          containerRef.scrollTop -
          untrack(appendBottomReserve)
        : (last?.getBoundingClientRect().bottom ?? 0);
      reserveDisclosureCollapse(Math.max(0, end - control.getBoundingClientRect().bottom));
      if (!followPaused) {
        // No anchor settles this close. Release the surplus in the frame that first paints it,
        // before the track observer could, or the scrollbar thumb jumps.
        scheduleAppendReserveReconcile();
        return;
      }
    }
    // Anchor the stable outer row. The header gains padding and a border when opened.
    const followup = control.matches('.followup-action-label')
      ? control.closest<HTMLElement>('.followup-action')
      : null;
    // The disclosure button moves to the end of the text. Keep the bubble's top in place.
    const prompt = control.matches('.prompt-toggle')
      ? control.closest<HTMLElement>('.user-message-image-text-bubble, .user-message-card')
      : null;
    const message = followup ?? prompt;
    const messageRow = message?.closest<HTMLElement>('[data-msg-id]');
    const messageId = messageRow?.dataset.msgId;
    const messageKey = !messageId
      ? null
      : followup
        ? getFollowupExpansionKey(messageId)
        : getPromptExpansionKey(messageId);
    let promptReveal = 0;
    if (message && messageRow && messageKey) {
      // Titles and prompts wrap, so only the closed layout itself gives its height. The key drops
      // a height measured at another width or font.
      const closedKey = `${messageKey}:${containerRef.clientWidth}:${getFontLayoutSignature(messageRow)}`;
      const height =
        messageRow.getBoundingClientRect().height -
        (appliedRowHeightCorrections.get(messageRow) ?? 0);
      if (control.getAttribute('aria-expanded') === 'false') {
        setMessageBlockHeight(closedKey, height);
      } else {
        // Without a closed height, keep one line. The surplus is released with the collapse.
        const closedHeight =
          getMessageBlockHeight(closedKey) ??
          height -
            message.getBoundingClientRect().height +
            parseFloat(getComputedStyle(control).lineHeight);
        // The top of a long prompt can be far above its button. Bring it back into view, or
        // closing would leave only the space reserved below it.
        if (prompt) {
          promptReveal = Math.max(
            0,
            containerRef.getBoundingClientRect().top +
              getMessageJumpTopInset() -
              prompt.getBoundingClientRect().top
          );
        }
        reserveDisclosureCollapse(
          height - closedHeight + (followup ? getFollowupReplyExtraPadding(messageRow) : 0),
          Math.max(0, containerRef.scrollTop - promptReveal)
        );
      }
    }
    // Tool details likewise disappear below their header. Reserve the range first; the expansion
    // anchor captured below then keeps the header fixed instead of letting the clamp move it.
    const toolDetailId = control.matches('.tool-invocation-header')
      ? control.getAttribute('aria-controls')
      : null;
    if (toolDetailId && control.getAttribute('aria-expanded') === 'true') {
      const detail = document.getElementById(toolDetailId);
      if (detail && containerRef.contains(detail)) {
        reserveDisclosureCollapse(detail.getBoundingClientRect().height);
      }
    }
    const isDiffToggle = control.matches('.diff-view-toggle, .diff-view-item-expandable');
    const anchor = isDiffToggle
      ? (control.closest<HTMLElement>('.diff-view-item') ?? control)
      : (message ?? control);
    const activityItem = control.closest<HTMLElement>('[data-activity-part-id]');
    const activityMessageId = activityItem?.closest<HTMLElement>('[data-msg-id]')?.dataset.msgId;
    const activityPartId = activityItem?.dataset.activityPartId;
    const activityKey =
      activityMessageId && activityPartId ? `${activityMessageId}\u0000${activityPartId}` : null;
    const expandsActiveActivity =
      !!activityKey && control.getAttribute('aria-expanded') === 'false';
    const isDisclosure = !!(toolDetailId || messageKey || groupKey);
    const pauseFollow =
      (expandsActiveActivity ||
        (isDisclosure && control.getAttribute('aria-expanded') === 'false')) &&
      (autoScroll() || pinnedToBottom || followModeLocked);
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
    } else if (pauseFollow) {
      // The disclosure owns this geometry change so its details open below the clicked summary.
      const expansionScrollTop = containerRef.scrollTop;
      const trailing = distanceFromBottom();
      preserveActivityExitReserve();
      if (untrack(appendBottomReserve) > 0.5) appendBottomReserveTarget = expansionScrollTop;
      disengageBottomFollow();
      if (isDisclosure) {
        pausedDisclosureFollow = {
          inputEpoch: directScrollInputEpoch,
          alreadyLoading: new Set(loadingToolDetails()),
          openedTools: [],
          interrupted:
            trailing > 1 ? { output: outputMark(), expanded: new Set(expandedControls()) } : null,
        };
      }
    }
    if (toolDetailId && expandsActiveActivity && activityMessageId && activityPartId) {
      pausedDisclosureFollow?.openedTools.push({
        messageId: activityMessageId,
        partId: activityPartId,
      });
    }

    const resumeBottomFollow = pauseFollow || (isDisclosure && followPaused);
    pendingExpansionScrollAnchor = {
      ...expansionAnchor,
      top: expansionAnchor.top + promptReveal,
      resumeBottomFollow,
    };
    // A short transcript fills the viewport and can stay the same size across a toggle.
    if (isDisclosure && resumeBottomFollow) {
      scheduleVisibleMeasurement({ afterResize: true });
    }
    if (activityKey) presentation.inspectActivity(activityKey, expandsActiveActivity);
  }

  function scheduleAppendReserveReconcile() {
    if (appendReserveReconcileFrame) return;
    appendReserveReconcileFrame = requestAnimationFrame(() => {
      appendReserveReconcileFrame = 0;
      if (!disposed) reconcileAppendBottomReserve();
    });
  }

  function recordPaintedBottomReserve() {
    if (paintedBottomReserveFrame) return;
    const scheduledAt = performance.now();
    paintedBottomReserveFrame = requestAnimationFrame(() => {
      paintedBottomReserveFrame = 0;
      if (disposed) return;
      // The first frame after a suspension still has to retire space that was never on screen.
      if (document.hidden || performance.now() - scheduledAt >= BOTTOM_FOLLOW_RESUME_GAP_MS)
        recordPaintedBottomReserve();
      else paintedBottomReserve = untrack(appendBottomReserve);
    });
  }
  createEffect(appendBottomReserve, recordPaintedBottomReserve);

  function reserveDisclosureCollapse(
    disappearingHeight: number,
    top = containerRef?.scrollTop ?? 0
  ) {
    if (!containerRef) return;
    const shortfall =
      top - (containerRef.scrollHeight - containerRef.clientHeight - disappearingHeight);
    if (top > 0.5 && shortfall > 0.5) {
      appendBottomReserveTarget = top;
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
      !(state.answerScrollGestures && answerModifierHeld()) &&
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
          releaseUnheardPan();
          setReadingRestore(null);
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
      // A turn can already be aligned while its navigation loop waits for stable heights.
      // Hand it to the layout pass before invalidating the prefix can unmount the card.
      const navigating = stickyNavigationOwnsScroll();
      const targetId = navigating ? activeTurnNavigationTargetId() : null;
      const arrived = targetId ? captureArrivedTurnAnchor(targetId) : null;
      const readingTarget = arrived ? (captureThinkingResponseAnchor(arrived) ?? arrived) : null;
      const canPreserveAnchor =
        !autoScroll() &&
        (!navigating || !!arrived) &&
        !editingMessage() &&
        !pendingExpansionScrollAnchor;
      if (canPreserveAnchor && arrived) {
        animateTurnNavigationDestination(arrived.messageId);
        cancelStickyNavigation();
        rememberDetachedVisibleAnchor(readingTarget);
      }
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
        ? (readingTarget ??
          captureThinkingVisibleScrollAnchor() ??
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
        const resumeFollow = pendingWidthFollowCorrection && autoScroll();
        cancelWidthResize(anchor?.messageId ?? null);
        restoreVisibleScrollAnchor(anchor);
        // The reflow suspended the follower and its settlement no longer runs to restart it.
        const sessionId = state.activeSessionId;
        if (resumeFollow && sessionId) startFollowLoop(sessionId);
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
    const shell = containerRef.parentElement ?? containerRef;
    shell.addEventListener('touchstart', handleTouchStart, { passive: true });
    document.addEventListener('click', handleExternalLayoutClickCapture, true);
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('keydown', handleKeyDownCapture, true);
    document.addEventListener('pointerup', releasePointerScrollOwnership);
    document.addEventListener('pointercancel', releasePointerScrollOwnership);
    cleanups.push(selectionHold.bind());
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
        // Rows compensate for the ones above them, not for a change inside the row being read.
        untrack(undoTouchLayoutShift);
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
        holdBottomReserveThroughHostResize();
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
      // Consuming a reserve changes the observed track itself. A microtask still runs
      // inside resize delivery, so coalesce that write into the next animation frame.
      if (trackChanged) scheduleAppendReserveReconcile();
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
        backgroundServicePlacement.schedule();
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
      releaseTouchMomentum();
      diffFocusResumeRafId = 0;
      containerRef?.removeEventListener('pointerdown', handlePointerDown);
      scrollFloor.disconnect();
      shell.removeEventListener('touchstart', handleTouchStart);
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
      shortTouchObserver?.disconnect();
      rowAlignment.cancelFrame();
      if (appendReserveReconcileFrame) cancelAnimationFrame(appendReserveReconcileFrame);
      appendReserveReconcileFrame = 0;
      pendingRowHeightCorrections.clear();
      mountedMessageRows.clear();
      clearObservedVisibleMessages();
      if (stickyPreviewDebounceTimer) clearTimeout(stickyPreviewDebounceTimer);
      clearUpwardStickyHandoff();
      loadingRow.clearTimers();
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
    // The editor grows downward from its row. A lower anchor would push it up instead.
    untrack(() => rememberDetachedVisibleAnchor(captureMessageScrollAnchor(editing.messageId)));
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

  // Set once a transcript is on screen. Until then its scroll position is not the reader's.
  let revealedReading: { sessionId: string; tail: ReadingTail } | null = null;
  function rememberReadingPosition() {
    const revealed = revealedReading;
    if (!revealed || !containerRef?.isConnected || containerRef.clientHeight <= 1) return;
    // Unmounting removes the composer first. The list grows into its space, and the browser clamps
    // a reader near the end to the new bottom. Judge the position by the viewport they last saw.
    const growth = Math.max(0, containerRef.clientHeight - lastContainerClientHeight);
    const clamped =
      growth > 0 && getDistanceFromBottom(containerRef) <= 1
        ? Math.max(0, lastObservedScrollTop - containerRef.scrollTop)
        : 0;
    const anchor =
      followRequested || distanceFromBottom() + growth - clamped <= REATTACH_THRESHOLD_PX
        ? null
        : captureWidthResizeVisibleScrollAnchor();
    if (!anchor) {
      forgetReadingPosition(revealed.sessionId);
      return;
    }
    const { element: _element, diffHideDeficitEpoch: _epoch, ...reading } = anchor;
    reading.top -= clamped;
    if (reading.messageTop !== undefined) reading.messageTop -= clamped;
    saveReadingPosition(revealed.sessionId, { anchor: reading, tail: revealed.tail });
  }
  // The compute phase runs before rendering replaces the outgoing rows, while their geometry and
  // the plain fields above still describe what the reader last saw. Opening a chat in another
  // folder removes the rows while its selection is pending, before the active session changes.
  createEffect(
    (previous: string | null | undefined) => {
      const sessionId = state.pendingSessionSelectionId ?? state.activeSessionId;
      if (previous && previous !== sessionId) untrack(rememberReadingPosition);
      return sessionId;
    },
    () => {}
  );
  onCleanup(() => untrack(rememberReadingPosition));

  // Reveals the restored position, or gives the opening back to bottom follow.
  function finishReadingRestore(restore: ReadingRestore, target: 'position' | 'latest') {
    const { sessionId, position } = restore;
    setReadingRestore(null);
    forgetReadingPosition(sessionId);
    if (target === 'latest') {
      pinnedToBottom = true;
      setAutoScroll(true);
      setOpeningRange('tail');
      queueMicrotask(() => {
        if (disposed || state.activeSessionId !== sessionId || !followRequested) return;
        performScroll({ force: true, immediate: true });
        startFollowLoop(sessionId);
      });
      return;
    }
    pendingInitialHistoryFillSessionId = null;
    setInitialPositioningSessionId(null);
    setUnreadTail({ sessionId, tail: position.tail });
    if (directScrollInputEpoch !== restore.inputEpoch) return;
    rememberDetachedVisibleAnchor(position.anchor);
    // Late row work can still move the revealed rows. Hold them like any structural change.
    queueMicrotask(() => {
      if (
        directScrollInputEpoch === restore.inputEpoch &&
        genericStructuralAnchorCanOwnScroll(sessionId)
      )
        scheduleStructuralScrollAnchorRestore(position.anchor, sessionId, false);
    });
  }

  async function startReadingRestore(restore: ReadingRestore) {
    const { sessionId } = restore;
    const { anchor } = restore.position;
    const isCurrent = () =>
      !disposed && readingRestore() === restore && state.activeSessionId === sessionId;
    restore.inputEpoch = directScrollInputEpoch;
    // A waiting prompt sits at the end and needs an answer before anything else.
    if (hasActivePermission() || hasActiveQuestion()) {
      finishReadingRestore(restore, 'latest');
      return;
    }
    for (
      let page = 0;
      page < READING_RESTORE_PAGE_LIMIT &&
      !messageIndexById().has(anchor.messageId) &&
      isSessionHistoryTruncated(sessionId) &&
      !isSessionHistoryLoadFailed(sessionId);
      page += 1
    ) {
      await handleLoadOlderHistory();
      if (!isCurrent()) return;
    }
    if (!messageIndexById().has(anchor.messageId)) {
      finishReadingRestore(restore, 'latest');
      return;
    }

    let attempts = 0;
    let stableFrames = 0;
    let previousHeight = -1;
    let previousTop = -1;
    const settle = () => {
      if (!isCurrent() || !containerRef) return;
      // A prompt can also arrive while the saved position is being measured.
      if (hasActivePermission() || hasActiveQuestion()) {
        finishReadingRestore(restore, 'latest');
        return;
      }
      if (directScrollInputEpoch !== restore.inputEpoch) {
        finishReadingRestore(restore, 'position');
        return;
      }
      // The cached follow-up card belongs to the height the reader left. Judging the position before
      // it mounts can clamp to a shorter end. Its lookup has its own timeout.
      if (initialFollowupRestore()?.sessionId === sessionId) {
        requestAnimationFrame(settle);
        return;
      }
      attempts += 1;
      const undisturbed = Math.abs(containerRef.scrollTop - previousTop) <= 0.5;
      restoreVisibleScrollAnchor(anchor, { useMessageOffsetFallback: true });
      if (openingRange() !== 'buffer') {
        // Measure the reader's viewport first, then the rows around it.
        setOpeningRange('buffer');
        requestAnimationFrame(settle);
        return;
      }
      // A changed transcript may no longer reach the saved offset. Unchanged geometry is settled
      // either way, so it does not wait for an exact match.
      const { scrollHeight, scrollTop: top } = containerRef;
      stableFrames =
        undisturbed &&
        getMountedScrollAnchorElement(anchor) &&
        scrollHeight === previousHeight &&
        Math.abs(top - previousTop) <= 0.5
          ? stableFrames + 1
          : 0;
      previousHeight = scrollHeight;
      previousTop = top;
      if (stableFrames < 2 && attempts < STRUCTURAL_ANCHOR_SETTLE_FRAME_LIMIT) {
        requestAnimationFrame(settle);
        return;
      }
      finishReadingRestore(
        restore,
        distanceFromBottom() <= REATTACH_THRESHOLD_PX ? 'latest' : 'position'
      );
    };
    requestAnimationFrame(settle);
  }

  createEffect(
    () => state.activeSessionId,
    (sessionId) => {
      reattachedBottom = null;
      clearPausedDisclosureFollow();
      const editingAtSessionStart = untrack(editingMessage);
      const reading = untrack(() => openReadingRestore(sessionId));
      setReadingRestore(reading);
      setUnreadTail(null);
      touchScrollEpoch = -1;
      resetPendingHistoryGeneration();
      cancelScheduledStickyPreviewFrame();
      cancelWidthResize();
      setAppendBottomReserve(0);
      paintedBottomReserve = 0;
      hostResizeHold = null;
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
      resumedReserve = 'none';
      returnHold = null;
      transcriptMissed = false;
      endRequestedWhileMissed = false;
      setAwaitingMissedTranscript(false);
      deferredScrollToBottomRequestKey = null;
      expectedScrollTop = -1;
      ignoreScrollUntil = 0;
      followModeLocked = false;
      lastScrollInputAt = Number.NEGATIVE_INFINITY;
      lastUserOwnedScrollMovementAt = Number.NEGATIVE_INFINITY;
      releaseTouchMomentum();
      pinnedToBottom = !editingAtSessionStart && !reading;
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
      setAutoScroll(!editingAtSessionStart && !reading);
      if (!editingAtSessionStart && !reading && !untrack(() => state.messagesLoading)) {
        queueMicrotask(() => performScroll());
      }
    }
  );

  // A chat in another folder that cannot be opened gives this transcript back. Its rows were removed
  // while the switch was pending, so it opens at its saved position or its end like any other return.
  createEffect(
    () => ({ active: state.activeSessionId, pending: state.pendingSessionSelectionId }),
    ({ active, pending }, previous) => {
      if (
        !previous?.pending ||
        pending ||
        active !== previous.active ||
        active === previous.pending
      )
        return;
      if (!active || untrack(editingMessage)) return;
      const reading = untrack(() => openReadingRestore(active));
      if (!reading && !followRequested) return;
      setReadingRestore(reading);
      if (!reading) pendingInitialScrollSessionId = active;
      setOpeningRange('tail');
      setInitialPositioningSessionId(active);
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
    () =>
      [
        state.activeSessionId,
        messages().length,
        // A pending switch removes the rows even after this session's own load has finished.
        // Position them once they return, or nothing releases the cover the return puts up.
        state.messagesLoading || !!state.pendingSessionSelectionId,
      ] as const,
    ([sessionId, length, loading]) => {
      if (loading) return;
      if (length === 0) {
        setInitialPositioningSessionId(null);
        const restore = untrack(readingRestore);
        if (restore) finishReadingRestore(restore, 'latest');
        return;
      }
      queueMicrotask(() => {
        if (state.activeSessionId !== sessionId) return;
        scheduleVisibleMeasurement();
        if (stickyNavigationOwnsScroll()) return;
        const restore = readingRestore();
        if (restore) {
          pendingInitialScrollSessionId = null;
          if (restore.inputEpoch === null) void startReadingRestore(restore);
          return;
        }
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
      if (requestChanged && transcriptMissed) endRequestedWhileMissed = true;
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

  const { modelChangeMap, previousTrailingFileEventSignatureMap } = createRowMetadata({ segments });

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
    const inputEpoch = directScrollInputEpoch;
    const navigationEpoch = stickyJumpSettleEpoch;
    const generation = activeSessionGeneration;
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
          // Always release it, but let newer input or navigation keep its destination.
          if (
            inputEpoch === directScrollInputEpoch &&
            navigationEpoch === stickyJumpSettleEpoch &&
            generation === activeSessionGeneration &&
            !autoScroll()
          ) {
            restoreVisibleScrollAnchor(preferredAnchor);
          }
        }
        pendingThinkingLayoutAnchor = null;
      }
    });

    previousThinkingLayoutSignatures = new Map(current);
  });

  const { assistantRetryStates } = createRetryLayout({
    segments,
    scheduleChangedLayoutRowMeasurements,
  });

  const activityLayout = createActivityLayout({
    segments,
    responseStatus,
    requests,
    exitingActivityPartKeys,
    activeSessionWorking,
    getMessageEntryRenderGeometrySignature,
    preserveActivityExitReserve,
    previousTrailingFileEventSignatureMap,
    inlineEditMessageIds,
    inlineThinkingMessageIds,
  });
  const {
    tailCompactActivityMessages,
    compactActivityMessages,
    trailingActivityTurnState,
    activeActivityMessageIds,
    activeToolActivityMessageIds,
    canCompactActivityPart,
    historyMessageRenderGeometrySignatures,
  } = activityLayout;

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
      // Even folded compactions end preceding previews without replacing the real prompt.
      return (
        isTurnAssistant ||
        (inTurn &&
          (message.info.role === 'user' || message.info.mode === 'automatic') &&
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
  const [awaitingMissedTranscript, setAwaitingMissedTranscript] = createSignal(false, {
    ownedWrite: true,
  });
  const motionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  const [reducedMotion, setReducedMotion] = createSignal(motionQuery?.matches ?? false);
  let lastVisibilityHidden = document.hidden;
  // Set in the same task as the events that decide on a hold, before Solid commits signals.
  let transcriptMissed = false;
  let endRequestedWhileMissed = false;
  let returnHoldFrame = 0;

  function holdTextForReturn() {
    const sessionId = state.activeSessionId;
    if (
      !holdsTextOnReturn() ||
      endRequestedWhileMissed ||
      !sessionId ||
      revealedReading?.sessionId !== sessionId ||
      !containerRef ||
      containerRef.clientHeight <= 1 ||
      !followRequested ||
      !canResumeFollow()
    )
      return false;
    const anchor =
      captureExactPaintedVisibleScrollAnchor(0, true, true) ??
      captureWidthResizeVisibleScrollAnchor();
    if (!anchor) return false;
    const { tail } = revealedReading;
    disengageBottomFollow();
    rememberDetachedVisibleAnchor(anchor);
    setUnreadTail({ sessionId, tail });
    returnHold = {
      sessionId,
      anchor,
      inputEpoch: directScrollInputEpoch,
      scrollHeight: containerRef.scrollHeight,
    };
    return true;
  }

  function restoreHeldText() {
    const hold = returnHold;
    if (!hold || hold.inputEpoch !== directScrollInputEpoch) return;
    // Structural restoration reads the committed follow state.
    flush();
    if (!genericStructuralAnchorCanOwnScroll(hold.sessionId)) return;
    clearPendingStructuralScrollAnchor();
    restoreVisibleScrollAnchor(hold.anchor, { useMessageOffsetFallback: true });
    scheduleStructuralScrollAnchorRestore(hold.anchor, hold.sessionId, false);
  }

  /** Decides between the held text and the end once the page is visible and nothing is missing. */
  function settleReturnHold() {
    const hold = returnHold;
    if (!hold) return;
    // An earlier hold can still have a frame waiting.
    cancelAnimationFrame(returnHoldFrame);
    let attempts = 0;
    let stableFrames = 0;
    let previousHeight = -1;
    const settle = () => {
      if (disposed || returnHold !== hold || !containerRef) return;
      // The reveal or the missed transcript starts this again.
      if (document.hidden || transcriptMissed) return;
      const { scrollHeight } = containerRef;
      attempts += 1;
      stableFrames = scrollHeight === previousHeight ? stableFrames + 1 : 0;
      previousHeight = scrollHeight;
      if (stableFrames < 2 && attempts < STRUCTURAL_ANCHOR_SETTLE_FRAME_LIMIT) {
        returnHoldFrame = requestAnimationFrame(settle);
        return;
      }
      finishReturnHold(hold, containerRef);
    };
    returnHoldFrame = requestAnimationFrame(settle);
  }

  function finishReturnHold(hold: ReturnHold, container: HTMLElement) {
    const { sessionId } = hold;
    returnHold = null;
    const below = distanceFromBottom() - untrack(appendBottomReserve);
    const readerMoved = hold.inputEpoch !== directScrollInputEpoch;
    const holds =
      below >
      (readerMoved
        ? REATTACH_THRESHOLD_PX
        : container.clientHeight * RETURN_HOLD_MIN_VIEWPORT_SHARE);
    if (holds || editingMessage() || diffFocusPauseActive || stickyNavigationOwnsScroll()) {
      if (container.scrollHeight <= hold.scrollHeight + 1) setUnreadTail(null);
      return;
    }
    // Ease the few missed lines into view like live output.
    clearPendingStructuralScrollAnchor();
    lastAutoScrolledBottomScrollTop = container.scrollTop;
    bottomFollowMotion.reset();
    pinnedToBottom = true;
    setAutoScroll(true);
    queueMicrotask(() => {
      if (disposed || state.activeSessionId !== sessionId || !autoScroll()) return;
      if (distanceFromBottom() > 1) performScroll({ force: true });
      startFollowLoop(sessionId);
    });
  }

  /** So much was missed that the held text is no longer loaded: open at the end, before paint. */
  function releaseLostReturnHold() {
    const hold = returnHold;
    if (!hold || untrack(messageIndexById).has(hold.anchor.messageId)) return;
    clearPendingStructuralScrollAnchor();
    rememberDetachedVisibleAnchor(null);
    pinnedToBottom = true;
    setAutoScroll(true);
    flush();
    bottomFollowResumePending = true;
    performScroll({ force: true, immediate: true });
    startFollowLoop(hold.sessionId);
  }
  onCleanup(() => cancelAnimationFrame(returnHoldFrame));
  let bottomBeforeHide:
    | { sessionId: string | null; scrollHeight: number; clientHeight: number }
    | undefined;
  const canResumeFollow = () =>
    autoScroll() &&
    !editingMessage() &&
    !diffFocusPauseActive &&
    !pointerScrollOwnershipActive &&
    !stickyNavigationOwnsScroll();
  /** Immediate presentation groups a finished preview that is on screen, so its space counts too. */
  function groupPaintedPreviews(showImmediately: () => void) {
    const unpainted = Math.max(0, untrack(appendBottomReserve) - paintedBottomReserve);
    paintedBottomReserve = Number.POSITIVE_INFINITY;
    showImmediately();
    flush();
    paintedBottomReserve = Math.max(0, untrack(appendBottomReserve) - unpainted);
  }
  const onVisibilityChange = () => {
    // Native events can arrive back-to-back before the presentation signal commits.
    const wasHidden = lastVisibilityHidden;
    const hidden = document.hidden;
    lastVisibilityHidden = hidden;
    if (hidden && !wasHidden) holdTextForReturn();
    if (returnHold) {
      setPresentationHidden(hidden);
      if (!hidden && wasHidden) {
        restoreHeldText();
        settleReturnHold();
      }
      return;
    }
    const resumesFollow = canResumeFollow();
    if (hidden && !wasHidden && resumesFollow && containerRef) {
      bottomBeforeHide = {
        sessionId: state.activeSessionId,
        scrollHeight: containerRef.scrollHeight,
        clientHeight: containerRef.clientHeight,
      };
    }
    if (resumesFollow && (hidden || wasHidden)) {
      // Set this before flushing presentation so its layout corrections cannot ease.
      bottomFollowResumePending = true;
      resumedReserve = 'painted';
      bottomFollowMotion.reset();
      cancelAppendScrollTransition();
    }
    if (hidden && !wasHidden && resumesFollow) {
      groupPaintedPreviews(() => setPresentationHidden(hidden));
    } else setPresentationHidden(hidden);
    const sessionId = state.activeSessionId;
    if (!hidden && wasHidden && resumesFollow && sessionId) {
      performScroll({ immediate: true, visibilityRestore: true });
      startFollowLoop(sessionId);
    }
    if (!hidden) bottomBeforeHide = undefined;
  };
  const onMissedTranscript = (sessionId: string, pending: boolean) => {
    if (sessionId !== state.activeSessionId) return;
    transcriptMissed = pending;
    if (!pending) endRequestedWhileMissed = false;
    if (pending && !returnHold && canResumeFollow()) {
      bottomFollowResumePending = true;
      resumedReserve = 'painted';
      groupPaintedPreviews(() => setAwaitingMissedTranscript(true));
      return;
    }
    setAwaitingMissedTranscript(pending);
    if (!pending) releaseLostReturnHold();
    if (returnHold) {
      if (!pending) settleReturnHold();
    } else if (!pending && bottomFollowResumePending && canResumeFollow()) {
      // Late row measurements stay immediate until this follower settles.
      startFollowLoop(sessionId);
    }
  };
  const onTranscriptSync = (sessionId: string) => {
    if (sessionId !== state.activeSessionId || !transcriptMissed) return;
    if (document.hidden) return;
    const hold = returnHold;
    if (!hold) {
      if (!holdTextForReturn()) return;
    } else if (hold.inputEpoch === directScrollInputEpoch) {
      // A closing keyboard can have moved the text since the page was hidden.
      hold.anchor =
        captureExactPaintedVisibleScrollAnchor(0, true, true) ??
        captureWidthResizeVisibleScrollAnchor() ??
        hold.anchor;
    }
    restoreHeldText();
  };
  onCleanup(
    registerMissedTranscriptHandler(
      onMissedTranscript,
      (sessionId) => transcriptMissed && state.activeSessionId === sessionId
    )
  );
  onCleanup(registerTranscriptSyncHandler(onTranscriptSync));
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
            groupOnContent: part.type === 'reasoning',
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
        } else if (part.type === 'compaction' || shouldShowAssistantPartInline(part)) {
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
      sessionId,
      revertBoundary: stagedRevertBoundary(),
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
        presentationHidden() ||
        awaitingMissedTranscript() ||
        reducedMotion() ||
        hasActivePermission() ||
        hasActiveQuestion(),
      immediate:
        presentationHidden() ||
        awaitingMissedTranscript() ||
        reducedMotion() ||
        hasActivePermission() ||
        hasActiveQuestion() ||
        entries.some((entry) => entry.info.role === 'assistant' && !!entry.info.error),
    };
  });
  createEffect(presentationSource, (input, previous) => {
    if (!input || input.immediate) clearTraySpace();
    if (!input) return presentation.reset();
    // Restore reveals the old boundary. Committing a rewind removes it.
    const restoring =
      input.sessionId &&
      input.sessionId === previous?.sessionId &&
      !input.revertBoundary &&
      previous.revertBoundary &&
      untrack(messageIndexById).has(previous.revertBoundary);
    presentation.update(restoring ? { ...input, historyItemCount: input.items.length } : input);
    if (!restoring || !input.sessionId || !followRequested || !untrack(canResumeFollow)) return;
    // Follow the restored snapshot through virtual row measurement without easing.
    cancelAppendScrollTransition();
    bottomFollowResumePending = true;
    performScroll({ force: true, immediate: true });
    startFollowLoop(input.sessionId);
  });

  const activityGroups = createActivityGroups({
    segments,
    activityLayout,
    presentation,
    retainedActivityPartKeys,
    exitingActivityPartKeys,
    visibleActiveActivityPartKeys,
    scheduleChangedLayoutRowMeasurements,
    reserveCollapsedActivityGroupSpace,
  });
  const { assistantActivityGroupMap } = activityGroups;

  const dialogSummaries = createDialogSummaries({
    segments,
    activityGroups,
    canonicalMessageSnapshots,
    messages,
    scheduleChangedLayoutRowMeasurements,
    trailingSummaryMessageId,
    modelChangeMap,
    tailCompactActivityMessages,
  });
  const {
    assistantDialogSummaryMap,
    modelChangeAfterSummaryMessageIds,
    trailingAssistantDialogSummary,
    sessionPauseMap,
    rowSessionPauseMap,
    rowAssistantDialogSummaryMap,
    knownZeroHeightMessageIds,
  } = dialogSummaries;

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
      return getLinkedToolCallKeys(
        rendered,
        previousTrailingFileEventSignatureMap(),
        streamingLayoutProjection()
      );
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

  const { messageBlockBoundaryMap } = createRowBoundaries({
    segments,
    requests,
    activityLayout,
    activityGroups,
    dialogSummaries,
    scheduleChangedLayoutRowMeasurements,
    modelChangeMap,
  });

  const hasBuildAgent = createMemo(() => state.agents.some((agent) => agent.name === 'build'));
  const [jumpToLatestPress, setJumpToLatestPress] = createSignal<{
    pointerId: number;
    button: HTMLButtonElement;
  } | null>(null);
  // The newest message when the reader last left this chat, kept until they reach the end again.
  const hasUnreadReplies = createMemo(() => {
    const unread = unreadTail();
    if (!unread || unread.sessionId !== state.activeSessionId) return false;
    const tailIndex = messageIndexById().get(unread.tail.messageId);
    if (tailIndex === undefined) return false;
    const entries = messages();
    return (
      (!unread.tail.complete && entries[tailIndex]?.info.role === 'assistant') ||
      entries.slice(tailIndex + 1).some((entry) => entry.info.role === 'assistant')
    );
  });
  createEffect(
    () => autoScroll() && !readingRestore(),
    (following) => {
      if (following) setUnreadTail(null);
    }
  );
  // A prompt below the held text blocks the work, so the button names it.
  const promptBelow = createMemo(() => {
    if (!holdsTextOnReturn() || autoScroll()) return null;
    const label = hasActivePermission()
      ? 'Review permission'
      : hasActiveQuestion()
        ? 'Answer question'
        : null;
    if (!label || !containerRef) return null;
    scrollTop();
    viewportHeight();
    measurementVersion();
    trackLayoutVersion();
    const prompts = trackRef?.querySelectorAll('.permission-prompt, .question-prompt-card');
    const prompt = prompts?.item(prompts.length - 1);
    // A virtualized prompt below the mounted rows has no element.
    if (!prompt) return shouldVirtualize() ? label : null;
    return prompt.getBoundingClientRect().top >= containerRef.getBoundingClientRect().bottom - 24
      ? label
      : null;
  });
  const jumpToLatestText = () => promptBelow() ?? (hasUnreadReplies() ? 'New replies' : null);
  const jumpToLatestLabel = () =>
    promptBelow() ?? (hasUnreadReplies() ? 'Jump to new replies' : 'Scroll to latest message');
  const showJumpToLatest = createMemo(() => {
    if (autoScroll() || readingRestore() || messages().length === 0) return false;
    if (editingMessage()) return false;
    if (jumpToLatestPress()?.button.isConnected) return true;
    // Reactive triggers for the DOM-based distance read below; measurement
    // version covers content growing below the viewport without scrolling.
    scrollTop();
    viewportHeight();
    measurementVersion();
    trackLayoutVersion();
    // Until the missed output has settled, a short addition may still be followed.
    if (returnHold && returnHold.inputEpoch === directScrollInputEpoch)
      return distanceFromBottom() > viewportHeight() * RETURN_HOLD_MIN_VIEWPORT_SHARE;
    // A short new reply can fit in less hidden space than the plain button waits for.
    return (
      distanceFromBottom() >
      (jumpToLatestText() ? REATTACH_THRESHOLD_PX : JUMP_TO_LATEST_MIN_HIDDEN_CONTENT_PX)
    );
  });

  function answerViewportTop(container: HTMLElement, bounds: DOMRect) {
    if (!displayedStickyUserMessagePreview()) return bounds.top;
    const gap = container.querySelector('.latest-user-message-sticky-bottom-solid');
    return gap?.getBoundingClientRect().bottom ?? bounds.top;
  }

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
    let clippedAnswerId: string | null = null;
    if (visibleMessages.length === 0) return { primary: null, visibleIds, clippedAnswerId };
    const container = containerRef;
    let firstVisibleIndex: number | null = null;
    if (container) {
      const containerBounds = container.getBoundingClientRect();
      const visibleTop = containerBounds.top + getMessageJumpTopInset();
      let answerTop: number | undefined;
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
        // Only the row crossing the reading edge can have a visible footer and
        // a hidden start. Progress and tools above the final text don't count.
        if (
          entry.info.role === 'assistant' &&
          entry.info.time.completed &&
          bounds.bottom <= containerBottom
        ) {
          answerTop ??= answerViewportTop(container, containerBounds);
          if (bounds.top < answerTop && bounds.bottom > answerTop) {
            const answer = row.querySelector('.assistant-message-flow-item-final');
            if (answer && answer.getBoundingClientRect().top < answerTop - 0.5) {
              clippedAnswerId = entry.info.id;
            }
          }
        }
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
    return { primary, visibleIds, clippedAnswerId };
  };
  // Share one visible-row scan between the rail and footer, even during streaming growth.
  const activeTurnState = createMemo(readActiveTurnState, {
    equals: (previous, next) =>
      previous.primary === next.primary &&
      previous.clippedAnswerId === next.clippedAnswerId &&
      sameKeys(previous.visibleIds, next.visibleIds),
  });
  const clippedAnswerId = createMemo(() => activeTurnState().clippedAnswerId);
  const answerStartJump = createMemo(() => {
    const messageId = clippedAnswerId();
    if (!messageId || editingMessage() || hasExpandedDiffOverlay()) return null;
    return {
      messageId,
      run: () => {
        const answer = mountedMessageRows
          .get(messageId)
          ?.querySelector<HTMLElement>('.assistant-message-flow-item-final');
        if (answer) jumpToAnswerBoundary(answer, 'start');
      },
    };
  });

  const { waitForMessageRow, alignMountedMessage } = createTurnDestination({
    get containerRef() {
      return containerRef;
    },
    setScrollTop,
    measurementVersion,
    setStickyPreviewScrollTop,
    mountedMessageRows,
    messages,
    finishWidthResizeNow,
    getContainerScrollTopForVirtualOffset,
    shouldMeasureRows,
    shouldVirtualize,
    virtualMetrics,
    setPreservedScrollTop,
    getMessageJumpTopInset,
  });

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
    rememberDetachedVisibleAnchor(captureTurnNavigationAnchor(messageId));
  }

  function captureArrivedTurnAnchor(messageId: string): VisibleScrollAnchor | null {
    const target = captureTurnNavigationAnchor(messageId);
    if (!containerRef || !target?.element?.classList.contains('user-message-card')) return null;
    const offset = target.top - getMessageJumpTopInset();
    if (Math.abs(offset) <= 1) return target;
    // A short final answer can leave too little content to reach the inset.
    return offset > 0 &&
      target.top < containerRef.clientHeight &&
      getDistanceFromBottom(containerRef) <= 1
      ? target
      : null;
  }

  function captureTurnNavigationAnchor(messageId: string): VisibleScrollAnchor | null {
    const target = getStickyUserMessageSourceElement(messageId);
    const row = mountedMessageRows.get(messageId);
    const containerRect = containerRef?.getBoundingClientRect();
    return target && row && containerRect
      ? {
          messageId,
          element: target,
          top: target.getBoundingClientRect().top - containerRect.top,
          messageTop: row.getBoundingClientRect().top - containerRect.top,
          topPad: visibleRange().topPad,
        }
      : captureMessageScrollAnchor(messageId);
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

  function jumpToAnswerBoundary(answer: HTMLElement, edge: 'start' | 'end') {
    const container = containerRef;
    const row = answer.closest<HTMLElement>('[data-msg-id]');
    const messageId = row?.dataset.msgId;
    if (
      !container ||
      !messageId ||
      mountedMessageRows.get(messageId) !== row ||
      editingMessage() ||
      hasExpandedDiffOverlay() ||
      pointerScrollOwnershipActive
    )
      return false;

    // Before completion only the current text part is an answer. Earlier Markdown
    // in this same row may describe progress before a tool or a later text part.
    const final = answer.classList.contains('assistant-message-flow-item-final');
    if (!final) {
      if (messageId !== lastAssistantID()) return false;
      const message = messages()[messageIndexById().get(messageId) ?? -1];
      if (!message || !isAssistantMessage(message.info) || message.info.time.completed)
        return false;
      const partId = state.streamingPartId ?? getFinalAssistantTextPartId(message.parts, true);
      if (!partId || answer.dataset.assistantRenderKey !== `part:${partId}`) return false;
    }

    const viewport = container.getBoundingClientRect();
    const top = answerViewportTop(container, viewport);
    const bounds = answer.getBoundingClientRect();
    if (edge === 'start' ? bounds.top >= top - 0.5 : bounds.bottom <= viewport.bottom + 0.5)
      return false;

    cancelStickyNavigation();
    directScrollInputEpoch += 1;
    userScrollOwnershipEpoch += 1;
    cancelDeferredLayoutAnchor();
    clearPendingStructuralScrollAnchor();
    clearUpwardStickyHandoff();
    directMovementAnchor = null;
    historyAnchorSettleOwner = null;
    resumeAutoScrollAfterDiffFocus = false;
    finishWidthResizeNow();
    releaseColdPrefixReserve();
    setStickyNavigationInProgress(true);
    disengageBottomFollow();

    const epoch = stickyJumpSettleEpoch;
    const generation = activeSessionGeneration;
    const inset = getMessageJumpTopInset();
    // Keep Copy and Fork in reach without scrolling into the next turn.
    const footer =
      edge === 'end' && final
        ? (trailingAssistantDialogSummary()?.message.info.id === messageId
            ? container.querySelector('.trailing-assistant-summary-row')
            : row
          )?.querySelector('.assistant-dialog-summary-content')
        : null;
    // If the real prompt scrolls back into view it replaces the pinned copy.
    // Retain that space rather than alternating between two destinations.
    const startInset = top - viewport.top + inset;
    let stableFrames = 0;
    let attempts = 0;
    const align = () => {
      if (disposed || stickyJumpSettleEpoch !== epoch) return;
      if (generation !== activeSessionGeneration || !row.contains(answer) || !answer.isConnected) {
        setStickyNavigationInProgress(false);
        return;
      }
      const rect = container.getBoundingClientRect();
      const target = (footer?.isConnected ? footer : answer).getBoundingClientRect();
      const offset =
        edge === 'start'
          ? target.top - Math.max(rect.top + startInset, answerViewportTop(container, rect) + inset)
          : target.bottom - rect.bottom + inset;
      const destination = Math.max(
        0,
        Math.min(container.scrollTop + offset, container.scrollHeight - container.clientHeight)
      );
      if (Math.abs(destination - container.scrollTop) > 0.5) {
        setPreservedScrollTop(destination);
        stableFrames = 0;
      } else stableFrames += 1;
      if (++attempts < STICKY_NAVIGATION_SETTLE_FRAME_LIMIT && stableFrames < 2) {
        requestAnimationFrame(align);
        return;
      }
      rememberDetachedVisibleAnchor(captureWidthResizeVisibleScrollAnchor());
      refreshPendingHistoryAnchor({ messageId });
      setStickyNavigationInProgress(false);
    };
    align();
    return true;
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

  const { handleLoadOlderHistory } = createHistoryLoading({
    segments,
    anchorCapture,
    get containerRef() {
      return containerRef;
    },
    get trackRef() {
      return trackRef;
    },
    get directScrollInputEpoch() {
      return directScrollInputEpoch;
    },
    get userScrollOwnershipEpoch() {
      return userScrollOwnershipEpoch;
    },
    get activeSessionGeneration() {
      return activeSessionGeneration;
    },
    get historyAnchorSettleOwner() {
      return historyAnchorSettleOwner;
    },
    set historyAnchorSettleOwner(value) {
      historyAnchorSettleOwner = value;
    },
    activeOlderHistoryLoads,
    pendingOlderHistoryAnchors,
    get nativeScrollbarActive() {
      return nativeScrollbarActive;
    },
    setMeasurementVersion,
    stickyNavigationOwnsScroll,
    messageIds,
    measuredHeights,
    forcedVirtualContentMessageIds,
    shouldVirtualize,
    measureVisibleItems,
    restorePendingHistoryAnchorIfMounted,
    restoreVisibleScrollAnchor,
    setPreservedScrollTop,
    knownZeroHeightMessageIds,
    loadingOlderHistory,
    setLoadingOlderHistory,
    releasePlaceholders: () => {
      virtualPlaceholderReleaseBlockedUntil = Number.NEGATIVE_INFINITY;
    },
    beginPrepend,
    advancePrepend: (step) => {
      const next = advancePrepend(step);
      // Measure the new rows together, against the position before they shorten the range.
      if (next) flushScrollMounts(containerRef?.scrollTop);
      return next;
    },
    finishPrepend,
  });

  const hydratingSession = () =>
    state.messagesLoading ||
    (!!state.activeSessionId && initialPositioningSessionId() === state.activeSessionId);

  createEffect(
    () => {
      const sessionId = state.activeSessionId;
      const tail = messages().at(-1)?.info;
      if (!sessionId || !tail || hydratingSession()) return null;
      const complete = tail.role !== 'assistant' || tail.time.completed !== undefined;
      return { sessionId, tail: { messageId: tail.id, complete } };
    },
    (revealed) => {
      revealedReading = revealed;
    }
  );

  // The waiting card is taller than the Thinking or Worked row that replaces it. Hold the difference
  // as bottom reserve, or the shorter range clamps the followed transcript downward.
  createEffect(
    () => {
      const sessionId = state.activeSessionId;
      const waiting = waitingForBackground() && !isSessionCompacting() && !managedChildWorking();
      return { sessionId, waiting, heldTop: untrack(() => containerRef?.scrollTop ?? 0) };
    },
    ({ sessionId, waiting, heldTop }, previous) => {
      if (!previous?.waiting || waiting || previous.sessionId !== sessionId) return;
      if (
        !containerRef ||
        containerRef.clientHeight <= 1 ||
        !pinnedToBottom ||
        pointerScrollOwnershipActive ||
        !untrack(autoScroll) ||
        untrack(hydratingSession) ||
        untrack(stickyNavigationOwnsScroll) ||
        inlinePreviewOwnsBottom() ||
        fontReflowOwnsBottom()
      )
        return;
      const shortfall = heldTop - (containerRef.scrollHeight - containerRef.clientHeight);
      if (shortfall <= 0.5) return;
      appendBottomReserveTarget = heldTop;
      setAppendBottomReserve((reserve) => reserve + Math.ceil(shortfall));
      queueMicrotask(() => {
        if (!disposed && state.activeSessionId === sessionId && autoScroll())
          setPreservedScrollTop(heldTop);
      });
    }
  );

  // Read once when the dots appear, so they never move within one load.
  let continuesStartup = untrack(() => !!props.atStartup);
  createEffect(hydratingSession, (hydrating) => {
    if (!hydrating) continuesStartup = false;
  });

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
        <div
          class={['chat-messages-loading', { 'is-startup': continuesStartup }]}
          role="status"
          aria-label="Loading messages"
        >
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
              isSessionHistoryTruncated(state.activeSessionId)
            }
          >
            <Show
              when={isSessionHistoryLoadFailed(state.activeSessionId)}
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
              messageSnapshots={messageSnapshots()}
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
              answerStartJump={answerStartJump()}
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
                  answerStartJump={answerStartJump()}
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
            onShow={() => {
              if (initialPositioningSessionId() || !canResumeFollow()) return;
              // The card can fill space left by a previous collapse. Commit the smaller
              // spacer before placing the card at the bottom on its first frame.
              if (appendBottomReserve() > 0) {
                reconcileAppendBottomReserve();
                flush();
              }
              if (shouldCorrectBottomAfterResize()) {
                performScroll({ force: true, immediate: true, reconcileReserve: false });
              }
            }}
            onRestoreStart={() => {
              const sessionId = state.activeSessionId;
              if (
                !sessionId ||
                initialPositioningSessionId() !== sessionId ||
                (!autoScroll() && !readingRestore())
              )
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
        <Tooltip content={jumpToLatestLabel()}>
          <button
            type="button"
            class={`jump-to-latest-button${jumpToLatestText() ? ' has-new-replies' : ''}`}
            aria-label={jumpToLatestLabel()}
            onPointerDown={(event) => {
              if (event.button === 0)
                setJumpToLatestPress({ pointerId: event.pointerId, button: event.currentTarget });
            }}
            onClick={() => requestMessageListScrollToBottom()}
          >
            <Show when={jumpToLatestText()}>{(text) => <span>{text()}</span>}</Show>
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
