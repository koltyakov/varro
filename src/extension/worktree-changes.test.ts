/* oxlint-disable anti-slop/no-module-mocking -- The helper is tested at the VS Code extension-host boundary. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Repository {
  id: string;
  rootUri: { fsPath: string };
  ui: { selected: boolean };
  visible: boolean;
}

const TOGGLE = 'workbench.scm.action.toggleRepositoryVisibility.';

const host = vi.hoisted(() => ({
  gitAvailable: true,
  selectionMode: 'single',
  commandsRegistered: true,
  repositories: Array.of<Repository>(),
  openRepository: vi.fn<(uri: { fsPath: string }) => Promise<Repository | null>>(),
  executeCommand: vi.fn<(command: string) => Promise<void>>(),
  showInformationMessage: vi.fn<(message: string, action: string) => Promise<string | undefined>>(),
}));

vi.mock('vscode', () => {
  const api = {
    get repositories() {
      return host.repositories;
    },
    openRepository: host.openRepository,
  };
  return {
    extensions: {
      getExtension: () =>
        host.gitAvailable
          ? { isActive: true, exports: { enabled: true, getAPI: () => api } }
          : undefined,
    },
    Uri: { file: (fsPath: string) => ({ fsPath }) },
    commands: {
      executeCommand: host.executeCommand,
      getCommands: async () =>
        host.commandsRegistered ? host.repositories.map(({ id }) => `${TOGGLE}${id}`) : [],
    },
    window: { showInformationMessage: host.showInformationMessage },
    workspace: { getConfiguration: () => ({ get: () => host.selectionMode }) },
  };
});

import { showWorktreeChanges } from './worktree-changes';

function repository(id: string, fsPath: string, visible = false): Repository {
  return { id, rootUri: { fsPath }, ui: { selected: visible }, visible };
}

/** Like VS Code's single-repository view: toggling the visible repository leaves it empty. */
function toggle(id: string) {
  const target = host.repositories.find((item) => item.id === id)!;
  const show = !target.visible;
  const hadVisible = host.repositories.some((item) => item.visible);
  for (const item of host.repositories) item.visible = show && item === target;
  // VS Code only moves the selection when it hides the selected repository.
  if (show && hadVisible) {
    for (const item of host.repositories) item.ui.selected = item === target;
  }
}

const visibleRoots = () =>
  host.repositories.filter((item) => item.visible).map((item) => item.rootUri.fsPath);
const toggled = () =>
  host.executeCommand.mock.calls.flatMap(([command]) =>
    command.startsWith(TOGGLE) ? [command.slice(TOGGLE.length)] : []
  );

async function showChanges(directory: string) {
  const result = showWorktreeChanges(directory);
  await vi.runAllTimersAsync();
  await result;
}

describe('showWorktreeChanges', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    host.gitAvailable = true;
    host.selectionMode = 'single';
    host.commandsRegistered = true;
    host.repositories = [repository('scm0', '/repo', true)];
    host.executeCommand.mockReset().mockImplementation(async (command) => {
      if (command.startsWith(TOGGLE)) toggle(command.slice(TOGGLE.length));
    });
    host.showInformationMessage.mockReset().mockResolvedValue(undefined);
    host.openRepository.mockReset().mockImplementation(async ({ fsPath }) => {
      const open = host.repositories.find((item) => item.rootUri.fsPath === fsPath);
      if (open) return open;
      const added = repository(`scm${host.repositories.length}`, fsPath);
      host.repositories.push(added);
      return added;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('switches a single-repository view to a newly opened worktree', async () => {
    await showChanges('/worktrees/feature');
    expect(host.executeCommand).toHaveBeenNthCalledWith(1, 'workbench.view.scm');
    expect(toggled()).toEqual(['scm1']);
    expect(visibleRoots()).toEqual(['/worktrees/feature']);
    expect(host.showInformationMessage).not.toHaveBeenCalled();
  });

  it('does not toggle a worktree that is already selected', async () => {
    host.repositories = [
      repository('scm0', '/repo'),
      repository('scm1', '/worktrees/feature', true),
    ];
    await showChanges('/worktrees/feature');
    expect(toggled()).toEqual([]);
    expect(host.showInformationMessage).not.toHaveBeenCalled();
  });

  it('offers the Repositories view instead of guessing when the worktree was already open', async () => {
    host.repositories.push(
      repository('scm1', '/worktrees/feature'),
      repository('scm2', '/worktrees/other')
    );
    host.showInformationMessage.mockResolvedValue('Show Repositories');
    await showChanges('/worktrees/feature');
    expect(toggled()).toEqual([]);
    expect(visibleRoots()).toEqual(['/repo']);
    expect(host.showInformationMessage).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('"feature"'),
      'Show Repositories'
    );
    expect(host.executeCommand).toHaveBeenLastCalledWith('workbench.scm.repositories.focus');
  });

  it('does not guess when another repository opens at the same time', async () => {
    host.openRepository.mockImplementation(async ({ fsPath }) => {
      const added = repository('scm2', fsPath);
      host.repositories.push(repository('scm1', '/worktrees/other'), added);
      return added;
    });
    await showChanges('/worktrees/feature');
    expect(toggled()).toEqual([]);
    expect(visibleRoots()).toEqual(['/repo']);
    expect(host.showInformationMessage).toHaveBeenCalledOnce();
  });

  it('does not guess when the view has not registered its commands', async () => {
    host.commandsRegistered = false;
    await showChanges('/worktrees/feature');
    expect(toggled()).toEqual([]);
    expect(host.showInformationMessage).toHaveBeenCalledOnce();
  });

  it('leaves the first repository visible when VS Code selects it late', async () => {
    host.repositories = [];
    host.openRepository.mockImplementation(async ({ fsPath }) => {
      const added = repository('scm0', fsPath);
      added.visible = true;
      host.repositories.push(added);
      setTimeout(() => (added.ui.selected = true), 100);
      return added;
    });
    await showChanges('/worktrees/feature');
    expect(toggled()).toEqual([]);
    expect(visibleRoots()).toEqual(['/worktrees/feature']);
    expect(host.showInformationMessage).not.toHaveBeenCalled();
  });

  it('keeps the multi-repository view as it is', async () => {
    host.selectionMode = 'multiple';
    await showChanges('/worktrees/feature');
    expect(host.executeCommand).toHaveBeenCalledExactlyOnceWith('workbench.view.scm');
    expect(host.showInformationMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['nothing', null],
    ['a containing repository', repository('scm0', '/repo', true)],
  ])('fails when Git returns %s', async (_name, returned) => {
    host.openRepository.mockResolvedValue(returned);
    const result = expect(showWorktreeChanges('/repo/worktrees/feature')).rejects.toThrow(
      'could not be opened in Source Control'
    );
    await vi.runAllTimersAsync();
    await result;
    expect(toggled()).toEqual([]);
  });

  it('fails when the built-in Git extension is unavailable', async () => {
    host.gitAvailable = false;
    await expect(showWorktreeChanges('/worktrees/feature')).rejects.toThrow(
      'built-in Git extension is unavailable'
    );
  });
});
