/* oxlint-disable anti-slop/no-module-mocking -- The helper is tested at the VS Code extension-host boundary. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface GitRepositoryStub {
  rootUri: { fsPath: string };
  ui?: { selected: boolean };
}

interface GitExports {
  enabled: boolean;
  getAPI(version: 1): {
    openRepository(uri: { fsPath: string }): Promise<GitRepositoryStub | null>;
  };
}

interface GitExtensionStub {
  isActive: boolean;
  activate: () => Promise<GitExports>;
  exports: GitExports;
}

interface HostState {
  extension: GitExtensionStub | null;
  selectionMode: string;
  commands: string[];
  current: GitRepositoryStub | null;
}

const host = vi.hoisted(() => {
  const state: HostState = {
    extension: null,
    selectionMode: 'single',
    commands: [],
    current: null,
  };
  return {
    state,
    executeCommand: vi.fn<(command: string, ...args: unknown[]) => Promise<void>>(async () => {}),
    getCommands: vi.fn(async () => host.state.commands),
  };
});

vi.mock('vscode', () => ({
  extensions: { getExtension: () => host.state.extension },
  Uri: {
    file: (fsPath: string) => ({ fsPath, toString: () => `file://${fsPath}` }),
  },
  commands: { executeCommand: host.executeCommand, getCommands: host.getCommands },
  workspace: {
    getConfiguration: () => ({
      get: (key: string) =>
        key === 'repositories.selectionMode' ? host.state.selectionMode : undefined,
    }),
  },
}));

import { showWorktreeChanges } from './worktree-changes';

function gitExtension(
  openRepository: (uri: { fsPath: string }) => Promise<GitRepositoryStub | null>
): GitExtensionStub {
  const api = { openRepository };
  const exports: GitExports = { enabled: true, getAPI: () => api };
  return { isActive: true, activate: vi.fn(async () => exports), exports };
}

describe('showWorktreeChanges', () => {
  beforeEach(() => {
    host.state.extension = null;
    host.state.selectionMode = 'single';
    host.state.commands = ['workbench.scm.action.toggleRepositoryVisibility.scm1'];
    host.state.current = null;
    host.executeCommand.mockReset();
    host.executeCommand.mockImplementation(async (command: string) => {
      if (command.startsWith('workbench.scm.action.toggleRepositoryVisibility.')) {
        if (host.state.current?.ui) host.state.current.ui.selected = true;
      }
    });
    host.getCommands.mockClear();
  });

  it('opens the worktree repository and switches a single-repository view to it', async () => {
    const openRepository = vi.fn(async () => {
      host.state.commands.push('workbench.scm.action.toggleRepositoryVisibility.scm2');
      host.state.current = {
        rootUri: { fsPath: '/worktrees/feature' },
        ui: { selected: false },
      };
      return host.state.current;
    });
    host.state.extension = gitExtension(openRepository);
    await showWorktreeChanges('/worktrees/feature');
    expect(openRepository).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ fsPath: '/worktrees/feature' })
    );
    expect(host.executeCommand.mock.calls).toEqual([
      ['workbench.view.scm'],
      ['workbench.scm.action.toggleRepositoryVisibility.scm2'],
    ]);
  });

  it('does not toggle a repository that is already selected', async () => {
    host.state.extension = gitExtension(async () => {
      host.state.commands.push('workbench.scm.action.toggleRepositoryVisibility.scm2');
      return { rootUri: { fsPath: '/worktrees/feature' }, ui: { selected: true } };
    });
    await showWorktreeChanges('/worktrees/feature');
    expect(host.executeCommand).toHaveBeenCalledExactlyOnceWith('workbench.view.scm');
  });

  it('keeps the multi-repository view as it is', async () => {
    host.state.selectionMode = 'multiple';
    host.state.extension = gitExtension(async () => ({
      rootUri: { fsPath: '/worktrees/feature' },
      ui: { selected: false },
    }));
    await showWorktreeChanges('/worktrees/feature');
    expect(host.executeCommand).toHaveBeenCalledExactlyOnceWith('workbench.view.scm');
  });

  it('fails when the worktree cannot be opened', async () => {
    host.state.extension = gitExtension(async () => null);
    await expect(showWorktreeChanges('/worktrees/missing')).rejects.toThrow(
      'could not be opened in Source Control'
    );
    expect(host.executeCommand).toHaveBeenCalledExactlyOnceWith('workbench.view.scm');
  });

  it('fails when the built-in Git extension is unavailable', async () => {
    await expect(showWorktreeChanges('/worktrees/feature')).rejects.toThrow(
      'built-in Git extension is unavailable'
    );
  });
});
