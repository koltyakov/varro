import type { Accessor } from 'solid-js';
import { createMemo } from 'solid-js';
import { state, resolveSelectedModel, getModelDisplayName } from '../../lib/state';
import { type MessageEditRequest } from '../../lib/message-edit-state';
import type { RalphSelectedModel } from '../../../shared/ralph';
import { getLatestAssistantMessageInfo } from './message-usage';

interface CurrentComposerModel {
  providerID: string | null;
  modelID: string | null;
  variant: string | null;
  providerName: string;
  modelName: string;
  contextLimit: number | null;
}

const EMPTY_CURRENT_COMPOSER_MODEL: CurrentComposerModel = {
  providerID: null,
  modelID: null,
  variant: null,
  providerName: '',
  modelName: '',
  contextLimit: null,
};
interface ModelOptions {
  editSelectedModel: Accessor<RalphSelectedModel | null>;
  composerEditingMessage: () => MessageEditRequest | null;
}
export function createComposerModel(options: ModelOptions) {
  const { editSelectedModel, composerEditingMessage } = options;

  return createMemo<CurrentComposerModel>((previous = EMPTY_CURRENT_COMPOSER_MODEL) => {
    const editing = composerEditingMessage();
    const editSelection = editing ? editSelectedModel() || editing.model : null;
    const resolvedSelection = resolveSelectedModel(
      state.selectedModel,
      state.providers,
      state.providerDefaults,
      { allowHidden: true }
    );
    const selected =
      editSelection?.providerID && editSelection.modelID
        ? editSelection
        : resolvedSelection || state.selectedModel;
    if (selected) {
      const provider = state.providers.find((item) => item.id === selected.providerID);
      const model = provider?.models[selected.modelID];
      const preservePresentation =
        previous.providerID === selected.providerID && previous.modelID === selected.modelID;
      return {
        providerID: selected.providerID,
        modelID: selected.modelID,
        variant: selected.variant || null,
        providerName:
          provider?.name || (preservePresentation ? previous.providerName : selected.providerID),
        modelName: model
          ? getModelDisplayName(selected.providerID, selected.modelID, model.name)
          : preservePresentation
            ? previous.modelName
            : getModelDisplayName(selected.providerID, selected.modelID, selected.modelID),
        contextLimit: model?.limit?.context || null,
      };
    }

    const latestAuto = getLatestAssistantMessageInfo(state.messages);
    if (latestAuto) {
      const provider = state.providers.find((item) => item.id === latestAuto.providerID);
      const model = provider?.models[latestAuto.modelID];
      return {
        providerID: latestAuto.providerID,
        modelID: latestAuto.modelID,
        variant: latestAuto.variant || null,
        providerName: provider?.name || latestAuto.providerID,
        modelName: model
          ? getModelDisplayName(latestAuto.providerID, latestAuto.modelID, model.name)
          : latestAuto.modelID,
        contextLimit: model?.limit?.context || null,
      };
    }

    for (const provider of state.providers) {
      const defaultModelID = state.providerDefaults[provider.id];
      if (defaultModelID && provider.models[defaultModelID]) {
        const model = provider.models[defaultModelID];
        return {
          providerID: provider.id,
          modelID: model.id,
          variant: null,
          providerName: provider.name,
          modelName: getModelDisplayName(provider.id, model.id, model.name),
          contextLimit: model.limit?.context || null,
        };
      }
    }

    const firstProvider = state.providers[0];
    if (firstProvider) {
      const firstModel = Object.values(firstProvider.models)[0];
      if (firstModel) {
        return {
          providerID: firstProvider.id,
          modelID: firstModel.id,
          variant: null,
          providerName: firstProvider.name,
          modelName: getModelDisplayName(firstProvider.id, firstModel.id, firstModel.name),
          contextLimit: firstModel.limit?.context || null,
        };
      }
    }

    return EMPTY_CURRENT_COMPOSER_MODEL;
  });
}
