import { createMemo } from 'solid-js';
import {
  state,
  isSessionCompacting,
  getActiveUsageLimitNotice,
  isActiveSessionWorking,
  isSessionStatusWorking,
  getSessionTreeIds,
  getSessionTreeRootId,
} from '../../lib/state';
import { shouldDisplayUsageLimitNotice } from '../../lib/usage-limit';
import { normalizeSessionTitle } from '../../../shared/session-title';
import { findStuckBackgroundReason } from '../../lib/background-session-status';

export function createSessionActivity() {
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
  return {
    activeUsageLimit,
    managedChildWorking,
    activeSessionWorking,
    subagentsWorking,
    runningSubagentTitles,
    backgroundWorkPending,
    backgroundWorkStartedAt,
    backgroundWorkLead,
    backgroundWorkStuck,
    activePermissionReviewInFlight,
  };
}
