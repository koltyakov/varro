import { flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import type { McpDefaults } from '../../shared/protocol';
import type { SessionSetupGuide } from '../../shared/session-setup';
import {
  getSelectedMcpsForSession,
  resetDefaultAppState,
  setHiddenMcps,
  setMcpDefaults,
  setMcpStatus,
  setShowMcpSettings,
  setState,
  showMcpSettings,
  state,
} from '../lib/state';
import { McpSettingsPanel } from './McpSettingsPanel';

const mocks = vi.hoisted(() => ({
  defaults: vi.fn<() => Promise<McpDefaults>>(),
  openConfig: vi.fn<(scope: 'global' | 'project', name: string) => Promise<void>>(),
  deleteConfig: vi.fn<(scope: 'global' | 'project', name: string) => Promise<McpDefaults | null>>(),
  setDefault:
    vi.fn<
      (name: string, scope: 'global' | 'project', enabled: boolean | null) => Promise<McpDefaults>
    >(),
  startSetupSession: vi.fn<(guide: SessionSetupGuide, request: string) => Promise<boolean>>(),
  addConfig:
    vi.fn<(scope: 'global' | 'project', json: string, name?: string) => Promise<McpDefaults>>(),
  refreshSessionMcps: vi.fn<(sessionId?: string | null) => Promise<void>>(),
}));

/* oxlint-disable anti-slop/no-module-mocking -- Exercise settings against the client and connection reconciliation boundaries. */
vi.mock('../lib/client', () => ({
  client: {
    mcp: {
      defaults: mocks.defaults,
      openConfig: mocks.openConfig,
      deleteConfig: mocks.deleteConfig,
      setDefault: mocks.setDefault,
      addConfig: mocks.addConfig,
    },
  },
}));
vi.mock('../hooks/useOpenCode', () => ({ refreshSessionMcps: mocks.refreshSessionMcps }));
vi.mock('../lib/session-setup', () => ({ startSetupSession: mocks.startSetupSession }));

const defaults: McpDefaults = {
  global: { rare: false, docs: true },
  project: { rare: true },
  effective: { rare: true, docs: true },
  editable: true,
};

let container: HTMLDivElement;
let cleanup: (() => void) | undefined;

async function flush() {
  for (let index = 0; index < 4; index += 1) await Promise.resolve();
}

function openTab(label: 'This project' | 'Global') {
  const tab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
    (element) => element.textContent === label
  );
  if (!tab) throw new Error(`Missing ${label} tab`);
  tab.click();
}

function serverRow(name: string) {
  const row = [...container.querySelectorAll<HTMLElement>('.mcp-settings-server')].find(
    (element) => element.querySelector('label span')?.textContent === name
  );
  if (!row) throw new Error(`Missing row for ${name}`);
  return row;
}

function checkbox(name: string) {
  return serverRow(name).querySelector<HTMLInputElement>('input[type="checkbox"]')!;
}

function toggle(name: string) {
  checkbox(name).click();
}

function useGlobalButton(name: string) {
  return serverRow(name).querySelector<HTMLButtonElement>('.mcp-settings-reset');
}

beforeEach(() => {
  localStorage.clear();
  flushSolid();
  resetDefaultAppState();
  flushSolid();
  setShowMcpSettings(true);
  flushSolid();
  setState(storePath('editorContext', 'workspacePath', '/repo'));
  flushSolid();
  setState(storePath('activeSessionId', 'current'));
  flushSolid();
  mocks.defaults.mockReset().mockImplementation(async () => structuredClone(defaults));
  mocks.openConfig.mockReset().mockResolvedValue(undefined);
  mocks.deleteConfig.mockReset().mockResolvedValue(null);
  mocks.setDefault.mockReset();
  mocks.startSetupSession.mockReset().mockResolvedValue(true);
  mocks.addConfig.mockReset();
  mocks.refreshSessionMcps.mockReset().mockResolvedValue(undefined);
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  cleanup?.();
  flushSolid();
  cleanup = undefined;
  container.remove();
  flushSolid();
  localStorage.clear();
  flushSolid();
  resetDefaultAppState();
  flushSolid();
});

