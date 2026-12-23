import type { RestProxyCallbacks } from '../types';
import type { SessionCatalog } from '../session-catalog';
import {
  parseRecycleBinRequest,
  parsePermanentDeleteRequest,
  parsePinRequest,
  parseTodoRequest,
  parseReorderPinRequest,
  parsePlanOpenRequest,
  openPlanDocument,
} from '../request-parsers';
import type { RouteContext, RouteHandler } from '../request-context';

export function matchSessionChanges(
  { payload, method, requestGeneration, explicitWorkspaceDirectory }: RouteContext,
  callbacks: Pick<RestProxyCallbacks, 'postApiResponse' | 'pinnedSessions' | 'todoSessions'>,
  catalog: Pick<
    SessionCatalog,
    | 'handleRecycleBinRequest'
    | 'deleteSessionPermanently'
    | 'assertSessionInWorkspace'
    | 'getCurrentWorkspacePath'
    | 'requireAuthorizedSessionDirectory'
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
