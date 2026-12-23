/* oxlint-disable anti-slop/no-module-mocking -- The view is tested against a minimal extension-host tree, watcher, and filesystem fake. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => {
  class FileSystemError extends Error {
    constructor(readonly code: string) {
      super(code);
    }
  }
  interface TreeViewFake {
    description?: string;
    message?: string;
    dispose: () => void;
  }
  type Entry = [name: string, type: number];
  type Watcher = {
    folder: string;
    disposed: boolean;
    created: () => void;
    deleted: (path: string) => void;
  };
  const workspaceFolders: Array<{ uri: { fsPath: string } }> = [];
  const watchers: Watcher[] = [];
  const view: TreeViewFake = {
    dispose: vi.fn(),
  };
  return {
    FileSystemError,
    folders: new Map<string, Entry[]>(),
    unreadable: new Set<string>(),
    workspaceFolders,
    workspaceChanged: () => {},
    commands: new Map<string, () => Promise<void>>(),
    executeCommand: vi.fn<(command: string, ...args: (string | boolean)[]) => Promise<void>>(
      async () => {}
    ),
    changed: vi.fn(),
    view,
    watchers,
  };
});

vi.mock('./logger', () => ({ logger: { warn: vi.fn() } }));
vi.mock('vscode', () => {
  const file = (fsPath: string) => ({ fsPath, toString: () => `file://${fsPath}` });
  type Uri = ReturnType<typeof file>;
  return {
    FileSystemError: host.FileSystemError,
    FileType: { File: 1, Directory: 2, SymbolicLink: 64 },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1 },
    TreeItem: class {
      constructor(
        readonly resourceUri: Uri,
        readonly collapsibleState: number
      ) {}
    },
    EventEmitter: class {
      event = vi.fn();
      fire = host.changed;
      dispose = vi.fn();
    },
    RelativePattern: class {
      constructor(
        readonly base: Uri,
        readonly pattern: string
      ) {}
    },
    Uri: { file, joinPath: (base: Uri, name: string) => file(`${base.fsPath}/${name}`) },
    commands: {
      executeCommand: host.executeCommand,
      registerCommand: (id: string, run: () => Promise<void>) => {
        host.commands.set(id, run);
        return { dispose: () => host.commands.delete(id) };
      },
    },
    window: { createTreeView: () => host.view },
    workspace: {
      get workspaceFolders() {
        return host.workspaceFolders;
      },
      onDidChangeWorkspaceFolders: (listener: () => void) => {
        host.workspaceChanged = listener;
        return { dispose: vi.fn() };
      },
      createFileSystemWatcher: ({ base }: { base: Uri }) => {
        const watcher = {
          folder: base.fsPath,
          disposed: false,
          created: () => {},
          deleted: (_path: string) => {},
        };
        host.watchers.push(watcher);
        return {
          onDidCreate: (listener: () => void) => {
            watcher.created = listener;
          },
          onDidDelete: (listener: (uri: Uri) => void) => {
            watcher.deleted = (path) => listener(file(path));
          },
          dispose: () => {
            watcher.disposed = true;
          },
        };
      },
      fs: {
        stat: async ({ fsPath }: Uri) => {
          if (!host.folders.has(fsPath)) throw new host.FileSystemError('FileNotFound');
          return {};
        },
        readDirectory: async ({ fsPath }: Uri) => {
          if (host.unreadable.has(fsPath)) throw new host.FileSystemError('NoPermissions');
          const entries = host.folders.get(fsPath);
          if (!entries) throw new host.FileSystemError('FileNotFound');
          return entries;
        },
      },
    },
  };
});

import { WorktreeFilesView } from './worktree-files-view';

const ROOT = '/worktrees/feature';
const FILE = 1;
const FOLDER = 2;

function watched() {
  return host.watchers.filter((watcher) => !watcher.disposed).map((watcher) => watcher.folder);
}

function openContext() {
  return host.executeCommand.mock.calls
    .filter(([command, key]) => command === 'setContext' && key === 'varro:worktreeFilesOpen')
    .at(-1)?.[2];
}

describe('WorktreeFilesView', () => {
  let view: WorktreeFilesView;

  beforeEach(() => {
    vi.useFakeTimers();
    host.folders.clear();
    host.folders.set(ROOT, [
      ['README.md', FILE],
      ['src', FOLDER],
      ['.git', FILE],
      ['app.ts', FILE],
    ]);
    host.folders.set(`${ROOT}/src`, [['main.ts', FILE]]);
    host.unreadable.clear();
    host.workspaceFolders = [{ uri: { fsPath: '/repo' } }];
    host.watchers.length = 0;
    host.changed.mockClear();
    host.executeCommand.mockClear();
    view = new WorktreeFilesView();
  });

  afterEach(async () => {
    await view.dispose();
    vi.useRealTimers();
  });

  it('lists folders first, hides Git metadata, and opens files on click', async () => {
    await view.show(ROOT);
    expect(host.view.description).toBe('feature');
    expect(openContext()).toBe(true);
    expect(host.executeCommand).toHaveBeenLastCalledWith('varro.worktreeFiles.focus');

    const files = await view.getChildren();
    expect(files.map((file) => file.uri.fsPath)).toEqual([
      `${ROOT}/src`,
      `${ROOT}/app.ts`,
      `${ROOT}/README.md`,
    ]);
    const [folder, file] = files.map((entry) => view.getTreeItem(entry));
    expect(folder).toMatchObject({ collapsibleState: 1, id: `file://${ROOT}/src` });
    expect(folder!.command).toBeUndefined();
    expect(file).toMatchObject({
      collapsibleState: 0,
      command: { command: 'vscode.open', arguments: [files[1]!.uri] },
    });
  });

  it('watches only listed folders and refreshes once per burst of changes', async () => {
    await view.show(ROOT);
    const [src] = await view.getChildren();
    expect(watched()).toEqual([ROOT]);
    await view.getChildren(src);
    expect(watched()).toEqual([ROOT, `${ROOT}/src`]);

    host.changed.mockClear();
    host.watchers[1]!.created();
    await vi.advanceTimersByTimeAsync(150);
    host.watchers[1]!.created();
    await vi.advanceTimersByTimeAsync(50);
    expect(host.changed).toHaveBeenCalledOnce();

    host.folders.delete(`${ROOT}/src`);
    host.watchers[0]!.deleted(`${ROOT}/src`);
    expect(watched()).toEqual([ROOT]);
  });

  it('closes when the worktree is deleted', async () => {
    await view.show(ROOT);
    await view.getChildren();
    host.folders.clear();
    host.watchers[0]!.deleted(`${ROOT}/README.md`);
    await vi.advanceTimersByTimeAsync(200);
    expect(openContext()).toBe(false);
    expect(watched()).toEqual([]);
    expect(await view.getChildren()).toEqual([]);
  });

  it('releases a worktree before removal but keeps an unrelated one open', async () => {
    await view.show(ROOT);
    await view.getChildren();
    await view.closeWithin('/worktrees/other');
    expect(openContext()).toBe(true);
    await view.closeWithin(ROOT);
    expect(openContext()).toBe(false);
    expect(watched()).toEqual([]);
  });

  it('switches worktrees without listing or watching the previous one', async () => {
    host.folders.set('/worktrees/other', []);
    await view.show(ROOT);
    const [src] = await view.getChildren();
    await view.show('/worktrees/other');
    expect(watched()).toEqual([]);
    expect(await view.getChildren(src)).toEqual([]);
    expect(watched()).toEqual([]);
    expect(host.view.description).toBe('other');
  });

  it('closes from its title action and when the folder joins the workspace', async () => {
    await view.show(ROOT);
    await host.commands.get('varro.worktreeFiles.close')!();
    expect(openContext()).toBe(false);

    await view.show(ROOT);
    host.workspaceFolders = [{ uri: { fsPath: ROOT } }];
    host.workspaceChanged();
    expect(openContext()).toBe(false);
  });

  it('explains why a folder cannot be shown', async () => {
    await expect(view.show('/repo/packages/app')).rejects.toThrow('already open in the Explorer');
    await expect(view.show('/worktrees/gone')).rejects.toThrow('no longer exists');
    expect(openContext()).toBeUndefined();

    host.unreadable.add(ROOT);
    await view.show(ROOT);
    expect(await view.getChildren()).toEqual([]);
    expect(host.view.message).toBe('Could not read this folder.');
    host.unreadable.clear();
    await host.commands.get('varro.worktreeFiles.refresh')!();
    expect(await view.getChildren()).toHaveLength(3);
    expect(host.view.message).toBeUndefined();
  });

  it('hides the section on dispose', async () => {
    await view.show(ROOT);
    await view.getChildren();
    await view.dispose();
    expect(openContext()).toBe(false);
    expect(watched()).toEqual([]);
    expect(host.commands.size).toBe(0);
  });
});
