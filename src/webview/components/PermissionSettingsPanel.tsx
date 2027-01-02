import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  onCleanup,
  onSettled,
  untrack,
} from 'solid-js';
import { Portal } from '@solidjs/web';
import { ariaBoolean } from '../lib/aria';
import { CONFIG_FILES_UNAVAILABLE_MESSAGE } from '../../shared/protocol';
import type {
  OpenCodePermissionConfig,
  OpenCodeGlobalPermissionConfig,
  OpenCodeServerMemoryPermissions,
} from '../../shared/protocol';
import type { PermissionRule } from '../../shared/opencode-types';
import {
  KNOWN_PERMISSION_NAMES,
  getSharedDirectPermissionRules,
  isScalarConfigPermission,
  mergeLatestPermissionRules,
} from '../../shared/permission-rules';
import { getSelectedAgentPermissionRules } from '../hooks/permission-rules';
import { client } from '../lib/client';
import { modalFocus } from '../lib/modal-focus';
import { guardSettingsPanel, leaveSettingsPanel } from '../lib/settings-panels';
import {
  getPermissionModeForSession,
  getSelectedAgentForSession,
  requestComposerFocus,
  setShowPermissionSettings,
  state,
} from '../lib/state';
import {
  checkIcon,
  editPencilIcon,
  navArrowDownIcon,
  plusIcon,
  trashIcon,
  xmarkIcon,
} from '../lib/ui-icons';
import { NavArrowLeftControlIcon } from './ControlIcons';
import { ServerManagedNotice } from './ServerManagedNotice';
import { Tooltip } from './Tooltip';
import { Notice } from './Notice';
import { UiIcon } from './UiIcon';

const EMPTY_CONFIG: OpenCodePermissionConfig = {
  targetPath: '',
  projectRules: [],
  inheritedSources: [],
  effectiveRules: [],
};

function getConfigFileName(path: string) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) || 'opencode.json';
}

function getPermissionSourceTitle(scope: 'global' | 'project' | 'parent' | undefined) {
  if (scope === 'global') return 'Global rules';
  if (scope === 'project') return 'Other workspace rules';
  return 'Parent project rules';
}

function getServerMemoryUnavailableReason(memory: OpenCodeServerMemoryPermissions) {
  return memory.supported
    ? 'Saved permissions are unavailable on this OpenCode server.'
    : memory.reason;
}

function isPermissionRuleSubset(rules: PermissionRule[], comparison: PermissionRule[]) {
  return rules.every((rule) =>
    comparison.some(
      (candidate) =>
        candidate.permission === rule.permission &&
        candidate.pattern === rule.pattern &&
        candidate.action === rule.action
    )
  );
}

function formatRuleScope(rule: PermissionRule) {
  if (rule.permission === '*' && rule.pattern === '*') return 'Everything else';
  if (rule.pattern === '*') return rule.permission;
  return `${rule.permission}: ${rule.pattern}`;
}

const SUGGESTED_PERMISSION_NAMES = ['*', ...KNOWN_PERMISSION_NAMES] as const;
type SuggestedPermissionName = (typeof SUGGESTED_PERMISSION_NAMES)[number];
const PERMISSION_DETAILS_REQUIRED_WIDTH = 235;
const PERMISSION_DESCRIPTIONS = {
  '*': 'Matches any permission that is not overridden by a later rule.',
  read: 'Reads file contents.',
  edit: 'Creates, updates, or removes files.',
  glob: 'Finds files by path pattern.',
  grep: 'Searches file contents for matching text.',
  list: 'Lists files and directories.',
  bash: 'Runs commands in a shell.',
  shell: 'Runs commands in a shell.',
  task: 'Launches a subagent. Its actions remain permission checked.',
  external_directory: 'Accesses paths outside the session working directory.',
  todowrite: 'Updates the coding session task list.',
  question: 'Asks the user for input.',
  webfetch: 'Fetches content from a specific URL.',
  websearch: 'Searches the public web.',
  codesearch: 'Searches public code sources.',
  lsp: 'Uses language-server navigation and code intelligence.',
  doom_loop: 'Continues after repeated tool calls trigger loop protection.',
  skill: 'Loads specialized instructions into the session.',
} satisfies Record<SuggestedPermissionName, string>;

function isSuggestedPermissionName(value: string): value is SuggestedPermissionName {
  return SUGGESTED_PERMISSION_NAMES.some((name) => name === value);
}

function getPermissionDescription(permission: string) {
  return isSuggestedPermissionName(permission)
    ? PERMISSION_DESCRIPTIONS[permission]
    : 'A custom permission defined by OpenCode, a plugin, or an MCP tool.';
}

function PermissionRuleOverview(props: { rules: PermissionRule[] }) {
  const groups = () =>
    (['allow', 'ask', 'deny'] as const)
      .map((action) => ({
        action,
        rules: props.rules.filter((rule) => rule.action === action),
      }))
      .filter((group) => group.rules.length > 0);

  return (
    <div class="permission-rule-overview">
      <For each={groups()}>
        {(group) => (
          <div class={`permission-rule-group ${group.action}`}>
            <div class="permission-rule-group-label">
              <span class="permission-rule-group-dot" aria-hidden="true" />
              {group.action === 'allow'
                ? 'Allowed'
                : group.action === 'ask'
                  ? 'Ask first'
                  : 'Denied'}
              <span class="permission-rule-group-count">{group.rules.length}</span>
            </div>
            <div class="permission-rule-chips">
              <For each={group.rules}>
                {(rule) => (
                  <Tooltip content={getPermissionDescription(rule.permission)}>
                    <code>
                      <span>{formatRuleScope(rule)}</span>
                    </code>
                  </Tooltip>
                )}
              </For>
            </div>
          </div>
        )}
      </For>
    </div>
  );
}

