import { ariaBoolean } from '../../lib/aria';
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import { Portal } from '@solidjs/web';
import type { Agent, Provider } from '../../types';
import type {
  AutoApproveActivity,
  PermissionMode,
  ModelPricing,
  WorkspaceFolderContext,
} from '../../../shared/protocol';
import { isSameWorkspacePath } from '../../../shared/workspace-path';
import { getProviderIcon } from '../../lib/provider-icons';
import { getAgentIcon } from '../../lib/agent-icons';
import {
  checkIcon,
  flashSolidIcon,
  folderSettingsIcon,
  navArrowDownIcon,
  openNewWindowIcon,
  pinIcon,
  searchIcon,
  settingsIcon,
  sparksIcon,
  warningTriangleIcon,
  xmarkIcon,
} from '../../lib/ui-icons';
import { setAgentPinned, state } from '../../lib/state';
import { formatModelName } from '../../lib/format';
import { postMessage } from '../../lib/bridge';
import { client } from '../../lib/client';
import { FolderIcon } from '../FolderIcon';
import { Tooltip } from '../Tooltip';
import { toCssUrl, UiIcon } from '../UiIcon';
import {
  alignPopupToBoundary,
  clampPopupToViewport,
  flipPopupDownIfNeeded,
  getPopupTopBound,
  observePopupViewport,
} from '../../lib/popup-position';
import { PermissionModeIcon } from './PermissionModeIcon';
import { isFunction } from '../../lib/runtime-values';
import { QUEUE_ONLY_SELECTION_TOOLTIP } from './active-turn-selection';
import {
  buildAgentPickerGroups,
  formatAgentFolder,
  isAgentPickerSearchable,
} from './agent-picker-groups';
import type { AgentPickerModel } from './agent-picker-groups';

const FAST_MODE_COST_WARNING = 'Fast mode may consume usage limits faster and cost more.';
const PERMISSIONS_DOCS_URL = 'https://github.com/koltyakov/varro/blob/main/docs/permissions.md';
const MAX_COMPLETED_AUTO_APPROVE_ACTIVITY = 5;

function isFastModelName(name: string) {
  return formatModelName(name).includes('⚡');
}

function modelIdentityWithoutFast(value: string) {
  return value
    .toLowerCase()
    .replace(/\b(?:ultrafast|fast)\b/g, '')
    .replace(/[\s_-]+/g, ' ')
    .trim();
}

function getNonFastModel(
  provider: Provider | undefined,
  modelID: string | null | undefined,
  modelName: string
) {
  if (!provider || !isFastModelName(modelName)) return undefined;
  const models = Object.values(provider.models).filter(
    (model) => !isFastModelName(model.name) && !/\b(?:ultrafast|fast)\b/i.test(model.id)
  );
  return (
    (modelID
      ? models.find(
          (model) => modelIdentityWithoutFast(model.id) === modelIdentityWithoutFast(modelID)
        )
      : undefined) ??
    models.find(
      (model) => modelIdentityWithoutFast(model.name) === modelIdentityWithoutFast(modelName)
    )
  );
}

function PickerChevron() {
  return <UiIcon source={navArrowDownIcon} class="codicon-chevron" width={10} height={10} />;
}

const selectedIconStyle = { '--toolbar-selected-icon': toCssUrl(checkIcon) };

function QueueOnlyTooltipNote(props: { class?: string }) {
  return (
    <>
      <span class="toolbar-picker-tooltip-separator" role="separator" />
      <span class={props.class}>{QUEUE_ONLY_SELECTION_TOOLTIP}</span>
    </>
  );
}

function getAutoApproveActivityTitle(activity: AutoApproveActivity) {
  const label = {
    reviewing: 'Automatic review in progress',
    'auto-approved': 'Auto-approved',
    'approval-required': 'Manual approval requested',
    'auto-review-failed': 'Automatic review did not pass',
    'manually-approved': 'Manually approved',
    'manually-rejected': 'Manually rejected',
  }[activity.status];
  const summary = `${label}: ${activity.title}${activity.detail ? `. ${activity.detail}` : ''}`;
  return activity.reviewer ? `${summary}\nReviewer: ${activity.reviewer}` : summary;
}

const WORKSPACE_NAME_WORD_PATTERN = /[A-Z]+(?=[A-Z][a-z]|[^A-Za-z0-9]|$)|[A-Z]?[a-z]+|[0-9]+/g;

function getWorkspaceNameParts(name: string) {
  const parts: Array<{ text: string; initial: boolean }> = [];
  let offset = 0;
  for (const match of name.matchAll(WORKSPACE_NAME_WORD_PATTERN)) {
    const index = match.index;
    if (index > offset) parts.push({ text: name.slice(offset, index), initial: false });
    parts.push({ text: match[0].slice(0, 1), initial: true });
    if (match[0].length > 1) parts.push({ text: match[0].slice(1), initial: false });
    offset = index + match[0].length;
  }
  if (offset < name.length) parts.push({ text: name.slice(offset), initial: false });
  return parts;
}

function formatWorkspaceAbbreviation(name: string) {
  const initials = getWorkspaceNameParts(name)
    .filter((part) => part.initial)
    .map((part) => part.text)
    .join('');
  return initials.toLowerCase() || name.slice(0, 1).toLowerCase();
}

function shouldAbbreviateWorkspaceName(name: string) {
  return getWorkspaceNameParts(name).filter((part) => part.initial).length > 2;
}

function formatWorkspaceCompactLabel(name: string) {
  return shouldAbbreviateWorkspaceName(name) ? formatWorkspaceAbbreviation(name) : name;
}

export function getWorkspaceCompactLabel(
  directory: string | null | undefined,
  folders: readonly WorkspaceFolderContext[]
) {
  const folder = folders.find((candidate) => isSameWorkspacePath(candidate.path, directory));
  if (!folder) return null;
  const abbreviation = formatWorkspaceCompactLabel(folder.name);
  if (abbreviation === folder.name) return abbreviation;
  const matches = folders.filter(
    (candidate) => formatWorkspaceCompactLabel(candidate.name) === abbreviation
  );
  if (matches.length < 2) return abbreviation;
  return `${abbreviation}${matches.findIndex((candidate) => candidate.path === folder.path) + 1}`;
}

