import cubeIcon from 'iconoir/icons/cube.svg';
import {
  createEffect,
  For,
  Show,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
  untrack,
} from 'solid-js';
import { storePath } from '@solidjs/signals';
import { Portal } from '@solidjs/web';
import { setHostDragImage, supportsTerminals } from '../host/extensions';
import { ariaBoolean } from '../lib/aria';
import { asRecord } from '../../shared/type-utils';
import type { PromptCompletionAvailability } from '../../shared/prompt-completion';
import { showSessionActionFeedback } from './chat/SessionActionFeedback';
import {
  canPinProviderLimits,
  isModelPinned,
  isProviderLimitPinned,
  getListedProviderModels,
  getDefaultModelDisplayName,
  getModelDisplayName,
  hasManagedModelCatalog,
  isLargeModelCatalog,
  isProviderVisible,
  modelVisibilityKey,
  setModelsAdded,
  setModelDisplayName,
  setModelOrder,
  setModelPinned,
  setModelVisible,
  setModelsVisible,
  setProviderOrder,
  setProviderLimitPin,
  setProviderLimit,
  requestComposerFocus,
  setProviderVisible,
  setShowModels,
  setState,
  state,
} from '../lib/state';
import { formatContextLimit, formatModelReleaseDate } from '../lib/format';
import {
  modelSupportsAudio,
  modelSupportsPdf,
  modelSupportsTools,
  modelSupportsVariants,
  modelSupportsVideo,
  modelSupportsVision,
} from '../lib/model-capabilities';
import { sortProviderModels } from '../lib/model-ordering';
import { compareProviderOrder } from '../../shared/provider-order';
import { isRunningSessionStatus } from '../lib/session-event-reducer';
import { openProviderLogout, openProviderSetup } from '../lib/provider-setup';
import {
  providerRequiresReconnection,
  requestProviderConnection,
} from '../lib/provider-connection-state';
import { client } from '../lib/client';
import { onMessage, postMessage } from '../lib/bridge';
import {
  applyDecisionProviderStatus,
  decisionProviderStatus,
  refreshDecisionProviderStatus,
} from '../lib/decision-provider-state';
import { canDelegateVision, VISION_AGENT_NAME } from '../lib/vision-delegation';
import { refreshRoutingState } from '../hooks/useOpenCode';
import type { OpenCodeModelRouting, Provider } from '../types';
import { FormattedModelName } from './chat-input/ToolbarPickers';
import { DecisionProviderSection } from './DecisionProviderSection';
import { NativeDecisionProviderSection } from './NativeDecisionProviderSection';
import { ProviderConnectionDialog } from './ProviderConnectionDialog';
import { ProviderDisconnectionDialog } from './ProviderDisconnectionDialog';
import { Tooltip } from './Tooltip';
import { isString } from '../lib/runtime-values';
import {
  calendarIcon,
  checkIcon,
  editPencilIcon,
  menuIcon,
  navArrowRightIcon,
  pinIcon,
  searchIcon,
  xmarkIcon,
} from '../lib/ui-icons';
import { NavArrowLeftControlIcon } from './ControlIcons';
import { ProviderDialogHeader } from './ProviderDialogHeader';
import { modalFocus } from '../lib/modal-focus';
import { Notice } from './Notice';
import { UiIcon } from './UiIcon';

type ModelProvider = (typeof state.providers)[number];
type ProviderModel = ModelProvider['models'][string];
type ModelContextMenuState = {
  x: number;
  y: number;
  providerID: string;
  modelID: string;
};
type ProviderContextMenuState = {
  x: number;
  y: number;
  providerID: string;
};
type ModelRenameState = {
  providerID: string;
  modelID?: string;
  originalName: string;
  displayName: string;
};
type ModelRouteTag = {
  kind: 'agent' | 'small' | 'title' | 'approve' | 'commit' | 'review' | 'complete' | 'followups';
  text: string;
  label: string;
  change?: 'old' | 'new' | 'removed' | 'overridden';
};

const MIN_RELOAD_INDICATOR_MS = 500;
const CONTEXT_MENU_VIEWPORT_MARGIN = 8;
const MODEL_CATALOG_RESULT_LIMIT = 50;
const PROVIDER_DRAG_TYPE = 'application/x-varro-provider';
const MODEL_DRAG_TYPE = 'application/x-varro-model';

function usesTitleModel() {
  return state.serverStatus.state === 'running' && state.serverStatus.apiVersion === 2;
}

function routableAgentNames() {
  const names = state.allAgents
    .filter((agent) => !agent.hidden && (agent.mode === 'subagent' || agent.mode === 'all'))
    .map((agent) => agent.name);
  if (!names.includes(VISION_AGENT_NAME)) names.push(VISION_AGENT_NAME);
  return usesTitleModel() ? names.filter((name) => name !== 'title') : names;
}

function shouldSortProviderLast(provider: ModelProvider, models: readonly ProviderModel[]) {
  return (
    !isProviderVisible(provider.id) ||
    models.every((model) => state.hiddenModels.includes(modelVisibilityKey(provider.id, model.id)))
  );
}

function getOrderedProviderModels(provider: ModelProvider) {
  return sortProviderModels(getListedProviderModels(provider), provider.id).toSorted((a, b) => {
    const aIndex = state.modelOrder.indexOf(modelVisibilityKey(provider.id, a.id));
    const bIndex = state.modelOrder.indexOf(modelVisibilityKey(provider.id, b.id));
    if (aIndex < 0 && bIndex < 0) return 0;
    if (aIndex < 0) return 1;
    if (bIndex < 0) return -1;
    return aIndex - bIndex;
  });
}

