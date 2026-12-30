import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js';
import type { ModelPricing } from '../../shared/protocol';
import { client } from '../lib/client';
import { refreshDecisionProviderStatus } from '../lib/decision-provider-state';
import {
  getProviderLimit,
  getVisibleProviders,
  getModelDisplayName,
  isModelPinned,
  modelVisibilityKey,
  setModelPinned,
  setShowModels,
  state,
} from '../lib/state';
import {
  formatContextLimit,
  formatModelReleaseDate,
  formatProviderLimitTitle,
  formatProviderLimitCompact,
  formatProviderLimitCompactPrefix,
  getOrderedProviderLimitWindows,
  getProviderLimitWindowRemainingPercent,
} from '../lib/format';
import { isProviderLimitWindowInline } from '../../shared/provider-limit-summary';
import { refreshProviderLimit } from '../hooks/useOpenCode';
import {
  observePopupViewport,
  PICKER_DETAILS_HOVER_DELAY_MS,
  placeTriggerDropdownAnchor,
  RIGHT_PICKER_DETAILS_HOVER_DELAY_MS,
} from '../lib/popup-position';
import { modelSupportsVariants } from '../lib/model-capabilities';
import { compareProviders, sortProviderModels } from '../lib/model-ordering';
import { STORAGE_KEYS, readStored, writeStored } from '../lib/state-storage';
import { checkIcon, pinIcon, searchIcon, xmarkIcon } from '../lib/ui-icons';
import { FormattedModelName } from './chat-input/ToolbarPickers';
import { filterCompactProviderLimitForModel } from './chat-input/toolbar-compact';
import { Tooltip } from './Tooltip';
import { UiIcon } from './UiIcon';
import { PickerManageIcon } from './PickerManageIcon';

interface ModelSelection {
  providerID?: string;
  modelID?: string;
  variant?: string;
}

const DEBUG_ANIMATE_MANAGE_MODELS = false; // set to true to always animate the "Manage models" button when opening the model picker
const STACKED_DETAILS_MAX_WIDTH = 700;

function providerHeaderLimit(providerID: string | undefined) {
  return filterCompactProviderLimitForModel(getProviderLimit(providerID, null), null, null);
}

function providerHeaderBadges(providerID: string | undefined) {
  const limit = providerHeaderLimit(providerID);
  const badges = getOrderedProviderLimitWindows(limit)
    .filter(
      (window) =>
        isProviderLimitWindowInline(window) &&
        getProviderLimitWindowRemainingPercent(window) != null
    )
    .map((window) => ({
      prefix: formatProviderLimitCompactPrefix(limit, window).toLowerCase(),
      value: formatProviderLimitCompact(limit, window),
    }));
  const preferred = badges.filter((badge) => ['5h', 'w', 'm'].includes(badge.prefix));
  const visible = preferred.length > 0 ? preferred : badges.slice(0, 1);
  return visible.length > 0 ? visible : null;
}

