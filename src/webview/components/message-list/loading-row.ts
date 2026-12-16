import { createEffect, type Accessor, type Setter } from 'solid-js';
import { state, isLoading, isSessionTreeStatusWorking } from '../../lib/state';
import type { MessageEntry } from '../../types';
import type { createSegments } from './transcript-segments';
import type { createResponseStatus } from './response-status';

const LOADING_ROW_REAPPEAR_DELAY_MS = 600;

const LOADING_ROW_RESERVE_RELEASE_DELAY_MS = 600;
interface LoadingRowOptions {
  segments: Pick<
    ReturnType<typeof createSegments>,
    | 'visibleBlockingStreamingPart'
    | 'visibleRunningInlineFileEdit'
    | 'committedTextBlockKey'
    | 'committedTextBlocksReappear'
  >;
  responseStatus: Pick<
    ReturnType<typeof createResponseStatus>,
    'waitingForBackground' | 'loadingRowEligible' | 'shouldShowLoadingRow'
  >;
  hasVisibleActivityTrayRows: () => boolean;
  reserveLoadingRow: Accessor<boolean>;
  setReserveLoadingRow: Setter<boolean>;
  showLoadingRow: Accessor<boolean>;
  setShowLoadingRow: Setter<boolean>;
  transferredLoadingRowSessionId: Accessor<string | null>;
  setTransferredLoadingRowSessionId: Setter<string | null>;
  setLoadingRowCommittedTextKey: Setter<string | null>;
  trailingSummarySettled: Accessor<boolean>;
  managedChildWorking: Accessor<boolean>;
  messages: Accessor<MessageEntry[]>;
}

export function createLoadingRow(host: LoadingRowOptions) {
  const {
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
  } = host;
  const {
    visibleBlockingStreamingPart,
    visibleRunningInlineFileEdit,
    committedTextBlockKey,
    committedTextBlocksReappear,
  } = host.segments;
  const { waitingForBackground, loadingRowEligible, shouldShowLoadingRow } = host.responseStatus;

  let loadingRowReappearTimer: ReturnType<typeof setTimeout> | 0 = 0;
  let loadingRowCommittedTextTimer: ReturnType<typeof setTimeout> | 0 = 0;
  let loadingRowCommittedTextTimerKey: string | null = null;
  let loadingRowReserveReleaseTimer: ReturnType<typeof setTimeout> | 0 = 0;
  let loadingRowHiddenByVisibleStream = false;
  let loadingRowReservedForMessageHydration = false;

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
  return {
    clearTimers() {
      clearLoadingRowReappearTimer();
      clearLoadingRowCommittedTextTimer();
      clearLoadingRowReserveReleaseTimer();
    },
  };
}
