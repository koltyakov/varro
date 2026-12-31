import { createEffect, onCleanup } from 'solid-js';
import { isSameWorkspacePath } from '../../../shared/workspace-path';
import { traceQueue } from '../../lib/queue-trace';
import type { ChatModelSelection } from '../../../shared/protocol';
import {
  state,
  setState,
  replaceQueuedMessage,
  removeQueuedMessage,
  claimQueuedMessageDispatch,
  releaseQueuedMessageDispatch,
  setQueuedMessageDispatchingId as setDispatchingQueuedMessageId,
  setQueuedMessageFailed,
  setQueuedMessagePaused,
  isActiveSessionWorking,
  getSessionTreeRootId,
  isSessionAwaitingInput,
  isSessionStatusWorking,
  connectionInitialized,
} from '../../lib/state';
import { client, serverEvents } from '../../lib/client';
import { sendMessage } from '../../hooks/useOpenCode';
import { createOpenCodeMessageID, toAutomaticMessageID } from '../../../shared/opencode-id';
import { resendMessageId } from '../../lib/admitted-prompt';
import { beginPrompt, promptStopped } from '../../lib/prompt-admission';
import { captureSessionStatusSnapshotTime, sessionStore } from '../../lib/stores/session-store';
import { queuedMessageWasAdmitted } from './queued-message-history';
import {
  acceptQueuedSteer,
  failedSteerQueuedMessageIds,
  getPromptEventText,
  getQueuedMessageWorkspaceDirectory,
  sendWithQueuedModelSnapshot,
  steeringQueuedMessageIds,
} from './queued-steer';
import { isString } from '../../lib/runtime-values';
import {
  queuedMessageEdit,
  dispatchingQueuedMessageId,
  failedQueuedMessageIds,
  getSessionTreeIdsForSession,
} from './composer-context';

const AUTHORITATIVE_QUEUED_STATUS_MAX_AGE_MS = 5_000;

const QUEUED_STATUS_RECONCILIATION_DELAY_MS = 1_000;

const QUEUED_RUNNING_STATUS_RECONCILIATION_DELAY_MS = 5_000;

type QueuedSessionDispatchPhase = {
  itemId: string;
  phase: 'dispatching' | 'admitted' | 'running';
  admittedAt?: number;
  completedBeforeAdmission?: boolean;
  statusCheckAfter?: number;
  statusCheckInFlight?: boolean;
  statusCheckOwner?: symbol;
};

const queuedSessionDispatchPhases = new Map<string, QueuedSessionDispatchPhase>();

