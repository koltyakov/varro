import { apiCall, onMessage, postMessage } from './bridge';
import { parseSessionGoal } from '../../shared/session-goal';
import type { SessionGoal } from '../../shared/session-goal';
import type { ContextSnapshot } from '../../shared/context-inspector';
import type { FollowupAction, FollowupSuggestionSet, FollowupSource } from '../../shared/followups';
import { FOLLOWUP_REQUEST_TIMEOUT_MS } from '../../shared/followups';
import type {
  PermissionApprovalRequest,
  ProviderAuthAuthorization,
  ProviderAuthMethodsByProvider,
  WorkspaceStatusEntry,
} from '../../shared/opencode-types';
import type {
  QuestionAnswer,
  AutoApproveJudgeRequest,
  AutoApproveJudgeResponse,
  ChatModelSelection,
  DecisionProviderRequest,
  DecisionProviderStatus,
  DroppedFile,
  LspStatus,
  McpDefaults,
  McpStatus,
  ModelPricing,
  PendingAttentionSnapshot,
  PermissionMode,
  ProviderLimitStatus,
  RecycleBinEntry,
  ServerEvent,
  ServerEventName,
  SessionDiffSummary,
  SessionFollowupUsage,
  SessionStepFiles,
  SessionLocation,
  SessionLookup,
  SessionHistoryOptions,
  SessionHistoryScope,
  SessionHistorySelection,
  SessionTitleFallbackResponse,
  WorkspaceStatusEventSummary,
  WorkspaceFilePick,
  WorkspaceProblemsSnapshot,
  OpenCodePermissionConfig,
  OpenCodeGlobalPermissionConfig,
  OpenCodeServerMemoryPermissions,
  RetryReservation,
} from '../../shared/protocol';
import {
  parseBackgroundProcess,
  parseBackgroundProcessOutput,
} from '../../shared/background-process';
import type { BackgroundProcess, BackgroundProcessOutput } from '../../shared/background-process';
import type {
  PromptCompletionAvailability,
  PromptCompletionRequest,
  PromptCompletionTestResult,
} from '../../shared/prompt-completion';
import {
  POLISH_REQUEST_TIMEOUT_MS,
  type DictationPolishRequest,
} from '../../shared/dictation-polish';
import {
  SHELL_TITLE_REQUEST_TIMEOUT_MS,
  type ShellTitleRequest,
  type ShellTitleResult,
} from '../../shared/shell-title';
import { validateFileDiffs } from './validate-diffs';
import type {
  Session,
  MessageEntry,
  SessionStatus,
  Agent,
  Command,
  OpenCodeModelRouting,
  Provider,
  FileDiff,
  RepoFileStatus,
  QuestionRequest,
  PermissionRule,
  Permission,
  Todo,
} from '../types';
import {
  buildVarroSessionEndpoint,
  isSessionHistoryScope,
  VARRO_API_ENDPOINTS,
} from '../../shared/protocol';
import { parseHealthResponse, type HealthResponse } from '../../shared/health';
import { normalizeRecycleBinEntries } from '../../shared/recycle-bin';
import { asRecord, type UnknownRecord } from '../../shared/type-utils';
import type { McpConfigScope } from '../../shared/mcp-config';
import { applySessionShareOverride } from './session-share-overrides';
import { CURRENT_OPENCODE_ENDPOINTS } from '../../shared/opencode-endpoints';
import { STARTUP_DEFAULT_MODEL_TIMEOUT_MS, withStartupDeadline } from '../../shared/startup';
import type { StartupAddonFailure } from '../../shared/startup';
import { isBoolean, isNumber, isString, isObject } from './runtime-values';
import type {
  ChildTaskControls,
  ChildInterruptResult,
  BackgroundHandoffResult,
} from '../../shared/child-task-controls';

export type SessionMessagePage = MessageEntry[] & { nextCursor?: string };
export type SessionListPage = {
  items: Session[];
  hasMore: boolean;
  continuation?: number;
  incomplete?: boolean;
  unavailableDirectories?: string[];
  /** Leaves out the worktree chats of the saved history mode, which could not be read. */
  folderOnly?: true;
};
export type McpAuthStart = { authorizationUrl: string; oauthState: string; paste?: true };
export type SessionPromptBody = {
  messageID?: string;
  parts: Array<{
    type: string;
    text?: string;
    mime?: string;
    filename?: string;
    url?: string;
  }>;
  model?: { providerID: string; modelID: string };
  agent?: string;
  noReply?: boolean;
  delivery?: 'steer' | 'queue';
  variant?: string;
  queuedMessageDispatch?: { itemId: string; lease: number };
};

// The request stays open while the user reads a native confirmation. Never replay a deletion.
const HOST_CONFIRMATION_OPTIONS = { timeoutMs: 315_000, retries: 0, reportSlow: false } as const;

