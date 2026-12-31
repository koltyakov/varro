import puzzleIcon from 'iconoir/icons/puzzle.svg';
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js';
import type {
  OpenCodeGlobalPermissionConfig,
  OpenCodePermissionConfig,
  PermissionRule,
} from '../../shared/opencode-types';
import type { McpConfigScope } from '../../shared/mcp-config';
import { CONFIG_FILES_UNAVAILABLE_MESSAGE } from '../../shared/protocol';
import { ariaBoolean } from '../lib/aria';
import { postMessage } from '../lib/bridge';
import { client } from '../lib/client';
import type { SkillSummary } from '../lib/client';
import { hasSkillRule, isSkillEnabled, setSkillRule } from '../lib/skill-permissions';
import { setHiddenSkills, setShowSkillSettings, state } from '../lib/state';
import { STORAGE_KEYS, readStored, writeStored } from '../lib/state-storage';
import { AddIntegrationDialog } from './AddIntegrationDialog';
import { INTEGRATION_SCOPES, IntegrationSettingsHeader } from './IntegrationSettingsHeader';
import { createListVisibility, IntegrationSettingsRow } from './IntegrationSettingsRow';
import { Notice } from './Notice';
import { ServerManagedNotice } from './ServerManagedNotice';
import { SettingsListSearch } from './SettingsListSearch';
import { SetupPromptForm } from './SetupPromptForm';

type SkillScope = McpConfigScope;

type SkillPermissions = {
  project: OpenCodePermissionConfig;
  global: OpenCodeGlobalPermissionConfig;
};

/** MCP skills show their server in a badge instead of the "<server>:" prefix of their ID. */
function skillLabel(skill: SkillSummary) {
  return skill.mcpServer ? skill.name : skill.id;
}

function mcpBadge(skill: SkillSummary) {
  return skill.mcpServer === skill.name ? 'MCP' : `MCP: ${skill.mcpServer}`;
}

function unavailableReason(skill: SkillSummary) {
  if (skill.path) return undefined;
  if (skill.mcpServer)
    return `The ${skill.mcpServer} MCP server provides this skill, so it has no local SKILL.md file.`;
  return 'This skill has no local SKILL.md file. It may be built in or provided by a plugin or MCP server.';
}

