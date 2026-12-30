import { storePath } from '@solidjs/signals';
import serverIcon from 'iconoir/icons/server.svg';
import { createEffect, createMemo, createSignal, flush, For, onCleanup, Show } from 'solid-js';
import { ariaBoolean } from '../lib/aria';
import { STORAGE_KEYS, readStored, writeStored } from '../lib/state-storage';
import { refreshSessionMcps } from '../hooks/useOpenCode';
import { parseMcpConfigSnippet } from '../../shared/mcp-config';
import type { McpConfigScope } from '../../shared/mcp-config';
import { client } from '../lib/client';
import { isBoolean } from '../lib/runtime-values';
import {
  getAvailableMcpNames,
  getEffectiveComposerSessionId,
  setHiddenMcps,
  setMcpDefaults,
  setShowMcpSettings,
  setState,
  state,
} from '../lib/state';
import { AddIntegrationDialog, IntegrationFormActions } from './AddIntegrationDialog';
import { INTEGRATION_SCOPES, IntegrationSettingsHeader } from './IntegrationSettingsHeader';
import { createListVisibility, IntegrationSettingsRow } from './IntegrationSettingsRow';
import { Notice } from './Notice';
import { McpErrorHint } from './McpErrorHint';
import { SettingsListSearch } from './SettingsListSearch';
import { SetupPromptForm } from './SetupPromptForm';

type McpScope = McpConfigScope;

type AddMode = 'prompt' | 'json';

const ADD_MODES: { mode: AddMode; label: string }[] = [
  { mode: 'prompt', label: 'Describe' },
  { mode: 'json', label: 'Paste JSON' },
];