export const client = {
  async health(): Promise<HealthResponse> {
    const response = parseHealthResponse(await apiCall('GET', CURRENT_OPENCODE_ENDPOINTS.health));
    if (!response) throw malformedResponse(CURRENT_OPENCODE_ENDPOINTS.health, 'a health response');
    return response;
  },

  session: {
    contextUsage(id: string, directory: string | undefined, signal: AbortSignal) {
      return apiCall<ContextSnapshot>(
        'GET',
        withDirectory(`/session/${encodeURIComponent(id)}/context-usage`, directory),
        undefined,
        { signal }
      );
    },
    inspectContext(id: string, directory?: string) {
      return apiCall<boolean>(
        'POST',
        withDirectory(`/session/${encodeURIComponent(id)}/context-inspector`, directory)
      );
    },
    async goal(
      id: string,
      options?: { directory?: string; signal?: AbortSignal }
    ): Promise<SessionGoal | null> {
      const path = withDirectory(`/session/${encodeURIComponent(id)}/goal`, options?.directory);
      const response = await apiCall('GET', path, undefined, { signal: options?.signal });
      if (response === null) return null;
      const goal = parseSessionGoal(response);
      if (!goal) throw malformedResponse(path, 'a session goal');
      return goal;
    },
    async childTaskControls(
      id: string,
      directory?: string,
      signal?: AbortSignal
    ): Promise<ChildTaskControls> {
      const path = withDirectory(
        `/session/${encodeURIComponent(id)}/child-task-controls`,
        directory
      );
      const result = requireRecord(await apiCall('GET', path, undefined, { signal }), path);
      if (
        !(result.parentID === null || isString(result.parentID)) ||
        !isBoolean(result.stopChild) ||
        !isBoolean(result.backgroundEligible)
      )
        throw malformedResponse(path, 'child task controls');
      return {
        parentID: result.parentID,
        stopChild: result.stopChild,
        backgroundEligible: result.backgroundEligible,
      };
    },
    async interruptChild(id: string, directory?: string): Promise<ChildInterruptResult> {
      const path = withDirectory(`/session/${encodeURIComponent(id)}/interrupt-child`, directory);
      const result = requireRecord(
        await apiCall('POST', path, undefined, { signal: AbortSignal.timeout(15_000) }),
        path
      );
      if (!isBoolean(result.interrupted))
        throw malformedResponse(path, 'child interruption acknowledgement');
      return { interrupted: result.interrupted };
    },
    async backgroundParent(id: string, directory?: string): Promise<BackgroundHandoffResult> {
      const path = withDirectory(`/session/${encodeURIComponent(id)}/background-parent`, directory);
      const result = requireRecord(
        await apiCall('POST', path, undefined, { signal: AbortSignal.timeout(15_000) }),
        path
      );
      if (!isBoolean(result.backgrounded))
        throw malformedResponse(path, 'background handoff acknowledgement');
      return { backgrounded: result.backgrounded };
    },
    async setBackgroundProcessService(
      id: string,
      processID: string,
      service: boolean,
      options?: { directory?: string; signal?: AbortSignal }
    ): Promise<boolean> {
      return apiCall(
        'PATCH',
        withDirectory(
          `/session/${encodeURIComponent(id)}/background-process/${encodeURIComponent(processID)}`,
          options?.directory
        ),
        { service },
        { signal: options?.signal }
      );
    },
    async stopBackgroundProcess(
      id: string,
      processID: string,
      options?: { directory?: string; signal?: AbortSignal }
    ): Promise<boolean> {
      return apiCall(
        'DELETE',
        withDirectory(
          `/session/${encodeURIComponent(id)}/background-process/${encodeURIComponent(processID)}`,
          options?.directory
        ),
        undefined,
        { signal: options?.signal }
      );
    },
    async backgroundProcesses(
      id: string,
      options?: { directory?: string; signal?: AbortSignal }
    ): Promise<BackgroundProcess[]> {
      const path = withDirectory(
        `/session/${encodeURIComponent(id)}/background-process`,
        options?.directory
      );
      const response = await apiCall('GET', path, undefined, { signal: options?.signal });
      if (!Array.isArray(response)) throw malformedResponse(path, 'a background process list');
      const processes = response.map(parseBackgroundProcess);
      if (processes.some((process) => process === null))
        throw malformedResponse(path, 'background process details');
      return processes.filter((process): process is BackgroundProcess => process !== null);
    },
    async backgroundProcessOutput(
      id: string,
      processID: string,
      options?: { directory?: string; cursor?: number; signal?: AbortSignal }
    ): Promise<BackgroundProcessOutput> {
      let path = withDirectory(
        `/session/${encodeURIComponent(id)}/background-process/${encodeURIComponent(processID)}/output`,
        options?.directory
      );
      if (options?.cursor !== undefined)
        path += `${path.includes('?') ? '&' : '?'}cursor=${options.cursor}`;
      const output = parseBackgroundProcessOutput(
        await apiCall('GET', path, undefined, { signal: options?.signal })
      );
      if (!output) throw malformedResponse(path, 'background process output');
      return output;
    },
    async list(options?: {
      limit?: number;
      search?: string;
      continuation?: number;
      roots?: boolean;
      archivedOnly?: boolean;
      directory?: string;
      signal?: AbortSignal;
    }): Promise<Session[] | SessionListPage> {
      const params = new URLSearchParams();
      if (options?.limit) params.set('limit', String(options.limit));
      if (options?.search) params.set('search', options.search);
      if (options?.roots) params.set('roots', 'true');
      if (options?.archivedOnly) params.set('archivedOnly', 'true');
      if (options?.directory) params.set('directory', options.directory);
      if (options?.continuation !== undefined)
        params.set('continuation', String(options.continuation));
      const query = params.size > 0 ? `?${params.toString()}` : '';
      const path = `/session${query}`;
      const response = options?.signal
        ? await apiCall('GET', path, undefined, { signal: options.signal })
        : await apiCall('GET', path);
      if (!options?.limit) {
        return requireArray<Session>(response, path).map(applySessionShareOverride);
      }
      const page = requireRecord(response, path);
      if (!isBoolean(page.hasMore)) {
        throw malformedResponse(path, 'a session page with a boolean hasMore value');
      }
      if (page.incomplete !== undefined && !isBoolean(page.incomplete)) {
        throw malformedResponse(path, 'a session page with a boolean incomplete value');
      }
      if (
        page.unavailableDirectories !== undefined &&
        (!Array.isArray(page.unavailableDirectories) ||
          !page.unavailableDirectories.every(isString))
      ) {
        throw malformedResponse(path, 'a session page with string unavailableDirectories');
      }
      const result: SessionListPage = {
        items: requireArray<Session>(page.items, path).map(applySessionShareOverride),
        hasMore: page.hasMore,
      };
      if (page.continuation !== undefined) {
        if (
          !isNumber(page.continuation) ||
          !Number.isSafeInteger(page.continuation) ||
          page.continuation <= 0 ||
          options.search !== '*' ||
          !options.directory
        )
          throw malformedResponse(path, 'a scoped search continuation');
        result.continuation = page.continuation;
      }
      if (page.incomplete === true) result.incomplete = true;
      if (page.folderOnly === true) result.folderOnly = true;
      if (Array.isArray(page.unavailableDirectories)) {
        result.unavailableDirectories = page.unavailableDirectories;
      }
      return result;
    },
    async get(id: string, options?: { directory?: string }): Promise<Session> {
      return apiCall<Session>(
        'GET',
        withDirectory(`/session/${encodeURIComponent(id)}`, options?.directory)
      ).then(applySessionShareOverride);
    },
    async activate(
      id: string,
      directory: string,
      options?: { signal?: AbortSignal }
    ): Promise<Session> {
      return apiCall<Session>(
        'POST',
        buildVarroSessionEndpoint(id, 'activate'),
        { directory },
        { signal: options?.signal }
      ).then(applySessionShareOverride);
    },
    async create(
      body?: {
        title?: string;
        permission?: PermissionRule[];
        parentID?: string;
        metadata?: UnknownRecord;
      },
      options?: { directory?: string }
    ): Promise<Session> {
      return apiCall<Session>('POST', withDirectory('/session', options?.directory), body || {});
    },
    async update(
      id: string,
      body: {
        title?: string;
        permission?: PermissionRule[];
        metadata?: UnknownRecord;
        time?: { archived?: number | null };
      },
      options?: { directory?: string }
    ): Promise<Session> {
      return apiCall(
        'PATCH',
        withDirectory(`/session/${encodeURIComponent(id)}`, options?.directory),
        body
      );
    },
    async fork(id: string, messageID?: string, options?: { directory?: string }): Promise<Session> {
      return apiCall(
        'POST',
        withDirectory(`/session/${encodeURIComponent(id)}/fork`, options?.directory),
        messageID ? { messageID } : undefined
      );
    },
    async delete(id: string, options?: { directory?: string }): Promise<boolean> {
      return apiCall(
        'DELETE',
        withDirectory(`/session/${encodeURIComponent(id)}`, options?.directory)
      );
    },
    /** `hold` is for a Stop by a person: queued prompts and automatic retries then wait too. */
    async abort(id: string, options?: { directory?: string; hold?: boolean }): Promise<boolean> {
      return apiCall(
        'POST',
        withDirectory(`/session/${encodeURIComponent(id)}/abort`, options?.directory),
        options?.hold ? { hold: true } : undefined,
        { retries: 0 }
      );
    },
    async resumeSteering(id: string, options?: { directory?: string }): Promise<boolean> {
      return apiCall(
        'POST',
        withDirectory(`/session/${encodeURIComponent(id)}/resume-steering`, options?.directory)
      );
    },
    async share(id: string, options?: { directory?: string }): Promise<Session> {
      return apiCall(
        'POST',
        withDirectory(`/session/${encodeURIComponent(id)}/share`, options?.directory)
      );
    },
    async unshare(id: string, options?: { directory?: string }): Promise<Session> {
      return apiCall(
        'DELETE',
        withDirectory(`/session/${encodeURIComponent(id)}/share`, options?.directory)
      );
    },
    async init(
      id: string,
      body: { messageID: string; providerID: string; modelID: string },
      options?: { directory?: string }
    ): Promise<boolean> {
      return apiCall(
        'POST',
        withDirectory(`/session/${encodeURIComponent(id)}/init`, options?.directory),
        body
      );
    },
    async diff(
      id: string,
      messageID?: string,
      options?: { directory?: string }
    ): Promise<FileDiff[]> {
      const params = new URLSearchParams();
      if (messageID) params.set('messageID', messageID);
      const query = params.size > 0 ? `?${params.toString()}` : '';
      return apiCall(
        'GET',
        withDirectory(`/session/${encodeURIComponent(id)}/diff${query}`, options?.directory)
      ).then(validateFileDiffs);
    },
    async status(options?: {
      fresh?: boolean;
      signal?: AbortSignal;
    }): Promise<Record<string, SessionStatus>> {
      if (options?.fresh || options?.signal) {
        const path = '/session/status';
        // SAFETY: The status route returns a record; individual event/status consumers validate its discriminants.
        return requireRecord(
          await apiCall('GET', path, undefined, { signal: options.signal }),
          path
        ) as Record<string, SessionStatus>;
      }
      return getSharedSessionStatus();
    },
    async messages(
      id: string,
      options?: { limit?: number; before?: string; directory?: string; signal?: AbortSignal }
    ): Promise<SessionMessagePage> {
      const params = new URLSearchParams();
      if (options?.limit) params.set('limit', String(options.limit));
      if (options?.before) params.set('before', options.before);
      if (options?.directory) params.set('directory', options.directory);
      const query = params.size > 0 ? `?${params.toString()}` : '';
      const path = `/session/${encodeURIComponent(id)}/message${query}`;
      const response = options?.signal
        ? await apiCall('GET', path, undefined, { signal: options.signal })
        : await apiCall('GET', path);
      if (Array.isArray(response)) {
        // SAFETY: The message endpoint's array form is the legacy SessionMessagePage wire format.
        return response as SessionMessagePage;
      }
      const page = requireRecord(response, path);
      // SAFETY: The surrounding shape or discriminator check establishes the SessionMessagePage contract used below.
      const items = requireArray<MessageEntry>(page.items, path) as SessionMessagePage;
      if (page.nextCursor !== undefined && !isString(page.nextCursor)) {
        throw malformedResponse(path, 'a message page with a string cursor');
      }
      if (page.nextCursor) items.nextCursor = page.nextCursor;
      return items;
    },
    async deleteMessage(
      id: string,
      messageID: string,
      options?: { directory?: string }
    ): Promise<boolean> {
      return apiCall(
        'DELETE',
        withDirectory(
          `/session/${encodeURIComponent(id)}/message/${encodeURIComponent(messageID)}`,
          options?.directory
        )
      );
    },
    async todos(
      id: string,
      options?: { directory?: string; signal?: AbortSignal }
    ): Promise<Todo[]> {
      const path = withDirectory(`/session/${encodeURIComponent(id)}/todo`, options?.directory);
      if (!options?.signal) return apiCall('GET', path);
      return apiCall('GET', path, undefined, { signal: options.signal, retries: 0 });
    },
    async sendAsync(
      id: string,
      body: SessionPromptBody,
      options?: { directory?: string; interruptedRecovery?: true }
    ): Promise<void> {
      // `delivery` is a client-side timing concern, not a server one. "Steer" means
      // inject this prompt into the turn that is already running: opencode's active
      // loop re-reads session history on every step, so a prompt_async sent mid-turn
      // is picked up on the next step. The v2 /api/session/:id/prompt endpoint admits
      // into a separate SessionInput store that the active (v1) loop never consumes,
      // so routing steer there dropped the message instead of steering. Always send
      // through prompt_async; the queue/steer distinction lives entirely in the UI
      // (queue holds the message until idle, steer sends it immediately).
      const { delivery: _delivery, queuedMessageDispatch, ...rest } = body;
      const path = withDirectory(
        CURRENT_OPENCODE_ENDPOINTS.sessionPromptAsync(id),
        options?.directory
      );
      if (queuedMessageDispatch) {
        await apiCall('POST', path, rest, { queuedMessageDispatch });
      } else if (options?.interruptedRecovery) {
        await apiCall('POST', path, rest, { interruptedRecovery: true });
      } else {
        await apiCall('POST', path, rest);
      }
    },
    async respondPermission(
      sessionId: string,
      permissionId: string,
      response: 'once' | 'always' | 'reject',
      options?: { permissionAutomationLease?: number; message?: string }
    ): Promise<boolean> {
      const path = `/permission/${encodeURIComponent(permissionId)}/reply`;
      const message = response === 'reject' ? options?.message?.trim() : undefined;
      const body = message ? { reply: response, message } : { reply: response };
      return options?.permissionAutomationLease === undefined
        ? apiCall('POST', path, body)
        : apiCall('POST', path, body, {
            permissionAutomationLease: options.permissionAutomationLease,
            permissionAutomationSessionID: sessionId,
          });
    },
    async persistProjectPermissionAllow(
      sessionId: string,
      permissionId: string,
      options?: { directory?: string; patterns?: string[] }
    ): Promise<void> {
      const body: PermissionApprovalRequest = {
        sessionId,
        permissionId,
      };
      if (options?.patterns) body.patterns = options.patterns;
      await apiCall(
        'POST',
        withDirectory(VARRO_API_ENDPOINTS.permissionProjectAllow, options?.directory),
        body
      );
    },
    async allowPermissionForSession(
      sessionId: string,
      permissionId: string,
      options?: { directory?: string; patterns?: string[] }
    ): Promise<void> {
      const body: PermissionApprovalRequest = {
        sessionId,
        permissionId,
      };
      if (options?.patterns) body.patterns = options.patterns;
      await apiCall(
        'POST',
        withDirectory(VARRO_API_ENDPOINTS.permissionSessionAllow, options?.directory),
        body
      );
    },
    async persistGlobalPermissionAllow(
      sessionId: string,
      permissionId: string,
      options: { directory?: string; patterns: string[] }
    ): Promise<void> {
      await apiCall(
        'POST',
        withDirectory(VARRO_API_ENDPOINTS.permissionGlobalAllow, options.directory),
        { sessionId, permissionId, patterns: options.patterns }
      );
    },
    async getPermissionRulesForSession(
      sessionId: string,
      options?: { directory?: string }
    ): Promise<PermissionRule[]> {
      const params = new URLSearchParams({ sessionId });
      return apiCall(
        'GET',
        withDirectory(
          `${VARRO_API_ENDPOINTS.permissionSessionRules}?${params.toString()}`,
          options?.directory
        )
      );
    },
    async savePermissionRulesForSession(
      sessionId: string,
      rules: PermissionRule[],
      options?: { directory?: string; defaultPermission?: PermissionRule[] }
    ): Promise<PermissionRule[]> {
      return apiCall(
        'POST',
        withDirectory(VARRO_API_ENDPOINTS.permissionSessionRules, options?.directory),
        { sessionId, rules, defaultPermission: options?.defaultPermission }
      );
    },
    async revert(
      id: string,
      messageID: string,
      options?: { directory?: string }
    ): Promise<Session> {
      return apiCall(
        'POST',
        withDirectory(`/session/${encodeURIComponent(id)}/revert`, options?.directory),
        { messageID }
      );
    },
    async unrevert(id: string, options?: { directory?: string }): Promise<Session> {
      return apiCall(
        'POST',
        withDirectory(`/session/${encodeURIComponent(id)}/unrevert`, options?.directory)
      );
    },
    /** V2 only: permanently removes the messages hidden by a staged rewind. */
    async commitRevert(id: string, options?: { directory?: string }): Promise<Session> {
      return apiCall(
        'POST',
        withDirectory(`/session/${encodeURIComponent(id)}/revert-commit`, options?.directory)
      );
    },
    async compact(
      id: string,
      model: { providerID: string; modelID: string },
      options?: { directory?: string }
    ): Promise<boolean> {
      return apiCall(
        'POST',
        withDirectory(`/session/${encodeURIComponent(id)}/summarize`, options?.directory),
        model
      );
    },
    async command(
      id: string,
      body: {
        command: string;
        arguments: string;
        messageID?: string;
        agent?: string;
        model?: string;
        variant?: string;
      },
      options?: { directory?: string }
    ): Promise<MessageEntry | void> {
      return apiCall(
        'POST',
        withDirectory(`/session/${encodeURIComponent(id)}/command`, options?.directory),
        body
      );
    },
  },

  config: {
    async startupDiagnostics(signal: AbortSignal): Promise<StartupAddonFailure[]> {
      const path = VARRO_API_ENDPOINTS.startupDiagnostics;
      const entries = requireArray<unknown>(
        await apiCall('GET', path, undefined, { signal, retries: 0 }),
        path
      );
      return entries.slice(0, 5).flatMap((entry) => {
        const value = asRecord(entry);
        if (
          (value?.kind !== 'plugin' && value?.kind !== 'mcp') ||
          !isString(value.name) ||
          !isBoolean(value.timedOut)
        )
          return [];
        return [{ kind: value.kind, name: value.name.slice(0, 120), timedOut: value.timedOut }];
      });
    },
    modelPricing(providerID: string, modelID: string): Promise<ModelPricing | null> {
      const params = new URLSearchParams({ providerID, modelID });
      return apiCall('GET', `${VARRO_API_ENDPOINTS.modelPricing}?${params}`, undefined, {
        retries: 0,
      });
    },
    async providers(signal?: AbortSignal): Promise<{
      providers: Provider[];
      default: Record<string, string>;
      defaultModel: ChatModelSelection | null | undefined;
    }> {
      const path = '/config/providers';
      const [providerResponse, defaultModel] = await Promise.all([
        signal ? apiCall('GET', path, undefined, { signal }) : apiCall('GET', path),
        // This endpoint is optional and unsupported servers may return their HTML shell.
        withStartupDeadline(
          (defaultSignal) =>
            apiCall('GET', '/model/default', undefined, { signal: defaultSignal, retries: 0 }),
          STARTUP_DEFAULT_MODEL_TIMEOUT_MS,
          'Default model lookup',
          signal
        )
          .then(parseDefaultModel)
          .catch(() => undefined),
      ]);
      const response = requireRecord(providerResponse, path);
      return {
        providers: requireArray<Provider>(response.providers, path).map(withProviderDisplayName),
        // SAFETY: The surrounding shape or discriminator check establishes the Record<string, string> contract used below.
        default: requireRecord(response.default, path) as Record<string, string>,
        defaultModel,
      };
    },
    async providerLimit(providerID: string, modelID?: string | null): Promise<ProviderLimitStatus> {
      const params = new URLSearchParams({ providerID });
      if (modelID) params.set('modelID', modelID);
      return apiCall('GET', `${VARRO_API_ENDPOINTS.providerLimit}?${params.toString()}`);
    },
    async providerAuth(): Promise<ProviderAuthMethodsByProvider> {
      const path = '/provider/auth';
      // SAFETY: The surrounding shape or discriminator check establishes the ProviderAuthMethodsByProvider contract used below.
      return requireRecord(await apiCall('GET', path), path) as ProviderAuthMethodsByProvider;
    },
    async providerCatalog(): Promise<{
      all: Provider[];
      default: Record<string, string>;
      connected: string[];
    }> {
      const path = '/provider';
      const response = requireRecord(await apiCall('GET', path), path);
      return {
        all: requireArray<Provider>(response.all, path).map(withProviderDisplayName),
        // SAFETY: The surrounding shape or discriminator check establishes the Record<string, string> contract used below.
        default: requireRecord(response.default, path) as Record<string, string>,
        connected: requireArray<string>(response.connected, path),
      };
    },
    async authorizeProvider(
      body: {
        providerID: string;
        method: number;
        inputs?: Record<string, string>;
        /** The active sign-in stopped working; remove it once the new one is saved. */
        reauthenticate?: boolean;
      },
      options?: { signal?: AbortSignal }
    ): Promise<ProviderAuthAuthorization> {
      const path = `/provider/${encodeURIComponent(body.providerID)}/oauth/authorize`;
      const requestBody = {
        method: body.method,
        inputs: body.inputs ? body.inputs : undefined,
        reauthenticate: body.reauthenticate ? true : undefined,
      };
      return options?.signal
        ? apiCall('POST', path, requestBody, { signal: options.signal })
        : apiCall('POST', path, requestBody);
    },
    async completeProviderAuth(
      body: {
        providerID: string;
        method: number;
        code?: string;
        attemptID?: string;
        /** Submit a redirect URL without replacing the callback waiting for completion. */
        submitOnly?: true;
      },
      options?: { signal?: AbortSignal }
    ): Promise<boolean> {
      const payload = {
        method: body.method,
        code: body.code ? body.code : undefined,
        attemptID: body.attemptID,
      };
      return apiCall(
        'POST',
        `/provider/${encodeURIComponent(body.providerID)}/oauth/callback`,
        body.submitOnly ? { ...payload, submitOnly: true } : payload,
        {
          timeoutMs: 315_000,
          retries: 0,
          signal: options?.signal,
        }
      );
    },
    async connectApiProvider(
      body: {
        providerID: string;
        key: string;
        metadata?: Record<string, string>;
        /** The active sign-in stopped working; remove it once the new one is saved. */
        reauthenticate?: boolean;
      },
      options?: { signal?: AbortSignal }
    ): Promise<boolean> {
      const path = `/auth/${encodeURIComponent(body.providerID)}`;
      const requestBody = {
        type: 'api',
        key: body.key,
        metadata:
          body.metadata && Object.keys(body.metadata).length > 0 ? body.metadata : undefined,
        reauthenticate: body.reauthenticate ? true : undefined,
      };
      return options?.signal
        ? apiCall('PUT', path, requestBody, { signal: options.signal })
        : apiCall('PUT', path, requestBody);
    },
    async disconnectProvider(providerID: string): Promise<boolean> {
      return apiCall('DELETE', `/auth/${encodeURIComponent(providerID)}`);
    },
    async disableProvider(providerID: string): Promise<boolean> {
      return apiCall('POST', VARRO_API_ENDPOINTS.openCodeConfigDisableProvider, { providerID });
    },
    async workspaceStatus(): Promise<WorkspaceStatusEntry[]> {
      const path = '/experimental/workspace/status';
      return requireArray<WorkspaceStatusEntry>(await apiCall('GET', path), path);
    },
  },

  varro: {
    sessionHistoryScope: {
      async options(
        directory: string,
        request?: { older?: boolean; signal: AbortSignal }
      ): Promise<SessionHistoryOptions> {
        const params = new URLSearchParams({ directory, options: 'true' });
        if (request?.older) params.set('older', 'true');
        const path = `${VARRO_API_ENDPOINTS.sessionHistoryScope}?${params}`;
        const value = asRecord(
          request
            ? await apiCall('GET', path, undefined, { signal: request.signal })
            : await apiCall('GET', path)
        );
        if (
          !value ||
          (value.nested !== null && !isBoolean(value.nested)) ||
          (value.worktree !== null && !isBoolean(value.worktree)) ||
          (value.worktrees !== undefined &&
            (!Array.isArray(value.worktrees) || !value.worktrees.every(isString)))
        ) {
          throw new Error(`Malformed response from ${path}`);
        }
        return { nested: value.nested, worktree: value.worktree, worktrees: value.worktrees };
      },
      async get(directory: string) {
        const params = new URLSearchParams({ directory });
        const path = `${VARRO_API_ENDPOINTS.sessionHistoryScope}?${params.toString()}`;
        return parseHistoryScope(await apiCall('GET', path), path);
      },
      async set(directory: string, scope: SessionHistoryScope) {
        const params = new URLSearchParams({ directory });
        const path = `${VARRO_API_ENDPOINTS.sessionHistoryScope}?${params.toString()}`;
        return parseHistoryScope(await apiCall('POST', path, { scope }), path);
      },
      /** After a failed project lookup, lists only the open folders. Returns whether to load again. */
      async showFoldersOnly(): Promise<boolean> {
        return (await apiCall('POST', VARRO_API_ENDPOINTS.sessionHistoryFolderOnly)) === true;
      },
    },
    session: {
      async reference(sessionID: string): Promise<SessionLookup> {
        const path = buildVarroSessionEndpoint(sessionID, 'reference');
        const value = asRecord(await apiCall('GET', path));
        if (
          value?.id !== sessionID ||
          !isString(value.title) ||
          !isString(value.directory) ||
          !isBoolean(value.external)
        ) {
          throw new Error(`Malformed response from ${path}`);
        }
        return {
          id: sessionID,
          title: value.title,
          directory: value.directory,
          external: value.external,
        };
      },
      async openReference(sessionID: string, options?: { reveal: true }): Promise<void> {
        await apiCall('POST', buildVarroSessionEndpoint(sessionID, 'reference'), options);
      },
      async location(
        sessionID: string,
        options?: { directory?: string }
      ): Promise<SessionLocation> {
        const path = withDirectory(
          buildVarroSessionEndpoint(sessionID, 'location'),
          options?.directory
        );
        const value = asRecord(await apiCall('GET', path));
        if (!isString(value?.directory) || !isBoolean(value.isGitWorktree)) {
          throw new Error(`Malformed response from ${path}`);
        }
        if (value.projectDirectory !== undefined && !isString(value.projectDirectory)) {
          throw new Error(`Malformed response from ${path}`);
        }
        const location: SessionLocation = {
          directory: value.directory,
          isGitWorktree: value.isGitWorktree,
        };
        if (isString(value.projectDirectory)) location.projectDirectory = value.projectDirectory;
        return location;
      },
      async deleteWorktree(sessionID: string, options?: { directory?: string }): Promise<boolean> {
        return apiCall(
          'DELETE',
          withDirectory(buildVarroSessionEndpoint(sessionID, 'worktree'), options?.directory)
        );
      },
      async openTerminal(sessionID: string, options?: { directory?: string }): Promise<boolean> {
        return apiCall(
          'POST',
          withDirectory(buildVarroSessionEndpoint(sessionID, 'terminal'), options?.directory)
        );
      },
      async showFiles(sessionID: string, options?: { directory?: string }): Promise<boolean> {
        return apiCall(
          'POST',
          withDirectory(buildVarroSessionEndpoint(sessionID, 'files'), options?.directory)
        );
      },
      async showChanges(sessionID: string, options?: { directory?: string }): Promise<boolean> {
        return apiCall(
          'POST',
          withDirectory(buildVarroSessionEndpoint(sessionID, 'changes'), options?.directory)
        );
      },
      async hideTransfer(sessionID: string, options?: { directory?: string }): Promise<boolean> {
        return apiCall(
          'POST',
          withDirectory(VARRO_API_ENDPOINTS.sessionTransferHide, options?.directory),
          {
            sessionID,
          }
        );
      },
      async deleteImmediately(
        sessionID: string,
        options?: { directory?: string }
      ): Promise<boolean> {
        return apiCall(
          'DELETE',
          withDirectory(buildVarroSessionEndpoint(sessionID, 'delete'), options?.directory)
        );
      },
      async diffSummary(
        sessionID: string,
        revision?: number,
        options?: { directory?: string }
      ): Promise<SessionDiffSummary> {
        const path = buildVarroSessionEndpoint(sessionID, 'diff-summary');
        const revisionPath = revision === undefined ? path : `${path}?revision=${revision}`;
        return apiCall('GET', withDirectory(revisionPath, options?.directory));
      },
      async followupUsage(
        sessionID: string,
        options?: { directory?: string; signal?: AbortSignal }
      ): Promise<SessionFollowupUsage> {
        return apiCall(
          'GET',
          withDirectory(buildVarroSessionEndpoint(sessionID, 'followup-usage'), options?.directory),
          undefined,
          { signal: options?.signal }
        );
      },
      async stepFiles(
        sessionID: string,
        options?: { directory?: string; signal?: AbortSignal }
      ): Promise<SessionStepFiles> {
        return apiCall(
          'GET',
          withDirectory(buildVarroSessionEndpoint(sessionID, 'step-files'), options?.directory),
          undefined,
          { signal: options?.signal }
        );
      },
      async setPinned(
        sessionID: string,
        pinned: boolean,
        options?: { directory?: string }
      ): Promise<string[]> {
        return apiCall(
          'POST',
          withDirectory(buildVarroSessionEndpoint(sessionID, 'pin'), options?.directory),
          { pinned }
        );
      },
      /** `unsent` is an earlier retry that could not be submitted. */
      async reserveRetry(
        sessionID: string,
        options?: { directory?: string; unsent?: string }
      ): Promise<RetryReservation> {
        return apiCall(
          'POST',
          withDirectory(buildVarroSessionEndpoint(sessionID, 'retry'), options?.directory),
          { unsent: options?.unsent },
          { retries: 0 }
        );
      },
      /** Whether this view may send `messageID` as the retry reserved for `failedMessageID`. */
      async claimRetry(
        sessionID: string,
        failedMessageID: string,
        messageID: string,
        options?: { directory?: string }
      ): Promise<boolean> {
        return apiCall(
          'POST',
          withDirectory(buildVarroSessionEndpoint(sessionID, 'retry'), options?.directory),
          { claim: messageID, failed: failedMessageID },
          { retries: 0 }
        );
      },
      async setTodo(
        sessionID: string,
        todo: boolean,
        options?: { directory?: string }
      ): Promise<string[]> {
        return apiCall(
          'POST',
          withDirectory(buildVarroSessionEndpoint(sessionID, 'todo'), options?.directory),
          { todo }
        );
      },
      async reorderPinned(
        sourceSessionID: string,
        targetSessionID: string,
        options?: { directory?: string; targetDirectory?: string }
      ): Promise<string[]> {
        return apiCall(
          'POST',
          withDirectory(
            buildVarroSessionEndpoint(sourceSessionID, 'reorder-pin'),
            options?.directory
          ),
          { targetSessionID, targetDirectory: options?.targetDirectory }
        );
      },
      async renameIfUntitled(
        sessionID: string,
        options?: { directory?: string }
      ): Promise<SessionTitleFallbackResponse> {
        return apiCall(
          'POST',
          withDirectory(
            buildVarroSessionEndpoint(sessionID, 'rename-if-untitled'),
            options?.directory
          )
        );
      },
      async updatePermissionMode(
        sessionID: string,
        mode: PermissionMode,
        options?: {
          directory?: string;
          preconfigured?: boolean;
          defaultPermission?: PermissionRule[];
        }
      ): Promise<Session> {
        const body = {
          mode,
          preconfigured: options?.preconfigured ? true : undefined,
          defaultPermission: options?.defaultPermission,
        };
        return apiCall(
          'POST',
          withDirectory(
            buildVarroSessionEndpoint(sessionID, 'permission-mode'),
            options?.directory
          ),
          body
        );
      },
    },
    async openPlan(content: string): Promise<{ path: string }> {
      return apiCall('POST', VARRO_API_ENDPOINTS.planOpen, { content });
    },
    async pickWorkspaceFile(): Promise<WorkspaceFilePick | null> {
      return apiCall('GET', VARRO_API_ENDPOINTS.workspaceFilePick);
    },
    async workspaceProblems(options?: {
      signal?: AbortSignal;
    }): Promise<WorkspaceProblemsSnapshot> {
      return apiCall('GET', VARRO_API_ENDPOINTS.workspaceProblems, undefined, options);
    },
    async readWorkspaceFile(path: string): Promise<string | null> {
      const params = new URLSearchParams({ path });
      return apiCall('GET', `${VARRO_API_ENDPOINTS.workspaceFile}?${params.toString()}`);
    },
    async resolveWorkspacePath(path: string): Promise<{
      path: string;
      relativePath: string;
      type: 'file' | 'directory';
    } | null> {
      const params = new URLSearchParams({ path });
      return apiCall('GET', `${VARRO_API_ENDPOINTS.workspacePathResolve}?${params.toString()}`);
    },
    async matchCopiedSelection(
      text: string,
      plainTextOnly: boolean
    ): Promise<
      | { type: 'file'; file: DroppedFile }
      | { type: 'terminal'; selection: { text: string; terminalName: string } }
      | null
    > {
      return apiCall('POST', VARRO_API_ENDPOINTS.copiedSelectionMatch, { text, plainTextOnly });
    },
    async openCodeConfig(): Promise<OpenCodeModelRouting> {
      return apiCall('GET', VARRO_API_ENDPOINTS.openCodeConfig);
    },
    async followups(
      sessionId: string,
      source: FollowupSource,
      options: {
        signal: AbortSignal;
        directory?: string;
        allowGenerate?: boolean;
        cacheOnly?: boolean;
        model?: ChatModelSelection | null;
      }
    ): Promise<FollowupSuggestionSet> {
      const body: FollowupSource & {
        allowGenerate: boolean;
        cacheOnly?: boolean;
        model?: ChatModelSelection;
      } = {
        ...source,
        allowGenerate: options.allowGenerate === true,
        model: options.model
          ? {
              providerID: options.model.providerID,
              modelID: options.model.modelID,
              variant: options.model.variant,
            }
          : undefined,
      };
      if (options.cacheOnly) body.cacheOnly = true;
      return apiCall(
        'POST',
        withDirectory(
          `${VARRO_API_ENDPOINTS.session}/${encodeURIComponent(sessionId)}/followups`,
          options.directory
        ),
        body,
        { signal: options.signal, timeoutMs: FOLLOWUP_REQUEST_TIMEOUT_MS, retries: 0 }
      );
    },
    async dismissFollowups(
      sessionId: string,
      source: FollowupSource,
      directory?: string
    ): Promise<boolean> {
      return apiCall(
        'POST',
        withDirectory(
          `${VARRO_API_ENDPOINTS.session}/${encodeURIComponent(sessionId)}/followups/dismiss`,
          directory
        ),
        source,
        { retries: 0 }
      );
    },
    async linkFollowupSession(
      sessionId: string,
      source: FollowupSource,
      action: FollowupAction & { sessionId: string },
      directory?: string
    ): Promise<boolean> {
      return apiCall(
        'POST',
        withDirectory(
          `${VARRO_API_ENDPOINTS.session}/${encodeURIComponent(sessionId)}/followups/session`,
          directory
        ),
        { ...source, action },
        { retries: 0 }
      );
    },
    async promptCompletionModels(): Promise<PromptCompletionAvailability> {
      return apiCall('GET', VARRO_API_ENDPOINTS.promptCompletionModels, undefined, {
        timeoutMs: 10_000,
        retries: 0,
      });
    },
    async completePrompt(
      body: PromptCompletionRequest,
      options: { signal: AbortSignal; directory?: string }
    ): Promise<{ suffix: string }> {
      return apiCall(
        'POST',
        withDirectory(VARRO_API_ENDPOINTS.promptCompletion, options.directory),
        body,
        { signal: options.signal, timeoutMs: 10_000, retries: 0 }
      );
    },
    async polishDictation(
      body: DictationPolishRequest,
      options: { signal: AbortSignal; directory?: string }
    ): Promise<{ text: string }> {
      return apiCall(
        'POST',
        withDirectory(VARRO_API_ENDPOINTS.dictationPolish, options.directory),
        body,
        { signal: options.signal, timeoutMs: POLISH_REQUEST_TIMEOUT_MS, retries: 0 }
      );
    },
    async shellTitle(
      body: ShellTitleRequest,
      options: { directory?: string }
    ): Promise<ShellTitleResult> {
      return apiCall(
        'POST',
        withDirectory(VARRO_API_ENDPOINTS.shellTitle, options.directory),
        body,
        {
          timeoutMs: SHELL_TITLE_REQUEST_TIMEOUT_MS,
          retries: 0,
        }
      );
    },
    async testPromptCompletion(
      model: { providerID: string; modelID: string },
      options: { signal: AbortSignal }
    ): Promise<PromptCompletionTestResult> {
      return apiCall('POST', VARRO_API_ENDPOINTS.promptCompletionTest, model, {
        signal: options.signal,
        timeoutMs: 10_000,
        retries: 0,
      });
    },
    async openCodePermissionConfig(): Promise<OpenCodePermissionConfig> {
      return apiCall('GET', VARRO_API_ENDPOINTS.openCodeConfigPermissions);
    },
    async openCodeGlobalPermissionConfig(): Promise<OpenCodeGlobalPermissionConfig> {
      return apiCall('GET', VARRO_API_ENDPOINTS.openCodeGlobalPermissions);
    },
    async saveOpenCodeGlobalPermissionConfig(
      rules: PermissionRule[]
    ): Promise<OpenCodeGlobalPermissionConfig> {
      return apiCall('POST', VARRO_API_ENDPOINTS.openCodeGlobalPermissions, { rules });
    },
    async saveOpenCodePermissionConfig(rules: PermissionRule[]): Promise<OpenCodePermissionConfig> {
      return apiCall('POST', VARRO_API_ENDPOINTS.openCodeConfigPermissions, { rules });
    },
    async serverMemoryPermissions(
      sessionId: string | null,
      options?: { directory?: string }
    ): Promise<OpenCodeServerMemoryPermissions> {
      const params = new URLSearchParams();
      if (sessionId) params.set('sessionId', sessionId);
      const query = params.size > 0 ? `?${params.toString()}` : '';
      return apiCall(
        'GET',
        withDirectory(`${VARRO_API_ENDPOINTS.permissionServerMemory}${query}`, options?.directory)
      );
    },
    async removeServerMemoryPermission(
      sessionId: string | null,
      id: string,
      options?: { directory?: string }
    ): Promise<OpenCodeServerMemoryPermissions> {
      return apiCall(
        'DELETE',
        withDirectory(VARRO_API_ENDPOINTS.permissionServerMemory, options?.directory),
        sessionId ? { sessionId, id } : { id }
      );
    },
    async updateServerMemoryPermission(
      sessionId: string | null,
      id: string,
      rule: { permission: string; pattern: string },
      options?: { directory?: string }
    ): Promise<OpenCodeServerMemoryPermissions> {
      return apiCall(
        'PATCH',
        withDirectory(VARRO_API_ENDPOINTS.permissionServerMemory, options?.directory),
        { sessionId, id, ...rule }
      );
    },
    async saveModelRouting(body: {
      target:
        | 'small_model'
        | 'agent'
        | 'commit_message'
        | 'review'
        | 'auto_approve'
        | 'prompt_completion'
        | 'followups';
      providerID: string;
      modelID: string;
      agentName?: string;
      unset?: boolean;
    }): Promise<OpenCodeModelRouting> {
      return apiCall('POST', VARRO_API_ENDPOINTS.openCodeConfigModelRouting, body);
    },
    async judgePermission(
      body: AutoApproveJudgeRequest,
      options?: { permissionAutomationLease?: number }
    ): Promise<AutoApproveJudgeResponse> {
      return options?.permissionAutomationLease === undefined
        ? apiCall('POST', VARRO_API_ENDPOINTS.permissionJudge, body)
        : apiCall('POST', VARRO_API_ENDPOINTS.permissionJudge, body, {
            permissionAutomationLease: options.permissionAutomationLease,
          });
    },
    decisionProviders: {
      async status(): Promise<DecisionProviderStatus> {
        return apiCall('GET', VARRO_API_ENDPOINTS.decisionProviders);
      },
      async update(request: DecisionProviderRequest): Promise<DecisionProviderStatus> {
        // Connecting waits on a VS Code input box, so allow the user time to paste a key.
        return apiCall('POST', VARRO_API_ENDPOINTS.decisionProviders, request, {
          timeoutMs: 315_000,
          retries: 0,
        });
      },
    },
    async resolveJudgeModel(model?: ChatModelSelection): Promise<ChatModelSelection | null> {
      const params = new URLSearchParams();
      if (model) {
        params.set('providerID', model.providerID);
        params.set('modelID', model.modelID);
        if (model.variant) params.set('variant', model.variant);
      }
      const query = params.size > 0 ? `?${params.toString()}` : '';
      return apiCall('GET', `${VARRO_API_ENDPOINTS.permissionJudgeModel}${query}`);
    },
    recycleBin: {
      async list(): Promise<RecycleBinEntry[]> {
        return normalizeRecycleBinEntries(await apiCall('GET', VARRO_API_ENDPOINTS.sessionTrash));
      },
      async restore(rootID: string): Promise<boolean> {
        return apiCall(
          'POST',
          `${VARRO_API_ENDPOINTS.sessionTrash}/${encodeURIComponent(rootID)}/restore`
        );
      },
      /** Deletes exactly this entry. A chat restored and moved to the bin again is another one. */
      async delete({ rootID, deletedAt }: RecycleBinEntry): Promise<boolean> {
        return apiCall(
          'DELETE',
          `${VARRO_API_ENDPOINTS.sessionTrash}/${encodeURIComponent(rootID)}/delete`,
          { deletedAt }
        );
      },
      /** Deletes the given entries and returns the root IDs that were actually deleted. */
      async empty(entries: readonly RecycleBinEntry[]): Promise<string[]> {
        const removed = await apiCall('DELETE', VARRO_API_ENDPOINTS.sessionTrash, {
          deletedAt: Object.fromEntries(entries.map((entry) => [entry.rootID, entry.deletedAt])),
        });
        return Array.isArray(removed) ? removed.filter(isString) : [];
      },
    },
  },

  mcp: {
    prepareEditor(id: string, directory?: string) {
      return apiCall<boolean>(
        'POST',
        withDirectory(`/session/${encodeURIComponent(id)}/editor-mcp`, directory)
      );
    },
    /** Opens the config file; with a server name, at the definition used in this scope. */
    async openConfig(scope: McpConfigScope, name?: string): Promise<void> {
      await apiCall(
        'POST',
        VARRO_API_ENDPOINTS.mcpConfigOpen,
        name === undefined ? { scope } : { scope, name }
      );
    },
    /** The extension host confirms first. Resolves to null when the user cancels. */
    async deleteConfig(scope: McpConfigScope, name: string): Promise<McpDefaults | null> {
      const defaults = await apiCall(
        'DELETE',
        VARRO_API_ENDPOINTS.mcpConfig,
        { scope, name },
        HOST_CONFIRMATION_OPTIONS
      );
      return defaults === null ? null : parseMcpDefaults(defaults);
    },
    async addConfig(scope: McpConfigScope, json: string, name?: string): Promise<McpDefaults> {
      return parseMcpDefaults(
        await apiCall('POST', VARRO_API_ENDPOINTS.mcpConfig, { scope, json, name })
      );
    },
    async defaults(): Promise<McpDefaults> {
      return parseMcpDefaults(await apiCall('GET', VARRO_API_ENDPOINTS.mcpDefaults));
    },
    async setDefault(
      name: string,
      scope: 'global' | 'project',
      enabled: boolean | null
    ): Promise<McpDefaults> {
      return parseMcpDefaults(
        await apiCall('POST', VARRO_API_ENDPOINTS.mcpDefaults, { name, scope, enabled })
      );
    },
    async status(): Promise<Record<string, McpStatus>> {
      // SAFETY: The surrounding shape or discriminator check establishes the Record<string, McpStatus> contract used below.
      return requireRecord(await apiCall('GET', '/mcp'), '/mcp') as Record<string, McpStatus>;
    },
    async connect(name: string): Promise<boolean> {
      return apiCall('POST', `/mcp/${encodeURIComponent(name)}/connect`);
    },
    async disconnect(name: string): Promise<boolean> {
      return apiCall('POST', `/mcp/${encodeURIComponent(name)}/disconnect`);
    },
    async authenticate(name: string): Promise<void> {
      return apiCall('POST', `/mcp/${encodeURIComponent(name)}/auth/authenticate`);
    },
    async startAuth(name: string): Promise<McpAuthStart> {
      const path = `/mcp/${encodeURIComponent(name)}/auth`;
      const response = requireRecord(await apiCall('POST', path), path);
      if (!isString(response.authorizationUrl) || !isString(response.oauthState)) {
        throw malformedResponse(path, 'an MCP OAuth authorization response');
      }
      const authorization = {
        authorizationUrl: response.authorizationUrl,
        oauthState: response.oauthState,
      };
      return response.paste === true ? { ...authorization, paste: true } : authorization;
    },
    async completeAuth(name: string, code: string, attemptID?: string): Promise<McpStatus> {
      // Several views may hold OAuth attempts for one server; the attempt ID selects this one.
      return apiCall(
        'POST',
        `/mcp/${encodeURIComponent(name)}/auth/callback`,
        attemptID ? { code, attemptID } : { code }
      );
    },
    async removeAuth(name: string): Promise<{ success: true }> {
      return apiCall('DELETE', `/mcp/${encodeURIComponent(name)}/auth`);
    },
  },

  lsp: {
    async status(): Promise<LspStatus[]> {
      return requireArray<LspStatus>(await apiCall('GET', '/lsp'), '/lsp');
    },
  },

  file: {
    async status(): Promise<RepoFileStatus[]> {
      return getCachedFileStatus();
    },
  },

  agent: {
    async list(): Promise<Agent[]> {
      return requireArray<Agent>(await apiCall('GET', '/agent'), '/agent');
    },
  },

  command: {
    async list(): Promise<Command[]> {
      return requireArray<Command>(await apiCall('GET', '/command'), '/command');
    },
  },

  skill: {
    async list(): Promise<SkillSummary[]> {
      return requireArray<unknown>(await apiCall('GET', '/skill'), '/skill').flatMap(
        parseSkillSummary
      );
    },
    /** The extension host confirms first. Resolves to false when the user cancels. */
    async delete(id: string): Promise<boolean> {
      return (
        (await apiCall('DELETE', VARRO_API_ENDPOINTS.skill, { id }, HOST_CONFIRMATION_OPTIONS)) ===
        true
      );
    },
  },

  question: {
    async list(): Promise<PendingAttentionSnapshot<QuestionRequest>> {
      // Each reconciliation captures its own baseline and needs a fresh snapshot.
      return readPendingSnapshot<QuestionRequest>('/question');
    },
    async reply(requestID: string, answers: QuestionAnswer): Promise<boolean> {
      return apiCall(
        'POST',
        `/question/${encodeURIComponent(requestID)}/reply`,
        Array.isArray(answers) ? { answers } : answers
      );
    },
    async reject(requestID: string): Promise<boolean> {
      return apiCall('POST', `/question/${encodeURIComponent(requestID)}/reject`);
    },
  },

  permission: {
    async list(): Promise<PendingAttentionSnapshot<unknown>> {
      // Do not share an older snapshot with a caller that captured a newer baseline.
      return readPendingSnapshot<Permission>('/permission');
    },
  },
};

