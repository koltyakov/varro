import { storePath } from '@solidjs/signals';
import { reconcile } from 'solid-js';
import type { Command, Provider } from '../types';
import type { SelectedModel } from './app-state-types';
import type {
  McpDefaults,
  McpStatus,
  ModelPreferences,
  ProviderLimitStatus,
} from '../../shared/protocol';
import { JEV_DECISION_PROVIDER_ID } from '../../shared/protocol';
import { EDITOR_MCP_NAMES } from '../../shared/editor-mcp';
import { readSessionAgentMetadata } from '../../shared/session-selection-metadata';
import { LARGE_MODEL_CATALOG_THRESHOLD } from '../../shared/provider-order';
import type { ProviderAuthMethodsByProvider } from '../../shared/opencode-types';
import { sessionListOwnsComposer, setState, state } from './app-state';
import { postMessage } from './bridge';
import { providerRequiresReconnection } from './provider-connection-state';
import { STORAGE_KEYS, writeStored } from './state-storage';
import {
  readInitialWebviewState,
  writeStoredSelectedModelForWorkspace,
} from './state-stored-values';
import { isActiveSessionWorking, isSessionTreeStatusWorking } from './state-session-lifecycle';
import { reconcileStoreField } from './store-reconcile';

export { LARGE_MODEL_CATALOG_THRESHOLD } from '../../shared/provider-order';
const MANAGED_MODEL_CATALOG_MARKER = '*';
const pendingAgentSelections = new Map<string, string>();
const pendingModelSelections = new Map<string, string>();
const activeTurnComposerModels = new Map<string, SelectedModel>();
// Choices made here or reported by the host. Opening a chat also writes `sessionSelectedModels`, so
// that record cannot tell a saved choice from the model a list row happened to show.
let savedSessionModels = new Map<string, SelectedModel>(
  Object.entries(readInitialWebviewState().sessionSelectedModels ?? {})
);
const activeTurnComposerAgents = new Map<string, string>();
// Choices made here or reported by the host. List rows and session events write the agent that
// last ran to `sessionSelectedAgents`, so that record cannot tell the choice from the last run.
const savedSessionAgents = new Map<string, string>();
// The visible agent while it only stands in for a new chat's default. Any other selection clears
// it, including the user picking the same agent.
let provisionalAgent: string | null = null;

export function isProvisionalAgentSelection(agent: string | null) {
  return agent !== null && agent === provisionalAgent;
}

function getProtectedSessionAgent(sessionId: string) {
  if (pendingAgentSelections.has(sessionId)) return state.sessionSelectedAgents[sessionId];
  const working =
    sessionId === state.activeSessionId
      ? isActiveSessionWorking()
      : isSessionTreeStatusWorking(sessionId);
  if (!working) activeTurnComposerAgents.delete(sessionId);
  return activeTurnComposerAgents.get(sessionId);
}

function getActiveTurnComposerModel(sessionId: string) {
  const working =
    sessionId === state.activeSessionId
      ? isActiveSessionWorking()
      : isSessionTreeStatusWorking(sessionId);
  if (!working) {
    activeTurnComposerModels.delete(sessionId);
    return null;
  }
  return activeTurnComposerModels.get(sessionId) ?? null;
}

export function getSelectedModelForSession(
  sessionId: string | null | undefined
): SelectedModel | null {
  if (!sessionId) return null;
  return state.sessionSelectedModels[sessionId] || null;
}

export function getSavedModelForSession(sessionId: string): SelectedModel | null {
  return savedSessionModels.get(sessionId) ?? null;
}

export function getModelVariantSelectionKey(providerID: string, modelID: string) {
  return `${providerID}:${modelID}`;
}

export function getStoredVariantForModel(
  providerID: string | null | undefined,
  modelID: string | null | undefined
): string | null | undefined {
  if (!providerID || !modelID) return undefined;
  return state.modelVariantSelections[getModelVariantSelectionKey(providerID, modelID)];
}

export function getSelectedAgentForSession(sessionId: string | null | undefined): string | null {
  if (!sessionId) return null;
  return state.sessionSelectedAgents[sessionId] || null;
}

/**
 * The agent to show when a chat opens. A saved choice wins over the agent that last ran, but only
 * when the session stores one: otherwise loading keeps the last agent instead of correcting it.
 */
export function getOpeningAgentForSession(sessionId: string): string | null {
  const session = state.sessions.find((item) => item.id === sessionId);
  const saved = readSessionAgentMetadata(session?.metadata)
    ? savedSessionAgents.get(sessionId)
    : undefined;
  return saved ?? getSelectedAgentForSession(sessionId);
}