export function ModelsPanel() {
  onSettled(() => {
    const cleanups: Array<() => void> = [];

    void refreshRoutingState();
    void refreshDecisionProviderStatus();
    cleanups.push(
      onMessage((message) => {
        if (message.type === 'providers/refresh' || message.type === 'config/update') {
          void loadRouting();
          void refreshDecisionProviderStatus();
        }
      })
    );

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  const [query, setQuery] = createSignal('');
  const [routing, setRouting] = createSignal<OpenCodeModelRouting>(createEmptyRouting());
  const [completionAvailability, setCompletionAvailability] =
    createSignal<PromptCompletionAvailability>({});
  const [completionAvailabilityError, setCompletionAvailabilityError] = createSignal(
    'Checking direct completion API support...'
  );
  const [previousRouting, setPreviousRouting] = createSignal<OpenCodeModelRouting | null>(null);
  const displayedRouting = createMemo(() => modelListRouting(routing()));
  const previousDisplayedRouting = createMemo(() => {
    const previous = previousRouting();
    return previous && modelListRouting(previous);
  });
  const titleOrSmallModel = () =>
    usesTitleModel() ? displayedRouting().agentModels.title : routing().smallModel;
  const [contextMenu, setContextMenu] = createSignal<ModelContextMenuState | null>(null);
  const [providerContextMenu, setProviderContextMenu] =
    createSignal<ProviderContextMenuState | null>(null);
  createEffect(
    () => ({ menu: providerContextMenu(), workspacePath: state.editorContext.workspacePath }),
    ({ menu, workspacePath }) => {
      if (!menu || untrack(() => isProviderLimitPinned(menu.providerID))) return;
      let current = true;
      void client.config.providerLimit(menu.providerID, null).then(
        (limit) => {
          if (current && workspacePath === state.editorContext.workspacePath)
            setProviderLimit(menu.providerID, null, limit);
        },
        // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Quota lookup rejections are narrowed before showing feedback.
        (error: unknown) => {
          if (!current) return;
          showSessionActionFeedback(
            `Could not check provider limits: ${error instanceof Error ? error.message : String(error)}`,
            'warning'
          );
        }
      );

      return () => {
        current = false;
      };
    }
  );
  const [draggedProviderID, setDraggedProviderID] = createSignal<string | null>(null);
  const [dragOverProviderID, setDragOverProviderID] = createSignal<string | null>(null);
  const [renameDialog, setRenameDialog] = createSignal<ModelRenameState | null>(null);
  const [modelCatalogProvider, setModelCatalogProvider] = createSignal<ModelProvider | null>(null);
  const [showProviderActions, setShowProviderActions] = createSignal(false);
  const jevStatus = () => decisionProviderStatus()?.jev;
  const nativeStatus = () => decisionProviderStatus()?.native;
  const jevHandlesAutoApprove = () =>
    !!nativeStatus()?.model || (!!jevStatus()?.connected && !!jevStatus()?.autoApprove);

  async function connectDecisionModel() {
    try {
      applyDecisionProviderStatus(
        await client.varro.decisionProviders.update({ action: 'connect' })
      );
    } catch {
      // The extension host reports connection failures with a VS Code notification.
    }
  }
  const [isSaving, setIsSaving] = createSignal(false);
  const [isTestingCompletion, setIsTestingCompletion] = createSignal(false);
  let completionTestController: AbortController | undefined;
  onCleanup(() => completionTestController?.abort());
  const [showReloadIndicator, setShowReloadIndicator] = createSignal(false);
  const isReloading = () => showReloadIndicator() || state.providersRefreshing;
  const [showRefreshAnimation, setShowRefreshAnimation] = createSignal(false);
  const [providerConnectionData, setProviderConnectionData] = createSignal<{
    providers: Provider[];
    error: string;
    loading: boolean;
    initialProviderID: string | null;
  } | null>(null);
  const [providerDisconnectionData, setProviderDisconnectionData] = createSignal<{
    providers: Provider[];
    connected: string[];
    error: string;
    loading: boolean;
    initialProviderID: string | null;
  } | null>(null);
  let panelRef: HTMLDivElement | undefined;
  let bodyRef: HTMLDivElement | undefined;
  let providerActionsButtonRef: HTMLButtonElement | undefined;
  let providerActionsMenuRef: HTMLDivElement | undefined;
  let renameInputRef: HTMLInputElement | undefined;
  let reloadIndicatorTimer: ReturnType<typeof setTimeout> | undefined;

  const workspaceStatusText = createMemo(() =>
    state.workspaceStatuses.map((entry) => `${entry.workspaceID} (${entry.status})`).join(', ')
  );
  const runningAgentCount = createMemo(() => {
    const parentSessionIds = new Set(
      state.sessions.filter((session) => !session.parentID).map((session) => session.id)
    );
    return Object.entries(state.sessionStatus).filter(
      ([sessionId, status]) => parentSessionIds.has(sessionId) && isRunningSessionStatus(status)
    ).length;
  });
  createEffect(
    () => state.providerRefreshPending,
    (refreshIsPending, refreshWasPending) => {
      if (refreshWasPending && !refreshIsPending) setPreviousRouting(null);
    }
  );

  const normalizedQuery = createMemo(() => query().trim().toLocaleLowerCase());

  const filteredProviders = createMemo(() => {
    const search = normalizedQuery();

    return state.providers
      .map((provider) => {
        const models = getOrderedProviderModels(provider);

        if (!search) return { provider, models, providerMatches: false };

        const providerMatches = [provider.name, provider.id].some((value) =>
          value.toLocaleLowerCase().includes(search)
        );

        return {
          provider,
          providerMatches,
          models: providerMatches
            ? models
            : models.filter((model) =>
                [getModelDisplayName(provider.id, model.id, model.name), model.name, model.id].some(
                  (value) => value.toLocaleLowerCase().includes(search)
                )
              ),
        };
      })
      .filter((entry) =>
        search
          ? entry.providerMatches || entry.models.length > 0
          : entry.models.length > 0 ||
            isLargeModelCatalog(entry.provider) ||
            hasManagedModelCatalog(entry.provider.id)
      )
      .toSorted((a, b) => {
        const availabilityOrder =
          Number(shouldSortProviderLast(a.provider, a.models)) -
          Number(shouldSortProviderLast(b.provider, b.models));
        return (
          availabilityOrder || compareProviderOrder(a.provider, b.provider, state.providerOrder)
        );
      });
  });
  const filteredProviderEntries = createMemo(
    () => new Map(filteredProviders().map((entry) => [entry.provider.id, entry]))
  );
  const filteredProviderIDs = createMemo(() =>
    filteredProviders().map(({ provider }) => provider.id)
  );
  const activeProviderIDs = createMemo(() =>
    filteredProviders()
      .filter(({ provider, models }) => !shouldSortProviderLast(provider, models))
      .map(({ provider }) => provider.id)
  );
  const visionDelegationAvailable = createMemo(() =>
    canDelegateVision(state.allAgents, state.providers)
  );
  const maxCapabilityCount = createMemo(() =>
    Math.max(
      0,
      ...filteredProviders().flatMap(({ provider, models }) =>
        models.map(
          (model) =>
            [
              modelSupportsTools(provider.id, model.id, state.providers),
              modelSupportsVariants(provider.id, model.id, state.providers),
              modelSupportsVision(provider.id, model.id, state.providers) ||
                (visionDelegationAvailable() &&
                  modelSupportsTools(provider.id, model.id, state.providers)),
              modelSupportsPdf(provider.id, model.id, state.providers),
              modelSupportsAudio(provider.id, model.id, state.providers),
              modelSupportsVideo(provider.id, model.id, state.providers),
            ].filter(Boolean).length
        )
      )
    )
  );

  function updateScrollbarInset() {
    if (!bodyRef) return;
    const scrollbarInset = Math.max(0, bodyRef.offsetWidth - bodyRef.clientWidth);
    bodyRef.parentElement?.style.setProperty('--models-scrollbar-inset', `${scrollbarInset}px`);
  }

  let routingRequestId = 0;
  let completionAvailabilityRequestId = 0;
  async function loadCompletionAvailability() {
    const requestId = ++completionAvailabilityRequestId;
    setCompletionAvailability({});
    setCompletionAvailabilityError('Checking direct completion API support...');
    try {
      const result = await client.varro.promptCompletionModels();
      if (requestId !== completionAvailabilityRequestId) return;
      setCompletionAvailability(result);
      setCompletionAvailabilityError(
        'This model has no supported direct completion API connection. An API key and OpenCode V2 are required.'
      );
    } catch {
      if (requestId === completionAvailabilityRequestId)
        setCompletionAvailabilityError(
          'Could not verify direct completion API support. Refresh models and try again.'
        );
    }
  }
  function completionUnavailableReason(menu: ModelContextMenuState) {
    const support = completionAvailability()[`${menu.providerID}/${menu.modelID}`];
    return support?.available ? '' : support?.reason || completionAvailabilityError();
  }
  async function loadRouting() {
    void loadCompletionAvailability();
    const requestId = ++routingRequestId;
    try {
      const next = normalizeModelRouting(await client.varro.openCodeConfig());
      if (requestId === routingRequestId) setRouting(next);
    } catch {
      if (requestId === routingRequestId) setRouting(createEmptyRouting());
    }
  }

  async function saveRouting(body: {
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
  }) {
    closeContextMenu();
    const updatesOpenCodeConfig = body.target === 'small_model' || body.target === 'agent';
    if (updatesOpenCodeConfig && !previousRouting()) setPreviousRouting(routing());
    setIsSaving(true);
    try {
      const nextRouting = normalizeModelRouting(await client.varro.saveModelRouting(body));
      routingRequestId += 1;
      setRouting(nextRouting);
      if (updatesOpenCodeConfig && !state.providerRefreshPending) setPreviousRouting(null);
      await refreshRoutingState();
    } catch (error) {
      if (updatesOpenCodeConfig && !state.providerRefreshPending) setPreviousRouting(null);
      throw error;
    } finally {
      setIsSaving(false);
    }
  }

  function closeContextMenu() {
    setContextMenu(null);
  }

  async function testCompletion(menu: ModelContextMenuState) {
    if (isTestingCompletion() || completionUnavailableReason(menu)) return;
    closeContextMenu();
    setIsTestingCompletion(true);
    const controller = new AbortController();
    completionTestController = controller;
    try {
      await client.varro.testPromptCompletion(
        { providerID: menu.providerID, modelID: menu.modelID },
        { signal: controller.signal }
      );
    } catch (error) {
      if (!controller.signal.aborted) {
        showSessionActionFeedback(
          `Prompt completion test could not finish: ${error instanceof Error ? error.message : 'Connection unavailable.'}`,
          'warning'
        );
      }
    } finally {
      if (completionTestController === controller) {
        completionTestController = undefined;
        setIsTestingCompletion(false);
      }
    }
  }

  function reorderProvider(sourceID: string, targetID: string) {
    if (sourceID === targetID) return;
    const providerIDs = [...activeProviderIDs()];
    const sourceIndex = providerIDs.indexOf(sourceID);
    const targetIndex = providerIDs.indexOf(targetID);
    const moved = providerIDs[sourceIndex];
    if (!moved || targetIndex < 0) return;

    providerIDs.splice(sourceIndex, 1);
    providerIDs.splice(targetIndex, 0, moved);
    const activeSet = new Set(providerIDs);
    setProviderOrder([...providerIDs, ...state.providerOrder.filter((id) => !activeSet.has(id))]);
  }

  function startProviderDrag(event: DragEvent, providerID: string) {
    if (!event.dataTransfer) return;
    event.stopPropagation();
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(PROVIDER_DRAG_TYPE, providerID);
    // SAFETY: Provider drag starts only from the rendered HTML drag handle.
    const row = (event.currentTarget as HTMLElement).closest<HTMLElement>('.models-provider');
    if (row) setHostDragImage(event.dataTransfer, row, 12, row.offsetHeight / 2);
    setDraggedProviderID(providerID);
  }

  function dragOverProvider(event: DragEvent, providerID: string) {
    const sourceID = draggedProviderID() || event.dataTransfer?.getData(PROVIDER_DRAG_TYPE);
    if (!sourceID || sourceID === providerID || !activeProviderIDs().includes(providerID)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    setDragOverProviderID(providerID);
  }

  function dropProvider(event: DragEvent, providerID: string) {
    const sourceID = draggedProviderID() || event.dataTransfer?.getData(PROVIDER_DRAG_TYPE);
    if (!sourceID) return;
    event.preventDefault();
    event.stopPropagation();
    if (activeProviderIDs().includes(providerID)) reorderProvider(sourceID, providerID);
    setDraggedProviderID(null);
    setDragOverProviderID(null);
  }

  function hideModel(providerID: string, modelID: string) {
    const provider = state.providers.find((item) => item.id === providerID);
    if (provider) {
      setModelsAdded(
        providerID,
        getListedProviderModels(provider)
          .map((model) => model.id)
          .filter((id) => id !== modelID)
      );
    }
    closeContextMenu();
  }

  function positionContextMenu(element: HTMLDivElement, x: number, y: number) {
    queueMicrotask(() => {
      const maximumLeft = Math.max(
        CONTEXT_MENU_VIEWPORT_MARGIN,
        window.innerWidth - element.offsetWidth - CONTEXT_MENU_VIEWPORT_MARGIN
      );
      const maximumTop = Math.max(
        CONTEXT_MENU_VIEWPORT_MARGIN,
        window.innerHeight - element.offsetHeight - CONTEXT_MENU_VIEWPORT_MARGIN
      );
      element.style.left = `${Math.min(Math.max(CONTEXT_MENU_VIEWPORT_MARGIN, x), maximumLeft)}px`;
      element.style.top = `${Math.min(Math.max(CONTEXT_MENU_VIEWPORT_MARGIN, y), maximumTop)}px`;
    });
  }

  function renameModel(providerID: string, modelID: string) {
    const model = state.providers.find((provider) => provider.id === providerID)?.models[modelID];
    if (!model) return;
    setRenameDialog({
      providerID,
      modelID,
      originalName: model.name,
      displayName: getModelDisplayName(providerID, modelID, model.name),
    });
    closeContextMenu();
  }

  function renameProviderLimits(providerID: string) {
    if (!isProviderLimitPinned(providerID) && !canPinProviderLimits(providerID)) return;
    const provider = state.providers.find((item) => item.id === providerID);
    if (!provider) return;
    setRenameDialog({
      providerID,
      originalName: provider.name,
      displayName: state.providerLimitPins[providerID] || provider.name,
    });
    setProviderContextMenu(null);
  }

  function saveDisplayName() {
    const rename = renameDialog();
    if (!rename) return;
    if (
      !rename.modelID &&
      !isProviderLimitPinned(rename.providerID) &&
      !canPinProviderLimits(rename.providerID)
    ) {
      return;
    }
    const value = renameInputRef?.value.trim() || '';
    const isDefault =
      value === rename.originalName ||
      (!!rename.modelID &&
        value === getDefaultModelDisplayName(rename.providerID, rename.originalName));
    const name = isDefault ? '' : renameInputRef?.value || '';
    if (rename.modelID) setModelDisplayName(rename.providerID, rename.modelID, name);
    else setProviderLimitPin(rename.providerID, name);
    setRenameDialog(null);
  }

  function reloadProviders() {
    if (isReloading()) return;
    if (panelRef) {
      const header = panelRef.querySelector<HTMLElement>(':scope > .models-header');
      panelRef.style.setProperty('--chat-reselect-top', `${header?.offsetHeight ?? 0}px`);
    }
    setShowReloadIndicator(true);
    setShowRefreshAnimation(true);
    setState(storePath('providersRefreshing', true));
    reloadIndicatorTimer = setTimeout(() => {
      setShowReloadIndicator(false);
    }, MIN_RELOAD_INDICATOR_MS);
    postMessage({ type: 'providers/refresh' });
  }

  function focusFirstProviderAction() {
    queueMicrotask(() =>
      providerActionsMenuRef?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
    );
  }

  function handleProviderActionsKeyDown(event: KeyboardEvent) {
    const items = Array.from(
      providerActionsMenuRef?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []
    );
    if (!items.length) return;
    const currentIndex = items.findIndex((item) => item === document.activeElement);
    let nextIndex: number | undefined;
    if (event.key === 'ArrowDown') nextIndex = (currentIndex + 1) % items.length;
    if (event.key === 'ArrowUp') nextIndex = (currentIndex - 1 + items.length) % items.length;
    if (event.key === 'Home') nextIndex = 0;
    if (event.key === 'End') nextIndex = items.length - 1;
    if (nextIndex === undefined) return;
    event.preventDefault();
    items[nextIndex]?.focus();
  }

  async function openProviderConnection(initialProviderID: string | null = null) {
    if (providerConnectionData()) return;
    const loadingState = { providers: [], error: '', loading: true, initialProviderID };
    setProviderConnectionData(loadingState);
    try {
      const catalog = await client.config.providerCatalog();
      if (providerConnectionData() !== loadingState) return;
      setProviderConnectionData({
        providers: catalog.all,
        error: '',
        loading: false,
        initialProviderID,
      });
    } catch (error) {
      if (providerConnectionData() !== loadingState) return;
      setProviderConnectionData({
        providers: [],
        error: error instanceof Error ? error.message : String(error),
        loading: false,
        initialProviderID,
      });
    }
  }

  async function openProviderDisconnection(initialProviderID: string | null = null) {
    if (providerDisconnectionData()) return;
    const loadingState = {
      providers: [],
      connected: [],
      error: '',
      loading: true,
      initialProviderID,
    };
    setProviderDisconnectionData(loadingState);
    try {
      const catalog = await client.config.providerCatalog();
      if (providerDisconnectionData() !== loadingState) return;
      setProviderDisconnectionData({
        providers: catalog.all,
        connected: catalog.connected,
        error: '',
        loading: false,
        initialProviderID,
      });
    } catch (error) {
      if (providerDisconnectionData() !== loadingState) return;
      setProviderDisconnectionData({
        providers: [],
        connected: [],
        error: error instanceof Error ? error.message : String(error),
        loading: false,
        initialProviderID,
      });
    }
  }

  onCleanup(() => clearTimeout(reloadIndicatorTimer));

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    updateScrollbarInset();
    void loadRouting();
    if (!bodyRef)
      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    const observer = new ResizeObserver(() => updateScrollbarInset());
    observer.observe(bodyRef);
    cleanups.push(() => observer.disconnect());

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    const onPointerDown = () => {
      closeContextMenu();
      setProviderContextMenu(null);
      setShowProviderActions(false);
    };
    const onEscape = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        (!contextMenu() && !providerContextMenu() && !showProviderActions())
      ) {
        return;
      }
      event.preventDefault();
      if (showProviderActions()) providerActionsButtonRef?.focus();
      closeContextMenu();
      setProviderContextMenu(null);
      setShowProviderActions(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onEscape);
    cleanups.push(() => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onEscape);
    });

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  return (
    <div
      class={['models-panel', { 'models-list-refreshed': showRefreshAnimation() }]}
      ref={(element) => (panelRef = element)}
      onAnimationIteration={(event) => {
        if (
          event.target === event.currentTarget &&
          event.animationName === 'models-list-refresh' &&
          !isReloading()
        ) {
          setShowRefreshAnimation(false);
        }
      }}
    >
      <div class="models-header">
        <div class="models-header-inner">
          <div class="models-header-left">
            <Tooltip content="Back">
              <button
                class="chat-header-btn"
                onClick={() => {
                  setShowModels(false);
                  requestComposerFocus();
                }}
                aria-label="Back"
              >
                <NavArrowLeftControlIcon class="chat-header-back-icon" />
              </button>
            </Tooltip>
            <span class="models-header-title">Models</span>
          </div>
          <div class="models-header-actions">
            <Tooltip content="Provider actions">
              <button
                ref={(element) => (providerActionsButtonRef = element)}
                type="button"
                class="chat-header-btn"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={() => setShowProviderActions((open) => !open)}
                onKeyDown={(event) => {
                  if (event.key !== 'ArrowDown') return;
                  event.preventDefault();
                  setShowProviderActions(true);
                  focusFirstProviderAction();
                }}
                aria-label="Provider actions"
                aria-haspopup="menu"
                aria-expanded={ariaBoolean(showProviderActions())}
                aria-busy={ariaBoolean(isReloading())}
              >
                <UiIcon
                  source={menuIcon}
                  class="models-provider-actions-icon"
                  width={16}
                  height={16}
                />
              </button>
            </Tooltip>
            <Show when={showProviderActions()}>
              <div
                ref={(element) => (providerActionsMenuRef = element)}
                class="models-provider-actions-menu"
                role="menu"
                onPointerDown={(event) => event.stopPropagation()}
                onKeyDown={handleProviderActionsKeyDown}
              >
                <button
                  type="button"
                  class="models-context-menu-item"
                  role="menuitem"
                  onClick={(event) => {
                    setShowProviderActions(false);
                    if (event.altKey && supportsTerminals()) openProviderSetup();
                    else void openProviderConnection();
                  }}
                >
                  Add provider
                </button>
                <Show when={jevStatus() && !jevStatus()?.connected}>
                  <button
                    type="button"
                    class="models-context-menu-item"
                    role="menuitem"
                    onClick={() => {
                      setShowProviderActions(false);
                      void connectDecisionModel();
                    }}
                  >
                    Add decision model
                  </button>
                </Show>
                <button
                  type="button"
                  class="models-context-menu-item"
                  role="menuitem"
                  onClick={(event) => {
                    setShowProviderActions(false);
                    if (event.altKey && supportsTerminals()) openProviderLogout();
                    else void openProviderDisconnection();
                  }}
                >
                  Disconnect provider
                </button>
                <button
                  type="button"
                  class="models-context-menu-item"
                  role="menuitem"
                  disabled={isReloading()}
                  onClick={() => {
                    setShowProviderActions(false);
                    reloadProviders();
                  }}
                >
                  {isReloading() ? 'Refreshing list' : 'Refresh list'}
                </button>
                <div class="models-context-menu-separator" role="separator" />
                <button
                  type="button"
                  class="models-context-menu-item"
                  role="menuitem"
                  disabled={state.providerOrder.length === 0}
                  onClick={() => {
                    setProviderOrder([]);
                    setShowProviderActions(false);
                  }}
                >
                  Reset provider order
                </button>
              </div>
            </Show>
          </div>
        </div>
      </div>

      <Show when={state.providerRefreshPending}>
        <Notice
          tone="warning"
          class="models-provider-refresh-notice"
          title={
            runningAgentCount() > 0
              ? 'Provider synchronization queued'
              : 'Synchronizing providers with OpenCode'
          }
        >
          <Show
            when={runningAgentCount() > 0}
            fallback={<span>The provider list will update automatically.</span>}
          >
            <span>
              Updates will appear automatically when {runningAgentCount()} running{' '}
              {runningAgentCount() === 1 ? 'agent finishes' : 'agents finish'}.
              <Show when={previousRouting()}>
                {' '}
                Old and new assignments are labeled in the model list.
              </Show>
            </span>
          </Show>
        </Notice>
      </Show>

      <Show when={state.workspaceStatuses.length > 0}>
        <div class="models-toolbar">
          <div class="models-toolbar-inner flex flex-wrap items-center gap-2">
            <Show when={state.workspaceStatuses.length > 0}>
              <div class="text-[11px] text-vscode-muted">Workspaces: {workspaceStatusText()}</div>
            </Show>
          </div>
        </div>
      </Show>

      <Show when={state.providers.length > 0}>
        <div class="models-toolbar">
          <div class="models-toolbar-inner">
            <div class="models-search">
              <input
                type="text"
                class="models-search-input"
                value={query()}
                onInput={(e) => setQuery(e.currentTarget.value)}
                placeholder="Filter providers or models"
                aria-label="Filter providers or models"
                spellcheck={false}
              />
              <Show when={query().length > 0}>
                <Tooltip content="Clear filter">
                  <button
                    type="button"
                    class="models-search-clear"
                    onClick={() => setQuery('')}
                    aria-label="Clear filter"
                  >
                    <UiIcon source={xmarkIcon} width={12} height={12} />
                  </button>
                </Tooltip>
              </Show>
            </div>
          </div>
        </div>
      </Show>

      <div class="models-body" ref={(el) => (bodyRef = el)}>
        <div class="models-body-inner">
          <Show
            when={
              nativeStatus()?.visible &&
              (nativeStatus()?.supported || nativeStatus()?.model) &&
              (!normalizedQuery() || /opencode|native|decision/.test(normalizedQuery()))
            }
          >
            <NativeDecisionProviderSection
              status={nativeStatus()!}
              onStatusChange={applyDecisionProviderStatus}
            />
          </Show>
          <Show
            when={
              jevStatus()?.connected &&
              (!normalizedQuery() || /typesafe|jev|decision/.test(normalizedQuery()))
            }
          >
            <DecisionProviderSection
              status={jevStatus()!}
              onStatusChange={applyDecisionProviderStatus}
            />
          </Show>
          <Show
            when={state.providers.length > 0}
            fallback={<div class="models-empty">No providers configured</div>}
          >
            <Show
              when={filteredProviders().length > 0}
              fallback={<div class="models-empty">No matching models</div>}
            >
              <For each={filteredProviderIDs()}>
                {(providerID) => {
                  const entry = () => filteredProviderEntries().get(providerID)!;
                  return (
                    <ProviderSection
                      provider={entry().provider}
                      models={entry().models}
                      maxCapabilityCount={maxCapabilityCount()}
                      visionDelegationAvailable={visionDelegationAvailable()}
                      reconnectRequired={providerRequiresReconnection(providerID)}
                      forceExpanded={normalizedQuery().length > 0}
                      routing={displayedRouting()}
                      jevHandlesAutoApprove={jevHandlesAutoApprove()}
                      previousRouting={
                        state.providerRefreshPending ? previousDisplayedRouting() : null
                      }
                      reorderable={!normalizedQuery() && activeProviderIDs().includes(providerID)}
                      modelsReorderable={!normalizedQuery()}
                      dragging={draggedProviderID() === providerID}
                      dragOver={dragOverProviderID() === providerID}
                      contextMenuModelID={
                        contextMenu()?.providerID === providerID
                          ? (contextMenu()?.modelID ?? null)
                          : null
                      }
                      providerContextMenuOpen={providerContextMenu()?.providerID === providerID}
                      onDragStart={(event) => startProviderDrag(event, providerID)}
                      onDragOver={(event) => dragOverProvider(event, providerID)}
                      onDragLeave={() => {
                        if (dragOverProviderID() === providerID) setDragOverProviderID(null);
                      }}
                      onDrop={(event) => dropProvider(event, providerID)}
                      onDragEnd={() => {
                        setDraggedProviderID(null);
                        setDragOverProviderID(null);
                      }}
                      onReorder={(offset) => {
                        const providerIDs = activeProviderIDs();
                        const index = providerIDs.indexOf(providerID);
                        const targetID = providerIDs[index + offset];
                        if (targetID) reorderProvider(providerID, targetID);
                      }}
                      onOpenContextMenu={(next) => {
                        setProviderContextMenu(null);
                        setContextMenu(next);
                      }}
                      onOpenProviderContextMenu={(next) => {
                        closeContextMenu();
                        setProviderContextMenu(next);
                      }}
                      onOpenModelCatalog={() => setModelCatalogProvider(entry().provider)}
                    />
                  );
                }}
              </For>
            </Show>
          </Show>
        </div>
      </div>

      <Show when={contextMenu()} keyed>
        {(menu) => (
          <Portal>
            <div
              ref={(element) => positionContextMenu(element, menu.x, menu.y)}
              class="models-context-menu"
              style={{ left: `${menu.x}px`, top: `${menu.y}px` }}
              onPointerDown={(event) => event.stopPropagation()}
            >
              <button
                type="button"
                class="models-context-menu-item"
                onClick={() => {
                  setModelPinned(
                    menu.providerID,
                    menu.modelID,
                    !isModelPinned(menu.providerID, menu.modelID)
                  );
                  closeContextMenu();
                }}
              >
                {isModelPinned(menu.providerID, menu.modelID) ? 'Unpin' : 'Pin'} model
              </button>
              <button
                type="button"
                class="models-context-menu-item"
                onClick={() => renameModel(menu.providerID, menu.modelID)}
              >
                Rename model
              </button>
              <Show when={state.modelDisplayNames[`${menu.providerID}:${menu.modelID}`]}>
                <button
                  type="button"
                  class="models-context-menu-item"
                  onClick={() => {
                    setModelDisplayName(menu.providerID, menu.modelID, '');
                    closeContextMenu();
                  }}
                >
                  Reset model name
                </button>
              </Show>
              <button
                type="button"
                class="models-context-menu-item"
                onClick={() => hideModel(menu.providerID, menu.modelID)}
              >
                Hide model
              </button>
              <div class="models-context-menu-separator" role="separator" />
              <button
                type="button"
                class="models-context-menu-item"
                disabled={isSaving()}
                onClick={() =>
                  void saveRouting({
                    target: 'small_model',
                    providerID: menu.providerID,
                    modelID: menu.modelID,
                    unset: isModelRoute(titleOrSmallModel(), menu.providerID, menu.modelID)
                      ? true
                      : undefined,
                  })
                }
              >
                {isModelRoute(titleOrSmallModel(), menu.providerID, menu.modelID)
                  ? "Don't use"
                  : 'Use'}
                {usesTitleModel() ? ' for ' : ' as '}
                <strong>{usesTitleModel() ? 'session titles' : 'small'}</strong>
                {usesTitleModel() ? '' : ' model'}
              </button>
              <button
                type="button"
                class="models-context-menu-item"
                disabled={isSaving()}
                onClick={() =>
                  void saveRouting({
                    target: 'commit_message',
                    providerID: menu.providerID,
                    modelID: menu.modelID,
                    unset: isModelRoute(routing().commitMessageModel, menu.providerID, menu.modelID)
                      ? true
                      : undefined,
                  })
                }
              >
                {isModelRoute(routing().commitMessageModel, menu.providerID, menu.modelID)
                  ? "Don't use for "
                  : 'Use for '}
                <strong>commit messages</strong>
              </button>
              <button
                type="button"
                class="models-context-menu-item"
                disabled={isSaving()}
                title="Changes walkthroughs use this model. Leave unset to use the active chat's selected model and reasoning."
                onClick={() =>
                  void saveRouting({
                    target: 'review',
                    providerID: menu.providerID,
                    modelID: menu.modelID,
                    unset: isModelRoute(routing().reviewModel, menu.providerID, menu.modelID)
                      ? true
                      : undefined,
                  })
                }
              >
                {isModelRoute(routing().reviewModel, menu.providerID, menu.modelID)
                  ? "Don't use for "
                  : 'Use for '}
                <strong>reviews</strong>
              </button>
              <button
                type="button"
                class="models-context-menu-item"
                disabled={
                  isSaving() ||
                  (!isModelRoute(routing().followupModel, menu.providerID, menu.modelID) &&
                    (state.serverStatus.state !== 'running' || state.serverStatus.apiVersion !== 2))
                }
                title="Suggest optional next actions using an additional model request. Leave unset to use the session model and reasoning. Disable with varro.followups.enabled. Requires OpenCode V2."
                onClick={() =>
                  void saveRouting({
                    target: 'followups',
                    providerID: menu.providerID,
                    modelID: menu.modelID,
                    unset: isModelRoute(routing().followupModel, menu.providerID, menu.modelID)
                      ? true
                      : undefined,
                  })
                }
              >
                {isModelRoute(routing().followupModel, menu.providerID, menu.modelID)
                  ? 'Use session model for '
                  : 'Use for '}
                <strong>follow-ups</strong>
              </button>
              <button
                type="button"
                class="models-context-menu-item"
                disabled={isSaving()}
                onClick={() =>
                  void saveRouting({
                    target: 'auto_approve',
                    providerID: menu.providerID,
                    modelID: menu.modelID,
                    unset: isModelRoute(routing().autoApproveModel, menu.providerID, menu.modelID)
                      ? true
                      : undefined,
                  })
                }
              >
                {isModelRoute(routing().autoApproveModel, menu.providerID, menu.modelID)
                  ? "Don't use for "
                  : 'Use for '}
                <strong>auto-approve</strong>
              </button>
              <For each={routableAgentNames()}>
                {(agentName) => {
                  const isAssigned = () =>
                    isModelRoute(
                      agentName === VISION_AGENT_NAME && routing().globalVisionModel !== undefined
                        ? routing().globalVisionModel
                        : displayedRouting().agentModels[agentName],
                      menu.providerID,
                      menu.modelID
                    );
                  return (
                    <button
                      type="button"
                      class="models-context-menu-item"
                      disabled={
                        isSaving() ||
                        (agentName === VISION_AGENT_NAME &&
                          !isAssigned() &&
                          !modelSupportsVision(menu.providerID, menu.modelID, state.providers))
                      }
                      title={
                        agentName === VISION_AGENT_NAME
                          ? 'Global vision agent model'
                          : 'Project agent model'
                      }
                      onClick={() =>
                        void saveRouting({
                          target: 'agent',
                          agentName,
                          providerID: menu.providerID,
                          modelID: menu.modelID,
                          unset: isAssigned() ? true : undefined,
                        })
                      }
                    >
                      {isAssigned() ? "Don't use for " : 'Use for '}
                      <strong>{agentName}</strong> agent
                    </button>
                  );
                }}
              </For>
              <Show
                when={
                  !completionUnavailableReason(menu) ||
                  isModelRoute(
                    routing().promptCompletionModel ?? null,
                    menu.providerID,
                    menu.modelID
                  )
                }
              >
                <div class="models-context-menu-separator" role="separator" />
                <div role="group" aria-label="Prompt completion">
                  <button
                    type="button"
                    class="models-context-menu-item"
                    disabled={isSaving()}
                    title={
                      completionUnavailableReason(menu) ||
                      'Suggest prompt continuations through a direct API using your draft and recent prompts. Tab accepts; Escape dismisses.'
                    }
                    onClick={() =>
                      void saveRouting({
                        target: 'prompt_completion',
                        providerID: menu.providerID,
                        modelID: menu.modelID,
                        unset: isModelRoute(
                          routing().promptCompletionModel ?? null,
                          menu.providerID,
                          menu.modelID
                        )
                          ? true
                          : undefined,
                      })
                    }
                  >
                    {isModelRoute(
                      routing().promptCompletionModel ?? null,
                      menu.providerID,
                      menu.modelID
                    )
                      ? "Don't use for "
                      : 'Use for '}
                    <strong>prompt completion</strong>
                  </button>
                  <Show when={!completionUnavailableReason(menu)}>
                    <button
                      type="button"
                      class="models-context-menu-item"
                      disabled={isTestingCompletion()}
                      title="Make one direct API request using a sample draft. This may consume provider usage; it does not change your completion model."
                      onClick={() => void testCompletion(menu)}
                    >
                      Test prompt completion
                    </button>
                  </Show>
                </div>
              </Show>
            </div>
          </Portal>
        )}
      </Show>
      <Show when={providerContextMenu()} keyed>
        {(menu) => (
          <Portal>
            <div
              ref={(element) => positionContextMenu(element, menu.x, menu.y)}
              class="models-context-menu models-provider-context-menu"
              style={{ left: `${menu.x}px`, top: `${menu.y}px` }}
              onPointerDown={(event) => event.stopPropagation()}
            >
              <button
                type="button"
                class="models-context-menu-item"
                disabled={
                  !isProviderLimitPinned(menu.providerID) && !canPinProviderLimits(menu.providerID)
                }
                title={
                  !isProviderLimitPinned(menu.providerID) && !canPinProviderLimits(menu.providerID)
                    ? 'Pinning requires available provider limits.'
                    : undefined
                }
                onClick={() => {
                  if (isProviderLimitPinned(menu.providerID)) {
                    setProviderLimitPin(menu.providerID, null);
                    setProviderContextMenu(null);
                  } else renameProviderLimits(menu.providerID);
                }}
              >
                {isProviderLimitPinned(menu.providerID)
                  ? 'Unpin limits from status bar'
                  : 'Pin limits to status bar'}
              </button>
              <Show when={isProviderLimitPinned(menu.providerID)}>
                <button
                  type="button"
                  class="models-context-menu-item"
                  onClick={() => renameProviderLimits(menu.providerID)}
                >
                  Rename status-bar provider
                </button>
              </Show>
              <div class="models-context-menu-separator" role="separator" />
              <button
                type="button"
                class="models-context-menu-item"
                onClick={() => {
                  setProviderVisible(menu.providerID, !isProviderVisible(menu.providerID));
                  setProviderContextMenu(null);
                }}
              >
                {isProviderVisible(menu.providerID) ? 'Hide' : 'Show'} provider
              </button>
              <button
                type="button"
                class="models-context-menu-item"
                disabled={menu.providerID === 'opencode'}
                onClick={() => {
                  setProviderContextMenu(null);
                  void openProviderDisconnection(menu.providerID);
                }}
              >
                Disconnect provider
              </button>
              <div class="models-context-menu-separator" role="separator" />
              <button
                type="button"
                class="models-context-menu-item"
                disabled={!state.modelOrder.some((key) => key.startsWith(`${menu.providerID}:`))}
                onClick={() => {
                  setModelOrder(menu.providerID, []);
                  setProviderContextMenu(null);
                }}
              >
                Reset model order
              </button>
            </div>
          </Portal>
        )}
      </Show>
      <Show when={renameDialog()}>
        {(rename) => (
          <Portal>
            <div
              class="provider-connect-overlay"
              onKeyDown={(event) => {
                if (event.key !== 'Escape') return;
                event.preventDefault();
                setRenameDialog(null);
              }}
            >
              <form
                ref={modalFocus()}
                class="provider-connect-dialog service-dialog models-model-rename-dialog"
                role="dialog"
                aria-modal="true"
                aria-labelledby="models-model-rename-title"
                onSubmit={(event) => {
                  event.preventDefault();
                  saveDisplayName();
                }}
              >
                <ProviderDialogHeader
                  id="models-model-rename-title"
                  icon={editPencilIcon}
                  title={rename().modelID ? 'Rename model' : 'Status-bar provider limits'}
                  provider={
                    rename().modelID
                      ? `${state.providers.find((provider) => provider.id === rename().providerID)?.name ?? rename().providerID} · ${rename().originalName}`
                      : rename().originalName
                  }
                  onClose={() => setRenameDialog(null)}
                />
                <div class="provider-connect-body">
                  <div class="provider-connect-form">
                    <label class="provider-connect-field">
                      Display name
                      <input
                        ref={(element) => {
                          renameInputRef = element;
                          queueMicrotask(() => element.select());
                        }}
                        class="provider-connect-input"
                        data-autofocus
                        value={rename().displayName}
                        onKeyDown={(event) => {
                          if (event.key !== 'Enter') return;
                          event.preventDefault();
                          saveDisplayName();
                        }}
                        aria-label={
                          rename().modelID ? 'Model display name' : 'Status-bar provider name'
                        }
                        autocomplete="off"
                      />
                    </label>
                    <div class="models-model-rename-hint">
                      {rename().modelID ? (
                        <>
                          Clear this field to restore <strong>{rename().originalName}</strong>.
                        </>
                      ) : (
                        'Only changes the status-bar name. Leave blank to use the provider name. Limits show the percentage remaining.'
                      )}
                    </div>
                    <div class="provider-connect-actions service-form-actions">
                      <button
                        type="button"
                        class="provider-connect-secondary"
                        onClick={() => setRenameDialog(null)}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        class="provider-connect-primary"
                        disabled={
                          !rename().modelID &&
                          !isProviderLimitPinned(rename().providerID) &&
                          !canPinProviderLimits(rename().providerID)
                        }
                        onClick={saveDisplayName}
                      >
                        <Show when={rename().modelID} fallback="Save">
                          <UiIcon source={checkIcon} width={16} />
                          Save name
                        </Show>
                      </button>
                    </div>
                  </div>
                </div>
              </form>
            </div>
          </Portal>
        )}
      </Show>
      <Show when={providerConnectionData()}>
        {(data) => (
          <ProviderConnectionDialog
            catalogProviders={data().providers}
            providerLoadError={data().error}
            isLoadingProviders={data().loading}
            initialProviderID={data().initialProviderID}
            onClose={() => setProviderConnectionData(null)}
          />
        )}
      </Show>
      <Show when={modelCatalogProvider()} keyed>
        {(provider) => (
          <ModelCatalogDialog provider={provider} onClose={() => setModelCatalogProvider(null)} />
        )}
      </Show>
      <Show when={providerDisconnectionData()}>
        {(data) => (
          <ProviderDisconnectionDialog
            catalogProviders={data().providers}
            connectedProviderIDs={data().connected}
            providerLoadError={data().error}
            isLoadingProviders={data().loading}
            initialProviderID={data().initialProviderID}
            providerConfigPaths={routing().providerConfigPaths}
            onClose={() => setProviderDisconnectionData(null)}
          />
        )}
      </Show>
    </div>
  );
}

