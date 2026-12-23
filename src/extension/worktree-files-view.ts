import * as vscode from 'vscode';
import { getLeafPathName } from '../shared/path-display';
import { getRelativePathWithinWorkspace } from '../shared/workspace-path';
import { logger } from './logger';

const VIEW_ID = 'varro.worktreeFiles';
const REFRESH_DELAY_MS = 200;
export const WORKTREE_FILES_OPEN_CONTEXT = 'varro:worktreeFilesOpen';

interface WorktreeFile {
  uri: vscode.Uri;
  directory: boolean;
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
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      if (this.root && isInsideWorkspace(this.root)) void this.close();
    }),
  ];
  // One shallow watcher per listed folder keeps unopened trees such as node_modules unwatched.
  private readonly watchers = new Map<string, vscode.FileSystemWatcher>();
  private refreshTimer: NodeJS.Timeout | undefined;
  private root: string | null = null;

  async show(directory: string): Promise<void> {
    if (isInsideWorkspace(directory)) {
      throw new Error('This folder is already open in the Explorer');
    }
    if (await isMissing(directory)) throw new Error('The worktree folder no longer exists');
    this.stopWatching();
    this.root = directory;
    this.view.description = getLeafPathName(directory);
    this.changeEmitter.fire(undefined);
    await this.setOpen(true);
    await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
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