export function getSelectedMcpsForSession(sessionId: string | null | undefined): string[] | null {
  const selected = sessionId ? state.sessionSelectedMcps[sessionId] : state.draftSelectedMcps;
  if (selected) return selected;
  if (!state.mcpDefaults) return null;
  return Object.entries(state.mcpDefaults.effective)
    .filter(([, enabled]) => enabled)
    .map(([name]) => name)
    .toSorted((a, b) => a.localeCompare(b));
}

export function setSelectedModel(
  model: SelectedModel | null,
  options?: {
    sessionId?: string | null;
    persistGlobal?: boolean;
    rememberLastSelected?: boolean;
    rememberVariant?: string | null;
    selectionId?: string;
    protectDuringTurn?: boolean;
    /** The session the composer is switching to, when that switch happens in this tick. */
    composerSessionId?: string | null;
  }
) {
  const persistGlobal = options?.persistGlobal ?? true;
  const preferencesBase = persistGlobal ? getModelPreferencesSnapshot() : null;
  let preferencesChanged = false;
  const sessionId = options?.sessionId;
  if (sessionId && options?.selectionId) {
    pendingModelSelections.set(sessionId, options.selectionId);
    if (model) savedSessionModels.set(sessionId, { ...model });
    else savedSessionModels.delete(sessionId);
  }
  if (sessionId) {
    const activeTurnModel = getActiveTurnComposerModel(sessionId);
    if (options?.selectionId && model) activeTurnComposerModels.set(sessionId, { ...model });
    else if (!persistGlobal && activeTurnModel) model = { ...activeTurnModel };
    else if (options?.protectDuringTurn && model) {
      // An idle selection's acknowledgement can release its protection before
      // sending starts. Keep the sent model through delayed previous-turn snapshots.
      activeTurnComposerModels.set(sessionId, { ...model });
    }
  } else if (!persistGlobal) {
    const composerSessionId =
      options?.composerSessionId !== undefined
        ? options.composerSessionId
        : sessionListOwnsComposer()
          ? null
          : state.activeSessionId;
    const activeTurnModel = composerSessionId
      ? getActiveTurnComposerModel(composerSessionId)
      : null;
    if (activeTurnModel) model = { ...activeTurnModel };
  }
  if (sessionId) {
    setState((draft) => {
      const current = draft.sessionSelectedModels[sessionId];
      if (modelsEqual(current ?? null, model)) return;
      if (!model) delete draft.sessionSelectedModels[sessionId];
      else if (current) reconcile({ ...model })(current);
      else draft.sessionSelectedModels[sessionId] = { ...model };
      writeStored(STORAGE_KEYS.sessionSelectedModels, { ...draft.sessionSelectedModels });
    });
  }

  if (!modelsEqual(state.selectedModel, model)) {
    setState((draft) => reconcileStoreField(draft, 'selectedModel', model ? { ...model } : null));
  }
  if (persistGlobal) {
    writeStoredSelectedModelForWorkspace(state.editorContext.workspacePath, model);
    if (
      model &&
      options?.rememberLastSelected !== false &&
      !modelsEqual(state.lastSelectedModel, model)
    ) {
      setState((draft) => reconcileStoreField(draft, 'lastSelectedModel', { ...model }));
      writeStored(STORAGE_KEYS.lastSelectedModel, model);
      preferencesChanged = true;
    }
  }

  const rememberedVariant =
    options && 'rememberVariant' in options ? options.rememberVariant : model?.variant;
  if (persistGlobal && model && rememberedVariant !== undefined) {
    const key = getModelVariantSelectionKey(model.providerID, model.modelID);
    if (state.modelVariantSelections[key] !== rememberedVariant) {
      const nextSelections = { ...state.modelVariantSelections, [key]: rememberedVariant };
      setState(storePath('modelVariantSelections', nextSelections));
      writeStored(STORAGE_KEYS.modelVariantSelections, nextSelections);
      preferencesChanged = true;
    }
  }
  if (preferencesChanged && preferencesBase) publishModelPreferences(preferencesBase);
}

export function clearSelectedModelForSession(sessionId: string) {
  savedSessionModels.delete(sessionId);
  pendingModelSelections.delete(sessionId);
  activeTurnComposerModels.delete(sessionId);
  setState((draft) => {
    if (!draft.sessionSelectedModels[sessionId]) return;
    delete draft.sessionSelectedModels[sessionId];
    writeStored(STORAGE_KEYS.sessionSelectedModels, { ...draft.sessionSelectedModels });
  });
}

