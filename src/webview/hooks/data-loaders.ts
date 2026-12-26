import { storePath } from '@solidjs/signals';
import type { SelectedModel } from '../lib/app-state-types';
import { client, type SessionListPage } from '../lib/client';
import { appStore } from '../lib/stores/app-store';
import { permissionsStore } from '../lib/stores/permissions-store';
import { routingStore } from '../lib/stores/routing-store';
import { captureSessionStatusSnapshotTime, sessionStore } from '../lib/stores/session-store';
import type { SessionStatusSnapshotOptions } from '../lib/stores/session-store';
import { clearQueuedMessagesForSession } from '../lib/state-queued-messages';
import { logInfo } from '../lib/log';
import {
  getEffectiveComposerSessionId,
  syncNewChatComposerAgentModel,
} from '../lib/state-view-persistence';
import type {
  McpDefaults,
  McpStatus,
  PendingAttentionSnapshot,
  ProviderLimitStatus,
  RecycleBinEntry,
} from '../../shared/protocol';
import { getRelativePathWithinWorkspace, isSameWorkspacePath } from '../../shared/workspace-path';
import { formatStartupAddonFailures, withStartupDeadline } from '../../shared/startup';
import type { StartupAddonFailure } from '../../shared/startup';
import type {
  Agent,
  Command,
  Provider,
  ProviderAuthMethodsByProvider,
  QuestionRequest,
  Session,
  SessionStatus,
  WorkspaceStatusEntry,
} from '../types';
import { reconcileLoadedAgents, reconcileLoadedProviders } from './routing-state';

type Logger = (context: string, cause: unknown) => void;
type StartupCatalogReload = {
  controller: AbortController;
  activationError: Error | null;
  onWaitingForPlugins?: (waiting: boolean) => void;
  onAddonWarning?: (warning: string | null) => void;
  diagnosticRead?: Promise<void>;
  addonWarning?: string | null;
};
type EssentialSnapshotReadiness = {
  state: 'loaded' | 'failed' | 'superseded';
  failed: string[];
  error?: string;
};
const EMPTY_SESSION_SNAPSHOT_CONFIRMATIONS = 2;
const SESSION_PAGE_SIZE = 100;
const MAX_SESSION_PAGE_LIMIT = 1_000_000;
const WORKSPACE_CATALOG_RELOAD_ATTEMPTS = 2;
const WORKSPACE_CATALOG_LOAD_TIMEOUT_MS = 10_000;
const STARTUP_CATALOG_TIMEOUT_MS = 60_000;
const STARTUP_CATALOG_RETRY_MS = 500;
// A reused server waking from sleep, or shared with a starting window, can briefly
// report no providers. Confirm an empty catalog when providers were seen before.
const EMPTY_PROVIDER_CATALOG_READS = 3;
const EMPTY_PROVIDER_CATALOG_RETRY_MS = 1_500;

function isPluginActivationPending(error: unknown): error is Error {
  return (
    error instanceof Error && error.message === '503 Location plugins did not finish activating'
  );
}

async function runLoad<T>(
  label: string,
  load: () => Promise<T>,
  apply: (value: T) => void,
  logError: Logger,
  isCurrent: () => boolean = () => true
): Promise<boolean> {
  try {
    const value = await load();
    if (!isCurrent()) return false;
    apply(value);
    return true;
  } catch (err) {
    if (!isCurrent()) return false;
    logError(label, err);
    return false;
  }
}

export function createStateBoundDataLoaderOperations(deps: {
  applySessions(sessions: Session[], complete: boolean): void;
  updateUsageLimitState(
    sessionId: string,
    status: SessionStatus | null | undefined,
    messages?: Array<unknown>
  ): void;
  logError: Logger;
}) {
  return createDataLoaderOperations({
    listMcpStatus: () => client.mcp.status(),
    listMcpDefaults: () => client.mcp.defaults(),
    setMcpDefaults: routingStore.setMcpDefaults,
    setMcpStatus: routingStore.setMcpStatus,
    getActiveSessionId: () => appStore.state.activeSessionId,
    getComposerSessionId: getEffectiveComposerSessionId,
    syncNewChatAgentModel: syncNewChatComposerAgentModel,
    getSelectedMcpsForSession: routingStore.getSelectedMcpsForSession,
    setSelectedMcpsForSession: routingStore.setSelectedMcpsForSession,
    listQuestions: () => client.question.list(),
    setQuestions: permissionsStore.setQuestions,
    getQuestions: () => appStore.state.questions,
    getPendingPermissionSessionIds: () =>
      appStore.state.permissions.flatMap((permission) =>
        permissionsStore.getPermissionGroupMembers(permission).map((member) => member.sessionID)
      ),
    listAgents: () => client.agent.list(),
    getSelectedAgent: () => appStore.state.selectedAgent,
    isProvisionalAgentSelection: routingStore.isProvisionalAgentSelection,
    getSelectedAgentForSession: routingStore.getSelectedAgentForSession,
    getPersistedSelectedAgent: routingStore.getPersistedSelectedAgent,
    hydrateSessionSelectedAgents: routingStore.hydrateSessionSelectedAgents,
    setAllAgents: routingStore.setAllAgents,
    setPrimaryAgents: routingStore.setPrimaryAgents,
    setSelectedAgent: routingStore.setSelectedAgent,
    listCommands: () => client.command.list(),
    setCommands: routingStore.setCommands,
    listProviders: (signal) => client.config.providers(signal),
    readStartupDiagnostics: (signal) => client.config.startupDiagnostics(signal),
    setProvidersLoaded: routingStore.setProvidersLoaded,
    setProviders: routingStore.setProviders,
    hadConnectedProviders: routingStore.hadConnectedProviders,
    logInfo,
    setProviderDefaults: routingStore.setProviderDefaults,
    getSelectedModel: () => appStore.state.selectedModel,
    getLastSelectedModel: () => appStore.state.lastSelectedModel,
    getSelectedModelForSession: routingStore.getSelectedModelForSession,
    setSelectedModel: routingStore.setSelectedModel,
    loadProviderLimit: (providerID, modelID) => client.config.providerLimit(providerID, modelID),
    setProviderLimit: routingStore.setProviderLimit,
    listProviderAuthMethods: () => client.config.providerAuth(),
    setProviderAuthMethods: routingStore.setProviderAuthMethods,
    listWorkspaceStatuses: () => client.config.workspaceStatus(),
    setWorkspaceStatuses: routingStore.setWorkspaceStatuses,
    finishWorkspaceCatalogReload: routingStore.finishWorkspaceCatalogReload,
    listSessions: (limit) => client.session.list({ limit }),
    applySessions: deps.applySessions,
    setSessionsLoadError: (message) => appStore.setState(storePath('sessionsLoadError', message)),
    setSessionsHasMore: (value) => appStore.setState(storePath('sessionsHasMore', value)),
    setSessionsLoadingMore: (value) => appStore.setState(storePath('sessionsLoadingMore', value)),
    setSessionsPaginationError: (message) =>
      appStore.setState(storePath('sessionsPaginationError', message)),
    listRecycleBin: () => client.varro.recycleBin.list(),
    setRecycleBinEntries: sessionStore.setRecycleBinEntries,
    setRecycleBinLoadError: (message) =>
      appStore.setState(storePath('recycleBinLoadError', message)),
    loadSessionStatuses: () => client.session.status(),
    setSessionStatuses: sessionStore.setSessionStatuses,
    getSessions: () => appStore.state.sessions,
    clearQueuedMessagesForSession,
    updateUsageLimitState: deps.updateUsageLimitState,
    logError: deps.logError,
  });
}