function ModelCatalogDialog(props: { provider: ModelProvider; onClose: () => void }) {
  const [query, setQuery] = createSignal('');
  const openingProvider = untrack(() => props.provider);
  const [catalogProvider, setCatalogProvider] = createSignal<ModelProvider>(openingProvider);
  const [isLoading, setIsLoading] = createSignal(true);
  const [loadError, setLoadError] = createSignal('');
  const allModels = createMemo(() =>
    sortProviderModels(Object.values(catalogProvider().models), catalogProvider().id)
  );
  const initialModelIDs = untrack(
    () => new Set(getListedProviderModels(openingProvider).map((model) => model.id))
  );
  const [selectedModelIDs, setSelectedModelIDs] = createSignal(new Set(initialModelIDs));
  const normalizedQuery = createMemo(() => query().trim().toLocaleLowerCase());
  const hasChanges = createMemo(() => {
    const selected = selectedModelIDs();
    return (
      selected.size !== initialModelIDs.size ||
      [...selected].some((modelID) => !initialModelIDs.has(modelID))
    );
  });
  const changeCount = createMemo(() => {
    const selected = selectedModelIDs();
    let count = 0;
    for (const modelID of selected) {
      if (!initialModelIDs.has(modelID)) count += 1;
    }
    for (const modelID of initialModelIDs) {
      if (!selected.has(modelID)) count += 1;
    }
    return count;
  });
  const matchingModels = createMemo(() => {
    const search = normalizedQuery();
    let models: ProviderModel[];
    if (!search) {
      models = !isLargeModelCatalog(catalogProvider())
        ? allModels()
        : allModels().filter(
            (model) => initialModelIDs.has(model.id) || selectedModelIDs().has(model.id)
          );
    } else {
      models = allModels().filter((model) =>
        [model.name, model.id].some((value) => value.toLocaleLowerCase().includes(search))
      );
    }

    return models.toSorted(
      (a, b) => Number(initialModelIDs.has(b.id)) - Number(initialModelIDs.has(a.id))
    );
  });
  const visibleModels = createMemo(() => matchingModels().slice(0, MODEL_CATALOG_RESULT_LIMIT));
  const listLabel = () => {
    const count = matchingModels().length;
    if (count > MODEL_CATALOG_RESULT_LIMIT)
      return `Showing ${MODEL_CATALOG_RESULT_LIMIT} of ${count} matches`;
    if (normalizedQuery()) return `${count} ${count === 1 ? 'match' : 'matches'}`;
    if (isLargeModelCatalog(catalogProvider())) return 'Your models';
    return allModels().length > 9 ? 'Available models' : 'Choose models for the model picker.';
  };
  let catalogBody: HTMLDivElement | undefined;
  function filterCatalog(value: string) {
    setQuery(value);
    if (catalogBody) catalogBody.scrollTop = 0;
  }
  let searchInputRef: HTMLInputElement | undefined;

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    let active = true;
    void (async () => {
      try {
        const result = await client.config.providers();
        if (!active) return;
        const refreshedProvider = result.providers.find(
          (provider) => provider.id === props.provider.id
        );
        if (!refreshedProvider) {
          throw new Error(`${props.provider.name} is no longer available`);
        }
        if (!isLargeModelCatalog(refreshedProvider)) {
          for (const model of getListedProviderModels(refreshedProvider)) {
            initialModelIDs.add(model.id);
          }
          setSelectedModelIDs(new Set(initialModelIDs));
        }
        setCatalogProvider(refreshedProvider);
        setState(
          storePath(
            'providers',
            state.providers.map((provider) =>
              provider.id === refreshedProvider.id ? refreshedProvider : provider
            )
          )
        );
        setState(storePath('providerDefaults', { ...state.providerDefaults, ...result.default }));
      } catch (error) {
        if (!active) return;
        setLoadError(error instanceof Error ? error.message : String(error));
      }
      if (!active) return;
      setIsLoading(false);
      queueMicrotask(() => searchInputRef?.focus());
    })();
    cleanups.push(() => {
      active = false;
    });

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  function toggleModel(modelID: string, selected: boolean) {
    setSelectedModelIDs((current) => {
      const next = new Set(current);
      if (selected) next.add(modelID);
      else next.delete(modelID);
      return next;
    });
  }

  function saveChanges() {
    if (!hasChanges()) return;
    setModelsAdded(props.provider.id, [...selectedModelIDs()]);
    props.onClose();
  }

  return (
    <Portal>
      <div
        class="provider-connect-overlay"
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          props.onClose();
        }}
      >
        <div
          ref={modalFocus()}
          class="provider-connect-dialog service-dialog models-model-catalog-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="models-model-catalog-title"
        >
          <ProviderDialogHeader
            id="models-model-catalog-title"
            icon={cubeIcon}
            title="Manage models"
            provider={`${props.provider.name} · ${isLoading() ? 'Refreshing available models...' : `${allModels().length} available`}`}
            onClose={props.onClose}
          />
          <div class="models-model-catalog-search">
            <div class="models-search">
              <UiIcon source={searchIcon} width={16} />
              <input
                ref={(element) => (searchInputRef = element)}
                data-autofocus
                type="text"
                class="models-search-input"
                value={query()}
                onInput={(event) => filterCatalog(event.currentTarget.value)}
                placeholder="Search by name or ID"
                aria-label={`Search ${props.provider.name} models`}
                autocomplete="off"
                spellcheck={false}
                disabled={isLoading()}
              />
              <Show when={query()}>
                <button
                  class="models-search-clear"
                  type="button"
                  aria-label="Clear search"
                  onClick={() => {
                    filterCatalog('');
                    searchInputRef?.focus();
                  }}
                >
                  <UiIcon source={xmarkIcon} width={14} />
                </button>
              </Show>
            </div>
            <Show when={!isLoading()}>
              <p aria-live="polite">{listLabel()}</p>
            </Show>
          </div>
          <div
            ref={(el) => (catalogBody = el)}
            class="provider-connect-body models-model-catalog-body"
          >
            <Show
              when={!isLoading()}
              fallback={
                <div class="models-model-catalog-loading" role="status">
                  Refreshing model catalog...
                </div>
              }
            >
              <Show when={loadError()}>
                {(message) => (
                  <Notice
                    tone="error"
                    class="models-model-catalog-error"
                    title="Could not refresh the catalog"
                  >
                    <p>{message()}. Showing cached models.</p>
                  </Notice>
                )}
              </Show>
              <Show
                when={visibleModels().length > 0}
                fallback={
                  <div class="provider-connect-empty models-model-catalog-empty">
                    {normalizedQuery() ? 'No matching models' : 'Search the catalog to add models.'}
                  </div>
                }
              >
                <div class="models-model-catalog-list">
                  <For each={visibleModels()}>
                    {(model) => (
                      <Tooltip content={model.id}>
                        <label class="models-model-catalog-row">
                          <input
                            type="checkbox"
                            class="models-checkbox"
                            checked={selectedModelIDs().has(model.id)}
                            onChange={(event) => toggleModel(model.id, event.currentTarget.checked)}
                          />
                          <span class="models-model-catalog-name">
                            <FormattedModelName
                              name={getDefaultModelDisplayName(props.provider.id, model.name)}
                              showSpeedLabel
                            />
                            <span class="models-model-catalog-id sr-only">({model.id})</span>
                          </span>
                          <Show
                            when={
                              selectedModelIDs().has(model.id) !== initialModelIDs.has(model.id)
                            }
                          >
                            <span class="models-model-change">
                              {selectedModelIDs().has(model.id) ? 'Added' : 'Removed'}
                            </span>
                          </Show>
                        </label>
                      </Tooltip>
                    )}
                  </For>
                </div>
              </Show>
            </Show>
          </div>
          <div class="models-model-catalog-footer">
            <span class="models-model-catalog-status" aria-live="polite">
              {selectedModelIDs().size} selected
              <Show
                when={hasChanges()}
              >{` · ${changeCount()} unsaved ${changeCount() === 1 ? 'change' : 'changes'}`}</Show>
            </span>
            <div class="provider-connect-actions service-form-actions">
              <button type="button" class="provider-connect-secondary" onClick={props.onClose}>
                Cancel
              </button>
              <button
                type="button"
                class="provider-connect-primary"
                disabled={isLoading() || !hasChanges()}
                onClick={saveChanges}
              >
                Save changes
              </button>
            </div>
          </div>
        </div>
      </div>
    </Portal>
  );
}