export function applySessionSelectedModelsSnapshot(
  models: Record<string, SelectedModel>,
  acknowledgement?: { sessionId: string; selectionId: string }
) {
  if (
    acknowledgement &&
    pendingModelSelections.get(acknowledgement.sessionId) === acknowledgement.selectionId
  ) {
    pendingModelSelections.delete(acknowledgement.sessionId);
  }
  // Each session owns its choice even when a server snapshot reuses one object.
  models = Object.fromEntries(
    Object.entries(models).map(([sessionId, model]) => [sessionId, { ...model }])
  );
  // Session metadata describes the running turn, not the next composer choice.
  // Keep a local choice through streaming snapshots even after its write is acknowledged.
  for (const sessionId of activeTurnComposerModels.keys()) {
    const selected = getActiveTurnComposerModel(sessionId);
    if (selected) models[sessionId] = { ...selected };
  }
  for (const sessionId of pendingModelSelections.keys()) {
    const pending = state.sessionSelectedModels[sessionId];
    if (pending) models[sessionId] = { ...pending };
  }
  savedSessionModels = new Map(
    Object.entries(models).map(([sessionId, model]) => [sessionId, { ...model }])
  );
  if (!selectedModelRecordsEqual(state.sessionSelectedModels, models)) {
    setState((draft) => reconcileStoreField(draft, 'sessionSelectedModels', models));
    writeStored(STORAGE_KEYS.sessionSelectedModels, models);
  }
  const sessionId = sessionListOwnsComposer() ? null : state.activeSessionId;
  const activeModel = sessionId ? models[sessionId] : undefined;
  if (sessionId && activeModel) {
    setSelectedModel(activeModel, { sessionId, persistGlobal: false });
  }
}

export function setMcpStatus(status: Record<string, McpStatus>) {
  // Keep the host's permission identity out of configured MCPs, including counts and sync.
  const editor = EDITOR_MCP_NAMES.find((name) => status[name]?.editorBridge === true);
  const configured = editor ? { ...status } : status;
  if (editor) delete configured[editor];
  setState((draft) => {
    draft.editorMcpName = editor ?? null;
    reconcileStoreField(draft, 'mcpStatus', configured);
  });
}

export function setMcpDefaults(defaults: McpDefaults) {
  setState((draft) => reconcileStoreField(draft, 'mcpDefaults', defaults));
}

export function getAvailableMcpNames() {
  return [
    ...new Set([
      ...Object.keys(state.mcpStatus),
      ...Object.keys(state.mcpDefaults?.effective ?? {}),
    ]),
  ].toSorted((a, b) => a.localeCompare(b));
}

/** MCPs shown in the composer. Hiding one in MCP settings does not change its selection. */
export function getVisibleMcpNames() {
  return getAvailableMcpNames().filter((name) => !state.hiddenMcps.includes(name));
}

export function setHiddenMcps(names: string[]) {
  setState(storePath('hiddenMcps', names));
  writeStored(STORAGE_KEYS.mcpSettingsHidden, names.length ? names : null);
}

/** Leaves skills out of settings and composer suggestions without turning them off. */
export function setHiddenSkills(ids: string[]) {
  setState(storePath('hiddenSkills', ids));
  writeStored(STORAGE_KEYS.skillSettingsHidden, ids.length ? ids : null);
}

export function setSelectedMcpsForSession(sessionId: string, names: string[]) {
  const nextNames = [...new Set(names)].toSorted((a, b) => a.localeCompare(b));
  setState((draft) => {
    if (stringArraysEqual(draft.sessionSelectedMcps[sessionId], nextNames)) return;
    draft.sessionSelectedMcps[sessionId] = nextNames;
    writeStored(STORAGE_KEYS.sessionSelectedMcps, draft.sessionSelectedMcps);
  });
}

export function setDraftSelectedMcps(names: string[]) {
  setState(
    storePath(
      'draftSelectedMcps',
      [...new Set(names)].toSorted((a, b) => a.localeCompare(b))
    )
  );
}

export function resetDraftSelectedMcps() {
  setState(storePath('draftSelectedMcps', null));
}

export function clearSelectedMcpsForSession(sessionId: string) {
  setState((draft) => {
    if (!draft.sessionSelectedMcps[sessionId]) return;
    delete draft.sessionSelectedMcps[sessionId];
    writeStored(STORAGE_KEYS.sessionSelectedMcps, draft.sessionSelectedMcps);
  });
}

export function setProviderAuthMethods(methods: ProviderAuthMethodsByProvider) {
  setState(storePath('providerAuthMethods', methods));
}

export function setCommands(commands: Command[]) {
  setState(storePath('commands', commands));
}

