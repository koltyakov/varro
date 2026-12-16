import { createEffect, Show, createMemo, createSignal, onSettled } from 'solid-js';
import type { SelectedModel } from '../../lib/app-state-types';
import {
  formatProviderLimitTitle,
  formatVariantLabel,
  getProviderLimitCompactBadges,
  isProviderLimitStale,
} from '../../lib/format';
import { createProviderLimitDisplay } from '../../lib/provider-limit-display';
import { getContextWindow } from '../../lib/message-metrics';
import { getVariantsForModel } from '../../lib/model-variants';
import { getProviderIcon } from '../../lib/provider-icons';
import {
  getProviderLimit,
  getSelectedModelForSession,
  getSessionTreeIds,
  getStoredVariantForModel,
  state,
} from '../../lib/state';
import {
  deriveSelectedModelFromMessages,
  deriveSelectedModelFromSession,
} from '../../hooks/routing-state';
import {
  ContextPopup,
  ContextUsageButton,
  formatContextUsageTitle,
} from '../chat-input/ContextPopup';
import {
  estimateContextBreakdown,
  estimateNestedContextBreakdown,
} from '../../../shared/context-breakdown';
import { ProviderLimitPopup } from '../chat-input/ProviderLimitPopup';
import { FormattedModelName, ProviderLimitChip } from '../chat-input/ToolbarPickers';
import {
  getLatestAssistantMessageInfoWithTokens,
  groupMessageEntriesBySession,
  getSessionCost,
  getSessionTreeTokenBreakdown,
} from '../chat-input/message-usage';
import { filterCompactProviderLimitForModel } from '../chat-input/toolbar-compact';

type CurrentModelInfo = {
  providerID: string | null;
  modelID: string | null;
  variant: string | null;
  providerName: string;
  modelName: string;
  contextLimit: number | null;
};

