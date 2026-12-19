import type { Accessor, Setter } from 'solid-js';
import { createMemo } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { rememberAgentModel, resolveAgentSwitchModel } from '../../lib/agent-model-selection';
import {
  state,
  setState,
  setSelectedAgent,
  setSelectedModel,
  getModelDisplayName,
  getSelectedModelForSession,
  getStoredVariantForModel,
  setSessionUsageLimit,
} from '../../lib/state';
import { postMessage } from '../../lib/bridge';
import {
  sendMessage,
  abortSession,
  continueInterruptedSession,
  refreshProviderLimit,
} from '../../hooks/useOpenCode';
import { normalizeModelVariant } from '../../../shared/model-variant';
import { type MessageEditRequest } from '../../lib/message-edit-state';
import { ralphStore } from '../../lib/stores/ralph-store';
import { ralphRunner } from '../ralph/ralph-runner';
import type { RalphSelectedModel } from '../../../shared/ralph';
import { formatVariantLabel } from '../../lib/format';
import { getVariantsForModel } from '../../lib/model-variants';
import type { MessageEntry } from '../../types';
import { matchesActiveTurnSelection, getActiveTurnSelection } from './active-turn-selection';
import type { createComposerModel } from './composer-model';
import { getSessionTreeIdsForSession, clearUsageLimitsForSessionTree } from './composer-context';
import type { createComposerLimits } from './composer-limits';

