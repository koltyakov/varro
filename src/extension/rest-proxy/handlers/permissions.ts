/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters -- REST payloads are untrusted and validated against endpoint contracts before use. */
/* oxlint-disable anti-slop/no-known-value-widening -- SAFETY: Endpoint assertions follow route-specific runtime validation. */
import type { PermissionApprovalRequest } from '../../../shared/opencode-types';
import {
  mergeLatestPermissionRules,
  splitSessionPermissionRules,
} from '../../../shared/permission-rules';
import { VARRO_API_ENDPOINTS } from '../../../shared/protocol';
import { logger } from '../../logger';
import { asRecord } from '../../sidebar-provider-utils';
import type { OpenCodeConfigService } from '../../opencode-config-service';
import type { ApiRequestPayload, RestProxyCallbacks } from '../types';
import type { SessionCatalog } from '../session-catalog';
import {
  parseDecisionProviderRequest,
  isPermissionAutomationRequest,
  parsePermissionModeRequest,
  parseOpenCodePermissionConfigRequest,
  parseSessionPermissionRulesRequest,
  parseServerMemoryPermissionRequest,
  parseJudgePermissionRequest,
  parseJudgeModelRequest,
} from '../request-parsers';
import type { RouteContext, RouteHandler, RequestScope } from '../request-context';

export class PermissionRequests {
  constructor(
    private readonly callbacks: RestProxyCallbacks,
    private readonly scope: RequestScope,
    private readonly catalog: SessionCatalog,
    private readonly openCodeConfig: OpenCodeConfigService
  ) {}

  assertPermissionAutomationLeaseCurrent(method: string, payload: ApiRequestPayload) {
    const lease = payload.permissionAutomationLease;
    const pathname = new URL(payload.path, 'http://localhost').pathname;
    if (!isPermissionAutomationRequest(method, payload.path)) return;
    if (lease === undefined) {
      if (pathname === VARRO_API_ENDPOINTS.permissionJudge) {
        throw new Error('Permission automation lease is required');
      }
      return;
    }
    const permission = asRecord(asRecord(payload.body)?.permission);
    const replyMatch = pathname.match(/^\/permission\/([^/]+)\/reply$/);
    const request: {
      sessionID?: string;
      permissionID?: string;
      workspaceDirectory?: string;
    } = {};
    if (typeof permission?.sessionID === 'string') request.sessionID = permission.sessionID;
    if (replyMatch && payload.permissionAutomationSessionID) {
      request.sessionID = payload.permissionAutomationSessionID;
    }
    if (replyMatch?.[1]) request.permissionID = decodeURIComponent(replyMatch[1]);
    if (request.sessionID) {
      request.workspaceDirectory = this.catalog.getAuthorizedSession(
        request.sessionID
      )?.catalogRoot;
    }
    if (!this.callbacks.isPermissionAutomationLeaseCurrent(lease, request)) {
      // An ownership handoff is expected; the webview hides this error from chat.
      logger.info(
        `Rejected automatic permission request ${pathname} for session ` +
          `${request.sessionID ?? 'unknown'} (catalog root ${request.workspaceDirectory ?? 'none'}): ` +
          'this view no longer holds the automation lease'
      );
      throw new Error('Permission automation ownership changed');
    }
  }

  parsePermissionAllowRequest(
    endpoint: string,
    method: string,
    path: string,
    body: unknown
  ): PermissionApprovalRequest | null {
    if (method !== 'POST') return null;
    const url = new URL(path, 'http://localhost');
    if (url.pathname !== endpoint) return null;
    const record = asRecord(body);
    const sessionId = typeof record?.sessionId === 'string' ? record.sessionId.trim() : '';
    const permissionId = typeof record?.permissionId === 'string' ? record.permissionId.trim() : '';
    if (!sessionId || !permissionId) throw new Error('Invalid permission scope request');
    if (record?.patterns === undefined) return { sessionId, permissionId };
    if (this.callbacks.server.apiVersion !== 2)
      throw new Error('Custom approval patterns require OpenCode V2');
    if (
      !Array.isArray(record.patterns) ||
      record.patterns.length === 0 ||
      record.patterns.length > 50 ||
      record.patterns.some(
        (pattern) => typeof pattern !== 'string' || !pattern.trim() || pattern.length > 2000
      )
    )
      throw new Error(
        'Approval patterns must contain 1 to 50 non-empty patterns of at most 2000 characters'
      );
    return {
      sessionId,
      permissionId,
      patterns: [...new Set(record.patterns.map((pattern: string) => pattern.trim()))],
    };
  }