function ProviderSection(props: {
  provider: ModelProvider;
  models: ProviderModel[];
  maxCapabilityCount: number;
  visionDelegationAvailable: boolean;
  reconnectRequired: boolean;
  forceExpanded: boolean;
  routing: OpenCodeModelRouting;
  jevHandlesAutoApprove: boolean;
  previousRouting: OpenCodeModelRouting | null;
  reorderable: boolean;
  modelsReorderable: boolean;
  dragging: boolean;
  dragOver: boolean;
  /** Model whose context menu is open, so its row stays identified while the menu covers it. */
  contextMenuModelID: string | null;
  providerContextMenuOpen: boolean;
  onDragStart: (event: DragEvent) => void;
  onDragOver: (event: DragEvent) => void;
  onDragLeave: () => void;
  onDrop: (event: DragEvent) => void;
  onDragEnd: () => void;
  onReorder: (offset: -1 | 1) => void;
  onOpenContextMenu: (menu: ModelContextMenuState) => void;
  onOpenProviderContextMenu: (menu: ProviderContextMenuState) => void;
  onOpenModelCatalog: () => void;
}) {
  const isModelEnabled = (modelID: string) =>
    !state.hiddenModels.includes(modelVisibilityKey(props.provider.id, modelID));
  const enabledCount = () => props.models.filter((model) => isModelEnabled(model.id)).length;
  const hasRouteTags = createMemo(() =>
    props.models.some(
      (model) =>
        getModelRouteTags(
          props.routing,
          props.provider.id,
          model.id,
          props.previousRouting,
          props.jevHandlesAutoApprove
        ).length > 0
    )
  );

  const [expanded, setExpanded] = createSignal(
    untrack(() => hasRouteTags() || (isProviderVisible(props.provider.id) && enabledCount() > 0))
  );
  const [draggedModelID, setDraggedModelID] = createSignal<string | null>(null);
  const [dragOverModelID, setDragOverModelID] = createSignal<string | null>(null);
  const [modelList, setModelList] = createSignal<HTMLDivElement>();
  createEffect(
    () => modelList(),
    (list) => {
      if (!list) return;
      let frame = 0;
      const schedule = () => {
        if (frame) return;
        frame = requestAnimationFrame(() => {
          frame = 0;
          fitModelRowLabels(list);
        });
      };
      // Row content changes (tags, names, markers) do not resize the list, so watch the DOM too.
      const mutationObserver = new MutationObserver(schedule);
      mutationObserver.observe(list, { childList: true, subtree: true, characterData: true });
      const resizeObserver =
        globalThis.ResizeObserver === undefined ? null : new globalThis.ResizeObserver(schedule);
      resizeObserver?.observe(list);
      schedule();
      return () => {
        cancelAnimationFrame(frame);
        mutationObserver.disconnect();
        resizeObserver?.disconnect();
      };
    }
  );
  createEffect(
    () => ({
      visible: isProviderVisible(props.provider.id),
      modelCount: props.models.length,
      tagged: hasRouteTags(),
      hasEnabledModels: enabledCount() > 0,
    }),
    ({ visible, modelCount, tagged, hasEnabledModels }, previous) => {
      if (!previous) return;
      if (visible !== previous.visible) {
        setExpanded(tagged || (visible && hasEnabledModels));
      } else if (!visible && tagged && !previous.tagged) {
        setExpanded(true);
      } else if (visible && previous.modelCount === 0 && modelCount > 0) {
        setExpanded(true);
      }
    }
  );

  const allEnabled = () => props.models.length > 0 && enabledCount() === props.models.length;
  const someEnabled = () => enabledCount() > 0 && !allEnabled();
  const isExpanded = () => props.forceExpanded || props.reconnectRequired || expanded();
  function toggleProvider() {
    const visible = !allEnabled();

    setModelsVisible(
      props.provider.id,
      props.models.map((model) => model.id),
      visible
    );
  }

  function reorderModel(sourceID: string, targetID: string) {
    if (sourceID === targetID) return;
    const modelIDs = props.models.map((model) => model.id);
    const sourceIndex = modelIDs.indexOf(sourceID);
    const targetIndex = modelIDs.indexOf(targetID);
    const moved = modelIDs[sourceIndex];
    if (!moved || targetIndex < 0) return;

    modelIDs.splice(sourceIndex, 1);
    modelIDs.splice(targetIndex, 0, moved);
    setModelOrder(props.provider.id, modelIDs);
  }

  function draggedModel(event: DragEvent) {
    if (draggedModelID()) return draggedModelID();
    const key = event.dataTransfer?.getData(MODEL_DRAG_TYPE) ?? '';
    const prefix = `${props.provider.id}:`;
    return key.startsWith(prefix) ? key.slice(prefix.length) : null;
  }

  function startModelDrag(event: DragEvent, modelID: string) {
    if (!event.dataTransfer) return;
    event.stopPropagation();
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(MODEL_DRAG_TYPE, modelVisibilityKey(props.provider.id, modelID));
    // SAFETY: Model drag starts only from the rendered HTML drag handle.
    const row = (event.currentTarget as HTMLElement).closest<HTMLElement>('.models-model-row');
    if (row) setHostDragImage(event.dataTransfer, row, 12, row.offsetHeight / 2);
    setDraggedModelID(modelID);
  }

  function dragOverModel(event: DragEvent, modelID: string) {
    const sourceID = draggedModel(event);
    if (!sourceID || sourceID === modelID) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    setDragOverModelID(modelID);
  }

  function dropModel(event: DragEvent, modelID: string) {
    const sourceID = draggedModel(event);
    if (!sourceID) return;
    event.preventDefault();
    event.stopPropagation();
    reorderModel(sourceID, modelID);
    setDraggedModelID(null);
    setDragOverModelID(null);
  }

  return (
    <div
      class={`models-provider${props.dragging ? ' is-dragging' : ''}${props.dragOver ? ' is-drag-over' : ''}`}
      onDragEnter={props.onDragOver}
      onDragOver={props.onDragOver}
      onDragLeave={(event) => {
        if (
          event.relatedTarget instanceof Node &&
          event.currentTarget.contains(event.relatedTarget)
        ) {
          return;
        }
        props.onDragLeave();
      }}
      onDrop={props.onDrop}
    >
      <div
        class={`models-provider-header${props.providerContextMenuOpen ? ' is-context-target' : ''}`}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onOpenProviderContextMenu({
            x: event.clientX,
            y: event.clientY,
            providerID: props.provider.id,
          });
        }}
      >
        <Show when={props.reorderable}>
          <button
            type="button"
            class="models-provider-drag-handle"
            draggable="true"
            title="Drag to reorder provider"
            aria-label={`Reorder provider: ${props.provider.name}`}
            onDragStart={props.onDragStart}
            onDragEnd={props.onDragEnd}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
              event.preventDefault();
              props.onReorder(event.key === 'ArrowUp' ? -1 : 1);
            }}
          >
            <svg width="8" height="12" viewBox="0 0 8 12" fill="currentColor" aria-hidden="true">
              <circle cx="2" cy="2" r="1" />
              <circle cx="6" cy="2" r="1" />
              <circle cx="2" cy="6" r="1" />
              <circle cx="6" cy="6" r="1" />
              <circle cx="2" cy="10" r="1" />
              <circle cx="6" cy="10" r="1" />
            </svg>
          </button>
        </Show>
        <button
          class="models-provider-toggle"
          onClick={() => !props.forceExpanded && setExpanded((v) => !v)}
        >
          <UiIcon
            source={navArrowRightIcon}
            class={`models-chevron ${isExpanded() ? 'expanded' : ''}`}
            width={12}
            height={12}
          />
          <span class="models-provider-name">{props.provider.name}</span>
          <Show when={!isProviderVisible(props.provider.id)}>
            <span class="models-provider-hidden-marker">Hidden</span>
          </Show>
          <span class="models-provider-count">
            {props.reconnectRequired
              ? 'Reconnect'
              : isLargeModelCatalog(props.provider)
                ? `${props.models.length} added`
                : `${enabledCount()}/${props.models.length}`}
          </span>
        </button>
        <Show when={!props.reconnectRequired}>
          <Show
            when={isLargeModelCatalog(props.provider) || hasManagedModelCatalog(props.provider.id)}
          >
            <button
              type="button"
              class="models-provider-models-button"
              onClick={props.onOpenModelCatalog}
            >
              Add models
            </button>
          </Show>
          <Show when={props.models.length > 0}>
            <ProviderCheckbox
              checked={allEnabled()}
              indeterminate={someEnabled()}
              onChange={toggleProvider}
            />
          </Show>
        </Show>
      </div>

      <Show when={isExpanded()}>
        <Show
          when={!props.reconnectRequired}
          fallback={
            <div class="models-provider-auth-required">
              <span>Authentication is required to load available models.</span>
              <button type="button" onClick={() => requestProviderConnection(props.provider.id)}>
                Re-authenticate
              </button>
            </div>
          }
        >
          <div
            ref={setModelList}
            class="models-model-list"
            style={{ '--models-capability-count': props.maxCapabilityCount }}
          >
            <For each={props.models}>
              {(model) => {
                const supportsTools = () =>
                  modelSupportsTools(props.provider.id, model.id, state.providers);
                const supportsVariants = () =>
                  modelSupportsVariants(props.provider.id, model.id, state.providers);
                const supportsVision = () =>
                  modelSupportsVision(props.provider.id, model.id, state.providers);
                const usesVisionProxy = () =>
                  !supportsVision() && supportsTools() && props.visionDelegationAvailable;
                const supportsPdf = () =>
                  modelSupportsPdf(props.provider.id, model.id, state.providers);
                const supportsAudio = () =>
                  modelSupportsAudio(props.provider.id, model.id, state.providers);
                const supportsVideo = () =>
                  modelSupportsVideo(props.provider.id, model.id, state.providers);
                const routeTags = () =>
                  getModelRouteTags(
                    props.routing,
                    props.provider.id,
                    model.id,
                    props.previousRouting,
                    props.jevHandlesAutoApprove
                  );
                const releaseDate = () => formatModelReleaseDate(model.release_date);

                return (
                  <label
                    class={`models-model-row${draggedModelID() === model.id ? ' is-dragging' : ''}${dragOverModelID() === model.id ? ' is-drag-over' : ''}${props.contextMenuModelID === model.id ? ' is-context-target' : ''}`}
                    onDragEnter={(event) => dragOverModel(event, model.id)}
                    onDragOver={(event) => dragOverModel(event, model.id)}
                    onDragLeave={(event) => {
                      if (
                        event.relatedTarget instanceof Node &&
                        event.currentTarget.contains(event.relatedTarget)
                      ) {
                        return;
                      }
                      if (dragOverModelID() === model.id) setDragOverModelID(null);
                    }}
                    onDrop={(event) => dropModel(event, model.id)}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      props.onOpenContextMenu({
                        x: event.clientX,
                        y: event.clientY,
                        providerID: props.provider.id,
                        modelID: model.id,
                      });
                    }}
                  >
                    <Show
                      when={props.modelsReorderable && props.models.length > 1}
                      fallback={<span class="models-model-drag-spacer" aria-hidden="true" />}
                    >
                      <span
                        class="models-model-drag-handle"
                        draggable="true"
                        role="button"
                        tabindex={0}
                        title="Drag to reorder model"
                        aria-label={`Reorder model: ${getModelDisplayName(props.provider.id, model.id, model.name)}`}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                        }}
                        onDragStart={(event) => startModelDrag(event, model.id)}
                        onDragEnd={() => {
                          setDraggedModelID(null);
                          setDragOverModelID(null);
                        }}
                        onKeyDown={(event) => {
                          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                          event.preventDefault();
                          event.stopPropagation();
                          const index = props.models.findIndex((item) => item.id === model.id);
                          const targetID =
                            props.models[index + (event.key === 'ArrowUp' ? -1 : 1)]?.id;
                          if (targetID) reorderModel(model.id, targetID);
                        }}
                      >
                        <svg
                          width="8"
                          height="12"
                          viewBox="0 0 8 12"
                          fill="currentColor"
                          aria-hidden="true"
                        >
                          <circle cx="2" cy="2" r="1" />
                          <circle cx="6" cy="2" r="1" />
                          <circle cx="2" cy="6" r="1" />
                          <circle cx="6" cy="6" r="1" />
                          <circle cx="2" cy="10" r="1" />
                          <circle cx="6" cy="10" r="1" />
                        </svg>
                      </span>
                    </Show>
                    <input
                      type="checkbox"
                      class="models-checkbox"
                      checked={isModelEnabled(model.id)}
                      onChange={(e) =>
                        setModelVisible(props.provider.id, model.id, e.currentTarget.checked)
                      }
                    />
                    <span class="models-model-name-wrap">
                      <span class="models-model-name">
                        <FormattedModelName
                          name={getModelDisplayName(props.provider.id, model.id, model.name)}
                          showSpeedLabel
                        />
                      </span>
                      <Show when={state.modelDisplayNames[`${props.provider.id}:${model.id}`]}>
                        <Tooltip content={`Original name: ${model.name}`}>
                          <span
                            class="models-model-renamed-marker"
                            aria-label={`Renamed model. Original name: ${model.name}`}
                          >
                            renamed
                          </span>
                        </Tooltip>
                      </Show>
                      <Show when={isModelPinned(props.provider.id, model.id)}>
                        <Tooltip content="Pinned model">
                          <span class="models-model-pinned-marker" aria-label="Pinned model">
                            <UiIcon source={pinIcon} width={12} height={12} aria-hidden="true" />
                          </span>
                        </Tooltip>
                      </Show>
                      <Show when={routeTags().length > 0}>
                        <span class="models-model-routes">
                          <For each={routeTags()}>{(tag) => <ModelRouteBadge tag={tag} />}</For>
                        </span>
                      </Show>
                      <Show when={state.providerDefaults[props.provider.id] === model.id}>
                        <span class="model-default-label">(default)</span>
                      </Show>
                    </span>
                    <span class="models-model-meta">
                      <span class="models-model-date-cell">
                        <Show when={releaseDate()}>
                          {(date) => (
                            <Tooltip content={`Released ${date()}`}>
                              <span class="model-release-date" aria-label={`Released ${date()}`}>
                                <UiIcon
                                  source={calendarIcon}
                                  width={13}
                                  height={13}
                                  aria-hidden="true"
                                />
                                {date()}
                              </span>
                            </Tooltip>
                          )}
                        </Show>
                      </span>
                      <span class="models-model-badges">
                        <Show when={supportsTools()}>
                          <ModelCapabilityBadge capability="tools" label="Tools" />
                        </Show>
                        <Show when={supportsVariants()}>
                          <ModelCapabilityBadge
                            capability="variants"
                            label="Variants / reasoning"
                          />
                        </Show>
                        <Show when={supportsVision() || usesVisionProxy()}>
                          <ModelCapabilityBadge
                            capability="vision"
                            label="Vision"
                            viaProxy={usesVisionProxy()}
                          />
                        </Show>
                        <Show when={supportsPdf()}>
                          <ModelCapabilityBadge capability="pdf" label="PDF" />
                        </Show>
                        <Show when={supportsAudio()}>
                          <ModelCapabilityBadge capability="audio" label="Audio" />
                        </Show>
                        <Show when={supportsVideo()}>
                          <ModelCapabilityBadge capability="video" label="Video" />
                        </Show>
                      </span>
                      <span class="models-model-ctx">
                        <Show when={model.limit?.context}>
                          {formatContextLimit(model.limit!.context)}
                        </Show>
                      </span>
                    </span>
                  </label>
                );
              }}
            </For>
          </div>
        </Show>
      </Show>
    </div>
  );
}

