import type { RestProxyCallbacks } from '../types';
import type { SessionCatalog } from '../session-catalog';
import {
  parseRecycleBinRequest,
  parsePermanentDeleteRequest,
  parsePinRequest,
  parseTodoRequest,
  parseReorderPinRequest,
  parseRetryRequest,
  parsePlanOpenRequest,
  openPlanDocument,
} from '../request-parsers';
import { setTimeout as delay } from 'node:timers/promises';
import type { RetryReservation } from '../../../shared/protocol';
import type { RouteContext, RouteHandler } from '../request-context';

const MAX_CLAIM_WAIT_MS = 20_000;

export function matchSessionChanges(
  { payload, method, requestGeneration, explicitWorkspaceDirectory }: RouteContext,
  callbacks: Pick<
    RestProxyCallbacks,
    'postApiResponse' | 'pinnedSessions' | 'todoSessions' | 'continuations'
  >,
  catalog: Pick<
    SessionCatalog,
    | 'handleRecycleBinRequest'
    | 'deleteSessionPermanently'
    | 'assertSessionInWorkspace'
    | 'getCurrentWorkspacePath'
    | 'requireAuthorizedSessionDirectory'
    | 'failedMessageID'
  >
): RouteHandler | undefined {
  const recycleBinRequest = parseRecycleBinRequest(method, payload.path, payload.body);
  if (recycleBinRequest)
    return async () => {
      const data = await catalog.handleRecycleBinRequest(recycleBinRequest);
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  const permanentDeleteRequest = parsePermanentDeleteRequest(method, payload.path);
  if (permanentDeleteRequest)
    return async () => {
      const data = await catalog.deleteSessionPermanently(
        permanentDeleteRequest.sessionID,
        explicitWorkspaceDirectory ?? undefined
      );
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  const pinRequest = parsePinRequest(method, payload.path, payload.body);
  if (pinRequest)
    return async () => {
      await catalog.assertSessionInWorkspace(
        pinRequest.sessionID,
        explicitWorkspaceDirectory ?? catalog.getCurrentWorkspacePath(),
        explicitWorkspaceDirectory ?? undefined
      );
      const data = await callbacks.pinnedSessions.setPinned(
        pinRequest.sessionID,
        pinRequest.pinned
      );
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  const todoRequest = parseTodoRequest(method, payload.path, payload.body);
  if (todoRequest)
    return async () => {
      await catalog.assertSessionInWorkspace(
        todoRequest.sessionID,
        explicitWorkspaceDirectory ?? catalog.getCurrentWorkspacePath(),
        explicitWorkspaceDirectory ?? undefined
      );
      const data = await callbacks.todoSessions.setTodo(todoRequest.sessionID, todoRequest.todo);
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  const retryRequest = parseRetryRequest(method, payload.path, payload.body);
  if (retryRequest)
    return async () => {
      const { sessionID, claim, failed: reserved, unsent } = retryRequest;
      await catalog.assertSessionInWorkspace(
        sessionID,
        explicitWorkspaceDirectory ?? catalog.getCurrentWorkspacePath(),
        explicitWorkspaceDirectory ?? undefined
      );
      // Views may not have loaded the chat, or not up to the failure. All hosts agree on this one.
      const failed = await catalog.failedMessageID(
        sessionID,
        explicitWorkspaceDirectory ?? undefined
      );
      const pool = callbacks.continuations;
      const reserve = (): Promise<RetryReservation> =>
        failed
          ? pool.reserveRetry(sessionID, failed, { unsent })
          : Promise.resolve({ state: 'exhausted' });
      const claimReserved = async (continuationID: string) => {
        if (!failed || failed !== reserved) return false;
        // The view may run on a device whose clock is ahead.
        const early = (pool.retryAt(sessionID, failed) ?? 0) - Date.now();
        if (early > 0) await delay(Math.min(early, MAX_CLAIM_WAIT_MS), undefined, { ref: false });
        return pool.claimRetry(sessionID, failed, continuationID);
      };
      const data = claim ? await claimReserved(claim) : await reserve();
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  const reorderPinRequest = parseReorderPinRequest(method, payload.path, payload.body);
  if (reorderPinRequest)
    return async () => {
      const workspaceDirectory = explicitWorkspaceDirectory ?? catalog.getCurrentWorkspacePath();
      const targetWorkspaceDirectory = reorderPinRequest.targetDirectory
        ? catalog.requireAuthorizedSessionDirectory(
            reorderPinRequest.targetSessionID,
            reorderPinRequest.targetDirectory
          )
        : workspaceDirectory;
      await catalog.assertSessionInWorkspace(
        reorderPinRequest.sourceSessionID,
        workspaceDirectory,
        explicitWorkspaceDirectory ?? undefined
      );
      await catalog.assertSessionInWorkspace(
        reorderPinRequest.targetSessionID,
        targetWorkspaceDirectory,
        targetWorkspaceDirectory
      );
      const data = await callbacks.pinnedSessions.reorder(
        reorderPinRequest.sourceSessionID,
        reorderPinRequest.targetSessionID
      );
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  const planOpenRequest = parsePlanOpenRequest(method, payload.path, payload.body);
  if (planOpenRequest)
    return async () => {
      const data = await openPlanDocument(planOpenRequest.content);
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  return undefined;
}
