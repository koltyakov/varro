/* oxlint-disable anti-slop/no-module-mocking, anti-slop/require-safety-comment-for-type-assertion -- The view is tested against a minimal extension-host tree, watcher, and filesystem fake with controlled fixture shapes. */
import { matchesGlob, relative } from 'path';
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
    visible: boolean;
    dispose: () => void;
    reveal: ReturnType<typeof vi.fn>;
  }
  interface PickerFake {
    title?: string;
    placeholder?: string;
    matchOnDescription?: boolean;
    busy?: boolean;
    items: unknown[];
    selectedItems: unknown[];
    shown: boolean;
    hidden: boolean;
    disposed: boolean;
    show: () => void;
    hide: () => void;
    dispose: () => void;
    onDidAccept: (listener: () => void) => { dispose: () => void };
    onDidHide: (listener: () => void) => { dispose: () => void };
    accept: () => void;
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
  const pickers: PickerFake[] = [];
  const createQuickPick = (): PickerFake => {
    const acceptListeners: Array<() => void> = [];
    const hideListeners: Array<() => void> = [];
    const picker: PickerFake = {
      items: [],
      selectedItems: [],
      shown: false,
      hidden: false,
      disposed: false,
      show: () => {
        picker.shown = true;
      },
      hide: () => {
        if (picker.hidden) return;
        picker.hidden = true;
        for (const listener of hideListeners) listener();
      },
      dispose: () => {
        picker.disposed = true;
      },
      onDidAccept: (listener) => {
        acceptListeners.push(listener);
        return { dispose: vi.fn() };
      },
      onDidHide: (listener) => {
        hideListeners.push(listener);
        return { dispose: vi.fn() };
      },
      accept: () => {
        for (const listener of acceptListeners) listener();
      },
    };
    pickers.push(picker);
    return picker;
  };
  const view: TreeViewFake = {
    visible: true,
    dispose: vi.fn(),
    reveal: vi.fn(async () => {}),
  };
  return {
    FileSystemError,
    folders: new Map<string, Entry[]>(),
    unreadable: new Set<string>(),
    workspaceFolders,
    workspaceChanged: () => {},
    commands: new Map<string, () => Promise<void>>(),
    executeCommand: vi.fn<(command: string, ...args: unknown[]) => Promise<void>>(async () => {}),
    changed: vi.fn(),
    view,
    watchers,
    pickers,
    createQuickPick,
    searchablePaths: undefined as Set<string> | undefined,
    statusOutput: '',
    gitError: false,
    activeTextEditor: undefined as
      | { document: { uri: { fsPath: string; scheme: string } } }
      | undefined,
    activeEditorChanged: () => {},
    autoReveal: true as boolean | string,
    showWarningMessage: vi.fn(async () => undefined),
    execFile: vi.fn(),
  };
});