async function readPendingSnapshot<T>(
  path: '/question' | '/permission'
): Promise<PendingAttentionSnapshot<T>> {
  const response = await apiCall<unknown>('GET', path);
  if (Array.isArray(response)) return requireArray<T>(response, path);
  const partial = asRecord(response);
  if (
    !Array.isArray(partial?.unavailableSessionIDs) ||
    !partial.unavailableSessionIDs.every(isString)
  )
    throw malformedResponse(path, 'an array or a pending snapshot with unavailable session IDs');
  return {
    items: requireArray<T>(partial.items, path),
    unavailableSessionIDs: partial.unavailableSessionIDs,
  };
}

function parseHistoryScope<T>(response: T, path: string): SessionHistorySelection {
  const value = asRecord(response);
  if (!isSessionHistoryScope(value?.scope) || !isBoolean(value.git)) {
    throw new Error(`Malformed response from ${path}`);
  }
  return {
    scope: value.scope,
    git: value.git,
    projectID: value.git && isString(value.projectID) ? value.projectID : undefined,
  };
}

function withDirectory(path: string, directory: string | undefined): string {
  if (!directory) return path;
  const url = new URL(path, 'http://varro.local');
  url.searchParams.set('directory', directory);
  return `${url.pathname}${url.search}`;
}