describe('McpSettingsPanel', () => {
  it('omits the built-in bridge in both scopes while showing a configured vscode server', async () => {
    setMcpStatus({ vscode: { status: 'connected', editorBridge: true } });
    flushSolid();
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    expect(checkbox('docs').checked).toBe(true);
    expect(container.textContent).not.toContain('vscode');
    openTab('This project');
    flushSolid();
    expect(container.textContent).not.toContain('vscode');
    setMcpStatus({
      vscode: { status: 'disabled' },
      'varro-vscode': { status: 'connected', editorBridge: true },
    });
    flushSolid();
    expect(checkbox('vscode').checked).toBe(false);
    expect(container.textContent).not.toContain('varro-vscode');
  });
  it('shows a prettified Browser Bridge example without prefilling the import', async () => {
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    expect(document.querySelector('textarea')).toBeNull();
    openJsonForm();
    const textarea = document.querySelector('textarea')!;
    expect(textarea.value).toBe('');
    expect(textarea.placeholder).toContain('\n  "browser-bridge": {\n');
    expect(JSON.parse(textarea.placeholder)).toEqual({
      'browser-bridge': { type: 'local', command: ['bbx', 'mcp', 'serve'] },
    });
    expect(textarea.placeholder).not.toContain('atlassian');
  });

  function button(label: string) {
    // The add dialog renders in a portal outside the panel container.
    const element = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (item) => item.textContent === label
    );
    if (!element) throw new Error(`Missing button ${label}`);
    return element;
  }

  function dialog() {
    return document.querySelector<HTMLElement>('[role="dialog"]');
  }

  function openJsonForm() {
    if (!dialog()) button('Add').click();
    flushSolid();
    button('Paste JSON').click();
    flushSolid();
  }

  function pasteJson(json: string) {
    if (!document.querySelector('.mcp-settings-import textarea:not(.mcp-settings-prompt)'))
      openJsonForm();
    const textarea = document.querySelector('textarea')!;
    textarea.value = json;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }

  it('starts a guided setup chat for the selected scope from Add', async () => {
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    expect(container.textContent).not.toContain('Open OpenCode config');
    openTab('This project');
    flushSolid();
    const add = button('Add');
    expect(add.getAttribute('aria-haspopup')).toBe('dialog');
    add.click();
    flushSolid();
    await flush();
    expect(dialog()?.getAttribute('aria-modal')).toBe('true');
    expect(container.contains(dialog())).toBe(false);
    expect(dialog()?.textContent).toContain('Add MCP server');
    expect(dialog()?.textContent).toContain('Scope: This project');
    expect(button('Describe').getAttribute('aria-pressed')).toBe('true');
    const prompt = document.querySelector<HTMLTextAreaElement>('textarea.mcp-settings-prompt')!;
    expect(document.activeElement).toBe(prompt);
    prompt.value = 'GitHub MCP server';
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
    flushSolid();
    button('Start setup chat').click();
    flushSolid();
    await flush();
    expect(mocks.startSetupSession).toHaveBeenCalledWith(
      { kind: 'mcp', scope: 'project' },
      'GitHub MCP server'
    );
  });

  it('closes the add dialog with Escape or Close without leaving the settings screen', async () => {
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    button('Add').click();
    flushSolid();
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.querySelector('textarea')!.dispatchEvent(event);
    flushSolid();
    expect(event.defaultPrevented).toBe(true);
    expect(dialog()).toBeNull();
    expect(showMcpSettings()).toBe(true);
    button('Add').click();
    flushSolid();
    document.querySelector<HTMLButtonElement>('[role="dialog"] [aria-label="Close"]')!.click();
    flushSolid();
    expect(dialog()).toBeNull();
  });

  function listedServers() {
    return [...container.querySelectorAll('.mcp-settings-server label span')].map(
      (element) => element.textContent
    );
  }

  function hideDisabledToggle() {
    const label = container.querySelector<HTMLLabelElement>('.mcp-settings-filter');
    if (!label) throw new Error('Missing Hide disabled toggle');
    return label;
  }

  async function renderPanel() {
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
  }

  function openMenu(name: string) {
    serverRow(name).dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, clientX: 120, clientY: 180 })
    );
    flushSolid();
    expect(document.querySelector('[role="menu"]')?.getAttribute('aria-label')).toBe(
      `Actions for ${name}`
    );
  }

  function press(key: string, shiftKey = false) {
    const event = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true });
    document.activeElement!.dispatchEvent(event);
    flushSolid();
    return event;
  }

  function revealHidden() {
    container.querySelectorAll<HTMLInputElement>('.mcp-settings-filter input')[1]!.click();
    flushSolid();
  }

  it('opens from a row control, moves focus, and handles Escape before the settings screen', async () => {
    await renderPanel();
    const input = checkbox('docs');
    input.focus();
    expect(press('F10', true).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(button('Show definition'));
    press('ArrowUp');
    expect(document.activeElement).toBe(button('Delete MCP server'));
    press('Home');
    press('ArrowDown');
    expect(document.activeElement).toBe(button('Hide from list'));
    press('End');
    expect(document.activeElement).toBe(button('Delete MCP server'));
    expect(press('Escape').defaultPrevented).toBe(true);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(input);
    expect(showMcpSettings()).toBe(true);
    press('ContextMenu');
    press('Tab');
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it('opens a definition in the selected scope and reports errors', async () => {
    mocks.openConfig.mockRejectedValueOnce(new Error('Could not read config'));
    await renderPanel();
    openTab('This project');
    flushSolid();
    openMenu('docs');
    button('Show definition').click();
    await flush();
    flushSolid();
    expect(mocks.openConfig).toHaveBeenCalledWith('project', 'docs');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not read config'
    );
  });

  it('hides without changing defaults, restores the choice, and removes the last hidden filter', async () => {
    localStorage.setItem('varro.mcpSettingsHidden', '{"docs":true}');
    resetDefaultAppState();
    flushSolid();
    await renderPanel();
    expect(listedServers()).toEqual(['docs', 'rare']);
    openMenu('rare');
    button('Hide from list').click();
    flushSolid();
    expect(listedServers()).toEqual(['docs']);
    expect(hideDisabledToggle().textContent).toBe('Hide disabled (0)');
    expect(localStorage.getItem('varro.mcpSettingsHidden')).toBe('["rare"]');
    expect(mocks.setDefault).not.toHaveBeenCalled();
    cleanup!();
    flushSolid();
    resetDefaultAppState();
    flushSolid();
    await renderPanel();
    expect(listedServers()).toEqual(['docs']);
    expect(container.textContent).toContain('Show hidden (1)');
    revealHidden();
    expect(serverRow('rare').classList).toContain('is-hidden');
    expect(hideDisabledToggle().textContent).toBe('Hide disabled (1)');
    openMenu('rare');
    button('Show in list').click();
    flushSolid();
    expect(container.textContent).not.toContain('Show hidden');
    expect(localStorage.getItem('varro.mcpSettingsHidden')).toBeNull();
    openMenu('docs');
    button('Hide from list').click();
    flushSolid();
    hideDisabledToggle().querySelector('input')!.click();
    flushSolid();
    expect(container.querySelector('.mcp-settings-empty')?.textContent).toContain('Show hidden');
  });

  it('handles cancellation, deletes despite stale status, and allows re-adding the server', async () => {
    setMcpStatus({ docs: { status: 'connected' } });
    setState(storePath('sessionStatus', 'current', { type: 'busy' }));
    setHiddenMcps(['docs']);
    await renderPanel();
    revealHidden();
    openMenu('docs');
    button('Delete MCP server').click();
    await flush();
    flushSolid();
    expect(mocks.deleteConfig).toHaveBeenCalledWith('global', 'docs');
    expect(mocks.refreshSessionMcps).not.toHaveBeenCalled();
    expect(localStorage.getItem('varro.mcpSettingsHidden')).toBe('["docs"]');
    mocks.deleteConfig.mockResolvedValue({
      ...defaults,
      global: { rare: false },
      effective: { rare: true },
    });
    openMenu('docs');
    button('Delete MCP server').click();
    await flush();
    flushSolid();
    expect(mocks.refreshSessionMcps).toHaveBeenCalledWith('current');
    expect(listedServers()).toEqual(['rare']);
    expect(localStorage.getItem('varro.mcpSettingsHidden')).toBeNull();
    expect(state.mcpDefaults?.effective).toEqual({ rare: true });
    setMcpDefaults(structuredClone(defaults));
    flushSolid();
    expect(listedServers()).toEqual(['docs', 'rare']);
  });

  it('keeps a hidden server when a definition in another scope survives deletion', async () => {
    setHiddenMcps(['rare']);
    mocks.deleteConfig.mockResolvedValue({ ...defaults, project: {}, effective: defaults.global });
    await renderPanel();
    openTab('This project');
    flushSolid();
    revealHidden();
    openMenu('rare');
    button('Delete MCP server').click();
    await flush();
    flushSolid();
    expect(mocks.deleteConfig).toHaveBeenCalledWith('project', 'rare');
    expect(checkbox('rare').checked).toBe(false);
    expect(localStorage.getItem('varro.mcpSettingsHidden')).toBe('["rare"]');
  });

  it('reports deletion errors and discards confirmations from another workspace', async () => {
    mocks.deleteConfig.mockRejectedValueOnce(new Error('Config has unsaved changes'));
    await renderPanel();
    openMenu('docs');
    button('Delete MCP server').click();
    await flush();
    flushSolid();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('unsaved changes');
    expect(checkbox('docs').disabled).toBe(false);
    let confirm!: (result: McpDefaults) => void;
    mocks.deleteConfig.mockImplementation(
      () =>
        new Promise((resolve) => {
          confirm = resolve;
        })
    );
    openMenu('docs');
    button('Delete MCP server').click();
    flushSolid();
    setState(storePath('editorContext', 'workspacePath', '/other'));
    flushSolid();
    await flush();
    flushSolid();
    confirm({ global: {}, project: {}, effective: {}, editable: true });
    await flush();
    flushSolid();
    expect(listedServers()).toEqual(['docs', 'rare']);
    expect(mocks.refreshSessionMcps).not.toHaveBeenCalled();
  });

  it('disables file actions on status-only rows and discards the menu if its row disappears', async () => {
    setMcpStatus({ transient: { status: 'connected' } });
    await renderPanel();
    openMenu('transient');
    expect(button('Show definition').disabled).toBe(true);
    expect(button('Delete MCP server').title).toContain('no global or project definition');
    const hide = button('Hide from list');
    expect(document.activeElement).toBe(hide);
    setMcpStatus({});
    flushSolid();
    expect(document.querySelector('[role="menu"]')).toBeNull();
    hide.click();
    expect(localStorage.getItem('varro.mcpSettingsHidden')).toBeNull();
  });

  it('hides disabled servers but keeps one just turned off until the view changes', async () => {
    mocks.setDefault.mockResolvedValue({
      global: { rare: false, docs: false },
      project: { rare: true },
      effective: { rare: true, docs: false },
      editable: true,
    });
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    expect(hideDisabledToggle().textContent).toBe('Hide disabled (1)');

    hideDisabledToggle().querySelector('input')!.click();
    flushSolid();
    expect(listedServers()).toEqual(['docs']);
    expect(localStorage.getItem('varro.mcpSettingsHideDisabled')).toBe('true');

    toggle('docs');
    flushSolid();
    await flush();
    flushSolid();
    expect(mocks.setDefault).toHaveBeenCalledWith('docs', 'global', false);
    expect(listedServers()).toEqual(['docs']);
    expect(checkbox('docs').checked).toBe(false);
    expect(hideDisabledToggle().textContent).toBe('Hide disabled (2)');

    openTab('Global');
    flushSolid();
    openTab('This project');
    flushSolid();
    expect(listedServers()).toEqual(['rare']);
    openTab('Global');
    flushSolid();
    expect(listedServers()).toEqual([]);
    expect(container.querySelector('.mcp-settings-empty')?.textContent).toContain(
      'All MCP servers are disabled here'
    );

    hideDisabledToggle().querySelector('input')!.click();
    flushSolid();
    expect(listedServers()).toEqual(['docs', 'rare']);
    expect(localStorage.getItem('varro.mcpSettingsHideDisabled')).toBeNull();
  });

  it('restores the saved Hide disabled choice', async () => {
    localStorage.setItem('varro.mcpSettingsHideDisabled', 'true');
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    expect(hideDisabledToggle().querySelector('input')!.checked).toBe(true);
    expect(listedServers()).toEqual(['docs']);
  });

  it('filters a long server list by search text', async () => {
    mocks.defaults.mockResolvedValue({
      global: { alpha: true, beta: false, gamma: true },
      project: {},
      effective: { alpha: true, beta: false, gamma: true },
      editable: true,
    });
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    const tabpanel = container.querySelector('#mcp-settings-tabpanel')!;
    expect(
      [...tabpanel.childNodes].filter(
        (node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim()
      )
    ).toEqual([]);
    const search = container.querySelector<HTMLInputElement>('[aria-label="Search MCP servers"]')!;
    search.value = 'AM';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    flushSolid();
    expect(
      [...container.querySelectorAll('.mcp-settings-server label span')].map(
        (item) => item.textContent
      )
    ).toEqual(['gamma']);
    search.value = 'zeta';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    flushSolid();
    expect(container.textContent).toContain('No MCP servers match "zeta".');
    container.querySelector<HTMLButtonElement>('[aria-label="Clear search"]')!.click();
    flushSolid();
    expect(container.querySelectorAll('.mcp-settings-server')).toHaveLength(3);
  });

  it('imports detected server nesting into an empty configuration in the selected scope', async () => {
    mocks.defaults.mockResolvedValue({ global: {}, project: {}, effective: {}, editable: true });
    mocks.addConfig.mockResolvedValue({
      global: {},
      project: { docs: true },
      effective: { docs: true },
      editable: true,
    });
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    expect(container.textContent).toContain('No MCP servers configured');
    openTab('This project');
    flushSolid();
    const json = JSON.stringify({ mcp: { servers: { docs: { url: 'https://example.com/mcp' } } } });
    pasteJson(json);
    flushSolid();
    expect(dialog()?.textContent).toContain('Scope: This project');
    expect(dialog()?.textContent).toContain('Detected servers: docs.');
    button('Add MCP servers').click();
    flushSolid();
    await flush();
    flushSolid();
    expect(mocks.addConfig).toHaveBeenCalledWith('project', json, undefined);
    expect(mocks.refreshSessionMcps).toHaveBeenCalledWith('current');
    expect(checkbox('docs').checked).toBe(true);
    expect(document.querySelector('textarea')).toBeNull();
    expect(container.textContent).toContain('Added docs to This project.');
    openJsonForm();
    expect(document.querySelector('textarea')?.value).toBe('');
  });

  it('asks for a name for a bare server and preserves the pasted JSON on failure', async () => {
    mocks.addConfig.mockRejectedValue(new Error('MCP server docs is already configured'));
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    const json = '{"url":"https://example.com/mcp"}';
    pasteJson(json);
    flushSolid();
    expect(button('Add MCP servers').disabled).toBe(true);
    const input = document.querySelector<HTMLInputElement>('.mcp-settings-import input')!;
    input.value = 'docs';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSolid();
    button('Add MCP servers').click();
    flushSolid();
    await flush();
    flushSolid();
    expect(mocks.addConfig).toHaveBeenCalledWith('global', json, 'docs');
    expect(document.querySelector('textarea')?.value).toBe(json);
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain('already configured');
  });

  it('does not submit invalid JSON', async () => {
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    pasteJson('{oops');
    flushSolid();
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain('Invalid MCP JSON');
    expect(button('Add MCP servers').disabled).toBe(true);
    button('Add MCP servers').click();
    flushSolid();
    expect(mocks.addConfig).not.toHaveBeenCalled();
  });

  it('discards a pending import result and pasted JSON when the workspace changes', async () => {
    let completeImport!: (value: McpDefaults) => void;
    mocks.addConfig.mockImplementation(
      () =>
        new Promise((resolve) => {
          completeImport = resolve;
        })
    );
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    pasteJson('{"docs-new":{"url":"https://example.com"}}');
    flushSolid();
    button('Add MCP servers').click();
    flushSolid();
    mocks.defaults.mockResolvedValue({ global: {}, project: {}, effective: {}, editable: true });
    setState(storePath('editorContext', 'workspacePath', '/next'));
    flushSolid();
    await flush();
    flushSolid();
    completeImport({ ...defaults, global: { 'docs-new': true }, effective: { 'docs-new': true } });
    await flush();
    flushSolid();
    expect(state.mcpDefaults?.effective).toEqual({});
    expect(document.querySelector('textarea')).toBeNull();
    openJsonForm();
    expect(document.querySelector('textarea')?.value).toBe('');
    expect(container.textContent).not.toContain('Added docs-new');
    expect(mocks.refreshSessionMcps).not.toHaveBeenCalled();
  });

  it('shows one scope at a time on a separate screen with a back button', async () => {
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    expect(container.querySelector('h1')?.textContent).toBe('MCP settings');
    expect(container.querySelector('.dropdown-menu')).toBeNull();
    expect(container.querySelector('select')).toBeNull();
    expect(container.querySelector('[aria-selected="true"]')?.textContent).toBe('Global');
    expect(checkbox('rare').checked).toBe(false);
    openTab('This project');
    flushSolid();
    expect(container.querySelector('[aria-selected="true"]')?.textContent).toBe('This project');
    expect(checkbox('rare').checked).toBe(true);
    const back = container.querySelector<HTMLButtonElement>('button[aria-label="Back"]')!;
    expect(document.activeElement).toBe(back);
    back.click();
    flushSolid();
    expect(showMcpSettings()).toBe(false);
  });

  it('shows a loading indicator until settings arrive', async () => {
    let completeLoad!: (value: McpDefaults) => void;
    mocks.defaults.mockImplementation(
      () =>
        new Promise((resolve) => {
          completeLoad = resolve;
        })
    );
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    const indicator = '[role="status"][aria-label="Loading MCP settings"]';
    expect(container.querySelector(indicator)).not.toBeNull();
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
    completeLoad(structuredClone(defaults));
    await flush();
    flushSolid();
    expect(container.querySelector(indicator)).toBeNull();
    expect(checkbox('rare').checked).toBe(false);
  });

  it('switches tabs with the arrow keys', async () => {
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    const tab = container.querySelector<HTMLButtonElement>('[aria-selected="true"]')!;
    tab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    flushSolid();
    const selected = container.querySelector<HTMLButtonElement>('[aria-selected="true"]')!;
    expect(selected.textContent).toBe('This project');
    expect(document.activeElement).toBe(selected);
    expect(container.querySelector('[role="tabpanel"]')?.getAttribute('aria-labelledby')).toBe(
      selected.id
    );
  });

  it('saves a global default without replacing a project or session override', async () => {
    setState(storePath('sessionSelectedMcps', { current: [] }));
    flushSolid();
    mocks.setDefault.mockResolvedValue({ ...defaults, global: { ...defaults.global, rare: true } });
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    openTab('Global');
    flushSolid();
    toggle('rare');
    flushSolid();
    await flush();
    flushSolid();
    expect(mocks.setDefault).toHaveBeenCalledWith('rare', 'global', true);
    expect(mocks.refreshSessionMcps).toHaveBeenCalledWith('current');
    expect(getSelectedMcpsForSession('current')).toEqual([]);
    expect(checkbox('rare').checked).toBe(true);
    openTab('This project');
    flushSolid();
    expect(checkbox('rare').checked).toBe(true);
  });

  it('saves a project override without changing its global default', async () => {
    mocks.setDefault.mockResolvedValue({
      ...defaults,
      project: { rare: false },
      effective: { ...defaults.effective, rare: false },
    });
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    openTab('This project');
    flushSolid();
    toggle('rare');
    flushSolid();
    await flush();
    flushSolid();
    expect(mocks.setDefault).toHaveBeenCalledWith('rare', 'project', false);
    expect(checkbox('rare').checked).toBe(false);
    openTab('Global');
    flushSolid();
    expect(checkbox('rare').checked).toBe(false);
  });

  it('keeps the new checkbox state while a save is pending', async () => {
    let completeSave!: (value: McpDefaults) => void;
    mocks.setDefault.mockImplementation(
      () =>
        new Promise((resolve) => {
          completeSave = resolve;
        })
    );
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    openTab('This project');
    flushSolid();
    toggle('docs');
    flushSolid();
    expect(checkbox('docs').checked).toBe(false);
    expect(checkbox('docs').disabled).toBe(true);
    expect(container.textContent).toContain('Saving...');
    openMenu('docs');
    expect(button('Delete MCP server').disabled).toBe(true);
    expect(button('Show definition').disabled).toBe(false);
    press('Escape');
    completeSave({
      ...defaults,
      project: { ...defaults.project, docs: false },
      effective: { ...defaults.effective, docs: false },
    });
    await flush();
    flushSolid();
    expect(checkbox('docs').checked).toBe(false);
    expect(checkbox('docs').disabled).toBe(false);
  });

  it('offers Use global only for project overrides and clears them', async () => {
    mocks.setDefault.mockResolvedValue({
      global: { rare: false, docs: true },
      project: {},
      effective: { rare: false, docs: true },
      editable: true,
    });
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    openTab('This project');
    flushSolid();
    expect(useGlobalButton('docs')).toBeNull();
    useGlobalButton('rare')!.click();
    flushSolid();
    await flush();
    flushSolid();
    expect(mocks.setDefault).toHaveBeenCalledWith('rare', 'project', null);
    expect(useGlobalButton('rare')).toBeNull();
    expect(checkbox('rare').checked).toBe(false);
    expect(mocks.refreshSessionMcps).toHaveBeenCalledWith('current');
  });

  it('explains on the Global tab when this project differs', async () => {
    mocks.defaults.mockResolvedValue({
      global: { rare: false, docs: true, same: true },
      project: { rare: true, docs: false, same: true },
      effective: { rare: true, docs: false, same: true },
      editable: true,
    });
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    openTab('This project');
    flushSolid();
    expect(container.textContent).not.toContain('in this project');
    openTab('Global');
    flushSolid();
    expect(serverRow('rare').textContent).toContain('On in this project');
    expect(serverRow('docs').textContent).toContain('Off in this project');
    expect(serverRow('same').textContent).not.toContain('in this project');
  });

  it.each([null, 'current'])(
    'keeps session-specific controls and footer text out of settings for %s',
    async (id) => {
      setState(storePath('activeSessionId', id));
      flushSolid();
      if (id) setState(storePath('sessionSelectedMcps', { [id]: [] }));
      else setState(storePath('draftSelectedMcps', []));
      flushSolid();
      cleanup = render(() => McpSettingsPanel(), container);
      flushSolid();
      await flush();
      flushSolid();
      expect(container.textContent).not.toContain('This session');
      expect(container.textContent).not.toContain('Use defaults');
      expect(container.textContent).not.toContain('Connections are shared');
      expect(container.textContent).not.toContain('Defaults save automatically');
      expect(getSelectedMcpsForSession(id)).toEqual([]);
      expect(mocks.refreshSessionMcps).not.toHaveBeenCalled();
      expect(mocks.setDefault).not.toHaveBeenCalled();
    }
  );

  // Product decision: MCP configuration never waits for sessions. Keep these cases asserting
  // that busy and retrying sessions leave every control enabled and saves immediate.
  describe.each(['current', 'background'])('while session %s is working', (sessionId) => {
    beforeEach(() => {
      setState(storePath('sessionStatus', sessionId, { type: 'busy' }));
      flushSolid();
      setState(
        storePath('sessionStatus', 'retrying', {
          type: 'retry',
          attempt: 1,
          message: 'Retrying',
          next: 8_000,
        })
      );
      flushSolid();
    });

    it.each(['Global', 'This project'] as const)(
      'saves %s defaults without waiting for sessions',
      async (label) => {
        mocks.setDefault.mockResolvedValue({
          ...defaults,
          global: { ...defaults.global, docs: false },
          effective: { ...defaults.effective, docs: false },
        });
        cleanup = render(() => McpSettingsPanel(), container);
        flushSolid();
        await flush();
        flushSolid();
        openTab(label);
        flushSolid();
        expect(checkbox('docs').disabled).toBe(false);
        expect(container.textContent).not.toContain('when running sessions finish');
        toggle('docs');
        flushSolid();
        await flush();
        flushSolid();
        expect(mocks.setDefault).toHaveBeenCalledWith(
          'docs',
          label === 'Global' ? 'global' : 'project',
          false
        );
        expect(checkbox('docs').checked).toBe(false);
        expect(checkbox('docs').disabled).toBe(false);
        expect(mocks.refreshSessionMcps).toHaveBeenCalledWith('current');
        expect(state.sessionStatus[sessionId]?.type).toBe('busy');
        expect(state.sessionStatus.retrying?.type).toBe('retry');
      }
    );

    it('clears a project override without waiting for sessions', async () => {
      mocks.setDefault.mockResolvedValue({
        ...defaults,
        project: {},
        effective: { ...defaults.global },
      });
      cleanup = render(() => McpSettingsPanel(), container);
      flushSolid();
      await flush();
      flushSolid();
      openTab('This project');
      flushSolid();
      expect(useGlobalButton('rare')?.disabled).toBe(false);
      useGlobalButton('rare')!.click();
      flushSolid();
      await flush();
      flushSolid();
      expect(mocks.setDefault).toHaveBeenCalledWith('rare', 'project', null);
      expect(useGlobalButton('rare')).toBeNull();
      expect(checkbox('rare').checked).toBe(false);
    });

    it('imports MCP servers without waiting for sessions', async () => {
      mocks.addConfig.mockResolvedValue({
        ...defaults,
        global: { ...defaults.global, added: true },
        effective: { ...defaults.effective, added: true },
      });
      cleanup = render(() => McpSettingsPanel(), container);
      flushSolid();
      await flush();
      flushSolid();
      const json = '{"added":{"url":"https://example.com/mcp"}}';
      pasteJson(json);
      flushSolid();
      expect(button('Add MCP servers').disabled).toBe(false);
      button('Add MCP servers').click();
      flushSolid();
      await flush();
      flushSolid();
      expect(mocks.addConfig).toHaveBeenCalledWith('global', json, undefined);
      expect(checkbox('added').checked).toBe(true);
      expect(container.textContent).toContain('Added added to Global.');
    });
  });

  it('shows attached-server configuration as a read-only list without tabs', async () => {
    mocks.defaults.mockResolvedValue({ ...defaults, global: {}, project: {}, editable: false });
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    expect(container.textContent).toContain('OpenCode server host');
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    expect(checkbox('rare').checked).toBe(true);
    expect(checkbox('rare').disabled).toBe(true);
    expect(useGlobalButton('rare')).toBeNull();
    openMenu('rare');
    expect(button('Show definition').title).toContain('OpenCode server host');
    expect(button('Delete MCP server').disabled).toBe(true);
    expect(button('Hide from list').disabled).toBe(false);
  });

  it('does not offer a global default for project-only servers', async () => {
    mocks.defaults.mockResolvedValue({ ...defaults, global: { docs: true } });
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    openTab('This project');
    flushSolid();
    expect(checkbox('rare').disabled).toBe(false);
    expect(useGlobalButton('rare')).toBeNull();
    openTab('Global');
    flushSolid();
    expect(checkbox('rare').disabled).toBe(true);
    expect(serverRow('rare').textContent).toContain('Only configured in this project');
  });

  it('marks connection problems with a focusable icon hint but not healthy status', async () => {
    setState(
      storePath('mcpStatus', {
        rare: { status: 'failed', error: 'spawn ENOENT' },
        docs: { status: 'connected' },
      })
    );
    flushSolid();
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    expect(serverRow('rare').textContent).not.toContain('spawn ENOENT');
    const hint = serverRow('rare').querySelector<HTMLElement>('.mcp-error-hint')!;
    expect(hint.getAttribute('aria-label')).toBe('spawn ENOENT');
    expect(hint.tabIndex).toBe(0);
    expect(hint.classList).toContain('is-error');
    expect(serverRow('docs').querySelector('.mcp-error-hint')).toBeNull();
  });

  it('reports save errors and restores the previous checkbox state', async () => {
    mocks.setDefault.mockRejectedValue(new Error('Configuration has unsaved changes'));
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    openTab('Global');
    flushSolid();
    toggle('rare');
    flushSolid();
    await flush();
    flushSolid();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('unsaved changes');
    expect(checkbox('rare').checked).toBe(false);
    expect(mocks.refreshSessionMcps).not.toHaveBeenCalled();
  });

  it('retries a failed settings load without showing stale controls', async () => {
    mocks.defaults.mockRejectedValueOnce(new Error('Server unavailable'));
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
    container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();
    flushSolid();
    await flush();
    flushSolid();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(checkbox('rare').checked).toBe(false);
  });

  describe('settings loaded at startup', () => {
    const startup: McpDefaults = {
      global: { rare: false, docs: true, removed: true },
      project: { rare: true },
      effective: { rare: true, docs: true, removed: true },
      editable: true,
    };

    function deferRefresh() {
      let resolve!: (value: McpDefaults) => void;
      let reject!: (cause: Error) => void;
      mocks.defaults.mockImplementation(
        () =>
          new Promise((onResolve, onReject) => {
            resolve = onResolve;
            reject = onReject;
          })
      );
      return { resolve: (value: McpDefaults) => resolve(value), reject: (e: Error) => reject(e) };
    }

    function serverNames() {
      return [...container.querySelectorAll('.mcp-settings-server label span')].map(
        (element) => element.textContent
      );
    }

    beforeEach(() => {
      setMcpDefaults(structuredClone(startup));
      flushSolid();
    });

    it('shows startup values immediately and keeps checkboxes disabled while refreshing', async () => {
      deferRefresh();
      cleanup = render(() => McpSettingsPanel(), container);
      flushSolid();
      expect(container.querySelector('[aria-label="Loading MCP settings"]')).toBeNull();
      expect(serverNames()).toEqual(['docs', 'rare', 'removed']);
      expect(checkbox('docs').checked).toBe(true);
      expect(checkbox('docs').disabled).toBe(true);
      expect(container.querySelector('.mcp-settings-saving')?.textContent).toBe('Refreshing...');
      expect(container.querySelector('.mcp-settings-servers')?.getAttribute('aria-busy')).toBe(
        'true'
      );
      openTab('This project');
      flushSolid();
      expect(checkbox('rare').checked).toBe(true);
      expect(checkbox('rare').disabled).toBe(true);
      expect(useGlobalButton('rare')?.disabled).toBe(true);
      toggle('rare');
      flushSolid();
      useGlobalButton('rare')?.click();
      flushSolid();
      await flush();
      flushSolid();
      expect(mocks.setDefault).not.toHaveBeenCalled();
    });

    it('enables checkboxes after an unchanged refresh without touching connections', async () => {
      const refresh = deferRefresh();
      cleanup = render(() => McpSettingsPanel(), container);
      flushSolid();
      await flush();
      flushSolid();
      refresh.resolve(structuredClone(startup));
      flushSolid();
      await flush();
      flushSolid();
      expect(checkbox('docs').disabled).toBe(false);
      expect(checkbox('docs').checked).toBe(true);
      expect(container.querySelector('.mcp-settings-saving')).toBeNull();
      expect(container.querySelector('.mcp-settings-servers')?.getAttribute('aria-busy')).toBe(
        'false'
      );
      expect(mocks.refreshSessionMcps).not.toHaveBeenCalled();
    });

    it('updates values, servers and overrides that changed since startup', async () => {
      const refresh = deferRefresh();
      cleanup = render(() => McpSettingsPanel(), container);
      flushSolid();
      await flush();
      flushSolid();
      openTab('This project');
      flushSolid();
      expect(checkbox('docs').checked).toBe(true);
      expect(useGlobalButton('rare')).not.toBeNull();
      refresh.resolve({
        global: { rare: true, docs: false, added: true },
        project: {},
        effective: { rare: true, docs: false, added: true },
        editable: true,
      });
      flushSolid();
      await flush();
      flushSolid();
      expect(serverNames()).toEqual(['added', 'docs', 'rare']);
      expect(checkbox('docs').checked).toBe(false);
      expect(checkbox('added').checked).toBe(true);
      expect(checkbox('docs').disabled).toBe(false);
      expect(useGlobalButton('rare')).toBeNull();
      openTab('Global');
      flushSolid();
      expect(checkbox('rare').checked).toBe(true);
      expect(checkbox('docs').checked).toBe(false);
    });

    it('saves against refreshed values rather than startup values', async () => {
      const refresh = deferRefresh();
      cleanup = render(() => McpSettingsPanel(), container);
      flushSolid();
      await flush();
      flushSolid();
      refresh.resolve({
        global: { docs: false },
        project: {},
        effective: { docs: false },
        editable: true,
      });
      flushSolid();
      await flush();
      flushSolid();
      mocks.setDefault.mockResolvedValue({
        global: { docs: true },
        project: {},
        effective: { docs: true },
        editable: true,
      });
      toggle('docs');
      flushSolid();
      await flush();
      flushSolid();
      expect(mocks.setDefault).toHaveBeenCalledWith('docs', 'global', true);
      expect(checkbox('docs').checked).toBe(true);
    });

    it('switches to the read-only list when the refresh reports an attached server', async () => {
      const refresh = deferRefresh();
      cleanup = render(() => McpSettingsPanel(), container);
      flushSolid();
      await flush();
      flushSolid();
      expect(container.querySelector('[role="tablist"]')).not.toBeNull();
      refresh.resolve({ global: {}, project: {}, effective: { docs: true }, editable: false });
      flushSolid();
      await flush();
      flushSolid();
      expect(container.querySelector('[role="tablist"]')).toBeNull();
      expect(serverNames()).toEqual(['docs']);
      expect(checkbox('docs').checked).toBe(true);
      expect(checkbox('docs').disabled).toBe(true);
    });

    it('keeps startup values read-only after a failed refresh until a retry succeeds', async () => {
      const refresh = deferRefresh();
      cleanup = render(() => McpSettingsPanel(), container);
      flushSolid();
      await flush();
      flushSolid();
      refresh.reject(new Error('Server unavailable'));
      flushSolid();
      await flush();
      flushSolid();
      const alert = container.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain('Server unavailable');
      expect(alert?.textContent).toContain('Showing the last loaded settings');
      expect(serverNames()).toEqual(['docs', 'rare', 'removed']);
      expect(checkbox('docs').disabled).toBe(true);
      expect(container.querySelector('.mcp-settings-saving')).toBeNull();
      const retry = deferRefresh();
      alert?.querySelector('button')?.click();
      flushSolid();
      await flush();
      flushSolid();
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(checkbox('docs').disabled).toBe(true);
      expect(container.querySelector('.mcp-settings-saving')?.textContent).toBe('Refreshing...');
      retry.resolve(structuredClone(startup));
      flushSolid();
      await flush();
      flushSolid();
      expect(checkbox('docs').disabled).toBe(false);
    });

    it('does not show one workspace values under another while refreshing', async () => {
      const first = deferRefresh();
      cleanup = render(() => McpSettingsPanel(), container);
      flushSolid();
      await flush();
      flushSolid();
      const next = deferRefresh();
      setState(storePath('editorContext', 'workspacePath', '/next'));
      flushSolid();
      await flush();
      flushSolid();
      expect(container.querySelector('[aria-label="Loading MCP settings"]')).not.toBeNull();
      expect(container.querySelector('input[type="checkbox"]')).toBeNull();
      first.resolve(structuredClone(startup));
      flushSolid();
      await flush();
      flushSolid();
      expect(container.querySelector('input[type="checkbox"]')).toBeNull();
      next.resolve({
        global: { next: true },
        project: {},
        effective: { next: true },
        editable: true,
      });
      flushSolid();
      await flush();
      flushSolid();
      expect(serverNames()).toEqual(['next']);
      expect(checkbox('next').disabled).toBe(false);
    });

    it('ignores a refresh that finishes after the screen closes', async () => {
      const refresh = deferRefresh();
      cleanup = render(() => McpSettingsPanel(), container);
      flushSolid();
      await flush();
      flushSolid();
      cleanup();
      flushSolid();
      cleanup = undefined;
      refresh.resolve({ global: {}, project: {}, effective: {}, editable: true });
      flushSolid();
      await flush();
      flushSolid();
      expect(state.mcpDefaults?.effective).toEqual(startup.effective);
    });
  });

  it('ignores a pending save after the workspace changes', async () => {
    let completeSave!: (value: McpDefaults) => void;
    mocks.setDefault.mockImplementation(
      () =>
        new Promise((resolve) => {
          completeSave = resolve;
        })
    );
    cleanup = render(() => McpSettingsPanel(), container);
    flushSolid();
    await flush();
    flushSolid();
    toggle('rare');
    flushSolid();
    mocks.defaults.mockResolvedValue({
      global: { next: false },
      project: {},
      effective: { next: false },
      editable: true,
    });
    setState(storePath('editorContext', 'workspacePath', '/next'));
    flushSolid();
    await flush();
    flushSolid();
    completeSave({ ...defaults, global: { ...defaults.global, rare: true } });
    await flush();
    flushSolid();
    expect(state.mcpDefaults?.effective).toEqual({ next: false });
    expect(mocks.refreshSessionMcps).not.toHaveBeenCalled();
  });
});
