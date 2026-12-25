import { storePath } from '@solidjs/signals';
import type { Agent, Command, Provider } from '../../types';
import type { ProviderLimitStatus } from '../../../shared/protocol';
import { postMessage } from '../bridge';
import { getSupersededModelIds } from '../model-ordering';
import { STORAGE_KEYS, readStored, writeStored } from '../state-storage';
import {
  clearSelectedAgentForSession,
  clearSelectedMcpsForSession,
  clearSelectedModelForSession,
  getAvailableMcpNames,
  getListedProviderModels,
  getModelPreferencesSnapshot,
  getPersistedSelectedAgent,
  getPersistedSelectedModel,
  getProviderLimit,
  getSavedModelForSession,
  getOpeningAgentForSession,
  getSelectedAgentForSession,
  getSelectedMcpsForSession,
  getSelectedModelForSession,
  getVisibleProviders,
  hydrateSessionSelectedAgents,
  isProvisionalAgentSelection,
  isModelVisible,
  isLargeModelCatalog,
  isModelAdded,
  isProviderVisible,
  modelVisibilityKey,
  resetModelVisibility,
  resetDraftSelectedMcps,
  resolveSelectedModel,
  setCommands as setCommandsState,
  setDraftSelectedMcps,
  setMcpDefaults,
  setMcpStatus,
  setModelVisible,
  setModelAdded,
  setModelsAdded,
  setModelsVisible,
  setProviderAuthMethods,
  setProviderLimit,
  setProviderVisible,
  setSelectedAgent,
  setSelectedMcpsForSession,
  setSelectedModel,
  setState,
  setWorkspaceStatuses,
  state,
} from '../state';

function releaseWorkspaceCatalogReloadLock() {
  setState((draft) => {
    if (draft.providersLoaded && draft.agentsLoaded && draft.commandsLoaded)
      draft.workspaceCatalogReloadPending = false;
  });
}

export const routingStore = {
  getPersistedSelectedModel,
  getPersistedSelectedAgent,
  getSavedModelForSession,
  getSelectedModelForSession,
  getOpeningAgentForSession,
  getSelectedAgentForSession,
  isProvisionalAgentSelection,
  getSelectedMcpsForSession,
  hydrateSessionSelectedAgents,
  setSelectedModel,
  clearSelectedModelForSession,
  setSelectedAgent,
  clearSelectedAgentForSession,
  setSelectedMcpsForSession,
  setDraftSelectedMcps,
  setMcpDefaults,
  resetDraftSelectedMcps,
  clearSelectedMcpsForSession,
  resolveSelectedModel,
  setMcpStatus,
  setProviderAuthMethods,
  setWorkspaceStatuses,
  finishWorkspaceCatalogReload() {
    setState(storePath('workspaceCatalogReloadPending', false));
  },
  getAvailableMcpNames,
  setCommands(commands: Command[]) {
    setCommandsState(commands);
    setState(storePath('commandsLoaded', true));
    releaseWorkspaceCatalogReloadLock();
  },
  getProviderLimit,
  setProviderLimit,
  modelVisibilityKey,
  isProviderVisible,
  isModelVisible,
  getVisibleProviders,
  getListedProviderModels,
  isLargeModelCatalog,
  isModelAdded,
  setProviderVisible,
  setModelVisible,
  setModelAdded,
  setModelsAdded,
  setModelsVisible,
  resetModelVisibility,
  setAllAgents(agents: Agent[]) {
    setState(storePath('allAgents', agents));
  },
  setPrimaryAgents(agents: Agent[]) {
    setState(storePath('agents', agents));
    setState(storePath('agentsLoaded', true));
    releaseWorkspaceCatalogReloadLock();
  },
  setProvidersLoaded(value: boolean) {
    setState(storePath('providersLoaded', value));
    if (value) releaseWorkspaceCatalogReloadLock();
  },
  setProviders(
    providers: Provider[],
    defaults: Record<string, string> = {},
    newlyConnectedProviderIDs: readonly string[] = []
  ) {
    const newlyConnectedProviderSet = new Set(newlyConnectedProviderIDs);
    const nextHiddenModels = new Set(state.hiddenModels);
    let hiddenModelsChanged = false;

    for (const provider of providers) {
      if (!newlyConnectedProviderSet.has(provider.id)) continue;

      const protectedModelIDs = new Set([
        defaults[provider.id],
        state.selectedModel?.providerID === provider.id ? state.selectedModel.modelID : undefined,
      ]);
      for (const modelID of getSupersededModelIds(Object.values(provider.models))) {
        if (!protectedModelIDs.has(modelID)) {
          const previousSize = nextHiddenModels.size;
          nextHiddenModels.add(modelVisibilityKey(provider.id, modelID));
          hiddenModelsChanged ||= nextHiddenModels.size !== previousSize;
        }
      }
    }

    if (hiddenModelsChanged) {
      const base = getModelPreferencesSnapshot();
      const hiddenModels = [...nextHiddenModels];
      setState((draft) => {
        draft.hiddenModels = hiddenModels;
        postMessage({
          type: 'model-preferences/update',
          payload: { base, preferences: getModelPreferencesSnapshot(draft) },
        });
      });
      writeStored(STORAGE_KEYS.hiddenModels, hiddenModels);
    }
    setState(storePath('providers', providers));
    if (providers.length > 0) writeStored(STORAGE_KEYS.providersConnected, true);
  },
  /** Whether this machine has ever loaded a non-empty provider catalog. */
  hadConnectedProviders() {
    return readStored<boolean>(STORAGE_KEYS.providersConnected) === true;
  },
  setProviderDefaults(defaults: Record<string, string>) {
    setState(storePath('providerDefaults', defaults));
  },
  setProviderLimitStatus(
    providerID: string,
    modelID: string | null | undefined,
    limit: ProviderLimitStatus | null
  ) {
    setProviderLimit(providerID, modelID, limit);
  },
  getConnectedMcpNames() {
    return Object.entries(state.mcpStatus)
      .filter(([, value]) => value?.status === 'connected')
      .map(([name]) => name)
      .toSorted((a, b) => a.localeCompare(b));
  },
  hasCommand(name: string) {
    return state.commands.some((command: Command) => command.name === name);
  },
};