export type SessionLoadOptions = {
  fresh?: boolean;
  /** The loaded sessions belong to another history scope, so the new one may well be empty. */
  scopeChanged?: boolean;
};

export function createDataLoaderOperations(deps: {
  listMcpStatus(): Promise<Record<string, McpStatus> | null | undefined>;
  listMcpDefaults(): Promise<McpDefaults>;
  setMcpDefaults(defaults: McpDefaults): void;
  setMcpStatus(status: Record<string, McpStatus>): void;
  getActiveSessionId(): string | null;
  getComposerSessionId(): string | null;
  /** Lets a new chat follow its agent's configured model once the catalog can resolve it. */
  syncNewChatAgentModel?(replacedAgent?: string | null): void;
  getSelectedMcpsForSession(sessionId: string): string[] | null | undefined;
  setSelectedMcpsForSession(sessionId: string, names: string[]): void;
  listQuestions(): Promise<PendingAttentionSnapshot<QuestionRequest>>;
  setQuestions(questions: QuestionRequest[]): void;
  getQuestions(): QuestionRequest[];
  /** Sessions owning visible permission prompts, including grouped members. */
  getPendingPermissionSessionIds?(): string[];
  listAgents(): Promise<Agent[]>;
  getSelectedAgent(): string | null;
  /** Whether the agent only stands in for a new chat's default that was not listed yet. */
  isProvisionalAgentSelection?(agent: string | null): boolean;
  getSelectedAgentForSession(sessionId: string): string | null;
  getPersistedSelectedAgent(): string | null;
  hydrateSessionSelectedAgents(agents: Record<string, string>): void;
  setAllAgents(agents: Agent[]): void;
  setPrimaryAgents(agents: Agent[]): void;
  setSelectedAgent(
    agent: string | null,
    options: {
      sessionId?: string | null;
      persistGlobal: boolean;
      updateSelection?: boolean;
      publishHost?: boolean;
      provisional?: boolean;
    }
  ): void;
  listCommands(): Promise<Command[] | null | undefined>;
  setCommands(commands: Command[]): void;
  listProviders(signal?: AbortSignal): Promise<{
    providers: Provider[];
    default?: Record<string, string>;
    defaultModel?: SelectedModel | null;
  }>;
  readStartupDiagnostics?(signal: AbortSignal): Promise<StartupAddonFailure[]>;
  setProvidersLoaded(value: boolean): void;
  /** Persisted across reloads so a fresh webview also confirms an empty first catalog. */
  hadConnectedProviders?(): boolean;
  /** Records provider catalog changes so transient empty catalogs can be traced in the output log. */
  logInfo?(message: string): void;
  setProviders(
    providers: Provider[],
    defaults?: Record<string, string>,
    newlyConnectedProviderIDs?: readonly string[]
  ): void;
  setProviderDefaults(defaults: Record<string, string>): void;
  getSelectedModel(): SelectedModel | null;
  getLastSelectedModel?(): SelectedModel | null;
  getSelectedModelForSession(sessionId: string): SelectedModel | null;
  setSelectedModel(
    model: SelectedModel | null,
    options?: { sessionId?: string | null; persistGlobal?: boolean; rememberLastSelected?: boolean }
  ): void;
  loadProviderLimit(providerID: string, modelID?: string | null): Promise<ProviderLimitStatus>;
  setProviderLimit(
    providerID: string,
    modelID: string | null | undefined,
    limit: ProviderLimitStatus
  ): void;
  listProviderAuthMethods(): Promise<ProviderAuthMethodsByProvider>;
  setProviderAuthMethods(methods: ProviderAuthMethodsByProvider): void;
  listWorkspaceStatuses(): Promise<WorkspaceStatusEntry[]>;
  setWorkspaceStatuses(entries: WorkspaceStatusEntry[]): void;
  finishWorkspaceCatalogReload(): void;
  listSessions(limit?: number): Promise<Session[] | SessionListPage>;
  applySessions(sessions: Session[], complete: boolean): void;
  setSessionsLoadError?(message: string | null): void;
  setSessionsHasMore?(value: boolean): void;
  setSessionsLoadingMore?(value: boolean): void;
  setSessionsPaginationError?(message: string | null): void;
  listRecycleBin(): Promise<RecycleBinEntry[] | null | undefined>;
  setRecycleBinEntries(entries: RecycleBinEntry[]): void;
  setRecycleBinLoadError?(message: string | null): void;
  loadSessionStatuses(): Promise<Record<string, SessionStatus>>;
  setSessionStatuses(
    statuses: Record<string, SessionStatus>,
    options?: SessionStatusSnapshotOptions
  ): Record<string, SessionStatus> | null;
  getSessions(): Session[];
  clearQueuedMessagesForSession(sessionId: string): void;
  updateUsageLimitState(
    sessionId: string,
    status: SessionStatus | null | undefined,
    messages?: Array<unknown>
  ): void;
  logError: Logger;
}) {
  let emptySessionSnapshotCount = 0;
  let requestedSessionLimit = SESSION_PAGE_SIZE;
  let workspaceGeneration = 0;
  let mcpLoadGeneration = 0;
  let questionLoadGeneration = 0;
  let sessionLoadGeneration = 0;
  let agentLoadGeneration = 0;
  let commandLoadGeneration = 0;
  let providerLoadGeneration = 0;
  let compatibilityLoadGeneration = 0;
  let recycleBinLoadGeneration = 0;
  let loadedRecycleBinGeneration = -1;
  let inFlightMcpLoad: { sessionId: string | null; promise: Promise<boolean> } | null = null;
  let inFlightSessionPageLoad: Promise<void> | null = null;
  let inFlightSessionLoad: Promise<boolean | undefined> | null = null;
  let queuedSessionLoad: Promise<boolean | undefined> | null = null;
  let inFlightQuestionLoad: Promise<boolean> | null = null;
  let inFlightCatalogReload: Promise<boolean> | null = null;
  let latestAgentLoad: Promise<boolean> | null = null;
  let latestCommandLoad: Promise<boolean> | null = null;
  let latestProviderLoad: Promise<boolean> | null = null;
  let startupCatalog: StartupCatalogReload | null = null;
  let startupCatalogError: string | null = null;
  let knownProviderIDs: Set<string> | null = null;
  let hasAppliedProviders = deps.hadConnectedProviders?.() ?? false;
  let appliedProviderIDs: string | null = null;
  const questionSnapshots = createMutationAwareSnapshotReconciler(deps.getQuestions);
  const sessionSnapshots = createMutationAwareSnapshotReconciler(deps.getSessions);

  const shouldApplySessionsSnapshot = (sessions: Session[]) => {
    if (sessions.length > 0 || deps.getSessions().length === 0) {
      emptySessionSnapshotCount = 0;
      return true;
    }

    emptySessionSnapshotCount += 1;
    if (emptySessionSnapshotCount < EMPTY_SESSION_SNAPSHOT_CONFIRMATIONS) {
      return false;
    }

    emptySessionSnapshotCount = 0;
    return true;
  };

  const loadMcps = (options?: { fresh?: boolean }) => {
    const sessionId = deps.getActiveSessionId();
    if (!options?.fresh && inFlightMcpLoad?.sessionId === sessionId) {
      return inFlightMcpLoad.promise;
    }
    const workspace = workspaceGeneration;
    const generation = ++mcpLoadGeneration;
    const request = loadMcpsWithDependencies(
      deps,
      deps.logError,
      () => workspace === workspaceGeneration && generation === mcpLoadGeneration
    );
    const tracked = request.finally(() => {
      if (inFlightMcpLoad?.promise === tracked) inFlightMcpLoad = null;
    });
    inFlightMcpLoad = { sessionId, promise: tracked };
    return tracked;
  };

  const performQuestionLoad = async () => {
    const workspace = workspaceGeneration;
    const generation = ++questionLoadGeneration;
    const mutationBaseline = questionSnapshots.captureBaseline();
    return await loadQuestionsWithDependencies(
      {
        listQuestions: async () => {
          const snapshot = await deps.listQuestions();
          if (Array.isArray(snapshot)) return snapshot;
          const unavailable = new Set(snapshot.unavailableSessionIDs);
          const received = new Set(snapshot.items.map((item) => item.id));
          // Keep drafts and unanswered questions out of the resolved-ID tombstones.
          return [
            ...snapshot.items,
            ...[...mutationBaseline.values()].filter(
              (item) => unavailable.has(item.sessionID) && !received.has(item.id)
            ),
          ];
        },
        setQuestions: (questions) => {
          deps.setQuestions(questionSnapshots.reconcile(questions, mutationBaseline));
        },
      },
      deps.logError,
      () => workspace === workspaceGeneration && generation === questionLoadGeneration
    );
  };

  const loadQuestions = () => {
    if (inFlightQuestionLoad) return inFlightQuestionLoad;
    const request = performQuestionLoad().finally(() => {
      if (inFlightQuestionLoad === request) inFlightQuestionLoad = null;
    });
    inFlightQuestionLoad = request;
    return request;
  };

  // A fresh server emits catalog events while its first workspace requests run,
  // and each event starts a newer routing load. A superseded load applies
  // nothing, so its waiters (startup readiness) inherit the newer load's outcome
  // instead of reporting a failure. Only a workspace change ends that chain.
  const inheritSupersededLoad = (
    request: Promise<boolean>,
    workspace: number,
    isLatest: () => boolean,
    latest: () => Promise<boolean> | null
  ) =>
    request.then((loaded) =>
      loaded || isLatest() || workspace !== workspaceGeneration ? loaded : (latest() ?? false)
    );

  const loadAgents = (): Promise<boolean> => {
    const workspace = workspaceGeneration;
    const generation = ++agentLoadGeneration;
    const isLatest = () => workspace === workspaceGeneration && generation === agentLoadGeneration;
    let replacedAgent: string | null = null;
    const request = inheritSupersededLoad(
      loadAgentsWithDependencies(
        {
          ...deps,
          setSelectedAgent: (agent, options) => {
            replacedAgent = deps.getSelectedAgent();
            deps.setSelectedAgent(agent, options);
          },
        },
        deps.logError,
        isLatest
      ).then((loaded) => {
        if (loaded && isLatest()) deps.syncNewChatAgentModel?.(replacedAgent);
        return loaded;
      }),
      workspace,
      isLatest,
      () => latestAgentLoad
    );
    latestAgentLoad = request;
    return request;
  };

  const loadCommands = (): Promise<boolean> => {
    const workspace = workspaceGeneration;
    const generation = ++commandLoadGeneration;
    const isLatest = () =>
      workspace === workspaceGeneration && generation === commandLoadGeneration;
    const request = inheritSupersededLoad(
      loadCommandsWithDependencies(deps, deps.logError, isLatest),
      workspace,
      isLatest,
      () => latestCommandLoad
    );
    latestCommandLoad = request;
    return request;
  };

  const loadProviders = (parentSignal = startupCatalog?.controller.signal): Promise<boolean> => {
    const controller = new AbortController();
    const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : undefined;
    const workspace = workspaceGeneration;
    const startup = startupCatalog;
    const generation = ++providerLoadGeneration;
    const isLatest = () =>
      workspace === workspaceGeneration && generation === providerLoadGeneration;
    const isCurrent = () => isLatest() && !signal?.aborted;
    const request = inheritSupersededLoad(
      loadProvidersWithDependencies(
        {
          ...deps,
          listProviders: async () => {
            for (let read = 1; ; read += 1) {
              const response = await deps.listProviders(signal);
              if (response.providers.length === 0 && isCurrent()) {
                deps.logInfo?.(
                  hasAppliedProviders
                    ? `Provider catalog returned no providers (read ${read} of ${EMPTY_PROVIDER_CATALOG_READS})`
                    : 'Provider catalog returned no providers'
                );
              }
              if (
                response.providers.length > 0 ||
                !hasAppliedProviders ||
                read >= EMPTY_PROVIDER_CATALOG_READS ||
                !isCurrent()
              ) {
                return response;
              }
              await waitForCatalogRetry(
                signal ?? controller.signal,
                EMPTY_PROVIDER_CATALOG_RETRY_MS
              );
              if (!isCurrent()) return response;
            }
          },
          setProviders: (providers, defaults) => {
            hasAppliedProviders = providers.length > 0;
            const providerIDs = providers.map((provider) => provider.id).join(', ') || 'none';
            if (providerIDs !== appliedProviderIDs) {
              deps.logInfo?.(
                `Provider catalog applied: ${providers.length} provider${providers.length === 1 ? '' : 's'} (${providerIDs})`
              );
              appliedProviderIDs = providerIDs;
            }
            const knownProviders = knownProviderIDs;
            const newlyConnectedProviderIDs = knownProviders
              ? providers
                  .filter((provider) => !knownProviders.has(provider.id))
                  .map((provider) => provider.id)
              : [];
            deps.setProviders(providers, defaults, newlyConnectedProviderIDs);
            knownProviderIDs ??= new Set();
            for (const provider of providers) knownProviderIDs.add(provider.id);
          },
        },
        (context, error) => {
          if (startup && isCurrent()) {
            startup.activationError = isPluginActivationPending(error) ? error : null;
            if (startup.activationError) startup.onWaitingForPlugins?.(true);
            if (startup.activationError && !startup.diagnosticRead && deps.readStartupDiagnostics) {
              startup.diagnosticRead = withStartupDeadline(
                (diagnosticSignal) => deps.readStartupDiagnostics!(diagnosticSignal),
                1_500,
                'Startup addon warning',
                startup.controller.signal
              )
                .then((failures) => {
                  if (startupCatalog !== startup || startup.controller.signal.aborted) return;
                  startup.addonWarning = formatStartupAddonFailures(failures);
                  startup.onAddonWarning?.(startup.addonWarning);
                })
                .catch(() => {
                  // Optional failure inventory must never delay or fail essential startup.
                });
            }
          }
          deps.logError(context, error);
        },
        isCurrent
      )
        .then((loaded) => {
          if (loaded && isCurrent()) deps.syncNewChatAgentModel?.();
          return loaded;
        })
        .finally(() => controller.abort()),
      workspace,
      isLatest,
      () => latestProviderLoad
    );
    latestProviderLoad = request;
    return request;
  };

  const refreshRoutingState = async () => {
    await Promise.all([loadAgents(), loadCommands(), loadProviders()]);
  };

  const performWorkspaceCatalogReload = async (signal?: AbortSignal) => {
    const workspace = workspaceGeneration;
    let agentsLoaded = false;
    let commandsLoaded = false;
    let providersLoaded = false;

    for (let attempt = 0; ; attempt += 1) {
      signal?.throwIfAborted();
      [agentsLoaded, commandsLoaded, providersLoaded] = await Promise.all([
        agentsLoaded ? true : runWorkspaceCatalogLoadWithTimeout(loadAgents),
        commandsLoaded ? true : runWorkspaceCatalogLoadWithTimeout(loadCommands),
        providersLoaded
          ? true
          : signal
            ? withStartupDeadline(
                (requestSignal) => loadProviders(requestSignal),
                WORKSPACE_CATALOG_LOAD_TIMEOUT_MS,
                'Provider catalog',
                signal
              ).catch(() => false)
            : runWorkspaceCatalogLoadWithTimeout(loadProviders),
      ]);
      if (workspace !== workspaceGeneration) return false;
      signal?.throwIfAborted();
      if (agentsLoaded && commandsLoaded && providersLoaded) break;
      if (signal && agentsLoaded && commandsLoaded && startupCatalog?.activationError) {
        await waitForCatalogRetry(signal, STARTUP_CATALOG_RETRY_MS);
        continue;
      }
      if (attempt + 1 >= WORKSPACE_CATALOG_RELOAD_ATTEMPTS) break;
    }

    if (workspace !== workspaceGeneration) return false;
    const loaded = agentsLoaded && commandsLoaded && providersLoaded;
    if (loaded) deps.finishWorkspaceCatalogReload();
    return loaded;
  };

  const reloadWorkspaceCatalogs = (options?: {
    startup?: boolean;
    onWaitingForPlugins?: (waiting: boolean) => void;
    onAddonWarning?: (warning: string | null) => void;
  }) => {
    if (inFlightCatalogReload) return inFlightCatalogReload;
    const workspace = workspaceGeneration;
    const startup: StartupCatalogReload | null = options?.startup
      ? {
          controller: new AbortController(),
          activationError: null,
          onWaitingForPlugins: options.onWaitingForPlugins,
          onAddonWarning: options.onAddonWarning,
        }
      : null;
    startupCatalog = startup;
    startupCatalogError = null;
    const operation = startup
      ? withStartupDeadline(
          async (signal) => {
            // Event-driven provider refreshes share startup's cancellation and error owner.
            const abort = () => startup.controller.abort(signal.reason);
            signal.addEventListener('abort', abort, { once: true });
            try {
              return await performWorkspaceCatalogReload(signal);
            } finally {
              signal.removeEventListener('abort', abort);
            }
          },
          STARTUP_CATALOG_TIMEOUT_MS,
          'Startup routing catalogs',
          startup.controller.signal
        ).catch(() => false)
      : performWorkspaceCatalogReload();
    const request = operation
      .then((loaded) => {
        if (workspace === workspaceGeneration && !loaded && startup?.activationError)
          startupCatalogError = [startup.activationError.message, startup.addonWarning]
            .filter(Boolean)
            .join('. ');
        return loaded;
      })
      .finally(() => {
        if (startupCatalog === startup) {
          startupCatalog = null;
          startup?.controller.abort();
          if (workspace === workspaceGeneration) startup?.onWaitingForPlugins?.(false);
        }
        if (inFlightCatalogReload === request) inFlightCatalogReload = null;
      });
    inFlightCatalogReload = request;
    return request;
  };

  const refreshProviderLimit = async (providerID: string, modelID?: string | null) => {
    const workspace = workspaceGeneration;
    await refreshProviderLimitWithDependencies(
      deps,
      providerID,
      modelID,
      deps.logError,
      () => workspace === workspaceGeneration
    );
  };

  const loadCompatibilityState = async () => {
    const workspace = workspaceGeneration;
    const generation = ++compatibilityLoadGeneration;
    const isCurrent = () =>
      workspace === workspaceGeneration && generation === compatibilityLoadGeneration;
    await Promise.all([
      loadProviderAuthMethodsWithDependencies(deps, deps.logError, isCurrent),
      loadWorkspaceStatusesWithDependencies(deps, deps.logError, isCurrent),
    ]);
  };

  const performSessionLoad = async (
    pagination: boolean,
    confirmEmpty = false
  ): Promise<boolean | undefined> => {
    const workspace = workspaceGeneration;
    const generation = ++sessionLoadGeneration;
    const mutationBaseline = sessionSnapshots.captureBaseline();
    let partialLoadError: string | null = null;
    // Chats loaded earlier from other worktrees stay, because this page cannot list them.
    let folderOnly = false;
    let emptySnapshotUnconfirmed = false;
    const loaded = await loadSessionsWithDependencies(
      {
        listSessions: async () => {
          const page = await deps.listSessions(requestedSessionLimit);
          folderOnly = !Array.isArray(page) && page.folderOnly === true;
          return page;
        },
        shouldApplySessionsSnapshot: (sessions, hasMore, incomplete) => {
          const apply =
            folderOnly || incomplete || hasMore || shouldApplySessionsSnapshot(sessions);
          emptySnapshotUnconfirmed = !apply;
          return apply;
        },
        applySessions: (sessions, hasMore, incomplete, unavailableDirectories) => {
          partialLoadError = incomplete
            ? unavailableDirectories.length > 0
              ? `Could not load sessions from: ${unavailableDirectories.join(', ')}`
              : 'Some workspace folders could not be loaded'
            : null;
          const reconciled = sessionSnapshots.reconcile(sessions, mutationBaseline);
          const retainedIds = new Set(reconciled.map((session) => session.id));
          const shouldRetainPreviousSession = (session: Session) =>
            hasMore ||
            folderOnly ||
            (incomplete && reconciled.length === 0) ||
            (unavailableDirectories.length > 0
              ? unavailableDirectories.some(
                  (directory) =>
                    getRelativePathWithinWorkspace(session.directory, directory) !== null
                )
              : incomplete);
          // The catalog lists a moved conversation through its retained link, but never the
          // subagents running in its destination. Keep loaded ones only while they still share
          // the conversation's current location and are in use: the active conversation, or the
          // chain to a session with a pending question or permission. A pruned owner would let
          // its permission read as unknown and show in whichever conversation is open, and a
          // pruned intermediate parent would detach a pending prompt from its tree. Others are
          // pruned and loaded again on demand, so a missed deletion or move does not survive
          // every reload.
          const listedById = new Map(reconciled.map((session) => [session.id, session]));
          const previousById = new Map(deps.getSessions().map((session) => [session.id, session]));
          /** Omitted loaded sessions from this one up to its listed moved conversation. */
          const movedConversationChainFor = (sessionId: string) => {
            const chain: Session[] = [];
            const visited = new Set<string>();
            let current = previousById.get(sessionId);
            while (current?.parentID && !visited.has(current.id)) {
              visited.add(current.id);
              chain.push(current);
              const listed = listedById.get(current.parentID);
              if (listed) {
                return listed.transfer &&
                  chain.every((item) => isSameWorkspacePath(item.directory, listed.directory))
                  ? { rootId: listed.id, chain }
                  : undefined;
              }
              current = previousById.get(current.parentID);
            }
            return undefined;
          };
          const activeSessionId = deps.getActiveSessionId();
          const activeRootId =
            (activeSessionId && movedConversationChainFor(activeSessionId)?.rootId) ??
            activeSessionId;
          const pendingChainIds = new Set(
            [
              ...deps.getQuestions().map((question) => question.sessionID),
              ...(deps.getPendingPermissionSessionIds?.() ?? []),
            ].flatMap(
              (sessionId) =>
                movedConversationChainFor(sessionId)?.chain.map((session) => session.id) ?? []
            )
          );
          const isMovedConversationSubagent = (session: Session) =>
            pendingChainIds.has(session.id) ||
            Boolean(activeRootId && movedConversationChainFor(session.id)?.rootId === activeRootId);
          const nextSessions = [
            ...reconciled,
            ...deps
              .getSessions()
              .filter(
                (session) =>
                  !retainedIds.has(session.id) &&
                  (((hasMore || incomplete || folderOnly) &&
                    shouldRetainPreviousSession(session)) ||
                    isMovedConversationSubagent(session))
              ),
          ];
          if (!hasMore) {
            const nextSessionIds = new Set(nextSessions.map((session) => session.id));
            for (const current of deps.getSessions()) {
              if (!nextSessionIds.has(current.id)) deps.clearQueuedMessagesForSession(current.id);
            }
          }
          deps.hydrateSessionSelectedAgents(
            Object.fromEntries(
              nextSessions.flatMap((session) =>
                session.agent ? [[session.id, session.agent] as const] : []
              )
            )
          );
          deps.applySessions(nextSessions, !hasMore && !incomplete && !folderOnly);
          deps.setSessionsHasMore?.(hasMore);
        },
      },
      deps.logError,
      () => workspace === workspaceGeneration && generation === sessionLoadGeneration
    );
    if (workspace !== workspaceGeneration || generation !== sessionLoadGeneration) return;
    // Nothing else reloads the list soon, so check right away whether it is really empty.
    if (confirmEmpty && emptySnapshotUnconfirmed) return performSessionLoad(pagination);
    if (loaded) deps.setSessionsLoadError?.(partialLoadError);
    if (pagination) {
      deps.setSessionsPaginationError?.(loaded ? null : 'Failed to load more sessions');
    } else {
      if (!loaded) deps.setSessionsLoadError?.('Failed to load sessions');
      if (loaded) deps.setSessionsPaginationError?.(null);
    }
    return loaded && !partialLoadError;
  };

  const loadSessions = (options?: SessionLoadOptions) => {
    // A load that started before a scope change lists the previous scope.
    if (inFlightSessionLoad && !options?.fresh && !options?.scopeChanged)
      return inFlightSessionLoad;
    if (options?.scopeChanged) emptySessionSnapshotCount = 0;
    const request = performSessionLoad(false, options?.scopeChanged).finally(() => {
      if (inFlightSessionLoad === request) inFlightSessionLoad = null;
    });
    inFlightSessionLoad = request;
    return request;
  };

  // A load already in flight may have read the server before a change it was told about. Its
  // callers still get its result, then one follow-up load replaces it for every such change.
  const reloadSessionsAfterChange = () => {
    const current = inFlightSessionLoad;
    if (!current) return loadSessions();
    if (queuedSessionLoad) return queuedSessionLoad;
    const workspace = workspaceGeneration;
    const settled = () => undefined;
    const queued = current.then(settled, settled).then(() => {
      if (queuedSessionLoad === queued) queuedSessionLoad = null;
      return workspace === workspaceGeneration ? loadSessions() : undefined;
    });
    queuedSessionLoad = queued;
    return queued;
  };

  const loadEssentialSnapshots = async (options?: {
    onWaitingForPlugins?: (waiting: boolean) => void;
    onAddonWarning?: (warning: string | null) => void;
  }) => {
    const workspace = workspaceGeneration;
    const results = await Promise.all([
      loadSessions(),
      reloadWorkspaceCatalogs({
        startup: true,
        onWaitingForPlugins: options?.onWaitingForPlugins,
        onAddonWarning: options?.onAddonWarning,
      }),
      loadQuestions(),
    ]);
    if (workspace !== workspaceGeneration) return { state: 'superseded' as const, failed: [] };
    const failed = ['sessions', 'routing catalogs', 'pending questions'].filter(
      (_, index) => results[index] !== true
    );
    const result: EssentialSnapshotReadiness = {
      state: failed.length ? ('failed' as const) : ('loaded' as const),
      failed,
    };
    if (failed.includes('routing catalogs') && startupCatalogError)
      result.error = startupCatalogError;
    return result;
  };

  const loadMoreSessions = () => {
    if (inFlightSessionPageLoad) return inFlightSessionPageLoad;
    const previousLimit = requestedSessionLimit;
    const nextLimit = Math.min(previousLimit + SESSION_PAGE_SIZE, MAX_SESSION_PAGE_LIMIT);
    if (nextLimit === previousLimit) {
      deps.setSessionsHasMore?.(false);
      return Promise.resolve();
    }
    const workspace = workspaceGeneration;
    const loadPage = async () => {
      // The session list asks for the next page while the load that reported it is still settling.
      // Starting now would supersede that load and fail a startup waiting for it.
      let pending = queuedSessionLoad ?? inFlightSessionLoad;
      while (pending) {
        await pending.catch(() => undefined);
        if (workspace !== workspaceGeneration) return;
        pending = queuedSessionLoad ?? inFlightSessionLoad;
      }
      requestedSessionLimit = nextLimit;
      const loaded = await performSessionLoad(true);
      if (loaded === false && requestedSessionLimit === nextLimit) {
        requestedSessionLimit = previousLimit;
      }
    };
    deps.setSessionsLoadingMore?.(true);
    deps.setSessionsPaginationError?.(null);
    const request = loadPage().finally(() => {
      if (inFlightSessionPageLoad !== request) return;
      inFlightSessionPageLoad = null;
      deps.setSessionsLoadingMore?.(false);
    });
    inFlightSessionPageLoad = request;
    return request;
  };

  const loadRecycleBin = async () => {
    const workspace = workspaceGeneration;
    const generation = ++recycleBinLoadGeneration;
    const loaded = await loadRecycleBinWithDependencies(
      deps,
      deps.logError,
      () => workspace === workspaceGeneration && generation === recycleBinLoadGeneration
    );
    if (workspace !== workspaceGeneration || generation !== recycleBinLoadGeneration) return;
    deps.setRecycleBinLoadError?.(loaded ? null : 'Failed to load the recycle bin');
    if (loaded) loadedRecycleBinGeneration = generation;
  };

  /** Whether the latest bin load has finished successfully. */
  const isRecycleBinCurrent = () => loadedRecycleBinGeneration === recycleBinLoadGeneration;

  const hydrateSessionStatuses = async () => {
    const workspace = workspaceGeneration;
    await hydrateSessionStatusesWithDependencies(
      {
        loadSessionStatuses: deps.loadSessionStatuses,
        setSessionStatuses: deps.setSessionStatuses,
        getSessions: deps.getSessions,
        updateUsageLimitState: deps.updateUsageLimitState,
      },
      deps.logError,
      () => workspace === workspaceGeneration
    );
  };

  const invalidateWorkspace = (options?: { preserveSessionCatalog?: boolean }) => {
    workspaceGeneration += 1;
    startupCatalog?.controller.abort();
    startupCatalog = null;
    startupCatalogError = null;
    mcpLoadGeneration += 1;
    questionLoadGeneration += 1;
    sessionLoadGeneration += 1;
    agentLoadGeneration += 1;
    commandLoadGeneration += 1;
    providerLoadGeneration += 1;
    compatibilityLoadGeneration += 1;
    recycleBinLoadGeneration += 1;
    if (!options?.preserveSessionCatalog) {
      emptySessionSnapshotCount = 0;
      requestedSessionLimit = SESSION_PAGE_SIZE;
    }
    inFlightMcpLoad = null;
    inFlightSessionPageLoad = null;
    inFlightSessionLoad = null;
    queuedSessionLoad = null;
    inFlightQuestionLoad = null;
    inFlightCatalogReload = null;
    latestAgentLoad = null;
    latestCommandLoad = null;
    latestProviderLoad = null;
    deps.setSessionsLoadingMore?.(false);
    deps.setSessionsPaginationError?.(null);
  };

  return {
    loadMcps,
    loadQuestions,
    loadAgents,
    loadCommands,
    loadProviders,
    refreshRoutingState,
    reloadWorkspaceCatalogs,
    refreshProviderLimit,
    loadCompatibilityState,
    loadSessions,
    reloadSessionsAfterChange,
    loadEssentialSnapshots,
    loadMoreSessions,
    loadRecycleBin,
    isRecycleBinCurrent,
    hydrateSessionStatuses,
    invalidateWorkspace,
  };
}