type ModelCapability = 'tools' | 'variants' | 'vision' | 'pdf' | 'audio' | 'video';

function ModelCapabilityBadge(props: {
  capability: ModelCapability;
  label: string;
  viaProxy?: boolean;
}) {
  const description = () => (props.viaProxy ? 'Vision (via proxy model)' : props.label);
  return (
    <Tooltip content={description()}>
      <span
        class={`model-capability-tag model-capability-tag-${props.capability}${props.viaProxy ? ' model-capability-tag-vision-proxy' : ''}`}
        aria-label={description()}
      >
        <span class="models-capability-icon" aria-hidden="true">
          <CapabilityIcon capability={props.capability} />
        </span>
        <Show when={props.viaProxy}>
          <span class="models-capability-proxy-marker" aria-hidden="true">
            *
          </span>
        </Show>
        <span class="models-capability-label">
          {props.capability === 'variants' ? 'Variants' : props.label}
        </span>
      </span>
    </Tooltip>
  );
}

function CapabilityIcon(props: { capability: ModelCapability }) {
  return (
    <Show
      when={props.capability === 'pdf'}
      fallback={
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <Show when={props.capability === 'vision'}>
            <path d="M21 3.6V20.4C21 20.7314 20.7314 21 20.4 21H3.6C3.26863 21 3 20.7314 3 20.4V3.6C3 3.26863 3.26863 3 3.6 3H20.4C20.7314 3 21 3.26863 21 3.6Z" />
            <path d="M3 16L10 13L21 18" />
            <path d="M16 10C14.8954 10 14 9.10457 14 8C14 6.89543 14.8954 6 16 6C17.1046 6 18 6.89543 18 8C18 9.10457 17.1046 10 16 10Z" />
          </Show>
          <Show when={props.capability === 'video'}>
            <path d="M21 3.6V20.4C21 20.7314 20.7314 21 20.4 21H3.6C3.26863 21 3 20.7314 3 20.4V3.6C3 3.26863 3.26863 3 3.6 3H20.4C20.7314 3 21 3.26863 21 3.6Z" />
            <path d="M9.89768 8.51296C9.49769 8.28439 9 8.57321 9 9.03391V14.9661C9 15.4268 9.49769 15.7156 9.89768 15.487L15.0883 12.5209C15.4914 12.2906 15.4914 11.7094 15.0883 11.4791L9.89768 8.51296Z" />
          </Show>
          <Show when={props.capability === 'tools'}>
            <path d="M10.0503 10.6066L2.97923 17.6777C2.19818 18.4587 2.19818 19.7251 2.97923 20.5061C3.76027 21.2872 5.0266 21.2872 5.80765 20.5061L12.8787 13.4351" />
            <path d="M17.1927 13.7994L21.071 17.6777C21.8521 18.4587 21.8521 19.7251 21.071 20.5061C20.29 21.2872 19.0236 21.2872 18.2426 20.5061L12.0341 14.2977" />
            <path d="M6.73267 5.90381L4.61135 6.61092L2.49003 3.07539L3.90424 1.66117L7.43978 3.78249L6.73267 5.90381ZM6.73267 5.90381L9.5629 8.73404" />
            <path d="M10.0503 10.6066C9.2065 8.45359 9.37147 5.62861 11.111 3.8891C12.8505 2.14958 16.0607 1.76778 17.8285 2.82844L14.7878 5.86911L14.5052 8.98015L17.6162 8.69754L20.6569 5.65686C21.7176 7.42463 21.3358 10.6349 19.5963 12.3744C17.8567 14.1139 15.0318 14.2789 12.8788 13.435" />
          </Show>
          <Show when={props.capability === 'variants'}>
            <path d="M7 14C5.34315 14 4 15.3431 4 17C4 18.6569 5.34315 20 7 20C7.35064 20 7.68722 19.9398 8 19.8293" />
            <path d="M4.26392 15.6046C2.9243 14.9582 2 13.587 2 12C2 10.7883 2.53873 9.70251 3.38974 8.96898" />
            <path d="M3.42053 8.8882C3.1549 8.49109 3 8.01363 3 7.5C3 6.11929 4.11929 5 5.5 5C6.06291 5 6.58237 5.18604 7.00024 5.5" />
            <path d="M7.23769 5.56533C7.08524 5.24215 7 4.88103 7 4.5C7 3.11929 8.11929 2 9.5 2C10.8807 2 12 3.11929 12 4.5V20M8 20C8 21.1046 8.89543 22 10 22C11.1046 22 12 21.1046 12 20M12 7C12 8.65685 13.3431 10 15 10" />
            <path d="M17 14C18.6569 14 20 15.3431 20 17C20 18.6569 18.6569 20 17 20C16.6494 20 16.3128 19.9398 16 19.8293" />
            <path d="M19.7361 15.6046C21.0757 14.9582 22 13.587 22 12C22 10.7883 21.4612 9.70251 20.6102 8.96898" />
            <path d="M20.5795 8.8882C20.8451 8.49109 21 8.01363 21 7.5C21 6.11929 19.8807 5 18.5 5C17.9371 5 17.4176 5.18604 16.9998 5.5" />
            <path d="M12 4.5C12 3.11929 13.1193 2 14.5 2C15.8807 2 17 3.11929 17 4.5C17 4.88103 16.9148 5.24215 16.7623 5.56533M16 20C16 21.1046 15.1046 22 14 22C12.8954 22 12 21.1046 12 20" />
          </Show>
          <Show when={props.capability === 'audio'}>
            <path d="M12 3C10.3431 3 9 4.34315 9 6V12C9 13.6569 10.3431 15 12 15C13.6569 15 15 13.6569 15 12V6C15 4.34315 13.6569 3 12 3Z" />
            <path d="M5 11V12C5 15.866 8.13401 19 12 19C15.866 19 19 15.866 19 12V11M12 19V22M9 22H15" />
          </Show>
        </svg>
      }
    >
      <svg viewBox="0 0 24 24" fill="none">
        <g transform="translate(1.5 1.5) scale(1.4)">
          <path
            d="M2.5 6.5V6H2V6.5H2.5ZM6.5 6.5V6H6V6.5H6.5ZM6.5 10.5H6V11H6.5V10.5ZM13.5 3.5H14V3.29289L13.8536 3.14645L13.5 3.5ZM10.5 0.5L10.8536 0.146447L10.7071 0H10.5V0.5ZM2.5 7H3.5V6H2.5V7ZM3 11V8.5H2V11H3ZM3 8.5V6.5H2V8.5H3ZM3.5 8H2.5V9H3.5V8ZM4 7.5C4 7.77614 3.77614 8 3.5 8V9C4.32843 9 5 8.32843 5 7.5H4ZM3.5 7C3.77614 7 4 7.22386 4 7.5H5C5 6.67157 4.32843 6 3.5 6V7ZM6 6.5V10.5H7V6.5H6ZM6.5 11H7.5V10H6.5V11ZM9 9.5V7.5H8V9.5H9ZM7.5 6H6.5V7H7.5V6ZM9 7.5C9 6.67157 8.32843 6 7.5 6V7C7.77614 7 8 7.22386 8 7.5H9ZM7.5 11C8.32843 11 9 10.3284 9 9.5H8C8 9.77614 7.77614 10 7.5 10V11ZM10 6V11H11V6H10ZM10.5 7H13V6H10.5V7ZM10.5 9H12V8H10.5V9ZM2 5V1.5H1V5H2ZM13 3.5V5H14V3.5H13ZM2.5 1H10.5V0H2.5V1ZM10.1464 0.853553L13.1464 3.85355L13.8536 3.14645L10.8536 0.146447L10.1464 0.853553ZM2 1.5C2 1.22386 2.22386 1 2.5 1V0C1.67157 0 1 0.671573 1 1.5H2ZM1 12V13.5H2V12H1ZM2.5 15H12.5V14H2.5V15ZM14 13.5V12H13V13.5H14ZM12.5 15C13.3284 15 14 14.3284 14 13.5H13C13 13.7761 12.7761 14 12.5 14V15ZM1 13.5C1 14.3284 1.67157 15 2.5 15V14C2.22386 14 2 13.7761 2 13.5H1Z"
            fill="currentColor"
            stroke="none"
          />
        </g>
      </svg>
    </Show>
  );
}