export function postSessionModelSelection(
  sessionId: string,
  model: RalphSelectedModel,
  selectionId?: string
) {
  postMessage({
    type: 'session-model/update',
    payload: {
      sessionId,
      selectionId,
      model: {
        providerID: model.providerID,
        modelID: model.modelID,
        variant: model.variant ? model.variant : undefined,
      },
    },
  });
}
interface RoutingOptions {
  currentModel: ReturnType<typeof createComposerModel>;
  quota: Pick<ReturnType<typeof createComposerLimits>, 'activeUsageLimit' | 'visibleUsageLimit'>;
  setEditSelectedModel: Setter<RalphSelectedModel | null>;
  setEditSelectedAgent: Setter<string | null>;
  pickedEditAgent: { messageId: string; originalAgent: string | null; agent: string } | null;
  composerSessionId: () => string | null;
  composerEditingMessage: () => MessageEditRequest | null;
  composerSelectedAgent: () => string | null;
  closePopups: (except?: 'mcp') => void;
  isComposerBusy: Accessor<boolean>;
  messagesBySession: Accessor<Map<string, MessageEntry[]>>;
}
export function createModelSelection(deps: RoutingOptions) {
  const {
    setEditSelectedModel,
    setEditSelectedAgent,
    composerSessionId,
    composerEditingMessage,
    composerSelectedAgent,
    closePopups,
    isComposerBusy,
    messagesBySession,
  } = deps;
  const { currentModel } = deps;
  const { activeUsageLimit, visibleUsageLimit } = deps.quota;

  const activeRalphManagerSessionId = createMemo(() =>
    ralphStore.isRalphSession(composerSessionId())
      ? composerSessionId()
      : ralphStore.findManagerSessionIdForChild(composerSessionId())
  );
  const activeRalphRun = createMemo(() => ralphStore.getRun(activeRalphManagerSessionId()));

  const availableVariants = createMemo(() => {
    const model = currentModel();
    return getVariantsForModel(model.providerID, model.modelID, state.providers);
  });

  const effectiveVariant = createMemo(() => {
    if (composerEditingMessage()) return currentModel().variant;

    const variants = availableVariants();
    if (variants.length === 0) return null;
    if (currentModel().variant && variants.includes(currentModel().variant!)) {
      return currentModel().variant;
    }

    const sessionModel = getSelectedModelForSession(composerSessionId());
    if (
      sessionModel &&
      sessionModel.providerID === currentModel().providerID &&
      sessionModel.modelID === currentModel().modelID &&
      !sessionModel.variant
    ) {
      return null;
    }

    const rememberedVariant = getStoredVariantForModel(
      currentModel().providerID,
      currentModel().modelID
    );
    if (rememberedVariant === null) return null;
    if (rememberedVariant && variants.includes(rememberedVariant)) return rememberedVariant;

    return null;
  });

  const selectionCostWarning = createMemo(() => {
    const sessionId = composerSessionId();
    if (!sessionId || state.messagesLoading || composerEditingMessage()) return null;
    const messages = messagesBySession().get(sessionId) || [];
    // Status and message metadata arrive separately. Use the same parent-aware
    // selection while idle and busy, and do not compare an unhydrated model route.
    const previous = getActiveTurnSelection(messages, sessionId)?.model;
    const current = currentModel();
    if (!previous?.providerID || !previous.modelID || !current.providerID || !current.modelID)
      return null;
    const changed =
      previous.providerID !== current.providerID ||
      previous.modelID !== current.modelID ||
      normalizeModelVariant(previous.modelID, previous.variant) !==
        normalizeModelVariant(current.modelID, effectiveVariant());
    if (!changed) return null;

    const provider = state.providers.find((item) => item.id === previous.providerID);
    const model = provider?.models[previous.modelID];
    return {
      providerName: provider?.name || previous.providerID,
      modelName: model
        ? getModelDisplayName(previous.providerID, previous.modelID, model.name)
        : previous.modelID,
      reasoningLabel: previous.variant ? formatVariantLabel(previous.variant) : 'Default',
    };
  });
  const queueOnlySelection = createMemo(() => {
    const sessionId = composerSessionId();
    if (!sessionId || !isComposerBusy() || composerEditingMessage()) return false;
    const model = currentModel();
    return !matchesActiveTurnSelection(
      messagesBySession().get(sessionId) ?? [],
      sessionId,
      state.selectedAgent,
      model.providerID && model.modelID
        ? {
            providerID: model.providerID,
            modelID: model.modelID,
            variant: effectiveVariant() ?? undefined,
          }
        : null
    );
  });

  function syncActiveRalphModel(nextModel: RalphSelectedModel) {
    const managerSessionId = activeRalphManagerSessionId();
    if (!managerSessionId) return;
    ralphStore.updateRunModel(managerSessionId, nextModel);
  }

  function selectComposerAgent(agentName: string) {
    const sessionId = composerSessionId();
    const previousAgent = composerSelectedAgent();
    const model = currentModel();
    let current: RalphSelectedModel | null = null;
    if (model.providerID && model.modelID) {
      current = { providerID: model.providerID, modelID: model.modelID };
      if (model.variant) current.variant = model.variant;
    }
    const nextModel = resolveAgentSwitchModel({
      sessionId,
      previousAgent,
      nextAgent: agentName,
      currentModel: current,
    });
    const editing = composerEditingMessage();
    if (editing) {
      // A failed edit reopens with its submitted agent, but keeps the original for comparison.
      const originalAgent =
        deps.pickedEditAgent?.messageId === editing.messageId
          ? deps.pickedEditAgent.originalAgent
          : previousAgent;
      setEditSelectedAgent(agentName);
      deps.pickedEditAgent = { messageId: editing.messageId, originalAgent, agent: agentName };
    } else setSelectedAgent(agentName, { sessionId });
    // Like OpenCode, picking an agent also picks its model without making it the folder default.
    if (nextModel) void handleSelectedModelChange(nextModel, undefined, { fromAgent: true });
  }

  async function handleSelectedModelChange(
    nextModel: RalphSelectedModel,
    rememberVariant?: string | null,
    options?: { fromAgent?: boolean }
  ) {
    void refreshProviderLimit(nextModel.providerID, nextModel.modelID);
    if (composerEditingMessage()) {
      setEditSelectedModel(nextModel);
      return;
    }

    const activeRun = activeRalphRun();
    const activeRunWasRunning = activeRun?.status === 'running';
    const previousRalphModel = activeRun?.config.model ?? null;
    const currentSelection = {
      providerID: state.selectedModel?.providerID,
      modelID: state.selectedModel?.modelID,
      variant: state.selectedModel?.variant,
    };

    const selectedSessionId = composerSessionId();
    const selectionId = selectedSessionId ? crypto.randomUUID() : undefined;
    setSelectedModel(nextModel, {
      sessionId: selectedSessionId,
      persistGlobal: !options?.fromAgent,
      rememberVariant,
      selectionId,
    });
    if (!options?.fromAgent) {
      // New Chat checks the agent's draft choice before the workspace default.
      rememberAgentModel(null, state.selectedAgent, nextModel);
      if (selectedSessionId) rememberAgentModel(selectedSessionId, state.selectedAgent, nextModel);
    }
    if (selectedSessionId) postSessionModelSelection(selectedSessionId, nextModel, selectionId);
    syncActiveRalphModel(nextModel);

    const usageLimit = activeUsageLimit();
    const visibleLimit = visibleUsageLimit();
    const activeSessionId = composerSessionId();
    const providerModelChanged =
      currentSelection.providerID !== nextModel.providerID ||
      currentSelection.modelID !== nextModel.modelID;
    const ralphModelChanged =
      previousRalphModel?.providerID !== nextModel.providerID ||
      previousRalphModel?.modelID !== nextModel.modelID ||
      previousRalphModel?.variant !== nextModel.variant;
    const switchedAwayFromLimitedProvider =
      !!usageLimit && !!usageLimit.providerID && usageLimit.providerID !== nextModel.providerID;
    const switchedAwayFromLimitedModel =
      !!usageLimit &&
      !!usageLimit.modelID &&
      usageLimit.providerID === nextModel.providerID &&
      usageLimit.modelID !== nextModel.modelID;
    const shouldClearUsageLimit =
      !!usageLimit &&
      (!!visibleLimit ||
        switchedAwayFromLimitedProvider ||
        switchedAwayFromLimitedModel ||
        (!usageLimit.providerID && !usageLimit.modelID && providerModelChanged));

    if (
      (!providerModelChanged && !ralphModelChanged) ||
      !activeSessionId ||
      !shouldClearUsageLimit
    ) {
      return;
    }

    const treeSessionIds = getSessionTreeIdsForSession(activeSessionId);
    const retryingSessionIds = treeSessionIds.filter(
      (sessionId) => state.sessionStatus[sessionId]?.type === 'retry'
    );
    const shouldResumeActiveSession =
      retryingSessionIds.includes(activeSessionId) && (activeRunWasRunning || !activeRun);

    if (retryingSessionIds.length > 0) {
      try {
        await abortSession();
      } catch {
        return;
      }
    }

    if (activeRunWasRunning && retryingSessionIds.includes(activeSessionId)) {
      ralphRunner.pause(activeRun.config.managerSessionId);
    }

    if (retryingSessionIds.length > 0) {
      setState(
        storePath('sessionStatus', (current) => ({
          ...current,
          ...Object.fromEntries(
            retryingSessionIds.map((sessionId) => [sessionId, { type: 'idle' }])
          ),
        }))
      );
    }

    for (const sessionId of treeSessionIds) {
      setSessionUsageLimit(sessionId, null);
    }

    if (shouldResumeActiveSession) {
      try {
        await continueInterruptedSession(activeSessionId);
      } catch {}
    }
  }

  async function handleUsageLimitContinue() {
    const sessionId = composerSessionId();
    if (!sessionId) return;
    closePopups();
    clearUsageLimitsForSessionTree(sessionId);
    await sendMessage('Continue', { noReply: false });
  }
  return {
    availableVariants,
    effectiveVariant,
    selectionCostWarning,
    queueOnlySelection,
    selectComposerAgent,
    handleSelectedModelChange,
    handleUsageLimitContinue,
  };
}