/** OpenCode's built-in Claude subscription provider reads better as plain "Claude". */
function withProviderDisplayName(provider: Provider): Provider {
  return provider.id === 'claude-agent' && provider.name === 'Claude Agent'
    ? { ...provider, name: 'Claude' }
    : provider;
}

function requireArray<T, V = unknown>(value: V, path: string): T[] {
  if (!Array.isArray(value)) throw malformedResponse(path, 'an array');
  // SAFETY: The surrounding shape or discriminator check establishes the T contract used below.
  return value as T[];
}

export type SkillSummary = {
  id: string;
  name: string;
  description: string;
  /** SKILL.md location; absent for skills served on demand, such as MCP skills. */
  path?: string;
  /** The MCP server that provides the skill. `name` then leaves out the server prefix of `id`. */
  mcpServer?: string;
};

/* oxlint-disable anti-slop/no-unknown-parameters -- Validate untrusted skill entries at the client boundary. */
function parseSkillSummary(value: unknown): SkillSummary[] {
  const record = asRecord(value);
  if (!record) return [];
  // V2 skills have an invocable ID; V1 skills are invoked by name.
  const id = isString(record.id) && record.id ? record.id : record.name;
  if (!isString(id) || !id) return [];
  const location = isString(record.path) ? record.path : record.location;
  const skill: SkillSummary = {
    id,
    name: isString(record.name) && record.name ? record.name : id,
    description: isString(record.description) ? record.description : '',
  };
  // Built-in skills report virtual locations: V2 uses skill:// URIs and V1 uses "<built-in>".
  if (isString(location) && /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(location)) skill.path = location;
  // OpenCode names MCP skills "<server>:<skill>". Skill names cannot contain a colon.
  const separator = id.lastIndexOf(':');
  if (separator > 0 && location === `skill://${id}/SKILL.md`) {
    skill.name = id.slice(separator + 1);
    skill.mcpServer = id.slice(0, separator);
  }
  return [skill];
}
/* oxlint-enable anti-slop/no-unknown-parameters */