async function runWorkspaceCatalogLoadWithTimeout(load: () => Promise<boolean>) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      load().catch(() => false),
      new Promise<false>((resolve) => {
        timeout = setTimeout(() => resolve(false), WORKSPACE_CATALOG_LOAD_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

function waitForCatalogRetry(signal: AbortSignal, delayMs: number): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, delayMs);
    signal.addEventListener('abort', abort, { once: true });
  });
}

function createMutationAwareSnapshotReconciler<T extends { id: string }>(getCurrent: () => T[]) {
  const captureBaseline = () => new Map(getCurrent().map((item) => [item.id, item]));

  const reconcile = (snapshot: T[], baseline: Map<string, T>) => {
    const current = getCurrent();
    const currentById = new Map(current.map((item) => [item.id, item]));
    const locallyRemovedIds = new Set([...baseline.keys()].filter((id) => !currentById.has(id)));
    const locallyAddedOrReplaced = current.filter(
      (item) => !baseline.has(item.id) || baseline.get(item.id) !== item
    );
    const locallyChangedIds = new Set([
      ...locallyRemovedIds,
      ...locallyAddedOrReplaced.map((item) => item.id),
    ]);

    return [
      ...snapshot.filter((item) => !locallyChangedIds.has(item.id)),
      ...locallyAddedOrReplaced,
    ];
  };

  return { captureBaseline, reconcile };
}