export function McpSettingsPanel() {
  const [loading, setLoading] = createSignal(true);
  const [ready, setReady] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [adding, setAdding] = createSignal<AddMode | null>(null);
  const [query, setQuery] = createSignal('');
  const [configJson, setConfigJson] = createSignal('');
  const [configName, setConfigName] = createSignal('');
  const [addedMessage, setAddedMessage] = createSignal('');
  const [error, setError] = createSignal('');
  const [scope, setScope] = createSignal<McpScope>('global');
  const [pending, setPending] = createSignal<{
    name: string;
    scope: McpScope;
    enabled: boolean;
  } | null>(null);
  let generation = 0;
  let disposed = false;
  let tabList: HTMLDivElement | undefined;

  const [hideDisabled, setHideDisabled] = createSignal(
    readStored<boolean>(STORAGE_KEYS.mcpSettingsHideDisabled) === true
  );
  // Servers turned off while hidden stay listed until the filter or tab changes,
  // so a row does not vanish under the pointer.
  const [keptVisible, setKeptVisible] = createSignal<ReadonlySet<string>>(new Set());

  const hasDefaults = () => Boolean(state.mcpDefaults);
  const currentScope = () => INTEGRATION_SCOPES.find((item) => item.scope === scope());
  const activity = () => {
    if (saving()) return 'Saving...';
    return loading() && hasDefaults() ? 'Refreshing...' : '';
  };
  // Attached servers expose only effective values, which the project scope shows.
  const activeScope = () => (state.mcpDefaults?.editable ? scope() : 'project');
  // Live status can still contain a deleted server until OpenCode reloads.
  const [deleted, setDeleted] = createSignal<ReadonlySet<string>>(new Set());
  const names = createMemo(() =>
    getAvailableMcpNames().filter(
      (name) => !deleted().has(name) || isBoolean(state.mcpDefaults?.effective[name])
    )
  );
  const list = createListVisibility(
    names,
    (name) => name,
    () => state.hiddenMcps,
    setHiddenMcps
  );
  const disabledCount = createMemo(
    () => list.visible().filter((name) => !savedValue(name, activeScope())).length
  );
  const shownNames = createMemo(() =>
    hideDisabled()
      ? list.visible().filter((name) => isChecked(name, activeScope()) || keptVisible().has(name))
      : list.visible()
  );
  const visibleNames = createMemo(() => {
    const search = query().trim().toLocaleLowerCase();
    return search
      ? shownNames().filter((name) => name.toLocaleLowerCase().includes(search))
      : shownNames();
  });
  // Product decision: MCP configuration is available at any time. Never gate it on running,
  // retrying, or waiting sessions; a "when running sessions finish" lock was reverted twice.
  const canEditConfig = () =>
    ready() && !loading() && !saving() && state.mcpDefaults?.editable === true;
  const canChangeDefault = (name: string, target: McpScope) =>
    canEditConfig() && (target !== 'global' || isBoolean(state.mcpDefaults?.global[name]));

  const configPreview = createMemo(() => {
    if (!configJson().trim()) return null;
    try {
      return { data: parseMcpConfigSnippet(configJson(), configName()), error: '' };
    } catch (cause) {
      return { data: null, error: cause instanceof Error ? cause.message : String(cause) };
    }
  });
  const importNames = () => Object.keys(configPreview()?.data?.servers ?? {});

  function openAddDialog() {
    setAddedMessage('');
    setError('');
    setAdding('prompt');
  }

  function selectAddMode(mode: AddMode) {
    setAdding(mode);
    // Render the selected form now so focus can move to its field.
    flush();
    document.querySelector<HTMLElement>('#mcp-settings-add-dialog [data-autofocus]')?.focus();
  }

  function selectScope(next: McpScope) {
    setScope(next);
    setKeptVisible(new Set<string>());
  }

  function changeHideDisabled(hidden: boolean) {
    setHideDisabled(hidden);
    setKeptVisible(new Set<string>());
    writeStored(STORAGE_KEYS.mcpSettingsHideDisabled, hidden ? true : null);
  }

  function serverProblemTone(name: string) {
    return state.mcpStatus[name]?.status === 'failed' ? 'error' : 'warning';
  }

  function definitionUnavailable(name: string) {
    const defaults = state.mcpDefaults;
    if (!defaults?.editable) return 'This server is managed on the OpenCode server host.';
    if (!isBoolean(defaults.global[name]) && !isBoolean(defaults.project[name]))
      return 'This server has no global or project definition.';
    return undefined;
  }

  async function showDefinition(name: string) {
    const current = generation;
    if (ready()) setError('');
    try {
      await client.mcp.openConfig(scope(), name);
    } catch (cause) {
      if (!disposed && current === generation)
        setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  async function deleteServer(name: string) {
    if (!canEditConfig() || definitionUnavailable(name)) return;
    const current = generation;
    setSaving(true);
    setError('');
    try {
      const defaults = await client.mcp.deleteConfig(scope(), name);
      if (disposed || current !== generation || !defaults) return;
      setAddedMessage('');
      setMcpDefaults(defaults);
      if (!isBoolean(defaults.effective[name])) {
        setDeleted((previous) => new Set(previous).add(name));
        list.change(name, false);
      }
      await refreshSessionMcps(getEffectiveComposerSessionId());
    } catch (cause) {
      if (!disposed && current === generation)
        setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (!disposed && current === generation) setSaving(false);
    }
  }

  async function addServers() {
    if (!canEditConfig() || !importNames().length) return;
    const current = generation;
    const target = scope();
    setSaving(true);
    setError('');
    setAddedMessage('');
    try {
      const defaults = await client.mcp.addConfig(
        target,
        configJson(),
        configName().trim() || undefined
      );
      if (disposed || current !== generation) return;
      setMcpDefaults(defaults);
      setAddedMessage(
        `Added ${importNames().join(', ')} to ${target === 'global' ? 'Global' : 'This project'}.`
      );
      setConfigJson('');
      setConfigName('');
      setAdding(null);
      await refreshSessionMcps(getEffectiveComposerSessionId());
    } catch (cause) {
      if (!disposed && current === generation)
        setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (!disposed && current === generation) setSaving(false);
    }
  }

  function savedValue(name: string, target: McpScope) {
    const defaults = state.mcpDefaults;
    return (target === 'global' ? defaults?.global[name] : defaults?.effective[name]) === true;
  }

  function isChecked(name: string, target: McpScope) {
    const change = pending();
    return change?.name === name && change.scope === target
      ? change.enabled
      : savedValue(name, target);
  }

  function changeDefault(name: string, target: McpScope, input: HTMLInputElement) {
    const enabled = input.checked;
    input.checked = isChecked(name, target);
    if (hideDisabled() && !enabled) setKeptVisible((kept) => new Set(kept).add(name));
    void saveDefault(name, target, enabled);
  }

  function hasOverride(name: string) {
    return (
      isBoolean(state.mcpDefaults?.project[name]) && isBoolean(state.mcpDefaults?.global[name])
    );
  }

  function serverNote(name: string) {
    const defaults = state.mcpDefaults;
    if (scope() !== 'global' || !defaults?.editable) return '';
    if (!isBoolean(defaults.global[name]))
      return isBoolean(defaults.project[name]) ? 'Only configured in this project' : '';
    if (isBoolean(defaults.project[name]) && defaults.project[name] !== defaults.global[name])
      return defaults.project[name] ? 'On in this project' : 'Off in this project';
    return '';
  }

  function serverProblem(name: string) {
    const status = state.mcpStatus[name];
    if (status?.error) return status.error;
    if (status?.status === 'needs_auth') return 'Sign in required';
    return status?.status === 'needs_client_registration' ? 'Setup required' : '';
  }

  function moveTab(event: KeyboardEvent) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const next = INTEGRATION_SCOPES.find((item) => item.scope !== scope());
    if (!next) return;
    selectScope(next.scope);
    tabList?.querySelector<HTMLButtonElement>(`#mcp-settings-tab-${next.scope}`)?.focus();
  }

  async function load() {
    const current = ++generation;
    setLoading(true);
    setReady(false);
    setSaving(false);
    setPending(null);
    setError('');
    try {
      const defaults = await client.mcp.defaults();
      if (disposed || current !== generation) return;
      setMcpDefaults(defaults);
      setReady(true);
    } catch (cause) {
      if (!disposed && current === generation)
        setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (!disposed && current === generation) setLoading(false);
    }
  }

  async function saveDefault(name: string, target: McpScope, enabled: boolean | null) {
    if (!canChangeDefault(name, target)) return;
    const current = generation;
    setSaving(true);
    setError('');
    if (enabled !== null) setPending({ name, scope: target, enabled });
    try {
      const defaults = await client.mcp.setDefault(name, target, enabled);
      if (disposed || current !== generation) return;
      setMcpDefaults(defaults);
      await refreshSessionMcps(getEffectiveComposerSessionId());
    } catch (cause) {
      if (!disposed && current === generation)
        setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (!disposed && current === generation) {
        setPending(null);
        setSaving(false);
      }
    }
  }

  createEffect(
    () => state.editorContext.workspacePath,
    (workspacePath, previous) => {
      // Startup values belong to the workspace that loaded them.
      if (previous !== undefined && previous !== workspacePath) {
        setState(storePath('mcpDefaults', null));
        setDeleted(new Set<string>());
        setConfigJson('');
        setConfigName('');
        setAddedMessage('');
        setAdding(null);
      }
      void load();
    }
  );
  onCleanup(() => {
    disposed = true;
    generation += 1;
  });

  return (
    <section class="mcp-settings-panel" aria-label="MCP settings">
      <IntegrationSettingsHeader
        title="MCP settings"
        activity={activity()}
        showAdd={!!state.mcpDefaults?.editable}
        saving={saving()}
        onAdd={openAddDialog}
        onBack={() => setShowMcpSettings(false)}
      />
      <div class="mcp-settings-body">
        <div class="mcp-settings-content">
          <p class="mcp-settings-description">
            Checked servers connect at startup. You can still connect the others per session.
          </p>
          <Show when={error()}>
            <Notice
              tone="error"
              message={
                !ready() && hasDefaults()
                  ? `${error()} Showing the last loaded settings. Retry to change them.`
                  : error()!
              }
              action={
                <Show when={!ready()}>
                  <button type="button" onClick={() => void load()}>
                    Retry
                  </button>
                </Show>
              }
            />
          </Show>
          <Show when={loading() && !hasDefaults()}>
            <div class="chat-messages-loading" role="status" aria-label="Loading MCP settings">
              <span class="chat-messages-loading-dot" />
              <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.3s' }} />
              <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.6s' }} />
            </div>
          </Show>
          <Show when={hasDefaults()}>
            <Show when={!state.mcpDefaults?.editable}>
              <Notice tone="info">
                This server is managed elsewhere. Edit its MCP defaults on the OpenCode server host.
              </Notice>
            </Show>
            <Show when={state.mcpDefaults?.editable}>
              <div
                ref={(element) => {
                  tabList = element;
                }}
                class="mcp-settings-tabs"
                role="tablist"
                aria-label="Settings scope"
                onKeyDown={moveTab}
              >
                <For each={INTEGRATION_SCOPES}>
                  {(item) => (
                    <button
                      type="button"
                      role="tab"
                      id={`mcp-settings-tab-${item.scope}`}
                      aria-selected={ariaBoolean(scope() === item.scope)}
                      aria-controls="mcp-settings-tabpanel"
                      tabindex={scope() === item.scope ? 0 : -1}
                      disabled={saving()}
                      onClick={() => selectScope(item.scope)}
                    >
                      {item.label}
                    </button>
                  )}
                </For>
              </div>
            </Show>
            <div
              id="mcp-settings-tabpanel"
              class="mcp-settings-tabpanel"
              role={state.mcpDefaults?.editable ? 'tabpanel' : undefined}
              aria-labelledby={
                state.mcpDefaults?.editable ? `mcp-settings-tab-${scope()}` : undefined
              }
            >
              <Show when={state.mcpDefaults?.editable}>
                <p class="mcp-settings-note">{currentScope()?.description}</p>
              </Show>
              <Show when={state.mcpDefaults?.editable && adding()}>
                {(mode) => (
                  <AddIntegrationDialog
                    id="mcp-settings-add-dialog"
                    icon={serverIcon}
                    title="Add MCP server"
                    scope={scope()}
                    onClose={() => setAdding(null)}
                  >
                    <div
                      class="mcp-settings-tabs mcp-settings-segmented"
                      role="group"
                      aria-label="Add with"
                    >
                      <For each={ADD_MODES}>
                        {(item) => (
                          <button
                            type="button"
                            aria-pressed={ariaBoolean(mode() === item.mode)}
                            disabled={saving()}
                            onClick={() => selectAddMode(item.mode)}
                          >
                            {item.label}
                          </button>
                        )}
                      </For>
                    </div>
                    <Show
                      when={mode() === 'json'}
                      fallback={
                        <SetupPromptForm
                          guide={{ kind: 'mcp', scope: scope() }}
                          disabled={saving()}
                          onCancel={() => setAdding(null)}
                        />
                      }
                    >
                      <form
                        class="mcp-settings-import"
                        onSubmit={(event) => {
                          event.preventDefault();
                          void addServers();
                        }}
                      >
                        <label>
                          MCP JSON
                          <textarea
                            rows={6}
                            data-autofocus
                            value={configJson()}
                            spellcheck={false}
                            disabled={saving()}
                            placeholder={`{
  "browser-bridge": {
    "type": "local",
    "command": ["bbx", "mcp", "serve"]
  }
}`}
                            onInput={(event) => setConfigJson(event.currentTarget.value)}
                          />
                        </label>
                        <p class="mcp-settings-note">
                          Paste one or more servers. Existing entries stay unchanged.
                        </p>
                        <Show when={configPreview()?.data?.requiresName}>
                          <label>
                            Server name
                            <input
                              value={configName()}
                              disabled={saving()}
                              onInput={(event) => setConfigName(event.currentTarget.value)}
                              placeholder="my-server"
                            />
                          </label>
                        </Show>
                        <Show when={configPreview()?.error}>
                          <p class="mcp-settings-server-error" role="alert">
                            {configPreview()?.error}
                          </p>
                        </Show>
                        <Show when={error()}>
                          <p class="mcp-settings-server-error" role="alert">
                            {error()}
                          </p>
                        </Show>
                        <Show when={importNames().length > 0}>
                          <p class="mcp-settings-note" role="status">
                            Detected servers: {importNames().join(', ')}.
                          </p>
                        </Show>
                        <IntegrationFormActions
                          submitLabel="Add MCP servers"
                          disabled={!canEditConfig() || importNames().length === 0}
                          onCancel={() => setAdding(null)}
                        />
                      </form>
                    </Show>
                  </AddIntegrationDialog>
                )}
              </Show>
              <Show when={addedMessage()}>
                <p class="mcp-settings-note" role="status">
                  {addedMessage()}
                </p>
              </Show>
              <Show
                when={names().length > 0}
                fallback={<p class="mcp-settings-empty">No MCP servers configured.</p>}
              >
                <div class="mcp-settings-toolbar">
                  <SettingsListSearch
                    value={query()}
                    label="Search MCP servers"
                    onInput={setQuery}
                  />
                  <div class="mcp-settings-filters">
                    <label class="mcp-settings-server-toggle mcp-settings-filter">
                      <input
                        type="checkbox"
                        checked={hideDisabled()}
                        onChange={(event) => changeHideDisabled(event.currentTarget.checked)}
                      />
                      <span>Hide disabled ({disabledCount()})</span>
                    </label>
                    <list.ShowHiddenFilter />
                  </div>
                </div>
                <Show
                  when={visibleNames().length > 0}
                  fallback={
                    <p class="mcp-settings-empty">
                      {list.emptyMessage('MCP servers', shownNames().length, query())}
                    </p>
                  }
                >
                  <div class="mcp-settings-servers" aria-busy={ariaBoolean(saving() || loading())}>
                    <For each={visibleNames()}>
                      {(name) => (
                        <IntegrationSettingsRow
                          name={name}
                          hidden={list.isHidden(name)}
                          unavailable={definitionUnavailable(name)}
                          canDelete={canEditConfig()}
                          deleteLabel="Delete MCP server"
                          onShowDefinition={() => void showDefinition(name)}
                          onToggleHidden={() => list.change(name, !list.isHidden(name))}
                          onDelete={() => void deleteServer(name)}
                        >
                          <div class="mcp-settings-server-main">
                            <label class="mcp-settings-server-toggle">
                              <input
                                type="checkbox"
                                checked={isChecked(name, activeScope())}
                                disabled={!canChangeDefault(name, activeScope())}
                                onChange={(event) =>
                                  changeDefault(name, activeScope(), event.currentTarget)
                                }
                              />
                              <span>{name}</span>
                            </label>
                            <Show when={serverProblem(name)}>
                              {(problem) => (
                                <McpErrorHint
                                  message={problem()}
                                  tone={serverProblemTone(name)}
                                  focusable
                                />
                              )}
                            </Show>
                          </div>
                          <Show
                            when={
                              state.mcpDefaults?.editable &&
                              scope() === 'project' &&
                              hasOverride(name)
                            }
                          >
                            <button
                              type="button"
                              class="mcp-settings-reset"
                              aria-label={`Use global setting for ${name}`}
                              disabled={!canChangeDefault(name, 'project')}
                              onClick={() => void saveDefault(name, 'project', null)}
                            >
                              Use global
                            </button>
                          </Show>
                          <Show when={serverNote(name)}>
                            <p class="mcp-settings-server-detail mcp-settings-note">
                              {serverNote(name)}
                            </p>
                          </Show>
                        </IntegrationSettingsRow>
                      )}
                    </For>
                  </div>
                </Show>
              </Show>
            </div>
          </Show>
        </div>
      </div>
    </section>
  );
}