function getModelRouteTags(
  routing: OpenCodeModelRouting,
  providerID: string,
  modelID: string,
  previousRouting: OpenCodeModelRouting | null,
  jevHandlesAutoApprove = false
) {
  const tags: ModelRouteTag[] = [];

  if (previousRouting && !areModelRoutesEqual(previousRouting.smallModel, routing.smallModel)) {
    if (isModelRoute(previousRouting.smallModel, providerID, modelID)) {
      tags.push(
        routing.smallModel
          ? { kind: 'small', text: 'small', label: 'Small model (old)', change: 'old' }
          : {
              kind: 'small',
              text: 'small',
              label: 'Small model (will be removed)',
              change: 'removed',
            }
      );
    }
    if (isModelRoute(routing.smallModel, providerID, modelID)) {
      tags.push({ kind: 'small', text: 'small', label: 'Small model (new)', change: 'new' });
    }
  } else if (isModelRoute(routing.smallModel, providerID, modelID)) {
    tags.push({ kind: 'small', text: 'small', label: 'Small model' });
  }

  if (
    routing.commitMessageModel?.providerID === providerID &&
    routing.commitMessageModel.modelID === modelID
  ) {
    tags.push({ kind: 'commit', text: 'commit', label: 'Commit message model' });
  }

  if (isModelRoute(routing.reviewModel, providerID, modelID)) {
    tags.push({ kind: 'review', text: 'review', label: 'Review model (changes walkthroughs)' });
  }

  if (
    routing.autoApproveModel?.providerID === providerID &&
    routing.autoApproveModel.modelID === modelID
  ) {
    tags.push(
      jevHandlesAutoApprove
        ? {
            kind: 'approve',
            text: 'approve',
            label: 'Auto-approve chat fallback (a decision model reviews first)',
            change: 'overridden',
          }
        : { kind: 'approve', text: 'approve', label: 'Auto-approve model' }
    );
  }

  if (isModelRoute(routing.promptCompletionModel ?? null, providerID, modelID)) {
    tags.push({ kind: 'complete', text: 'prompt', label: 'Prompt completion model' });
  }
  if (isModelRoute(routing.followupModel, providerID, modelID)) {
    tags.push({ kind: 'followups', text: 'followup', label: 'Follow-ups model' });
  }

  const agentNames = new Set([
    ...Object.keys(routing.agentModels ?? {}),
    ...Object.keys(previousRouting?.agentModels ?? {}),
  ]);
  for (const agentName of agentNames) {
    const kind = agentName === 'title' ? 'title' : 'agent';
    const route = routing.agentModels[agentName];
    const previousRoute = previousRouting?.agentModels[agentName];
    if (previousRouting && !areModelRoutesEqual(previousRoute, route)) {
      if (isModelRoute(previousRoute, providerID, modelID)) {
        tags.push({
          kind,
          text: agentName,
          label: route
            ? `Agent model: ${agentName} (old)`
            : `Agent model: ${agentName} (will be removed)`,
          change: route ? 'old' : 'removed',
        });
      }
      if (isModelRoute(route, providerID, modelID)) {
        tags.push({
          kind,
          text: agentName,
          label: `Agent model: ${agentName} (new)`,
          change: 'new',
        });
      }
    } else if (isModelRoute(route, providerID, modelID)) {
      tags.push({ kind, text: agentName, label: `Agent model: ${agentName}` });
    }
  }

  return tags;
}

