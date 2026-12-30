import { createEffect, createMemo, createSignal, onCleanup, untrack } from 'solid-js';
import {
  state,
  isActiveSessionWorking,
  getSessionTreeRootId,
  getSessionTreeIds,
  isSessionStatusWorking,
} from '../../lib/state';
import { isAssistantMessage, isContinuationAssistantFinish } from '../../lib/message-metrics';
import { normalizeSessionTitle } from '../../../shared/session-title';
import { isSubagentCardVisible } from '../../lib/subagent-visibility';
import { sessionStore } from '../../lib/stores/session-store';
import {
  createBackgroundServiceList,
  getBackgroundServiceRows,
} from '../../lib/background-services';

const COMPOSER_BUSY_DISPLAY_SETTLE_DELAY_MS = 700;
interface BusyOptions {
  props: { newSession?: boolean };
  composerSessionId: () => string | null;
}
export function createComposerActivity(options: BusyOptions) {
  const { props, composerSessionId } = options;

  const composerBackgroundPending = createMemo(() => {
    const sessionId = composerSessionId();
    if (props.newSession || !sessionId) return false;
    const rootId = getSessionTreeRootId(sessionId) || sessionId;
    return [rootId, sessionId, ...getSessionTreeIds(rootId)].some((id) => {
      const status = state.sessionStatus[id];
      return status?.type === 'busy' && status.background === true;
    });
  });
  const composerBackgroundServices = createMemo(() => {
    return sessionStore.getBackgroundServiceCount(composerSessionId());
  });
  const composerBackgroundServiceDirectory = createMemo(
    () => state.sessions.find((session) => session.id === composerSessionId())?.directory
  );
  createBackgroundServiceList(() => ({
    sessionID: composerSessionId(),
    directory: composerBackgroundServiceDirectory(),
    count: composerBackgroundServices(),
  }));
  /** Services without a row are already visible near the end of the transcript. */
  const composerBackgroundServiceRows = createMemo(() =>
    composerBackgroundServices() > 0 ? getBackgroundServiceRows(composerSessionId()) : undefined
  );
  const latestAssistantResponseIsTerminal = createMemo(() => {
    const sessionId = composerSessionId();
    if (!sessionId || composerBackgroundPending()) return false;
    // An automatic retry continues the turn that this response failed.
    if (state.sessionStatus[sessionId]?.type === 'retry') return false;
    for (let index = state.messages.length - 1; index >= 0; index -= 1) {
      const message = state.messages[index];
      if (!message || message.info.sessionID !== sessionId) continue;
      if (message.info.role === 'user') return false;
      if (!isAssistantMessage(message.info)) continue;
      return (
        (!!message.info.time.completed || !!message.info.error) &&
        (!isContinuationAssistantFinish(message.info.finish) || !!message.info.error)
      );
    }
    return false;
  });
  const isComposerBusy = createMemo(() => !props.newSession && isActiveSessionWorking());
  const workingSubagentIds = createMemo(() => {
    const sessionId = composerSessionId();
    if (!sessionId) return [];
    return getSessionTreeIds(sessionId).filter(
      (id) => id !== sessionId && isSessionStatusWorking(state.sessionStatus[id])
    );
  });
  const waitingForSubagents = createMemo(
    () =>
      workingSubagentIds().length > 0 &&
      (latestAssistantResponseIsTerminal() ||
        !isSessionStatusWorking(state.sessionStatus[composerSessionId()!]))
  );
  const workingSubagentTitles = createMemo(() => {
    if (!waitingForSubagents()) return '';
    const ids = new Set(workingSubagentIds());
    return state.sessions
      .filter((session) => ids.has(session.id))
      .map((session) => normalizeSessionTitle(session.title) || 'Untitled subagent')
      .join(', ');
  });
  const showSubagentWaitingStatus = createMemo(
    () => waitingForSubagents() && workingSubagentIds().some((id) => !isSubagentCardVisible(id))
  );
  // A short idle gap can separate steps in one turn. Never carry that grace
  // period into another session, even before its first messages arrive.
  const [busyDisplayOwner, setBusyDisplayOwner] = createSignal(
    untrack(() => (isComposerBusy() ? state.activeSessionId : undefined))
  );
  let composerBusyDisplayTimer: ReturnType<typeof setTimeout> | 0 = 0;
  const clearComposerBusyDisplayTimer = () => {
    if (!composerBusyDisplayTimer) return;
    clearTimeout(composerBusyDisplayTimer);
    composerBusyDisplayTimer = 0;
  };

  createEffect(
    () => ({ busy: isComposerBusy(), sessionId: state.activeSessionId }),
    ({ busy, sessionId }, previous) => {
      clearComposerBusyDisplayTimer();
      if (busy) {
        setBusyDisplayOwner(sessionId);
        return;
      }
      if (!previous?.busy || previous.sessionId !== sessionId) {
        setBusyDisplayOwner(undefined);
        return;
      }
      composerBusyDisplayTimer = setTimeout(() => {
        composerBusyDisplayTimer = 0;
        if (!isComposerBusy()) setBusyDisplayOwner(undefined);
      }, COMPOSER_BUSY_DISPLAY_SETTLE_DELAY_MS);
    }
  );
  onCleanup(clearComposerBusyDisplayTimer);
  const isComposerDisplayBusy = createMemo(
    () =>
      workingSubagentIds().length > 0 ||
      (!latestAssistantResponseIsTerminal() &&
        (isComposerBusy() || busyDisplayOwner() === state.activeSessionId))
  );
  return {
    composerBackgroundPending,
    composerBackgroundServices,
    composerBackgroundServiceDirectory,
    composerBackgroundServiceRows,
    isComposerBusy,
    workingSubagentIds,
    workingSubagentTitles,
    showSubagentWaitingStatus,
    isComposerDisplayBusy,
  };
}
