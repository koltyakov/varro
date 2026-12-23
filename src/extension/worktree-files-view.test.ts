/* oxlint-disable anti-slop/no-module-mocking, anti-slop/no-unknown-parameters -- This provider test supplies a minimal extension-host tree API fake. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  const refreshHandlers = new Map<string, () => void>();
  const treeView = { description: '', dispose: vi.fn() };
  return {
    refreshHandlers,
    treeView,
    commands: {
      executeCommand: vi.fn((..._args: unknown[]) => Promise.resolve()),
      registerCommand: vi.fn((id: string, handler: () => void) => {
        refreshHandlers.set(id, handler);
        return { dispose: vi.fn() };
      }),
    },
    workspace: {
      // SAFETY: The mocked workspace exposes these test fixture folders to the provider.
      workspaceFolders: [] as Array<{ uri: { fsPath: string } }>,
      onDidChangeWorkspaceFolders: vi.fn((_listener: () => void) => ({ dispose: vi.fn() })),
      fs: {
        readDirectory: vi.fn(),
      },
    },
    window: {
      createTreeView: vi.fn(() => treeView),
    },
    EventEmitter: class {
      private readonly listeners: Array<(value: unknown) => void> = [];
      readonly event = (listener: (value: unknown) => void) => {
        this.listeners.push(listener);
        return { dispose: vi.fn() };
      };
      fire(value?: unknown) {
        for (const listener of this.listeners) listener(value);
      }
      dispose = vi.fn();
    },
    TreeItem: class {
      resourceUri?: unknown;
      command?: unknown;
      constructor(
        public readonly label: unknown,
        public readonly collapsibleState: number
      ) {}
    },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    FileType: { File: 1, Directory: 2 },
    Uri: {
      file: vi.fn((fsPath: string) => ({ fsPath })),
      joinPath: vi.fn((base: { fsPath: string }, name: string) => ({
        fsPath: `${base.fsPath}/${name}`,
      })),
    },
    logger: { warn: vi.fn() },
  };
});

vi.mock('vscode', () => ({
  EventEmitter: state.EventEmitter,
  TreeItem: state.TreeItem,
  TreeItemCollapsibleState: state.TreeItemCollapsibleState,
  FileType: state.FileType,
  Uri: state.Uri,
  commands: state.commands,
  window: state.window,
  workspace: state.workspace,
}));
vi.mock('./logger', () => ({ logger: state.logger }));

import { WorktreeFilesView } from './worktree-files-view';

beforeEach(() => {
  vi.clearAllMocks();
  state.treeView.description = '';
  state.workspace.workspaceFolders = [];
});

describe('WorktreeFilesView', () => {
  it('shows an authorized worktree and lazily lists and opens its files', async () => {
    state.workspace.fs.readDirectory
      .mockResolvedValueOnce([
        ['README.md', state.FileType.File],
        ['src', state.FileType.Directory],
        ['.git', state.FileType.File],
      ])
      .mockResolvedValueOnce([['app.ts', state.FileType.File]]);
    const view = new WorktreeFilesView();

    await view.show('/worktrees/feature');

    expect(state.treeView.description).toBe('feature');
    expect(state.commands.executeCommand).toHaveBeenCalledWith(
      'setContext',
      'varro:worktreeFilesOpen',
      true
    );
    expect(state.commands.executeCommand).toHaveBeenCalledWith('varro.worktreeFiles.focus');
    expect(state.window.createTreeView).toHaveBeenCalledWith('varro.worktreeFiles', {
      treeDataProvider: view,
    });

    const children = await view.getChildren();
    expect(children.map((node) => [node.name, node.directory])).toEqual([
      ['src', true],
      ['README.md', false],
    ]);
    const folderItem = view.getTreeItem(children[0]!);
    expect(folderItem.collapsibleState).toBe(state.TreeItemCollapsibleState.Collapsed);
    expect(folderItem.command).toBeUndefined();
    const fileItem = view.getTreeItem(children[1]!);
    expect(fileItem.resourceUri).toEqual(children[1]!.uri);
    expect(fileItem.command).toEqual({
      command: 'vscode.open',
      title: 'Open',
      arguments: [children[1]!.uri],
    });

    expect(await view.getChildren(children[0]!)).toEqual([
      {
        uri: { fsPath: '/worktrees/feature/src/app.ts' },
        name: 'app.ts',
        directory: false,
      },
    ]);
    expect(state.workspace.fs.readDirectory).toHaveBeenLastCalledWith({
      fsPath: '/worktrees/feature/src',
    });

    const changed = vi.fn();
    view.onDidChangeTreeData(changed);
    state.refreshHandlers.get('varro.worktreeFiles.refresh')?.();
    expect(changed).toHaveBeenCalledOnce();
    view.dispose();
    expect(state.treeView.dispose).toHaveBeenCalledOnce();
  });

  it('stays hidden for a folder inside the VS Code workspace and hides when it joins', async () => {
    state.workspace.workspaceFolders = [{ uri: { fsPath: '/repo' } }];
    const view = new WorktreeFilesView();

    await view.show('/repo/packages/app');
    expect(state.commands.executeCommand).toHaveBeenCalledWith(
      'setContext',
      'varro:worktreeFilesOpen',
      false
    );
    expect(state.commands.executeCommand).not.toHaveBeenCalledWith('varro.worktreeFiles.focus');

    await view.show('/worktrees/feature');
    state.workspace.workspaceFolders = [{ uri: { fsPath: '/worktrees/feature' } }];
    const listener = state.workspace.onDidChangeWorkspaceFolders.mock.calls.at(-1)?.[0];
    listener?.();
    await Promise.resolve();
    expect(state.commands.executeCommand).toHaveBeenLastCalledWith(
      'setContext',
      'varro:worktreeFilesOpen',
      false
    );
  });
});