export async function loadProviderAuthMethodsWithDependencies(
  deps: {
    listProviderAuthMethods(): Promise<ProviderAuthMethodsByProvider>;
    setProviderAuthMethods(methods: ProviderAuthMethodsByProvider): void;
  },
  logError: Logger,
  isCurrent: () => boolean = () => true
) {
  await runLoad(
    'loadProviderAuthMethods',
    deps.listProviderAuthMethods,
    (methods) => deps.setProviderAuthMethods(methods || {}),
    logError,
    isCurrent
  );
}

export async function loadWorkspaceStatusesWithDependencies(
  deps: {
    listWorkspaceStatuses(): Promise<WorkspaceStatusEntry[]>;
    setWorkspaceStatuses(entries: WorkspaceStatusEntry[]): void;
  },
  logError: Logger,
  isCurrent: () => boolean = () => true
) {
  await runLoad(
    'loadWorkspaceStatuses',
    deps.listWorkspaceStatuses,
    (entries) => deps.setWorkspaceStatuses(entries || []),
    logError,
    isCurrent
  );
}

export async function loadMcpsWithDependencies(
  deps: {
    listMcpStatus(): Promise<Record<string, McpStatus> | null | undefined>;
    listMcpDefaults(): Promise<McpDefaults>;
    setMcpDefaults(defaults: McpDefaults): void;
    setMcpStatus(status: Record<string, McpStatus>): void;
  },
  logError: Logger,
  isCurrent: () => boolean = () => true
) {
  try {
    const [status, defaults] = await Promise.all([deps.listMcpStatus(), deps.listMcpDefaults()]);
    if (!isCurrent()) return false;
    deps.setMcpDefaults(defaults);
    deps.setMcpStatus(status || {});
    return true;
  } catch (err) {
    if (isCurrent()) logError('loadMcps', err);
    return false;
  }
}