export function ModelPicker(props: {
  onSelect: (sel: ModelSelection) => void;
  onClose: () => void;
  popoverRef?: (el: HTMLDivElement) => void;
  currentSelection?: { providerID?: string | null; modelID?: string | null } | null;
  showManageModels?: boolean;
  excludedProviderID?: string | null;
  popupGap?: number;
  matchTriggerWidth?: boolean;
}) {
  const currentSelection = () =>
    props.currentSelection !== undefined ? props.currentSelection : state.selectedModel;
  let anchorRef: HTMLDivElement | undefined;
  let menuRef: HTMLDivElement | undefined;
  let listRef: HTMLDivElement | undefined;
  let detailsRef: HTMLDivElement | undefined;
  let searchInputRef: HTMLInputElement | undefined;
  let repositionPopup: (() => void) | undefined;
  let detailsHoverTimer: ReturnType<typeof setTimeout> | undefined;
  const visibleProviders = createMemo(() =>
    getVisibleProviders(state.providers)
      .filter((provider) => provider.id !== props.excludedProviderID)
      .toSorted((a, b) => {
        const aIndex = state.providerOrder.indexOf(a.id);
        const bIndex = state.providerOrder.indexOf(b.id);
        if (aIndex < 0 && bIndex < 0) return compareProviders(a, b);
        if (aIndex < 0) return 1;
        if (bIndex < 0) return -1;
        return aIndex - bIndex;
      })
  );
  type VisibleProvider = ReturnType<typeof visibleProviders>[number];
  type FlatItem = {
    providerID: string;
    modelID: string;
    name: string;
  };
  type ModelEntry = {
    item: FlatItem;
    provider: VisibleProvider;
    model: VisibleProvider['models'][string];
    searchText: string;
  };
  type ProviderEntry = {
    provider: VisibleProvider;
    searchText: string;
    models: ModelEntry[];
  };

  const [query, setQuery] = createSignal('');
  const [animateManageModels, setAnimateManageModels] = createSignal(false);
  const [detailsTop, setDetailsTop] = createSignal(36);
  const [hoveredEntry, setHoveredEntry] = createSignal<{
    provider: VisibleProvider;
    model: VisibleProvider['models'][string];
  } | null>(null);
  const [detailsPlacement, setDetailsPlacement] = createSignal<'right' | 'top' | null>(null);
  const [catalogPricing, setCatalogPricing] = createSignal<ModelPricing | null>(null);
  createEffect(
    () => {
      const entry = hoveredEntry();
      return entry ? { providerID: entry.provider.id, modelID: entry.model.id } : null;
    },
    (entry) => {
      const cleanups: Array<() => void> = [];

      setCatalogPricing(null);
      if (!entry)
        return () => {
          for (const cleanup of cleanups.toReversed()) cleanup();
        };
      let active = true;
      cleanups.push(() => {
        active = false;
      });
      // A resource read would suspend the surrounding picker while optional pricing loads.
      void client.config.modelPricing(entry.providerID, entry.modelID).then(
        (pricing) => {
          if (active) setCatalogPricing(pricing);
        },
        () => {
          // Catalog enrichment is optional; retain any nonzero OpenCode rates when offline.
        }
      );

      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    }
  );
  const costRows = createMemo(() => {
    const entry = hoveredEntry();
    if (!entry) return [];
    return modelCostRows(entry.model, catalogPricing());
  });
  const limitRows = createMemo(() => {
    const limit = hoveredEntry()?.model.limit;
    if (!limit) return [];
    return Object.entries({
      Context: limit.context,
      Input: limit.input,
      Output: limit.output,
    }).flatMap(([label, value]) => {
      if (!value || value < 0 || !Number.isFinite(value)) return [];
      return [{ label, value: formatContextLimit(value).toUpperCase() }];
    });
  });
  const [scrollMetrics, setScrollMetrics] = createSignal({
    clientHeight: 0,
    scrollHeight: 0,
    scrollTop: 0,
  });
  const normalizedQuery = createMemo(() => query().trim().toLocaleLowerCase());

  const providerEntries = createMemo<ProviderEntry[]>(() =>
    visibleProviders().map((provider) => ({
      provider,
      searchText: `${provider.name}\n${provider.id}`.toLocaleLowerCase(),
      models: sortProviderModels(Object.values(provider.models), provider.id)
        .toSorted((a, b) => {
          const aIndex = state.modelOrder.indexOf(modelVisibilityKey(provider.id, a.id));
          const bIndex = state.modelOrder.indexOf(modelVisibilityKey(provider.id, b.id));
          if (aIndex < 0 && bIndex < 0) return 0;
          if (aIndex < 0) return 1;
          if (bIndex < 0) return -1;
          return aIndex - bIndex;
        })
        .map((model) => {
          const displayName = getModelDisplayName(provider.id, model.id, model.name);
          return {
            item: {
              providerID: provider.id,
              modelID: model.id,
              name: displayName,
            },
            provider,
            model,
            searchText: `${displayName}\n${model.name}\n${model.id}`.toLocaleLowerCase(),
          };
        }),
    }))
  );

  const filteredGroups = createMemo(() => {
    const search = normalizedQuery();
    const pinnedByKey = new Map<string, ModelEntry>();
    for (const providerEntry of providerEntries()) {
      for (const entry of providerEntry.models) {
        if (isModelPinned(entry.item.providerID, entry.item.modelID)) {
          pinnedByKey.set(`${entry.item.providerID}:${entry.item.modelID}`, entry);
        }
      }
    }
    const pinnedModels = state.pinnedModels
      .map((key) => pinnedByKey.get(key))
      .filter((entry): entry is ModelEntry => Boolean(entry))
      .filter(
        (entry) =>
          !search ||
          entry.searchText.includes(search) ||
          `${entry.provider.name}\n${entry.provider.id}`.toLocaleLowerCase().includes(search)
      );

    const filtered: ProviderEntry[] = [];
    for (const providerEntry of providerEntries()) {
      const unpinnedModels = providerEntry.models.filter(
        (entry) => !isModelPinned(entry.item.providerID, entry.item.modelID)
      );
      if (providerEntry.searchText.includes(search)) {
        if (unpinnedModels.length > 0) filtered.push({ ...providerEntry, models: unpinnedModels });
        continue;
      }
      const models = unpinnedModels.filter((model) => model.searchText.includes(search));
      if (models.length > 0) {
        filtered.push({
          provider: providerEntry.provider,
          searchText: providerEntry.searchText,
          models,
        });
      }
    }
    return [
      ...(pinnedModels.length > 0
        ? [{ name: 'Pinned', providerID: undefined, models: pinnedModels }]
        : []),
      ...filtered.map((entry) => ({
        name: entry.provider.name,
        providerID: entry.provider.id,
        models: entry.models,
      })),
    ];
  });

  const [focusIndex, setFocusIndex] = createSignal(0);
  const flatItems = createMemo<FlatItem[]>(() => {
    const items: FlatItem[] = [];
    for (const { models } of filteredGroups()) {
      for (const model of models) {
        items.push(model.item);
      }
    }
    return items;
  });

  const initialIndex = () => {
    const sel = currentSelection();
    if (!sel) return 0;
    const idx = flatItems().findIndex(
      (i) => i.providerID === sel.providerID && i.modelID === sel.modelID
    );
    return idx >= 0 ? idx : 0;
  };

  createEffect(
    () => (normalizedQuery() ? 0 : initialIndex()),
    (index) => {
      setFocusIndex(index);
    }
  );

  const isSelected = (providerID: string, modelID: string) => {
    const sel = currentSelection();
    return sel?.providerID === providerID && sel?.modelID === modelID;
  };

  function handleKeyDown(e: KeyboardEvent) {
    const items = flatItems();
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setFocusIndex((cur) => {
        const next = cur + (e.key === 'ArrowDown' ? 1 : -1);
        if (next < 0) return items.length - 1;
        if (next >= items.length) return 0;
        return next;
      });
      scrollFocusedIntoView();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const item = items[focusIndex()];
      if (item) {
        props.onSelect({ providerID: item.providerID, modelID: item.modelID });
        props.onClose();
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      props.onClose();
    }
  }

  function scrollFocusedIntoView() {
    queueMicrotask(() => {
      menuRef?.querySelector('.dropdown-item.keyboard-focus')?.scrollIntoView({ block: 'nearest' });
    });
  }

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    for (const provider of visibleProviders()) {
      void refreshProviderLimit(provider.id);
    }

    if (props.showManageModels ?? true) {
      // The Models view opens from here; load its top sections before they are needed.
      void refreshDecisionProviderStatus();
      const isFirstOpen = readStored<boolean>(STORAGE_KEYS.modelPickerOpened) !== true;
      if (isFirstOpen) writeStored(STORAGE_KEYS.modelPickerOpened, true);
      setAnimateManageModels(
        DEBUG_ANIMATE_MANAGE_MODELS ||
          (isFirstOpen && state.hiddenProviders.length === 0 && state.hiddenModels.length === 0)
      );
    }

    const reposition = () => {
      if (!anchorRef || !menuRef) return;
      const host = anchorRef.offsetParent;
      const button = host?.querySelector<HTMLElement>('.model-picker-btn');
      if (!(host instanceof HTMLElement) || !button) return;

      const hostBox = host.getBoundingClientRect();
      const buttonBox = button.getBoundingClientRect();
      const gap = props.popupGap ?? 6;
      const viewportMargin = 8;
      const defaultMenuWidth = props.matchTriggerWidth ? buttonBox.width : 256.5;
      const minimumMenuWidth = 220;
      const boundaryLeft = Math.max(viewportMargin, hostBox.left);
      const boundaryRight = Math.min(window.innerWidth - viewportMargin, hostBox.right);
      const boundaryWidth = Math.max(0, boundaryRight - boundaryLeft);
      const maximumMenuWidth = Math.min(defaultMenuWidth, boundaryWidth);
      const triggerLeft = Math.max(boundaryLeft, buttonBox.left);
      const availableRightWidth = boundaryRight - triggerLeft;
      const canRemainRightOpening =
        availableRightWidth >= Math.min(minimumMenuWidth, maximumMenuWidth);
      const menuWidth = canRemainRightOpening
        ? Math.min(maximumMenuWidth, availableRightWidth)
        : maximumMenuWidth;
      const viewportLeft = canRemainRightOpening
        ? triggerLeft
        : Math.max(boundaryLeft, Math.min(buttonBox.right - menuWidth, boundaryRight - menuWidth));
      anchorRef.style.width = `${menuWidth}px`;
      anchorRef.style.left = `${Math.round(viewportLeft - hostBox.left)}px`;
      anchorRef.style.right = 'auto';
      anchorRef.style.paddingBottom = '0px';
      const editBanner = anchorRef
        .closest('.interactive-input-part')
        ?.querySelector<HTMLElement>('.composer-edit-banner');
      const availableHeight = placeTriggerDropdownAnchor(
        anchorRef,
        menuRef,
        button,
        gap,
        viewportMargin,
        editBanner
      );
      const detailsHeight = detailsPlacement() === 'top' ? (detailsRef?.offsetHeight ?? 0) + 7 : 0;
      const menuHeight = Math.min(396, Math.max(0, availableHeight - detailsHeight));
      const searchHeight =
        menuRef.querySelector<HTMLElement>('.model-picker-search')?.offsetHeight ?? 0;
      const footerHeight =
        menuRef.querySelector<HTMLElement>('.dropdown-footer')?.offsetHeight ?? 0;
      menuRef.style.maxHeight = `${menuHeight}px`;
      if (listRef)
        listRef.style.maxHeight = `${Math.max(0, menuHeight - searchHeight - footerHeight)}px`;
      if (detailsPlacement() === 'right' && detailsRef) {
        const bottom = window.innerHeight - viewportMargin - anchorRef.getBoundingClientRect().top;
        setDetailsTop(Math.max(0, Math.min(detailsTop(), bottom - detailsRef.offsetHeight)));
      }
    };
    repositionPopup = reposition;

    if (!menuRef)
      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    const focusAtOpen = document.activeElement;
    const stopObservingViewport = observePopupViewport(menuRef, reposition, () => {
      if (searchInputRef?.isConnected && document.activeElement === focusAtOpen)
        searchInputRef.focus({ preventScroll: true });
    });
    const listObserver =
      globalThis.ResizeObserver === undefined
        ? null
        : new globalThis.ResizeObserver(updateScrollMetrics);
    if (listRef) listObserver?.observe(listRef);
    cleanups.push(() => {
      clearTimeout(detailsHoverTimer);
      repositionPopup = undefined;
      stopObservingViewport();
      listObserver?.disconnect();
    });

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  const getItemIndex = (providerID: string, modelID: string) => {
    return flatItems().findIndex((i) => i.providerID === providerID && i.modelID === modelID);
  };
  const scrollbarThumbHeight = createMemo(() => {
    const { clientHeight, scrollHeight } = scrollMetrics();
    if (scrollHeight <= clientHeight) return 0;
    return Math.max(24, (clientHeight * clientHeight) / scrollHeight);
  });
  const scrollbarThumbTop = createMemo(() => {
    const { clientHeight, scrollHeight, scrollTop } = scrollMetrics();
    const availableTrack = clientHeight - scrollbarThumbHeight();
    const availableScroll = scrollHeight - clientHeight;
    return availableScroll > 0 ? (scrollTop / availableScroll) * availableTrack : 0;
  });

  function updateScrollMetrics() {
    if (!listRef) return;
    setScrollMetrics({
      clientHeight: listRef.clientHeight,
      scrollHeight: listRef.scrollHeight,
      scrollTop: listRef.scrollTop,
    });
  }

  createEffect(filteredGroups, () => {
    queueMicrotask(updateScrollMetrics);
  });

  return (
    <div
      ref={(el) => {
        anchorRef = el;
      }}
      class={`dropdown-anchor model-picker-anchor absolute z-50 ${detailsPlacement() === 'top' ? 'details-on-top' : ''}`}
      onClick={props.onClose}
      style={{ bottom: '100%' }}
    >
      <div
        ref={(el) => {
          menuRef = el;
          props.popoverRef?.(el);
        }}
        class="dropdown-menu model-picker-menu w-full"
        data-popup-position-pending
        tabindex={-1}
        onKeyDown={handleKeyDown}
        onClick={(e) => e.stopPropagation()}
        style={{ outline: 'none' }}
      >
        <div class="dropdown-search model-picker-search">
          <UiIcon
            source={searchIcon}
            class="dropdown-search-icon"
            width={12}
            height={12}
            aria-hidden="true"
          />
          <input
            ref={(el) => {
              searchInputRef = el;
            }}
            type="text"
            class="dropdown-search-input"
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value)}
            placeholder="Search models"
            aria-label="Search models"
            spellcheck={false}
          />
          <Show when={query().length > 0}>
            <Tooltip content="Clear search">
              <button
                type="button"
                class="dropdown-search-clear"
                onClick={() => {
                  setQuery('');
                  searchInputRef?.focus();
                }}
                aria-label="Clear search"
                tabindex={-1}
              >
                <UiIcon source={xmarkIcon} width={11} height={11} />
              </button>
            </Tooltip>
          </Show>
        </div>

        <div class="model-picker-list-frame">
          <div
            ref={(element) => (listRef = element)}
            class="model-picker-list pb-1"
            onScroll={updateScrollMetrics}
          >
            <Show
              when={visibleProviders().length > 0}
              fallback={
                <div class="model-picker-empty px-3 text-center text-[11px] text-vscode-muted">
                  {props.excludedProviderID
                    ? 'No other providers available'
                    : 'No models available'}
                </div>
              }
            >
              <Show
                when={filteredGroups().length > 0}
                fallback={
                  <div class="model-picker-empty px-3 text-center text-[11px] text-vscode-muted">
                    No matching models
                  </div>
                }
              >
                <For each={filteredGroups()}>
                  {({ name, providerID, models }) => (
                    <>
                      <div class="dropdown-group-header">
                        <span>{name}</span>
                        <Show when={providerHeaderBadges(providerID)}>
                          {(remaining) => (
                            <Tooltip
                              content={formatProviderLimitTitle(providerHeaderLimit(providerID))}
                            >
                              <span
                                class="model-picker-provider-limit"
                                aria-label={`${name} limits remaining: ${remaining()
                                  .map((badge) => `${badge.prefix} ${badge.value}`.trim())
                                  .join(', ')}`}
                              >
                                <For each={remaining()}>
                                  {(badge, index) => (
                                    <>
                                      {index() > 0 ? ' ' : ''}
                                      <Show when={badge.prefix}>
                                        <span class="model-picker-provider-limit-prefix">
                                          {badge.prefix}{' '}
                                        </span>
                                      </Show>
                                      {badge.value}
                                    </>
                                  )}
                                </For>
                                <span class="model-picker-provider-limit-left"> left</span>
                              </span>
                            </Tooltip>
                          )}
                        </Show>
                      </div>
                      <For each={models}>
                        {(entry) => {
                          const provider = entry.provider;
                          const model = entry.model;
                          const myIndex = () => getItemIndex(provider.id, model.id);
                          const pinned = () => isModelPinned(provider.id, model.id);
                          return (
                            <div
                              class={`model-picker-row ${pinned() ? 'pinned' : ''}`}
                              onMouseEnter={(event) => {
                                clearTimeout(detailsHoverTimer);
                                setFocusIndex(myIndex());
                                setHoveredEntry({ provider, model });
                                if (!anchorRef || !menuRef) return;
                                const menu = menuRef;
                                const anchorBox = anchorRef.getBoundingClientRect();
                                const rowBox = event.currentTarget.getBoundingClientRect();
                                setDetailsTop(Math.max(0, rowBox.top - anchorBox.top));
                                setDetailsPlacement(null);
                                const detailsFitOnRight =
                                  window.innerWidth > STACKED_DETAILS_MAX_WIDTH &&
                                  menu.getBoundingClientRect().right + 235 <= window.innerWidth;
                                detailsHoverTimer = setTimeout(
                                  () => {
                                    if (window.innerWidth <= STACKED_DETAILS_MAX_WIDTH) {
                                      setDetailsPlacement('top');
                                    } else {
                                      setDetailsPlacement(
                                        menu.getBoundingClientRect().right + 235 <=
                                          window.innerWidth
                                          ? 'right'
                                          : null
                                      );
                                    }
                                    queueMicrotask(() => repositionPopup?.());
                                  },
                                  detailsFitOnRight
                                    ? RIGHT_PICKER_DETAILS_HOVER_DELAY_MS
                                    : PICKER_DETAILS_HOVER_DELAY_MS
                                );
                              }}
                              onMouseLeave={() => {
                                clearTimeout(detailsHoverTimer);
                                setFocusIndex(-1);
                                setHoveredEntry(null);
                                setDetailsPlacement(null);
                                queueMicrotask(() => repositionPopup?.());
                              }}
                            >
                              <button
                                class={`dropdown-item model-picker-item ${isSelected(provider.id, model.id) ? 'selected' : ''} ${focusIndex() === myIndex() ? 'keyboard-focus' : ''}`}
                                data-provider-id={provider.id}
                                data-model-id={model.id}
                                onClick={() => {
                                  props.onSelect({ providerID: provider.id, modelID: model.id });
                                  props.onClose();
                                }}
                              >
                                <span class="dropdown-name-wrap">
                                  <span class="dropdown-name">
                                    <FormattedModelName name={entry.item.name} showSpeedLabel />
                                  </span>
                                  <Show when={pinned()}>
                                    <span class="model-picker-provider-name">{provider.name}</span>
                                  </Show>
                                  <Show when={isSelected(provider.id, model.id)}>
                                    <span class="dropdown-check">
                                      <UiIcon
                                        source={checkIcon}
                                        class="h-3 w-3 text-vscode-accent"
                                        width={12}
                                        height={12}
                                      />
                                    </span>
                                  </Show>
                                </span>
                              </button>
                              <Tooltip content={`${pinned() ? 'Unpin' : 'Pin'} model`}>
                                <button
                                  type="button"

                                  class={['model-picker-pin', { active: pinned() }]}
                                  onClick={() => setModelPinned(provider.id, model.id, !pinned())}
                                  aria-label={`${pinned() ? 'Unpin' : 'Pin'} ${entry.item.name}`}
                                >
                                  <UiIcon
                                    source={pinIcon}
                                    width={14}
                                    height={14}
                                    aria-hidden="true"
                                  />
                                </button>
                              </Tooltip>
                            </div>
                          );
                        }}
                      </For>
                    </>
                  )}
                </For>
              </Show>
            </Show>
          </div>
          <Show when={scrollbarThumbHeight() > 0}>
            <div class="model-picker-scrollbar" aria-hidden="true">
              <div
                class="model-picker-scrollbar-thumb"
                style={{
                  height: `${scrollbarThumbHeight()}px`,
                  transform: `translateY(${scrollbarThumbTop()}px)`,
                }}
              />
            </div>
          </Show>
        </div>

        <Show when={props.showManageModels ?? true}>
          <div class="dropdown-footer">
            <button
              class={`dropdown-item ${animateManageModels() ? 'manage-models-attention' : ''}`}
              onClick={() => {
                setShowModels(true);
                props.onClose();
              }}
            >
              <span
                class={`dropdown-footer-icon ${animateManageModels() ? 'manage-models-attention-icon' : ''}`}
              >
                <PickerManageIcon />
              </span>
              <span
                class={`dropdown-footer-label text-vscode-muted ${animateManageModels() ? 'shimmer-progress' : ''}`}
              >
                Manage models
              </span>
            </button>
          </div>
        </Show>
      </div>
      <Show when={detailsPlacement() ? hoveredEntry() : null}>
        {(entry) => (
          <div
            ref={(element) => (detailsRef = element)}
            class={`model-picker-details ${detailsPlacement()}`}
            style={detailsPlacement() === 'right' ? { top: `${detailsTop()}px` } : undefined}
            aria-live="polite"
          >
            <dl>
              <div>
                <dt>Model</dt>
                <dd>
                  {getModelDisplayName(entry().provider.id, entry().model.id, entry().model.name)}
                </dd>
              </div>
              <div>
                <dt>Provider</dt>
                <dd>{entry().provider.name}</dd>
              </div>
              <Show when={formatModelReleaseDate(entry().model.release_date)}>
                {(releaseDate) => (
                  <div>
                    <dt>Released</dt>
                    <dd>{releaseDate()}</dd>
                  </div>
                )}
              </Show>
              <div>
                <dt>Input types</dt>
                <dd>{formatModelInputs(entry().model.capabilities.input)}</dd>
              </div>
              <div>
                <dt>Reasoning</dt>
                <dd>
                  {entry().model.capabilities.reasoning ||
                  modelSupportsVariants(entry().provider.id, entry().model.id, state.providers)
                    ? 'Allows reasoning'
                    : 'No reasoning'}
                </dd>
              </div>
              <For each={limitRows()}>
                {(row) => (
                  <div>
                    <dt>{row.label}</dt>
                    <dd>{row.value}</dd>
                  </div>
                )}
              </For>
            </dl>
            <Show when={costRows().length > 0}>
              <div
                class="model-picker-cost-heading"
                title="Catalog API rates, not subscription charges"
              >
                Cost ($/1M tokens)
              </div>
              <dl>
                <For each={costRows()}>
                  {(row) => (
                    <div>
                      <dt>{row.label}</dt>
                      <dd>{row.value}</dd>
                    </div>
                  )}
                </For>
              </dl>
            </Show>
          </div>
        )}
      </Show>
    </div>
  );
}