/** Ask and Plan are chosen per chat, so a new chat never starts with them by default. */
export function canBeNewChatDefaultAgent(agent: string) {
  const name = agent.toLowerCase();
  return name !== 'ask' && name !== 'plan';
}

export function setSelectedAgent(
  agent: string | null,
  options?: {
    sessionId?: string | null;
    persistGlobal?: boolean;
    updateSelection?: boolean;
    publishHost?: boolean;
    /** The agent stands in for a default the catalog does not list, so a later one may replace it. */
    provisional?: boolean;
  }
) {
  const persistGlobal = options?.persistGlobal ?? true;
  const sessionId = options?.sessionId;
  const selectionId =
    sessionId && agent && options?.publishHost !== false ? crypto.randomUUID() : undefined;
  if (sessionId && selectionId && agent) {
    pendingAgentSelections.set(sessionId, selectionId);
    activeTurnComposerAgents.set(sessionId, agent);
    savedSessionAgents.set(sessionId, agent);
  } else if (sessionId && options?.publishHost === false) {
    // Loaded metadata describes the running turn, not a newer composer choice.
    agent = getProtectedSessionAgent(sessionId) ?? agent;
  }
  if (options?.updateSelection !== false) {
    provisionalAgent = options?.provisional ? agent : null;
    setState((draft) => {
      if (draft.selectedAgent !== agent) draft.selectedAgent = agent;
    });
  }
  if (persistGlobal && (!agent || canBeNewChatDefaultAgent(agent))) {
    writeStored(STORAGE_KEYS.selectedAgent, agent);
  }

  if (sessionId) {
    setState((draft) => {
      if (draft.sessionSelectedAgents[sessionId] === (agent || undefined)) return;
      if (agent) draft.sessionSelectedAgents[sessionId] = agent;
      else delete draft.sessionSelectedAgents[sessionId];
      writeStored(STORAGE_KEYS.sessionSelectedAgents, { ...draft.sessionSelectedAgents });
    });
    if (agent && selectionId) {
      postMessage({
        type: 'session-plan-state/update',
        payload: { sessionId, agent, selectionId },
      });
    }
  }
}

export function hydrateSessionSelectedAgents(agents: Record<string, string>) {
  const nextAgents = { ...state.sessionSelectedAgents };
  let changed = false;
  for (const [sessionId, agent] of Object.entries(agents)) {
    if (getProtectedSessionAgent(sessionId)) continue;
    if (nextAgents[sessionId] === agent) continue;
    nextAgents[sessionId] = agent;
    changed = true;
  }
  if (!changed) return;

  setState((draft) => reconcileStoreField(draft, 'sessionSelectedAgents', nextAgents));
  writeStored(STORAGE_KEYS.sessionSelectedAgents, nextAgents);
}

export function applySessionSelectedAgentUpdate(
  sessionId: string,
  agent: string | undefined,
  selectionId?: string
) {
  // Matching by agent is insufficient for Ask -> Build -> Ask -> Build switches.
  // Only the acknowledgement of the latest local selection may release this guard.
  const pending = pendingAgentSelections.get(sessionId);
  if (pending && pending !== selectionId) return;
  pendingAgentSelections.delete(sessionId);
  if (agent === undefined) {
    activeTurnComposerAgents.delete(sessionId);
    return;
  }
  // Explicit writes from another view remain authoritative. Unversioned snapshots
  // must not replace a choice made while the current turn is still running.
  if (selectionId && activeTurnComposerAgents.has(sessionId)) {
    activeTurnComposerAgents.set(sessionId, agent);
  }
  savedSessionAgents.set(sessionId, getProtectedSessionAgent(sessionId) ?? agent);
  setSelectedAgent(agent, {
    sessionId,
    persistGlobal: false,
    updateSelection: !sessionListOwnsComposer() && state.activeSessionId === sessionId,
    publishHost: false,
  });
}

export function clearSelectedAgentForSession(sessionId: string) {
  savedSessionAgents.delete(sessionId);
  pendingAgentSelections.delete(sessionId);
  activeTurnComposerAgents.delete(sessionId);
  setState((draft) => {
    if (!draft.sessionSelectedAgents[sessionId]) return;
    delete draft.sessionSelectedAgents[sessionId];
    writeStored(STORAGE_KEYS.sessionSelectedAgents, { ...draft.sessionSelectedAgents });
  });
}

export function modelVisibilityKey(providerID: string, modelID: string) {
  return `${providerID}:${modelID}`;
}

const CLAUDE_AGENT_PROVIDER_ID = 'claude-agent';
const CLAUDE_MODEL_NAME_PREFIX = /^claude\s+/i;