/* oxlint-disable anti-slop/no-unknown-parameters -- Validate the untrusted MCP defaults REST response at the client boundary. */
function parseMcpDefaults(value: unknown): McpDefaults {
  const path = VARRO_API_ENDPOINTS.mcpDefaults;
  const record = requireRecord(value, path);
  const parseDefaults = (candidate: unknown): Record<string, boolean> => {
    const entries = Object.entries(requireRecord(candidate, path));
    if (entries.some(([, enabled]) => !isBoolean(enabled)))
      throw malformedResponse(path, 'MCP defaults');
    return Object.fromEntries(entries.map(([name, enabled]) => [name, enabled === true]));
  };
  if (!isBoolean(record.editable)) throw malformedResponse(path, 'MCP defaults');
  const defaults: McpDefaults = {
    global: parseDefaults(record.global),
    project: parseDefaults(record.project),
    effective: parseDefaults(record.effective),
    editable: record.editable,
  };
  if (record.oauthServers !== undefined) {
    if (!Array.isArray(record.oauthServers) || !record.oauthServers.every(isString))
      throw malformedResponse(path, 'MCP OAuth server names');
    defaults.oauthServers = record.oauthServers;
  }
  return defaults;
}
/* oxlint-enable anti-slop/no-unknown-parameters */