function isQueuedSessionHydrating(sessionId: string) {
  return state.messagesLoading && state.activeSessionId === sessionId;
}
interface QueueOptions {
  ownsQueuedMessage: (item: (typeof state.queuedMessages)[number]) => boolean;
}
export function createQueueDispatch(deps: QueueOptions) {
  const { ownsQueuedMessage } = deps;

  const authoritativeQueuedSessionStatuses = new Map<
    string,
    { status: 'busy' | 'idle'; observedAt: number; revision: number; snapshotStartedAt?: number }
  >();
  let authoritativeQueuedStatusRevision = 0;
  const queuedStatusReconciliationOwner = Symbol();
  // Queue effects can run during construction, before the dispatch helpers below are reached.
  let queueDispatchTimer: ReturnType<typeof setTimeout> | 0 = 0;
  let queuedStatusReconciliationTimer: ReturnType<typeof setTimeout> | 0 = 0;
  let queueDispatchDisposed = false;

  async function dispatchQueuedMessage(item: (typeof state.queuedMessages)[number], retry = false) {
    if (!ownsQueuedMessage(item)) return;
    if (isQueuedSessionHydrating(item.sessionId)) return;
    if (isSessionAwaitingInput(item.sessionId)) return;
    let claimed = false;
    setState((draft) => {
      const queued = draft.queuedMessages.find((entry) => entry.id === item.id);
      if (!queued || draft.queuedMessageDispatchingId) return;
      if (!retry && (queued.paused || draft.failedQueuedMessageIds.includes(item.id))) return;
      draft.queuedMessageDispatchingId = item.id;
      claimed = true;
    });
    if (!claimed) return;
    setQueuedMessageFailed(item.id, false);
    const priorAttemptId = item.messageId;
    let messageId = priorAttemptId ?? toAutomaticMessageID(createOpenCodeMessageID());
    const workspaceDirectory = getQueuedMessageWorkspaceDirectory(item);
    const currentWorkspaceDirectory = state.editorContext.workspacePath;
    const isForeignWorkspace =
      !!workspaceDirectory &&
      (!currentWorkspaceDirectory ||
        !isSameWorkspacePath(workspaceDirectory, currentWorkspaceDirectory));
    if (!priorAttemptId) replaceQueuedMessage(item.id, { ...item, messageId });
    let sent = false;
    let dispatchLease: number | null = null;
    let finish = beginPrompt(messageId, item.sessionId);
    try {
      if (priorAttemptId) {
        dispatchLease = await claimQueuedMessageDispatch(item);
        if (dispatchLease === null) return;
        const admitted = await queuedMessageWasAdmitted(
          item.sessionId,
          priorAttemptId,
          workspaceDirectory,
          { itemId: item.id, lease: dispatchLease }
        );
        releaseQueuedMessageDispatch(item, dispatchLease);
        dispatchLease = null;
        if (admitted) {
          removeQueuedMessage(item.id);
          return;
        }
        if (promptStopped(messageId)) return;
        const resendId = resendMessageId(messageId);
        if (resendId !== messageId) {
          finish();
          messageId = toAutomaticMessageID(resendId);
          finish = beginPrompt(messageId, item.sessionId);
          replaceQueuedMessage(item.id, { ...item, messageId });
        }
      }
      dispatchLease = await claimQueuedMessageDispatch(item);
      if (dispatchLease === null) return;
      if (promptStopped(messageId)) return;
      if (isQueuedSessionHydrating(item.sessionId)) return;
      if (isForeignWorkspace || item.sessionId !== state.activeSessionId) {
        authoritativeQueuedSessionStatuses.delete(item.sessionId);
        queuedSessionDispatchPhases.set(item.sessionId, {
          itemId: item.id,
          phase: 'dispatching',
        });
      }
      sent = await sendWithQueuedModelSnapshot(item, (selectedModel) => {
        const options: NonNullable<Parameters<typeof sendMessage>[1]> & {
          selectedModel?: ChatModelSelection;
        } = {
          messageId,
          agent: item.agent ? item.agent : undefined,
          queuedAttachments: {
            droppedFiles: item.droppedFiles,
            clipboardImages: item.clipboardImages,
            nativePdfs: item.nativePdfs,
            terminalSelection: item.terminalSelection,
            attachedDiagnostics: item.attachedDiagnostics ? item.attachedDiagnostics : undefined,
            inlineProblems: item.inlineProblems,
          },
          queuedContext: item.queuedContext ?? {
            editorContext: {
              workspacePath:
                state.sessions.find((session) => session.id === item.sessionId)?.directory ?? null,
              activeFile: null,
              selection: null,
              diagnostics: [],
            },
            currentDocumentEnabled: false,
          },
          preserveComposer: true,
          targetSessionId: item.sessionId,
          workspaceDirectory,
          queuedMessageDispatch: { itemId: item.id, lease: dispatchLease! },
          renewQueuedDispatch: async (renewedId) => {
            replaceQueuedMessage(item.id, { ...item, messageId: renewedId });
            dispatchLease = await claimQueuedMessageDispatch(item);
            if (dispatchLease === null)
              throw new Error('Could not claim queued message dispatch. Try again.');
            return { itemId: item.id, lease: dispatchLease };
          },
        };
        if (item.followupTitle) {
          options.followupTitle = item.followupTitle;
          options.omitContext = true;
        }
        if (selectedModel) options.selectedModel = selectedModel;
        traceQueue('dispatch.send', item.sessionId, { itemId: item.id, messageId });
        return sendMessage(item.text, options);
      });
    } catch {
      sent = false;
    } finally {
      if (!sent && promptStopped(messageId)) setQueuedMessagePaused(item.id, true);
      finish();
      traceQueue('dispatch.finish', item.sessionId, { itemId: item.id, sent });
      if (!sent && dispatchLease !== null) {
        releaseQueuedMessageDispatch(item, dispatchLease);
        if (queuedSessionDispatchPhases.get(item.sessionId)?.itemId === item.id) {
          queuedSessionDispatchPhases.delete(item.sessionId);
        }
      }
      setDispatchingQueuedMessageId(null);
    }
    if (sent) {
      let completedBeforeAdmission = false;
      const dispatch = queuedSessionDispatchPhases.get(item.sessionId);
      if (dispatch?.itemId === item.id) {
        dispatch.admittedAt = Date.now();
        if (dispatch.completedBeforeAdmission) {
          queuedSessionDispatchPhases.delete(item.sessionId);
          completedBeforeAdmission = true;
        } else if (dispatch.phase !== 'running') {
          dispatch.phase = 'admitted';
          dispatch.statusCheckAfter = dispatch.admittedAt + QUEUED_STATUS_RECONCILIATION_DELAY_MS;
        }
      }
      const hasNextForSession = state.queuedMessages.some(
        (queued) => queued.id !== item.id && queued.sessionId === item.sessionId
      );
      removeQueuedMessage(item.id);
      if (
        !hasNextForSession &&
        queuedSessionDispatchPhases.get(item.sessionId)?.itemId === item.id
      ) {
        queuedSessionDispatchPhases.delete(item.sessionId);
      }
      if (hasNextForSession && completedBeforeAdmission) {
        dispatchAfterAuthoritativeIdle(item.sessionId);
      } else {
        scheduleQueuedStatusReconciliation();
      }
    } else if (state.queuedMessages.some((queued) => queued.id === item.id && !queued.paused)) {
      setQueuedMessageFailed(item.id, true);
    }
  }

  const getAuthoritativeQueuedSessionStatus = (sessionId: string) => {
    const entry = authoritativeQueuedSessionStatuses.get(sessionId);
    if (!entry) return undefined;
    if (
      Date.now() - entry.observedAt <= AUTHORITATIVE_QUEUED_STATUS_MAX_AGE_MS &&
      (entry.snapshotStartedAt === undefined ||
        !sessionStore.isSessionStatusSnapshotStale(sessionId, entry.snapshotStartedAt))
    ) {
      return entry.status;
    }
    return undefined;
  };
  const getQueuedSessionStatusType = (sessionId: string) =>
    sessionId !== state.activeSessionId
      ? (getAuthoritativeQueuedSessionStatus(sessionId) ?? state.sessionStatus[sessionId]?.type)
      : state.sessionStatus[sessionId]?.type;
  const isOtherQueuedTreeSessionWorking = (sessionId: string) =>
    getSessionTreeIdsForSession(sessionId).some((id) => {
      if (id === sessionId) return false;
      const reconciled = getAuthoritativeQueuedSessionStatus(id);
      return (
        sessionStore.isProviderRetryScheduled(id) ||
        (reconciled === undefined
          ? isSessionStatusWorking(state.sessionStatus[id])
          : reconciled === 'busy')
      );
    });
  const isQueuedSessionTreeWorking = (sessionId: string) => {
    const status = getQueuedSessionStatusType(sessionId);
    return (
      status === 'busy' ||
      status === 'retry' ||
      sessionStore.isProviderRetryScheduled(sessionId) ||
      isOtherQueuedTreeSessionWorking(sessionId)
    );
  };

  createEffect(
    () => {
      const queuedStatusSessionIds = new Set(
        state.queuedMessages.filter(ownsQueuedMessage).map((message) => message.sessionId)
      );
      const queuedTreeSessionIds = new Set(
        [...queuedStatusSessionIds].flatMap(getSessionTreeIdsForSession)
      );
      return { queuedStatusSessionIds, queuedTreeSessionIds };
    },
    ({ queuedStatusSessionIds, queuedTreeSessionIds }) => {
      for (const sessionId of authoritativeQueuedSessionStatuses.keys()) {
        if (!queuedTreeSessionIds.has(sessionId)) {
          authoritativeQueuedSessionStatuses.delete(sessionId);
        }
      }
      for (const sessionId of queuedSessionDispatchPhases.keys()) {
        if (!queuedStatusSessionIds.has(sessionId)) {
          queuedSessionDispatchPhases.delete(sessionId);
        }
      }
      scheduleQueuedStatusReconciliation();
    }
  );

  function findNextQueuedMessageForDispatch() {
    const steeringIds = steeringQueuedMessageIds();
    const failedSteerIds = failedSteerQueuedMessageIds();
    const failedIds = failedQueuedMessageIds();
    const editingItemId = queuedMessageEdit()?.id;
    const editingSessionId = state.queuedMessages.find(
      (item) => item.id === editingItemId && ownsQueuedMessage(item)
    )?.sessionId;
    const steeringSessionIds = new Set(
      state.queuedMessages
        .filter((item) => ownsQueuedMessage(item) && steeringIds.has(item.id))
        .map((item) => item.sessionId)
    );
    const blockedSessionIds = new Set<string>();

    for (const item of state.queuedMessages) {
      if (!ownsQueuedMessage(item)) continue;
      if (item.paused || steeringIds.has(item.id) || failedSteerIds.has(item.id)) continue;
      if (blockedSessionIds.has(item.sessionId)) continue;
      if (queuedSessionDispatchPhases.has(item.sessionId)) {
        blockedSessionIds.add(item.sessionId);
        continue;
      }
      if (isQueuedSessionHydrating(item.sessionId)) {
        blockedSessionIds.add(item.sessionId);
        continue;
      }
      if (failedIds.has(item.id)) {
        blockedSessionIds.add(item.sessionId);
        continue;
      }
      if (
        getSessionTreeIdsForSession(item.sessionId).some(
          (sessionId) =>
            state.failedSessionIds.includes(sessionId) &&
            getQueuedSessionStatusType(sessionId) !== 'busy'
        )
      ) {
        blockedSessionIds.add(item.sessionId);
        continue;
      }
      if (
        steeringSessionIds.has(item.sessionId) ||
        editingSessionId === item.sessionId ||
        isSessionAwaitingInput(item.sessionId) ||
        (item.sessionId === state.activeSessionId
          ? isActiveSessionWorking()
          : isQueuedSessionTreeWorking(item.sessionId))
      ) {
        blockedSessionIds.add(item.sessionId);
        continue;
      }
      return item;
    }

    return undefined;
  }

  createEffect(
    () => {
      const initialized = connectionInitialized();
      const dispatchingId = dispatchingQueuedMessageId();
      const next = findNextQueuedMessageForDispatch();
      return initialized && !dispatchingId && !!next;
    },
    (ready) => {
      if (queueDispatchTimer) {
        clearTimeout(queueDispatchTimer);
        queueDispatchTimer = 0;
      }
      if (!ready) return;
      queueDispatchTimer = setTimeout(() => {
        queueDispatchTimer = 0;
        if (!connectionInitialized()) return;
        if (dispatchingQueuedMessageId()) return;
        const nextQueued = findNextQueuedMessageForDispatch();
        if (!nextQueued) return;
        void dispatchQueuedMessage(nextQueued);
      }, 250);
    }
  );
  const observeQueuedSessionStatus = (
    sessionId: string,
    status: 'busy' | 'idle',
    snapshotStartedAt?: number
  ) => {
    if (
      state.queuedMessages.some(
        (message) =>
          ownsQueuedMessage(message) &&
          (message.sessionId === sessionId ||
            getSessionTreeIdsForSession(message.sessionId).includes(sessionId))
      )
    ) {
      authoritativeQueuedSessionStatuses.set(sessionId, {
        status,
        observedAt: Date.now(),
        revision: ++authoritativeQueuedStatusRevision,
        snapshotStartedAt,
      });
      traceQueue('queue.status', sessionId, {
        incoming: status,
        revision: authoritativeQueuedStatusRevision,
        snapshotStartedAt,
      });
    } else {
      authoritativeQueuedSessionStatuses.delete(sessionId);
    }
    const dispatch = queuedSessionDispatchPhases.get(sessionId);
    if (!dispatch) return true;
    if (status === 'busy') {
      dispatch.phase = 'running';
      dispatch.completedBeforeAdmission = false;
      dispatch.statusCheckAfter = Date.now() + QUEUED_RUNNING_STATUS_RECONCILIATION_DELAY_MS;
      scheduleQueuedStatusReconciliation();
      return false;
    }
    if (
      sessionStore.isProviderRetryScheduled(sessionId) ||
      isOtherQueuedTreeSessionWorking(sessionId)
    ) {
      scheduleQueuedStatusReconciliation();
      return false;
    }
    if (dispatch.admittedAt === undefined) {
      if (dispatch.phase === 'running') dispatch.completedBeforeAdmission = true;
      return false;
    }
    if (dispatch.phase !== 'running' && snapshotStartedAt === undefined) {
      scheduleQueuedStatusReconciliation();
      return false;
    }
    queuedSessionDispatchPhases.delete(sessionId);
    scheduleQueuedStatusReconciliation();
    return true;
  };
  function dispatchAfterAuthoritativeIdle(sessionId: string) {
    queueMicrotask(() => {
      if (queueDispatchDisposed || !connectionInitialized() || dispatchingQueuedMessageId()) return;
      const next = findNextQueuedMessageForDispatch();
      if (!next) return;
      const completedRootId = getSessionTreeRootId(sessionId) || sessionId;
      const queuedRootId = getSessionTreeRootId(next.sessionId) || next.sessionId;
      if (completedRootId !== queuedRootId) return;
      void dispatchQueuedMessage(next);
    });
  }
  function scheduleQueuedStatusReconciliation() {
    if (queuedStatusReconciliationTimer) {
      clearTimeout(queuedStatusReconciliationTimer);
      queuedStatusReconciliationTimer = 0;
    }
    if (queueDispatchDisposed) return;

    const now = Date.now();
    let candidate: { sessionId: string; dispatch: QueuedSessionDispatchPhase } | undefined;
    let reconcileAt = Number.POSITIVE_INFINITY;
    for (const [sessionId, dispatch] of queuedSessionDispatchPhases) {
      // A reconnect can restore idle through a snapshot without replaying its event.
      // Keep checking running admissions too, or that lost event blocks the queue forever.
      if (
        dispatch.phase === 'dispatching' ||
        dispatch.admittedAt === undefined ||
        dispatch.statusCheckInFlight
      )
        continue;
      const nextCheckAt = dispatch.statusCheckAfter ?? now;
      if (nextCheckAt >= reconcileAt) continue;
      candidate = { sessionId, dispatch };
      reconcileAt = nextCheckAt;
    }
    if (!candidate) return;

    queuedStatusReconciliationTimer = setTimeout(
      () => {
        queuedStatusReconciliationTimer = 0;
        void reconcileQueuedSessionStatus(candidate.sessionId, candidate.dispatch);
      },
      Math.max(0, reconcileAt - now)
    );
  }
  async function reconcileQueuedSessionStatus(
    sessionId: string,
    dispatch: QueuedSessionDispatchPhase
  ) {
    if (queueDispatchDisposed || queuedSessionDispatchPhases.get(sessionId) !== dispatch) return;
    if (dispatch.admittedAt === undefined) return;
    const statusRevision = authoritativeQueuedStatusRevision;
    const snapshotStartedAt = captureSessionStatusSnapshotTime();
    dispatch.statusCheckInFlight = true;
    dispatch.statusCheckOwner = queuedStatusReconciliationOwner;
    try {
      const statuses = await client.session.status({ fresh: true });
      if (
        queueDispatchDisposed ||
        queuedSessionDispatchPhases.get(sessionId) !== dispatch ||
        dispatch.statusCheckOwner !== queuedStatusReconciliationOwner
      ) {
        return;
      }
      const latestStatus = authoritativeQueuedSessionStatuses.get(sessionId);
      if (
        (latestStatus && latestStatus.revision > statusRevision) ||
        sessionStore.isSessionStatusSnapshotStale(sessionId, snapshotStartedAt)
      ) {
        dispatch.statusCheckInFlight = false;
        dispatch.statusCheckOwner = undefined;
        dispatch.statusCheckAfter = Date.now() + QUEUED_RUNNING_STATUS_RECONCILIATION_DELAY_MS;
        return;
      }
      const tree = getSessionTreeIdsForSession(sessionId);
      for (const id of tree) {
        if (
          id === sessionId ||
          (authoritativeQueuedSessionStatuses.get(id)?.revision ?? 0) > statusRevision ||
          sessionStore.isSessionStatusSnapshotStale(id, snapshotStartedAt)
        )
          continue;
        // Reconcile only this queue's tree. An idle session can be absent from the snapshot.
        authoritativeQueuedSessionStatuses.set(id, {
          status: isSessionStatusWorking(statuses[id]) ? 'busy' : 'idle',
          observedAt: Date.now(),
          revision: ++authoritativeQueuedStatusRevision,
          snapshotStartedAt,
        });
      }
      if (
        isSessionStatusWorking(statuses[sessionId]) ||
        isOtherQueuedTreeSessionWorking(sessionId) ||
        sessionStore.isProviderRetryScheduled(sessionId)
      ) {
        dispatch.statusCheckInFlight = false;
        dispatch.statusCheckOwner = undefined;
        observeQueuedSessionStatus(sessionId, 'busy', snapshotStartedAt);
        return;
      }
      if (observeQueuedSessionStatus(sessionId, 'idle', snapshotStartedAt)) {
        dispatchAfterAuthoritativeIdle(sessionId);
      }
    } catch {
      if (
        !queueDispatchDisposed &&
        queuedSessionDispatchPhases.get(sessionId) === dispatch &&
        dispatch.statusCheckOwner === queuedStatusReconciliationOwner
      ) {
        dispatch.statusCheckInFlight = false;
        dispatch.statusCheckAfter = Date.now() + QUEUED_STATUS_RECONCILIATION_DELAY_MS;
        dispatch.statusCheckOwner = undefined;
      }
    } finally {
      scheduleQueuedStatusReconciliation();
    }
  }
  const queuedSteerAdmissionCleanups = [
    serverEvents.on('session.status', (event) => {
      const properties = event.properties;
      if (!isString(properties?.sessionID)) return;
      const status = properties.status?.type;
      if (status === 'busy' || status === 'retry') {
        observeQueuedSessionStatus(properties.sessionID, 'busy');
        return;
      }
      if (status !== 'idle' || !observeQueuedSessionStatus(properties.sessionID, 'idle')) return;
      dispatchAfterAuthoritativeIdle(properties.sessionID);
    }),
    serverEvents.on('session.idle', (event) => {
      const sessionId = event.properties?.sessionID;
      if (isString(sessionId) && observeQueuedSessionStatus(sessionId, 'idle')) {
        dispatchAfterAuthoritativeIdle(sessionId);
      }
    }),
    serverEvents.on('session.next.prompted', (event) => {
      const properties = event.properties;
      if (properties?.delivery !== 'steer') return;
      acceptQueuedSteer(properties.sessionID, getPromptEventText(properties.prompt));
    }),
    serverEvents.on('session.next.prompt.admitted', (event) => {
      const properties = event.properties;
      if (properties?.delivery !== 'steer') return;
      acceptQueuedSteer(properties.sessionID, getPromptEventText(properties.prompt));
    }),
  ];
  onCleanup(() => {
    queueDispatchDisposed = true;
    if (queueDispatchTimer) clearTimeout(queueDispatchTimer);
    if (queuedStatusReconciliationTimer) clearTimeout(queuedStatusReconciliationTimer);
    for (const dispatch of queuedSessionDispatchPhases.values()) {
      if (dispatch.statusCheckOwner !== queuedStatusReconciliationOwner) continue;
      dispatch.statusCheckInFlight = false;
      dispatch.statusCheckAfter = undefined;
      dispatch.statusCheckOwner = undefined;
    }

    for (const cleanup of queuedSteerAdmissionCleanups) cleanup();
  });
  return { dispatchQueuedMessage, observeQueuedSessionStatus, dispatchAfterAuthoritativeIdle };
}