/** Catalog model name without a prefix that repeats its provider, such as `Claude Opus 5.5`. */
export function getDefaultModelDisplayName(providerID: string, name: string) {
  if (providerID !== CLAUDE_AGENT_PROVIDER_ID) return name;
  const stripped = name.replace(CLAUDE_MODEL_NAME_PREFIX, '');
  return stripped.trim() ? stripped : name;
}

export function getModelDisplayName(providerID: string, modelID: string, fallbackName: string) {
  return (
    state.modelDisplayNames[modelVisibilityKey(providerID, modelID)] ||
    getDefaultModelDisplayName(providerID, fallbackName)
  );
}

/** Provider and model names for a permission reviewer route, including TypeSafe Jev. */
export function getReviewerModelNames(route: { providerID: string; modelID: string }) {
  if (route.providerID === JEV_DECISION_PROVIDER_ID) {
    return { providerName: 'TypeSafe', modelName: route.modelID.replace(/^jev-/, 'Jev ') };
  }
  return getModelRouteNames(route);
}

/** Provider and model display names for a route, falling back to its raw IDs. */
export function getModelRouteNames(route: { providerID: string; modelID: string }) {
  const provider = state.providers.find((item) => item.id === route.providerID);
  const model = provider
    ? Object.values(provider.models).find((item) => item.id === route.modelID)
    : null;
  return {
    providerName: provider?.name || route.providerID,
    modelName: getModelDisplayName(route.providerID, route.modelID, model?.name || route.modelID),
  };
}

export function setModelDisplayName(providerID: string, modelID: string, name: string) {
  setState((draft) => {
    const base = getModelPreferencesSnapshot(draft);
    const key = modelVisibilityKey(providerID, modelID);
    const displayName = name.trim();
    const next = { ...draft.modelDisplayNames };
    if (displayName) next[key] = displayName;
    else delete next[key];

    reconcile(next)(draft.modelDisplayNames);
    writeStored(STORAGE_KEYS.modelDisplayNames, Object.keys(next).length > 0 ? next : null);
    publishModelPreferences(base);
  });
}

export function isProviderVisible(providerID: string) {
  return !state.hiddenProviders.includes(providerID);
}

export function isLargeModelCatalog(provider: Provider) {
  return Object.keys(provider.models).length >= LARGE_MODEL_CATALOG_THRESHOLD;
}

export function isModelAdded(providerID: string, modelID: string) {
  return state.addedModels.includes(modelVisibilityKey(providerID, modelID));
}

export function hasManagedModelCatalog(providerID: string) {
  return isModelAdded(providerID, MANAGED_MODEL_CATALOG_MARKER);
}

export function isModelListed(providerID: string, modelID: string) {
  const provider = state.providers.find((item) => item.id === providerID);
  return (
    !provider ||
    (isLargeModelCatalog(provider)
      ? isModelAdded(providerID, modelID)
      : !state.removedModels.includes(modelVisibilityKey(providerID, modelID)))
  );
}

export function isModelVisible(providerID: string, modelID: string) {
  return (
    isProviderVisible(providerID) &&
    isModelListed(providerID, modelID) &&
    !state.hiddenModels.includes(modelVisibilityKey(providerID, modelID))
  );
}

export function isModelPinned(providerID: string, modelID: string) {
  return state.pinnedModels.includes(modelVisibilityKey(providerID, modelID));
}

export function setModelPinned(providerID: string, modelID: string, pinned: boolean) {
  setState((draft) => {
    const base = getModelPreferencesSnapshot(draft);
    const key = modelVisibilityKey(providerID, modelID);
    const next = pinned
      ? [...draft.pinnedModels.filter((item) => item !== key), key]
      : draft.pinnedModels.filter((item) => item !== key);

    setState(storePath('pinnedModels', next));
    writeStored(STORAGE_KEYS.pinnedModels, next);
    publishModelPreferences(base);
  });
}

export function isAgentPinned(agentName: string) {
  return state.pinnedAgents.includes(agentName);
}

export function setAgentPinned(agentName: string, pinned: boolean) {
  const base = getModelPreferencesSnapshot();
  const next = pinned
    ? [...state.pinnedAgents.filter((item) => item !== agentName), agentName]
    : state.pinnedAgents.filter((item) => item !== agentName);
  setState(storePath('pinnedAgents', next));
  writeStored(STORAGE_KEYS.pinnedAgents, next);
  publishModelPreferences(base);
}