function formatModelInputs(input: VisibleProviderModel['capabilities']['input']): string {
  if (Array.isArray(input)) return input.join(', ') || 'text';
  if (input) {
    const enabled = Object.entries(input)
      .filter(([, supported]) => supported)
      .map(([modality]) => modality);
    if (enabled.length > 0) return enabled.join(', ');
  }
  return 'text';
}

type VisibleProviderModel = ReturnType<typeof getVisibleProviders>[number]['models'][string];

const modelCostFormatter = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});

function modelCostRows(
  model: VisibleProviderModel,
  pricing?: ModelPricing | null
): { label: string; value: string }[] {
  const cost = model.cost;
  const rates = pricing ?? {
    input: cost?.input,
    output: cost?.output,
    cache_read: cost?.cache?.read,
    cache_write: cost?.cache?.write,
  };
  if (
    !Object.values(rates).some(
      (value) => value !== undefined && Number.isFinite(value) && value > 0
    )
  )
    return [];
  return [
    { label: 'Input', value: rates.input },
    { label: 'Output', value: rates.output },
    { label: 'Cache read', value: rates.cache_read },
    { label: 'Cache write', value: rates.cache_write },
  ].flatMap(({ label, value }) =>
    value !== undefined && Number.isFinite(value) && value >= 0
      ? [{ label, value: modelCostFormatter.format(value) }]
      : []
  );
}