function isModelRoute(
  route: { providerID: string; modelID: string } | null | undefined,
  providerID: string,
  modelID: string
) {
  return route?.providerID === providerID && route.modelID === modelID;
}

function areModelRoutesEqual(
  left: { providerID: string; modelID: string } | null | undefined,
  right: { providerID: string; modelID: string } | null | undefined
) {
  if (!left || !right) return left == null && right == null;
  return left.providerID === right.providerID && left.modelID === right.modelID;
}

/**
 * Collapses row extras only where the model name would otherwise truncate: route tags
 * shrink to initials first, then the speed label hides. Reads and writes are batched per
 * pass so a resize costs at most three layouts for the whole list.
 */
function fitModelRowLabels(list: HTMLElement) {
  const wraps = Array.from(list.querySelectorAll<HTMLElement>('.models-model-name-wrap'));
  const overflows = (wrap: HTMLElement) => wrap.scrollWidth > wrap.clientWidth;
  list.classList.add('is-measuring-fit');
  for (const wrap of wraps) delete wrap.dataset.fit;
  const crowded = wraps.filter(overflows);
  for (const wrap of crowded) wrap.dataset.fit = 'compact';
  const tight = crowded.filter(overflows);
  for (const wrap of tight) wrap.dataset.fit = 'tight';
  list.classList.remove('is-measuring-fit');
}