export function setProviderOrder(providerIDs: readonly string[]) {
  const base = getModelPreferencesSnapshot();
  const next = [...new Set(providerIDs)];
  setState(storePath('providerOrder', next));
  writeStored(STORAGE_KEYS.providerOrder, next);
  publishModelPreferences(base);
}

export function isProviderLimitPinned(providerID: string) {
  return state.providerLimitPins[providerID] !== undefined;
}

export function canPinProviderLimits(providerID: string) {
  const limit = getProviderLimit(providerID, null);
  return limit?.status === 'available' && limit.windows.length > 0;
}

export function setProviderLimitPin(providerID: string, displayName: string | null) {
  setState((draft) => {
    const limit = draft.providerLimits[getProviderLimitKey(providerID, null)];
    if (
      displayName !== null &&
      draft.providerLimitPins[providerID] === undefined &&
      !(limit?.status === 'available' && limit.windows.length > 0)
    )
      return;
    const base = getModelPreferencesSnapshot(draft);
    const next = { ...draft.providerLimitPins };
    if (displayName === null) delete next[providerID];
    else next[providerID] = displayName.trim();
    reconcile(next)(draft.providerLimitPins);
    writeStored(STORAGE_KEYS.providerLimitPins, next);
    publishModelPreferences(base);
  });
}

export function setModelOrder(providerID: string, modelIDs: readonly string[]) {
  const base = getModelPreferencesSnapshot();
  const prefix = `${providerID}:`;
  const next = [
    ...state.modelOrder.filter((key) => !key.startsWith(prefix)),
    ...[...new Set(modelIDs)].map((modelID) => modelVisibilityKey(providerID, modelID)),
  ];
  setState(storePath('modelOrder', next));
  writeStored(STORAGE_KEYS.modelOrder, next);
  publishModelPreferences(base);
}

export function setModelAdded(providerID: string, modelID: string, added: boolean) {
  const prefix = `${providerID}:`;
  const provider = state.providers.find((item) => item.id === providerID);
  const currentModelIDs = provider
    ? getListedProviderModels(provider).map((model) => model.id)
    : state.addedModels
        .filter((item) => item.startsWith(prefix))
        .map((item) => item.slice(prefix.length));
  setModelsAdded(
    providerID,
    added
      ? [...currentModelIDs.filter((item) => item !== modelID), modelID]
      : currentModelIDs.filter((item) => item !== modelID)
  );
}

export function setModelsAdded(providerID: string, modelIDs: readonly string[]) {
  const base = getModelPreferencesSnapshot();
  const prefix = `${providerID}:`;
  const provider = state.providers.find((item) => item.id === providerID);
  const usesManagedMarker = provider ? !isLargeModelCatalog(provider) : false;
  const wasManaged = provider
    ? isLargeModelCatalog(provider) || hasManagedModelCatalog(providerID)
    : false;
  const previousModelIDs = new Set(
    provider
      ? getListedProviderModels(provider).map((model) => model.id)
      : state.addedModels
          .filter((item) => item.startsWith(prefix))
          .map((item) => item.slice(prefix.length))
          .filter((modelID) => modelID !== MANAGED_MODEL_CATALOG_MARKER)
  );
  const nextModelIDs = [...new Set(modelIDs)].filter(
    (modelID) => modelID !== MANAGED_MODEL_CATALOG_MARKER
  );
  const next = [
    ...state.addedModels.filter((item) => !item.startsWith(prefix)),
    ...(usesManagedMarker ? [modelVisibilityKey(providerID, MANAGED_MODEL_CATALOG_MARKER)] : []),
    ...nextModelIDs.map((modelID) => modelVisibilityKey(providerID, modelID)),
  ];

  if (provider && !isLargeModelCatalog(provider)) {
    const selected = new Set(nextModelIDs);
    const removed = [
      ...state.removedModels.filter(
        (key) =>
          !key.startsWith(prefix) ||
          (!provider.models[key.slice(prefix.length)] && !selected.has(key.slice(prefix.length)))
      ),
      ...Object.keys(provider.models)
        .filter((modelID) => !selected.has(modelID))
        .map((modelID) => modelVisibilityKey(providerID, modelID)),
    ];
    setState(storePath('removedModels', removed));
    writeStored(STORAGE_KEYS.removedModels, removed);
  }

  setState(storePath('addedModels', next));
  writeStored(STORAGE_KEYS.addedModels, next);
  publishModelPreferences(base);

  const newlyAddedModelIDs = wasManaged
    ? nextModelIDs.filter((modelID) => !previousModelIDs.has(modelID))
    : [];
  setModelsVisible(providerID, newlyAddedModelIDs, true);

  if (
    state.selectedModel?.providerID === providerID &&
    !nextModelIDs.includes(state.selectedModel.modelID)
  ) {
    setSelectedModel(null);
  }
}

