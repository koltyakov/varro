import { flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import type {
  OpenCodeGlobalPermissionConfig,
  OpenCodePermissionConfig,
  PermissionRule,
} from '../../shared/opencode-types';
import { CONFIG_FILES_UNAVAILABLE_MESSAGE } from '../../shared/protocol';
import type { WebviewMessage } from '../../shared/protocol';
import type { SessionSetupGuide } from '../../shared/session-setup';
import type { SkillSummary } from '../lib/client';
import {
  resetDefaultAppState,
  setHiddenSkills,
  setShowSkillSettings,
  setState,
  showSkillSettings,
  state,
} from '../lib/state';
import { SkillSettingsPanel } from './SkillSettingsPanel';

const mocks = vi.hoisted(() => ({
  list: vi.fn<() => Promise<SkillSummary[]>>(),
  deleteSkill: vi.fn<(id: string) => Promise<boolean>>(),
  projectConfig: vi.fn<() => Promise<OpenCodePermissionConfig>>(),
  globalConfig: vi.fn<() => Promise<OpenCodeGlobalPermissionConfig>>(),
  saveProject: vi.fn<(rules: PermissionRule[]) => Promise<OpenCodePermissionConfig>>(),
  saveGlobal: vi.fn<(rules: PermissionRule[]) => Promise<OpenCodeGlobalPermissionConfig>>(),
  startSetupSession: vi.fn<(guide: SessionSetupGuide, request: string) => Promise<boolean>>(),
  postMessage: vi.fn<(message: WebviewMessage) => boolean>(),
}));

/* oxlint-disable anti-slop/no-module-mocking -- Exercise skill settings against the client and bridge boundaries. */
vi.mock('../lib/client', () => ({
  client: {
    skill: { list: mocks.list, delete: mocks.deleteSkill },
    varro: {
      openCodePermissionConfig: mocks.projectConfig,
      openCodeGlobalPermissionConfig: mocks.globalConfig,
      saveOpenCodePermissionConfig: mocks.saveProject,
      saveOpenCodeGlobalPermissionConfig: mocks.saveGlobal,
    },
  },
}));
vi.mock('../lib/bridge', () => ({ postMessage: mocks.postMessage }));
vi.mock('../lib/session-setup', () => ({ startSetupSession: mocks.startSetupSession }));

const GLOBAL_PATH = '/home/.config/opencode/opencode.json';
let globalRules: PermissionRule[];
let projectRules: PermissionRule[];
let container: HTMLDivElement;
let cleanup: (() => void) | undefined;

async function flush() {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
  flushSolid();
}

function projectConfig(): OpenCodePermissionConfig {
  return {
    targetPath: '/repo/opencode.json',
    projectRules: structuredClone(projectRules),
    inheritedSources: [{ path: GLOBAL_PATH, rules: structuredClone(globalRules), scope: 'global' }],
    effectiveRules: [],
  };
}

function openTab(label: 'This project' | 'Global') {
  const tab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
    (element) => element.textContent === label
  );
  if (!tab) throw new Error(`Missing ${label} tab`);
  tab.click();
  flushSolid();
}

function row(id: string) {
  const element = [...container.querySelectorAll<HTMLElement>('.mcp-settings-server')].find(
    (candidate) => candidate.querySelector('label span')?.textContent === id
  );
  if (!element) throw new Error(`Missing row for ${id}`);
  return element;
}

function checkbox(id: string) {
  return row(id).querySelector<HTMLInputElement>('input[type="checkbox"]')!;
}

function button(id: string, label: string) {
  return [...row(id).querySelectorAll<HTMLButtonElement>('button')].find(
    (element) => element.textContent === label
  );
}

async function renderPanel() {
  cleanup = render(() => SkillSettingsPanel(), container);
  flushSolid();
  await flush();
}

function hideDisabledToggle() {
  const label = [...container.querySelectorAll<HTMLLabelElement>('.mcp-settings-filter')][0];
  if (!label) throw new Error('Missing Hide disabled toggle');
  return label;
}

function listedSkills() {
  return [...container.querySelectorAll('.mcp-settings-server label span')].map(
    (element) => element.textContent
  );
}

function openMenu(id: string, label = id) {
  row(label).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
  flushSolid();
  expect(document.querySelector('[role="menu"]')?.getAttribute('aria-label')).toBe(
    `Actions for ${id}`
  );
}