vi.mock('./logger', () => ({ logger: { warn: vi.fn() } }));
vi.mock('./file-search-service', () => ({
  getGitSearchablePaths: () => Promise.resolve(host.searchablePaths),
}));
vi.mock('child_process', () => ({
  execFile: (
    command: string,
    args: string[],
    _options: { encoding: string; maxBuffer: number; timeout: number },
    callback: (error: Error | null, stdout: string) => void
  ) => {
    host.execFile(command, args);
    callback(host.gitError ? new Error('git failed') : null, host.statusOutput);
  },
}));
vi.mock('vscode', () => {
  const file = (fsPath: string) => ({ fsPath, toString: () => `file://${fsPath}` });
  type Uri = ReturnType<typeof file>;
  return {
    FileSystemError: host.FileSystemError,
    FileType: { File: 1, Directory: 2, SymbolicLink: 64 },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1 },
    QuickPickItemKind: { Default: 0, Separator: -1 },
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
    Uri: {
      file,
      joinPath: (base: Uri, ...names: string[]) => file([base.fsPath, ...names].join('/')),
    },
    commands: {
      executeCommand: host.executeCommand,
      registerCommand: (id: string, run: () => Promise<void>) => {
        host.commands.set(id, run);
        return { dispose: () => host.commands.delete(id) };
      },
    },
    window: {
      createTreeView: () => host.view,
      createQuickPick: host.createQuickPick,
      onDidChangeActiveTextEditor: (listener: () => void) => {
        host.activeEditorChanged = listener;
        return { dispose: vi.fn() };
      },
      get activeTextEditor() {
        return host.activeTextEditor;
      },
      showWarningMessage: host.showWarningMessage,
    },
    languages: {
      match: ({ pattern }: { pattern: { base: Uri; pattern: string } }, document: { uri: Uri }) =>
        matchesGlob(relative(pattern.base.fsPath, document.uri.fsPath), pattern.pattern) ? 10 : 0,
    },
    workspace: {
      get workspaceFolders() {
        return host.workspaceFolders;
      },
      onDidChangeWorkspaceFolders: (listener: () => void) => {
        host.workspaceChanged = listener;
        return { dispose: vi.fn() };
      },
      getConfiguration: () => ({
        get: (key: string) =>
          key === 'autoReveal' ? host.autoReveal : { '**/node_modules': true, '**/src': false },
      }),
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
          if (host.folders.has(fsPath)) return { type: 2 };
          const name = fsPath.slice(fsPath.lastIndexOf('/') + 1);
          const entry = host.folders
            .get(fsPath.slice(0, -name.length - 1))
            ?.find(([entryName]) => entryName === name);
          if (!entry) throw new host.FileSystemError('FileNotFound');
          return { type: entry[1] };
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

async function findFile() {
  const finding = host.commands.get('varro.worktreeFiles.find')!();
  await settle();
  const picker = host.pickers.at(-1)!;
  const items = picker.items as Array<{ label: string; detail?: string; path?: string }>;
  return {
    listed: items.map((item) => item.path ?? item.label),
    pick: async (path: string) => {
      picker.selectedItems = [items.find((item) => item.path === path)];
      picker.accept();
      await finding;
    },
  };
}

function activate(path: string, scheme = 'file') {
  host.view.reveal.mockClear();
  host.activeTextEditor = { document: { uri: { fsPath: path, scheme } } };
  host.activeEditorChanged();
}

async function settle(): Promise<void> {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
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
    host.pickers.length = 0;
    host.searchablePaths = new Set([
      'README.md',
      'app.ts',
      'deleted.ts',
      'src/main.ts',
      'src/renamed.ts',
    ]);
    host.statusOutput = '';
    host.gitError = false;
    host.activeTextEditor = undefined;
    host.activeEditorChanged = () => {};
    host.autoReveal = true;
    host.view.visible = true;
    host.view.reveal.mockClear();
    host.showWarningMessage.mockClear();
    host.execFile.mockClear();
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

  it('resolves parent folders for reveal, stopping at the worktree root', async () => {
    await view.show(ROOT);
    const [src] = await view.getChildren();
    const [main] = await view.getChildren(src);
    expect(view.getParent(src!)).toBeUndefined();
    expect(view.getParent(main!)?.uri.fsPath).toBe(`${ROOT}/src`);
  });

  it('lists changed files first and opens and reveals the picked file', async () => {
    host.statusOutput = ' M src/main.ts\0?? app.ts\0 D deleted.ts\0R  src/renamed.ts\0src/old.ts\0';
    await view.show(ROOT);
    const finding = host.commands.get('varro.worktreeFiles.find')!();
    await settle();
    const picker = host.pickers.at(-1)!;
    expect(picker).toMatchObject({
      shown: true,
      busy: false,
      title: 'Find file in feature',
      placeholder: 'Type a file name or path (ignored files are not listed)',
      matchOnDescription: true,
    });
    expect(host.execFile).toHaveBeenCalledWith(
      'git',
      expect.arrayContaining(['-C', ROOT, '--no-optional-locks'])
    );
    const items = picker.items as Array<{
      label: string;
      description?: string;
      detail?: string;
      style?: number;
      path?: string;
    }>;
    expect(items.map((item) => item.path ?? item.label)).toEqual([
      'Changed',
      'app.ts',
      'src/main.ts',
      'src/renamed.ts',
      'All files',
      'README.md',
    ]);
    expect(items.find((item) => item.path === 'app.ts')).toMatchObject({
      label: 'app.ts',
      description: 'app.ts',
      detail: 'New',
    });
    expect(items.find((item) => item.path === 'src/main.ts')).toMatchObject({
      label: 'main.ts',
      description: 'src/main.ts',
      detail: 'Modified',
    });
    expect(items.find((item) => item.path === 'src/renamed.ts')).toMatchObject({
      label: 'renamed.ts',
      description: 'src/renamed.ts',
      detail: 'Modified',
    });

    picker.selectedItems = [items.find((item) => item.path === 'src/main.ts')];
    picker.accept();
    await finding;
    expect(host.executeCommand).toHaveBeenCalledWith(
      'vscode.open',
      expect.objectContaining({ fsPath: `${ROOT}/src/main.ts` })
    );
    expect(host.view.reveal).toHaveBeenCalledWith(
      { uri: expect.objectContaining({ fsPath: `${ROOT}/src/main.ts` }), directory: false },
      { select: true, focus: false }
    );
    expect(picker.disposed).toBe(true);
  });

  it('warns when the worktree files cannot be listed', async () => {
    host.searchablePaths = undefined;
    await view.show(ROOT);
    const finding = host.commands.get('varro.worktreeFiles.find')!();
    await settle();
    const picker = host.pickers.at(-1)!;
    expect(picker.hidden).toBe(true);
    expect(host.showWarningMessage).toHaveBeenCalledWith('Could not list files in this worktree.');
    await finding;
  });

  it('reveals the active editor file only when visible and auto reveal is enabled', async () => {
    await view.show(ROOT);
    host.view.reveal.mockClear();
    activate(`${ROOT}/src/main.ts`);
    await settle();
    expect(host.view.reveal).toHaveBeenCalledWith(
      { uri: expect.objectContaining({ fsPath: `${ROOT}/src/main.ts` }), directory: false },
      { select: true, focus: false }
    );

    host.view.reveal.mockClear();
    host.view.visible = false;
    host.activeEditorChanged();
    await settle();
    expect(host.view.reveal).not.toHaveBeenCalled();

    host.view.visible = true;
    host.autoReveal = false;
    host.activeEditorChanged();
    await settle();
    expect(host.view.reveal).not.toHaveBeenCalled();
  });

  it('skips auto reveal for excluded folders, non-file editors, and focusNoScroll', async () => {
    await view.show(ROOT);
    activate(`${ROOT}/packages/app/node_modules/lib/index.js`);
    expect(host.view.reveal).not.toHaveBeenCalled();
    activate(`${ROOT}/src/main.ts`, 'git');
    expect(host.view.reveal).not.toHaveBeenCalled();
    host.autoReveal = 'focusNoScroll';
    activate(`${ROOT}/src/main.ts`);
    expect(host.view.reveal).not.toHaveBeenCalled();
  });

  it('hides only files that are gone from disk', async () => {
    host.searchablePaths = new Set([
      'both-deleted.ts',
      'deleted-by-them.ts',
      'deleted-by-us.ts',
      'kept.ts',
      'new-name.ts',
      'old-name.ts',
      'staged-then-deleted.ts',
    ]);
    host.statusOutput = [
      'DD both-deleted.ts',
      'UD deleted-by-them.ts',
      'DU deleted-by-us.ts',
      'D  kept.ts',
      ' R new-name.ts',
      'old-name.ts',
      'AD staged-then-deleted.ts',
      '?? kept.ts',
      '',
    ].join('\0');
    await view.show(ROOT);
    expect((await findFile()).listed).toEqual([
      'Changed',
      'deleted-by-them.ts',
      'deleted-by-us.ts',
      'kept.ts',
      'new-name.ts',
    ]);
  });

  it('lists files without the changed group when Git status fails', async () => {
    host.gitError = true;
    await view.show(ROOT);
    expect((await findFile()).listed).toEqual([
      'app.ts',
      'deleted.ts',
      'README.md',
      'src/main.ts',
      'src/renamed.ts',
    ]);
    expect(host.showWarningMessage).not.toHaveBeenCalled();
  });

  it('explains when the picked entry is a folder or no longer exists', async () => {
    host.folders.set(`${ROOT}/vendor/lib`, []);
    host.searchablePaths = new Set(['vendor/lib', 'gone.ts']);
    await view.show(ROOT);
    await (await findFile()).pick('vendor/lib');
    expect(host.showWarningMessage).toHaveBeenLastCalledWith('vendor/lib is a folder, not a file.');
    await (await findFile()).pick('gone.ts');
    expect(host.showWarningMessage).toHaveBeenLastCalledWith(
      'Could not open gone.ts. It may have been deleted.'
    );
    expect(host.executeCommand).not.toHaveBeenCalledWith('vscode.open', expect.anything());
    expect(host.view.reveal).not.toHaveBeenCalled();
  });

  it('lists very large sets of changed files', async () => {
    const paths = Array.from({ length: 150_000 }, (_, index) => `${index}.ts`);
    host.searchablePaths = new Set(paths);
    host.statusOutput = paths.map((path) => `?? ${path}\0`).join('');
    await view.show(ROOT);
    expect((await findFile()).listed).toHaveLength(paths.length + 1);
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