export async function loadQuestionsWithDependencies(
  deps: {
    listQuestions(): Promise<QuestionRequest[]>;
    setQuestions(questions: QuestionRequest[]): void;
  },
  logError: Logger,
  isCurrent: () => boolean = () => true
) {
  try {
    const questions = await deps.listQuestions();
    if (!isCurrent()) return false;
    deps.setQuestions(questions);
    return true;
  } catch (err) {
    if (isCurrent()) logError('loadQuestions', err);
    return false;
  }
}

export async function loadAgentsWithDependencies(
  deps: {
    listAgents(): Promise<Agent[]>;
    getActiveSessionId(): string | null;
    getSelectedAgent(): string | null;
    isProvisionalAgentSelection?(agent: string | null): boolean;
    getSelectedAgentForSession(sessionId: string): string | null;
    getPersistedSelectedAgent(): string | null;
    setAllAgents(agents: Agent[]): void;
    setPrimaryAgents(agents: Agent[]): void;
    setSelectedAgent(
      agent: string | null,
      options: { sessionId?: string | null; persistGlobal: boolean; provisional?: boolean }
    ): void;
  },
  logError: Logger,
  isCurrent: () => boolean = () => true
) {
  try {
    const loadedAgents = await deps.listAgents();
    if (!isCurrent()) return false;
    const activeSessionId = deps.getActiveSessionId();
    const selectedAgent = deps.getSelectedAgent();
    const routingState = reconcileLoadedAgents({
      loadedAgents,
      activeSessionId,
      selectedAgent,
      selectedAgentProvisional: deps.isProvisionalAgentSelection?.(selectedAgent),
      sessionSelectedAgent: activeSessionId
        ? deps.getSelectedAgentForSession(activeSessionId)
        : null,
      persistedSelectedAgent: deps.getPersistedSelectedAgent(),
    });

    deps.setAllAgents(routingState.visibleAgents);
    deps.setPrimaryAgents(routingState.primaryAgents);
    if (routingState.nextSelectedAgent) {
      deps.setSelectedAgent(
        routingState.nextSelectedAgent.value,
        routingState.nextSelectedAgent.options
      );
    }
    return true;
  } catch (err) {
    if (isCurrent()) logError('loadAgents', err);
    return false;
  }
}

