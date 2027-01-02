/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters -- REST payloads are untrusted and validated against endpoint contracts before use. */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Endpoint assertions follow route-specific runtime validation. */
import * as vscode from 'vscode';
import { isSafePersistedSessionId, VARRO_API_ENDPOINTS } from '../shared/protocol';
import { contextSnapshot } from '../shared/context-inspector';
import type { QuotaContinuation, SessionLookup } from '../shared/protocol';
import { isSameWorkspacePath, normalizeWorkspaceIdentity } from '../shared/workspace-path';
import { isAllowedApiRequest } from './webview-host/api-policy';
import { SIDE_QUESTION_TIMEOUT_MS } from '../shared/side-question';
import { logger } from './logger';
import { diagnosticTimeline } from './diagnostics';
import { ImageThumbnails } from './thumbnails/image-thumbnails';
import { RemoteImages } from './remote-images';
import { LocalImages } from './local-images';
import { readExtensionConfigState } from './extension-config';
import { ModelPricingCatalog } from './model-pricing';
import {
  OpenCodeResponseTooLargeError,
  type OpenCodeRequestOptions,
  type OpenCodeResponseMetadata,
} from './open-code-transport';
import { nextReadOrder } from './read-order';
import { HELD_BEFORE_ADMISSION, STOPPED_BEFORE_ADMISSION } from '../shared/opencode-endpoints';
import { PromptAdmissions } from './prompt-admissions';
import { asRecord } from './sidebar-provider-utils';
import { OpenCodeConfigService } from './opencode-config-service';
import { PromptCompletionService } from './prompt-completion-service';
import { FollowupService } from './followup-service';
import type { ApiRequestPayload, ApiCancelPayload, RestProxyCallbacks } from './rest-proxy/types';
import { SessionDetails } from './rest-proxy/session-details';
import type { WorkspaceSession } from './rest-proxy/session-catalog';
import { SESSION_MESSAGE_FALLBACK_MAX_BYTES, SessionCatalog } from './rest-proxy/session-catalog';
import {
  parseDirectSessionID,
  getExplicitWorkspaceDirectory,
  setExplicitWorkspaceDirectory,
  parseAttentionReplyRequestID,
  parseSoftDeleteSessionRequest,
  parsePromptSessionID,
  parseQueuedHistorySessionID,
  isPaginatedMessagesRequest,
  parseSessionPageLimit,
  parseSessionActivationRequest,
  isSessionListRequest,
  isConstrainedSessionListRequest,
  parseSessionCreationScope,
  isHoldingStop,
  parseForkParentSessionID,
  parseSessionHistoryScopeRequest,
} from './rest-proxy/request-parsers';
import { PromptRequests } from './rest-proxy/handlers/prompts';
import { matchCitation, matchWorkspace } from './rest-proxy/handlers/workspace';
import type { RouteContext } from './rest-proxy/request-context';
import { RequestScope } from './rest-proxy/request-context';
import { matchImage, matchPartContent } from './rest-proxy/handlers/images';
import { matchSessionChanges } from './rest-proxy/handlers/sessions';
import { matchConfiguration } from './rest-proxy/handlers/configuration';
import { matchSessionHistory } from './rest-proxy/handlers/session-history';
import { matchProviders } from './rest-proxy/handlers/providers';
import { PermissionRequests } from './rest-proxy/handlers/permissions';
import { projectCatalogReply } from './util/list-reply-projection';

const SESSION_READ_PATH =
  /^(?:\/session\/[^/]+(?:\/(?:message(?:\/[^/]+(?:\/part\/[^/]+)?)?|diff|todo))?|\/varro\/session\/[^/]+\/(?:diff-summary|location))$/;

export { scopeOpenCodeRequest, getOpenCodeDirectoryHeaders } from './util/opencode-request';

export { resolveOpenCodeProjectConfigPaths } from './opencode-config-service';

export class RestProxy {
  readonly promptAdmissions: PromptAdmissions;
  private readonly preparing = new Map<string, number>();

  trackPrompt(messageID: string, pending: boolean, previousMessageID?: string) {
    if (!pending) this.preparing.delete(messageID);
    else if (!this.preparing.has(messageID)) {
      // A Stop in another view during the history check must also cover the renewed steer.
      const previous = previousMessageID ? this.preparing.get(previousMessageID) : undefined;
      this.preparing.set(messageID, previous ?? this.promptAdmissions.capture());
    }
  }
  private readonly imageThumbnails = new ImageThumbnails();

  private readonly remoteImages = new RemoteImages();

  private readonly localImages: LocalImages;

  private readonly modelPricing = new ModelPricingCatalog();

  private readonly activeRequests = new Map<
    string,
    { id: number; generation: number; controller: AbortController }
  >();

  private readonly workspaceRequests = new Set<{
    directories: Set<string>;
    sessionID?: string;
    controller: AbortController;
  }>();

  private disposed = false;

  private readonly openCodeConfig: OpenCodeConfigService;

  private readonly promptCompletion: PromptCompletionService;