function menuItem(label: string) {
  const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (element) => element.textContent === label
  );
  if (!item) throw new Error(`Missing menu item ${label}`);
  return item;
}

function revealHidden() {
  container.querySelectorAll<HTMLInputElement>('.mcp-settings-filter input')[1]!.click();
  flushSolid();
}

beforeEach(() => {
  localStorage.clear();
  flushSolid();
  resetDefaultAppState();
  flushSolid();
  setShowSkillSettings(true);
  setState(storePath('editorContext', 'workspacePath', '/repo'));
  flushSolid();
  globalRules = [rule('skill', 'legacy', 'deny')];
  projectRules = [];
  mocks.list.mockReset().mockResolvedValue([
    { id: 'review', name: 'review', description: 'Review code', path: '/skills/review/SKILL.md' },
    { id: 'legacy', name: 'legacy', description: '' },
  ]);
  mocks.deleteSkill.mockReset().mockResolvedValue(false);
  mocks.projectConfig.mockReset().mockImplementation(async () => projectConfig());
  mocks.globalConfig.mockReset().mockImplementation(async () => ({
    targetPath: GLOBAL_PATH,
    rules: structuredClone(globalRules),
    supportsPatterns: false,
  }));
  mocks.saveProject.mockReset().mockImplementation(async (rules) => {
    projectRules = rules;
    return projectConfig();
  });
  mocks.saveGlobal.mockReset().mockImplementation(async (rules) => {
    globalRules = rules;
    return { targetPath: GLOBAL_PATH, rules, supportsPatterns: false };
  });
  mocks.startSetupSession.mockReset().mockResolvedValue(true);
  mocks.postMessage.mockReset().mockReturnValue(true);
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  flushSolid();
  container.remove();
  resetDefaultAppState();
  flushSolid();
});

function rule(permission: string, pattern: string, action: PermissionRule['action']) {
  return { permission, pattern, action };
}