  private async persistProjectPermissionAllow(
    request: PermissionApprovalRequest,
    directory: string | undefined,
    signal?: AbortSignal,
    scope: 'project' | 'global' = 'project'
  ) {
    const { permission, patterns } = await this.getPendingPermissionAllowScope(
      request,
      directory,
      signal
    );
    await this.openCodeConfig.allowOpenCodeConfigPermission(permission, patterns, scope);
    return { permission, patterns };
  }

  private async getPendingPermissionAllowScope(
    request: PermissionApprovalRequest,
    directory: string | undefined,
    signal?: AbortSignal
  ) {
    const options = { directory, signal };
    const pending = await this.scope.request('GET', '/permission', undefined, options);
    if (!Array.isArray(pending)) throw new Error('Cannot verify the pending permission request');
    const match = pending
      .map((value) => asRecord(asRecord(value)?.info) ?? asRecord(value))
      .find((value) => {
        const id = value?.id ?? value?.permissionID ?? value?.requestID;
        return id === request.permissionId && value?.sessionID === request.sessionId;
      });
    if (!match) throw new Error('404 permission request not found');

    const permission =
      typeof match.permission === 'string'
        ? match.permission.trim()
        : typeof match.type === 'string'
          ? match.type.trim()
          : '';
    const patterns = Array.isArray(match.always)
      ? [...new Set(match.always.filter((value): value is string => typeof value === 'string'))]
          .map((value) => value.trim())
          .filter(Boolean)
      : [];
    if (!permission || patterns.length === 0) {
      throw new Error('Standing approval scope is unavailable for this request');
    }

    // The action and owning request remain server-authoritative. Only an explicit
    // manual review may replace the suggested standing patterns.
    return { permission, patterns: request.patterns ?? patterns };
  }
  matchSettings({
    payload,
    method,
    requestGeneration,
    explicitWorkspaceDirectory,
  }: RouteContext): RouteHandler | undefined {
    const permissionConfigRequest = parseOpenCodePermissionConfigRequest(
      method,
      payload.path,
      payload.body
    );
    if (permissionConfigRequest)
      return async () => {
        if (permissionConfigRequest.scope === 'global') {
          const data =
            permissionConfigRequest.kind === 'get'
              ? await this.openCodeConfig.readOpenCodeGlobalPermissionConfig()
              : await this.openCodeConfig.updateOpenCodeGlobalPermissionConfig(
                  permissionConfigRequest.rules
                );
          this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
          return;
        }
        const data =
          permissionConfigRequest.kind === 'get'
            ? await this.openCodeConfig.readOpenCodePermissionConfig()
            : await this.openCodeConfig.updateOpenCodePermissionConfig(
                permissionConfigRequest.rules
              );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
      };

    const sessionPermissionRulesRequest = parseSessionPermissionRulesRequest(
      method,
      payload.path,
      payload.body
    );
    if (sessionPermissionRulesRequest)
      return async () => {
        const directory =
          explicitWorkspaceDirectory ?? this.catalog.getCurrentWorkspaceResolutionRoot();
        await this.catalog.assertSessionInWorkspace(
          sessionPermissionRulesRequest.sessionID,
          directory,
          directory
        );
        if (sessionPermissionRulesRequest.kind === 'get') {
          // An unfinished replacement has no rules to show, and saving that view would remove them.
          await this.callbacks.settleSessionRules?.(
            sessionPermissionRulesRequest.sessionID,
            directory ?? undefined
          );
          const session = asRecord(
            await this.scope.request(
              'GET',
              `/session/${encodeURIComponent(sessionPermissionRulesRequest.sessionID)}`,
              undefined,
              { directory: directory ?? undefined }
            )
          );
          const data = mergeLatestPermissionRules(splitSessionPermissionRules(session ?? {}).own);
          this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
          return;
        }
        if (!this.callbacks.updatePermissionRulesForSession) {
          throw new Error('Session permission editing is unavailable');
        }
        const data = await this.callbacks.updatePermissionRulesForSession(
          sessionPermissionRulesRequest.sessionID,
          sessionPermissionRulesRequest.rules,
          directory ?? undefined,
          sessionPermissionRulesRequest.defaultPermission
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
      };

    const serverMemoryRequest = parseServerMemoryPermissionRequest(
      method,
      payload.path,
      payload.body
    );
    if (serverMemoryRequest)
      return async () => {
        const directory =
          explicitWorkspaceDirectory ?? this.catalog.getCurrentWorkspaceResolutionRoot();
        if (serverMemoryRequest.sessionID) {
          await this.catalog.assertSessionInWorkspace(
            serverMemoryRequest.sessionID,
            directory,
            directory
          );
        }
        const data = await this.openCodeConfig.readServerMemoryPermissions(
          serverMemoryRequest.sessionID,
          directory ?? undefined,
          serverMemoryRequest.kind === 'list' ? undefined : serverMemoryRequest
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
      };

    return undefined;
  }
  matchApproval(
    {
      payload,
      method,
      requestGeneration,
      requestPathname,
      explicitWorkspaceDirectory,
      requestSignal,
    }: RouteContext,
    sessionPermissionAllowRequest: PermissionApprovalRequest | null,
    projectPermissionAllowRequest: PermissionApprovalRequest | null,
    globalPermissionAllowRequest: PermissionApprovalRequest | null
  ): RouteHandler | undefined {
    const permissionModeRequest = parsePermissionModeRequest(method, payload.path, payload.body);
    if (permissionModeRequest)
      return async () => {
        const directory =
          explicitWorkspaceDirectory ?? this.catalog.getCurrentWorkspaceResolutionRoot();
        await this.catalog.assertSessionInWorkspace(
          permissionModeRequest.sessionID,
          directory,
          directory
        );
        const data = permissionModeRequest.preconfigured
          ? await this.callbacks.updatePermissionMode(
              permissionModeRequest.sessionID,
              permissionModeRequest.mode,
              directory ?? undefined,
              true
            )
          : permissionModeRequest.defaultPermission
            ? await this.callbacks.updatePermissionMode(
                permissionModeRequest.sessionID,
                permissionModeRequest.mode,
                directory ?? undefined,
                false,
                permissionModeRequest.defaultPermission
              )
            : await this.callbacks.updatePermissionMode(
                permissionModeRequest.sessionID,
                permissionModeRequest.mode,
                directory ?? undefined
              );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
      };

    if (sessionPermissionAllowRequest)
      return async () => {
        const directory =
          explicitWorkspaceDirectory ?? this.catalog.getCurrentWorkspaceResolutionRoot();
        const scope = await this.getPendingPermissionAllowScope(
          sessionPermissionAllowRequest,
          directory ?? undefined,
          requestSignal
        );
        const data = await this.callbacks.allowPermissionForSession(
          sessionPermissionAllowRequest.sessionId,
          scope.permission,
          scope.patterns,
          directory ?? undefined
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
      };

    if (projectPermissionAllowRequest)
      return async () => {
        const directory =
          explicitWorkspaceDirectory ?? this.catalog.getCurrentWorkspaceResolutionRoot();
        const data = await this.persistProjectPermissionAllow(
          projectPermissionAllowRequest,
          directory ?? undefined,
          requestSignal
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
      };

    if (globalPermissionAllowRequest)
      return async () => {
        const directory =
          explicitWorkspaceDirectory ?? this.catalog.getCurrentWorkspaceResolutionRoot();
        const data = await this.persistProjectPermissionAllow(
          globalPermissionAllowRequest,
          directory ?? undefined,
          requestSignal,
          'global'
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
      };

    const judgePermissionRequest = parseJudgePermissionRequest(method, payload.path, payload.body);
    if (judgePermissionRequest)
      return async () => {
        const permission = asRecord(judgePermissionRequest.permission);
        const sessionID = typeof permission?.sessionID === 'string' ? permission.sessionID : '';
        const workspacePath = sessionID
          ? await this.catalog.resolveJudgeWorkspacePath(sessionID)
          : undefined;
        this.assertPermissionAutomationLeaseCurrent(method, payload);
        const data = await this.callbacks.autoApproveJudge.judge(
          judgePermissionRequest,
          workspacePath
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
      };

    if (requestPathname === VARRO_API_ENDPOINTS.decisionProviders)
      return async () => {
        const decisionProviders = this.callbacks.decisionProviders;
        if (!decisionProviders) throw new Error('Decision providers are unavailable');
        const data =
          method === 'GET'
            ? await decisionProviders.status()
            : await decisionProviders.handle(parseDecisionProviderRequest(payload.body));
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
      };

    const judgeModelRequest = parseJudgeModelRequest(method, payload.path);
    if (judgeModelRequest)
      return async () => {
        const data = await this.callbacks.autoApproveJudge.resolveModel(
          judgeModelRequest.model,
          explicitWorkspaceDirectory ?? this.catalog.getCurrentWorkspaceResolutionRoot()
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
      };

    return undefined;
  }
}
