import { flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { render } from '@solidjs/web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG_FILES_UNAVAILABLE_MESSAGE } from '../../shared/protocol';
import type { OpenCodePermissionConfig } from '../../shared/protocol';
import type { Agent, PermissionRule } from '../../shared/opencode-types';
import {
  composerFocusKey,
  setShowPermissionSettings,
  setState,
  showPermissionSettings,
} from '../lib/state';
import { leaveSettingsPanel } from '../lib/settings-panels';
import { PermissionSettingsPanel } from './PermissionSettingsPanel';

const mocks = vi.hoisted(() => ({
  load: vi.fn<() => Promise<OpenCodePermissionConfig>>(),
  save: vi.fn<
    (rules: OpenCodePermissionConfig['projectRules']) => Promise<OpenCodePermissionConfig>
  >(),
  loadSessionRules: vi.fn(),
  saveSessionRules: vi.fn(),
  loadServerMemory: vi.fn(),
  removeServerMemory: vi.fn(),
  updateServerMemory: vi.fn(),
  loadGlobal: vi.fn(),
  saveGlobal: vi.fn(),
}));

/* oxlint-disable anti-slop/no-module-mocking -- This test exercises the panel against the typed client boundary. */
vi.mock('../lib/client', () => ({
  client: {
    session: {
      getPermissionRulesForSession: mocks.loadSessionRules,
      savePermissionRulesForSession: mocks.saveSessionRules,
    },
    varro: {
      openCodePermissionConfig: mocks.load,
      saveOpenCodePermissionConfig: mocks.save,
      serverMemoryPermissions: mocks.loadServerMemory,
      removeServerMemoryPermission: mocks.removeServerMemory,
      updateServerMemoryPermission: mocks.updateServerMemory,
      openCodeGlobalPermissionConfig: mocks.loadGlobal,
      saveOpenCodeGlobalPermissionConfig: mocks.saveGlobal,
    },
  },
}));

const config: OpenCodePermissionConfig = {
  targetPath: '/repo/opencode.jsonc',
  projectRules: [{ permission: 'bash', pattern: 'git status*', action: 'allow' }],
  inheritedSources: [
    {
      path: '/repo/opencode.json',
      rules: [{ permission: 'webfetch', pattern: '*', action: 'ask' }],
      scope: 'global',
    },
  ],
  effectiveRules: [
    { permission: 'bash', pattern: '*', action: 'ask' },
    { permission: 'bash', pattern: 'git status*', action: 'allow' },
  ],
};

let container: HTMLDivElement;
let cleanup: (() => void) | undefined;

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

async function settle() {
  for (let round = 0; round < 4; round += 1) {
    flushSolid();
    await flush();
  }
  flushSolid();
}

const bar = () => container.querySelector<HTMLElement>('.permission-settings-footer');
const dialog = () => document.querySelector<HTMLElement>('.permission-unsaved-dialog');

function clickButton(root: ParentNode | null, name: string) {
  const button = [...(root?.querySelectorAll('button') ?? [])].find(
    (candidate) => candidate.getAttribute('aria-label') === name || candidate.textContent === name
  );
  if (!button) throw new Error(`Missing button: ${name}`);
  button.click();
}

function findSection(title: string) {
  const match = [...container.querySelectorAll<HTMLElement>('.permission-config-section')].find(
    (candidate) => candidate.querySelector('h2')?.textContent === title
  );
  if (!match) throw new Error(`Missing section: ${title}`);
  return match;
}

function setField(root: ParentNode, label: string, value: string) {
  const input = root.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  input.value = value;
  input.dispatchEvent(new InputEvent('input', { bubbles: true }));
  flushSolid();
}

function activateSession(title = 'Session') {
  setState(
    storePath('sessions', [
      {
        id: 'session-1',
        projectID: 'project-1',
        directory: '/repo',
        title,
        version: '1',
        time: { created: 1, updated: 1 },
      },
    ])
  );
  setState(storePath('activeSessionId', 'session-1'));
  flushSolid();
}

async function mountPanel() {
  setShowPermissionSettings(true);
  cleanup = render(() => <PermissionSettingsPanel />, container);
  await settle();
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  mocks.load.mockResolvedValue(config);
  mocks.loadGlobal.mockResolvedValue({
    targetPath: '/isolated/global/opencode.json',
    supportsPatterns: true,
    rules: [{ permission: 'webfetch', pattern: '*', action: 'ask' }],
  });
  mocks.save.mockResolvedValue(config);
  mocks.loadSessionRules.mockResolvedValue([]);
  mocks.saveSessionRules.mockResolvedValue([]);
  mocks.loadServerMemory.mockResolvedValue({ supported: true, rules: [] });
  mocks.removeServerMemory.mockResolvedValue({ supported: true, rules: [] });
  setState(storePath('sessions', []));
  flushSolid();
  setState(storePath('activeSessionId', null));
  flushSolid();
  setState(storePath('sessionPermissionModes', {}));
  flushSolid();
  setState(storePath('agents', []));
  setState(storePath('allAgents', []));
  flushSolid();
  setState(
    storePath('serverStatus', { state: 'running', apiVersion: 1, url: 'http://localhost:4096' })
  );
  flushSolid();
});

afterEach(() => {
  cleanup?.();
  flushSolid();
  cleanup = undefined;
  container.remove();
  flushSolid();
  vi.clearAllMocks();
  flushSolid();
  vi.restoreAllMocks();
  flushSolid();
  vi.useRealTimers();
});