export function ManagedSubagentFooter(props: {
  parentTitle: string | null;
  onReturnToParent: () => void;
}) {
  const [showContextPopup, setShowContextPopup] = createSignal(false);
  const [showProviderLimitPopup, setShowProviderLimitPopup] = createSignal(false);
  let footerRef: HTMLDivElement | undefined;
  let inputFrameRef: HTMLDivElement | undefined;

  const activeSession = createMemo(() =>
    state.sessions.find((session) => session.id === state.activeSessionId)
  );
  const activeMessages = createMemo(() =>
    state.messages.filter((entry) => entry.info.sessionID === state.activeSessionId)
  );
  const selectedModel = createMemo(
    () =>
      deriveSelectedModelFromMessages(activeMessages()) ||
      deriveSelectedModelFromSession(activeSession()) ||
      getSelectedModelForSession(state.activeSessionId) ||
      state.selectedModel
  );
  const currentModel = createMemo(() => resolveCurrentModel(selectedModel()));
  const availableVariants = createMemo(() => {
    const current = currentModel();
    return getVariantsForModel(current.providerID, current.modelID, state.providers);
  });
  const effectiveVariantLabel = createMemo(() => {
    const current = currentModel();
    if (current.variant) return formatVariantLabel(current.variant);
    const remembered = getStoredVariantForModel(current.providerID, current.modelID);
    if (remembered && availableVariants().includes(remembered)) {
      return formatVariantLabel(remembered);
    }
    return availableVariants().length > 0 ? 'Default' : null;
  });
  const messagesBySession = createMemo(() => groupMessageEntriesBySession(state.messages));
  const currentSessionMessages = createMemo(() =>
    state.activeSessionId ? messagesBySession().get(state.activeSessionId) || [] : []
  );
  const contextUsage = createMemo(() => {
    const latest = getLatestAssistantMessageInfoWithTokens(currentSessionMessages(), {
      includeSubagents: true,
    });
    if (latest) {
      const usage = getContextWindow(latest, state.providers);
      if (usage) return usage;
    }
    const limit = currentModel().contextLimit;
    return limit ? { used: 0, limit, percent: 0 } : null;
  });
  const contextBreakdown = createMemo(() => {
    const inputTokens = getLatestAssistantMessageInfoWithTokens(currentSessionMessages(), {
      includeSubagents: true,
    })?.tokens.input;
    return estimateContextBreakdown(currentSessionMessages(), inputTokens ?? 0);
  });
  const nestedContextBreakdown = createMemo(() => {
    const sessionIds = new Set(getSessionTreeIds(state.activeSessionId));
    return estimateNestedContextBreakdown(
      [...sessionIds].map((id) => messagesBySession().get(id) || [])
    );
  });
  const tokenBreakdown = createMemo(() => {
    const sessionId = state.activeSessionId;
    if (!sessionId) return getSessionTreeTokenBreakdown([], [], [], '');
    return getSessionTreeTokenBreakdown(
      state.messages,
      state.sessions,
      getSessionTreeIds(sessionId),
      sessionId
    );
  });
  const sessionCost = createMemo(() => getSessionCost(currentSessionMessages(), activeSession()));
  const currentProviderLimit = createProviderLimitDisplay(() => {
    const current = currentModel();
    return getProviderLimit(current.providerID, current.modelID);
  });
  const compactProviderLimit = createMemo(() => {
    const current = currentModel();
    return filterCompactProviderLimitForModel(
      currentProviderLimit(),
      current.modelID,
      current.modelName
    );
  });
  const providerLimitBadges = createMemo(() =>
    getProviderLimitCompactBadges(compactProviderLimit())
  );
  const showProviderLimit = createMemo(() => providerLimitBadges().length > 0);
  const providerLimitTitle = createMemo(() =>
    showProviderLimit() ? formatProviderLimitTitle(compactProviderLimit()) : null
  );
  const parentLabel = () => (props.parentTitle ? `"${props.parentTitle}"` : 'its parent session');

  const closePopups = () => {
    setShowContextPopup(false);
    setShowProviderLimitPopup(false);
  };

  createEffect(
    () => ({
      sessionId: state.activeSessionId,
      providerLimit: showProviderLimit(),
      usage: contextUsage(),
    }),
    ({ sessionId, providerLimit, usage }, previous) => {
      if (previous && sessionId !== previous.sessionId) closePopups();
      if (!providerLimit) setShowProviderLimitPopup(false);
      if (!usage) setShowContextPopup(false);
    }
  );

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    const handlePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && footerRef?.contains(event.target)) return;
      closePopups();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || (!showContextPopup() && !showProviderLimitPopup())) return;
      event.preventDefault();
      // SAFETY: The surrounding shape or discriminator check establishes the KeyboardEvent contract used below.
      (event as KeyboardEvent & { varroHandled?: boolean }).varroHandled = true;
      closePopups();
    };
    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    cleanups.push(() => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    });

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  return (
    <div
      ref={(element) => {
        footerRef = element;
      }}
      class="managed-subagent-footer"
      role="note"
    >
      <div
        class={`chat-input-shell${showContextPopup() || showProviderLimitPopup() ? ' showing-floating-popover' : ''}`}
      >
        <div
          ref={(element) => {
            inputFrameRef = element;
          }}
          class="chat-input-container managed-subagent-container"
        >
          <div class="managed-subagent-footer-copy">
            <span class="managed-subagent-footer-title">Managed subagent</span>
            <span class="managed-subagent-footer-description">
              This session receives instructions from {parentLabel()}.
            </span>
          </div>
          <div class="chat-input-toolbar-divider" />
          <div class="chat-input-toolbars toolbar-main managed-subagent-toolbar">
            <div class="toolbar-left">
              <Show when={currentModel().modelName}>
                <span
                  class="toolbar-picker model-picker-btn managed-subagent-info-chip"
                  title={`${currentModel().providerName} / ${currentModel().modelName}`}
                >
                  <span class="toolbar-picker-label model-name">
                    <Show
                      when={getProviderIcon(currentModel().providerID, currentModel().providerName)}
                    >
                      {(icon) => (
                        <span
                          class="provider-icon"
                          style={{ '--provider-icon-mask': `url("${icon()}")` }}
                          aria-hidden="true"
                        />
                      )}
                    </Show>
                    <span class="model-name-text">
                      <FormattedModelName name={currentModel().modelName} showFastTooltip={false} />
                    </span>
                  </span>
                </span>
              </Show>
              <Show when={effectiveVariantLabel()}>
                {(variantLabel) => (
                  <span
                    class="toolbar-picker managed-subagent-info-chip managed-subagent-reasoning"
                    title="Thinking level"
                  >
                    <span class="toolbar-picker-label">{variantLabel()}</span>
                  </span>
                )}
              </Show>
            </div>
            <div class="toolbar-right">
              <button
                type="button"
                class="managed-subagent-footer-button"
                onClick={props.onReturnToParent}
              >
                Return to parent
              </button>
            </div>
          </div>
        </div>

        <Show when={providerLimitBadges().length > 0 || contextUsage()}>
          <div class="chat-input-toolbars toolbar-meta managed-subagent-meta">
            <div class="toolbar-meta-left" />
            <div class="toolbar-meta-right">
              <Show when={providerLimitBadges().length > 0}>
                <div class="provider-limit-anchor" style={{ position: 'relative' }}>
                  <ProviderLimitChip
                    badges={providerLimitBadges()}
                    stale={isProviderLimitStale(compactProviderLimit())}
                    title={showProviderLimitPopup() ? null : providerLimitTitle()}
                    ariaLabel={providerLimitTitle()}
                    expanded={showProviderLimitPopup()}
                    onClick={() => {
                      setShowContextPopup(false);
                      setShowProviderLimitPopup((visible) => !visible);
                    }}
                  />
                  <Show when={showProviderLimitPopup()}>
                    <ProviderLimitPopup
                      boundaryRef={inputFrameRef}
                      alignTo="right"
                      limit={compactProviderLimit()}
                      providerName={currentModel().providerName}
                      onClose={() => setShowProviderLimitPopup(false)}
                    />
                  </Show>
                </div>
              </Show>
              <Show when={contextUsage()}>
                {(usage) => (
                  <div class="context-anchor" style={{ position: 'relative' }}>
                    <ContextUsageButton
                      percent={usage().percent}
                      available={usage().used > 0}
                      title={
                        showContextPopup()
                          ? undefined
                          : formatContextUsageTitle(usage().percent, usage().used > 0)
                      }
                      onClick={() => {
                        setShowProviderLimitPopup(false);
                        setShowContextPopup((visible) => !visible);
                      }}
                    />
                    <Show when={showContextPopup()}>
                      <ContextPopup
                        sessionId={state.activeSessionId}
                        boundaryRef={inputFrameRef}
                        alignTo="right"
                        usage={usage()}
                        breakdown={contextBreakdown()}
                        nestedBreakdown={nestedContextBreakdown()}
                        tokens={tokenBreakdown().session}
                        cost={sessionCost()}
                        subagentTokens={tokenBreakdown().subagents}
                        subagentCount={tokenBreakdown().subagentCount}
                        model={currentModel()}
                        compactDisabled
                        showCompactAction={false}
                        onClose={() => setShowContextPopup(false)}
                        onCompact={closePopups}
                      />
                    </Show>
                  </div>
                )}
              </Show>
            </div>
          </div>
        </Show>
      </div>
    </div>
  );
}

function resolveCurrentModel(selected: SelectedModel | null): CurrentModelInfo {
  if (selected) {
    const provider = state.providers.find((item) => item.id === selected.providerID);
    const model = provider?.models[selected.modelID];
    return {
      providerID: selected.providerID,
      modelID: selected.modelID,
      variant: selected.variant || null,
      providerName: provider?.name || selected.providerID,
      modelName: model?.name || selected.modelID,
      contextLimit: model?.limit?.context || null,
    };
  }

  for (const provider of state.providers) {
    const defaultModelID = state.providerDefaults[provider.id];
    const model = defaultModelID ? provider.models[defaultModelID] : undefined;
    if (model) {
      return {
        providerID: provider.id,
        modelID: model.id,
        variant: null,
        providerName: provider.name,
        modelName: model.name,
        contextLimit: model.limit?.context || null,
      };
    }
  }

  const provider = state.providers[0];
  const model = provider ? Object.values(provider.models)[0] : undefined;
  return {
    providerID: provider?.id || null,
    modelID: model?.id || null,
    variant: null,
    providerName: provider?.name || '',
    modelName: model?.name || '',
    contextLimit: model?.limit?.context || null,
  };
}