function updateOverflowTitles(popup: HTMLElement) {
  for (const element of popup.querySelectorAll<HTMLElement>('[data-overflow-title]')) {
    const text = element.dataset.overflowTitle;
    if (text && element.scrollWidth > element.clientWidth + 1) element.title = text;
    else element.removeAttribute('title');
  }
}

export function WorkspacePicker(props: {
  buttonRef?: HTMLButtonElement | ((el: HTMLButtonElement) => void);
  popoverRef?: HTMLDivElement | ((el: HTMLDivElement) => void);
  boundaryRef?: HTMLElement;
  alignTo?: 'left' | 'right';
  folders: WorkspaceFolderContext[];
  selectedPath: string | null;
  canSelect?: boolean;
  showIcon?: boolean;
  showPicker: boolean;
  allLabel?: string;
  popoverTitle?: string;
  onToggle: () => void;
  onSelect: (path: string) => void;
  onSelectAll?: () => void;
}) {
  const isSelected = (path: string) => isSameWorkspacePath(path, props.selectedPath);
  const selected = () => props.folders.find((folder) => isSelected(folder.path));
  const selectedCompactLabel = () => {
    const folder = selected();
    if (!folder) return props.allLabel ?? 'Workspace';
    return getWorkspaceCompactLabel(folder.path, props.folders) ?? folder.name;
  };
  const selectedAriaLabel = () => {
    const folder = selected();
    return folder
      ? `Selected workspace: ${folder.name}${
          selectedCompactLabel() === folder.name ? '' : `, ${selectedCompactLabel()}`
        }`
      : props.onSelectAll
        ? `Selected workspace filter: ${props.allLabel ?? 'All folders'}`
        : 'Select workspace folder';
  };
  const tooltipContent = () => {
    const folder = selected();
    if (folder) return folder.path;
    if (!props.onSelectAll) return 'Select workspace folder';
    return `${props.folders.length} ${props.folders.length === 1 ? 'folder' : 'folders'} in workspace`;
  };
  let popupEl: HTMLDivElement | undefined;

  createEffect(
    () => props.showPicker,
    (showPicker) => {
      const cleanups: Array<() => void> = [];
      if (!showPicker || !popupEl)
        return () => {
          for (const cleanup of cleanups.toReversed()) cleanup();
        };

      const reposition = () => {
        if (!popupEl) return;
        flipPopupDownIfNeeded(popupEl);
        if (props.boundaryRef) {
          const viewportMargin = 8;
          const boundaryBox = props.boundaryRef.getBoundingClientRect();
          const boundaryLeft = Math.max(viewportMargin, boundaryBox.left);
          const boundaryRight = Math.min(window.innerWidth - viewportMargin, boundaryBox.right);
          popupEl.style.width = `${Math.min(360, Math.max(0, boundaryRight - boundaryLeft))}px`;
          alignPopupToBoundary(popupEl, props.boundaryRef, props.alignTo ?? 'left');
        }
        clampPopupToViewport(popupEl);
        updateOverflowTitles(popupEl);
      };

      cleanups.push(observePopupViewport(popupEl, reposition));

      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    }
  );

  const setPopoverRef = (el: HTMLDivElement) => {
    popupEl = el;
    const forwarded = props.popoverRef;
    if (isFunction(forwarded)) forwarded(el);
  };

  return (
    <div class="workspace-picker" style={{ position: 'relative' }}>
      <Tooltip content={tooltipContent()}>
        <button
          ref={props.buttonRef}
          class="toolbar-picker workspace-picker-button"
          aria-label={selectedAriaLabel()}
          aria-expanded={ariaBoolean(props.showPicker)}
          onClick={props.onToggle}
        >
          <Show when={props.showIcon !== false}>
            <Show
              when={selected()}
              fallback={
                <UiIcon
                  source={folderSettingsIcon}
                  class="workspace-picker-folder-icon"
                  width={14}
                  height={14}
                />
              }
            >
              <FolderIcon class="workspace-picker-folder-icon" width={14} height={14} />
            </Show>
          </Show>
          <span class="toolbar-picker-label workspace-picker-full-label">
            {selected()?.name ?? props.allLabel ?? 'Workspace'}
          </span>
          <span class="toolbar-picker-label workspace-picker-abbreviation" aria-hidden="true">
            {selectedCompactLabel()}
          </span>
          <PickerChevron />
        </button>
      </Tooltip>
      <Show when={props.showPicker}>
        <div
          ref={setPopoverRef}
          class="toolbar-popover workspace-popover"
          data-popup-position-pending
          style={selectedIconStyle}
          onClick={(e) => e.stopPropagation()}
        >
          <div class="toolbar-popover-header">{props.popoverTitle ?? 'Working directory'}</div>
          <Show when={props.canSelect === false}>
            <div class="workspace-popover-notice">
              Workspace can't be changed in an active chat.
            </div>
          </Show>
          <Show when={props.onSelectAll}>
            <button
              class={`toolbar-popover-item workspace-popover-all ${selected() ? '' : 'selected'}`}
              aria-current={selected() ? undefined : 'true'}
              disabled={props.canSelect === false}
              onClick={() => props.onSelectAll?.()}
            >
              <UiIcon source={folderSettingsIcon} width={14} height={14} />
              <span class="min-w-0">
                <span class="workspace-popover-name block truncate">
                  {props.allLabel ?? 'All folders'}
                </span>
                <span class="workspace-popover-path block truncate text-[10px] text-vscode-muted">
                  {props.folders.length} workspace{' '}
                  {props.folders.length === 1 ? 'folder' : 'folders'}
                </span>
              </span>
            </button>
          </Show>
          <For each={props.folders}>
            {(folder) => (
              <button
                class={`toolbar-popover-item ${isSelected(folder.path) ? 'selected' : ''}`}
                data-workspace-path={folder.path}
                aria-current={isSelected(folder.path) ? 'true' : undefined}
                disabled={props.canSelect === false}
                onClick={() => props.onSelect(folder.path)}
              >
                <FolderIcon width={14} height={14} />
                <span class="min-w-0">
                  <span class="workspace-popover-name block truncate">
                    <For each={getWorkspaceNameParts(folder.name)}>
                      {(part) => (
                        <span
                          class={
                            part.initial &&
                            shouldAbbreviateWorkspaceName(folder.name) &&
                            isSelected(folder.path)
                              ? 'workspace-name-initial'
                              : undefined
                          }
                        >
                          {part.text}
                        </span>
                      )}
                    </For>
                  </span>
                  <span
                    data-overflow-title={folder.path}
                    class="workspace-popover-path block truncate text-[10px] text-vscode-muted"
                  >
                    {folder.path}
                  </span>
                </span>
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

export function PermissionModePicker(props: {
  buttonRef?: HTMLButtonElement | ((el: HTMLButtonElement) => void);
  popoverRef?: HTMLDivElement | ((el: HTMLDivElement) => void);
  boundaryRef?: HTMLElement;
  alignTo?: 'left' | 'right';
  alignToTriggerWhenPossible?: boolean;
  mode: PermissionMode;
  activity?: AutoApproveActivity[];
  judgeModel?: { providerName: string; modelName: string } | null;
  showPicker: boolean;
  showLabel?: boolean;
  onToggle: () => void;
  onSelect: (mode: PermissionMode) => void;
  onOpenSettings?: () => void;
}) {
  const options: Array<{ mode: PermissionMode; label: string; detail: string }> = [
    { mode: 'default', label: 'Default', detail: 'Ask before commands and file changes' },
    {
      mode: 'auto',
      label: 'Auto approve',
      detail: 'AI reviewer approves routine actions; risky ones still ask',
    },
    { mode: 'full', label: 'Full access', detail: 'Allow commands and edits without prompts' },
  ];
  const title = () => {
    if (props.mode === 'full') return 'Full access permissions';
    if (props.mode === 'auto') {
      const model = props.judgeModel;
      return model
        ? `Auto-approve permissions - ${model.providerName} / ${model.modelName}`
        : 'Auto-approve permissions';
    }
    return 'Default permissions';
  };
  const tooltipContent = () => {
    const option = options.find((candidate) => candidate.mode === props.mode)!;
    const configNote =
      props.mode === 'default' ? ' Uses your OpenCode permission configuration.' : '';
    const reviewer =
      props.mode === 'auto' && props.judgeModel
        ? ` Reviewer: ${props.judgeModel.providerName} / ${props.judgeModel.modelName}.`
        : '';
    return `${option.label}: ${option.detail}.${configNote}${reviewer}`;
  };
  const buttonLabel = () => {
    if (props.mode === 'full') return 'Full access';
    if (props.mode === 'auto') return 'Auto approve';
    return 'Default';
  };
  const visibleActivity = () => {
    const visible: AutoApproveActivity[] = [];
    let completedCount = 0;
    const activity = props.activity ?? [];
    for (let index = activity.length - 1; index >= 0; index -= 1) {
      const item = activity[index]!;
      if (item.status === 'reviewing' || completedCount < MAX_COMPLETED_AUTO_APPROVE_ACTIVITY) {
        visible.push(item);
      }
      if (item.status !== 'reviewing') completedCount += 1;
    }
    return visible.toReversed();
  };
  let popupEl: HTMLDivElement | undefined;

  createEffect(
    () => ({
      showPicker: props.showPicker,
      alignToTriggerWhenPossible: props.alignToTriggerWhenPossible,
    }),
    ({ showPicker, alignToTriggerWhenPossible }) => {
      const cleanups: Array<() => void> = [];

      if (!showPicker || !popupEl)
        return () => {
          for (const cleanup of cleanups.toReversed()) cleanup();
        };

      const reposition = () => {
        if (!popupEl) return;
        flipPopupDownIfNeeded(popupEl);
        if (props.boundaryRef) {
          popupEl.style.width = '';
          const viewportMargin = 8;
          const boundaryBox = props.boundaryRef.getBoundingClientRect();
          const boundaryLeft = Math.max(viewportMargin, boundaryBox.left);
          const boundaryRight = Math.min(window.innerWidth - viewportMargin, boundaryBox.right);
          const boundaryWidth = Math.max(0, boundaryRight - boundaryLeft);
          const naturalWidth = Math.min(
            288,
            popupEl.scrollWidth || popupEl.getBoundingClientRect().width
          );
          const popupWidth = Math.min(naturalWidth, boundaryWidth);
          popupEl.style.width = `${popupWidth}px`;
          const positionedAncestor =
            popupEl.offsetParent instanceof HTMLElement
              ? popupEl.offsetParent
              : popupEl.parentElement;
          const ancestorBox = positionedAncestor?.getBoundingClientRect();
          const fitsAtTrigger =
            alignToTriggerWhenPossible &&
            ancestorBox &&
            ancestorBox.left >= boundaryLeft &&
            ancestorBox.left + popupWidth <= boundaryRight;
          if (fitsAtTrigger) {
            popupEl.style.right = 'auto';
            popupEl.style.left = '0px';
          } else if (alignToTriggerWhenPossible && ancestorBox) {
            popupEl.style.right = 'auto';
            popupEl.style.left = `${Math.round(boundaryLeft + (boundaryWidth - popupWidth) / 2 - ancestorBox.left)}px`;
          } else {
            alignPopupToBoundary(popupEl, props.boundaryRef, props.alignTo ?? 'left');
          }
        }
        clampPopupToViewport(popupEl);
      };

      cleanups.push(observePopupViewport(popupEl, reposition));

      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    }
  );

  const setPopoverRef = (el: HTMLDivElement) => {
    popupEl = el;
    const forwarded = props.popoverRef;
    if (isFunction(forwarded)) forwarded(el);
  };

  return (
    <div class="permission-mode-picker">
      <div class="permission-mode-controls">
        <Tooltip content={tooltipContent()} disabled={props.showPicker}>
          <button
            ref={props.buttonRef}
            class={`toolbar-picker permission-mode-button ${props.showLabel ? '' : 'icon-only'}`}
            data-permission-mode={props.mode}
            onClick={props.onToggle}
            aria-label={title()}
            aria-expanded={ariaBoolean(props.showPicker)}
          >
            <PermissionModeIcon mode={props.mode} />
            <Show when={props.showLabel}>
              <span class="toolbar-picker-label">{buttonLabel()}</span>
              <PickerChevron />
            </Show>
          </button>
        </Tooltip>
        <Show when={props.showLabel && props.mode === 'default'}>
          <Tooltip content="Configure permissions">
            <button
              type="button"
              class="permission-mode-settings-button"
              aria-label="Configure permissions"
              onClick={props.onOpenSettings}
            >
              <UiIcon source={settingsIcon} width={13} height={13} />
            </button>
          </Tooltip>
        </Show>
      </div>
      <Show when={props.showLabel && props.mode === 'auto' && props.activity?.length}>
        <span class="permission-activity" aria-label="Auto-approve activity">
          <span class="permission-activity-strip">
            <For each={visibleActivity()}>
              {(activity) => (
                <span
                  class={`permission-activity-item ${activity.status}`}
                  title={getAutoApproveActivityTitle(activity)}
                  aria-label={getAutoApproveActivityTitle(activity)}
                >
                  <span class="permission-activity-dot" aria-hidden="true" />
                </span>
              )}
            </For>
          </span>
        </span>
      </Show>
      <Show when={props.showPicker}>
        <div
          ref={setPopoverRef}
          class="toolbar-popover permission-mode-popover"
          data-popup-position-pending
          style={selectedIconStyle}
          onClick={(e) => e.stopPropagation()}
        >
          <div class="toolbar-popover-header permission-mode-popover-header">
            <span>Permissions</span>
            <button
              type="button"
              class="permission-mode-learn-more"
              onClick={() =>
                postMessage({
                  type: 'vscode/open-external',
                  payload: { url: PERMISSIONS_DOCS_URL },
                })
              }
            >
              Learn More
              <UiIcon source={openNewWindowIcon} width={11} height={11} aria-hidden="true" />
            </button>
          </div>
          <For each={options}>
            {(option) => (
              <button
                class={`toolbar-popover-item ${props.mode === option.mode ? 'selected' : ''}`}
                data-permission-mode-option={option.mode}
                onClick={() => props.onSelect(option.mode)}
              >
                <PermissionModeIcon mode={option.mode} />
                <span class="permission-mode-option-copy">
                  <span>
                    {option.label}
                    <Show when={option.mode === 'default'}>
                      <span class="permission-mode-option-note"> (OpenCode config-based)</span>
                    </Show>
                  </span>
                  <span>{option.detail}</span>
                </span>
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

/** Hover details: the full description when the row truncates it, and the configured model. */
type AgentOptionDetails = {
  description: string | null;
  model: AgentPickerModel | null;
};

function formatAgentPickerModel(model: AgentPickerModel, options?: { withProvider?: boolean }) {
  const reasoning = model.reasoning ? ` · ${model.reasoning}` : '';
  // Picker rows show the provider as an icon; text-only surfaces name an unavailable one.
  const name =
    options?.withProvider && !model.available ? `${model.providerID}/${model.name}` : model.name;
  return `${name}${reasoning}${model.available ? '' : ' (unavailable)'}`;
}

export function AgentPicker(props: {
  buttonRef?: HTMLButtonElement | ((el: HTMLButtonElement) => void);
  popoverRef?: HTMLDivElement | ((el: HTMLDivElement) => void);
  agents: Agent[];
  selectedAgent: string | null;
  selectedLabel: string;
  compact?: boolean;
  queueOnly?: boolean;
  focusIndex: number;
  showPicker: boolean;
  getLabel: (agent: Agent) => string;
  getDetail: (agent: Agent) => string;
  getModel?: (agent: Agent) => AgentPickerModel | null;
  onToggle: () => void;
  onSelect: (agent: Agent) => void;
  onFocusIndex: (index: number) => void;
}) {
  let popupEl: HTMLDivElement | undefined;
  let searchInputRef: HTMLInputElement | undefined;
  const [optionDetails, setOptionDetails] = createSignal<
    (AgentOptionDetails & { style: Record<string, string> }) | null
  >(null);
  const [query, setQuery] = createSignal('');
  const [searchFocusIndex, setSearchFocusIndex] = createSignal(0);
  const searchable = createMemo(() => isAgentPickerSearchable(props.agents.length));
  const groups = createMemo(() =>
    buildAgentPickerGroups({
      agents: props.agents,
      pinned: state.pinnedAgents,
      query: query(),
      getLabel: props.getLabel,
      getDetail: props.getDetail,
      getModel: props.getModel,
    })
  );
  const flatEntries = createMemo(() => groups().flatMap((group) => group.entries));
  const focusedIndex = () => (searchable() ? searchFocusIndex() : props.focusIndex);
  const setFocusedIndex = (index: number) => {
    if (searchable()) setSearchFocusIndex(index);
    else props.onFocusIndex(index);
  };
  const selectedAgent = () => props.agents.find((agent) => agent.name === props.selectedAgent);
  const selectedIcon = () => getAgentIcon(selectedAgent() ?? { name: props.selectedAgent ?? '' });
  const tooltipContent = () => {
    const agent = selectedAgent();
    if (!agent) return 'Select agent';
    return (
      <span class="agent-picker-tooltip">
        <span class="agent-picker-tooltip-title">{props.selectedLabel}</span>
        <span class="agent-picker-tooltip-detail">{props.getDetail(agent)}</span>
        <Show when={props.getModel?.(agent)}>
          {(model) => (
            <span class="agent-picker-tooltip-detail">
              Model: {formatAgentPickerModel(model(), { withProvider: true })}
            </span>
          )}
        </Show>
        <Show when={props.queueOnly}>
          <QueueOnlyTooltipNote class="agent-picker-tooltip-detail" />
        </Show>
      </span>
    );
  };

  createEffect(
    () => props.showPicker,
    (shown) => {
      if (!shown) setQuery('');
      if (!shown || !popupEl) return;

      const reposition = () => {
        if (!popupEl) return;
        popupEl.style.maxHeight = '';
        flipPopupDownIfNeeded(popupEl);
        const trigger = popupEl.parentElement?.querySelector<HTMLElement>('.toolbar-picker');
        const boundary = popupEl.closest<HTMLElement>('.chat-input-container');
        const positionedParent = popupEl.offsetParent;
        if (!trigger || !boundary || !(positionedParent instanceof HTMLElement)) {
          clampPopupToViewport(popupEl);
          return;
        }

        popupEl.style.width = '';
        popupEl.style.left = '0px';
        popupEl.style.right = 'auto';
        popupEl.style.transform = '';
        const viewportMargin = 8;
        const boundaryBox = boundary.getBoundingClientRect();
        const triggerBox = trigger.getBoundingClientRect();
        const parentBox = positionedParent.getBoundingClientRect();
        const boundaryLeft = Math.max(viewportMargin, boundaryBox.left);
        const boundaryRight = Math.min(window.innerWidth - viewportMargin, boundaryBox.right);
        const boundaryWidth = Math.max(0, boundaryRight - boundaryLeft);
        const naturalWidth = Math.min(
          288,
          popupEl.scrollWidth || popupEl.getBoundingClientRect().width
        );
        const maximumWidth = Math.min(naturalWidth, boundaryWidth);
        const triggerLeft = Math.max(boundaryLeft, triggerBox.left);
        const availableRightWidth = boundaryRight - triggerLeft;
        const canRemainRightOpening = availableRightWidth >= Math.min(220, maximumWidth);
        const width = canRemainRightOpening
          ? Math.min(maximumWidth, availableRightWidth)
          : maximumWidth;
        const left = canRemainRightOpening
          ? triggerLeft
          : Math.max(boundaryLeft, Math.min(triggerBox.right - width, boundaryRight - width));
        popupEl.style.width = `${width}px`;
        popupEl.style.left = `${Math.round(left - parentBox.left)}px`;
        if (!searchable()) return;

        // Long lists scroll inside the popover instead of running past the viewport.
        const popupBox = popupEl.getBoundingClientRect();
        const availableHeight = popupEl.style.top
          ? window.innerHeight - viewportMargin - popupBox.top
          : popupBox.bottom - getPopupTopBound(popupEl, viewportMargin);
        if (availableHeight < popupBox.height)
          popupEl.style.maxHeight = `${Math.max(0, Math.floor(availableHeight))}px`;
      };

      const focusAtOpen = document.activeElement;
      return observePopupViewport(popupEl, reposition, () => {
        // Typing filters long agent lists, unless focus already moved elsewhere.
        if (searchInputRef?.isConnected && document.activeElement === focusAtOpen)
          searchInputRef.focus({ preventScroll: true });
      });
    }
  );

  createEffect(
    () => {
      if (!props.showPicker || !searchable()) return null;
      if (query().trim()) return 0;
      return flatEntries().findIndex((entry) => entry.agent.name === props.selectedAgent);
    },
    (index) => {
      if (index !== null) setSearchFocusIndex(Math.max(0, index));
    }
  );

  const scrollFocusedIntoView = () => {
    queueMicrotask(() => {
      popupEl
        ?.querySelector('.toolbar-popover-item.keyboard-focus')
        ?.scrollIntoView({ block: 'nearest' });
    });
  };

  const handleSearchKeyDown = (event: KeyboardEvent) => {
    const entries = flatEntries();
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (entries.length === 0) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setSearchFocusIndex((index) => (index + step + entries.length) % entries.length);
      scrollFocusedIntoView();
    } else if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      const entry = entries[searchFocusIndex()];
      if (entry) props.onSelect(entry.agent);
    }
  };

  const setPopoverRef = (el: HTMLDivElement) => {
    popupEl = el;
    const forwarded = props.popoverRef;
    if (isFunction(forwarded)) forwarded(el);
  };

  const showOptionDetails = (details: AgentOptionDetails, option: HTMLElement) => {
    if (!popupEl) return;
    const gap = 7;
    const viewportMargin = 8;
    const panelWidth = 220;
    const estimatedHeight = details.model ? 140 : 100;
    const popupBox = popupEl.getBoundingClientRect();
    const optionBox = option.getBoundingClientRect();
    let left: number;
    let top: number;
    let width = panelWidth;

    if (popupBox.right + gap + panelWidth <= window.innerWidth - viewportMargin) {
      left = popupBox.right + gap;
      top = Math.min(optionBox.top, window.innerHeight - viewportMargin - estimatedHeight);
    } else if (popupBox.left - gap - panelWidth >= viewportMargin) {
      left = popupBox.left - gap - panelWidth;
      top = Math.min(optionBox.top, window.innerHeight - viewportMargin - estimatedHeight);
    } else {
      left = Math.max(viewportMargin, popupBox.left);
      width = Math.max(0, Math.min(popupBox.width, window.innerWidth - left - viewportMargin));
      setOptionDetails({
        ...details,
        style: {
          bottom: `${Math.round(window.innerHeight - popupBox.top + gap)}px`,
          left: `${Math.round(left)}px`,
          width: `${Math.round(width)}px`,
        },
      });
      return;
    }

    setOptionDetails({
      ...details,
      style: {
        left: `${Math.round(left)}px`,
        top: `${Math.round(Math.max(viewportMargin, top))}px`,
        width: `${Math.round(width)}px`,
      },
    });
  };

  const hideOptionDetails = () => {
    setOptionDetails(null);
  };

  return (
    <div style={{ position: 'relative' }}>
      <Tooltip content={tooltipContent()}>
        <button
          ref={props.buttonRef}
          class={`toolbar-picker ${props.selectedAgent === 'plan' ? 'plan-agent-selected' : ''}`}
          onClick={props.onToggle}
          aria-label="Select agent"
          aria-expanded={ariaBoolean(props.showPicker)}
        >
          <Show
            when={props.compact && selectedIcon()}
            fallback={<span class="toolbar-picker-label">{props.selectedLabel}</span>}
          >
            {(icon) => (
              <UiIcon source={icon()} class="agent-picker-value-icon" width={14} height={14} />
            )}
          </Show>
          <PickerChevron />
        </button>
      </Tooltip>
      <Show when={props.showPicker}>
        <div
          ref={setPopoverRef}
          class={`toolbar-popover agent-popover ${searchable() ? 'searchable' : ''}`}
          data-popup-position-pending
          style={selectedIconStyle}
          onClick={(e) => e.stopPropagation()}
        >
          <Show
            when={searchable()}
            fallback={
              <>
                <div class="toolbar-popover-header">Agent</div>
                <For each={props.agents}>
                  {(agent, index) => (
                    <AgentPickerOption
                      label={props.getLabel(agent)}
                      detail={props.getDetail(agent)}
                      model={props.getModel?.(agent)}
                      icon={getAgentIcon(agent)}
                      selected={props.selectedAgent === agent.name}
                      focused={focusedIndex() === index()}
                      onSelect={() => props.onSelect(agent)}
                      onFocus={() => setFocusedIndex(index())}
                      onShowDetails={showOptionDetails}
                      onHideDetails={hideOptionDetails}
                    />
                  )}
                </For>
              </>
            }
          >
            <div class="dropdown-search model-picker-search agent-picker-search">
              <UiIcon
                source={searchIcon}
                class="dropdown-search-icon"
                width={12}
                height={12}
                aria-hidden="true"
              />
              <input
                ref={(el) => (searchInputRef = el)}
                type="text"
                class="dropdown-search-input"
                value={query()}
                onInput={(e) => setQuery(e.currentTarget.value)}
                onKeyDown={handleSearchKeyDown}
                placeholder="Search agents"
                aria-label="Search agents"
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
            <div class="agent-picker-list" onScroll={hideOptionDetails}>
              <Show
                when={groups().length > 0}
                fallback={<div class="agent-picker-empty">No matching agents</div>}
              >
                <For each={groups()}>
                  {(group) => (
                    <div class="agent-picker-group" data-agent-group={group.key}>
                      <Show when={group.title}>
                        <div class="agent-picker-group-header">{group.title}</div>
                      </Show>
                      <For each={group.entries}>
                        {(entry) => {
                          const agent = entry.agent;
                          const index = () => flatEntries().indexOf(entry);
                          return (
                            <div class={`agent-picker-row ${group.pinned ? 'pinned' : ''}`}>
                              <AgentPickerOption
                                label={entry.label}
                                hint={
                                  group.pinned && entry.folder
                                    ? formatAgentFolder(entry.folder)
                                    : null
                                }
                                detail={props.getDetail(agent)}
                                model={props.getModel?.(agent)}
                                icon={getAgentIcon(agent)}
                                selected={props.selectedAgent === agent.name}
                                focused={focusedIndex() === index()}
                                onSelect={() => props.onSelect(agent)}
                                onFocus={() => setFocusedIndex(index())}
                                onShowDetails={showOptionDetails}
                                onHideDetails={hideOptionDetails}
                              />
                              <Tooltip content={`${group.pinned ? 'Unpin' : 'Pin'} agent`}>
                                <button
                                  type="button"
                                  class={['agent-picker-pin', { active: group.pinned }]}
                                  onClick={() => setAgentPinned(agent.name, !group.pinned)}
                                  aria-label={`${group.pinned ? 'Unpin' : 'Pin'} ${props.getLabel(agent)}`}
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
                    </div>
                  )}
                </For>
              </Show>
            </div>
          </Show>
        </div>
      </Show>
      <Show when={props.showPicker && optionDetails()}>
        {(details) => (
          <Portal>
            <div
              class="model-picker-details agent-picker-details"
              style={details().style}
              aria-live="polite"
            >
              <Show when={details().description}>
                {(description) => (
                  <div class="agent-picker-details-description">{description()}</div>
                )}
              </Show>
              <Show when={details().model}>
                {(model) => (
                  <dl>
                    <div>
                      <dt>Provider</dt>
                      <dd>{model().providerName ?? model().providerID}</dd>
                    </div>
                    <div>
                      <dt>Model</dt>
                      <dd>
                        {model().name}
                        {model().available ? '' : ' (unavailable)'}
                      </dd>
                    </div>
                    <div>
                      <dt>Reasoning</dt>
                      <dd>{model().reasoning ?? 'Default'}</dd>
                    </div>
                  </dl>
                )}
              </Show>
            </div>
          </Portal>
        )}
      </Show>
    </div>
  );
}

/** The provider mark stays visible; the model name appears while the row is hovered or focused. */
function AgentPickerOptionModel(props: { model: AgentPickerModel }) {
  const providerIcon = () => getProviderIcon(props.model.providerID, props.model.providerName);
  return (
    <span
      class={`agent-picker-option-model ${props.model.available ? '' : 'unavailable'}`}
      data-provider-id={props.model.providerID}
    >
      <Show
        when={providerIcon()}
        fallback={
          <UiIcon
            source={sparksIcon}
            class="agent-picker-option-provider"
            width={11}
            height={11}
            aria-hidden="true"
          />
        }
      >
        {(icon) => (
          <span
            class="provider-icon agent-picker-option-provider"
            style={{ '--provider-icon-mask': `url("${icon()}")` }}
            aria-hidden="true"
          />
        )}
      </Show>
      <span class="agent-picker-option-model-name">{formatAgentPickerModel(props.model)}</span>
    </span>
  );
}

function AgentPickerOption(props: {
  label: string;
  hint?: string | null;
  model?: AgentPickerModel | null;
  detail: string;
  icon: string | null;
  selected: boolean;
  focused: boolean;
  onSelect: () => void;
  onFocus: () => void;
  onShowDetails: (details: AgentOptionDetails, option: HTMLElement) => void;
  onHideDetails: () => void;
}) {
  let detailElement: HTMLSpanElement | undefined;
  const updateDetails = (option: HTMLElement) => {
    const truncated = !!detailElement && detailElement.scrollWidth > detailElement.clientWidth;
    const model = props.model ?? null;
    if (truncated || model) {
      props.onShowDetails({ description: truncated ? props.detail : null, model }, option);
    } else {
      props.onHideDetails();
    }
  };

  return (
    <button
      class={`toolbar-popover-item ${props.selected ? 'selected' : ''} ${props.focused ? 'keyboard-focus' : ''}`}
      onClick={props.onSelect}
      onMouseEnter={(event) => {
        updateDetails(event.currentTarget);
        props.onFocus();
      }}
      onMouseLeave={props.onHideDetails}
      onFocus={(event) => updateDetails(event.currentTarget)}
      onBlur={props.onHideDetails}
    >
      <span class="agent-picker-option-copy min-w-0">
        <span class="agent-picker-option-label">
          <span class="truncate">{props.label}</span>
          <Show when={props.icon}>
            {(icon) => (
              <UiIcon source={icon()} class="agent-picker-option-icon" width={12} height={12} />
            )}
          </Show>
          <Show when={props.hint}>
            <span class="agent-picker-option-hint truncate">{props.hint}</span>
          </Show>
        </span>
        <span
          ref={(element) => (detailElement = element)}
          class="block truncate text-[10px] font-normal text-vscode-muted"
        >
          {props.detail}
        </span>
      </span>
      <Show when={props.model}>{(model) => <AgentPickerOptionModel model={model()} />}</Show>
    </button>
  );
}

export function VariantPicker(props: {
  buttonRef?: HTMLButtonElement | ((el: HTMLButtonElement) => void);
  popoverRef?: HTMLDivElement | ((el: HTMLDivElement) => void);
  boundaryRef?: HTMLElement;
  alignTo?: 'left' | 'right';
  popupGap?: number;
  variants: string[];
  selectedVariant: string | null;
  selectedLabel: string;
  showPicker: boolean;
  disabled?: boolean;
  queueOnly?: boolean;
  getLabel: (variant: string) => string;
  onToggle: () => void;
  onSelect: (variant: string | null) => void;
}) {
  let popupEl: HTMLDivElement | undefined;
  const selectedVariant = () => props.selectedVariant?.trim().toLowerCase();
  const hasReasoningWarning = () => {
    const variant = selectedVariant();
    return (
      variant === 'max' || variant === 'ultra' || variant === 'xhigh' || variant === 'persistent'
    );
  };
  const reasoningTooltipText = () => {
    if (!hasReasoningWarning()) return 'Thinking level';
    const variant = selectedVariant();
    // OpenCode gives Persistent turns a 24-hour deadline and asks the model to use it fully.
    if (variant === 'persistent') {
      return 'Persistent reasoning can keep working for up to 24 hours per task and may use a large share of usage limits.';
    }
    const level = variant === 'xhigh' ? 'Extra-high' : variant === 'ultra' ? 'Ultra' : 'Maximum';
    return `${level} reasoning may be more expensive and can sometimes produce worse results.`;
  };

  createEffect(
    () => props.showPicker && { boundary: props.boundaryRef, align: props.alignTo ?? 'left' },
    (position) => {
      if (!position || !popupEl) return;

      const reposition = () => {
        if (!popupEl) return;
        flipPopupDownIfNeeded(popupEl);
        if (position.boundary) {
          alignPopupToBoundary(popupEl, position.boundary, position.align);
        }
        clampPopupToViewport(popupEl);
      };

      return observePopupViewport(popupEl, reposition);
    }
  );

  const setPopoverRef = (el: HTMLDivElement) => {
    popupEl = el;
    const forwarded = props.popoverRef;
    if (isFunction(forwarded)) forwarded(el);
  };

  const popoverStyle = () =>
    props.popupGap === undefined ? undefined : { 'margin-bottom': `${props.popupGap}px` };

  return (
    <div style={{ position: 'relative' }}>
      <Tooltip
        content={
          <span class="reasoning-picker-tooltip">
            <span>{reasoningTooltipText()}</span>
            <Show when={props.queueOnly}>
              <QueueOnlyTooltipNote />
            </Show>
          </span>
        }
      >
        <button
          ref={props.buttonRef}
          class={`toolbar-picker ${hasReasoningWarning() ? 'maximum-reasoning-selected' : ''}`}
          disabled={props.disabled}
          onClick={props.onToggle}
          aria-label="Thinking level"
          aria-expanded={ariaBoolean(props.showPicker)}
        >
          <span class="toolbar-picker-label">{props.selectedLabel}</span>
          <PickerChevron />
        </button>
      </Tooltip>
      <Show when={props.showPicker && !props.disabled}>
        <div
          ref={setPopoverRef}
          class="toolbar-popover variant-popover"
          data-popup-position-pending
          onClick={(e) => e.stopPropagation()}
          style={{ ...popoverStyle(), ...selectedIconStyle }}
        >
          <div class="toolbar-popover-header">Reasoning</div>
          <button
            class={`toolbar-popover-item ${props.selectedVariant === null ? 'selected' : ''}`}
            onClick={() => props.onSelect(null)}
          >
            Default
          </button>
          <For each={props.variants}>
            {(variant) => (
              <button
                class={`toolbar-popover-item ${props.selectedVariant === variant ? 'selected' : ''}`}
                onClick={() => props.onSelect(variant)}
              >
                {props.getLabel(variant)}
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

export function ModelPickerButton(props: {
  buttonRef?: HTMLButtonElement | ((el: HTMLButtonElement) => void);
  providerID: string | null;
  modelID?: string | null;
  providerName: string;
  modelName: string;
  providers?: Provider[];
  canEllipsize: boolean;
  hideProviderIcon?: boolean;
  expanded?: boolean;
  disabled?: boolean;
  queueOnly?: boolean;
  onToggle: () => void;
}) {
  const label = () =>
    props.modelName ? `${props.providerName} / ${props.modelName}` : 'Choose model';
  const isFastModel = () => isFastModelName(props.modelName);
  const isUltrafastModel = () => formatModelName(props.modelName).includes('⚡⚡⚡');
  const baseModel = createMemo(() =>
    getNonFastModel(
      props.providers?.find((provider) => provider.id === props.providerID),
      props.modelID,
      props.modelName
    )
  );
  const [catalogPricing, setCatalogPricing] = createSignal<ModelPricing | null>(null);
  createEffect(
    () => [baseModel()?.id, props.providerID] as const,
    ([modelID, providerID]) => {
      setCatalogPricing(null);
      if (!modelID || !providerID) return;
      let active = true;
      void client.config.modelPricing(providerID, modelID).then(
        (pricing) => {
          if (active) setCatalogPricing(pricing);
        },
        () => {
          // Catalog enrichment is optional; retain provider rates when offline.
        }
      );

      return () => {
        active = false;
      };
    }
  );
  const showCostWarning = createMemo(() => {
    const pricing = catalogPricing() ?? baseModel()?.cost;
    const input = pricing?.input;
    const output = pricing?.output;
    return (
      input !== undefined &&
      output !== undefined &&
      Number.isFinite(input) &&
      Number.isFinite(output) &&
      input >= 10 &&
      output >= 30
    );
  });
  const tooltipContent = () =>
    isFastModel() || props.queueOnly ? (
      <span class="model-picker-tooltip">
        <span>{label()}</span>
        <Show when={isFastModel()}>
          <span class="model-picker-tooltip-detail">{FAST_MODE_COST_WARNING}</span>
        </Show>
        <Show when={props.queueOnly}>
          <QueueOnlyTooltipNote class="model-picker-tooltip-detail" />
        </Show>
      </span>
    ) : (
      label()
    );

  return (
    <Tooltip content={tooltipContent()}>
      <button
        ref={props.buttonRef}
        class={`toolbar-picker model-picker-btn ${props.canEllipsize ? 'model-ellipsis' : ''} ${isUltrafastModel() ? 'ultrafast-model-selected' : showCostWarning() ? 'fast-model-selected' : ''}`}
        data-provider-id={props.providerID ?? undefined}
        data-model-id={props.modelID ?? undefined}
        disabled={props.disabled}
        onClick={props.onToggle}
        aria-label={label()}
        aria-expanded={ariaBoolean(props.expanded ?? false)}
      >
        <Show
          when={props.modelName}
          fallback={<span class="toolbar-picker-label model-name">Model</span>}
        >
          <span class="toolbar-picker-label model-name">
            <Show
              when={
                !props.hideProviderIcon && getProviderIcon(props.providerID, props.providerName)
              }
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
              <FormattedModelName name={props.modelName} showFastTooltip={false} />
            </span>
          </span>
        </Show>
        <PickerChevron />
      </button>
    </Tooltip>
  );
}

function ModelSpeedIcons(props: { count: number }) {
  return (
    <span
      class={['model-speed-icons', { 'model-speed-icons-ultrafast': props.count === 2 }]}
      role="img"
      aria-label={FAST_MODE_COST_WARNING}
    >
      <For each={Array.from({ length: props.count }, (_, index) => index)}>
        {() => <UiIcon source={flashSolidIcon} class="model-speed-icon" width={12} height={12} />}
      </For>
    </span>
  );
}

export function FormattedModelName(props: {
  name: string;
  showFastTooltip?: boolean;
  showSpeedLabel?: boolean;
}) {
  return (
    <For each={formatModelName(props.name).split(/(⚡+)/)}>
      {(part) =>
        part.startsWith('⚡') ? (
          <>
            <Show
              when={props.showFastTooltip !== false}
              fallback={<ModelSpeedIcons count={part === '⚡⚡⚡' ? 2 : 1} />}
            >
              <Tooltip content={FAST_MODE_COST_WARNING} delay={300}>
                <ModelSpeedIcons count={part === '⚡⚡⚡' ? 2 : 1} />
              </Tooltip>
            </Show>
            <Show when={props.showSpeedLabel}>
              <span class="model-speed-label">{part === '⚡⚡⚡' ? 'Ultrafast' : 'Fast'}</span>
            </Show>
          </>
        ) : part ? (
          <span class="model-name-part">{part}</span>
        ) : null
      }
    </For>
  );
}

export function ProviderLimitChip(props: {
  buttonRef?: HTMLButtonElement | ((el: HTMLButtonElement) => void);
  badges: Array<{ label: string; tone: string }>;
  stale?: boolean;
  title: string | null;
  ariaLabel?: string | null;
  expanded?: boolean;
  onClick: () => void;
}) {
  return (
    <Show when={props.badges.length > 0}>
      <Tooltip
        content={
          <span class="provider-limit-tooltip">
            {props.title ?? props.ariaLabel ?? 'Provider limits'}
          </span>
        }
        disabled={!props.title}
      >
        <button
          ref={(button) => {
            const forwarded = props.buttonRef;
            if (isFunction(forwarded)) forwarded(button);
            button.addEventListener('click', () => props.onClick());
          }}
          type="button"
          class="toolbar-limit-chip"
          aria-label={props.ariaLabel ?? props.title ?? 'Provider limits'}
          aria-expanded={ariaBoolean(props.expanded)}
        >
          <Show when={props.stale}>
            <UiIcon
              source={warningTriangleIcon}
              class="toolbar-limit-chip-stale"
              width={11}
              height={11}
            />
          </Show>
          <span class="toolbar-limit-chip-label">
            <span class="toolbar-meta-full-label">Limits:</span>
            <span class="toolbar-meta-compact-label" aria-hidden="true">
              L
            </span>
          </span>
          <For each={props.badges}>
            {(badge, index) => (
              <>
                <Show when={index() > 0}>
                  <span class="toolbar-limit-chip-separator">&middot;</span>
                </Show>
                <span
                  class={`toolbar-limit-chip-badge ${badge.tone !== 'default' ? badge.tone : ''}`}
                >
                  <span class="toolbar-limit-chip-badge-value">{badge.label}</span>
                </span>
              </>
            )}
          </For>
        </button>
      </Tooltip>
    </Show>
  );
}
