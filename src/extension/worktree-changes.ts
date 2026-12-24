import { realpath } from 'node:fs/promises';
import * as vscode from 'vscode';
import { getLeafPathName } from '../shared/path-display';
import { isSameWorkspacePath } from '../shared/workspace-path';

interface GitRepository {
  rootUri: vscode.Uri;
  ui: { selected: boolean };
}

interface GitApi {
  repositories: readonly GitRepository[];
  openRepository(uri: vscode.Uri): Promise<GitRepository | null>;
}

interface GitExtension {
  enabled: boolean;
  getAPI(version: 1): GitApi;
}

const TOGGLE_VISIBILITY_PREFIX = 'workbench.scm.action.toggleRepositoryVisibility.';
const SHOW_REPOSITORIES = 'Show Repositories';

/** Opens a worktree in VS Code's built-in Source Control Changes view. */
export async function showWorktreeChanges(directory: string): Promise<void> {
  const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');
  if (!extension) throw new Error('The built-in Git extension is unavailable');
  const git = extension.isActive ? extension.exports : await extension.activate();
  if (!git || git.enabled === false) throw new Error('Git integration is disabled');
  const api = git.getAPI(1);
  const singleRepositoryView =
    vscode.workspace.getConfiguration('scm').get('repositories.selectionMode') === 'single';
  await vscode.commands.executeCommand('workbench.view.scm');

  const rootsBefore = api.repositories.map((repository) => repository.rootUri.fsPath);
  // The Source Control view registers a command per repository when it first opens.
  const commandsBefore =
    singleRepositoryView && rootsBefore.length > 0 ? await waitForToggleCommands([]) : [];
  const repository = await api.openRepository(vscode.Uri.file(directory));
  // Git returns a containing repository when it declines to open the worktree itself.
  if (!repository || !(await isSameFolder(repository.rootUri.fsPath, directory))) {
    throw new Error('This worktree could not be opened in Source Control');
  }
  if (!singleRepositoryView || repository.ui.selected) return;

  if (rootsBefore.length === 0) {
    // VS Code shows the first repository itself; toggling it would hide it again.
    if (await waitFor(() => repository.ui.selected)) return;
  } else if (commandsBefore.length > 0 && !rootsBefore.includes(repository.rootUri.fsPath)) {
    const added = await waitForToggleCommands(commandsBefore);
    // Commands do not name their repository, and toggling a visible one hides it. Only switch when
    // the worktree is the one repository that was just added.
    if (
      added.length === 1 &&
      api.repositories.length === rootsBefore.length + 1 &&
      !repository.ui.selected
    ) {
      await vscode.commands.executeCommand(added[0]!);
    }
    if (await waitFor(() => repository.ui.selected)) return;
  }
  // Not awaited: the message stays open until the user responds.
  void offerRepositories(directory);
}

async function offerRepositories(directory: string): Promise<void> {
  const choice = await vscode.window.showInformationMessage(
    `Select "${getLeafPathName(directory)}" in the Source Control Repositories view to see its changes.`,
    SHOW_REPOSITORIES
  );
  if (choice === SHOW_REPOSITORIES) {
    await vscode.commands.executeCommand('workbench.scm.repositories.focus');
  }
}

async function waitForToggleCommands(known: readonly string[]): Promise<string[]> {
  let commands: string[] = [];
  await waitFor(async () => {
    commands = (await vscode.commands.getCommands()).filter(
      (command) => command.startsWith(TOGGLE_VISIBILITY_PREFIX) && !known.includes(command)
    );
    return commands.length > 0;
  });
  return commands;
}

async function waitFor(condition: () => boolean | Promise<boolean>): Promise<boolean> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (await condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

async function isSameFolder(left: string, right: string): Promise<boolean> {
  if (isSameWorkspacePath(left, right)) return true;
  try {
    const [realLeft, realRight] = await Promise.all([realpath(left), realpath(right)]);
    return isSameWorkspacePath(realLeft, realRight);
  } catch {
    return false;
  }
}
