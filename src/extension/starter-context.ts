import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import type { StarterContext } from '../shared/protocol';
import { getRelativePathWithinWorkspace, isSameWorkspacePath } from '../shared/workspace-path';

interface Repository {
  rootUri: vscode.Uri;
  state: {
    HEAD?: { name?: string; upstream?: { remote: string } };
    remotes: { name: string }[];
    indexChanges: { uri: vscode.Uri }[];
    workingTreeChanges: { uri: vscode.Uri }[];
    mergeChanges: { uri: vscode.Uri }[];
    untrackedChanges?: { uri: vscode.Uri }[];
    onDidChange: vscode.Event<void>;
  };
}

interface GitExtension {
  getAPI(version: 1): {
    git: { path: string };
    getRepository(uri: vscode.Uri): Repository | null;
    onDidOpenRepository: vscode.Event<Repository>;
    onDidCloseRepository: vscode.Event<Repository>;
  };
}

// The tracking branch is often the feature branch itself. Only the local
// remote HEAD tells us the remote's default without making a network request.
async function readDefaultBranch(
  git: string,
  root: string,
  remote: string
): Promise<string | null> {
  const prefix = `refs/remotes/${remote}/`;
  try {
    const { stdout } = await promisify(execFile)(
      git,
      ['-C', root, 'symbolic-ref', '--quiet', `${prefix}HEAD`],
      {
        timeout: 2000,
        windowsHide: true,
        maxBuffer: 4096,
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
      }
    );
    return stdout.startsWith(prefix) ? stdout.slice(prefix.length).trim() || null : null;
  } catch {
    // Local-only repositories and some clones have no remote HEAD.
    return null;
  }
}

const METADATA =
  /^(?:\.git|\.vscode|\.idea|\.DS_Store|Thumbs\.db|\.gitignore|\.gitattributes|\.editorconfig|readme(?:\..*)?|licen[cs]e(?:\..*)?)$/i;

// Only expose recognizable build markers, never the full directory listing.
const PROJECT_MARKERS = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'yarn.lock',
  'uv.lock',
  'pyproject.toml',
  'requirements.txt',
  'Cargo.toml',
  'go.mod',
  'Gemfile',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'composer.json',
  'Package.swift',
  'pubspec.yaml',
  'CMakeLists.txt',
  'Makefile',
  'Dockerfile',
  'global.json',
]);