export function SkillSettingsPanel() {
  const [skills, setSkills] = createSignal<SkillSummary[] | null>(null);
  const [permissions, setPermissions] = createSignal<SkillPermissions | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [saving, setSaving] = createSignal(false);
  const [adding, setAdding] = createSignal(false);
  const [query, setQuery] = createSignal('');
  const [error, setError] = createSignal('');
  /** Varro is only attached to this server, so its config files cannot be read or edited. */
  const [configUnavailable, setConfigUnavailable] = createSignal(false);
  const [scope, setScope] = createSignal<SkillScope>('global');
  const [pending, setPending] = createSignal<{
    id: string;
    scope: SkillScope;
    enabled: boolean;
  } | null>(null);
  const [hideDisabled, setHideDisabled] = createSignal(
    readStored<boolean>(STORAGE_KEYS.skillSettingsHideDisabled) === true
  );
  // Skills turned off while hidden stay listed until the filter or tab changes,
  // so a row does not vanish under the pointer.
  const [keptVisible, setKeptVisible] = createSignal<ReadonlySet<string>>(new Set());
  let generation = 0;
  let disposed = false;
  let tabList: HTMLDivElement | undefined;

  const sortedSkills = createMemo(() =>
    (skills() ?? []).toSorted(
      (left, right) =>
        skillLabel(left).localeCompare(skillLabel(right)) || left.id.localeCompare(right.id)
    )
  );
  const list = createListVisibility(
    sortedSkills,
    (skill) => skill.id,
    () => state.hiddenSkills,
    setHiddenSkills
  );
  const disabledCount = createMemo(
    () => list.visible().filter((skill) => !savedValue(skill.id, scope())).length
  );
  const shownSkills = createMemo(() =>
    hideDisabled()
      ? list
          .visible()
          .filter((skill) => isChecked(skill.id, scope()) || keptVisible().has(skill.id))
      : list.visible()
  );
  const visibleSkills = createMemo(() => {
    const search = query().trim().toLocaleLowerCase();
    if (!search) return shownSkills();
    return shownSkills().filter(
      (skill) =>
        skill.id.toLocaleLowerCase().includes(search) ||
        skill.description?.toLocaleLowerCase().includes(search)
    );
  });
  const activity = () => {
    if (saving()) return 'Saving...';
    return loading() && skills() ? 'Refreshing...' : '';
  };
  const canEdit = () => !loading() && !saving() && permissions() !== null;
  const currentScope = () => INTEGRATION_SCOPES.find((item) => item.scope === scope());

  // Global files in the order OpenCode applies them, with the target's rules replaced.
  function globalChain(current: SkillPermissions, targetRules = current.global.rules) {
    const sources = current.project.inheritedSources
      .filter((source) => source.scope === 'global')
      .toReversed();
    const target = sources.findIndex((source) => source.path === current.global.targetPath);
    const rules = sources.map((source) => source.rules);
    if (target === -1) rules.push(targetRules);
    else rules[target] = targetRules;
    return rules.flat();
  }

  // Every inherited file, then this project's target file, which OpenCode applies last.
  function projectChain(current: SkillPermissions, targetRules = current.project.projectRules) {
    return [
      ...current.project.inheritedSources.toReversed().flatMap((source) => source.rules),
      ...targetRules,
    ];
  }

  function savedValue(id: string, target: SkillScope) {
    const current = permissions();
    if (!current) return true;
    return isSkillEnabled(target === 'global' ? globalChain(current) : projectChain(current), id);
  }

  function isChecked(id: string, target: SkillScope) {
    const change = pending();
    return change?.id === id && change.scope === target ? change.enabled : savedValue(id, target);
  }

  function hasOverride(id: string) {
    const current = permissions();
    return current ? hasSkillRule(current.project.projectRules, id) : false;
  }

  function skillNote(id: string) {
    if (scope() !== 'global' || !permissions()) return '';
    const project = savedValue(id, 'project');
    if (project === savedValue(id, 'global')) return '';
    return project ? 'On in this project' : 'Off in this project';
  }

  function selectScope(next: SkillScope) {
    setScope(next);
    setKeptVisible(new Set<string>());
  }

  function changeHideDisabled(hidden: boolean) {
    setHideDisabled(hidden);
    setKeptVisible(new Set<string>());
    writeStored(STORAGE_KEYS.skillSettingsHideDisabled, hidden ? true : null);
  }

  function changeSkill(id: string, target: SkillScope, input: HTMLInputElement) {
    const enabled = input.checked;
    input.checked = isChecked(id, target);
    if (hideDisabled() && !enabled) setKeptVisible((ids) => new Set(ids).add(id));
    void saveSkill(id, target, enabled);
  }

  function openSkill(skill: SkillSummary) {
    if (!skill.path) return;
    if (!postMessage({ type: 'vscode/open', payload: { path: skill.path, kind: 'file' } }))
      setError(`Could not open ${skill.path}.`);
  }

  async function deleteSkill(skill: SkillSummary) {
    if (!canEdit() || !skill.path) return;
    const current = generation;
    setSaving(true);
    setError('');
    try {
      const deleted = await client.skill.delete(skill.id);
      if (disposed || current !== generation || !deleted) return;
      setSkills((items) => items?.filter((item) => item.id !== skill.id) ?? null);
      list.change(skill.id, false);
    } catch (cause) {
      if (!disposed && current === generation)
        setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (!disposed && current === generation) setSaving(false);
    }
  }

  function moveTab(event: KeyboardEvent) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const next = INTEGRATION_SCOPES.find((item) => item.scope !== scope());
    if (!next) return;
    selectScope(next.scope);
    tabList?.querySelector<HTMLButtonElement>(`#skill-settings-tab-${next.scope}`)?.focus();
  }

  async function readPermissions(): Promise<SkillPermissions> {
    const [project, global] = await Promise.all([
      client.varro.openCodePermissionConfig(),
      client.varro.openCodeGlobalPermissionConfig(),
    ]);
    return { project, global };
  }

  async function load() {
    const current = ++generation;
    setLoading(true);
    setSaving(false);
    setPending(null);
    setError('');
    const [skillResult, permissionResult] = await Promise.allSettled([
      client.skill.list(),
      readPermissions(),
    ]);
    if (disposed || current !== generation) return;
    if (skillResult.status === 'fulfilled') setSkills(skillResult.value);
    setPermissions(permissionResult.status === 'fulfilled' ? permissionResult.value : null);
    const failures = [skillResult, permissionResult].flatMap((result) =>
      result.status === 'rejected'
        ? [result.reason instanceof Error ? result.reason.message : String(result.reason)]
        : []
    );
    setConfigUnavailable(failures.includes(CONFIG_FILES_UNAVAILABLE_MESSAGE));
    setError(failures.find((message) => message !== CONFIG_FILES_UNAVAILABLE_MESSAGE) ?? '');
    setLoading(false);
  }

  async function saveSkill(id: string, target: SkillScope, enabled: boolean | null) {
    const current = permissions();
    if (!current || !canEdit()) return;
    const request = generation;
    setSaving(true);
    setError('');
    if (enabled !== null) setPending({ id, scope: target, enabled });
    try {
      if (target === 'global') {
        const rules = setSkillRule(current.global.rules, id, enabled, (next: PermissionRule[]) =>
          globalChain(current, next)
        );
        await client.varro.saveOpenCodeGlobalPermissionConfig(rules);
      } else {
        const rules = setSkillRule(current.project.projectRules, id, enabled, (next) =>
          projectChain(current, next)
        );
        await client.varro.saveOpenCodePermissionConfig(rules);
      }
      const next = await readPermissions();
      if (disposed || request !== generation) return;
      setPermissions(next);
    } catch (cause) {
      if (disposed || request !== generation) return;
      const message = cause instanceof Error ? cause.message : String(cause);
      if (message === CONFIG_FILES_UNAVAILABLE_MESSAGE) {
        setConfigUnavailable(true);
        setPermissions(null);
      } else {
        setError(message);
      }
    } finally {
      if (!disposed && request === generation) {
        setPending(null);
        setSaving(false);
      }
    }
  }

  createEffect(
    () => state.editorContext.workspacePath,
    (workspacePath, previous) => {
      // Project rules belong to the workspace that loaded them.
      if (previous !== undefined && previous !== workspacePath) {
        setPermissions(null);
        setSkills(null);
      }
      void load();
    }
  );
  // The notice has no Retry, and Varro may own the server it reconnects to.
  createEffect(
    () => {
      const status = state.serverStatus;
      return status.state === 'running' ? `${status.apiVersion}:${status.url}` : '';
    },
    (connected) => {
      if (connected && untrack(configUnavailable)) void load();
    },
    { defer: true }
  );
  onCleanup(() => {
    disposed = true;
    generation += 1;
  });

  return (
    <section class="mcp-settings-panel skill-settings-panel" aria-label="Skill settings">
      <IntegrationSettingsHeader
        title="Skill settings"
        activity={activity()}
        showAdd={!!skills()}
        saving={saving()}
        onAdd={() => setAdding(true)}
        onBack={() => setShowSkillSettings(false)}
      />
      <div class="mcp-settings-body">
        <div class="mcp-settings-content">
          <p class="mcp-settings-description">
            Agents can use checked skills. Unchecking a skill adds a deny rule in OpenCode.
          </p>
          <Show when={configUnavailable()}>
            <ServerManagedNotice title="Skill settings are managed on the server" />
          </Show>
          <Show when={error()}>
            <Notice
              tone="error"
              action={
                <Show when={!loading() && (!skills() || (!permissions() && !configUnavailable()))}>
                  <button type="button" onClick={() => void load()}>
                    Retry
                  </button>
                </Show>
              }
            >
              {error()}
            </Notice>
          </Show>
          <Show when={loading() && !skills()}>
            <div class="chat-messages-loading" role="status" aria-label="Loading skills">
              <span class="chat-messages-loading-dot" />
              <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.3s' }} />
              <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.6s' }} />
            </div>
          </Show>
          <Show when={skills()}>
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
                    id={`skill-settings-tab-${item.scope}`}
                    aria-selected={ariaBoolean(scope() === item.scope)}
                    aria-controls="skill-settings-tabpanel"
                    tabindex={scope() === item.scope ? 0 : -1}
                    disabled={saving()}
                    onClick={() => selectScope(item.scope)}
                  >
                    {item.label}
                  </button>
                )}
              </For>
            </div>
            <div
              id="skill-settings-tabpanel"
              class="mcp-settings-tabpanel"
              role="tabpanel"
              aria-labelledby={`skill-settings-tab-${scope()}`}
            >
              <p class="mcp-settings-note">{currentScope()?.description}</p>
              <Show when={adding()}>
                <AddIntegrationDialog
                  id="skill-settings-add-dialog"
                  icon={puzzleIcon}
                  title="Add skill"
                  scope={scope()}
                  onClose={() => setAdding(false)}
                >
                  <SetupPromptForm
                    guide={{ kind: 'skill', scope: scope() }}
                    disabled={saving()}
                    onCancel={() => setAdding(false)}
                  />
                </AddIntegrationDialog>
              </Show>
              <Show when={sortedSkills().length > 0}>
                <div class="mcp-settings-toolbar">
                  <SettingsListSearch value={query()} label="Search skills" onInput={setQuery} />
                  <div class="mcp-settings-filters">
                    <label class="mcp-settings-server-toggle mcp-settings-filter">
                      <input
                        type="checkbox"
                        checked={hideDisabled()}
                        disabled={!permissions()}
                        onChange={(event) => changeHideDisabled(event.currentTarget.checked)}
                      />
                      <span>Hide disabled ({disabledCount()})</span>
                    </label>
                    <list.ShowHiddenFilter />
                  </div>
                </div>
              </Show>
              <Show
                when={visibleSkills().length > 0}
                fallback={
                  <p class="mcp-settings-empty">
                    {sortedSkills().length === 0
                      ? 'No skills found.'
                      : list.emptyMessage('skills', shownSkills().length, query())}
                  </p>
                }
              >
                <div class="mcp-settings-servers" aria-busy={ariaBoolean(saving() || loading())}>
                  <For each={visibleSkills()}>
                    {(skill) => (
                      <IntegrationSettingsRow
                        name={skill.id}
                        hidden={list.isHidden(skill.id)}
                        unavailable={unavailableReason(skill)}
                        canDelete={canEdit()}
                        deleteLabel="Delete skill"
                        onShowDefinition={() => openSkill(skill)}
                        onToggleHidden={() => list.change(skill.id, !list.isHidden(skill.id))}
                        onDelete={() => void deleteSkill(skill)}
                      >
                        <label
                          class="mcp-settings-server-toggle"
                          title={skill.mcpServer ? skill.id : undefined}
                        >
                          <input
                            type="checkbox"
                            checked={isChecked(skill.id, scope())}
                            disabled={!canEdit()}
                            onChange={(event) =>
                              changeSkill(skill.id, scope(), event.currentTarget)
                            }
                          />
                          <span>{skillLabel(skill)}</span>
                          <Show when={skill.mcpServer}>
                            <span class="skill-settings-source">{mcpBadge(skill)}</span>
                          </Show>
                        </label>
                        <Show when={scope() === 'project' && hasOverride(skill.id)}>
                          <button
                            type="button"
                            class="mcp-settings-reset"
                            aria-label={`Use global setting for ${skill.id}`}
                            disabled={!canEdit()}
                            onClick={() => void saveSkill(skill.id, 'project', null)}
                          >
                            Use global
                          </button>
                        </Show>
                        <Show when={skill.description}>
                          <p
                            class="mcp-settings-server-detail mcp-settings-note skill-settings-description"
                            title={skill.description}
                          >
                            {skill.description}
                          </p>
                        </Show>
                        <Show when={skillNote(skill.id)}>
                          <p class="mcp-settings-server-detail mcp-settings-note">
                            {skillNote(skill.id)}
                          </p>
                        </Show>
                      </IntegrationSettingsRow>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </Show>
        </div>
      </div>
    </section>
  );
}