export async function loadCommandsWithDependencies(
  deps: {
    listCommands(): Promise<Command[] | null | undefined>;
    setCommands(commands: Command[]): void;
  },
  logError: Logger,
  isCurrent: () => boolean = () => true
) {
  return await runLoad(
    'loadCommands',
    deps.listCommands,
    (commands) => deps.setCommands(commands || []),
    logError,
    isCurrent
  );
}

export async function loadProvidersWithDependencies(
  deps: {
    listProviders(): Promise<{
      providers: Provider[];
      default?: Record<string, string>;
      defaultModel?: SelectedModel | null;
    }>;
    setProvidersLoaded(value: boolean): void;
    setProviders(providers: Provider[], defaults?: Record<string, string>): void;
    setProviderDefaults(defaults: Record<string, string>): void;
    getSelectedModel(): SelectedModel | null;
    getLastSelectedModel?(): SelectedModel | null;
    getSelectedModelForSession?(sessionId: string): SelectedModel | null;
    getComposerSessionId?(): string | null;
    setSelectedModel(
      model: SelectedModel | null,
      options?: {
        sessionId?: string | null;
        persistGlobal?: boolean;
        rememberLastSelected?: boolean;
      }
    ): void;
  },
  logError: Logger,
  isCurrent: () => boolean = () => true
) {
  deps.setProvidersLoaded(false);
  try {
    const res = await deps.listProviders();
    if (!isCurrent()) return false;
    const providers = res.providers.map((provider) =>
      provider.id === 'openai'
        ? {
            ...provider,
            models: Object.fromEntries(
              Object.entries(provider.models).filter(([, model]) => {
                const name = model.name.trim();
                return !/\bpro$/i.test(name) && !/^gpt-5\.6(?: fast)?$/i.test(name);
              })
            ),
          }
        : provider
    );
    const providerDefaults = { ...res.default };
    const openAiDefault = providerDefaults.openai;
    const openAiProvider = providers.find((provider) => provider.id === 'openai');
    if (openAiDefault && !openAiProvider?.models[openAiDefault]) {
      delete providerDefaults.openai;
    }
    deps.setProviders(providers, providerDefaults);
    deps.setProviderDefaults(providerDefaults);
    deps.setProvidersLoaded(true);

    const composerSessionId = deps.getComposerSessionId?.() ?? null;
    const currentSelectedModel = deps.getSelectedModel();
    const sessionSelectedModel = composerSessionId
      ? (deps.getSelectedModelForSession?.(composerSessionId) ?? null)
      : null;
    const routingState = reconcileLoadedProviders({
      selectedModel: sessionSelectedModel ?? currentSelectedModel,
      providers,
      providerDefaults,
      defaultModel: res.defaultModel,
      lastSelectedModel: composerSessionId ? null : deps.getLastSelectedModel?.(),
      allowHiddenSelectedModel: !!composerSessionId,
    });
    if (routingState.nextSelectedModel !== undefined) {
      if (composerSessionId) {
        deps.setSelectedModel(
          routingState.nextSelectedModel,
          routingState.nextSelectedModel
            ? { sessionId: composerSessionId, persistGlobal: false }
            : { persistGlobal: false }
        );
      } else {
        deps.setSelectedModel(routingState.nextSelectedModel, { rememberLastSelected: false });
      }
    } else if (composerSessionId && sessionSelectedModel) {
      deps.setSelectedModel(routingState.effectiveModel ?? sessionSelectedModel, {
        persistGlobal: false,
      });
    }
    return true;
  } catch (err) {
    if (isCurrent()) logError('loadProviders', err);
    return false;
  }
}