function requireRecord<T>(value: T, path: string): UnknownRecord {
  if (!value || !isObject(value) || Array.isArray(value)) {
    throw malformedResponse(path, 'an object');
  }
  // SAFETY: The surrounding shape or discriminator check establishes the UnknownRecord contract used below.
  return value as UnknownRecord;
}

function malformedResponse(path: string, expected: string): Error {
  return new Error(`Malformed response from ${path}: expected ${expected}`);
}

function parseDefaultModel<T>(value: T): ChatModelSelection | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const model = requireRecord(value, '/model/default');
  const modelID = isString(model.modelID) ? model.modelID : model.id;
  if (!isString(model.providerID) || !isString(modelID)) {
    throw malformedResponse('/model/default', 'a model selection or null');
  }
  return { providerID: model.providerID, modelID };
}

let fileStatusCache: {
  expiresAt: number;
  promise: Promise<RepoFileStatus[]>;
} | null = null;
type SharedRequestSlot<T> = { current: Promise<T> | null };

const sessionStatusSlot: SharedRequestSlot<Record<string, SessionStatus>> = {
  current: null,
};

function sharedRequest<T>(
  slot: { current: Promise<T> | null },
  factory: () => Promise<T>
): Promise<T> {
  if (slot.current) return slot.current;
  const promise = factory().finally(() => {
    if (slot.current === promise) slot.current = null;
  });
  slot.current = promise;
  return promise;
}