function PermissionNameInput(props: { value: string; onInput: (value: string) => void }) {
  const listId = createUniqueId();
  const [open, setOpen] = createSignal(false);
  const [activeIndex, setActiveIndex] = createSignal(0);
  const [scrollTop, setScrollTop] = createSignal(0);
  const [scrollHeight, setScrollHeight] = createSignal(0);
  const [clientHeight, setClientHeight] = createSignal(0);
  const [details, setDetails] = createSignal<{ name: SuggestedPermissionName; top: number } | null>(
    null
  );
  let optionsShell: HTMLDivElement | undefined;
  let optionsElement: HTMLDivElement | undefined;
  const suggestions = () => {
    const query = props.value.trim().toLocaleLowerCase();
    if (!query) return [...SUGGESTED_PERMISSION_NAMES];
    return SUGGESTED_PERMISSION_NAMES.filter((name) => name.toLocaleLowerCase().includes(query));
  };
  const selectSuggestion = (value: string) => {
    props.onInput(value);
    setOpen(false);
  };
  const showDetails = (name: SuggestedPermissionName, option: HTMLElement) => {
    if (!optionsShell) {
      setDetails(null);
      return;
    }
    const shellBox = optionsShell.getBoundingClientRect();
    if (shellBox.right + PERMISSION_DETAILS_REQUIRED_WIDTH > window.innerWidth) {
      setDetails(null);
      return;
    }
    const optionBox = option.getBoundingClientRect();
    setDetails({
      name,
      top: Math.max(
        0,
        Math.min(optionBox.top - shellBox.top, window.innerHeight - shellBox.top - 90)
      ),
    });
  };
  const updateScrollMetrics = () => {
    if (!optionsElement) return;
    setScrollTop(optionsElement.scrollTop);
    setScrollHeight(optionsElement.scrollHeight);
    setClientHeight(optionsElement.clientHeight);
  };
  const thumbHeight = createMemo(() => {
    if (scrollHeight() <= clientHeight()) return 0;
    return Math.max(24, (clientHeight() * clientHeight()) / scrollHeight());
  });
  const thumbTop = createMemo(() => {
    const availableTrack = clientHeight() - thumbHeight();
    const availableScroll = scrollHeight() - clientHeight();
    return availableScroll > 0 ? (scrollTop() / availableScroll) * availableTrack : 0;
  });

  createEffect(
    () => open() && suggestions().length > 0,
    (update) => {
      if (update) queueMicrotask(updateScrollMetrics);
    }
  );

  return (
    <div class="permission-name-combobox">
      <input
        value={props.value}
        role="combobox"
        aria-label="Permission name"
        aria-autocomplete="list"
        aria-controls={listId}
        aria-expanded={ariaBoolean(open())}
        aria-activedescendant={open() ? `${listId}-${activeIndex()}` : undefined}
        autocomplete="off"
        spellcheck={false}
        placeholder="Permission"
        onFocus={() => {
          setActiveIndex(0);
          setOpen(true);
        }}
        onBlur={() => {
          setOpen(false);
          setDetails(null);
        }}
        onInput={(event) => {
          props.onInput(event.currentTarget.value);
          setActiveIndex(0);
          setOpen(true);
        }}
        onKeyDown={(event) => {
          const values = suggestions();
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            setOpen(true);
            setActiveIndex((index) => Math.min(index + 1, Math.max(0, values.length - 1)));
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            setOpen(true);
            setActiveIndex((index) => Math.max(0, index - 1));
          } else if (event.key === 'Enter' && open() && values[activeIndex()]) {
            event.preventDefault();
            selectSuggestion(values[activeIndex()]!);
          } else if (event.key === 'Escape' && open() && values.length > 0) {
            event.preventDefault();
            setOpen(false);
          }
        }}
      />
      <UiIcon source={navArrowDownIcon} width={10} height={10} aria-hidden="true" />
      <Show when={open() && suggestions().length > 0}>
        <div
          ref={(element) => {
            optionsShell = element;
          }}
          class="permission-name-options-shell"
        >
          <div
            ref={(element) => {
              optionsElement = element;
              queueMicrotask(updateScrollMetrics);
            }}
            id={listId}
            class="permission-name-options"
            role="listbox"
            onScroll={() => {
              updateScrollMetrics();
              setDetails(null);
            }}
          >
            <For each={suggestions()}>
              {(name, index) => (
                <button
                  id={`${listId}-${index()}`}
                  type="button"
                  role="option"
                  aria-selected={ariaBoolean(props.value === name)}
                  class={activeIndex() === index() ? 'active' : ''}
                  onMouseEnter={(event) => {
                    setActiveIndex(index());
                    showDetails(name, event.currentTarget);
                  }}
                  onMouseLeave={() => setDetails(null)}
                  onFocus={(event) => showDetails(name, event.currentTarget)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => selectSuggestion(name)}
                >
                  <code>{name}</code>
                  <Show when={name === '*'}>
                    <span>All permissions</span>
                  </Show>
                </button>
              )}
            </For>
          </div>
          <Show when={thumbHeight() > 0}>
            <div class="permission-name-scrollbar" aria-hidden="true">
              <div
                class="permission-name-scrollbar-thumb"
                style={{ height: `${thumbHeight()}px`, transform: `translateY(${thumbTop()}px)` }}
              />
            </div>
          </Show>
          <Show when={details()}>
            {(value) => (
              <div
                class="model-picker-details right permission-name-details"
                style={{ top: `${value().top}px` }}
                aria-live="polite"
              >
                <div class="permission-name-details-title">
                  {value().name === '*' ? 'All permissions' : value().name}
                </div>
                <div class="permission-name-details-description">
                  {PERMISSION_DESCRIPTIONS[value().name]}
                </div>
              </div>
            )}
          </Show>
        </div>
      </Show>
    </div>
  );
}

const PERMISSION_ACTIONS = [
  { value: 'allow', label: 'Allow' },
  { value: 'ask', label: 'Ask' },
  { value: 'deny', label: 'Deny' },
] as const;

function PermissionActionSelect(props: {
  value: PermissionRule['action'];
  onChange: (value: PermissionRule['action']) => void;
}) {
  const listId = createUniqueId();
  const [open, setOpen] = createSignal(false);
  const [activeIndex, setActiveIndex] = createSignal(0);
  let trigger: HTMLButtonElement | undefined;
  const options: HTMLButtonElement[] = [];
  const selectedIndex = () =>
    Math.max(
      0,
      PERMISSION_ACTIONS.findIndex((action) => action.value === props.value)
    );
  const focusOption = (index: number) => {
    const nextIndex = Math.max(0, Math.min(index, PERMISSION_ACTIONS.length - 1));
    setActiveIndex(nextIndex);
    queueMicrotask(() => options[nextIndex]?.focus());
  };
  const openMenu = () => {
    setOpen(true);
    focusOption(selectedIndex());
  };
  const closeMenu = (restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) queueMicrotask(() => trigger?.focus());
  };
  const selectAction = (action: PermissionRule['action']) => {
    props.onChange(action);
    closeMenu(true);
  };

  return (
    <span
      class="permission-config-select"
      onFocusOut={(event) => {
        const next = event.relatedTarget;
        if (!(next instanceof Node) || !event.currentTarget.contains(next)) closeMenu();
      }}
    >
      <button
        ref={(element) => {
          trigger = element;
        }}
        type="button"
        class="permission-config-action-button"
        aria-label="Action"
        aria-haspopup="listbox"
        aria-controls={listId}
        aria-expanded={ariaBoolean(open())}
        onClick={() => {
          if (open()) closeMenu();
          else openMenu();
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            openMenu();
          }
        }}
      >
        <span>{PERMISSION_ACTIONS[selectedIndex()]!.label}</span>
        <UiIcon source={navArrowDownIcon} width={10} height={10} aria-hidden="true" />
      </button>
      <Show when={open()}>
        <div id={listId} class="permission-action-options" role="listbox">
          <For each={PERMISSION_ACTIONS}>
            {(action, index) => (
              <button
                ref={(element) => {
                  options[untrack(index)] = element;
                }}
                type="button"
                role="option"
                data-action={action.value}
                aria-selected={ariaBoolean(props.value === action.value)}
                class={activeIndex() === index() ? 'active' : ''}
                onMouseEnter={() => setActiveIndex(index())}
                onClick={() => selectAction(action.value)}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowDown') {
                    event.preventDefault();
                    focusOption((index() + 1) % PERMISSION_ACTIONS.length);
                  } else if (event.key === 'ArrowUp') {
                    event.preventDefault();
                    focusOption(
                      (index() - 1 + PERMISSION_ACTIONS.length) % PERMISSION_ACTIONS.length
                    );
                  } else if (event.key === 'Home') {
                    event.preventDefault();
                    focusOption(0);
                  } else if (event.key === 'End') {
                    event.preventDefault();
                    focusOption(PERMISSION_ACTIONS.length - 1);
                  } else if (event.key === 'Escape') {
                    event.preventDefault();
                    closeMenu(true);
                  }
                }}
              >
                <span class="permission-action-check" aria-hidden="true">
                  <Show when={props.value === action.value}>
                    <UiIcon source={checkIcon} width={11} height={11} />
                  </Show>
                </span>
                <span>{action.label}</span>
              </button>
            )}
          </For>
        </div>
      </Show>
    </span>
  );
}