export async function refreshProviderLimitWithDependencies(
  deps: {
    loadProviderLimit(providerID: string, modelID?: string | null): Promise<ProviderLimitStatus>;
    setProviderLimit(
      providerID: string,
      modelID: string | null | undefined,
      limit: ProviderLimitStatus
    ): void;
  },
  providerID: string,
  modelID: string | null | undefined,
  logError: Logger,
  isCurrent: () => boolean = () => true
) {
  try {
    const limit = await deps.loadProviderLimit(providerID, modelID);
    if (isCurrent()) deps.setProviderLimit(providerID, modelID, limit);
  } catch (err) {
    if (isCurrent()) logError('loadProviderLimit', err);
  }
}

export async function loadSessionsWithDependencies(
  deps: {
    listSessions(): Promise<Session[] | SessionListPage>;
    shouldApplySessionsSnapshot?(
      sessions: Session[],
      hasMore: boolean,
      incomplete: boolean,
      unavailableDirectories: string[]
    ): boolean;
    applySessions(
      sessions: Session[],
      hasMore: boolean,
      incomplete: boolean,
      unavailableDirectories: string[]
    ): void;
  },
  logError: Logger,
  isCurrent: () => boolean = () => true
): Promise<boolean> {
  try {
    const result = await deps.listSessions();
    if (!isCurrent()) return false;
    const sessions = Array.isArray(result) ? result : result.items;
    const hasMore = Array.isArray(result) ? false : result.hasMore;
    const incomplete = Array.isArray(result) ? false : result.incomplete === true;
    const unavailableDirectories = Array.isArray(result)
      ? []
      : (result.unavailableDirectories ?? []);
    // Session reads are intentionally broad. Workspace filtering belongs in
    // applySessions(), not the transport/backend layer, to avoid platform-
    // specific path formatting mismatches from hiding valid sessions.
    if (
      deps.shouldApplySessionsSnapshot?.(sessions, hasMore, incomplete, unavailableDirectories) ===
      false
    ) {
      return true;
    }
    deps.applySessions(sessions, hasMore, incomplete, unavailableDirectories);
    return true;
  } catch (err) {
    if (isCurrent()) logError('loadSessions', err);
    return false;
  }
}

