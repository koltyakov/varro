import * as vscode from 'vscode';
import { getLeafPathName } from '../shared/path-display';
import { getRelativePathWithinWorkspace } from '../shared/workspace-path';
import { logger } from './logger';

const VIEW_ID = 'varro.worktreeFiles';
const OPEN_CONTEXT = 'varro:worktreeFilesOpen';

export function isInsideWorkspaceFolder(directory: string): boolean {
  return (vscode.workspace.workspaceFolders ?? []).some(
    (folder) => getRelativePathWithinWorkspace(directory, folder.uri.fsPath) !== null
  );
}

type WorktreeFileNode = {
  uri: vscode.Uri;
  name: string;
  directory: boolean;
};

export class WorktreeFilesView
  implements vscode.TreeDataProvider<WorktreeFileNode>, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<
    WorktreeFileNode | undefined | null | void
  >();
  readonly onDidChangeTreeData = this.changeEmitter.event;
  private readonly view: vscode.TreeView<WorktreeFileNode>;
  private readonly refreshCommand: vscode.Disposable;
  private readonly workspaceFoldersListener: vscode.Disposable;
  private rootDirectory: string | null = null;

  constructor() {
    this.view = vscode.window.createTreeView(VIEW_ID, { treeDataProvider: this });
    this.refreshCommand = vscode.commands.registerCommand(`${VIEW_ID}.refresh`, () => {
      this.changeEmitter.fire();
    });
    this.workspaceFoldersListener = vscode.workspace.onDidChangeWorkspaceFolders(() => {
      if (this.rootDirectory && isInsideWorkspaceFolder(this.rootDirectory)) void this.hide();
    });
  }

  async show(directory: string) {
    if (isInsideWorkspaceFolder(directory)) {
      await this.hide();
      return;
    }
    this.rootDirectory = directory;
    this.view.description = getLeafPathName(directory);
    await vscode.commands.executeCommand('setContext', OPEN_CONTEXT, true);
    this.changeEmitter.fire();
    await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
  }

  private async hide() {
    this.rootDirectory = null;
    this.view.description = '';
    this.changeEmitter.fire();
    await vscode.commands.executeCommand('setContext', OPEN_CONTEXT, false);
  }

  getTreeItem(node: WorktreeFileNode): vscode.TreeItem {
    const item = new vscode.TreeItem(
      node.uri,
      node.directory
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None
    );
    item.resourceUri = node.uri;
    if (!node.directory) {
      item.command = {
        command: 'vscode.open',
        title: 'Open',
        arguments: [node.uri],
      };
    }
    return item;
  }

  async getChildren(node?: WorktreeFileNode): Promise<WorktreeFileNode[]> {
    const directory = node?.directory
      ? node.uri
      : this.rootDirectory
        ? vscode.Uri.file(this.rootDirectory)
        : null;
    if (!directory) return [];
    try {
      const entries = await vscode.workspace.fs.readDirectory(directory);
      return entries
        .filter(([name]) => name !== '.git')
        .map(([name, type]) => ({
          uri: vscode.Uri.joinPath(directory, name),
          name,
          directory: (type & vscode.FileType.Directory) !== 0,
        }))
        .toSorted(
          (left, right) =>
            Number(right.directory) - Number(left.directory) || left.name.localeCompare(right.name)
        );
    } catch (err) {
      logger.warn(
        `Could not read worktree files in ${directory.fsPath}: ${err instanceof Error ? err.message : String(err)}`
      );
      return [];
    }
  }

  dispose() {
    this.workspaceFoldersListener.dispose();
    this.refreshCommand.dispose();
    this.view.dispose();
    this.changeEmitter.dispose();
  }
}