function PermissionRuleRow(props: {
  rule: PermissionRule;
  projectConfig?: boolean;
  supportsPatterns?: boolean;
  onChange: (rule: PermissionRule) => void;
  onRemove: () => void;
}) {
  const scalarConfigPermission = () =>
    props.projectConfig === true &&
    !props.supportsPatterns &&
    props.rule.pattern === '*' &&
    isScalarConfigPermission(props.rule.permission);
  return (
    <div class="permission-config-rule">
      <PermissionNameInput
        value={props.rule.permission}
        onInput={(permission) =>
          props.onChange({
            ...props.rule,
            permission,
            pattern:
              props.projectConfig === true &&
              !props.supportsPatterns &&
              isScalarConfigPermission(permission)
                ? '*'
                : props.rule.pattern,
          })
        }
      />
      <input
        value={props.rule.pattern}
        aria-label="Pattern"
        placeholder={scalarConfigPermission() ? 'Project-wide' : 'Pattern'}
        disabled={scalarConfigPermission()}
        onInput={(event) => props.onChange({ ...props.rule, pattern: event.currentTarget.value })}
      />
      <span class="permission-config-edit-actions">
        <PermissionActionSelect
          value={props.rule.action}
          onChange={(action) => props.onChange({ ...props.rule, action })}
        />
        <Tooltip content="Remove rule">
          <button
            type="button"
            class="permission-config-remove"
            aria-label="Remove rule"
            onClick={props.onRemove}
          >
            <UiIcon source={trashIcon} width={14} height={14} />
          </button>
        </Tooltip>
      </span>
    </div>
  );
}

/** `origin` is the index of the saved rule that a row edits. New rows have none. */
type DraftRule = PermissionRule & { origin?: number };

function isSameRule(left: PermissionRule, right: PermissionRule) {
  return (
    left.permission === right.permission &&
    left.pattern === right.pattern &&
    left.action === right.action
  );
}

function isSameRuleList(left: PermissionRule[], right: PermissionRule[]) {
  return (
    left.length === right.length && left.every((rule, index) => isSameRule(rule, right[index]!))
  );
}

function countRuleChanges(rules: DraftRule[], saved: PermissionRule[]) {
  if (isSameRuleList(rules, saved)) return 0;
  const kept = rules.filter((rule) => rule.origin !== undefined);
  const edited = kept.filter((rule) => !isSameRule(rule, saved[rule.origin!]!)).length;
  return edited + (rules.length - kept.length) + (saved.length - kept.length);
}

function normalizeRules(rules: PermissionRule[]): PermissionRule[] {
  return rules.map((rule) => ({
    permission: rule.permission.trim(),
    pattern: rule.pattern.trim(),
    action: rule.action,
  }));
}

function getIncompleteRuleError(rules: PermissionRule[]) {
  return normalizeRules(rules).some((rule) => !rule.permission || !rule.pattern)
    ? 'Every rule needs a permission name and pattern.'
    : undefined;
}

const INCOMPLETE_SAVED_RULE_ERROR = 'Every saved rule needs a permission name and pattern.';

/** One editable rule list together with the saved rules it started from. */
function createRuleDraft() {
  const [saved, setSaved] = createSignal<PermissionRule[]>([]);
  const [rules, setRules] = createSignal<DraftRule[]>([]);
  const [outdated, setOutdated] = createSignal(false);
  const changes = createMemo(() => countRuleChanges(rules(), saved()));
  const reset = (next: PermissionRule[]) => {
    setSaved(next);
    setRules(next.map((rule, origin) => ({ ...rule, origin })));
    setOutdated(false);
  };
  return {
    rules,
    changes,
    /** The saved rules changed while this list had unsaved edits. */
    outdated,
    reset,
    discard: () => reset(untrack(saved)),
    /** Takes rules read from the server without dropping unsaved edits. */
    refresh(next: PermissionRule[]) {
      if (untrack(changes) === 0) {
        reset(next);
        return;
      }
      if (isSameRuleList(next, untrack(saved))) return;
      const unmatched = new Set(next.keys());
      setSaved(next);
      setRules((current) =>
        current.map(({ permission, pattern, action }) => {
          const rule = { permission, pattern, action };
          const origin = [...unmatched].find((index) => isSameRule(next[index]!, rule));
          if (origin === undefined) return rule;
          unmatched.delete(origin);
          return { ...rule, origin };
        })
      );
      setOutdated(true);
    },
    add: () => setRules((current) => [...current, { permission: '', pattern: '*', action: 'ask' }]),
    update: (index: number, next: PermissionRule) =>
      setRules((current) => current.map((rule, ruleIndex) => (ruleIndex === index ? next : rule))),
    remove: (index: number) =>
      setRules((current) => current.filter((_, ruleIndex) => ruleIndex !== index)),
  };
}

type RuleDraft = ReturnType<typeof createRuleDraft>;

