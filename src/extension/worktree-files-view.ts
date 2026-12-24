import { execFile } from 'child_process';
import { dirname } from 'path';
import * as vscode from 'vscode';
import { getLeafPathName } from '../shared/path-display';
import { getRelativePathWithinWorkspace } from '../shared/workspace-path';
import { getGitSearchablePaths } from './file-search-service';
import { logger } from './logger';

const VIEW_ID = 'varro.worktreeFiles';
const REFRESH_DELAY_MS = 200;
const GIT_STATUS_ARGS = [
  '--no-optional-locks',
  'status',
  '--porcelain=v1',
  '-z',
  '--untracked-files=all',
  '--',
  '.',
];
export const WORKTREE_FILES_OPEN_CONTEXT = 'varro:worktreeFilesOpen';

interface WorktreeFile {
  uri: vscode.Uri;
  directory: boolean;
}

type WorktreePickItem = vscode.QuickPickItem & { path?: string };

type AutoRevealExcludes = Record<string, boolean | { when: string }>;

interface WorktreeFileList {
  files: string[];
  changed: Map<string, string>;
}

/** Explorer section that browses one worktree outside the open workspace. */
export class WorktreeFilesView implements vscode.TreeDataProvider<WorktreeFile> {
  private readonly changeEmitter = new vscode.EventEmitter<undefined>();
  readonly onDidChangeTreeData = this.changeEmitter.event;
  private readonly view = vscode.window.createTreeView(VIEW_ID, { treeDataProvider: this });
  private readonly subscriptions = [
    this.view,
    this.changeEmitter,
    vscode.commands.registerCommand(`${VIEW_ID}.refresh`, () => this.refresh()),
    vscode.commands.registerCommand(`${VIEW_ID}.close`, () => this.close()),
    vscode.commands.registerCommand(`${VIEW_ID}.find`, () => this.findFile()),
    vscode.window.onDidChangeActiveTextEditor(() => this.revealActiveFile()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      if (this.root && isInsideWorkspace(this.root)) void this.close();
    }),
  ];
  // One shallow watcher per listed folder keeps unopened trees such as node_modules unwatched.
  private readonly watchers = new Map<string, vscode.FileSystemWatcher>();
  private refreshTimer: NodeJS.Timeout | undefined;
  private root: string | null = null;
  private picker: vscode.QuickPick<WorktreePickItem> | undefined;

  async show(directory: string): Promise<void> {
    if (isInsideWorkspace(directory)) {
      throw new Error('This folder is already open in the Explorer');
    }
    if (await isMissing(directory)) throw new Error('The worktree folder no longer exists');
    this.picker?.hide();
    this.stopWatching();
    this.root = directory;
    this.view.description = getLeafPathName(directory);
    this.changeEmitter.fire(undefined);
    await this.setOpen(true);
    await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
    this.revealActiveFile();
  }

  /** Releases the folder before its removal; open watchers can block that on Windows. */
  async closeWithin(directory: string): Promise<void> {
    if (getRelativePathWithinWorkspace(this.root, directory) !== null) await this.close();
  }

  getTreeItem(file: WorktreeFile): vscode.TreeItem {
    const item = new vscode.TreeItem(
      file.uri,
      file.directory
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None
    );
    // A stable ID keeps folders expanded across refreshes without leaking state between worktrees.
    item.id = file.uri.toString();
    if (!file.directory) {
      item.command = { command: 'vscode.open', title: 'Open File', arguments: [file.uri] };
    }
    return item;
  }

  getParent(file: WorktreeFile): WorktreeFile | undefined {
    const root = this.root;
    if (!root) return undefined;
    const parent = dirname(file.uri.fsPath);
    const relativePath = getRelativePathWithinWorkspace(parent, root);
    if (relativePath === null || relativePath === '.') return undefined;
    return { uri: vscode.Uri.file(parent), directory: true };
  }

  async getChildren(parent?: WorktreeFile): Promise<WorktreeFile[]> {
    const root = this.root;
    if (!root) return [];
    const folder = parent?.uri ?? vscode.Uri.file(root);
    if (getRelativePathWithinWorkspace(folder.fsPath, root) === null) return [];
    // Watch before reading so a change during the read still triggers a refresh.
    this.watch(folder);
    try {
      const entries = await vscode.workspace.fs.readDirectory(folder);
      if (!parent && this.root === root) this.view.message = undefined;
      return entries
        .filter(([name]) => name !== '.git')
        .map(([name, type]) => ({
          uri: vscode.Uri.joinPath(folder, name),
          directory: (type & vscode.FileType.Directory) !== 0,
        }))
        .toSorted(
          (left, right) =>
            Number(right.directory) - Number(left.directory) ||
            getLeafPathName(left.uri.fsPath).localeCompare(getLeafPathName(right.uri.fsPath))
        );
    } catch (err) {
      this.unwatch(folder.fsPath);
      logger.warn(
        `Could not read worktree folder ${folder.fsPath}: ${err instanceof Error ? err.message : String(err)}`
      );
      if (!parent && this.root === root) this.view.message = 'Could not read this folder.';
      return [];
    }
  }

  async dispose(): Promise<void> {
    await this.close();
    for (const subscription of this.subscriptions) subscription.dispose();
  }

  private async findFile(): Promise<void> {
    const root = this.root;
    if (!root) return;
    const picker = vscode.window.createQuickPick<WorktreePickItem>();
    this.picker = picker;
    picker.title = `Find file in ${getLeafPathName(root)}`;
    picker.placeholder = 'Type a file name or path (ignored files are not listed)';
    picker.matchOnDescription = true;
    picker.busy = true;
    let accepted: WorktreePickItem | undefined;
    const hidden = new Promise<void>((resolve) => {
      picker.onDidAccept(() => {
        const [item] = picker.selectedItems;
        if (!item?.path) return;
        accepted = item;
        picker.hide();
      });
      picker.onDidHide(() => {
        picker.dispose();
        if (this.picker === picker) this.picker = undefined;
        resolve();
      });
    });
    picker.show();
    const listed = await listWorktreeFiles(root);
    if (this.picker === picker && this.root === root) {
      if (listed) {
        picker.items = buildPickItems(listed);
        picker.busy = false;
      } else {
        picker.hide();
        void vscode.window.showWarningMessage('Could not list files in this worktree.');
      }
    }
    await hidden;
    if (!accepted?.path || this.root !== root) return;
    const uri = worktreeFileUri(root, accepted.path);
    const problem = await getOpenProblem(uri, accepted.path);
    if (this.root !== root) return;
    if (problem) {
      void vscode.window.showWarningMessage(problem);
      return;
    }
    await vscode.commands.executeCommand('vscode.open', uri);
    await this.revealFile(uri);
  }

  private revealActiveFile(): void {
    const root = this.root;
    if (!root || !this.view.visible) return;
    const document = vscode.window.activeTextEditor?.document;
    if (document?.uri.scheme !== 'file') return;
    const relativePath = getRelativePathWithinWorkspace(document.uri.fsPath, root);
    if (!relativePath || relativePath === '.') return;
    const explorer = vscode.workspace.getConfiguration('explorer', document.uri);
    // Tree views cannot reveal without scrolling, so "focusNoScroll" does not follow the editor.
    if (explorer.get('autoReveal') !== true) return;
    if (isAutoRevealExcluded(document, root, explorer.get<AutoRevealExcludes>('autoRevealExclude')))
      return;
    void this.revealFile(worktreeFileUri(root, relativePath));
  }

  private async revealFile(uri: vscode.Uri): Promise<void> {
    try {
      await this.view.reveal({ uri, directory: false }, { select: true, focus: false });
    } catch (err) {
      logger.warn(
        `Could not reveal ${uri.fsPath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async refresh(): Promise<void> {
    const root = this.root;
    if (!root) return;
    const missing = await isMissing(root);
    if (this.root !== root) return;
    if (missing) await this.close();
    else this.changeEmitter.fire(undefined);
  }

  private async close(): Promise<void> {
    if (!this.root) return;
    this.picker?.hide();
    this.stopWatching();
    this.root = null;
    this.view.description = undefined;
    this.view.message = undefined;
    this.changeEmitter.fire(undefined);
    await this.setOpen(false);
  }

  private setOpen(open: boolean): Thenable<void> {
    return vscode.commands.executeCommand('setContext', WORKTREE_FILES_OPEN_CONTEXT, open);
  }

  private watch(folder: vscode.Uri): void {
    if (this.watchers.has(folder.fsPath)) return;
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(folder, '*'),
      false,
      true
    );
    watcher.onDidCreate(() => this.scheduleRefresh());
    watcher.onDidDelete((uri) => {
      this.unwatch(uri.fsPath);
      this.scheduleRefresh();
    });
    this.watchers.set(folder.fsPath, watcher);
  }

  private unwatch(directory: string): void {
    for (const [path, watcher] of this.watchers) {
      if (getRelativePathWithinWorkspace(path, directory) === null) continue;
      watcher.dispose();
      this.watchers.delete(path);
    }
  }

  private stopWatching(): void {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
    for (const watcher of this.watchers.values()) watcher.dispose();
    this.watchers.clear();
  }

  // The first change starts the delay and later ones join it, so steady writes cannot starve it.
  private scheduleRefresh(): void {
    this.refreshTimer ??= setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refresh();
    }, REFRESH_DELAY_MS);
  }
}

async function listWorktreeFiles(root: string): Promise<WorktreeFileList | undefined> {
  const [searchablePaths, status] = await Promise.all([
    getGitSearchablePaths(root),
    getWorktreeStatus(root),
  ]);
  if (!searchablePaths) return undefined;
  // Status only adds the Changed group, so a slow or failed read still lists the files.
  const { changed, deleted } = parseStatus(status ?? '');
  const files = [...searchablePaths]
    .filter((path) => path && !path.endsWith('/') && !deleted.has(path))
    .toSorted((left, right) => left.localeCompare(right));
  const fileSet = new Set(files);
  for (const path of changed.keys()) if (!fileSet.has(path)) changed.delete(path);
  return { files, changed };
}

function getWorktreeStatus(root: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', root, ...GIT_STATUS_ARGS],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 10_000 },
      (error, stdout) => {
        if (error) {
          logger.warn(`Could not read worktree status in ${root}: ${error.message}`);
          resolve(undefined);
          return;
        }
        resolve(stdout);
      }
    );
  });
}

function parseStatus(output: string) {
  const changed = new Map<string, string>();
  const deleted = new Set<string>();
  const records = output.split('\0');
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (!record) continue;
    const code = record.slice(0, 2);
    const path = record.slice(3);
    if (code.includes('R') || code.includes('C')) {
      index += 1;
      // An unstaged rename leaves its old path in the index.
      if (code[1] === 'R') deleted.add(records[index]!);
    }
    // A file kept after a staged deletion has its own untracked record.
    if (!path || path.endsWith('/') || code === 'D ') continue;
    // Conflicts with one deleted side (DU, UD) normally keep the other version on disk.
    if (code === 'DD' || (code[1] === 'D' && code !== 'UD')) {
      deleted.add(path);
      continue;
    }
    changed.set(path, code === '??' || code.includes('A') ? 'New' : 'Modified');
  }
  return { changed, deleted };
}

function buildPickItems({ files, changed }: WorktreeFileList): WorktreePickItem[] {
  const items: WorktreePickItem[] = [];
  const changedItems = [...changed.entries()]
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([path, status]) => ({
      label: getLeafPathName(path),
      description: path,
      detail: status,
      path,
    }));
  if (changedItems.length > 0) {
    items.push({ label: 'Changed', kind: vscode.QuickPickItemKind.Separator });
    // Spreading a very large list into push() overflows the call stack.
    for (const item of changedItems) items.push(item);
    if (files.length > changedItems.length) {
      items.push({ label: 'All files', kind: vscode.QuickPickItemKind.Separator });
    }
  }
  for (const path of files) {
    if (changed.has(path)) continue;
    items.push({ label: getLeafPathName(path), description: path, path });
  }
  return items;
}

function worktreeFileUri(root: string, relativePath: string): vscode.Uri {
  return vscode.Uri.joinPath(vscode.Uri.file(root), ...relativePath.split('/'));
}

/** Git also lists submodules, links to folders, and files that are not checked out. */
async function getOpenProblem(uri: vscode.Uri, path: string): Promise<string | undefined> {
  try {
    const { type } = await vscode.workspace.fs.stat(uri);
    return type & vscode.FileType.Directory ? `${path} is a folder, not a file.` : undefined;
  } catch {
    return `Could not open ${path}. It may have been deleted.`;
  }
}

/** Applies plain `explorer.autoRevealExclude` globs; conditional `when` rules are ignored. */
function isAutoRevealExcluded(
  document: vscode.TextDocument,
  root: string,
  excludes: AutoRevealExcludes | undefined
): boolean {
  return Object.entries(excludes ?? {}).some(
    ([glob, enabled]) =>
      enabled === true &&
      [glob, `${glob}/**`].some(
        (pattern) =>
          vscode.languages.match(
            { pattern: new vscode.RelativePattern(vscode.Uri.file(root), pattern) },
            document
          ) > 0
      )
  );
}

function isInsideWorkspace(directory: string): boolean {
  return (vscode.workspace.workspaceFolders ?? []).some(
    (folder) => getRelativePathWithinWorkspace(directory, folder.uri.fsPath) !== null
  );
}

async function isMissing(directory: string): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(vscode.Uri.file(directory));
    return false;
  } catch (err) {
    return err instanceof vscode.FileSystemError && err.code === 'FileNotFound';
  }
}