export async function loadRecycleBinWithDependencies(
  deps: {
    listRecycleBin(): Promise<RecycleBinEntry[] | null | undefined>;
    setRecycleBinEntries(entries: RecycleBinEntry[]): void;
  },
  logError: Logger,
  isCurrent: () => boolean = () => true
): Promise<boolean> {
  return await runLoad(
    'loadRecycleBin',
    deps.listRecycleBin,
    (entries) => deps.setRecycleBinEntries(entries || []),
    logError,
    isCurrent
  );
}

export async function hydrateSessionStatusesWithDependencies(
  deps: {
    loadSessionStatuses(): Promise<Record<string, SessionStatus>>;
    loadSessionStatusSnapshot?(): Promise<{
      statuses: Record<string, SessionStatus>;
      startedAt: number;
    }>;
    setSessionStatuses(
      statuses: Record<string, SessionStatus>,
      options?: SessionStatusSnapshotOptions
    ): Record<string, SessionStatus> | null;
    getSessions(): Session[];
    updateUsageLimitState(
      sessionId: string,
      status: SessionStatus | null | undefined,
      messages?: Array<unknown>
    ): void;
  },
  logError: Logger,
  isCurrent: () => boolean = () => true
) {
  try {
    const fallbackStartedAt = captureSessionStatusSnapshotTime();
    const snapshot = deps.loadSessionStatusSnapshot
      ? await deps.loadSessionStatusSnapshot()
      : { statuses: await deps.loadSessionStatuses(), startedAt: fallbackStartedAt };
    if (!isCurrent()) return false;
    const statuses = deps.setSessionStatuses(snapshot.statuses, {
      snapshotStartedAt: snapshot.startedAt,
    });
    if (!statuses) return false;
    for (const session of deps.getSessions()) {
      deps.updateUsageLimitState(session.id, statuses[session.id], []);
    }
    return true;
  } catch (err) {
    if (isCurrent()) logError('session.status', err);
    return false;
  }
}