function getCachedFileStatus(): Promise<RepoFileStatus[]> {
  const now = Date.now();
  if (fileStatusCache && fileStatusCache.expiresAt > now) return fileStatusCache.promise;
  const path = '/vcs/status';
  const promise = apiCall('GET', path)
    .then((response) =>
      requireArray<unknown>(response, path).map((value) => {
        const status = requireRecord(value, path);
        if (
          !isString(status.file) ||
          !isNumber(status.additions) ||
          !isNumber(status.deletions) ||
          (status.status !== 'added' && status.status !== 'deleted' && status.status !== 'modified')
        ) {
          throw malformedResponse(path, 'valid VCS file status entries');
        }
        const fileStatus: RepoFileStatus = {
          path: status.file,
          added: status.additions,
          removed: status.deletions,
          status: status.status,
        };
        return fileStatus;
      })
    )
    .catch((err) => {
      if (fileStatusCache?.promise === promise) fileStatusCache = null;
      throw err;
    });
  fileStatusCache = { expiresAt: now + 2_000, promise };
  return promise;
}

function getSharedSessionStatus(): Promise<Record<string, SessionStatus>> {
  return sharedRequest(sessionStatusSlot, () =>
    apiCall('GET', '/session/status').then(
      // SAFETY: The surrounding shape or discriminator check establishes the Record<string, SessionStatus> contract used below.
      (response) => requireRecord(response, '/session/status') as Record<string, SessionStatus>
    )
  );
}

