import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { StarterContext } from '../shared/protocol';
import { watchStarterContext } from './starter-context';

const host = vi.hoisted(() => {
  const uri = { fsPath: '' };
  const state = {
    HEAD: { name: 'fix/startup', upstream: { remote: 'origin' } },
    remotes: [{ name: 'origin' }],
    workingTreeChanges: new Array<string>(),
    indexChanges: [],
    mergeChanges: [],
    onDidChange: vi.fn((_handler: () => void) => ({ dispose: vi.fn() })),
  };
  const api = {
    git: { path: 'git' },
    getRepository: () => ({ rootUri: uri, state }),
    onDidOpenRepository: () => ({ dispose: vi.fn() }),
    onDidCloseRepository: () => ({ dispose: vi.fn() }),
  };
  const watcher = {
    onDidCreate: vi.fn((_handler: () => void) => {}),
    onDidDelete: vi.fn(),
    dispose: vi.fn(),
  };
  const readDirectory = vi.fn(async () => [['.git'], ['README.md'], ['.vscode']]);
  return { uri, state, api, watcher, readDirectory };
});

// oxlint-disable-next-line anti-slop/no-module-mocking -- Supply the extension host's folder and Git events to a real local Git checkout.
vi.mock('vscode', () => ({
  workspace: {
    isTrusted: true,
    workspaceFolders: [{ uri: host.uri }],
    fs: { readDirectory: host.readDirectory },
    createFileSystemWatcher: () => host.watcher,
  },
  extensions: { getExtension: () => ({ activate: async () => ({ getAPI: () => host.api }) }) },
  RelativePattern: class {
    constructor(
      readonly base: { uri: { fsPath: string } },
      readonly pattern: string
    ) {}
  },
  Disposable: class {
    constructor(readonly dispose: () => void) {}
  },
}));

it('watches only an open root and follows a nonstandard remote HEAD and local changes', async () => {
  const path = await mkdtemp(join(tmpdir(), 'varro-starters-'));
  host.uri.fsPath = path;
  const updates: StarterContext[] = [];
  const post = (context: StarterContext) => updates.push(context);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', path, ...args], {
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    });
  let watch: ReturnType<typeof watchStarterContext>;
  try {
    expect(watchStarterContext(join(path, 'other'), post)).toBeUndefined();
    expect(host.readDirectory).not.toHaveBeenCalled();
    git('init', '--quiet');
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/release/current');
    watch = watchStarterContext(path, post);
    await vi.waitFor(() =>
      expect(updates.at(-1)).toEqual({
        path,
        empty: true,
        changed: false,
        branch: 'fix/startup',
        defaultBranch: 'release/current',
      })
    );
    const refresh = host.state.onDidChange.mock.calls[0]![0];
    const count = updates.length;
    refresh();
    expect(updates).toHaveLength(count);
    host.readDirectory.mockResolvedValue([['src']]);
    host.watcher.onDidCreate.mock.calls[0]![0]();
    await vi.waitFor(() => expect(updates.at(-1)?.empty).toBe(false));
    host.state.HEAD.name = 'release/current';
    host.state.workingTreeChanges.push('src/index.ts');
    refresh();
    await vi.waitFor(() =>
      expect(updates.at(-1)).toMatchObject({
        branch: 'release/current',
        defaultBranch: 'release/current',
        changed: true,
      })
    );
    git('symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
    host.state.HEAD.name = 'unknown-base';
    refresh();
    expect(updates.at(-1)?.defaultBranch).toBeNull();
  } finally {
    watch?.dispose();
    await rm(path, { recursive: true, force: true });
  }
  expect(host.watcher.dispose).toHaveBeenCalledOnce();
  expect(host.state.onDidChange.mock.results[0]?.value.dispose).toHaveBeenCalledOnce();
});