  private readonly remoteImageConfigSubscription: vscode.Disposable | undefined;
  private readonly scope: RequestScope;
  private readonly catalog: SessionCatalog;
  private readonly details: SessionDetails;
  private readonly permissions: PermissionRequests;
  private readonly prompts: PromptRequests;
  constructor(private readonly callbacks: RestProxyCallbacks) {
    this.promptAdmissions = callbacks.promptAdmissions ?? new PromptAdmissions();
    this.scope = new RequestScope(callbacks);
    this.catalog = new SessionCatalog(callbacks, this.scope, () => this.disposed);
    this.details = new SessionDetails(callbacks, this.scope, this.catalog);
    this.prompts = new PromptRequests(callbacks, this.scope, this.catalog);
    this.localImages = new LocalImages(callbacks.contextProvider);
    this.remoteImageConfigSubscription = vscode.workspace.onDidChangeConfiguration?.((event) => {
      if (
        event.affectsConfiguration('varro.followups.model') ||
        event.affectsConfiguration('varro.followups.enabled')
      )
        FollowupService.forServer(
          callbacks.server,
          callbacks.legacyFollowupPersistence
        ).invalidate();
      if (
        event.affectsConfiguration('varro.chat.remoteImages') &&
        readExtensionConfigState().remoteImages !== 'on'
      )
        this.remoteImages.cancel();
    });
    this.promptCompletion = new PromptCompletionService(callbacks.server);
    this.openCodeConfig = new OpenCodeConfigService(
      callbacks,
      (...args) => this.scope.request(...args),
      () => this.catalog.getCurrentWorkspacePath()
    );

    this.permissions = new PermissionRequests(
      callbacks,
      this.scope,
      this.catalog,
      this.openCodeConfig
    );
  }
  invalidateSessionCatalog(options: { movedSessionID?: string; scopeChanged?: boolean } = {}) {
    return this.catalog.invalidateSessionCatalog(options);
  }
  invalidateHistoryOptionsForCreation(directory: string, projectID?: string) {
    return this.catalog.invalidateHistoryOptionsForCreation(directory, projectID);
  }
  invalidateProjectWorktreeLabels(projectID: string) {
    return this.catalog.invalidateProjectWorktreeLabels(projectID);
  }
  refreshOpenProjectWorktrees() {
    return this.catalog.refreshOpenProjectWorktrees();
  }
  loadPermissionModeRecoveryCatalog(): Promise<{
    complete: boolean;
    sessions: WorkspaceSession[];
  }> {
    return this.catalog.loadPermissionModeRecoveryCatalog();
  }
  isSessionCatalogEventAuthorized(sessionID: string, directory?: string): boolean {
    return this.catalog.isSessionCatalogEventAuthorized(sessionID, directory);
  }
  isSessionCatalogInventoryAuthorized(sessionID: string, directory?: string): boolean {
    return this.catalog.isSessionCatalogInventoryAuthorized(sessionID, directory);
  }
  authorizeSessionDirectory(sessionID: string, directory: string): Promise<boolean> {
    return this.catalog.authorizeSessionDirectory(sessionID, directory);
  }
  refreshSessionCatalogEventAuthorization(
    sessionIDs: readonly string[],
    directory?: string
  ): Promise<boolean> {
    return this.catalog.refreshSessionCatalogEventAuthorization(sessionIDs, directory);
  }
  prepareQuotaContinuation(entry: QuotaContinuation, signal: AbortSignal) {
    return this.prompts.prepareQuotaContinuation(entry, signal);
  }
  getAuthorizedSessionOwningRoot(sessionID: string): string | undefined {
    return this.catalog.getAuthorizedSessionOwningRoot(sessionID);
  }

  cancelRequest(payload: ApiCancelPayload) {
    const request = this.activeRequests.get(payload.cancelKey);
    if (!request || request.id !== payload.id) return;
    this.activeRequests.delete(payload.cancelKey);
    request.controller.abort(new Error('API call aborted'));
  }

  cancelRequestsBeforeGeneration(generation: number) {
    this.preparing.clear();
    for (const [cancelKey, request] of this.activeRequests) {
      if (request.generation >= generation) continue;
      this.activeRequests.delete(cancelKey);
      request.controller.abort(new Error('Webview reloaded'));
    }
  }

  cancelAllRequests(reason = 'Workspace changed') {
    this.preparing.clear();
    this.catalog.clearHistoryProgress();
    for (const request of this.workspaceRequests) {
      request.controller.abort(new Error(reason));
    }
    for (const request of this.activeRequests.values()) {
      if (!request.controller.signal.aborted) request.controller.abort(new Error(reason));
    }
    this.workspaceRequests.clear();
    this.activeRequests.clear();
  }

  cancelRequestsOutsideDirectories(
    directories: readonly string[],
    reason = 'Workspace folder was removed'
  ) {
    const openIdentities = new Set(
      directories
        .map((directory) => normalizeWorkspaceIdentity(directory))
        .filter((identity): identity is string => identity !== null)
    );
    const isClosed = (directory: string) => {
      const identity = normalizeWorkspaceIdentity(directory);
      return identity !== null && !openIdentities.has(identity);
    };
    for (const request of this.workspaceRequests) {
      // A nested-directory or worktree session belongs to the open root that authorizes it.
      const owningRoot =
        request.sessionID && this.catalog.getAuthorizedSessionOwningRoot(request.sessionID);
      const referencesClosedDirectory = owningRoot
        ? isClosed(owningRoot)
        : [...request.directories].some(isClosed);
      if (!referencesClosedDirectory) continue;
      request.controller.abort(new Error(reason));
      this.workspaceRequests.delete(request);
    }
  }