type EventHandler<TEvent extends ServerEvent = ServerEvent> = (data: TEvent) => void;

type ServerEventsApi = {
  on<TEventName extends ServerEventName>(
    type: TEventName,
    handler: EventHandler<Extract<ServerEvent, { type: TEventName }>>
  ): () => void;
  on(type: '*', handler: EventHandler<ServerEvent>): () => void;
};

const eventListeners = new Map<string, Set<EventHandler>>();
const observedEventMetadata = new Map<string, { hasSequence: boolean }>();
const MAX_OBSERVED_EVENT_IDS = 1_024;
let workspaceStatusSummary: WorkspaceStatusEventSummary = { entries: [] };

export function invalidateClientWorkspaceCaches(): void {
  fileStatusCache = null;
  sessionStatusSlot.current = null;
  observedEventMetadata.clear();
  workspaceStatusSummary = { entries: [] };
}

onMessage((msg) => {
  if (msg.type !== 'server/event') return;
  const evt = msg.payload;
  const observed = evt.id ? observedEventMetadata.get(evt.id) : undefined;
  const sequenceRangeOnly = evt.sequenceOnly && evt.sequenceStart !== undefined;
  const applyEvent = !sequenceRangeOnly && (!evt.id || !observed);
  let dispatchWildcard = applyEvent || sequenceRangeOnly;
  if (evt.id && !observed) {
    observedEventMetadata.set(evt.id, { hasSequence: evt.seq !== undefined });
    while (observedEventMetadata.size > MAX_OBSERVED_EVENT_IDS) {
      const oldestId = observedEventMetadata.keys().next().value;
      if (oldestId === undefined) break;
      observedEventMetadata.delete(oldestId);
    }
  } else if (observed && !observed.hasSequence && evt.seq !== undefined) {
    observed.hasSequence = true;
    dispatchWildcard = true;
  }
  if (applyEvent && evt.type === 'workspace.status') {
    const entry = normalizeWorkspaceStatusEntry(evt.properties);
    if (entry) {
      const existing = workspaceStatusSummary.entries.find(
        (item) => item.workspaceID === entry.workspaceID
      );
      if (!existing || existing.status !== entry.status) {
        workspaceStatusSummary = {
          ...workspaceStatusSummary,
          entries: [
            ...workspaceStatusSummary.entries.filter(
              (item) => item.workspaceID !== entry.workspaceID
            ),
            entry,
          ],
        };
      }
    }
  }
  if (applyEvent && evt.type === 'workspace.ready') {
    const message = isString(evt.properties?.name) ? evt.properties.name : 'Workspace connected';
    if (
      workspaceStatusSummary.latest?.type !== 'workspace.ready' ||
      workspaceStatusSummary.latest.message !== message
    ) {
      workspaceStatusSummary = {
        ...workspaceStatusSummary,
        latest: { type: 'workspace.ready', message },
      };
    }
  }
  if (applyEvent && evt.type === 'workspace.failed') {
    const message = isString(evt.properties?.message)
      ? evt.properties.message
      : 'Workspace connection failed';
    if (
      workspaceStatusSummary.latest?.type !== 'workspace.failed' ||
      workspaceStatusSummary.latest.message !== message
    ) {
      workspaceStatusSummary = {
        ...workspaceStatusSummary,
        latest: { type: 'workspace.failed', message },
      };
    }
  }
  // SAFETY: The surrounding shape or discriminator check establishes the Set<EventHandler> contract used below.
  const wildcard = eventListeners.get('*') as Set<EventHandler> | undefined;
  if (dispatchWildcard && wildcard) {
    for (const h of wildcard) {
      try {
        h(evt);
      } catch (err) {
        postMessage({
          type: 'log',
          payload: { msg: 'wildcard handler error', error: String(err), level: 'error' },
        });
      }
    }
  }
  // SAFETY: The surrounding shape or discriminator check establishes the Set<EventHandler> contract used below.
  const handlers = eventListeners.get(evt.type) as Set<EventHandler> | undefined;
  if (applyEvent && handlers) {
    for (const h of handlers) {
      try {
        h(evt);
      } catch (err) {
        postMessage({
          type: 'log',
          payload: { msg: 'event handler error', error: String(err), level: 'error' },
        });
      }
    }
  }
});

export const serverEvents: ServerEventsApi = {
  on(type: ServerEventName | '*', handler: EventHandler): () => void {
    if (!eventListeners.has(type)) eventListeners.set(type, new Set());
    eventListeners.get(type)!.add(handler);
    return () => eventListeners.get(type)?.delete(handler);
  },
};

export function getWorkspaceStatusEventSummary() {
  return workspaceStatusSummary;
}

function normalizeWorkspaceStatusEntry<T>(value: T): WorkspaceStatusEntry | null {
  const record = asRecord(value);
  if (!record || !isString(record.workspaceID)) return null;
  if (
    record.status !== 'connected' &&
    record.status !== 'connecting' &&
    record.status !== 'disconnected' &&
    record.status !== 'error'
  ) {
    return null;
  }
  return { workspaceID: record.workspaceID, status: record.status };
}
