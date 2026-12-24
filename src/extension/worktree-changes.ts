import * as vscode from 'vscode';

interface GitRepository {
  rootUri: vscode.Uri;
  ui?: { selected: boolean };
}

interface GitApi {
  openRepository(uri: vscode.Uri): Promise<GitRepository | null>;
}

interface GitExtension {
  enabled: boolean;
  getAPI(version: 1): GitApi;
}

const TOGGLE_VISIBILITY_PREFIX = 'workbench.scm.action.toggleRepositoryVisibility.';
const visibilityCommands = new Map<string, string>();
const pause = () => new Promise((resolve) => setTimeout(resolve, 50));
const toggleCommands = async () =>
  (await vscode.commands.getCommands()).filter((command) =>
    command.startsWith(TOGGLE_VISIBILITY_PREFIX)
  );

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
  // The Source Control view registers its per-repository visibility commands when it first opens.
  let before: string[] = [];
  if (singleRepositoryView) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const commands = await toggleCommands();
      if (commands.length > 0) {
        before = commands;
        break;
      }
      await pause();
    }
  }
  const repository = await api.openRepository(vscode.Uri.file(directory));
  if (!repository) throw new Error('This worktree could not be opened in Source Control');
  if (!singleRepositoryView || repository.ui?.selected) return;
  const root = repository.rootUri.fsPath;
  let command = visibilityCommands.get(root);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const commands = await toggleCommands();
    if (command && commands.includes(command)) break;
    command = commands.find((candidate) => !before.includes(candidate));
    if (command) {
      visibilityCommands.set(root, command);
      break;
    }
    await pause();
  }
  const selected = () => repository.ui?.selected === true;
  for (const candidate of [command, ...(await toggleCommands()).filter((id) => id !== command)]) {
    if (!candidate) continue;
    await vscode.commands.executeCommand(candidate);
    for (let attempt = 0; attempt < 20 && !selected(); attempt += 1) await pause();
    if (selected()) {
      visibilityCommands.set(root, candidate);
      return;
    }
  }
}