/** A rule list stored in one OpenCode config file. */
function createConfigLayer<Config>(options: {
  name: string;
  load: () => Promise<Config>;
  save: (rules: PermissionRule[]) => Promise<Config>;
  getRules: (config: Config) => PermissionRule[];
}) {
  const [config, setConfig] = createSignal<Config>();
  const [loading, setLoading] = createSignal(false);
  const [loadError, setLoadError] = createSignal<string>();
  const [saveError, setSaveError] = createSignal<string>();
  const draft = createRuleDraft();
  let readGeneration = 0;
  return {
    config,
    loading,
    loadError,
    saveError,
    setSaveError,
    draft,
    async load(failurePrefix?: string) {
      const generation = ++readGeneration;
      setLoading(true);
      setLoadError(undefined);
      try {
        const next = await options.load();
        if (generation !== readGeneration) return;
        setConfig(() => next);
        draft.refresh(options.getRules(next));
      } catch (cause) {
        if (generation !== readGeneration) return;
        const message = cause instanceof Error ? cause.message : `Could not load ${options.name}`;
        setLoadError(failurePrefix ? `${failurePrefix}: ${message}` : message);
      } finally {
        if (generation === readGeneration) setLoading(false);
      }
    },
    async save() {
      // A read that started earlier would replace the saved result with older rules.
      readGeneration += 1;
      setLoading(false);
      setSaveError(undefined);
      try {
        const next = await options.save(normalizeRules(draft.rules()));
        setConfig(() => next);
        draft.reset(options.getRules(next));
        return true;
      } catch (cause) {
        setSaveError(cause instanceof Error ? cause.message : `Could not save ${options.name}`);
        return false;
      }
    },
  };
}

function AddRuleButton(props: { disabled: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      class="permission-config-add"
      disabled={props.disabled}
      onClick={props.onClick}
    >
      <UiIcon source={plusIcon} width={14} height={14} />
      Add rule
    </button>
  );
}

function PermissionRuleEditor(props: {
  draft: RuleDraft;
  error?: string | undefined;
  empty: string;
  projectConfig?: boolean;
  supportsPatterns?: boolean | undefined;
}) {
  return (
    <>
      <div class="permission-config-column-labels" aria-hidden="true">
        <span>Permission</span>
        <span>Pattern</span>
        <span>Action</span>
      </div>
      <Show when={props.error}>
        <Notice tone="error" class="permission-layer-notice" message={props.error!} />
      </Show>
      <Show when={props.draft.outdated()}>
        <Notice
          tone="warning"
          class="permission-layer-notice"
          message="These rules changed while you were editing. Save to replace them, or discard to see the latest."
        />
      </Show>
      <Show
        when={props.draft.rules().length > 0}
        fallback={<div class="permission-config-empty">{props.empty}</div>}
      >
        <For keyed={false} each={props.draft.rules()}>
          {(rule, index) => (
            <PermissionRuleRow
              rule={rule()}
              projectConfig={props.projectConfig}
              supportsPatterns={props.supportsPatterns}
              onChange={(next) => props.draft.update(index, next)}
              onRemove={() => props.draft.remove(index)}
            />
          )}
        </For>
      </Show>
    </>
  );
}

function formatChangeCount(count: number) {
  return `${count} unsaved ${count === 1 ? 'change' : 'changes'}`;
}

function UnsavedChangesDialog(props: {
  count: number;
  saving: boolean;
  onKeepEditing: () => void;
  onDiscard: () => void;
  onSave: () => void;
}) {
  onSettled(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      if (!props.saving) props.onKeepEditing();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  });
  return (
    <Portal>
      <div class="provider-connect-overlay">
        <div
          ref={modalFocus()}
          class="provider-connect-dialog permission-unsaved-dialog"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="permission-unsaved-title"
          aria-describedby="permission-unsaved-message"
        >
          <div class="provider-connect-header">
            <div id="permission-unsaved-title" class="provider-connect-title">
              Save permission changes?
            </div>
          </div>
          <div class="provider-connect-body">
            <p id="permission-unsaved-message">
              If you leave now, {formatChangeCount(props.count)} {props.count === 1 ? 'is' : 'are'}{' '}
              lost.
            </p>
            <div class="provider-connect-actions">
              <button
                type="button"
                class="provider-connect-secondary"
                disabled={props.saving}
                onClick={props.onKeepEditing}
              >
                Keep editing
              </button>
              <button
                type="button"
                class="provider-connect-secondary"
                disabled={props.saving}
                onClick={props.onDiscard}
              >
                Discard
              </button>
              <button
                type="button"
                class="provider-connect-primary"
                data-autofocus
                disabled={props.saving}
                onClick={props.onSave}
              >
                {props.saving ? 'Saving...' : 'Save changes'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </Portal>
  );
}

type ServerRuleEdit = {
  id: string;
  permission: string;
  pattern: string;
  saved: { permission: string; pattern: string };
};

