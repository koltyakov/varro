/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters -- REST payloads are untrusted and validated against endpoint contracts before use. */
/* oxlint-disable anti-slop/no-known-value-widening, anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Endpoint assertions follow route-specific runtime validation. */
import * as vscode from 'vscode';
import type { PermissionRule } from '../../shared/opencode-types';
import { parseSessionPromptEndpoint } from '../../shared/opencode-endpoints';
import {
  AUTO_APPROVE_REFERENCE_FEEDBACK_MAX_LENGTH,
  getSessionWorkspaceScopeFromMetadata,
  isSessionHistoryScope,
  isSafePersistedSessionId,
  VARRO_API_ENDPOINTS,
} from '../../shared/protocol';
import type {
  AutoApproveJudgeReference,
  AutoApproveJudgeRequest,
  DecisionProviderRequest,
  PermissionMode,
  SessionWorkspaceScope,
} from '../../shared/protocol';
import { asRecord } from '../sidebar-provider-utils';
import {
  getOpenCodePlansDirectory,
  getPlanFileName,
  normalizePlanMarkdown,
} from '../util/plan-file';
import { FULL_SESSION_LIST_LIMIT } from '../util/session-list';
import { type OpenCodeConfigRequest } from '../opencode-config-service';
import type {
  ApiRequestPayload,
  RecycleBinRequest,
  PermanentDeleteRequest,
  OpenCodePermissionConfigRequest,
  SessionPermissionRulesRequest,
  ServerMemoryPermissionRequest,
  SessionHistoryScopeRequest,
} from './types';

