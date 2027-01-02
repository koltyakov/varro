/* oxlint-disable anti-slop/no-runtime-typeof -- REST payloads are untrusted and validated against endpoint contracts before use. */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Endpoint assertions follow route-specific runtime validation. */
import * as vscode from 'vscode';
import { VARRO_API_ENDPOINTS } from '../../../shared/protocol';
import type { SessionFollowupUsage, SessionLocation } from '../../../shared/protocol';
import { getLeafPathName } from '../../../shared/path-display';
import { isSameWorkspacePath, normalizeWorkspaceIdentity } from '../../../shared/workspace-path';
import { FOLLOWUP_USAGE_MAX_BYTES } from '../../followup-usage';
import { logger } from '../../logger';
import { asRecord } from '../../sidebar-provider-utils';
import { projectSessionListReply } from '../../util/list-reply-projection';
import type { SessionHistoryScopeRequest, RestProxyCallbacks } from '../types';
import type { SessionDetails } from '../session-details';
import type { SessionCatalog } from '../session-catalog';
import type { parseSessionActivationRequest } from '../request-parsers';
import {
  parseSessionDiffSummaryRequest,
  parseSessionReadAction,
  isSessionListRequest,
} from '../request-parsers';
import type { RouteContext, RouteHandler, RequestScope } from '../request-context';