describe('PermissionSettingsPanel', () => {
  it('edits native WebFetch patterns in project and global config independently', async () => {
    setState(storePath('serverStatus', { state: 'running', apiVersion: 2 }));
    flushSolid();
    mocks.load.mockResolvedValue({
      ...config,
      supportsPatterns: true,
      projectRules: [{ permission: 'webfetch', pattern: '*', action: 'ask' }],
    });
    mocks.saveGlobal.mockRejectedValueOnce(new Error('Global write failed'));
    cleanup = render(() => <PermissionSettingsPanel />, container);
    flushSolid();
    await flush();
    flushSolid();
    const global = container.querySelector('.permission-global-section')!;
    const pattern = global.querySelector<HTMLInputElement>('[aria-label="Pattern"]')!;
    expect(pattern.disabled).toBe(false);
    pattern.value = 'https://example.com/*';
    pattern.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();
    clickButton(bar(), 'Save changes');
    await settle();
    expect(global.textContent).toContain('Global write failed');
    expect(pattern.value).toBe('https://example.com/*');
    expect(mocks.saveGlobal).toHaveBeenCalledWith([
      { permission: 'webfetch', pattern: 'https://example.com/*', action: 'ask' },
    ]);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.saveSessionRules).not.toHaveBeenCalled();
    const projectPattern = [
      ...container.querySelectorAll<HTMLInputElement>('[aria-label="Pattern"]'),
    ].find((input) => !global.contains(input))!;
    expect(projectPattern.disabled).toBe(false);
    expect(projectPattern.value).toBe('*');
    mocks.saveGlobal.mockResolvedValue({
      targetPath: '/isolated/global/opencode.json',
      supportsPatterns: true,
      rules: [],
    });
    global.querySelector<HTMLButtonElement>('[aria-label="Remove rule"]')!.click();
    flushSolid();
    clickButton(bar(), 'Save changes');
    await settle();
    expect(mocks.saveGlobal).toHaveBeenLastCalledWith([]);
    expect(global.textContent).toContain('No rules in this global config file');
  });

  it('returns focus to the composer when closed from its back button', async () => {
    setShowPermissionSettings(true);
    flushSolid();
    cleanup = render(() => <PermissionSettingsPanel />, container);
    flushSolid();
    await flush();
    const focusKey = composerFocusKey();

    container.querySelector<HTMLButtonElement>('button[aria-label="Back"]')!.click();
    flushSolid();

    expect(showPermissionSettings()).toBe(false);
    expect(composerFocusKey()).toBe(focusKey + 1);
    expect(container.querySelector('.permission-settings-header h1')?.textContent).toBe(
      'Permissions'
    );
  });

  it('shows editable, inherited, and effective rules', async () => {
    cleanup = render(() => <PermissionSettingsPanel />, container);
    flushSolid();
    await flush();
    flushSolid();

    expect(container.textContent).toContain('opencode.jsonc');
    expect(container.querySelector('.permission-config-source')?.getAttribute('title')).toBe(
      '/repo/opencode.jsonc'
    );
    expect(container.textContent).toContain('Global rules');
    expect(container.textContent).toContain('Effective Default rules');
    expect(container.textContent).toContain('todowrite');
    expect(container.textContent).toContain('question');
    expect(container.querySelectorAll('.permission-rule-overview')).toHaveLength(2);
    expect(container.querySelectorAll('.permission-config-rule')).toHaveLength(1);
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Permission name"]')?.value
    ).toBe('bash');
  });

  it('hides inherited layers that are unchanged in the effective rules', async () => {
    mocks.load.mockResolvedValue({
      ...config,
      inheritedSources: [
        {
          path: '/home/user/.config/opencode/opencode.json',
          rules: [
            { permission: 'edit', pattern: '*', action: 'allow' },
            { permission: 'question', pattern: '*', action: 'allow' },
          ],
          scope: 'global',
        },
      ],
      effectiveRules: [
        { permission: 'edit', pattern: '*', action: 'allow' },
        { permission: 'question', pattern: '*', action: 'allow' },
      ],
    });
    cleanup = render(() => <PermissionSettingsPanel />, container);
    flushSolid();
    await flush();
    flushSolid();

    expect(container.textContent).not.toContain('Global rules');
    expect(container.textContent).toContain('Effective Default rules');
    expect(container.querySelectorAll('.permission-rule-overview')).toHaveLength(1);
  });

  it('shows and retracts server-memory rules without an active session', async () => {
    mocks.loadServerMemory.mockResolvedValue({
      supported: true,
      rules: [
        {
          id: 'saved-1',
          projectID: 'project-1',
          permission: 'bash',
          pattern: 'opencode *',
        },
      ],
    });
    mocks.removeServerMemory.mockResolvedValue({ supported: true, rules: [] });
    cleanup = render(() => <PermissionSettingsPanel />, container);
    flushSolid();
    await flush();
    flushSolid();

    expect(container.textContent).not.toContain('Current session rules');
    expect(container.textContent).toContain('Server memory');
    expect(container.textContent).toContain('opencode *');
    expect(mocks.loadServerMemory).toHaveBeenCalledWith(null, { directory: undefined });

    container.querySelector<HTMLButtonElement>('[aria-label="Retract server allowance"]')?.click();
    flushSolid();
    await flush();
    flushSolid();

    expect(mocks.removeServerMemory).toHaveBeenCalledWith(null, 'saved-1', {
      directory: undefined,
    });
  });

  it('shows legacy server-memory rules as restart-only', async () => {
    mocks.loadServerMemory.mockResolvedValue({
      supported: true,
      rules: [
        {
          id: 'legacy:perm-1:0',
          projectID: 'project-1',
          permission: 'bash',
          pattern: 'opencode *',
          retractable: false,
        },
      ],
    });
    cleanup = render(() => <PermissionSettingsPanel />, container);
    flushSolid();
    await flush();
    flushSolid();

    expect(container.textContent).toContain('opencode *');
    expect(container.textContent).toContain('Restart to clear');
    expect(container.querySelector('[aria-label="Retract server allowance"]')).toBeNull();
    expect(container.querySelector('[aria-label="Edit server allowance"]')).toBeNull();
  });

  it('shows V2 approvals as durable and requires confirmation to revoke an untracked rule', async () => {
    setState(
      storePath('serverStatus', { state: 'running', apiVersion: 2, url: 'http://localhost:4096' })
    );
    flushSolid();
    mocks.loadServerMemory.mockResolvedValue({
      supported: true,
      rules: [],
      untrackedRules: [
        { id: 'untracked-1', projectID: 'project-1', permission: 'bash', pattern: 'printf *' },
      ],
    });
    cleanup = render(() => <PermissionSettingsPanel />, container);
    flushSolid();
    await flush();
    flushSolid();
    expect(container.textContent).toContain('Saved project approvals');
    expect(container.textContent).toContain('Persistent');
    expect(container.textContent).not.toContain('Until restart');
    expect(container.textContent).not.toContain('No saved project approvals.');
    expect(container.textContent).toContain('Other saved approvals');
    expect(container.textContent).toContain('Origin unknown');
    expect(container.textContent).toContain('printf *');
    expect(container.querySelector('[aria-label="Edit server allowance"]')).toBeNull();
    container.querySelector<HTMLButtonElement>('[aria-label="Retract server allowance"]')!.click();
    flushSolid();
    expect(mocks.removeServerMemory).not.toHaveBeenCalled();
    const confirmation = container.querySelector('.permission-memory-confirm')!;
    expect(confirmation.textContent).toContain('Its origin is unknown');
    clickButton(confirmation, 'Cancel');
    flushSolid();
    expect(container.querySelector('.permission-memory-confirm')).toBeNull();
    expect(mocks.removeServerMemory).not.toHaveBeenCalled();
    container.querySelector<HTMLButtonElement>('[aria-label="Retract server allowance"]')!.click();
    flushSolid();
    clickButton(container.querySelector('.permission-memory-confirm'), 'Remove saved approval');
    flushSolid();
    await flush();
    flushSolid();
    expect(mocks.removeServerMemory).toHaveBeenCalledExactlyOnceWith(null, 'untracked-1', {
      directory: undefined,
    });
    expect(container.textContent).toContain('No saved project approvals.');
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.saveSessionRules).not.toHaveBeenCalled();
  });

  it('labels cached V2 data stale, disables mutation, and refreshes without clearing a project draft', async () => {
    setState(
      storePath('serverStatus', { state: 'running', apiVersion: 2, url: 'http://localhost:4096' })
    );
    flushSolid();
    const rule = {
      id: 'saved-1',
      projectID: 'project-1',
      permission: 'bash',
      pattern: 'echo *',
      editable: true,
    };
    mocks.loadServerMemory.mockResolvedValue({
      supported: true,
      rules: [rule],
      stale: '401 Unauthorized',
    });
    cleanup = render(() => <PermissionSettingsPanel />, container);
    flushSolid();
    await flush();
    flushSolid();
    expect(container.textContent).toContain('Cached approvals only');
    expect(container.textContent).toContain('401 Unauthorized');
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Edit server allowance"]')!.disabled
    ).toBe(true);
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Retract server allowance"]')!
        .disabled
    ).toBe(true);
    const draft = container.querySelector<HTMLInputElement>('[aria-label="Pattern"]')!;
    draft.value = 'git diff *';
    draft.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();
    mocks.loadServerMemory.mockResolvedValue({ supported: true, rules: [rule] });
    container.querySelector<HTMLButtonElement>('[aria-label="Refresh saved approvals"]')!.click();
    flushSolid();
    await flush();
    flushSolid();
    expect(container.textContent).not.toContain('Cached approvals only');
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Retract server allowance"]')!
        .disabled
    ).toBe(false);
    expect(container.querySelector<HTMLInputElement>('[aria-label="Pattern"]')!.value).toBe(
      'git diff *'
    );
    expect(mocks.load).toHaveBeenCalledOnce();
  });

  it('keeps visible rows marked stale if a refresh fails instead of claiming there are no approvals', async () => {
    const rule = { id: 'saved-1', projectID: 'project-1', permission: 'bash', pattern: 'echo *' };
    mocks.loadServerMemory.mockResolvedValue({ supported: true, rules: [rule] });
    cleanup = render(() => <PermissionSettingsPanel />, container);
    flushSolid();
    await flush();
    flushSolid();
    mocks.loadServerMemory.mockRejectedValue(new Error('Refresh failed'));
    container.querySelector<HTMLButtonElement>('[aria-label="Refresh saved approvals"]')!.click();
    flushSolid();
    await flush();
    flushSolid();
    expect(container.textContent).toContain('echo *');
    expect(container.textContent).toContain('Cached approvals only');
    expect(container.textContent).toContain('Refresh failed');
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Retract server allowance"]')!
        .disabled
    ).toBe(true);
  });

  it('keeps a failed untracked removal visible and actionable for retry', async () => {
    mocks.loadServerMemory.mockResolvedValue({
      supported: true,
      rules: [],
      untrackedRules: [
        { id: 'untracked-1', projectID: 'project-1', permission: 'bash', pattern: 'printf *' },
      ],
    });
    mocks.removeServerMemory.mockRejectedValueOnce(
      new Error('Removal was sent, but could not be verified.')
    );
    cleanup = render(() => <PermissionSettingsPanel />, container);
    flushSolid();
    await flush();
    flushSolid();
    container.querySelector<HTMLButtonElement>('[aria-label="Retract server allowance"]')!.click();
    flushSolid();
    container.querySelector<HTMLButtonElement>('.permission-memory-confirm button')!.click();
    flushSolid();
    await flush();
    flushSolid();
    expect(container.textContent).toContain('printf *');
    expect(container.textContent).toContain('could not be verified');
    expect(
      container.querySelector<HTMLButtonElement>('.permission-memory-confirm button')!.disabled
    ).toBe(false);
  });

  it('refreshes after reconnect and ignores an earlier in-flight snapshot', async () => {
    setState(
      storePath('serverStatus', { state: 'running', apiVersion: 2, url: 'http://localhost:4096' })
    );
    flushSolid();
    let resolveOld!: (value: { supported: true; rules: [] }) => void;
    mocks.loadServerMemory.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveOld = resolve;
      })
    );
    cleanup = render(() => <PermissionSettingsPanel />, container);
    flushSolid();
    await flush();
    flushSolid();
    mocks.loadServerMemory.mockResolvedValue({
      supported: true,
      rules: [],
      untrackedRules: [
        {
          id: 'reconnected',
          projectID: 'project-1',
          permission: 'bash',
          pattern: 'echo recovered *',
        },
      ],
    });
    setState(storePath('serverStatus', { state: 'starting' }));
    flushSolid();
    setState(
      storePath('serverStatus', { state: 'running', apiVersion: 2, url: 'http://localhost:4097' })
    );
    flushSolid();
    await flush();
    flushSolid();
    expect(container.textContent).toContain('echo recovered *');
    resolveOld({ supported: true, rules: [] });
    flushSolid();
    await flush();
    flushSolid();
    expect(container.textContent).toContain('echo recovered *');
    expect(mocks.loadServerMemory).toHaveBeenCalledTimes(2);
  });

  it('hides saved-rule editing on servers without that capability', async () => {
    mocks.loadServerMemory.mockResolvedValue({
      supported: true,
      rules: [
        { id: 'saved-1', projectID: 'project-1', permission: 'bash', pattern: 'git status *' },
      ],
    });
    cleanup = render(() => <PermissionSettingsPanel />, container);
    flushSolid();
    await flush();
    flushSolid();
    expect(container.querySelector('[aria-label="Edit server allowance"]')).toBeNull();
    expect(container.querySelector('[aria-label="Retract server allowance"]')).not.toBeNull();
  });

  it('edits saved action/resource patterns without changing the project or session layers', async () => {
    const rule = {
      id: 'saved-1',
      projectID: 'project-1',
      permission: 'bash',
      pattern: 'git status *',
      editable: true,
    };
    mocks.loadServerMemory.mockResolvedValue({ supported: true, rules: [rule] });
    mocks.updateServerMemory.mockResolvedValue({
      supported: true,
      rules: [{ ...rule, permission: 'read', pattern: 'docs/*' }],
    });
    cleanup = render(() => <PermissionSettingsPanel />, container);
    flushSolid();
    await flush();
    flushSolid();
    container.querySelector<HTMLButtonElement>('[aria-label="Edit server allowance"]')!.click();
    flushSolid();
    setField(container, 'Saved permission name', 'read');
    setField(container, 'Saved resource pattern', 'docs/*');
    container.querySelector<HTMLButtonElement>('[aria-label="Save server allowance"]')!.click();
    flushSolid();
    await flush();
    flushSolid();
    expect(mocks.updateServerMemory).toHaveBeenCalledWith(
      null,
      'saved-1',
      { permission: 'read', pattern: 'docs/*' },
      { directory: undefined }
    );
    expect(
      [...container.querySelectorAll('.permission-memory-rule code')].map(
        (value) => value.textContent
      )
    ).toEqual(['read', 'docs/*']);
    expect(container.querySelector('[aria-label="Saved resource pattern"]')).toBeNull();
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.saveSessionRules).not.toHaveBeenCalled();
  });

  it('keeps a failed saved-rule draft and lets the user retry or cancel', async () => {
    mocks.loadServerMemory.mockResolvedValue({
      supported: true,
      rules: [
        {
          id: 'saved-1',
          projectID: 'project-1',
          permission: 'bash',
          pattern: 'git status *',
          editable: true,
        },
      ],
    });
    mocks.updateServerMemory.mockRejectedValue(new Error('409 duplicate saved allowance'));
    cleanup = render(() => <PermissionSettingsPanel />, container);
    flushSolid();
    await flush();
    flushSolid();
    container.querySelector<HTMLButtonElement>('[aria-label="Edit server allowance"]')!.click();
    flushSolid();
    const input = container.querySelector<HTMLInputElement>(
      '[aria-label="Saved resource pattern"]'
    )!;
    input.value = 'git diff *';
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();
    container.querySelector<HTMLButtonElement>('[aria-label="Save server allowance"]')!.click();
    flushSolid();
    await flush();
    flushSolid();
    expect(
      container.querySelector<HTMLInputElement>('[aria-label="Saved resource pattern"]')?.value
    ).toBe('git diff *');
    expect(container.textContent).toContain('409 duplicate saved allowance');
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Save server allowance"]')?.disabled
    ).toBe(false);
    container
      .querySelector<HTMLButtonElement>('[aria-label="Cancel server allowance edit"]')!
      .click();
    flushSolid();
    expect(container.textContent).toContain('git status *');
    expect(container.querySelector('[aria-label="Saved resource pattern"]')).toBeNull();
  });

  it('disables duplicate saved-rule submissions and ignores a save after the session changes', async () => {
    mocks.loadServerMemory.mockResolvedValue({
      supported: true,
      rules: [
        {
          id: 'saved-1',
          projectID: 'project-1',
          permission: 'bash',
          pattern: 'git status *',
          editable: true,
        },
      ],
    });
    let resolveSave: ((value: { supported: true; rules: [] }) => void) | undefined;
    mocks.updateServerMemory.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        })
    );
    cleanup = render(() => <PermissionSettingsPanel />, container);
    flushSolid();
    await flush();
    flushSolid();
    container.querySelector<HTMLButtonElement>('[aria-label="Edit server allowance"]')!.click();
    flushSolid();
    container.querySelector<HTMLButtonElement>('[aria-label="Save server allowance"]')!.click();
    flushSolid();
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Save server allowance"]')?.disabled
    ).toBe(true);
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Cancel server allowance edit"]')
        ?.disabled
    ).toBe(true);
    expect(mocks.updateServerMemory).toHaveBeenCalledOnce();
    mocks.loadServerMemory.mockResolvedValue({
      supported: true,
      rules: [
        {
          id: 'saved-2',
          projectID: 'project-2',
          permission: 'read',
          pattern: 'new workspace',
          editable: true,
        },
      ],
    });
    setState(
      storePath('sessions', [
        {
          id: 'session-2',
          projectID: 'project-2',
          directory: '/other',
          title: 'Other session',
          version: '2',
          time: { created: 1, updated: 1 },
        },
      ])
    );
    flushSolid();
    setState(storePath('activeSessionId', 'session-2'));
    flushSolid();
    await flush();
    flushSolid();
    resolveSave?.({ supported: true, rules: [] });
    flushSolid();
    await flush();
    flushSolid();
    expect(container.textContent).toContain('new workspace');
    expect(container.textContent).not.toContain('git status *');
  });

  it('shows and independently retracts current-session and server-memory rules', async () => {
    setState(
      storePath('sessions', [
        {
          id: 'session-1',
          projectID: 'project-1',
          directory: '/repo',
          title: 'Session',
          version: '1',
          time: { created: 1, updated: 1 },
        },
      ])
    );
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    mocks.loadSessionRules.mockResolvedValue([
      { permission: 'bash', pattern: 'npm test *', action: 'allow' },
    ]);
    mocks.loadServerMemory.mockResolvedValue({
      supported: true,
      rules: [
        {
          id: 'saved-1',
          projectID: 'project-1',
          permission: 'bash',
          pattern: 'git status *',
        },
      ],
    });
    cleanup = render(() => <PermissionSettingsPanel />, container);
    flushSolid();
    await flush();
    flushSolid();

    expect(container.textContent).toContain('Current session rules');
    expect(container.textContent).toContain('Server memory');
    expect(
      [...container.querySelectorAll('.permission-config-heading h2')].map(
        (heading) => heading.textContent
      )
    ).toEqual([
      'Current session rules',
      'Server memory',
      'Project rules',
      'Global rules',
      'Effective Default rules',
    ]);
    const sessionSection = [
      ...container.querySelectorAll<HTMLElement>('.permission-config-section'),
    ].find((section) => section.querySelector('h2')?.textContent === 'Current session rules')!;
    const sessionPattern = sessionSection.querySelector<HTMLInputElement>(
      'input[aria-label="Pattern"]'
    )!;
    sessionPattern.value = 'npm run test *';
    sessionPattern.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();
    clickButton(bar(), 'Save changes');
    await settle();

    expect(mocks.saveSessionRules).toHaveBeenCalledWith(
      'session-1',
      [{ permission: 'bash', pattern: 'npm run test *', action: 'allow' }],
      { directory: '/repo' }
    );
    expect(mocks.save).not.toHaveBeenCalled();

    container.querySelector<HTMLButtonElement>('[aria-label="Retract server allowance"]')?.click();
    flushSolid();
    await flush();
    flushSolid();

    expect(mocks.removeServerMemory).toHaveBeenCalledWith('session-1', 'saved-1', {
      directory: '/repo',
    });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('keeps the newly selected session rules when an older save resolves', async () => {
    setState(
      storePath('sessions', [
        {
          id: 'session-a',
          projectID: 'project-1',
          directory: '/repo/a',
          title: 'Session A',
          version: '1',
          time: { created: 1, updated: 1 },
        },
        {
          id: 'session-b',
          projectID: 'project-1',
          directory: '/repo/b',
          title: 'Session B',
          version: '1',
          time: { created: 2, updated: 2 },
        },
      ])
    );
    flushSolid();
    setState(storePath('activeSessionId', 'session-a'));
    flushSolid();
    mocks.loadSessionRules.mockImplementation(async (sessionId: string) => [
      {
        permission: 'bash',
        pattern: sessionId === 'session-a' ? 'session-a rule' : 'session-b rule',
        action: 'allow',
      },
    ]);
    let resolveSave: ((rules: PermissionRule[]) => void) | undefined;
    mocks.saveSessionRules.mockImplementationOnce(
      () =>
        new Promise<PermissionRule[]>((resolve) => {
          resolveSave = resolve;
        })
    );
    cleanup = render(() => <PermissionSettingsPanel />, container);
    flushSolid();
    await flush();
    flushSolid();

    const sessionSection = [
      ...container.querySelectorAll<HTMLElement>('.permission-config-section'),
    ].find((section) => section.querySelector('h2')?.textContent === 'Current session rules')!;
    const patternInput = sessionSection.querySelector<HTMLInputElement>(
      'input[aria-label="Pattern"]'
    )!;
    patternInput.value = 'session-a edited';
    patternInput.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();
    clickButton(bar(), 'Save changes');
    await settle();

    expect(mocks.saveSessionRules).toHaveBeenCalledOnce();
    setState(storePath('activeSessionId', 'session-b'));
    flushSolid();
    await vi.waitFor(() =>
      expect(
        sessionSection.querySelector<HTMLInputElement>('input[aria-label="Pattern"]')?.value
      ).toBe('session-b rule')
    );
    flushSolid();
    resolveSave?.([{ permission: 'bash', pattern: 'session-a saved', action: 'allow' }]);
    flushSolid();
    await flush();
    flushSolid();

    expect(
      sessionSection.querySelector<HTMLInputElement>('input[aria-label="Pattern"]')?.value
    ).toBe('session-b rule');
  });

  it('shows the saved session rules and sends the agent rules with a removal, #94', async () => {
    const agentRules: PermissionRule[] = [{ permission: '*', pattern: '*', action: 'allow' }];
    const denial: PermissionRule = { permission: 'bash', pattern: 'git push *', action: 'deny' };
    setState(
      storePath('sessions', [
        {
          id: 'session-1',
          projectID: 'project-1',
          directory: '/repo',
          title: 'Session',
          version: '1',
          time: { created: 1, updated: 1 },
        },
      ])
    );
    const agent: Agent = { name: 'build', mode: 'primary', permission: agentRules, options: {} };
    setState(storePath('agents', [agent]));
    setState(storePath('allAgents', [agent]));
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    mocks.loadSessionRules.mockResolvedValue([denial]);
    // The server still enforces the rule, so the panel must not claim that it is gone.
    mocks.saveSessionRules.mockResolvedValue([denial]);
    cleanup = render(() => <PermissionSettingsPanel />, container);
    flushSolid();
    await flush();
    flushSolid();

    const sessionSection = [
      ...container.querySelectorAll<HTMLElement>('.permission-config-section'),
    ].find((section) => section.querySelector('h2')?.textContent === 'Current session rules')!;
    expect(sessionSection.textContent).toContain('keeps deny rules');
    sessionSection.querySelector<HTMLButtonElement>('[aria-label="Remove rule"]')!.click();
    flushSolid();
    expect(sessionSection.querySelectorAll('.permission-config-rule')).toHaveLength(0);
    clickButton(bar(), 'Save changes');
    await settle();

    expect(mocks.saveSessionRules).toHaveBeenCalledWith('session-1', [], {
      directory: '/repo',
      defaultPermission: agentRules,
    });
    expect(
      sessionSection.querySelector<HTMLInputElement>('input[aria-label="Pattern"]')?.value
    ).toBe('git push *');
  });

  it('adds and saves a project permission rule', async () => {
    const saved = {
      ...config,
      projectRules: [
        ...config.projectRules,
        { permission: 'websearch', pattern: '*', action: 'allow' as const },
      ],
    };
    mocks.save.mockResolvedValue(saved);
    cleanup = render(() => <PermissionSettingsPanel />, container);
    flushSolid();
    await flush();
    flushSolid();

    container.querySelector<HTMLButtonElement>('.permission-config-add')?.click();
    flushSolid();
    const names = container.querySelectorAll<HTMLInputElement>(
      'input[aria-label="Permission name"]'
    );
    names[1]!.value = 'websearch';
    names[1]!.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();
    const patterns = container.querySelectorAll<HTMLInputElement>('input[aria-label="Pattern"]');
    expect(patterns[1]?.value).toBe('*');
    expect(patterns[1]?.disabled).toBe(true);
    const actions = container.querySelectorAll<HTMLButtonElement>(
      '.permission-config-action-button'
    );
    actions[1]!.click();
    flushSolid();
    actions[1]!.parentElement?.querySelector<HTMLButtonElement>('[data-action="allow"]')?.click();
    flushSolid();
    container.querySelector<HTMLButtonElement>('.permission-settings-save')?.click();
    flushSolid();
    await flush();
    flushSolid();

    expect(mocks.save).toHaveBeenCalledWith([
      { permission: 'bash', pattern: 'git status*', action: 'allow' },
      { permission: 'websearch', pattern: '*', action: 'allow' },
    ]);
  });

  it('shows one bar only while a layer has unsaved edits, and saves each layer separately', async () => {
    activateSession();
    setState(storePath('serverStatus', { state: 'running', apiVersion: 2, url: 'http://a' }));
    mocks.loadSessionRules.mockResolvedValue([
      { permission: 'bash', pattern: 'npm test *', action: 'allow' },
    ]);
    mocks.loadServerMemory.mockResolvedValue({
      supported: true,
      rules: [{ id: 'saved-1', permission: 'bash', pattern: 'git *', editable: true }],
    });
    const order: string[] = [];
    mocks.saveSessionRules.mockImplementation(async (_id: string, rules: PermissionRule[]) => {
      order.push('session');
      return rules;
    });
    mocks.updateServerMemory.mockImplementation(async () => {
      order.push('server');
      return { supported: true, rules: [] };
    });
    mocks.save.mockImplementation(async (rules) => {
      order.push('project');
      return { ...config, projectRules: rules };
    });
    mocks.saveGlobal.mockImplementation(async (rules: PermissionRule[]) => {
      order.push('global');
      return { targetPath: '/global.json', supportsPatterns: true, rules };
    });
    await mountPanel();
    expect(bar()).toBeNull();
    expect(container.querySelectorAll('.permission-settings-save')).toHaveLength(0);

    setField(findSection('Current session rules'), 'Pattern', 'npm run *');
    expect(bar()?.textContent).toContain('1 unsaved change');
    setField(findSection('Current session rules'), 'Pattern', 'npm test *');
    expect(bar()).toBeNull();

    setField(findSection('Current session rules'), 'Pattern', 'npm run *');
    clickButton(container, 'Edit server allowance');
    flushSolid();
    expect(bar()?.textContent).toContain('1 unsaved change');
    setField(findSection('Saved project approvals'), 'Saved resource pattern', 'git status *');
    setField(findSection('Project rules'), 'Pattern', 'git diff*');
    clickButton(findSection('Global config rules'), 'Remove rule');
    flushSolid();
    expect(bar()?.textContent).toContain('4 unsaved changes');

    clickButton(bar(), 'Save changes');
    await settle();
    expect(order).toEqual(['session', 'server', 'project', 'global']);
    expect(mocks.save).toHaveBeenCalledWith([
      { permission: 'bash', pattern: 'git diff*', action: 'allow' },
    ]);
    expect(mocks.saveGlobal).toHaveBeenCalledWith([]);
    expect(bar()).toBeNull();
  });

  it('discards unsaved edits from the bar without writing anything', async () => {
    await mountPanel();
    setField(findSection('Project rules'), 'Pattern', 'git diff*');
    clickButton(findSection('Project rules'), 'Add rule');
    flushSolid();
    expect(bar()?.textContent).toContain('2 unsaved changes');

    clickButton(bar(), 'Discard');
    flushSolid();
    expect(bar()).toBeNull();
    expect(findSection('Project rules').querySelectorAll('.permission-config-rule')).toHaveLength(
      1
    );
    expect(
      findSection('Project rules').querySelector<HTMLInputElement>('[aria-label="Pattern"]')?.value
    ).toBe('git status*');
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('asks before Back or another view drops unsaved edits', async () => {
    await mountPanel();
    const leave = vi.fn();
    leaveSettingsPanel(leave);
    expect(leave).toHaveBeenCalledOnce();

    setField(findSection('Project rules'), 'Pattern', 'git diff*');
    clickButton(container, 'Back');
    flushSolid();
    expect(showPermissionSettings()).toBe(true);
    expect(dialog()?.textContent).toContain('1 unsaved change');

    // Escape keeps the edits and must not reach the chat's own Escape handler.
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.body.dispatchEvent(escape);
    flushSolid();
    expect(escape.defaultPrevented).toBe(true);
    expect(dialog()).toBeNull();
    expect(bar()?.textContent).toContain('1 unsaved change');

    leaveSettingsPanel(leave);
    flushSolid();
    expect(leave).toHaveBeenCalledOnce();
    clickButton(dialog(), 'Discard');
    flushSolid();
    expect(leave).toHaveBeenCalledTimes(2);
    expect(dialog()).toBeNull();
    expect(bar()).toBeNull();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('leaves after saving, and stays with the edit when saving fails', async () => {
    mocks.save.mockRejectedValueOnce(new Error('Config is read-only'));
    await mountPanel();
    setField(findSection('Project rules'), 'Pattern', 'git diff*');
    clickButton(container, 'Back');
    flushSolid();
    clickButton(dialog(), 'Save changes');
    await settle();
    expect(showPermissionSettings()).toBe(true);
    expect(dialog()).toBeNull();
    expect(bar()?.textContent).toContain('Could not save');
    expect(findSection('Project rules').querySelector('[role="alert"]')?.textContent).toBe(
      'Config is read-only'
    );
    expect(
      findSection('Project rules').querySelector<HTMLInputElement>('[aria-label="Pattern"]')?.value
    ).toBe('git diff*');

    clickButton(container, 'Back');
    flushSolid();
    clickButton(dialog(), 'Save changes');
    await settle();
    expect(mocks.save).toHaveBeenCalledTimes(2);
    expect(showPermissionSettings()).toBe(false);
  });

  /** Opens the panel with one unsaved, complete edit in every layer and returns their writes. */
  async function editEveryLayer() {
    setState(storePath('serverStatus', { state: 'running', apiVersion: 2, url: 'http://a' }));
    activateSession();
    mocks.loadSessionRules.mockResolvedValue([
      { permission: 'bash', pattern: 'npm test *', action: 'allow' },
    ]);
    mocks.loadServerMemory.mockResolvedValue({
      supported: true,
      rules: [
        {
          id: 'saved-1',
          projectID: 'project-1',
          permission: 'bash',
          pattern: 'git status *',
          editable: true,
        },
      ],
    });
    mocks.updateServerMemory.mockResolvedValueOnce({ supported: true, rules: [] });
    mocks.saveGlobal.mockResolvedValueOnce({
      targetPath: '/global.json',
      supportsPatterns: true,
      rules: [],
    });
    const writes = [mocks.saveSessionRules, mocks.updateServerMemory, mocks.save, mocks.saveGlobal];
    await mountPanel();
    for (const title of ['Current session rules', 'Project rules', 'Global config rules'])
      setField(findSection(title), 'Pattern', 'edited *');
    clickButton(container, 'Edit server allowance');
    flushSolid();
    setField(container, 'Saved resource pattern', 'edited *');
    return writes;
  }

  it.each(['Current session rules', 'Project rules', 'Global config rules'])(
    'writes no layer while any edited rule is incomplete: %s',
    async (incomplete) => {
      const writes = await editEveryLayer();
      clickButton(findSection(incomplete), 'Add rule');
      flushSolid();

      clickButton(bar(), 'Save changes');
      await settle();
      for (const write of writes) expect(write).not.toHaveBeenCalled();
      expect(findSection(incomplete).textContent).toContain(
        'Every rule needs a permission name and pattern'
      );

      // Without the incomplete rule, the same edits reach every layer.
      const added = findSection(incomplete).querySelectorAll('.permission-config-rule')[1]!;
      clickButton(added, 'Remove rule');
      flushSolid();
      clickButton(bar(), 'Save changes');
      await settle();
      for (const write of writes) expect(write).toHaveBeenCalledOnce();
    }
  );

  it.each(['Saved permission name', 'Saved resource pattern'])(
    'writes no layer while an edited saved approval is incomplete: %s',
    async (field) => {
      const writes = await editEveryLayer();
      setField(container, field, ' ');

      clickButton(bar(), 'Save changes');
      await settle();
      for (const write of writes) expect(write).not.toHaveBeenCalled();
      expect(container.textContent).toContain(
        'Every saved rule needs a permission name and pattern'
      );

      // Once it is complete, the same edits reach every layer.
      setField(container, field, 'completed');
      clickButton(bar(), 'Save changes');
      await settle();
      for (const write of writes) expect(write).toHaveBeenCalledOnce();
      expect(container.textContent).not.toContain('Every saved rule needs');
    }
  );

  it('clears the complaint about an incomplete saved approval once the edits are undone', async () => {
    await editEveryLayer();
    clickButton(bar(), 'Discard');
    flushSolid();
    clickButton(container, 'Edit server allowance');
    flushSolid();
    setField(container, 'Saved resource pattern', '');
    clickButton(bar(), 'Save changes');
    await settle();
    expect(container.textContent).toContain('Every saved rule needs a permission name and pattern');

    setField(container, 'Saved resource pattern', 'git status *');
    expect(bar()).toBeNull();
    expect(container.textContent).not.toContain('Every saved rule needs');
  });

  it('clears the complaint about an incomplete rule once the edits are undone', async () => {
    activateSession();
    await mountPanel();
    setField(findSection('Project rules'), 'Pattern', 'git diff*');
    clickButton(findSection('Current session rules'), 'Add rule');
    flushSolid();
    clickButton(bar(), 'Save changes');
    await settle();
    expect(findSection('Current session rules').querySelector('[role="alert"]')).not.toBeNull();

    clickButton(findSection('Current session rules'), 'Remove rule');
    setField(findSection('Project rules'), 'Pattern', 'git status*');
    expect(bar()).toBeNull();
    expect(findSection('Current session rules').querySelector('[role="alert"]')).toBeNull();
  });

  it('keeps unsaved session edits when the session refreshes and reports newer rules', async () => {
    activateSession();
    const saved: PermissionRule = { permission: 'bash', pattern: 'npm test *', action: 'allow' };
    const denial: PermissionRule = { permission: 'bash', pattern: 'git push *', action: 'deny' };
    mocks.loadSessionRules.mockResolvedValue([saved]);
    await mountPanel();
    setField(findSection('Current session rules'), 'Pattern', 'npm run *');

    activateSession('Renamed while working');
    await settle();
    expect(mocks.loadSessionRules).toHaveBeenCalledTimes(2);
    expect(
      findSection('Current session rules').querySelector<HTMLInputElement>('[aria-label="Pattern"]')
        ?.value
    ).toBe('npm run *');
    expect(findSection('Current session rules').querySelector('[role="alert"]')).toBeNull();

    mocks.loadSessionRules.mockResolvedValue([denial]);
    activateSession('Mode changed');
    await settle();
    expect(findSection('Current session rules').textContent).toContain(
      'These rules changed while you were editing'
    );
    expect(
      findSection('Current session rules').querySelector<HTMLInputElement>('[aria-label="Pattern"]')
        ?.value
    ).toBe('npm run *');
    clickButton(bar(), 'Discard');
    flushSolid();
    expect(
      findSection('Current session rules').querySelector<HTMLInputElement>('[aria-label="Pattern"]')
        ?.value
    ).toBe('git push *');
  });

  it('keeps unsaved global edits through a reconnect', async () => {
    setState(storePath('serverStatus', { state: 'running', apiVersion: 2, url: 'http://a' }));
    await mountPanel();
    setField(findSection('Global config rules'), 'Pattern', 'https://example.com/*');

    setState(storePath('serverStatus', { state: 'starting' }));
    await settle();
    expect(findSection('Global config rules')).toBeTruthy();
    setState(storePath('serverStatus', { state: 'running', apiVersion: 2, url: 'http://b' }));
    await settle();
    expect(mocks.loadGlobal).toHaveBeenCalledTimes(2);
    expect(
      findSection('Global config rules').querySelector<HTMLInputElement>('[aria-label="Pattern"]')
        ?.value
    ).toBe('https://example.com/*');
    expect(bar()?.textContent).toContain('1 unsaved change');
  });

  it('does not offer new rules on a list it could not read', async () => {
    activateSession();
    mocks.load.mockRejectedValueOnce(new Error('Config is not valid JSON'));
    mocks.loadSessionRules.mockRejectedValueOnce(new Error('Session read failed'));
    await mountPanel();
    const add = (title: string) =>
      findSection(title).querySelector<HTMLButtonElement>('.permission-config-add')!;
    expect(add('Project rules').disabled).toBe(true);
    expect(add('Current session rules').disabled).toBe(true);

    clickButton(findSection('Current session rules'), 'Retry');
    clickButton(container.querySelector('.notice.is-error'), 'Retry');
    await settle();
    expect(add('Project rules').disabled).toBe(false);
    expect(add('Current session rules').disabled).toBe(false);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('explains config it can never read without offering a retry', async () => {
    setState(
      storePath('serverStatus', { state: 'running', apiVersion: 2, url: 'http://127.0.0.1:4096' })
    );
    activateSession();
    mocks.load.mockRejectedValueOnce(new Error(CONFIG_FILES_UNAVAILABLE_MESSAGE));
    mocks.loadGlobal.mockRejectedValueOnce(new Error(CONFIG_FILES_UNAVAILABLE_MESSAGE));
    await mountPanel();

    const notice = container.querySelector('.notice.is-info')!;
    expect(notice.textContent).toContain('Project and global rules are managed on the server');
    expect(notice.querySelector('button')).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).not.toContain('attach-only');
    const titles = () => [...container.querySelectorAll('h2')].map((title) => title.textContent);
    expect(titles()).toContain('Current session rules');
    expect(titles()).not.toContain('Project rules');
    expect(titles()).not.toContain('Global config rules');

    // Varro can turn out to own the server it reconnects to.
    setState(
      storePath('serverStatus', { state: 'running', apiVersion: 2, url: 'http://127.0.0.1:4097' })
    );
    await settle();
    expect(container.querySelector('.notice.is-info')).toBeNull();
    expect(titles()).toEqual(expect.arrayContaining(['Project rules', 'Global config rules']));
  });

  it('consumes Escape only while permission suggestions are visible', async () => {
    cleanup = render(() => <PermissionSettingsPanel />, container);
    await flush();
    flushSolid();
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Permission name"]')!;
    input.value = 'ed';
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();
    expect(container.querySelector('[role="option"]')).not.toBeNull();
    const escape = () =>
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        })
      );
    expect(escape()).toBe(false);
    flushSolid();
    expect(container.querySelector('[role="option"]')).toBeNull();
    expect(escape()).toBe(true);
  });

  it('suggests known permission names while preserving free text entry', async () => {
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(500);
    cleanup = render(() => <PermissionSettingsPanel />, container);
    flushSolid();
    await flush();
    flushSolid();

    const permission = container.querySelector<HTMLInputElement>(
      'input[aria-label="Permission name"]'
    )!;
    permission.value = 'ed';
    permission.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();

    const editOption = [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(
      (option) => option.textContent === 'edit'
    );
    expect(editOption).toBeInstanceOf(HTMLButtonElement);
    editOption?.dispatchEvent(new MouseEvent('mouseenter'));
    flushSolid();
    expect(container.querySelector('.permission-name-details')?.classList).toContain('right');
    expect(container.querySelector('.permission-name-details')?.textContent).toContain(
      'Creates, updates, or removes files.'
    );
    editOption?.click();
    flushSolid();
    expect(permission.value).toBe('edit');

    permission.value = 'mcp_custom_permission';
    permission.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();
    expect(permission.value).toBe('mcp_custom_permission');
    expect(container.querySelector('[role="listbox"]')).toBeNull();
  });

  it('shows permission descriptions when hovering policy chips', async () => {
    vi.useFakeTimers();
    cleanup = render(() => <PermissionSettingsPanel />, container);
    flushSolid();
    await flush();
    flushSolid();

    const bashChip = [
      ...container.querySelectorAll<HTMLElement>('.permission-rule-chips code'),
    ].find((chip) => chip.textContent === 'bash');
    bashChip?.dispatchEvent(new MouseEvent('mouseenter'));
    flushSolid();
    await vi.advanceTimersByTimeAsync(1_000);
    flushSolid();

    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      'Runs commands in a shell.'
    );
  });

  it('uses a custom action dropdown', async () => {
    cleanup = render(() => <PermissionSettingsPanel />, container);
    flushSolid();
    await flush();
    flushSolid();

    expect(container.querySelector('select[aria-label="Action"]')).toBeNull();
    const trigger = container.querySelector<HTMLButtonElement>('.permission-config-action-button')!;
    trigger.click();
    flushSolid();
    const options = trigger.parentElement?.querySelectorAll<HTMLButtonElement>('[data-action]');
    expect([...options!].map((option) => option.textContent?.trim())).toEqual([
      'Allow',
      'Ask',
      'Deny',
    ]);
    trigger.parentElement?.querySelector<HTMLButtonElement>('[data-action="ask"]')?.click();
    flushSolid();
    expect(trigger.textContent?.trim()).toBe('Ask');
  });
});