export function parseDirectSessionID(path: string): string | null {
  const pathname = new URL(path, 'http://localhost').pathname;
  if (pathname === '/session/status') return null;
  const match = pathname.match(/^\/(?:varro\/)?session\/([^/]+)(?:\/|$)/);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

export function getExplicitWorkspaceDirectory(path: string): string | null {
  const url = new URL(path, 'http://localhost');
  if (!url.searchParams.has('directory')) return null;
  return url.searchParams.get('directory')?.trim() || null;
}

export function setExplicitWorkspaceDirectory(path: string, workspaceDirectory: string): string {
  const url = new URL(path, 'http://localhost');
  url.searchParams.set('directory', workspaceDirectory);
  return `${url.pathname}${url.search}`;
}

export function parseDecisionProviderRequest(value: unknown): DecisionProviderRequest {
  const body = asRecord(value);
  if (body?.action === 'native') {
    if (typeof body.model !== 'string' || body.model.length > 500)
      throw new Error('Invalid decision model');
    return { action: 'native', model: body.model };
  }
  if (body?.action === 'connect' || body?.action === 'disconnect') return { action: body.action };
  if (body?.action !== 'update') throw new Error('Unsupported decision provider request');
  const request: DecisionProviderRequest = { action: 'update' };
  if (typeof body.autoApprove === 'boolean') request.autoApprove = body.autoApprove;
  return request;
}

function parseApprovedPermissionReferences(value: unknown): AutoApproveJudgeReference[] {
  if (!Array.isArray(value)) return [];
  const references: AutoApproveJudgeReference[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (!record) continue;
    const type = typeof record.type === 'string' ? record.type.trim() : '';
    const title = typeof record.title === 'string' ? record.title.trim() : '';
    const response =
      record.response === 'always'
        ? 'always'
        : record.response === 'once'
          ? 'once'
          : record.response === 'reject'
            ? 'reject'
            : null;
    if (!type || !title || !response) continue;
    const patternValue = record.pattern;
    const pattern = Array.isArray(patternValue)
      ? patternValue.filter((entry): entry is string => typeof entry === 'string')
      : typeof patternValue === 'string'
        ? patternValue
        : undefined;
    const metadata = asRecord(record.metadata);
    const reference: AutoApproveJudgeReference = {
      type,
      title,
      response,
    };
    if (pattern !== undefined) reference.pattern = pattern;
    if (metadata) reference.metadata = metadata;
    // Only the user's own rejection carries feedback; it is bounded before it reaches a reviewer.
    const feedback =
      response === 'reject' && typeof record.feedback === 'string' ? record.feedback.trim() : '';
    if (feedback)
      reference.feedback = feedback.slice(0, AUTO_APPROVE_REFERENCE_FEEDBACK_MAX_LENGTH);
    references.push(reference);
  }
  return references.slice(-20);
}

export function isPermissionAutomationRequest(method: string, path: string): boolean {
  if (method !== 'POST') return false;
  const pathname = new URL(path, 'http://localhost').pathname;
  return (
    pathname === VARRO_API_ENDPOINTS.permissionJudge ||
    /^\/permission\/[^/]+\/reply$/.test(pathname)
  );
}

export function parseAttentionReplyRequestID(method: string, path: string): string | null {
  if (method !== 'POST') return null;
  const match = new URL(path, 'http://localhost').pathname.match(
    /^\/(?:permission\/([^/]+)\/reply|question\/([^/]+)\/(?:reply|reject))$/
  );
  const requestID = match?.[1] ?? match?.[2];
  return requestID ? decodeURIComponent(requestID) : null;
}

export function parseRecycleBinRequest(
  method: string,
  path: string,
  body?: unknown
): RecycleBinRequest | null {
  const url = new URL(path, 'http://localhost');
  if (url.pathname === VARRO_API_ENDPOINTS.sessionTrash) {
    if (method === 'GET') return { kind: 'list' };
    if (method === 'DELETE') {
      const entries = Object.entries(asRecord(asRecord(body)?.deletedAt) ?? {});
      return {
        kind: 'empty',
        deletedAt: new Map(
          entries.filter((entry): entry is [string, number] => typeof entry[1] === 'number')
        ),
      };
    }
    return null;
  }

  const restoreMatch = url.pathname.match(/^\/varro\/session-trash\/([^/]+)\/restore$/);
  if (restoreMatch && method === 'POST') {
    return { kind: 'restore', rootID: decodeURIComponent(restoreMatch[1]!) };
  }

  const deleteMatch = url.pathname.match(/^\/varro\/session-trash\/([^/]+)\/delete$/);
  if (deleteMatch && method === 'DELETE') {
    const deletedAt = asRecord(body)?.deletedAt;
    if (typeof deletedAt !== 'number') throw new Error('Missing recycle bin entry time');
    return { kind: 'delete', rootID: decodeURIComponent(deleteMatch[1]!), deletedAt };
  }

  return null;
}

export function parseSoftDeleteSessionRequest(method: string, path: string) {
  if (method !== 'DELETE') return null;
  const url = new URL(path, 'http://localhost');
  const match = url.pathname.match(/^\/session\/([^/]+)$/);
  return match ? decodeURIComponent(match[1]!) : null;
}

export function parsePromptSessionID(method: string, path: string): string | undefined {
  if (method.toUpperCase() !== 'POST') return undefined;
  return parseSessionPromptEndpoint(path) ?? undefined;
}

export function parseQueuedHistorySessionID(
  method: string,
  payload: ApiRequestPayload
): string | undefined {
  if (method !== 'GET' || !payload.queuedMessageDispatch) return undefined;
  const messageID = asRecord(payload.body)?.messageID;
  if (!isSafePersistedSessionId(messageID)) return undefined;
  const pathname = new URL(payload.path, 'http://localhost').pathname;
  const match = pathname.match(/^\/session\/([^/]+)\/message$/);
  return match?.[1] ? decodeURIComponent(match[1]) : undefined;
}

export function isPaginatedMessagesRequest(method: string, path: string) {
  if (method !== 'GET') return false;
  const url = new URL(path, 'http://localhost');
  return /^\/session\/[^/]+\/message$/.test(url.pathname) && url.searchParams.has('limit');
}

export function parseSessionPageLimit(method: string, path: string) {
  if (method !== 'GET') return null;
  const url = new URL(path, 'http://localhost');
  if (url.pathname !== '/session' || !url.searchParams.has('limit')) return null;
  const limit = Number(url.searchParams.get('limit'));
  return Number.isSafeInteger(limit) && limit > 0 && limit <= FULL_SESSION_LIST_LIMIT
    ? limit
    : null;
}

export function parsePermanentDeleteRequest(
  method: string,
  path: string
): PermanentDeleteRequest | null {
  if (method !== 'DELETE') return null;
  const url = new URL(path, 'http://localhost');
  const match = url.pathname.match(/^\/varro\/session\/([^/]+)\/delete$/);
  if (!match) return null;
  return { sessionID: decodeURIComponent(match[1]!) };
}

export function parseSessionDiffSummaryRequest(method: string, path: string) {
  if (method !== 'GET') return null;
  const url = new URL(path, 'http://localhost');
  const prefix = `${VARRO_API_ENDPOINTS.session}/`;
  if (!url.pathname.startsWith(prefix)) return null;
  const match = url.pathname.slice(prefix.length).match(/^([^/]+)\/diff-summary$/);
  if (!match?.[1]) return null;
  if (
    Array.from(url.searchParams.keys()).some((key) => key !== 'revision' && key !== 'directory')
  ) {
    return null;
  }
  const sessionID = decodeURIComponent(match[1]);
  const revision = url.searchParams.get('revision')?.trim();
  return {
    sessionID,
    cacheKey: revision ? `${sessionID}:${revision}` : null,
  };
}

export function parseSessionReadAction(
  method: string,
  path: string,
  action: 'followup-usage' | 'step-files'
) {
  if (method !== 'GET') return null;
  const url = new URL(path, 'http://localhost');
  const prefix = `${VARRO_API_ENDPOINTS.session}/`;
  if (!url.pathname.startsWith(prefix)) return null;
  const [id, requested, ...rest] = url.pathname.slice(prefix.length).split('/');
  if (!id || requested !== action || rest.length > 0) return null;
  if (Array.from(url.searchParams.keys()).some((key) => key !== 'directory')) return null;
  return decodeURIComponent(id);
}

export function parsePinRequest(method: string, path: string, body: unknown) {
  if (method !== 'POST') return null;
  const url = new URL(path, 'http://localhost');
  const match = url.pathname.match(/^\/varro\/session\/([^/]+)\/pin$/);
  if (!match) return null;
  const record = asRecord(body);
  if (typeof record?.pinned !== 'boolean') throw new Error('Invalid pin request');
  return { sessionID: decodeURIComponent(match[1]!), pinned: record.pinned };
}

export function parseTodoRequest(method: string, path: string, body: unknown) {
  if (method !== 'POST') return null;
  const url = new URL(path, 'http://localhost');
  const match = url.pathname.match(/^\/varro\/session\/([^/]+)\/todo$/);
  if (!match) return null;
  const record = asRecord(body);
  if (typeof record?.todo !== 'boolean') throw new Error('Invalid todo request');
  return { sessionID: decodeURIComponent(match[1]!), todo: record.todo };
}

/** `unsent` reserves the next retry after one that could not be submitted. */
export function parseRetryRequest(method: string, path: string, body: unknown) {
  if (method !== 'POST') return null;
  const url = new URL(path, 'http://localhost');
  const match = url.pathname.match(/^\/varro\/session\/([^/]+)\/retry$/);
  if (!match) return null;
  const { claim, failed, unsent } = asRecord(body) ?? {};
  if (
    (failed !== undefined && !isSafePersistedSessionId(failed)) ||
    (claim !== undefined) !== (failed !== undefined) ||
    (claim !== undefined && !isSafePersistedSessionId(claim)) ||
    (unsent !== undefined && !isSafePersistedSessionId(unsent)) ||
    (claim && unsent)
  )
    throw new Error('Invalid retry request');
  return { sessionID: decodeURIComponent(match[1]!), claim, failed, unsent };
}

/** Whether a person asked for this Stop, rather than Varro on the way to another prompt. */
export function isHoldingStop(body: unknown): boolean {
  return asRecord(body)?.hold === true;
}

export function parseReorderPinRequest(method: string, path: string, body: unknown) {
  if (method !== 'POST') return null;
  const url = new URL(path, 'http://localhost');
  const match = url.pathname.match(/^\/varro\/session\/([^/]+)\/reorder-pin$/);
  if (!match) return null;
  const targetSessionID = asRecord(body)?.targetSessionID;
  const targetDirectory = asRecord(body)?.targetDirectory;
  if (typeof targetSessionID !== 'string' || !targetSessionID) {
    throw new Error('Invalid pinned session reorder request');
  }
  if (targetDirectory !== undefined && (typeof targetDirectory !== 'string' || !targetDirectory)) {
    throw new Error('Invalid pinned session reorder request');
  }
  return {
    sourceSessionID: decodeURIComponent(match[1]!),
    targetSessionID,
    targetDirectory,
  };
}

export function parseSessionActivationRequest(method: string, path: string, body: unknown) {
  if (method !== 'POST') return null;
  const url = new URL(path, 'http://localhost');
  const prefix = `${VARRO_API_ENDPOINTS.session}/`;
  if (!url.pathname.startsWith(prefix)) return null;
  const match = url.pathname.slice(prefix.length).match(/^([^/]+)\/activate$/);
  if (!match?.[1]) return null;
  const directory = asRecord(body)?.directory;
  if (typeof directory !== 'string' || !directory.trim()) {
    throw new Error('Session directory is required');
  }
  return { sessionID: decodeURIComponent(match[1]), directory };
}

export function parsePermissionModeRequest(
  method: string,
  path: string,
  body: unknown
): {
  sessionID: string;
  mode: PermissionMode;
  preconfigured: boolean;
  defaultPermission?: PermissionRule[];
} | null {
  if (method !== 'POST') return null;
  const url = new URL(path, 'http://localhost');
  const match = url.pathname.match(/^\/varro\/session\/([^/]+)\/permission-mode$/);
  if (!match) return null;
  const record = asRecord(body);
  const mode = record?.mode;
  if (mode !== 'default' && mode !== 'auto' && mode !== 'full') {
    throw new Error('Invalid permission mode request');
  }
  const preconfigured = record?.preconfigured;
  if (preconfigured !== undefined && typeof preconfigured !== 'boolean') {
    throw new Error('Invalid permission mode request');
  }
  const defaultPermission = record?.defaultPermission;
  if (
    defaultPermission !== undefined &&
    (mode !== 'default' ||
      !Array.isArray(defaultPermission) ||
      defaultPermission.some(
        (rule) =>
          typeof asRecord(rule)?.permission !== 'string' ||
          typeof asRecord(rule)?.pattern !== 'string' ||
          !['allow', 'ask', 'deny'].includes(String(asRecord(rule)?.action))
      ))
  ) {
    throw new Error('Invalid permission mode request');
  }
  const request: {
    sessionID: string;
    mode: PermissionMode;
    preconfigured: boolean;
    defaultPermission?: PermissionRule[];
  } = {
    sessionID: decodeURIComponent(match[1]!),
    mode,
    preconfigured: preconfigured === true,
  };
  if (defaultPermission) request.defaultPermission = defaultPermission as PermissionRule[];
  return request;
}

export function isSessionListRequest(method: string, path: string) {
  return method === 'GET' && new URL(path, 'http://localhost').pathname === '/session';
}

export function isConstrainedSessionListRequest(method: string, path: string) {
  if (!isSessionListRequest(method, path)) return false;
  const params = new URL(path, 'http://localhost').searchParams;
  return (
    params.has('search') ||
    params.has('roots') ||
    params.has('archivedOnly') ||
    params.has('directory')
  );
}

export function parseSessionCreationScope(
  method: string,
  path: string,
  body: unknown
): SessionWorkspaceScope | null {
  if (method !== 'POST' || new URL(path, 'http://localhost').pathname !== '/session') return null;
  return getSessionWorkspaceScopeFromMetadata(asRecord(body)?.metadata) ?? 'folder';
}

export function parseForkParentSessionID(method: string, path: string): string | null {
  if (method !== 'POST') return null;
  const match = new URL(path, 'http://localhost').pathname.match(/^\/session\/([^/]+)\/fork$/);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

export function buildScopedSessionPath(sessionID: string, directory?: string) {
  const path = `/session/${encodeURIComponent(sessionID)}`;
  return directory ? `${path}?directory=${encodeURIComponent(directory)}` : path;
}

export function parseProviderLimitRequest(method: string, path: string) {
  if (method !== 'GET') return null;

  const url = new URL(path, 'http://localhost');
  if (url.pathname !== VARRO_API_ENDPOINTS.providerLimit) return null;

  const providerID = url.searchParams.get('providerID')?.trim();
  if (!providerID) return null;

  return {
    providerID,
    modelID: url.searchParams.get('modelID')?.trim() || null,
  };
}

export function parseWorkspaceFileRequest(method: string, path: string) {
  if (method !== 'GET') return null;

  const url = new URL(path, 'http://localhost');
  if (url.pathname !== VARRO_API_ENDPOINTS.workspaceFile) return null;

  const filePath = url.searchParams.get('path')?.trim();
  if (!filePath) {
    throw new Error('Workspace file path is required');
  }

  return { path: filePath };
}

export function isWorkspaceFilePickRequest(method: string, path: string) {
  return method === 'GET' && path === VARRO_API_ENDPOINTS.workspaceFilePick;
}

export function parseWorkspaceResolveRequest(method: string, path: string) {
  if (method !== 'GET') return null;

  const url = new URL(path, 'http://localhost');
  if (url.pathname !== VARRO_API_ENDPOINTS.workspacePathResolve) return null;

  const filePath = url.searchParams.get('path')?.trim();
  if (!filePath) {
    throw new Error('Workspace path is required');
  }

  return { path: filePath };
}

export function parseSessionHistoryScopeRequest(
  method: string,
  path: string,
  body: unknown
): SessionHistoryScopeRequest | null {
  const url = new URL(path, 'http://localhost');
  if (url.pathname !== VARRO_API_ENDPOINTS.sessionHistoryScope) return null;
  if (method !== 'GET' && method !== 'POST') return null;
  const directory = url.searchParams.get('directory')?.trim();
  if (!directory) throw new Error('Session history scope requires a workspace directory');
  if (method === 'GET')
    return {
      directory,
      options: url.searchParams.get('options') === 'true',
      older: url.searchParams.get('older') === 'true',
    };
  const scope = asRecord(body)?.scope;
  if (!isSessionHistoryScope(scope)) throw new Error('Invalid session history scope');
  return { directory, scope };
}

export function parsePlanOpenRequest(method: string, path: string, body: unknown) {
  if (method !== 'POST' || path !== VARRO_API_ENDPOINTS.planOpen) return null;

  const payload = asRecord(body);
  const content = typeof payload?.content === 'string' ? payload.content : '';
  if (!content.trim()) {
    throw new Error('Plan content is empty');
  }
  if (content.length > 1_000_000) {
    throw new Error('Plan content is too large to save');
  }

  return { content };
}

export function parseOpenCodeConfigRequest(
  method: string,
  path: string,
  body: unknown
): OpenCodeConfigRequest | null {
  if (method === 'GET' && path === VARRO_API_ENDPOINTS.openCodeConfig) {
    return { kind: 'get' };
  }

  if (method !== 'POST' || path !== VARRO_API_ENDPOINTS.openCodeConfigModelRouting) return null;

  const payload = asRecord(body);
  const target = typeof payload?.target === 'string' ? payload.target : null;
  const providerID = typeof payload?.providerID === 'string' ? payload.providerID.trim() : '';
  const modelID = typeof payload?.modelID === 'string' ? payload.modelID.trim() : '';
  const unset = payload?.unset === true;

  if (!target || !providerID || !modelID) {
    throw new Error('Invalid model routing update');
  }

  if (target === 'small_model') {
    return { kind: 'update', target, providerID, modelID, unset };
  }

  if (
    target === 'commit_message' ||
    target === 'review' ||
    target === 'auto_approve' ||
    target === 'prompt_completion' ||
    target === 'followups'
  ) {
    return { kind: 'update', target, providerID, modelID, unset };
  }

  if (target === 'agent') {
    const agentName = typeof payload?.agentName === 'string' ? payload.agentName.trim() : '';
    if (!agentName) {
      throw new Error('Agent name is required');
    }
    return { kind: 'update', target, agentName, providerID, modelID, unset };
  }

  throw new Error('Unsupported model routing target');
}

export function parseOpenCodePermissionConfigRequest(
  method: string,
  path: string,
  body: unknown
): OpenCodePermissionConfigRequest | null {
  const scope =
    path === VARRO_API_ENDPOINTS.openCodeConfigPermissions
      ? 'project'
      : path === VARRO_API_ENDPOINTS.openCodeGlobalPermissions
        ? 'global'
        : null;
  if (!scope) return null;
  if (method === 'GET') return { kind: 'get', scope };
  if (method !== 'POST') return null;

  return { kind: 'update', rules: parsePermissionRules(asRecord(body)?.rules), scope };
}

export function parseSessionPermissionRulesRequest(
  method: string,
  path: string,
  body: unknown
): SessionPermissionRulesRequest | null {
  const url = new URL(path, 'http://localhost');
  if (url.pathname !== VARRO_API_ENDPOINTS.permissionSessionRules) return null;
  if (method === 'GET') {
    const sessionID = url.searchParams.get('sessionId')?.trim() ?? '';
    if (!sessionID) throw new Error('Session ID is required');
    return { kind: 'get', sessionID };
  }
  if (method !== 'POST') return null;
  const record = asRecord(body);
  const sessionID = typeof record?.sessionId === 'string' ? record.sessionId.trim() : '';
  if (!sessionID) throw new Error('Session ID is required');
  const request: Extract<SessionPermissionRulesRequest, { kind: 'update' }> = {
    kind: 'update',
    sessionID,
    rules: parsePermissionRules(record?.rules, true),
  };
  if (record?.defaultPermission !== undefined)
    request.defaultPermission = parsePermissionRules(record.defaultPermission, true);
  return request;
}

export function parseServerMemoryPermissionRequest(
  method: string,
  path: string,
  body: unknown
): ServerMemoryPermissionRequest | null {
  const url = new URL(path, 'http://localhost');
  if (url.pathname !== VARRO_API_ENDPOINTS.permissionServerMemory) return null;
  if (method === 'GET') {
    const sessionID = url.searchParams.get('sessionId')?.trim() ?? '';
    return sessionID ? { kind: 'list', sessionID } : { kind: 'list' };
  }
  if (method !== 'DELETE' && method !== 'PATCH') return null;
  const record = asRecord(body);
  const sessionID = typeof record?.sessionId === 'string' ? record.sessionId.trim() : '';
  const id = typeof record?.id === 'string' ? record.id.trim() : '';
  if (!id) throw new Error('Saved permission ID is required');
  if (method === 'PATCH') {
    const permission = record?.permission;
    const pattern = record?.pattern;
    if (
      typeof permission !== 'string' ||
      !permission.trim() ||
      permission.length > 200 ||
      typeof pattern !== 'string' ||
      !pattern.trim() ||
      pattern.length > 2000
    )
      throw new Error('Every saved rule needs a permission name and pattern');
    return { kind: 'update', sessionID: sessionID || undefined, id, permission, pattern };
  }
  return sessionID ? { kind: 'remove', sessionID, id } : { kind: 'remove', id };
}

function parsePermissionRules(values: unknown, allowOverrides = false): PermissionRule[] {
  if (!Array.isArray(values) || values.length > 500) {
    throw new Error('Invalid permission configuration');
  }
  const rules: PermissionRule[] = [];
  const keys = new Set<string>();
  for (const value of values) {
    const record = asRecord(value);
    const permission = typeof record?.permission === 'string' ? record.permission.trim() : '';
    const pattern = typeof record?.pattern === 'string' ? record.pattern.trim() : '';
    const action = record?.action;
    if (
      !permission ||
      permission.length > 200 ||
      !pattern ||
      pattern.length > 2_000 ||
      (action !== 'allow' && action !== 'ask' && action !== 'deny')
    ) {
      throw new Error('Invalid permission rule');
    }
    const key = `${permission}\0${pattern}`;
    if (!allowOverrides && keys.has(key)) {
      throw new Error(`Duplicate permission rule: ${permission} / ${pattern}`);
    }
    keys.add(key);
    rules.push({ permission, pattern, action });
  }
  return rules;
}

export function parseJudgePermissionRequest(
  method: string,
  path: string,
  body: unknown
): AutoApproveJudgeRequest | null {
  if (method !== 'POST' || path !== VARRO_API_ENDPOINTS.permissionJudge) return null;
  const payload = asRecord(body);
  const permission = asRecord(payload?.permission);
  if (!permission) throw new Error('Permission context is required');

  const rawModel = asRecord(payload?.model);
  const providerID = typeof rawModel?.providerID === 'string' ? rawModel.providerID.trim() : '';
  const modelID = typeof rawModel?.modelID === 'string' ? rawModel.modelID.trim() : '';
  const variant = typeof rawModel?.variant === 'string' ? rawModel.variant.trim() : '';
  const request: AutoApproveJudgeRequest = {
    permission,
    approvedReferences: parseApprovedPermissionReferences(payload?.approvedReferences),
  };
  if (payload?.editorOnly === true) request.editorOnly = true;
  if (providerID && modelID) {
    const model: AutoApproveJudgeRequest['model'] = { providerID, modelID };
    if (variant) model.variant = variant;
    request.model = model;
  }
  return request;
}

export function parseJudgeModelRequest(method: string, path: string) {
  if (method !== 'GET') return null;
  const url = new URL(path, 'http://localhost');
  if (url.pathname !== VARRO_API_ENDPOINTS.permissionJudgeModel) return null;

  const providerID = url.searchParams.get('providerID')?.trim() || '';
  const modelID = url.searchParams.get('modelID')?.trim() || '';
  const variant = url.searchParams.get('variant')?.trim() || '';
  let model: AutoApproveJudgeRequest['model'];
  if (providerID && modelID) {
    model = { providerID, modelID };
    if (variant) model.variant = variant;
  }
  return { model };
}

export function parseRenameIfUntitledRequest(method: string, path: string) {
  if (method !== 'POST') return null;
  const match = new URL(path, 'http://localhost').pathname.match(
    /^\/varro\/session\/([^/?#]+)\/rename-if-untitled$/
  );
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

export async function openPlanDocument(content: string) {
  const normalized = normalizePlanMarkdown(content);
  if (!normalized) {
    throw new Error('Plan content is empty');
  }

  const plansDir = getOpenCodePlansDirectory();
  const filename = getPlanFileName(normalized);
  const directoryUri = vscode.Uri.file(plansDir);
  const fileUri = vscode.Uri.file(`${plansDir}/${filename}`);

  await vscode.workspace.fs.createDirectory(directoryUri);

  try {
    await vscode.workspace.fs.stat(fileUri);
  } catch {
    await vscode.workspace.fs.writeFile(fileUri, new TextEncoder().encode(`${normalized}\n`));
  }

  await vscode.commands.executeCommand(
    'vscode.openWith',
    fileUri,
    'vscode.markdown.preview.editor'
  );
  return { path: fileUri.fsPath };
}