export function matchSessionHistory(
  {
    payload,
    method,
    requestGeneration,
    requestPathname,
    explicitWorkspaceDirectory,
    requestSignal,
  }: RouteContext,
  callbacks: Pick<
    RestProxyCallbacks,
    | 'postApiResponse'
    | 'activateSession'
    | 'server'
    | 'showWorktreeFiles'
    | 'showWorktreeChanges'
    | 'closeWorktreeFiles'
  >,
  catalog: Pick<
    SessionCatalog,
    | 'handleSessionHistoryScopeRequest'
    | 'showFoldersOnly'
    | 'requireAuthorizedSessionActivation'
    | 'withSessionWorkspaceScope'
    | 'readAndRememberSessionWorkspaceScope'
    | 'requestWorkspaceSessions'
    | 'annotateSessionWorktrees'
    | 'includeTransferredSessions'
    | 'requestWorkspaceSessionStatuses'
    | 'isHiddenSession'
    | 'getAuthorizedSession'
    | 'getOpenWorkspaceRoots'
    | 'readProjectGitWorktrees'
    | 'refreshProjectGitWorktrees'
    | 'invalidateProjectGitWorktrees'
    | 'rememberWorktreeLabels'
    | 'loadSessionCatalogProject'
    | 'readWorktreeProjectDirectory'
    | 'getCurrentWorkspaceResolutionRoot'
    | 'assertSessionInWorkspace'
  >,
  details: Pick<SessionDetails, 'readCachedSessionDiffSummary' | 'readSessionStepFiles'>,
  scope: RequestScope,
  sessionHistoryScopeRequest: SessionHistoryScopeRequest | null,
  activationRequest: ReturnType<typeof parseSessionActivationRequest>,
  transferRead: boolean
): RouteHandler | undefined {
  if (sessionHistoryScopeRequest)
    return async () => {
      const data = await catalog.handleSessionHistoryScopeRequest(
        sessionHistoryScopeRequest,
        requestSignal
      );
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  if (method === 'POST' && requestPathname === VARRO_API_ENDPOINTS.sessionHistoryFolderOnly)
    return () =>
      callbacks.postApiResponse(requestGeneration, {
        id: payload.id,
        data: catalog.showFoldersOnly(),
      });

  if (activationRequest)
    return async () => {
      const authorization = catalog.requireAuthorizedSessionActivation(
        activationRequest.sessionID,
        activationRequest.directory
      );
      const value = await callbacks.activateSession(
        activationRequest.sessionID,
        authorization.directory,
        authorization.catalogRoot,
        requestSignal
      );
      const session = asRecord(value);
      const data = session
        ? catalog.withSessionWorkspaceScope(
            session,
            catalog.readAndRememberSessionWorkspaceScope(session)
          )
        : value;
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  if (isSessionListRequest(method, payload.path))
    return async () => {
      const data = await catalog.requestWorkspaceSessions(payload.path, requestSignal);
      callbacks.postApiResponse(requestGeneration, {
        id: payload.id,
        data: projectSessionListReply(
          await catalog.annotateSessionWorktrees(
            catalog.includeTransferredSessions(data, payload.path),
            payload.path,
            requestSignal
          )
        ),
      });
    };

  if (method === 'GET' && new URL(payload.path, 'http://localhost').pathname === '/session/status')
    return async () => {
      const data = await catalog.requestWorkspaceSessionStatuses(requestSignal);
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  const readSessionLocation = async (sessionID: string) => {
    if (catalog.isHiddenSession(sessionID)) throw new Error('404 Session not found');
    const root =
      catalog.getAuthorizedSession(sessionID)?.catalogRoot ?? catalog.getOpenWorkspaceRoots()[0];
    const session = asRecord(
      await scope.request('GET', `/session/${encodeURIComponent(sessionID)}`, undefined, {
        directory: root,
        signal: requestSignal,
      })
    );
    if (
      session?.id !== sessionID ||
      typeof session.directory !== 'string' ||
      typeof session.projectID !== 'string'
    ) {
      throw new Error('Malformed session location');
    }
    if (
      explicitWorkspaceDirectory &&
      !isSameWorkspacePath(session.directory, explicitWorkspaceDirectory)
    ) {
      throw new Error('Conversation location changed. Refresh before opening its folder.');
    }
    return { sessionDirectory: session.directory, projectID: session.projectID, root };
  };
  const detectGitWorktree = async (
    projectID: string,
    sessionDirectory: string,
    root: string | undefined
  ) => {
    if (callbacks.server.apiVersion === 2 && root) {
      return (await catalog.readProjectGitWorktrees(projectID, root, requestSignal)).has(
        normalizeWorkspaceIdentity(sessionDirectory)!
      );
    }
    const worktrees = await scope.request(
      'GET',
      `/experimental/worktree?projectID=${encodeURIComponent(projectID)}`,
      undefined,
      { directory: root, signal: requestSignal }
    );
    const match = Array.isArray(worktrees)
      ? worktrees.find((value) => {
          const directory = typeof value === 'string' ? value : asRecord(value)?.directory;
          return typeof directory === 'string' && isSameWorkspacePath(directory, sessionDirectory);
        })
      : undefined;
    if (typeof match === 'string' && root) {
      const project = await catalog.loadSessionCatalogProject(root, requestSignal);
      return project.vcs === 'git' && !isSameWorkspacePath(project.worktree, match);
    }
    return asRecord(match)?.strategy === 'git';
  };

  const locationMatch =
    method === 'GET' && requestPathname.match(/^\/varro\/session\/([^/]+)\/location$/);
  if (locationMatch)
    return async () => {
      const sessionID = decodeURIComponent(locationMatch[1]!);
      const { sessionDirectory, projectID, root } = await readSessionLocation(sessionID);
      let isGitWorktree = false;
      // Mark before and after the read, as in the catalog's labeled reads.
      catalog.rememberWorktreeLabels(projectID);
      try {
        isGitWorktree = await detectGitWorktree(projectID, sessionDirectory, root);
        catalog.rememberWorktreeLabels(projectID);
      } catch (error) {
        requestSignal?.throwIfAborted();
        logger.warn(
          `Could not read session worktree metadata: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      const location: SessionLocation = { directory: sessionDirectory, isGitWorktree };
      if (isGitWorktree && root) {
        const projectLocation = await catalog.readWorktreeProjectDirectory(
          projectID,
          sessionDirectory,
          root,
          requestSignal
        );
        if (projectLocation.projectDirectory)
          location.projectDirectory = projectLocation.projectDirectory;
      }
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data: location });
    };

  const deleteWorktreeMatch =
    method === 'DELETE' && requestPathname.match(/^\/varro\/session\/([^/]+)\/worktree$/);
  if (deleteWorktreeMatch)
    return async () => {
      // V1 servers force-remove worktrees and delete their branches, which can discard work.
      if (callbacks.server.apiVersion !== 2)
        throw new Error('Removing worktrees requires OpenCode V2');
      const sessionID = decodeURIComponent(deleteWorktreeMatch[1]!);
      const { sessionDirectory, projectID, root } = await readSessionLocation(sessionID);
      if (!root) throw new Error('The worktree could not be verified. Refresh before removing it.');
      if (
        catalog.getOpenWorkspaceRoots().some((open) => isSameWorkspacePath(open, sessionDirectory))
      )
        throw new Error('This worktree is open in VS Code. Close it before removing it.');
      await catalog.refreshProjectGitWorktrees(projectID, root, requestSignal);
      if (!(await detectGitWorktree(projectID, sessionDirectory, root))) {
        throw new Error('The worktree could not be verified. Refresh before removing it.');
      }
      await callbacks.closeWorktreeFiles(sessionDirectory);
      await scope.request(
        'DELETE',
        `/experimental/worktree?projectID=${encodeURIComponent(projectID)}`,
        { directory: sessionDirectory },
        { directory: root, signal: requestSignal }
      );
      catalog.invalidateProjectGitWorktrees(projectID);
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data: true });
    };

  const openTerminalMatch =
    method === 'POST' && requestPathname.match(/^\/varro\/session\/([^/]+)\/terminal$/);
  if (openTerminalMatch)
    return async () => {
      if (!explicitWorkspaceDirectory) throw new Error('Session folder is unavailable');
      const sessionID = decodeURIComponent(openTerminalMatch[1]!);
      const { sessionDirectory } = await readSessionLocation(sessionID);
      const terminal = vscode.window.createTerminal({
        name: getLeafPathName(sessionDirectory),
        cwd: sessionDirectory,
      });
      terminal.show(false);
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data: true });
    };

  const showWorktreeMatch =
    method === 'POST' && requestPathname.match(/^\/varro\/session\/([^/]+)\/(files|changes)$/);
  if (showWorktreeMatch)
    return async () => {
      if (!explicitWorkspaceDirectory) throw new Error('Session folder is unavailable');
      const sessionID = decodeURIComponent(showWorktreeMatch[1]!);
      const { sessionDirectory } = await readSessionLocation(sessionID);
      if (showWorktreeMatch[2] === 'changes') await callbacks.showWorktreeChanges(sessionDirectory);
      else await callbacks.showWorktreeFiles(sessionDirectory);
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data: true });
    };

  const diffSummaryRequest = parseSessionDiffSummaryRequest(method, payload.path);
  if (diffSummaryRequest)
    return async () => {
      if (catalog.isHiddenSession(diffSummaryRequest.sessionID)) {
        throw new Error('404 Session not found');
      }
      const directory = explicitWorkspaceDirectory ?? catalog.getCurrentWorkspaceResolutionRoot();
      if (!transferRead)
        await catalog.assertSessionInWorkspace(diffSummaryRequest.sessionID, directory, directory);
      const data = await scope.directory.run(directory, () =>
        details.readCachedSessionDiffSummary(
          diffSummaryRequest.sessionID,
          diffSummaryRequest.cacheKey && directory
            ? `${normalizeWorkspaceIdentity(directory)}:${diffSummaryRequest.cacheKey}`
            : diffSummaryRequest.cacheKey
        )
      );
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  const stepFilesSessionID = parseSessionReadAction(method, payload.path, 'step-files');
  if (stepFilesSessionID)
    return async () => {
      // Authorize before any history is read.
      if (catalog.isHiddenSession(stepFilesSessionID)) throw new Error('404 Session not found');
      const directory = explicitWorkspaceDirectory ?? catalog.getCurrentWorkspaceResolutionRoot();
      await catalog.assertSessionInWorkspace(stepFilesSessionID, directory, directory);
      const data = await scope.directory.run(directory, () =>
        details.readSessionStepFiles(stepFilesSessionID, requestSignal)
      );
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  const followupUsageSessionID = parseSessionReadAction(method, payload.path, 'followup-usage');
  if (followupUsageSessionID)
    return async () => {
      // Authorize every read before any history is requested.
      if (catalog.isHiddenSession(followupUsageSessionID)) {
        throw new Error('404 Session not found');
      }
      const directory = explicitWorkspaceDirectory ?? catalog.getCurrentWorkspaceResolutionRoot();
      await catalog.assertSessionInWorkspace(followupUsageSessionID, directory, directory);
      const data: SessionFollowupUsage =
        callbacks.server.apiVersion === 2
          ? ((await scope.directory.run(directory, () =>
              scope.request(
                'GET',
                `/session/${encodeURIComponent(followupUsageSessionID)}/followup-usage`,
                undefined,
                { maxResponseBytes: FOLLOWUP_USAGE_MAX_BYTES, signal: requestSignal }
              )
            )) as SessionFollowupUsage)
          : { supported: false, complete: false, intervals: [], pendingPromptIDs: [] };
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  return undefined;
}