export function getListedProviderModels(provider: Provider) {
  const models = Object.values(provider.models);
  const largeCatalog = models.length >= LARGE_MODEL_CATALOG_THRESHOLD;
  return models.filter((model) =>
    largeCatalog
      ? isModelAdded(provider.id, model.id)
      : !state.removedModels.includes(modelVisibilityKey(provider.id, model.id))
  );
}

export function getVisibleProviders(providers: Provider[]) {
  return providers
    .filter(
      (provider) => isProviderVisible(provider.id) && !providerRequiresReconnection(provider.id)
    )
    .map((provider) => ({
      ...provider,
      models: Object.fromEntries(
        getListedProviderModels(provider)
          .filter((model) => isModelVisible(provider.id, model.id))
          .map((model) => [model.id, model])
      ),
    }))
    .filter((provider) => Object.keys(provider.models).length > 0);
}

export function getProviderLimitKey(
  providerID: string | null | undefined,
  modelID: string | null | undefined
) {
  const providerKey = providerID?.trim();
  if (!providerKey) return '';
  return `${providerKey}:${modelID?.trim() || ''}`;
}

export function getProviderLimit(
  providerID: string | null | undefined,
  modelID: string | null | undefined
) {
  const key = getProviderLimitKey(providerID, modelID);
  return key ? state.providerLimits[key] || null : null;
}

export function setProviderLimit(
  providerID: string | null | undefined,
  modelID: string | null | undefined,
  limit: ProviderLimitStatus | null
) {
  const key = getProviderLimitKey(providerID, modelID);
  if (!key) return;

  setState(
    storePath('providerLimits', (current) => {
      if (limit === null) {
        delete current[key];
        return current;
      }

      // A retained snapshot keeps its original time, so it may be older than the error it replaces.
      const replacesFailure =
        limit.status === 'available' && limit.stale && current[key]?.status !== 'available';
      if (!replacesFailure && current[key] && current[key].checkedAt > limit.checkedAt)
        return current;
      current[key] = limit;

      return current;
    })
  );
}

export function setProviderVisible(providerID: string, visible: boolean) {
  setState((draft) => {
    const base = getModelPreferencesSnapshot(draft);
    const next = visible
      ? draft.hiddenProviders.filter((item) => item !== providerID)
      : [...draft.hiddenProviders.filter((item) => item !== providerID), providerID];

    setState(storePath('hiddenProviders', next));
    writeStored(STORAGE_KEYS.hiddenProviders, next);
    publishModelPreferences(base);

    if (!visible && draft.selectedModel?.providerID === providerID) {
      setSelectedModel(null);
    }
  });
}

export function setModelVisible(providerID: string, modelID: string, visible: boolean) {
  setModelsVisible(providerID, [modelID], visible);
}

export function setModelsVisible(
  providerID: string,
  modelIDs: readonly string[],
  visible: boolean
) {
  setState((draft) => {
    const base = getModelPreferencesSnapshot(draft);
    const keys = new Set(modelIDs.map((modelID) => modelVisibilityKey(providerID, modelID)));
    if (keys.size === 0) return;

    const next = visible
      ? draft.hiddenModels.filter((item) => !keys.has(item))
      : [...draft.hiddenModels.filter((item) => !keys.has(item)), ...keys];

    setState(storePath('hiddenModels', next));
    writeStored(STORAGE_KEYS.hiddenModels, next);

    publishModelPreferences(base);

    if (
      !visible &&
      draft.selectedModel?.providerID === providerID &&
      modelIDs.includes(draft.selectedModel.modelID)
    ) {
      setSelectedModel(null);
    }
  });
}

export function resetModelVisibility() {
  const base = getModelPreferencesSnapshot();
  setState(storePath('hiddenProviders', []));
  setState(storePath('hiddenModels', []));
  writeStored(STORAGE_KEYS.hiddenProviders, []);
  writeStored(STORAGE_KEYS.hiddenModels, []);
  publishModelPreferences(base);
}

export function getModelPreferencesSnapshot(source = state): ModelPreferences {
  const preferences: ModelPreferences = {
    modelVariantSelections: { ...source.modelVariantSelections },
    providerOrder: [...source.providerOrder],
    providerLimitPins: { ...source.providerLimitPins },
    modelOrder: [...source.modelOrder],
    hiddenProviders: [...source.hiddenProviders],
    hiddenModels: [...source.hiddenModels],
    addedModels: [...source.addedModels],
    removedModels: [...source.removedModels],
    pinnedModels: [...source.pinnedModels],
    pinnedAgents: [...source.pinnedAgents],
    modelDisplayNames: { ...source.modelDisplayNames },
  };
  if (source.lastSelectedModel) preferences.lastSelectedModel = { ...source.lastSelectedModel };
  return preferences;
}