export function watchStarterContext(
  path: string,
  post: (context: StarterContext) => void,
  filePath?: string
): vscode.Disposable | undefined {
  // Never inspect a path supplied by the renderer or the internal scratch directory.
  const folder = vscode.workspace.workspaceFolders?.find((item) =>
    isSameWorkspacePath(item.uri.fsPath, path)
  );
  if (!folder) return;
  const { uri } = folder;
  // Compare against Git's existing entries only. Never read a renderer-supplied file.
  const trackedFile =
    getRelativePathWithinWorkspace(filePath, path) !== null ? filePath : undefined;
  const context: StarterContext = {
    path,
    empty: false,
    branch: null,
    defaultBranch: null,
    changed: false,
  };
  let disposed = false;
  let folderReady = false;
  let gitReady = false;
  let lookingUpBranch = false;
  let discovery = false;
  let last = '';
  function publish() {
    // Send a complete snapshot, never a series of provisional choices.
    if (disposed || !folderReady || !gitReady || lookingUpBranch) return;
    const key = JSON.stringify(context);
    if (last === key) {
      discovery = false;
      return;
    }
    last = key;
    post({ ...context, ...(discovery && { discovery: true }) });
    discovery = false;
  }

  let scan = 0;
  async function refreshFolder() {
    const version = ++scan;
    try {
      const entries = await vscode.workspace.fs.readDirectory(uri);
      if (disposed || version !== scan) return;
      context.empty = entries.every(([name]) => METADATA.test(name));
      const manifests: string[] = [];
      for (const [name] of entries) {
        if (PROJECT_MARKERS.has(name)) manifests.push(name);
      }
      context.manifests = manifests.length ? manifests.toSorted() : undefined;
    } catch {
      // An unreadable folder is not evidence that the project is empty.
      if (version !== scan) return;
      context.empty = false;
      context.manifests = undefined;
    }
    folderReady = true;
    publish();
  }
  const watcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(folder, '*'),
    false,
    true,
    false
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  function scheduleScan() {
    clearTimeout(timer);
    timer = setTimeout(() => void refreshFolder(), 150);
  }
  watcher.onDidCreate(scheduleScan);
  watcher.onDidDelete(scheduleScan);
  void refreshFolder();

  const subscriptions: vscode.Disposable[] = [watcher];
  let repositoryListener: vscode.Disposable | undefined;
  async function watchGit() {
    if (!vscode.workspace.isTrusted) return;
    const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');
    if (!extension) return;
    const api = (await extension.activate()).getAPI(1);
    if (disposed) return;
    let repository: Repository | null | undefined;
    let lookup = 0;
    let previousRemote: string | undefined;
    function refreshGit() {
      const state = repository?.state;
      const branch = state?.HEAD?.name ?? null;
      const remotes = state?.remotes.map((item) => item.name) ?? [];
      const remote = remotes.includes('origin')
        ? 'origin'
        : (state?.HEAD?.upstream?.remote ?? remotes[0]);
      const inFolder = (change: { uri: vscode.Uri }) =>
        getRelativePathWithinWorkspace(change.uri.fsPath, path) !== null;
      const staged = state?.indexChanges.some(inFolder);
      const unstaged =
        state?.workingTreeChanges.some(inFolder) || state?.untrackedChanges?.some(inFolder);
      const conflicts = state?.mergeChanges.some(inFolder);
      const matchesFile = (change: { uri: vscode.Uri }) =>
        isSameWorkspacePath(change.uri.fsPath, trackedFile);
      context.fileStatus = undefined;
      if (trackedFile && state) {
        if (state.mergeChanges.some(matchesFile)) context.fileStatus = 'conflict';
        else if (
          state.indexChanges.some(matchesFile) ||
          state.workingTreeChanges.some(matchesFile) ||
          state.untrackedChanges?.some(matchesFile)
        )
          context.fileStatus = 'changed';
      }
      context.changed = !!(staged || unstaged || conflicts);
      context.changeKind = conflicts
        ? 'conflicts'
        : staged
          ? unstaged
            ? 'mixed'
            : 'staged'
          : undefined;
      if (branch !== context.branch || remote !== previousRemote) {
        // Repository open, HEAD and the remote may become available separately.
        if (
          last &&
          branch &&
          (!context.branch || (branch === context.branch && !previousRemote && remote))
        )
          discovery = true;
        const version = ++lookup;
        context.branch = branch;
        previousRemote = remote;
        context.defaultBranch = null;
        lookingUpBranch = false;
        if (repository && branch && remote) {
          lookingUpBranch = true;
          void readDefaultBranch(api.git.path, repository.rootUri.fsPath, remote).then((name) => {
            if (disposed || version !== lookup) return;
            lookingUpBranch = false;
            context.defaultBranch = name;
            publish();
          });
        }
      }
      publish();
    }
    function bindRepository() {
      const next = api.getRepository(uri);
      if (next === repository) return;
      discovery = !!next && !!last && !repository;
      repositoryListener?.dispose();
      repository = next;
      previousRemote = undefined;
      repositoryListener = next?.state.onDidChange(refreshGit);
      refreshGit();
    }
    subscriptions.push(
      api.onDidOpenRepository(bindRepository),
      api.onDidCloseRepository(bindRepository)
    );
    bindRepository();
  }
  // Git is optional, including in virtual workspaces and when disabled by the user.
  void watchGit()
    .catch(() => {})
    .finally(() => {
      gitReady = true;
      publish();
    });
  return new vscode.Disposable(() => {
    disposed = true;
    clearTimeout(timer);
    repositoryListener?.dispose();
    for (const subscription of subscriptions) subscription.dispose();
  });
}