  /** A Stop by a person without an open view, for example from Varro Remote. */
  async stopSession(sessionID: string, directory?: string): Promise<void> {
    if (directory === '') throw new Error('404 Session not found');
    const stop = this.promptAdmissions.reserveStop(sessionID);
    try {
      await this.catalog.assertSessionInWorkspace(
        sessionID,
        directory ?? this.catalog.getCurrentWorkspacePath(),
        directory
      );
      const shared = this.callbacks.onStopRequested?.(sessionID, true);
      await stop.run(async () => {
        await shared;
        return this.scope.request(
          'POST',
          `/session/${encodeURIComponent(sessionID)}/abort`,
          { hold: true },
          directory ? { directory } : undefined
        );
      }, true);
    } finally {
      stop.release();
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelAllRequests('REST proxy disposed');
    this.promptCompletion.invalidate();
    this.imageThumbnails.dispose();
    this.remoteImages.dispose();
    this.localImages.dispose();
    this.remoteImageConfigSubscription?.dispose();
  }

  invalidatePromptCompletion() {
    this.promptCompletion.invalidate();
  }

  handleRequest(payload: ApiRequestPayload, defaultWorkspaceDirectory?: string) {
    return this.scope.directory.run(defaultWorkspaceDirectory, () =>
      this.handleRequestInScope(payload)
    );
  }

  private async requestPaginatedMessages(
    method: string,
    path: string,
    body: unknown,
    signal?: AbortSignal,
    workspaceDirectory?: string
  ) {
    const options: OpenCodeRequestOptions = {
      captureNextCursor: true,
      maxResponseBytes: SESSION_MESSAGE_FALLBACK_MAX_BYTES,
      // The webview budget applies after attachment and disclosure projection below.
      maxProjectedResponseBytes: SESSION_MESSAGE_FALLBACK_MAX_BYTES,
      stripSummaryDiffs: true,
    };
    if (signal) options.signal = signal;
    if (workspaceDirectory) options.directory = workspaceDirectory;
    try {
      return await this.scope.request(method, path, body, options);
    } catch (err) {
      if (!(err instanceof OpenCodeResponseTooLargeError)) throw err;
      logger.warn(`Retrying oversized message page without tool attachments: ${path}`);
      return this.scope.request(method, path, body, {
        ...options,
        stripToolAttachments: true,
      });
    }
  }
  private async handleRequestInScope(payload: ApiRequestPayload) {
    let stop: ReturnType<PromptAdmissions['reserveStop']> | undefined;
    let finishCreation: (() => void) | undefined;
    const requestGeneration = this.callbacks.getRequestGeneration();
    const method = payload.method.toUpperCase();
    let queuedDispatchSessionID: string | undefined;
    let queuedDispatch: ApiRequestPayload['queuedMessageDispatch'];
    let queuedDispatchActive = false;
    let workspaceRequest:
      | { directories: Set<string>; sessionID?: string; controller: AbortController }
      | undefined;
    if (this.disposed) {
      this.callbacks.postApiResponse(requestGeneration, {
        id: payload.id,
        error: 'REST proxy disposed',
      });
      return;
    }
    const request = payload.cancelKey
      ? { id: payload.id, generation: requestGeneration, controller: new AbortController() }
      : undefined;
    try {
      if (!isAllowedApiRequest(method, payload.path)) {
        throw new Error('Unsupported API request');
      }
      const promptSessionID = parsePromptSessionID(method, payload.path);
      const requestPathname = new URL(payload.path, 'http://localhost').pathname;
      const actionSession = method === 'POST' ? parseDirectSessionID(payload.path) : null;
      if (actionSession && requestPathname.endsWith('/abort')) {
        stop = this.promptAdmissions.reserveStop(actionSession, request?.controller.signal);
      }
      const sendSession =
        promptSessionID ?? (requestPathname.endsWith('/command') ? actionSession : null);
      const messageID = asRecord(payload.body)?.messageID;
      const requestedAt = Date.now();
      const retryID =
        promptSessionID &&
        typeof messageID === 'string' &&
        this.callbacks.continuations.isClaimed(messageID)
          ? messageID
          : undefined;
      const started =
        (typeof messageID === 'string' ? this.preparing.get(messageID) : undefined) ??
        this.promptAdmissions.capture();
      if (payload.interruptedRecovery && !promptSessionID) {
        throw new Error('Interrupted recovery marker is only valid for session prompts');
      }
      const sessionCreationScope = parseSessionCreationScope(method, payload.path, payload.body);
      const forkParentSessionID = parseForkParentSessionID(method, payload.path);
      const queuedHistorySessionID = parseQueuedHistorySessionID(method, payload);
      queuedDispatchSessionID = promptSessionID ?? queuedHistorySessionID;
      queuedDispatch = queuedDispatchSessionID ? payload.queuedMessageDispatch : undefined;
      const queuedMessageId = queuedDispatch ? asRecord(payload.body)?.messageID : undefined;
      if (
        queuedDispatch &&
        (!isSafePersistedSessionId(queuedMessageId) ||
          !(await this.callbacks.beginQueuedMessageDispatchClaim(
            queuedDispatchSessionID!,
            queuedDispatch.itemId,
            queuedDispatch.lease,
            payload.id,
            queuedMessageId
          )))
      ) {
        throw new Error('Queued message dispatch lease is no longer current');
      }
      queuedDispatchActive = queuedDispatch !== undefined;
      if (payload.cancelKey && request) {
        const existing = this.activeRequests.get(payload.cancelKey);
        if (existing) throw new Error('Duplicate API request cancellation key');
        this.activeRequests.set(payload.cancelKey, request);
      }
      this.permissions.assertPermissionAutomationLeaseCurrent(method, payload);

      const referenceMatch = new URL(payload.path, 'http://localhost').pathname.match(
        /^\/varro\/session\/([^/]+)\/reference$/
      );
      if (referenceMatch) {
        const sessionID = decodeURIComponent(referenceMatch[1]!);
        if (!isSafePersistedSessionId(sessionID) || this.catalog.isHiddenSession(sessionID)) {
          throw new Error('404 Session not found');
        }
        const signal = request
          ? AbortSignal.any([request.controller.signal, AbortSignal.timeout(5_000)])
          : AbortSignal.timeout(5_000);
        // Read by ID from an already-open root. Do not initialize the other project's
        // configuration or grant it catalog, event, or mutation access in this window.
        const session = asRecord(
          await this.callbacks.server.request(
            'GET',
            `/session/${encodeURIComponent(sessionID)}`,
            undefined,
            { directory: this.catalog.getOpenWorkspaceRoots()[0], signal }
          )
        );
        if (
          session?.id !== sessionID ||
          typeof session.title !== 'string' ||
          typeof session.directory !== 'string' ||
          !normalizeWorkspaceIdentity(session.directory)
        ) {
          throw new Error('404 Session not found');
        }
        signal.throwIfAborted();
        if (
          this.disposed ||
          requestGeneration !== this.callbacks.getRequestGeneration() ||
          this.catalog.isHiddenSession(sessionID)
        )
          throw new Error('404 Session not found');
        const directory = session.directory;
        const reference: SessionLookup = {
          id: sessionID,
          title: session.title,
          directory,
          external:
            !this.catalog
              .getOpenWorkspaceRoots()
              .some((root) => isSameWorkspacePath(root, directory)) &&
            !this.catalog.isAuthorizedSessionDirectory(sessionID, directory),
        };
        if (method === 'POST') {
          if (!this.callbacks.openReferencedSession)
            throw new Error('Session opening is unavailable');
          await this.callbacks.openReferencedSession(
            asRecord(payload.body)?.reveal === true ? { ...reference, reveal: true } : reference
          );
        }
        this.callbacks.postApiResponse(requestGeneration, {
          id: payload.id,
          data: method === 'GET' ? reference : true,
        });
        return;
      }

      const attentionReplyRequestID = parseAttentionReplyRequestID(method, payload.path);
      const attentionReplyDirectory = attentionReplyRequestID
        ? this.catalog.resolvePendingAttentionReplyDirectory(attentionReplyRequestID)
        : null;

      const queuedHistoryWorkspaceDirectory = queuedHistorySessionID
        ? asRecord(payload.body)?.workspaceDirectory
        : undefined;
      const requestedWorkspaceDirectory =
        getExplicitWorkspaceDirectory(payload.path) ??
        (typeof queuedHistoryWorkspaceDirectory === 'string'
          ? queuedHistoryWorkspaceDirectory.trim() || null
          : null);
      const sessionPermissionAllowRequest = this.permissions.parsePermissionAllowRequest(
        VARRO_API_ENDPOINTS.permissionSessionAllow,
        method,
        payload.path,
        payload.body
      );
      const projectPermissionAllowRequest = this.permissions.parsePermissionAllowRequest(
        VARRO_API_ENDPOINTS.permissionProjectAllow,
        method,
        payload.path,
        payload.body
      );
      const globalPermissionAllowRequest = this.permissions.parsePermissionAllowRequest(
        VARRO_API_ENDPOINTS.permissionGlobalAllow,
        method,
        payload.path,
        payload.body
      );
      // Scoped approvals carry their owning session in the body, not the route.
      const nativeFormReply =
        attentionReplyRequestID &&
        new URL(payload.path, 'http://localhost').pathname.startsWith('/question/')
          ? asRecord(payload.body)
          : null;
      const nativeFormSessionID =
        nativeFormReply?.kind === 'native-form' && typeof nativeFormReply.sessionID === 'string'
          ? nativeFormReply.sessionID
          : undefined;
      const directSessionID =
        parseDirectSessionID(payload.path) ??
        sessionPermissionAllowRequest?.sessionId ??
        projectPermissionAllowRequest?.sessionId ??
        globalPermissionAllowRequest?.sessionId ??
        nativeFormSessionID;
      const transfer = directSessionID
        ? this.callbacks
            .getTransferredSessions?.(this.catalog.getOpenWorkspaceRoots(), { includeHidden: true })
            .find((session) => session.id === directSessionID)
        : undefined;
      const sessionRead =
        method === 'GET' &&
        SESSION_READ_PATH.test(new URL(payload.path, 'http://localhost').pathname);
      const transferRead = Boolean(transfer && sessionRead);
      if (
        transferRead &&
        transfer &&
        requestedWorkspaceDirectory &&
        !isSameWorkspacePath(requestedWorkspaceDirectory, transfer.directory) &&
        !isSameWorkspacePath(requestedWorkspaceDirectory, transfer.transfer?.originDirectory)
      )
        throw new Error('404 Session not found');
      const transferAvailable =
        transfer &&
        (transfer.transfer?.available ||
          (await this.catalog.authorizeTransferredSession(
            transfer.id,
            transfer.directory,
            this.catalog.generation
          )));
      if (transfer && !transferAvailable && !transferRead) {
        throw new Error(
          'Could not verify the current location of this conversation. Refresh and try again.'
        );
      }
      // A session the webview has not loaded yet, such as a subagent whose prompt arrived first,
      // has no known directory there. A read from the view that owns it is scoped to its grant.
      const authorizedRead =
        directSessionID && sessionRead && !transfer && !requestedWorkspaceDirectory
          ? this.catalog.getOwnedSessionReadGrant(directSessionID)
          : undefined;
      let explicitWorkspaceDirectory: string | null = null;
      let sessionCreationCatalogRoot: string | null = null;
      if (transferRead && transfer) {
        explicitWorkspaceDirectory = transfer.directory;
      } else if (authorizedRead) {
        explicitWorkspaceDirectory = authorizedRead.directory;
      } else if (requestedWorkspaceDirectory) {
        if (directSessionID) {
          explicitWorkspaceDirectory = this.catalog.requireAuthorizedSessionDirectory(
            directSessionID,
            requestedWorkspaceDirectory
          );
        } else if (attentionReplyDirectory) {
          if (!isSameWorkspacePath(requestedWorkspaceDirectory, attentionReplyDirectory)) {
            throw new Error('404 Attention request not found');
          }
          explicitWorkspaceDirectory = attentionReplyDirectory;
        } else if (sessionCreationScope) {
          // Creating a session in an open workspace folder or in a registered
          // Git worktree of an open project root using project history scope.
          try {
            explicitWorkspaceDirectory = this.catalog.requireOpenWorkspaceRoot(
              requestedWorkspaceDirectory
            );
          } catch (error) {
            const identity = normalizeWorkspaceIdentity(requestedWorkspaceDirectory);
            if (this.callbacks.server.apiVersion !== 2 || !identity) throw error;
            for (const root of this.catalog.getOpenWorkspaceRoots()) {
              if ((this.callbacks.getSessionHistoryScope?.(root) ?? 'directory') !== 'project')
                continue;
              try {
                const project = await this.catalog.loadSessionCatalogProject(root);
                if (project.vcs !== 'git') continue;
                const worktrees = await this.catalog.readProjectGitWorktrees(project.id, root);
                if (!worktrees.has(identity)) continue;
                explicitWorkspaceDirectory = requestedWorkspaceDirectory;
                sessionCreationCatalogRoot = root;
                break;
              } catch {
                // A server without project worktree inventory cannot authorize this directory.
              }
            }
            if (!explicitWorkspaceDirectory) throw error;
          }
        } else {
          explicitWorkspaceDirectory = this.catalog.requireOpenWorkspaceRoot(
            requestedWorkspaceDirectory
          );
        }
      }
      const scopedWorkspaceDirectory = explicitWorkspaceDirectory ?? attentionReplyDirectory;
      const activationRequest = parseSessionActivationRequest(method, payload.path, payload.body);
      const sessionHistoryScopeRequest = parseSessionHistoryScopeRequest(
        method,
        payload.path,
        payload.body
      );
      const citation = matchCitation(
        {
          payload,
          method,
          requestGeneration,
          requestPathname,
          requestSignal: request?.controller.signal,
        },
        this.callbacks,
        this.catalog,
        (id, directory) => this.authorizeSessionDirectory(id, directory)
      );
      if (citation) {
        const result = citation();
        if (result) await result;
        return;
      }
      if (
        method === 'POST' &&
        /^\/question\/[^/]+\/reply$/.test(requestPathname) &&
        asRecord(payload.body)?.kind === 'native-form' &&
        this.callbacks.server.apiVersion !== 2
      ) {
        throw new Error('Native forms require OpenCode V2');
      }
      const image = matchImage(
        {
          payload,
          method,
          requestGeneration,
          requestPathname,
          requestSignal: request?.controller.signal,
        },
        this.callbacks,
        this.catalog,
        (id, directory) => this.authorizeSessionDirectory(id, directory),
        this.localImages,
        this.remoteImages
      );
      if (image) {
        const result = image();
        if (result) await result;
        return;
      }
      const endpointWorkspaceDirectory =
        this.callbacks.getWorkspacePath?.() ??
        this.callbacks.contextProvider.context.workspacePath ??
        this.callbacks.server.getWorkspaceCwd();
      const allowsCrossRootDirectory =
        Boolean(activationRequest || directSessionID || attentionReplyDirectory) ||
        requestPathname === '/session' ||
        requestPathname === VARRO_API_ENDPOINTS.sessionHistoryScope ||
        requestPathname === VARRO_API_ENDPOINTS.sessionTransferHide ||
        (method === 'GET' && requestPathname === '/session/status');
      if (
        scopedWorkspaceDirectory &&
        endpointWorkspaceDirectory &&
        !isSameWorkspacePath(scopedWorkspaceDirectory, endpointWorkspaceDirectory) &&
        !allowsCrossRootDirectory
      ) {
        throw new Error('Activate the session workspace before accessing directory-scoped data');
      }
      const requestDirectories =
        !scopedWorkspaceDirectory &&
        method === 'GET' &&
        (requestPathname === '/session' ||
          requestPathname === '/session/status' ||
          requestPathname === '/permission' ||
          requestPathname === '/question')
          ? this.catalog.getOpenWorkspaceRoots()
          : [
              scopedWorkspaceDirectory ??
                this.catalog.getCurrentWorkspaceResolutionRoot() ??
                endpointWorkspaceDirectory,
            ].filter((directory): directory is string => Boolean(directory));
      if (requestDirectories.length > 0) {
        workspaceRequest = {
          directories: new Set(requestDirectories),
          sessionID: directSessionID ?? undefined,
          controller: request?.controller ?? new AbortController(),
        };
        this.workspaceRequests.add(workspaceRequest);
      }
      const requestSignal = request?.controller.signal ?? workspaceRequest?.controller.signal;
      if (scopedWorkspaceDirectory) {
        this.scope.directory.enterWith(scopedWorkspaceDirectory);
      }
      const promptWorkspaceDirectory = promptSessionID
        ? (explicitWorkspaceDirectory ??
          this.catalog.getCurrentWorkspaceResolutionRoot() ??
          this.catalog.getCurrentWorkspacePath())
        : undefined;
      let forwardedPath = explicitWorkspaceDirectory
        ? setExplicitWorkspaceDirectory(payload.path, explicitWorkspaceDirectory)
        : payload.path;
      let forwardedBody = payload.body;

      if (directSessionID && !activationRequest && !transferRead) {
        const currentWorkspaceDirectory = this.catalog.getCurrentWorkspaceResolutionRoot();
        const sessionWorkspaceDirectory = explicitWorkspaceDirectory ?? currentWorkspaceDirectory;
        await this.catalog.assertSessionInWorkspace(
          directSessionID,
          sessionWorkspaceDirectory ?? this.catalog.getCurrentWorkspacePath(),
          sessionWorkspaceDirectory ?? explicitWorkspaceDirectory ?? undefined
        );
        if (
          /^\/session\/[^/]+\/(?:context-usage|context-inspector|editor-mcp)$/.test(requestPathname)
        ) {
          const directory = sessionWorkspaceDirectory ?? this.catalog.getCurrentWorkspacePath();
          if (
            !directory ||
            !isSafePersistedSessionId(directSessionID) ||
            this.catalog.isHiddenSession(directSessionID)
          )
            throw new Error('404 Session not found');
          if (this.callbacks.server.apiVersion !== 2)
            throw new Error('This action requires OpenCode V2');
          requestSignal?.throwIfAborted();
          if (this.callbacks.getRequestGeneration() !== requestGeneration) return;
          if (requestPathname.endsWith('/editor-mcp')) {
            await this.callbacks.editorMcp?.prepare(directory, directSessionID);
            this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data: true });
          } else if (method === 'POST') {
            if (!this.callbacks.openContextInspector)
              throw new Error('Context inspector unavailable');
            this.callbacks.openContextInspector(directSessionID, directory);
            this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data: true });
          } else {
            const timeout = AbortSignal.timeout(8000);
            const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout;
            const result = await this.scope.request('GET', forwardedPath, undefined, {
              directory,
              signal,
              maxResponseBytes: 2 * 1024 * 1024,
            });
            signal.throwIfAborted();
            if (this.callbacks.getRequestGeneration() !== requestGeneration) return;
            this.callbacks.postApiResponse(requestGeneration, {
              id: payload.id,
              data: contextSnapshot(result, directSessionID),
            });
          }
          return;
        }
        if (
          /^\/session\/[^/]+\/(?:child-task-controls|interrupt-child|background-parent)$/.test(
            requestPathname
          ) &&
          directSessionID
        ) {
          if (payload.body !== undefined)
            throw new Error('Child task controls do not accept a body');
          if (this.catalog.isHiddenSession(directSessionID))
            throw new Error('404 Session not found');
          if (this.callbacks.server.apiVersion !== 2) {
            if (method !== 'GET') throw new Error('Child task controls require OpenCode V2');
            this.callbacks.postApiResponse(requestGeneration, {
              id: payload.id,
              data: { parentID: null, stopChild: false, backgroundEligible: false },
            });
            return;
          }
          const timeout = AbortSignal.timeout(15_000);
          const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout;
          const options = { signal, maxResponseBytes: 2 * 1024 * 1024 };
          const snapshotPath = setExplicitWorkspaceDirectory(
            `/session/${encodeURIComponent(directSessionID)}/child-task-controls`,
            explicitWorkspaceDirectory ?? this.catalog.getCurrentWorkspacePath() ?? ''
          );
          const snapshot = asRecord(
            await this.scope.request('GET', snapshotPath, undefined, options)
          );
          if (typeof snapshot?.directory !== 'string')
            throw new Error('Invalid child task directory');
          this.catalog.requireAuthorizedSessionDirectory(directSessionID, snapshot.directory);
          if (typeof snapshot.parentID === 'string') {
            if (this.catalog.isHiddenSession(snapshot.parentID))
              throw new Error('404 Session not found');
            this.catalog.requireAuthorizedSessionDirectory(snapshot.parentID, snapshot.directory);
          } else if (method !== 'GET')
            throw new Error('Child task controls require a native child');
          signal.throwIfAborted();
          if (this.callbacks.getRequestGeneration() !== requestGeneration)
            throw new Error(
              'Connection changed while managing child work. Refresh before retrying.'
            );
          const data =
            method === 'GET'
              ? snapshot
              : await this.scope.request(method, forwardedPath, undefined, options);
          signal.throwIfAborted();
          if (this.callbacks.getRequestGeneration() !== requestGeneration)
            throw new Error(
              'Connection changed while managing child work. Refresh before retrying.'
            );
          this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
          return;
        }
      }

      if (method === 'POST' && requestPathname.endsWith('/side-question') && directSessionID) {
        if (this.callbacks.server.apiVersion !== 2) {
          throw new Error('Side questions require OpenCode V2');
        }
        if (this.callbacks.getStatus().state !== 'running') {
          throw new Error('Connect to OpenCode before asking a side question');
        }
        const timeout = AbortSignal.timeout(SIDE_QUESTION_TIMEOUT_MS);
        const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout;
        const data = await this.scope.request('POST', forwardedPath, payload.body, {
          signal,
          maxResponseBytes: 512 * 1024,
        });
        signal.throwIfAborted();
        if (this.callbacks.getRequestGeneration() !== requestGeneration) {
          throw new Error('Connection changed while asking the side question');
        }
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      const context: RouteContext = {
        payload,
        method,
        requestPathname,
        requestGeneration,
        directSessionID,
        explicitWorkspaceDirectory,
        scopedWorkspaceDirectory,
        requestSignal,
      };
      const local =
        matchPartContent(context, this.callbacks, this.catalog, this.scope, this.imageThumbnails) ??
        matchSessionChanges(context, this.callbacks, this.catalog) ??
        matchConfiguration(
          context,
          this.callbacks,
          this.catalog,
          this.openCodeConfig,
          this.promptCompletion,
          () => this.disposed
        ) ??
        this.permissions.matchSettings(context) ??
        matchWorkspace(context, this.callbacks, this.catalog);
      if (local) {
        const result = local();
        if (result) await result;
        return;
      }

      if (this.callbacks.getStatus().state !== 'running') {
        await this.callbacks.ensureServerStarted();
      }
      await this.callbacks.cleanupExpiredRecycleBin();

      const connected =
        matchSessionHistory(
          context,
          this.callbacks,
          this.catalog,
          this.details,
          this.scope,
          sessionHistoryScopeRequest,
          activationRequest,
          transferRead
        ) ??
        this.permissions.matchApproval(
          context,
          sessionPermissionAllowRequest,
          projectPermissionAllowRequest,
          globalPermissionAllowRequest
        ) ??
        matchProviders(context, this.callbacks, this.catalog, this.modelPricing);
      if (connected) {
        const result = connected();
        if (result) await result;
        return;
      }

      const hiddenSessionID = this.catalog.getHiddenSessionIdFromPath(payload.path);
      if (hiddenSessionID) {
        throw new Error('404 Session not found');
      }

      const softDeleteSessionID = parseSoftDeleteSessionRequest(method, payload.path);
      if (softDeleteSessionID) {
        const directory =
          explicitWorkspaceDirectory ?? this.catalog.getCurrentWorkspaceResolutionRoot();
        const data = await this.scope.directory.run(directory, () =>
          this.catalog.moveSessionToRecycleBin(softDeleteSessionID)
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      // Optimistically mark the session busy before the prompt is admitted.
      // opencode emits the SSE `session.status { busy }` event only after
      // admission, and on fast turns the finish can land first; pre-marking
      // here ensures the busy marker exists before any finish event arrives.
      if (method === 'POST' && requestPathname.endsWith('/resume-steering') && directSessionID) {
        const directory =
          explicitWorkspaceDirectory ?? this.catalog.getCurrentWorkspaceResolutionRoot();
        if (
          !(await this.prompts.shouldAdmitInterruptedRecovery(
            directSessionID,
            directory,
            requestSignal
          ))
        ) {
          this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data: false });
          return;
        }
        if (directory && !(await this.prompts.confirmPromptAdmission(directory, requestSignal)))
          throw new Error('Resume cancelled because generated dependencies are not ignored by Git');
      }
      if (promptSessionID) {
        // V2 owns durable execution claims. Its active snapshot is process-local,
        // so idle/absent cannot prove a claim needs a new prompt during startup.
        // Older V2 servers without native recovery require an explicit user send.
        if (payload.interruptedRecovery && this.callbacks.server.apiVersion === 2) {
          diagnosticTimeline.record({
            event: 'interrupted-recovery',
            generation: requestGeneration,
            state: 'native-owned',
          });
          this.callbacks.postApiResponse(requestGeneration, {
            id: payload.id,
            data: { skipped: true },
          });
          return;
        }
        this.callbacks.onPromptRequested?.(promptSessionID);
        if (
          promptWorkspaceDirectory &&
          normalizeWorkspaceIdentity(promptWorkspaceDirectory) &&
          !(await this.prompts.confirmPromptAdmission(promptWorkspaceDirectory, requestSignal))
        ) {
          throw new Error('Prompt cancelled because generated dependencies are not ignored by Git');
        }
        if (
          queuedDispatch &&
          !this.callbacks.isQueuedMessageDispatchClaimCurrent(
            promptSessionID,
            queuedDispatch.itemId,
            queuedDispatch.lease,
            payload.id
          )
        ) {
          throw new Error('Queued message dispatch lease is no longer current');
        }
        if (payload.interruptedRecovery) {
          const admitted =
            this.callbacks.continuations.mayStart(promptSessionID) &&
            (await this.prompts.shouldAdmitInterruptedRecovery(
              promptSessionID,
              promptWorkspaceDirectory,
              requestSignal
            ));
          diagnosticTimeline.record({
            event: 'interrupted-recovery',
            generation: requestGeneration,
            state: admitted ? 'legacy-admitted' : 'legacy-blocked',
          });
          if (!admitted) {
            this.callbacks.postApiResponse(requestGeneration, {
              id: payload.id,
              data: { skipped: true },
            });
            return;
          }
        }
      }
      const wasHeld =
        sendSession &&
        (await this.callbacks.settleSessionRules?.(
          sendSession,
          explicitWorkspaceDirectory ??
            this.catalog.getCurrentWorkspaceResolutionRoot() ??
            this.catalog.getCurrentWorkspacePath() ??
            undefined,
          { body: payload.body, isCommand: !promptSessionID, signal: requestSignal }
        ));
      if (promptSessionID && promptWorkspaceDirectory) {
        forwardedBody = this.prompts.withSessionSystemPrompt(
          forwardedBody,
          promptSessionID,
          this.catalog.getSessionWorkspaceScope(promptSessionID),
          promptWorkspaceDirectory
        );
      }
      if (sendSession) await this.promptAdmissions.admit(sendSession, started);
      // The view, the queue and later checks all find a message by its ID, so its sender renews it.
      if (wasHeld && typeof messageID === 'string') throw new Error(HELD_BEFORE_ADMISSION);
      const promptAttempt = promptSessionID
        ? this.callbacks.sessionState.markSessionBusy(promptSessionID)
        : undefined;
      const pendingAttentionKind =
        method === 'GET' && requestPathname === '/permission'
          ? ('permission' as const)
          : method === 'GET' && requestPathname === '/question'
            ? ('question' as const)
            : undefined;
      const workspaceDirectory =
        this.callbacks.contextProvider.context.workspaceDirectory ?? undefined;
      const pendingAttentionReconciliation = pendingAttentionKind
        ? this.callbacks.sessionState.beginPendingAttentionReconciliation(
            pendingAttentionKind,
            this.catalog.getCurrentWorkspacePath(),
            workspaceDirectory,
            Boolean(
              workspaceDirectory &&
              this.callbacks.contextProvider.context.workspaceFolders?.some((folder) =>
                isSameWorkspacePath(folder.path, workspaceDirectory)
              )
            )
          )
        : undefined;

      const sessionPageLimit = parseSessionPageLimit(method, payload.path);
      const constrainedSessionList = isConstrainedSessionListRequest(method, payload.path);
      if (sessionPageLimit !== null) {
        if (!constrainedSessionList) this.catalog.invalidateDirectorySnapshot();
        const url = new URL(forwardedPath, 'http://localhost');
        url.searchParams.set('limit', String(sessionPageLimit + 1));
        forwardedPath = `${url.pathname}${url.search}`;
      }
      const paginatedMessages = isPaginatedMessagesRequest(method, payload.path);
      const defaultModelRequest = method === 'GET' && payload.path === '/model/default';
      const approvalDirectory =
        explicitWorkspaceDirectory ?? this.catalog.getCurrentWorkspaceResolutionRoot() ?? undefined;
      const standingApproval = await this.openCodeConfig.prepareLegacyServerMemoryRules(
        method,
        payload.path,
        payload.body,
        approvalDirectory
      );
      let serverMemoryRules = standingApproval?.rules ?? [];
      if (
        standingApproval &&
        this.callbacks.server.apiVersion === 1 &&
        (await this.callbacks.limitV1ApprovalToSession?.(
          standingApproval.sessionID,
          serverMemoryRules[0]!.permission,
          serverMemoryRules.map((rule) => rule.pattern),
          approvalDirectory
        ))
      ) {
        forwardedBody = { reply: 'once' };
        serverMemoryRules = [];
      }
      if (
        method === 'PATCH' &&
        directSessionID &&
        requestPathname === `/session/${encodeURIComponent(directSessionID)}` &&
        typeof asRecord(payload.body)?.title === 'string'
      ) {
        this.callbacks.sessionTitleFallback.onExplicitRename(directSessionID);
      }
      const readOrder = nextReadOrder();
      let responsePromise: Promise<unknown>;
      try {
        if (defaultModelRequest) {
          responsePromise = this.prompts.requestDefaultModel(
            this.catalog.getCurrentWorkspaceResolutionRoot() ??
              this.catalog.getCurrentWorkspacePath(),
            requestSignal
          );
        } else if (paginatedMessages) {
          if (
            queuedDispatch &&
            !this.callbacks.isQueuedMessageDispatchClaimCurrent(
              queuedDispatchSessionID!,
              queuedDispatch.itemId,
              queuedDispatch.lease,
              payload.id
            )
          ) {
            throw new Error('Queued message dispatch lease is no longer current');
          }
          responsePromise = this.requestPaginatedMessages(
            method,
            forwardedPath,
            queuedHistorySessionID ? undefined : payload.body,
            requestSignal,
            queuedDispatch ? (explicitWorkspaceDirectory ?? undefined) : undefined
          );
        } else if (pendingAttentionKind && !scopedWorkspaceDirectory) {
          responsePromise = this.catalog.requestWorkspacePendingAttention(
            pendingAttentionKind === 'permission' ? '/permission' : '/question',
            requestSignal
          );
        } else {
          const checkDispatch = () => {
            this.permissions.assertPermissionAutomationLeaseCurrent(method, payload);
            requestSignal?.throwIfAborted();
            if (retryID && !this.callbacks.continuations.mayContinue(promptSessionID!, retryID))
              throw new Error(STOPPED_BEFORE_ADMISSION);
            if (
              queuedDispatch &&
              !this.callbacks.isQueuedMessageDispatchClaimCurrent(
                queuedDispatchSessionID!,
                queuedDispatch.itemId,
                queuedDispatch.lease,
                payload.id
              )
            ) {
              throw new Error('Queued message dispatch lease is no longer current');
            }
          };
          const queuedWorkspaceDirectory = queuedDispatch
            ? (explicitWorkspaceDirectory ?? undefined)
            : undefined;
          const options: OpenCodeRequestOptions = {};
          if (requestSignal) options.signal = requestSignal;
          if (queuedWorkspaceDirectory) options.directory = queuedWorkspaceDirectory;
          const forward = () => {
            checkDispatch();
            return Object.keys(options).length
              ? this.scope.request(method, forwardedPath, forwardedBody, options)
              : this.scope.request(method, forwardedPath, forwardedBody);
          };
          if (stop) {
            const hold = isHoldingStop(payload.body);
            const shared = this.callbacks.onStopRequested?.(actionSession!, hold);
            responsePromise = stop.run(async () => {
              await shared;
              return forward();
            }, hold);
          } else if (sendSession) {
            if (this.callbacks.server.apiVersion === 2) {
              options.admitPrompt = (post) =>
                this.promptAdmissions.admit(sendSession, started, () => {
                  // V2 setup and the interrupt barrier can both outlive the lease.
                  checkDispatch();
                  return post();
                });
              responsePromise = forward();
            } else responsePromise = this.promptAdmissions.admit(sendSession, started, forward);
          } else responsePromise = forward();
        }
        if (sessionCreationScope || forkParentSessionID) {
          finishCreation = this.callbacks.trackSessionCreation?.(responsePromise);
        }
        if (isSessionListRequest(method, payload.path) && sessionPageLimit === null) {
          void this.catalog.trackSessionDirectoryBootstrap(responsePromise, false);
        }
      } catch (err) {
        if (pendingAttentionReconciliation) {
          this.callbacks.sessionState.finishPendingAttentionReconciliation(
            pendingAttentionReconciliation
          );
        }
        if (promptAttempt) {
          await this.prompts.reconcileFailedPrompt(promptAttempt, err, promptWorkspaceDirectory);
        }
        throw err;
      }
      let response: unknown;
      try {
        response = await responsePromise;
      } catch (err) {
        if (pendingAttentionReconciliation) {
          this.callbacks.sessionState.finishPendingAttentionReconciliation(
            pendingAttentionReconciliation
          );
        }
        if (promptAttempt) {
          await this.prompts.reconcileFailedPrompt(promptAttempt, err, promptWorkspaceDirectory);
        }
        throw err;
      }
      if (actionSession && requestPathname.endsWith('/resume-steering') && response === true)
        this.callbacks.onPromptAdmitted?.(actionSession, undefined, requestedAt);
      if (sendSession && !retryID && !payload.interruptedRecovery)
        this.callbacks.onPromptAdmitted?.(
          sendSession,
          typeof messageID === 'string' ? messageID : undefined,
          requestedAt
        );
      const overtaken =
        promptSessionID && (retryID || queuedDispatch || payload.interruptedRecovery)
          ? this.callbacks.continuations.stopSince(promptSessionID, requestedAt)
          : undefined;
      if (promptSessionID && overtaken) {
        // Another Varro app stopped the chat while this was sent, and may have been too early to
        // interrupt it.
        await this.scope.request(
          'POST',
          `/session/${encodeURIComponent(promptSessionID)}/abort`,
          overtaken.hold ? { hold: true } : undefined,
          explicitWorkspaceDirectory ? { directory: explicitWorkspaceDirectory } : undefined
        );
      }
      if (promptSessionID) {
        await FollowupService.forServer(
          this.callbacks.server,
          this.callbacks.legacyFollowupPersistence
        )
          .clearPreviousTurn({
            sessionId: promptSessionID,
            directory: promptWorkspaceDirectory ?? undefined,
            userMessageId: typeof messageID === 'string' ? messageID : undefined,
          })
          .catch(() => logger.warn('Could not clear previous-turn follow-up cache'));
      }
      await this.openCodeConfig.rememberApprovedServerMemoryPermissions(
        serverMemoryRules,
        approvalDirectory
      );
      if (
        method === 'GET' &&
        directSessionID &&
        requestPathname === `/session/${encodeURIComponent(directSessionID)}`
      ) {
        const session = asRecord(response);
        const requestedDirectory =
          explicitWorkspaceDirectory ?? this.catalog.getCurrentWorkspaceResolutionRoot();
        const expectedDirectory = transferRead
          ? transfer?.directory
          : (this.catalog.knownDirectory(directSessionID) ?? requestedDirectory);
        if (
          session?.id === directSessionID &&
          typeof session.directory === 'string' &&
          requestedDirectory &&
          !isSameWorkspacePath(session.directory, expectedDirectory)
        ) {
          await this.callbacks.sessionTransferred?.(
            directSessionID,
            session.directory,
            requestedDirectory
          );
          if (!transferRead)
            throw new Error(`Conversation moved to ${session.directory}. Try again.`);
        }
      }
      if (queuedDispatch && promptSessionID) {
        try {
          const completed = await this.callbacks.completeQueuedMessageDispatchClaim(
            promptSessionID!,
            queuedDispatch.itemId,
            queuedDispatch.lease,
            payload.id
          );
          if (!completed) {
            logger.warn('Queued message dispatch claim changed after successful admission');
          }
        } catch (err) {
          logger.warn(
            `Accepted queued message could not be durably removed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
        queuedDispatchActive = false;
      }
      if (sessionCreationScope) {
        const session = asRecord(response);
        if (!isSafePersistedSessionId(session?.id)) {
          throw new Error('Malformed session creation response');
        }
        if (sessionCreationCatalogRoot && typeof session.directory === 'string') {
          this.catalog.rememberAuthorizedSessionDirectory(
            session.id,
            session.directory,
            sessionCreationCatalogRoot
          );
        }
        if (!asRecord(payload.body)?.title && !session.parentID) {
          this.callbacks.sessionTitleFallback.trackUntitledCreation(session.id);
        }
        response = this.catalog.withSessionWorkspaceScope(session, sessionCreationScope);
      }
      if (sessionCreationScope || forkParentSessionID) {
        this.catalog.clearStatusCatalogs();
      }
      if (forkParentSessionID) {
        const session = asRecord(response);
        if (isSafePersistedSessionId(session?.id)) {
          const inheritedScope = this.catalog.getSessionWorkspaceScope(forkParentSessionID);
          response = await this.catalog.persistForkWorkspaceScope(session, inheritedScope);
        }
      }
      if (method === 'GET' && requestPathname === '/mcp') {
        const servers = asRecord(response);
        if (servers)
          this.callbacks.editorMcp?.inventory(
            scopedWorkspaceDirectory ?? endpointWorkspaceDirectory ?? '',
            servers
          );
      }
      let data: unknown;
      try {
        data = paginatedMessages
          ? await this.catalog.formatPaginatedMessagesResponse(
              method,
              payload.path,
              response as OpenCodeResponseMetadata
            )
          : sessionPageLimit !== null
            ? this.catalog.formatPaginatedSessionsResponse(
                response,
                sessionPageLimit,
                constrainedSessionList,
                readOrder
              )
            : await this.catalog.filterApiResponse(
                method,
                payload.path,
                response,
                pendingAttentionReconciliation,
                readOrder
              );
      } finally {
        if (pendingAttentionReconciliation) {
          this.callbacks.sessionState.finishPendingAttentionReconciliation(
            pendingAttentionReconciliation
          );
        }
      }
      this.callbacks.postApiResponse(requestGeneration, {
        id: payload.id,
        data: projectCatalogReply(method, requestPathname, data),
      });
    } catch (err) {
      this.callbacks.postApiResponse(requestGeneration, {
        id: payload.id,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      finishCreation?.();
      stop?.release();
      if (queuedDispatch && queuedDispatchActive) {
        this.callbacks.releaseQueuedMessageDispatchClaim(
          queuedDispatchSessionID!,
          queuedDispatch.itemId,
          queuedDispatch.lease,
          payload.id
        );
      }
      if (payload.cancelKey && this.activeRequests.get(payload.cancelKey) === request) {
        this.activeRequests.delete(payload.cancelKey);
      }
      if (workspaceRequest) this.workspaceRequests.delete(workspaceRequest);
    }
  }
}