export function applyModelPreferencesSnapshot(preferences: ModelPreferences) {
  setState((draft) =>
    reconcileStoreField(
      draft,
      'lastSelectedModel',
      preferences.lastSelectedModel ? { ...preferences.lastSelectedModel } : null
    )
  );
  writeStored(STORAGE_KEYS.lastSelectedModel, preferences.lastSelectedModel ?? null);
  setState((draft) =>
    reconcileStoreField(draft, 'modelVariantSelections', preferences.modelVariantSelections)
  );
  setState((draft) => reconcileStoreField(draft, 'providerOrder', preferences.providerOrder));
  setState((draft) =>
    reconcileStoreField(draft, 'providerLimitPins', preferences.providerLimitPins ?? {})
  );
  setState((draft) => reconcileStoreField(draft, 'modelOrder', preferences.modelOrder));
  setState((draft) => reconcileStoreField(draft, 'hiddenProviders', preferences.hiddenProviders));
  setState((draft) => reconcileStoreField(draft, 'hiddenModels', preferences.hiddenModels));
  setState((draft) => reconcileStoreField(draft, 'addedModels', preferences.addedModels));
  setState((draft) => reconcileStoreField(draft, 'removedModels', preferences.removedModels ?? []));
  setState((draft) => reconcileStoreField(draft, 'pinnedModels', preferences.pinnedModels));
  setState((draft) => reconcileStoreField(draft, 'pinnedAgents', preferences.pinnedAgents ?? []));
  setState((draft) =>
    reconcileStoreField(draft, 'modelDisplayNames', preferences.modelDisplayNames)
  );
  writeStored(STORAGE_KEYS.modelVariantSelections, preferences.modelVariantSelections);
  writeStored(STORAGE_KEYS.providerOrder, preferences.providerOrder);
  writeStored(STORAGE_KEYS.providerLimitPins, preferences.providerLimitPins ?? {});
  writeStored(STORAGE_KEYS.modelOrder, preferences.modelOrder);
  writeStored(STORAGE_KEYS.hiddenProviders, preferences.hiddenProviders);
  writeStored(STORAGE_KEYS.hiddenModels, preferences.hiddenModels);
  writeStored(STORAGE_KEYS.addedModels, preferences.addedModels);
  writeStored(STORAGE_KEYS.removedModels, preferences.removedModels ?? []);
  writeStored(STORAGE_KEYS.pinnedModels, preferences.pinnedModels);
  writeStored(STORAGE_KEYS.pinnedAgents, preferences.pinnedAgents ?? []);
  writeStored(STORAGE_KEYS.modelDisplayNames, preferences.modelDisplayNames);
}

function publishModelPreferences(base: ReturnType<typeof getModelPreferencesSnapshot>) {
  setState((draft) => {
    postMessage({
      type: 'model-preferences/update',
      payload: { base, preferences: getModelPreferencesSnapshot(draft) },
    });
  });
}

export function resolveSelectedModel(
  selectedModel: SelectedModel | null,
  providers: Provider[],
  _providerDefaults: Record<string, string>,
  options?: { allowHidden?: boolean }
): SelectedModel | null {
  const candidate = selectedModel;
  if (!candidate) return null;

  const provider = providers.find((item) => item.id === candidate.providerID);
  const model = provider?.models[candidate.modelID];
  if (!provider || !model) return null;
  if (!options?.allowHidden && !isModelVisible(candidate.providerID, candidate.modelID))
    return null;
  if (candidate.variant && !model.variants?.[candidate.variant]) {
    return { providerID: candidate.providerID, modelID: candidate.modelID };
  }
  return candidate;
}

function modelsEqual(a: SelectedModel | null, b: SelectedModel | null) {
  return (
    a?.providerID === b?.providerID &&
    a?.modelID === b?.modelID &&
    (a?.variant || null) === (b?.variant || null)
  );
}

function selectedModelRecordsEqual(
  a: Record<string, SelectedModel>,
  b: Record<string, SelectedModel>
) {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  return (
    aKeys.length === bKeys.length &&
    aKeys.every((key) => Object.hasOwn(b, key) && modelsEqual(a[key] ?? null, b[key] ?? null))
  );
}

function stringArraysEqual(a: readonly string[] | undefined, b: readonly string[]) {
  return !!a && a.length === b.length && a.every((value, index) => value === b[index]);
}