describe('SkillSettingsPanel', () => {
  it('opens with the context menu key, restores focus on Escape, and opens SKILL.md', async () => {
    await renderPanel();
    expect(button('review', 'Open')).toBeUndefined();
    const input = checkbox('review');
    input.focus();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true }));
    flushSolid();
    expect(document.activeElement).toBe(menuItem('Show definition'));
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.activeElement!.dispatchEvent(escape);
    flushSolid();
    expect(escape.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(showSkillSettings()).toBe(true);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    openMenu('review');
    menuItem('Show definition').click();
    flushSolid();
    expect(mocks.postMessage).toHaveBeenCalledWith({
      type: 'vscode/open',
      payload: { path: '/skills/review/SKILL.md', kind: 'file' },
    });
  });

  it('disables file actions without a path and dismisses on scroll and outside pointerdown', async () => {
    await renderPanel();
    openMenu('legacy');
    expect(menuItem('Show definition').disabled).toBe(true);
    expect(menuItem('Delete skill').disabled).toBe(true);
    expect(menuItem('Delete skill').title).toContain('no local SKILL.md');
    expect(document.activeElement).toBe(menuItem('Hide from list'));
    container.querySelector('.mcp-settings-body')!.dispatchEvent(new Event('scroll'));
    flushSolid();
    expect(document.querySelector('[role="menu"]')).toBeNull();
    openMenu('review');
    container.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    flushSolid();
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it('restores hidden skills without changing permission rules, and reveals an empty list', async () => {
    localStorage.setItem('varro.skillSettingsHidden', '{"review":true}');
    resetDefaultAppState();
    flushSolid();
    await renderPanel();
    expect(listedSkills()).toEqual(['legacy', 'review']);
    for (const id of ['legacy', 'review']) {
      openMenu(id);
      menuItem('Hide from list').click();
      flushSolid();
    }
    expect(localStorage.getItem('varro.skillSettingsHidden')).toBe('["legacy","review"]');
    expect(mocks.saveGlobal).not.toHaveBeenCalled();
    expect(mocks.saveProject).not.toHaveBeenCalled();
    expect(state.hiddenSkills).toEqual(['legacy', 'review']);
    cleanup!();
    flushSolid();
    resetDefaultAppState();
    flushSolid();
    await renderPanel();
    expect(listedSkills()).toEqual([]);
    expect(container.textContent).toContain('Show hidden (2)');
    expect(container.querySelector('.mcp-settings-empty')?.textContent).toContain(
      'Select Show hidden'
    );
    expect(hideDisabledToggle().textContent).toBe('Hide disabled (0)');
    revealHidden();
    expect(row('review').classList).toContain('is-hidden');
    expect(checkbox('review').checked).toBe(true);
    expect(hideDisabledToggle().textContent).toBe('Hide disabled (1)');
    openMenu('review');
    menuItem('Show in list').click();
    flushSolid();
    expect(localStorage.getItem('varro.skillSettingsHidden')).toBe('["legacy"]');
    expect(state.hiddenSkills).toEqual(['legacy']);
    expect(row('review').classList).not.toContain('is-hidden');
    revealHidden();
    expect(listedSkills()).toEqual(['review']);
  });

  it('keeps cancelled or failed deletions and removes the hidden skill only after confirmation', async () => {
    setHiddenSkills(['review']);
    await renderPanel();
    revealHidden();
    openMenu('review');
    menuItem('Delete skill').click();
    await flush();
    expect(mocks.deleteSkill).toHaveBeenCalledWith('review');
    expect(listedSkills()).toEqual(['legacy', 'review']);
    expect(localStorage.getItem('varro.skillSettingsHidden')).toBe('["review"]');
    mocks.deleteSkill.mockRejectedValueOnce(new Error('Trash is unavailable'));
    openMenu('review');
    menuItem('Delete skill').click();
    await flush();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Trash is unavailable');
    mocks.deleteSkill.mockResolvedValue(true);
    openMenu('review');
    menuItem('Delete skill').click();
    await flush();
    expect(listedSkills()).toEqual(['legacy']);
    expect(localStorage.getItem('varro.skillSettingsHidden')).toBeNull();
    expect(container.textContent).not.toContain('Show hidden');
  });

  it('locks deletion while saving and ignores confirmation after the workspace changes', async () => {
    let confirm!: (result: boolean) => void;
    mocks.deleteSkill.mockImplementation(
      () =>
        new Promise((resolve) => {
          confirm = resolve;
        })
    );
    await renderPanel();
    openMenu('review');
    menuItem('Delete skill').click();
    flushSolid();
    openMenu('review');
    expect(menuItem('Delete skill').disabled).toBe(true);
    expect(menuItem('Show definition').disabled).toBe(false);
    setState(storePath('editorContext', 'workspacePath', '/other'));
    flushSolid();
    await flush();
    confirm(true);
    await flush();
    expect(listedSkills()).toEqual(['legacy', 'review']);
  });

  it('lists skills sorted by ID with their effective global state', async () => {
    await renderPanel();

    const names = [...container.querySelectorAll('.mcp-settings-server label span')].map(
      (element) => element.textContent
    );
    expect(names).toEqual(['legacy', 'review']);
    expect(checkbox('legacy').checked).toBe(false);
    expect(checkbox('review').checked).toBe(true);
    expect(row('review').textContent).toContain('Review code');
  });

  it('labels MCP skills with their server and keeps the full ID for rules and actions', async () => {
    mocks.list.mockResolvedValue([
      { id: 'team:deploy', name: 'deploy', description: '', mcpServer: 'team' },
      { id: 'control:control', name: 'control', description: '', mcpServer: 'control' },
      { id: 'review', name: 'Review', description: '', path: '/skills/review/SKILL.md' },
      { id: 'control', name: 'control', description: '', path: '/skills/control/SKILL.md' },
    ]);
    await renderPanel();

    const labels = [...container.querySelectorAll('.mcp-settings-server label')];
    expect(
      labels.map((label) =>
        [...label.querySelectorAll('span')].map((element) => element.textContent)
      )
    ).toEqual([['control'], ['control', 'MCP'], ['deploy', 'MCP: team'], ['review']]);
    expect(labels.map((label) => label.getAttribute('title'))).toEqual([
      null,
      'control:control',
      'team:deploy',
      null,
    ]);

    openMenu('team:deploy', 'deploy');
    expect(menuItem('Delete skill').title).toBe(
      'The team MCP server provides this skill, so it has no local SKILL.md file.'
    );
    labels[1]!.querySelector('input')!.click();
    await flush();
    expect(mocks.saveGlobal).toHaveBeenCalledWith([
      rule('skill', 'legacy', 'deny'),
      rule('skill', 'control:control', 'deny'),
    ]);
  });

  it('filters skills by ID or description', async () => {
    await renderPanel();

    const search = container.querySelector<HTMLInputElement>('[aria-label="Search skills"]')!;
    search.value = 'CODE';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    flushSolid();
    expect(listedSkills()).toEqual(['review']);
    search.value = 'missing';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    flushSolid();
    expect(container.textContent).toContain('No skills match "missing".');
  });

  it('starts a guided setup chat for the selected scope from Add', async () => {
    await renderPanel();

    expect(container.textContent).not.toContain('Open OpenCode config');
    openTab('This project');
    const add = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (element) => element.textContent === 'Add'
    )!;
    expect(add.getAttribute('aria-haspopup')).toBe('dialog');
    add.click();
    flushSolid();
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.textContent).toContain('Add skill');
    expect(dialog.textContent).toContain('Scope: This project');
    const prompt = dialog.querySelector<HTMLTextAreaElement>('textarea.mcp-settings-prompt')!;
    prompt.value = 'Release notes writer';
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
    flushSolid();
    prompt.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true })
    );
    await flush();
    expect(mocks.startSetupSession).toHaveBeenCalledWith(
      { kind: 'skill', scope: 'project' },
      'Release notes writer'
    );
  });

  it('denies a skill globally', async () => {
    await renderPanel();

    checkbox('review').click();
    await flush();

    expect(mocks.saveGlobal).toHaveBeenCalledWith([
      rule('skill', 'legacy', 'deny'),
      rule('skill', 'review', 'deny'),
    ]);
    expect(checkbox('review').checked).toBe(false);
  });

  it('overrides a global deny in this project and resets it', async () => {
    await renderPanel();
    openTab('This project');
    expect(checkbox('legacy').checked).toBe(false);

    checkbox('legacy').click();
    await flush();

    expect(mocks.saveProject).toHaveBeenLastCalledWith([rule('skill', 'legacy', 'allow')]);
    expect(checkbox('legacy').checked).toBe(true);
    openTab('Global');
    expect(row('legacy').textContent).toContain('On in this project');
    openTab('This project');

    button('legacy', 'Use global')!.click();
    await flush();

    expect(mocks.saveProject).toHaveBeenLastCalledWith([]);
    expect(checkbox('legacy').checked).toBe(false);
    expect(button('legacy', 'Use global')).toBeUndefined();
  });

  it('hides disabled skills but keeps one just turned off until the view changes', async () => {
    await renderPanel();
    expect(hideDisabledToggle().textContent).toBe('Hide disabled (1)');

    hideDisabledToggle().querySelector('input')!.click();
    flushSolid();
    expect(listedSkills()).toEqual(['review']);
    expect(localStorage.getItem('varro.skillSettingsHideDisabled')).toBe('true');

    checkbox('review').click();
    await flush();
    expect(mocks.saveGlobal).toHaveBeenCalledOnce();
    expect(listedSkills()).toEqual(['review']);
    expect(checkbox('review').checked).toBe(false);
    expect(hideDisabledToggle().textContent).toBe('Hide disabled (2)');

    openTab('This project');
    expect(listedSkills()).toEqual([]);
    expect(container.querySelector('.mcp-settings-empty')?.textContent).toContain(
      'All skills are disabled here'
    );

    hideDisabledToggle().querySelector('input')!.click();
    flushSolid();
    expect(listedSkills()).toEqual(['legacy', 'review']);
    expect(localStorage.getItem('varro.skillSettingsHideDisabled')).toBeNull();
  });

  it('restores the saved Hide disabled choice', async () => {
    localStorage.setItem('varro.skillSettingsHideDisabled', 'true');
    await renderPanel();

    expect(hideDisabledToggle().querySelector('input')!.checked).toBe(true);
    expect(listedSkills()).toEqual(['review']);
  });

  it('shows skills read-only when permission config cannot load', async () => {
    mocks.projectConfig.mockRejectedValueOnce(new Error('Config read failed'));
    await renderPanel();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Config read failed');
    expect(checkbox('review').disabled).toBe(true);

    const retry = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (element) => element.textContent === 'Retry'
    );
    retry!.click();
    await flush();

    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(checkbox('review').disabled).toBe(false);
  });

  describe('when Varro is only attached to the server', () => {
    const NOTICE_TITLE = 'Skill settings are managed on the server';
    const notice = () => container.querySelector('.notice[role="note"]');
    const alert = () => container.querySelector('[role="alert"]');
    const retry = () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')].find(
        (element) => element.textContent === 'Retry'
      );

    function failConfig(message: string) {
      mocks.projectConfig.mockRejectedValue(new Error(message));
      mocks.globalConfig.mockRejectedValue(new Error(message));
    }

    function allowConfig() {
      mocks.projectConfig.mockImplementation(async () => projectConfig());
      mocks.globalConfig.mockImplementation(async () => ({
        targetPath: GLOBAL_PATH,
        rules: structuredClone(globalRules),
        supportsPatterns: false,
      }));
    }

    it('explains the limit without an error or Retry and lists skills read-only', async () => {
      failConfig(CONFIG_FILES_UNAVAILABLE_MESSAGE);
      await renderPanel();

      expect(notice()?.textContent).toContain(NOTICE_TITLE);
      expect(container.textContent).not.toContain(CONFIG_FILES_UNAVAILABLE_MESSAGE);
      expect(alert()).toBeNull();
      expect(retry()).toBeUndefined();
      expect(listedSkills()).toEqual(['legacy', 'review']);
      expect(checkbox('review').disabled).toBe(true);
    });

    it('keeps other failures as errors that can be retried', async () => {
      failConfig('/repo/opencode.json contains invalid JSON');
      await renderPanel();

      expect(notice()).toBeNull();
      expect(alert()?.textContent).toContain('contains invalid JSON');
      expect(retry()).toBeDefined();
    });

    it('still reports a skill list that failed, and Retry recovers only the list', async () => {
      failConfig(CONFIG_FILES_UNAVAILABLE_MESSAGE);
      mocks.list.mockRejectedValueOnce(new Error('Skill list failed'));
      await renderPanel();

      expect(notice()?.textContent).toContain(NOTICE_TITLE);
      expect(alert()?.textContent).toContain('Skill list failed');
      retry()!.click();
      await flush();

      expect(alert()).toBeNull();
      expect(notice()).not.toBeNull();
      expect(listedSkills()).toEqual(['legacy', 'review']);
    });

    it('does not offer Retry for an unrelated error', async () => {
      failConfig(CONFIG_FILES_UNAVAILABLE_MESSAGE);
      mocks.postMessage.mockReturnValue(false);
      await renderPanel();
      openMenu('review');
      menuItem('Show definition').click();
      flushSolid();

      expect(alert()?.textContent).toContain('Could not open /skills/review/SKILL.md');
      expect(retry()).toBeUndefined();
    });

    it('switches to the notice when a save finds the config out of reach', async () => {
      await renderPanel();
      mocks.saveGlobal.mockRejectedValueOnce(new Error(CONFIG_FILES_UNAVAILABLE_MESSAGE));
      checkbox('review').click();
      await flush();

      expect(notice()?.textContent).toContain(NOTICE_TITLE);
      expect(alert()).toBeNull();
      expect(checkbox('review').disabled).toBe(true);
    });

    it('reads the settings again when the server reconnects', async () => {
      const connect = (port: number) => {
        const url = `http://127.0.0.1:${port}`;
        setState(storePath('serverStatus', { state: 'running', apiVersion: 2, url }));
      };
      connect(4096);
      failConfig(CONFIG_FILES_UNAVAILABLE_MESSAGE);
      await renderPanel();
      expect(notice()).not.toBeNull();

      allowConfig();
      connect(4097);
      await flush();
      expect(notice()).toBeNull();
      expect(checkbox('review').disabled).toBe(false);

      // Settings that loaded do not depend on the connection.
      mocks.projectConfig.mockClear();
      connect(4098);
      await flush();
      expect(mocks.projectConfig).not.toHaveBeenCalled();
    });
  });

  it('closes from the back button', async () => {
    await renderPanel();

    container.querySelector<HTMLButtonElement>('[aria-label="Back"]')!.click();
    flushSolid();

    expect(showSkillSettings()).toBe(false);
  });
});