function ModelRouteBadge(props: { tag: ModelRouteTag }) {
  return (
    <Tooltip content={props.tag.label}>
      <span
        class={`model-capability-tag models-route-tag models-route-tag-${props.tag.kind}${
          props.tag.change ? ` models-route-tag-${props.tag.change}` : ''
        }`}
        aria-label={props.tag.label}
        data-short={props.tag.text.charAt(0).toUpperCase()}
      >
        <span class="models-route-tag-text">{props.tag.text}</span>
        <Show
          when={
            props.tag.change !== 'removed' && props.tag.change !== 'overridden'
              ? props.tag.change
              : undefined
          }
        >
          {(change) => <span class="models-route-tag-change">{change()}</span>}
        </Show>
      </span>
    </Tooltip>
  );
}

function modelListRouting(routing: OpenCodeModelRouting): OpenCodeModelRouting {
  if (!usesTitleModel() || !routing.smallModel) return routing;
  return {
    ...routing,
    smallModel: null,
    agentModels: { title: routing.smallModel, ...routing.agentModels },
  };
}

function createEmptyRouting(): OpenCodeModelRouting {
  return {
    smallModel: null,
    agentModels: {},
    commitMessageModel: null,
    reviewModel: null,
    autoApproveModel: null,
    promptCompletionModel: null,
    followupModel: null,
  };
}

function normalizeModelRouting<T>(value: T): OpenCodeModelRouting {
  const record = asRecord(value);
  if (!record) return createEmptyRouting();

  // preview.html proxies directly to OpenCode, which may expose raw opencode.json keys.
  const smallModel = parseModelRoute(record.smallModel) ?? parseModelRoute(record.small_model);
  const commitMessageModel = parseModelRoute(record.commitMessageModel);
  const reviewModel = parseModelRoute(record.reviewModel);
  const autoApproveModel = parseModelRoute(record.autoApproveModel);
  const promptCompletionModel = parseModelRoute(record.promptCompletionModel);
  const followupModel = parseModelRoute(record.followupModel);
  const agentModels: OpenCodeModelRouting['agentModels'] = {};
  for (const rawAgents of [asRecord(record.agent), asRecord(record.agents)]) {
    if (!rawAgents) continue;
    for (const [agentName, rawAgent] of Object.entries(rawAgents)) {
      const route = parseModelRoute(asRecord(rawAgent)?.model);
      if (route) agentModels[agentName] = route;
    }
  }

  const rawAgentModels = asRecord(record.agentModels);
  const rawProviderConfigPaths = asRecord(record.providerConfigPaths);
  const providerConfigPaths: Record<string, string[]> = {};

  if (rawAgentModels) {
    for (const [agentName, routeValue] of Object.entries(rawAgentModels)) {
      const route = parseModelRoute(routeValue);
      if (route) agentModels[agentName] = route;
    }
  }

  if (rawProviderConfigPaths) {
    for (const [providerID, paths] of Object.entries(rawProviderConfigPaths)) {
      if (!Array.isArray(paths)) continue;
      const validPaths = paths.filter(isString);
      if (validPaths.length > 0) providerConfigPaths[providerID] = validPaths;
    }
  }

  const normalized: OpenCodeModelRouting = {
    smallModel,
    agentModels,
    commitMessageModel,
    reviewModel,
    autoApproveModel,
    promptCompletionModel,
    followupModel,
  };
  if (record.globalVisionModel !== undefined) {
    normalized.globalVisionModel = parseModelRoute(record.globalVisionModel);
  }
  if (Object.keys(providerConfigPaths).length > 0)
    normalized.providerConfigPaths = providerConfigPaths;
  return normalized;
}

function parseModelRoute<T>(value: T): OpenCodeModelRouting['smallModel'] {
  if (isString(value)) {
    const separatorIndex = value.indexOf('/');
    if (separatorIndex <= 0 || separatorIndex === value.length - 1) return null;
    return {
      providerID: value.slice(0, separatorIndex),
      modelID: value.slice(separatorIndex + 1),
    };
  }

  const record = asRecord(value);
  if (!record) return null;

  const providerID = isString(record.providerID) ? record.providerID.trim() : '';
  const modelID = isString(record.modelID) ? record.modelID.trim() : '';

  if (!providerID || !modelID) return null;
  return { providerID, modelID };
}

function ProviderCheckbox(props: {
  checked: boolean;
  indeterminate: boolean;
  onChange: () => void;
}) {
  let ref: HTMLInputElement | undefined;

  createEffect(
    () => props.indeterminate,
    (value) => {
      if (ref) ref.indeterminate = value;
    }
  );

  return (
    <label class="models-checkbox-label">
      <input
        ref={(element) => (ref = element)}
        type="checkbox"
        class="models-checkbox"
        checked={props.checked}
        onChange={props.onChange}
      />
    </label>
  );
}