export function PermissionSettingsPanel() {
  const projectLayer = createConfigLayer<OpenCodePermissionConfig>({
    name: 'permission configuration',
    load: () => client.varro.openCodePermissionConfig(),
    save: (rules) => client.varro.saveOpenCodePermissionConfig(rules),
    getRules: (value) => value.projectRules,
  });
  const globalLayer = createConfigLayer<OpenCodeGlobalPermissionConfig>({
    name: 'global rules',
    load: () => client.varro.openCodeGlobalPermissionConfig(),
    save: (rules) => client.varro.saveOpenCodeGlobalPermissionConfig(rules),
    getRules: (value) => value.rules,
  });
  const config = () => projectLayer.config() ?? EMPTY_CONFIG;
  const sessionDraft = createRuleDraft();
  const [sessionReady, setSessionReady] = createSignal(false);
  const [sessionLoadError, setSessionLoadError] = createSignal<string>();
  const [sessionSaveError, setSessionSaveError] = createSignal<string>();
  const [serverMemory, setServerMemory] = createSignal<OpenCodeServerMemoryPermissions | null>(
    null
  );
  const [serverMemoryError, setServerMemoryError] = createSignal<string | null>(null);
  const [serverMemoryLoading, setServerMemoryLoading] = createSignal(false);
  const [confirmingServerRule, setConfirmingServerRule] = createSignal<string | null>(null);
  const [removingServerRule, setRemovingServerRule] = createSignal<string | null>(null);
  const [editingServerRule, setEditingServerRule] = createSignal<ServerRuleEdit | null>(null);
  const [savingServerRule, setSavingServerRule] = createSignal(false);
  const [savingChanges, setSavingChanges] = createSignal(false);
  const [saveFailed, setSaveFailed] = createSignal(false);
  const [pendingLeave, setPendingLeave] = createSignal<{ leave: () => void } | null>(null);
  let content: HTMLDivElement | undefined;
  let sessionKey: string | undefined;
  let sessionReadGeneration = 0;
  let serverMemoryRead: Promise<void> | undefined;
  let mutationsInFlight = 0;
  let refreshAfterMutations = false;
  let serverMemoryLoadGeneration = 0;
  const serverConnection = createMemo(() => {
    const status = state.serverStatus;
    return status.state === 'running' ? `${status.apiVersion}:${status.url}` : '';
  });
  const legacyServer = () =>
    state.serverStatus.state === 'running' && state.serverStatus.apiVersion === 1;
  const serverMemoryReadOnly = () => {
    const memory = serverMemory();
    return serverMemoryLoading() || !memory?.supported || Boolean(memory.stale);
  };
  const untrackedServerRules = () => {
    const memory = serverMemory();
    return memory?.supported ? (memory.untrackedRules ?? []) : [];
  };
  const serverMemoryStale = () => {
    const memory = serverMemory();
    return memory?.supported ? memory.stale : undefined;
  };
  const defaultDirectRules = getSharedDirectPermissionRules();
  const activeSession = createMemo(() =>
    state.sessions.find((session) => session.id === state.activeSessionId)
  );
  const activePermissionMode = createMemo(() =>
    getPermissionModeForSession(activeSession()?.id ?? null)
  );
  const effectiveDefaultRules = createMemo(() => [
    ...config().effectiveRules.filter(
      (rule) => !defaultDirectRules.some((direct) => direct.permission === rule.permission)
    ),
    ...defaultDirectRules,
  ]);
  const visibleInheritedSources = createMemo(() =>
    config().inheritedSources.filter(
      (source) =>
        source.rules.length > 0 && !isPermissionRuleSubset(source.rules, effectiveDefaultRules())
    )
  );

  const serverRuleChanged = () => {
    const edit = editingServerRule();
    return Boolean(
      edit && (edit.permission !== edit.saved.permission || edit.pattern !== edit.saved.pattern)
    );
  };
  const unsavedCount = createMemo(
    () =>
      sessionDraft.changes() +
      projectLayer.draft.changes() +
      globalLayer.draft.changes() +
      (serverRuleChanged() ? 1 : 0)
  );
  /** Varro is only attached to this server, so its config files cannot be read or edited. */
  const configUnavailable = () => projectLayer.loadError() === CONFIG_FILES_UNAVAILABLE_MESSAGE;
  const showProjectRules = () => !configUnavailable() || projectLayer.draft.changes() > 0;
  const showGlobalRules = () =>
    (!legacyServer() && Boolean(serverConnection()) && !configUnavailable()) ||
    globalLayer.draft.changes() > 0;

  /** A refresh during a mutation could restore the older rules, so it waits for the result. */
  async function runMutation<T>(mutate: () => Promise<T>): Promise<T> {
    mutationsInFlight += 1;
    try {
      return await mutate();
    } finally {
      mutationsInFlight -= 1;
      if (mutationsInFlight === 0 && refreshAfterMutations) {
        refreshAfterMutations = false;
        void loadSessionLayers();
      }
    }
  }

  function clearSaveErrors() {
    setSaveFailed(false);
    setSessionSaveError(undefined);
    projectLayer.setSaveError(undefined);
    globalLayer.setSaveError(undefined);
    // Keep load errors, which saving does not settle.
    setServerMemoryError((error) => (error === INCOMPLETE_SAVED_RULE_ERROR ? null : error));
  }

  function discardChanges() {
    clearSaveErrors();
    setServerMemoryError(null);
    sessionDraft.discard();
    projectLayer.draft.discard();
    globalLayer.draft.discard();
    setEditingServerRule(null);
  }

  const isSavedRuleIncomplete = () => {
    const edit = editingServerRule();
    return Boolean(edit && (!edit.permission.trim() || !edit.pattern.trim()));
  };

  /** Reports rules that no layer would accept, before any layer is written. */
  function findIncompleteRules() {
    const sessionIssue =
      sessionDraft.changes() > 0 ? getIncompleteRuleError(sessionDraft.rules()) : undefined;
    const projectIssue =
      projectLayer.draft.changes() > 0
        ? getIncompleteRuleError(projectLayer.draft.rules())
        : undefined;
    const globalIssue =
      globalLayer.draft.changes() > 0
        ? getIncompleteRuleError(globalLayer.draft.rules())
        : undefined;
    setSessionSaveError(sessionIssue);
    projectLayer.setSaveError(projectIssue);
    globalLayer.setSaveError(globalIssue);
    const savedRuleIssue = isSavedRuleIncomplete();
    if (savedRuleIssue) setServerMemoryError(INCOMPLETE_SAVED_RULE_ERROR);
    return Boolean(sessionIssue || projectIssue || globalIssue || savedRuleIssue);
  }

  /** Each layer has its own endpoint, so one that fails leaves the others saved. */
  async function saveLayers() {
    let saved = true;
    if (sessionDraft.changes() > 0) saved = await saveSessionRules();
    if (serverRuleChanged()) saved = (await saveServerMemoryPermission()) && saved;
    if (projectLayer.draft.changes() > 0) saved = (await projectLayer.save()) && saved;
    if (globalLayer.draft.changes() > 0) {
      const globalSaved = await globalLayer.save();
      if (globalSaved)
        void projectLayer.load('Global rules saved, but the policy overview could not refresh');
      saved = globalSaved && saved;
    }
    return saved;
  }

  async function saveChanges(): Promise<boolean> {
    if (savingChanges()) return false;
    clearSaveErrors();
    let saved = false;
    if (!findIncompleteRules()) {
      setSavingChanges(true);
      try {
        saved = await runMutation(saveLayers);
      } finally {
        setSavingChanges(false);
      }
    }
    if (!saved) {
      setSaveFailed(true);
      requestAnimationFrame(() =>
        content?.querySelector('.permission-layer-error')?.scrollIntoView({ block: 'nearest' })
      );
    }
    return saved;
  }

  async function saveAndLeave() {
    const saved = await saveChanges();
    const pending = pendingLeave();
    setPendingLeave(null);
    if (saved) pending?.leave();
  }

  function discardAndLeave() {
    const pending = pendingLeave();
    setPendingLeave(null);
    discardChanges();
    pending?.leave();
  }

  async function loadSessionLayers() {
    const session = activeSession();
    const nextKey = session ? `${session.id}\0${session.directory}` : '';
    // The session object is replaced while its agent works. Only another session drops the edits.
    const sameSession = nextKey === sessionKey;
    if (sameSession && mutationsInFlight > 0) {
      refreshAfterMutations = true;
      return;
    }
    const generation = ++sessionReadGeneration;
    setSessionLoadError(undefined);
    if (!sameSession) {
      sessionKey = nextKey;
      sessionDraft.reset([]);
      clearSaveErrors();
      setSessionReady(false);
      setRemovingServerRule(null);
      setConfirmingServerRule(null);
      setEditingServerRule(null);
      setSavingServerRule(false);
      setServerMemoryError(null);
      setServerMemory(null);
    }
    const [sessionResult] = await Promise.allSettled([
      session
        ? client.session.getPermissionRulesForSession(session.id, { directory: session.directory })
        : Promise.resolve([]),
      refreshServerMemory(),
    ]);
    if (generation !== sessionReadGeneration) return;
    if (sessionResult.status === 'fulfilled') {
      sessionDraft.refresh(sessionResult.value);
      setSessionReady(true);
    } else {
      setSessionLoadError(
        sessionResult.reason instanceof Error
          ? sessionResult.reason.message
          : 'Could not load current-session rules'
      );
    }
  }

  function refreshServerMemory() {
    serverMemoryRead = readServerMemory();
    return serverMemoryRead;
  }

  async function readServerMemory() {
    const session = activeSession();
    const generation = ++serverMemoryLoadGeneration;
    setServerMemoryLoading(true);
    setServerMemoryError(null);
    setConfirmingServerRule(null);
    try {
      const next = await client.varro.serverMemoryPermissions(session?.id ?? null, {
        directory: session?.directory,
      });
      if (generation === serverMemoryLoadGeneration) {
        setServerMemory(next);
        const edit = editingServerRule();
        if (edit && !next.rules.some((rule) => rule.id === edit.id)) {
          if (serverRuleChanged())
            setServerMemoryError('The approval you were editing is no longer saved.');
          setEditingServerRule(null);
        }
      }
    } catch (cause) {
      if (generation !== serverMemoryLoadGeneration) return;
      const reason =
        cause instanceof Error ? cause.message : 'Could not load saved server permissions';
      const previous = serverMemory();
      setServerMemory(
        previous?.supported
          ? { ...previous, stale: reason }
          : { supported: false, rules: [], reason }
      );
    } finally {
      if (generation === serverMemoryLoadGeneration) setServerMemoryLoading(false);
    }
  }

  async function saveSessionRules(): Promise<boolean> {
    const session = activeSession();
    if (!session) return true;
    // A read that started earlier would replace the saved result with older rules.
    sessionReadGeneration += 1;
    const key = sessionKey;
    try {
      const next = await client.session.savePermissionRulesForSession(
        session.id,
        mergeLatestPermissionRules(normalizeRules(sessionDraft.rules())),
        {
          directory: session.directory,
          defaultPermission: getSelectedAgentPermissionRules(
            state,
            getSelectedAgentForSession(session.id)
          ),
        }
      );
      if (key === sessionKey) sessionDraft.reset(next);
      return true;
    } catch (cause) {
      if (key === sessionKey)
        setSessionSaveError(
          cause instanceof Error ? cause.message : 'Could not save session rules'
        );
      return false;
    }
  }

  async function removeServerMemoryPermission(id: string) {
    if (removingServerRule() || savingServerRule() || serverMemoryReadOnly()) return;
    const session = activeSession();
    const key = sessionKey;
    const memoryGeneration = serverMemoryLoadGeneration;
    const shouldApply = () => key === sessionKey && memoryGeneration === serverMemoryLoadGeneration;
    setRemovingServerRule(id);
    setServerMemoryError(null);
    await runMutation(async () => {
      try {
        const next = await client.varro.removeServerMemoryPermission(session?.id ?? null, id, {
          directory: session?.directory,
        });
        if (shouldApply()) {
          setServerMemory(next);
          setConfirmingServerRule(null);
        }
      } catch (cause) {
        if (!shouldApply()) return;
        setServerMemoryError(
          cause instanceof Error ? cause.message : 'Could not retract the saved server permission'
        );
      } finally {
        if (shouldApply()) setRemovingServerRule(null);
      }
    });
  }

  async function saveServerMemoryPermission(): Promise<boolean> {
    if (serverMemoryLoading()) await serverMemoryRead;
    const edit = editingServerRule();
    if (!edit) return true;
    if (savingServerRule() || removingServerRule()) return false;
    if (serverMemoryReadOnly()) {
      setServerMemoryError('Refresh saved approvals before changing them.');
      return false;
    }
    if (isSavedRuleIncomplete()) {
      setServerMemoryError(INCOMPLETE_SAVED_RULE_ERROR);
      return false;
    }
    const session = activeSession();
    const key = sessionKey;
    const memoryGeneration = serverMemoryLoadGeneration;
    const shouldApply = () => key === sessionKey && memoryGeneration === serverMemoryLoadGeneration;
    setSavingServerRule(true);
    setServerMemoryError(null);
    return runMutation(async () => {
      try {
        const next = await client.varro.updateServerMemoryPermission(
          session?.id ?? null,
          edit.id,
          { permission: edit.permission, pattern: edit.pattern },
          { directory: session?.directory }
        );
        if (shouldApply()) {
          setServerMemory(next);
          setEditingServerRule(null);
        }
        return true;
      } catch (cause) {
        if (shouldApply())
          setServerMemoryError(
            cause instanceof Error ? cause.message : 'Could not update the saved server permission'
          );
        return false;
      } finally {
        if (shouldApply()) setSavingServerRule(false);
      }
    });
  }

  onSettled(() => {
    void projectLayer.load();
    return guardSettingsPanel((leave) => {
      if (unsavedCount() === 0) return false;
      setPendingLeave({ leave });
      return true;
    });
  });

  // Undoing an edit by hand also settles the complaint about it.
  createEffect(
    () => unsavedCount() === 0,
    (clean) => {
      if (clean) clearSaveErrors();
    }
  );

  createEffect(
    () => !legacyServer() && serverConnection(),
    (connected) => {
      if (connected) untrack(() => void globalLayer.load());
    }
  );

  createEffect(
    () => [
      activePermissionMode(),
      activeSession(),
      activeSession()?.id,
      activeSession()?.directory,
    ],
    () => {
      untrack(() => void loadSessionLayers());
    }
  );

  createEffect(
    serverConnection,
    (connected) => {
      setRemovingServerRule(null);
      setConfirmingServerRule(null);
      setSavingServerRule(false);
      if (connected) {
        setServerMemory(null);
        void untrack(refreshServerMemory);
        // The notice has no Retry, and Varro may own the server it reconnected to.
        if (untrack(configUnavailable)) void untrack(() => projectLayer.load());
      } else {
        serverMemoryLoadGeneration += 1;
        setServerMemoryLoading(false);
        const previous = untrack(serverMemory);
        if (previous?.supported)
          setServerMemory({
            ...previous,
            stale: 'OpenCode disconnected. Reconnect to refresh saved approvals.',
          });
      }
    },
    { defer: true }
  );

  onCleanup(() => {
    sessionKey = undefined;
    sessionReadGeneration += 1;
    serverMemoryLoadGeneration += 1;
  });

  return (
    <div class="permission-settings-panel">
      <header class="permission-settings-header">
        <div class="permission-settings-header-inner">
          <div class="permission-settings-header-left">
            <Tooltip content="Back">
              <button
                type="button"
                class="chat-header-btn"
                aria-label="Back"
                onClick={() =>
                  leaveSettingsPanel(() => {
                    setShowPermissionSettings(false);
                    requestComposerFocus();
                  })
                }
              >
                <NavArrowLeftControlIcon class="chat-header-back-icon" />
              </button>
            </Tooltip>
            <h1>Permissions</h1>
          </div>
        </div>
      </header>

      <div class="permission-settings-body">
        <div
          ref={(element) => {
            content = element;
          }}
          class="permission-settings-content"
          inert={savingChanges()}
        >
          <Show when={projectLayer.loadError()}>
            <Show
              when={!configUnavailable()}
              fallback={
                <ServerManagedNotice
                  title={`${legacyServer() ? 'Project rules' : 'Project and global rules'} are managed on the server`}
                />
              }
            >
              <Notice
                tone="error"
                title="Could not load project rules"
                action={
                  <button
                    type="button"
                    disabled={projectLayer.loading()}
                    onClick={() => void projectLayer.load()}
                  >
                    Retry
                  </button>
                }
              >
                <p>{projectLayer.loadError()}</p>
              </Notice>
            </Show>
          </Show>

          <Show when={activeSession()}>
            <section class="permission-config-section">
              <div class="permission-config-heading">
                <div>
                  <h2>Current session rules</h2>
                  <p>
                    Highest precedence. Changing permission mode keeps deny rules and clears the
                    rest.
                  </p>
                </div>
                <AddRuleButton disabled={!sessionReady()} onClick={sessionDraft.add} />
              </div>
              <div class="permission-config-source">
                <span>Layer</span>
                <code>Session only</code>
              </div>
              <Show when={sessionLoadError()}>
                <Notice
                  tone="error"
                  class="permission-layer-notice"
                  action={
                    <button type="button" onClick={() => void loadSessionLayers()}>
                      Retry
                    </button>
                  }
                >
                  {sessionLoadError()}
                </Notice>
              </Show>
              <Show
                when={sessionReady()}
                fallback={
                  <Show when={!sessionLoadError()}>
                    <div class="permission-config-empty">Loading session rules...</div>
                  </Show>
                }
              >
                <PermissionRuleEditor
                  draft={sessionDraft}
                  error={sessionSaveError()}
                  empty="No session-specific rules."
                />
              </Show>
            </section>
          </Show>

          <section class="permission-config-section">
            <div class="permission-config-heading">
              <div>
                <h2>{legacyServer() ? 'Server memory' : 'Saved project approvals'}</h2>
                <p>
                  {legacyServer()
                    ? 'Matching requests across sessions until OpenCode restarts. Overrides deny rules.'
                    : 'Stored by OpenCode separately from config. Persist across sessions and server restarts.'}
                </p>
              </div>
              <div class="permission-config-actions">
                <span class="permission-config-level">
                  {legacyServer() ? 'Until restart' : 'Persistent'}
                </span>
                <button
                  type="button"
                  class="permission-memory-refresh"
                  aria-label="Refresh saved approvals"
                  disabled={
                    serverMemoryLoading() || removingServerRule() !== null || savingServerRule()
                  }
                  onClick={() => void refreshServerMemory()}
                >
                  Refresh
                </button>
              </div>
            </div>
            <Show when={serverMemoryError()}>
              <Notice tone="error" class="permission-layer-notice" message={serverMemoryError()!} />
            </Show>
            <Show
              when={serverMemory()}
              fallback={<div class="permission-config-empty">Loading server memory...</div>}
            >
              {(memory) => (
                <Show
                  when={memory().supported}
                  fallback={
                    <div class="permission-config-empty">
                      {getServerMemoryUnavailableReason(memory())}
                    </div>
                  }
                >
                  <Show when={serverMemoryStale()}>
                    <Notice
                      tone="warning"
                      class="permission-layer-notice"
                      message={`Cached approvals only. ${serverMemoryStale()} Refresh before making changes.`}
                    />
                  </Show>
                  <Show
                    when={memory().rules.length > 0 || untrackedServerRules().length > 0}
                    fallback={
                      <div class="permission-config-empty">
                        {legacyServer()
                          ? 'No saved server allowances.'
                          : 'No saved project approvals.'}
                      </div>
                    }
                  >
                    <For
                      each={[
                        { rules: memory().rules, untracked: false },
                        {
                          rules: untrackedServerRules(),
                          untracked: true,
                        },
                      ]}
                    >
                      {(group) => (
                        <Show when={group.rules.length > 0}>
                          <Show when={group.untracked}>
                            <div class="permission-memory-untracked">
                              <h3>Other saved approvals</h3>
                              <p>
                                Origin unknown. Not tracked by this Varro workspace; these may
                                include internal or other-client approvals. Review before removing.
                              </p>
                            </div>
                          </Show>
                          <div class="permission-memory-list">
                            <For each={group.rules}>
                              {(rule) => (
                                <div class="permission-memory-rule">
                                  <Show
                                    when={editingServerRule()?.id === rule.id}
                                    fallback={
                                      <>
                                        <code title={rule.permission}>{rule.permission}</code>
                                        <code title={rule.pattern}>{rule.pattern}</code>
                                      </>
                                    }
                                  >
                                    <input
                                      aria-label="Saved permission name"
                                      value={editingServerRule()?.permission ?? ''}
                                      disabled={savingServerRule()}
                                      onInput={(event) =>
                                        setEditingServerRule(
                                          (draft) =>
                                            draft && {
                                              ...draft,
                                              permission: event.currentTarget.value,
                                            }
                                        )
                                      }
                                    />
                                    <input
                                      aria-label="Saved resource pattern"
                                      value={editingServerRule()?.pattern ?? ''}
                                      disabled={savingServerRule()}
                                      onInput={(event) =>
                                        setEditingServerRule(
                                          (draft) =>
                                            draft && {
                                              ...draft,
                                              pattern: event.currentTarget.value,
                                            }
                                        )
                                      }
                                    />
                                  </Show>
                                  <span class="permission-memory-actions">
                                    <Show
                                      when={editingServerRule()?.id === rule.id}
                                      fallback={
                                        <>
                                          <span>Allow</span>
                                          <Show
                                            when={
                                              !group.untracked &&
                                              rule.editable &&
                                              rule.retractable !== false
                                            }
                                          >
                                            <Tooltip content="Edit server allowance">
                                              <button
                                                type="button"
                                                class="permission-config-remove"
                                                aria-label="Edit server allowance"
                                                disabled={
                                                  removingServerRule() !== null ||
                                                  serverMemoryReadOnly() ||
                                                  savingServerRule() ||
                                                  editingServerRule() !== null
                                                }
                                                onClick={() => {
                                                  setServerMemoryError(null);
                                                  setEditingServerRule({
                                                    id: rule.id,
                                                    permission: rule.permission,
                                                    pattern: rule.pattern,
                                                    saved: rule,
                                                  });
                                                }}
                                              >
                                                <UiIcon
                                                  source={editPencilIcon}
                                                  width={14}
                                                  height={14}
                                                />
                                              </button>
                                            </Tooltip>
                                          </Show>
                                        </>
                                      }
                                    >
                                      <button
                                        type="button"
                                        class="permission-config-remove"
                                        aria-label="Save server allowance"
                                        disabled={savingServerRule() || serverMemoryReadOnly()}
                                        onClick={() => void saveServerMemoryPermission()}
                                      >
                                        <UiIcon source={checkIcon} width={14} height={14} />
                                      </button>
                                      <button
                                        type="button"
                                        class="permission-config-remove"
                                        aria-label="Cancel server allowance edit"
                                        disabled={savingServerRule()}
                                        onClick={() => {
                                          setEditingServerRule(null);
                                          setServerMemoryError(null);
                                        }}
                                      >
                                        <UiIcon source={xmarkIcon} width={14} height={14} />
                                      </button>
                                    </Show>
                                    <Show
                                      when={rule.retractable !== false}
                                      fallback={
                                        <span
                                          title={
                                            legacyServer()
                                              ? 'Legacy OpenCode server memory can only be cleared by restarting the server'
                                              : 'Refresh to resolve the native saved-approval ID'
                                          }
                                        >
                                          {legacyServer()
                                            ? 'Restart to clear'
                                            : 'Refresh to manage'}
                                        </span>
                                      }
                                    >
                                      <Tooltip content="Retract server allowance">
                                        <button
                                          type="button"
                                          class="permission-config-remove"
                                          aria-label="Retract server allowance"
                                          disabled={
                                            removingServerRule() !== null ||
                                            serverMemoryReadOnly() ||
                                            savingServerRule() ||
                                            editingServerRule() !== null
                                          }
                                          onClick={() =>
                                            group.untracked
                                              ? setConfirmingServerRule(rule.id)
                                              : void removeServerMemoryPermission(rule.id)
                                          }
                                        >
                                          <UiIcon source={trashIcon} width={14} height={14} />
                                        </button>
                                      </Tooltip>
                                    </Show>
                                  </span>
                                  <Show when={confirmingServerRule() === rule.id}>
                                    <div class="permission-memory-confirm">
                                      <span>
                                        Remove this saved approval? Its origin is unknown. Other
                                        matching rules may still allow this action.
                                      </span>
                                      <div class="permission-config-actions">
                                        <button
                                          type="button"
                                          class="permission-settings-save"
                                          disabled={
                                            removingServerRule() !== null || serverMemoryReadOnly()
                                          }
                                          onClick={() => void removeServerMemoryPermission(rule.id)}
                                        >
                                          Remove saved approval
                                        </button>
                                        <button
                                          type="button"
                                          class="permission-config-add"
                                          disabled={removingServerRule() !== null}
                                          onClick={() => setConfirmingServerRule(null)}
                                        >
                                          Cancel
                                        </button>
                                      </div>
                                    </div>
                                  </Show>
                                </div>
                              )}
                            </For>
                          </div>
                        </Show>
                      )}
                    </For>
                  </Show>
                </Show>
              )}
            </Show>
          </section>

          <Show when={showProjectRules()}>
            <section class="permission-config-section">
              <div class="permission-config-heading">
                <div>
                  <h2>Project rules</h2>
                  <p>Highest project-config layer. Later matching rules in this file win.</p>
                </div>
                <AddRuleButton disabled={!projectLayer.config()} onClick={projectLayer.draft.add} />
              </div>
              <div class="permission-config-source" title={config().targetPath || undefined}>
                <span>Workspace config</span>
                <code>{getConfigFileName(config().targetPath)}</code>
              </div>
              <Show
                when={projectLayer.config()}
                fallback={
                  <div class="permission-config-empty">
                    {projectLayer.loadError()
                      ? 'Project rules are unavailable.'
                      : 'Loading project rules...'}
                  </div>
                }
              >
                <PermissionRuleEditor
                  draft={projectLayer.draft}
                  error={projectLayer.saveError()}
                  empty="No project rules. OpenCode will use inherited and agent configuration."
                  projectConfig
                  supportsPatterns={config().supportsPatterns}
                />
              </Show>
            </section>
          </Show>

          <Show when={showGlobalRules()}>
            <section class="permission-config-section permission-global-section">
              <div class="permission-config-heading">
                <div>
                  <h2>Global config rules</h2>
                  <p>
                    Applies across projects. Project, agent, and session rules can override these
                    permissions. Config changes apply when OpenCode next loads the config; saving
                    does not restart the server.
                  </p>
                </div>
                <AddRuleButton disabled={!globalLayer.config()} onClick={globalLayer.draft.add} />
              </div>
              <Show when={globalLayer.loadError()}>
                <Notice
                  tone="error"
                  class="permission-layer-notice"
                  action={
                    <button
                      type="button"
                      disabled={globalLayer.loading()}
                      onClick={() => void globalLayer.load()}
                    >
                      Retry
                    </button>
                  }
                >
                  {globalLayer.loadError()}
                </Notice>
              </Show>
              <Show
                when={globalLayer.config()}
                fallback={
                  <Show when={globalLayer.loading()}>
                    <div class="permission-config-empty">Loading global rules...</div>
                  </Show>
                }
              >
                {(value) => (
                  <>
                    <div class="permission-config-source">
                      <span>Global config</span>
                      <code title={value().targetPath}>{value().targetPath}</code>
                    </div>
                    <PermissionRuleEditor
                      draft={globalLayer.draft}
                      error={globalLayer.saveError()}
                      empty="No rules in this global config file."
                      projectConfig
                      supportsPatterns={value().supportsPatterns}
                    />
                  </>
                )}
              </Show>
            </section>
          </Show>

          <For each={visibleInheritedSources()}>
            {(source) => (
              <section class="permission-config-section">
                <div class="permission-config-heading">
                  <div>
                    <h2>{getPermissionSourceTitle(source.scope)}</h2>
                    <p title={source.path}>{getConfigFileName(source.path)}</p>
                  </div>
                  <span class="permission-config-level">Read only</span>
                </div>
                <PermissionRuleOverview rules={source.rules} />
              </section>
            )}
          </For>

          <Show when={effectiveDefaultRules().length > 0}>
            <section class="permission-config-section">
              <div class="permission-config-heading">
                <div>
                  <h2>Effective Default rules</h2>
                  <p>OpenCode's merged policy plus Varro's shared direct allowances.</p>
                </div>
                <span class="permission-config-level">Effective</span>
              </div>
              <PermissionRuleOverview rules={effectiveDefaultRules()} />
            </section>
          </Show>
        </div>
      </div>

      <Show when={unsavedCount() > 0 || savingChanges()}>
        <footer class="permission-settings-footer" aria-label="Unsaved changes">
          <div class="permission-settings-footer-inner">
            <span class="permission-settings-footer-status" role="status">
              {saveFailed() ? 'Could not save. ' : ''}
              {formatChangeCount(unsavedCount())}
            </span>
            <button
              type="button"
              class="permission-settings-discard"
              disabled={savingChanges()}
              onClick={discardChanges}
            >
              Discard
            </button>
            <button
              type="button"
              class="permission-settings-save"
              disabled={savingChanges()}
              onClick={() => void saveChanges()}
            >
              {savingChanges() ? 'Saving...' : 'Save changes'}
            </button>
          </div>
        </footer>
      </Show>
      <Show when={pendingLeave()}>
        <UnsavedChangesDialog
          count={unsavedCount()}
          saving={savingChanges()}
          onKeepEditing={() => setPendingLeave(null)}
          onDiscard={discardAndLeave}
          onSave={() => void saveAndLeave()}
        />
      </Show>
    </div>
  );
}
