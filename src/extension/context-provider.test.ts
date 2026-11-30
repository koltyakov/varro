/* oxlint-disable anti-slop/no-known-value-widening, anti-slop/no-module-mocking, anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion -- These tests exercise the VS Code import boundary with partial editor, terminal, and workspace fixtures. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { join, resolve as resolvePath } from 'node:path';
import { DiagnosticSeverity } from 'vscode';
import type * as FsPromises from 'node:fs/promises';
import type { Diagnostic } from 'vscode';

const loggerMock = vi.hoisted(() => ({
  warn: vi.fn(),
  error: vi.fn(),
}));

// Models a real clipboard: reads observe whatever was written last. A queued
// `terminalSelection` is what `terminal.copySelection` puts on the clipboard
// (null = the terminal had nothing to copy, so the clipboard is left alone).
const clipboardState = vi.hoisted(() => ({
  current: '',
  writes: [] as string[],
  terminalSelection: null as string | null,
  // When set, `writeText` returns this promise instead of resolving immediately,
  // so a test can hold a clipboard write open.
  deferWrite: null as {
    promise: Promise<void>;
    resolve: () => void;
    value?: string;
  } | null,
  deferCopy: null as { promise: Promise<void>; resolve: () => void } | null,
}));

// `realpath` resolves through `symlinks` so containment can be tested without
// touching the filesystem; unmapped paths resolve to themselves.
const fsState = vi.hoisted(() => ({
  symlinks: new Map<string, string>(),
  directories: new Map<string, Array<{ name: string; directory: boolean }>>(),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  const realpath = vi.fn(async (target: string) => {
    for (const [linkPath, linkTarget] of fsState.symlinks) {
      if (target === linkPath) return linkTarget;
      if (target.startsWith(`${linkPath}/`)) {
        return `${linkTarget}${target.slice(linkPath.length)}`;
      }
    }
    return target;
  });
  const readdir = vi.fn(async (target: string, options?: { withFileTypes?: boolean }) => {
    const entries = fsState.directories.get(target.replace(/\\/g, '/'));
    if (!entries) return actual.readdir(target, options as never);
    return entries.map((entry) => ({
      name: entry.name,
      isDirectory: () => entry.directory,
    }));
  });
  return { ...actual, readdir, realpath, default: { ...actual, readdir, realpath } };
});

const vscodeMock = vi.hoisted(() => ({
  window: {
    activeTerminal: { name: 'Terminal 1' } as { name: string } | undefined,
    terminals: [] as unknown[],
    activeTextEditor: undefined as unknown,
    tabGroups: {
      activeTabGroup: { activeTab: undefined as unknown },
      onDidChangeTabs: vi.fn((_listener?: () => void) => ({ dispose: vi.fn() })),
    },
    onDidChangeActiveTextEditor: vi.fn((_listener?: () => void) => ({ dispose: vi.fn() })),
    onDidChangeTextEditorSelection: vi.fn((_listener?: () => void) => ({ dispose: vi.fn() })),
    onDidStartTerminalShellExecution: vi.fn((_listener?: (event: unknown) => void) => ({
      dispose: vi.fn(),
    })),
    onDidCloseTerminal: vi.fn((_listener?: (terminal: unknown) => void) => ({ dispose: vi.fn() })),
    onDidOpenTerminal: vi.fn((_listener?: (terminal: unknown) => void) => ({ dispose: vi.fn() })),
    showTextDocument: vi.fn(),
    showQuickPick: vi.fn(),
  },
  languages: {
    onDidChangeDiagnostics: vi.fn((_listener?: () => void) => ({ dispose: vi.fn() })),
    getDiagnostics: vi.fn(
      () =>
        [] as Array<
          Pick<Diagnostic, 'severity' | 'message' | 'source' | 'code' | 'relatedInformation'> & {
            range: {
              start: { line: number; character?: number };
              end?: { line: number; character: number };
            };
          }
        >
    ),
  },
  workspace: {
    asRelativePath: vi.fn(),
    onDidChangeWorkspaceFolders: vi.fn((_listener?: () => void) => ({ dispose: vi.fn() })),
    onDidChangeTextDocument: vi.fn((_listener?: () => void) => ({ dispose: vi.fn() })),
    onDidSaveTextDocument: vi.fn((_listener?: () => void) => ({ dispose: vi.fn() })),
    onDidChangeConfiguration: vi.fn((_listener?: () => void) => ({ dispose: vi.fn() })),
    getConfiguration: vi.fn(() => ({ get: vi.fn((_key: string, fallback: boolean) => fallback) })),
    workspaceFolders: [] as Array<{ name: string; uri: { fsPath: string } }>,
    workspaceFile: undefined as { scheme: string; fsPath: string } | undefined,
    getWorkspaceFolder: vi.fn(),
    fs: {
      stat: vi.fn(),
      readDirectory: vi.fn(),
    },
    findFiles: vi.fn(),
    openTextDocument: vi.fn(),
  },
  commands: {
    executeCommand: vi.fn((command: string): Promise<void> => {
      if (
        command === 'workbench.action.terminal.copySelection' &&
        clipboardState.terminalSelection !== null
      ) {
        clipboardState.current = clipboardState.terminalSelection;
      }
      return Promise.resolve();
    }),
  },
  extensions: {
    getExtension: vi.fn(),
  },
  env: {
    clipboard: {
      readText: vi.fn(() => Promise.resolve(clipboardState.current)),
      writeText: vi.fn((value: string) => {
        const deferred = clipboardState.deferWrite;
        if (deferred && (deferred.value === undefined || deferred.value === value)) {
          clipboardState.deferWrite = null;
          return deferred.promise.then(() => {
            clipboardState.current = value;
            clipboardState.writes.push(value);
          });
        }
        clipboardState.current = value;
        clipboardState.writes.push(value);
        return Promise.resolve();
      }),
    },
  },
  Uri: {
    file: vi.fn((fsPath: string) => ({ fsPath: fsPath.replace(/\\/g, '/') })),
    joinPath: vi.fn((uri: { fsPath: string }, name: string) => ({
      fsPath: `${uri.fsPath.replace(/\/$/, '')}/${name}`,
    })),
  },
  RelativePattern: class RelativePattern {
    constructor(
      public readonly base: unknown,
      public readonly pattern: string
    ) {}
  },
  CancellationTokenSource: class CancellationTokenSource {
    private readonly listeners = new Set<() => void>();
    readonly token = {
      isCancellationRequested: false,
      onCancellationRequested: (listener: () => void) => {
        this.listeners.add(listener);
        return { dispose: () => this.listeners.delete(listener) };
      },
    };
    cancel() {
      this.token.isCancellationRequested = true;
      this.listeners.forEach((listener) => listener());
    }
    dispose() {}
  },
  FileType: {
    File: 1,
    Directory: 2,
  },
  DiagnosticSeverity: {
    Error: 0,
    Warning: 1,
  },
  Position: vi.fn(function (line: number, character: number) {
    return { line, character };
  }),
  Selection: vi.fn(function (start: unknown, end: unknown) {
    return { start, end };
  }),
  Range: vi.fn(function (start: unknown, end: unknown) {
    return { start, end };
  }),
  TextEditorRevealType: {
    InCenter: 0,
  },
  TabInputText: class TabInputText {
    constructor(public readonly uri: unknown) {}
  },
  TabInputTextDiff: class TabInputTextDiff {
    constructor(
      public readonly original: unknown,
      public readonly modified: unknown
    ) {}
  },
  TabInputCustom: class TabInputCustom {
    constructor(
      public readonly uri: unknown,
      public readonly viewType: string
    ) {}
  },
}));

vi.mock('./logger', () => ({ logger: loggerMock }));
vi.mock('vscode', () => vscodeMock);

import { ContextProvider } from './context-provider';
import * as varroStatePaths from './varro-state-paths';

function noop() {}

describe('ContextProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clipboardState.current = '';
    clipboardState.writes = [];
    clipboardState.terminalSelection = null;
    clipboardState.deferWrite = null;
    clipboardState.deferCopy = null;
    vscodeMock.env.clipboard.readText.mockImplementation(() =>
      Promise.resolve(clipboardState.current)
    );
    fsState.symlinks.clear();
    fsState.directories.clear();
    vscodeMock.window.activeTerminal = { name: 'Terminal 1' };
    vscodeMock.window.activeTextEditor = undefined;
    vscodeMock.window.tabGroups.activeTabGroup.activeTab = undefined;
    vscodeMock.workspace.getWorkspaceFolder.mockReset();
    vscodeMock.workspace.workspaceFile = undefined;
    vscodeMock.workspace.fs.stat.mockReset();
    vscodeMock.workspace.fs.readDirectory.mockReset();
    vscodeMock.workspace.fs.readDirectory.mockResolvedValue([]);
    vscodeMock.workspace.findFiles.mockReset();
    vscodeMock.workspace.findFiles.mockResolvedValue([]);
    vscodeMock.workspace.openTextDocument.mockReset();
    vscodeMock.workspace.asRelativePath.mockReset();
    vscodeMock.window.showTextDocument.mockReset();
    vscodeMock.window.showQuickPick.mockReset();
    vscodeMock.extensions.getExtension.mockReset();
    vscodeMock.commands.executeCommand.mockImplementation((command: string): Promise<void> => {
      const deferred = clipboardState.deferCopy;
      if (command === 'workbench.action.terminal.copySelection' && deferred) {
        clipboardState.deferCopy = null;
        const selection = clipboardState.terminalSelection;
        return deferred.promise.then(() => {
          if (selection !== null) clipboardState.current = selection;
        });
      }
      if (
        command === 'workbench.action.terminal.copySelection' &&
        clipboardState.terminalSelection !== null
      ) {
        clipboardState.current = clipboardState.terminalSelection;
      }
      return Promise.resolve();
    });
    vscodeMock.languages.getDiagnostics.mockReset();
    vscodeMock.languages.getDiagnostics.mockReturnValue([]);
    vscodeMock.workspace.workspaceFolders = [];
    vscodeMock.workspace.getConfiguration.mockImplementation(() => ({
      get: vi.fn((_key: string, fallback: boolean) => fallback),
    }));
  });

  it('uses the saved workspace directory and falls back to the first folder', () => {
    vscodeMock.workspace.workspaceFolders = [
      { name: 'Repo A', uri: { fsPath: '/repos/a' } },
      { name: 'Repo B', uri: { fsPath: '/repos/b' } },
    ];
    vscodeMock.workspace.workspaceFile = {
      scheme: 'file',
      fsPath: '/workspaces/product.code-workspace',
    };
    const saved = new ContextProvider(noop);
    expect(saved.context.workspaceDirectory).toBe('/workspaces');
    saved.dispose();

    vscodeMock.workspace.workspaceFile = undefined;
    const unsaved = new ContextProvider(noop);
    expect(unsaved.context.workspaceDirectory).toBe('/repos/a');
    unsaved.dispose();
  });

  it('uses scratch in an empty window without claiming a project or an active file directory', () => {
    const scratch = vscodeMock.Uri.file(varroStatePaths.getVarroStateDirectory('scratch')).fsPath;
    vscodeMock.window.activeTextEditor = {
      document: {
        uri: { fsPath: '/other/project/file.ts' },
        languageId: 'typescript',
        isDirty: false,
      },
      selection: { isEmpty: true },
    };
    vscodeMock.workspace.workspaceFile = {
      scheme: 'file',
      fsPath: '/workspaces/empty.code-workspace',
    };
    const provider = new ContextProvider(noop);
    try {
      expect(provider.context).toMatchObject({
        workspacePath: scratch,
        workspaceDirectory: scratch,
        workspaceFolders: [],
        activeWorkspacePath: null,
      });
      expect(provider.getOpenWorkspaceRoot(scratch)).toBe(scratch);
      expect(provider.getOpenWorkspaceRoot('/other/project')).toBeNull();
      expect(provider.getOpenWorkspaceRoot(`${scratch}/nested`)).toBeNull();
    } finally {
      provider.dispose();
    }
  });

  it('returns to scratch when the last project closes and revokes scratch when a project opens', async () => {
    vi.useFakeTimers();
    const provider = new ContextProvider(noop);
    const scratch = vscodeMock.Uri.file(varroStatePaths.getVarroStateDirectory('scratch')).fsPath;
    const workspaceChanged =
      vscodeMock.workspace.onDidChangeWorkspaceFolders.mock.calls.at(-1)![0]!;
    try {
      await provider.selectWorkspace(scratch);
      vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
      workspaceChanged();
      expect(provider.context.workspacePath).toBe('/repo');
      expect(provider.getOpenWorkspaceRoot(scratch)).toBeNull();
      await expect(provider.selectWorkspace(scratch)).rejects.toThrow('not open');
      vscodeMock.workspace.workspaceFolders = [];
      workspaceChanged();
      expect(provider.context.workspacePath).toBe(scratch);
      expect(provider.context.workspaceDirectory).toBe(scratch);
      expect(provider.context.workspaceFolders).toEqual([]);
    } finally {
      provider.dispose();
      vi.useRealTimers();
    }
  });

  it('resolves scratch files but keeps restricted reads inside scratch, including symlinks', async () => {
    const provider = new ContextProvider(noop);
    const scratch = vscodeMock.Uri.file(varroStatePaths.getVarroStateDirectory('scratch')).fsPath;
    const options = { restrictToWorkspace: true, workspaceDirectory: scratch };
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    try {
      await expect(provider.resolvePath('notes/todo.txt', options)).resolves.toEqual({
        path: `${scratch}/notes/todo.txt`,
        relativePath: 'notes/todo.txt',
        type: 'file',
      });
      await expect(
        provider.resolvePath(`${scratch}/notes/todo.txt`, options)
      ).resolves.toMatchObject({ relativePath: 'notes/todo.txt' });
      await expect(provider.resolvePath('../servers/lease.json', options)).resolves.toBeNull();
      await expect(provider.resolvePath('/other/file.txt', options)).resolves.toBeNull();
      fsState.symlinks.set(`${scratch}/linked`, '/other');
      await expect(provider.resolvePath('linked/file.txt', options)).resolves.toBeNull();
    } finally {
      provider.dispose();
    }
  });

  it('opens relative scratch file links with the captured working directory', async () => {
    const provider = new ContextProvider(noop);
    const scratch = vscodeMock.Uri.file(varroStatePaths.getVarroStateDirectory('scratch')).fsPath;
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    try {
      await expect(provider.openPath('notes.txt', { workspaceDirectory: scratch })).resolves.toBe(
        'opened'
      );
      expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
        'vscode.open',
        { fsPath: `${scratch}/notes.txt` },
        { preview: false }
      );
    } finally {
      provider.dispose();
    }
  });

  it('uses the URI path representation when the scratch state path has Windows separators', async () => {
    const nativeScratch = 'C:\\Users\\runneradmin\\AppData\\Local\\Varro\\scratch';
    const statePath = vi
      .spyOn(varroStatePaths, 'getVarroStateDirectory')
      .mockReturnValue(nativeScratch);
    const scratch = vscodeMock.Uri.file(nativeScratch).fsPath;
    const provider = new ContextProvider(noop);
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    try {
      expect(provider.context).toMatchObject({
        workspacePath: scratch,
        workspaceDirectory: scratch,
        workspaceFolders: [],
      });
      expect(provider.getOpenWorkspaceRoot(nativeScratch)).toBe(scratch);
      await expect(
        provider.resolvePath('notes/todo.txt', {
          restrictToWorkspace: true,
          workspaceDirectory: nativeScratch,
        })
      ).resolves.toEqual({
        path: `${scratch}/notes/todo.txt`,
        relativePath: 'notes/todo.txt',
        type: 'file',
      });
      await expect(
        provider.openPath('notes.txt', { workspaceDirectory: nativeScratch })
      ).resolves.toBe('opened');
      expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
        'vscode.open',
        { fsPath: `${scratch}/notes.txt` },
        { preview: false }
      );
    } finally {
      provider.dispose();
      statePath.mockRestore();
    }
  });

  it('finds pasted text in recent terminal output', async () => {
    const provider = new ContextProvider(vi.fn());
    const terminal = { name: 'zsh' };
    vscodeMock.window.activeTerminal = terminal;
    const listener = vscodeMock.window.onDidStartTerminalShellExecution.mock.calls.at(-1)![0]!;
    async function* output() {
      yield '\x1b[31mError: build failed   \x1b[0m\r\n';
      yield '  at compile (src/app.ts:3)\r\n';
    }

    try {
      listener({
        terminal,
        execution: { commandLine: { value: 'npm run build' }, read: output },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(provider.findTerminalText('Error: build failed')).toEqual({
        text: 'Error: build failed',
        terminalName: 'zsh',
      });
      expect(
        provider.findTerminalText(
          'user@host % npm run build\nError: build failed\n  at compile (src/app'
        )
      ).toEqual(expect.objectContaining({ terminalName: 'zsh' }));
      expect(provider.findTerminalText('build')).toBeNull();
      expect(provider.findTerminalText('copied from a browser')).toBeNull();
    } finally {
      provider.dispose();
    }
  });

  it('restores captured terminal output after a window reload reconnects the same process', async () => {
    vi.useFakeTimers();
    const stored = new Map<string, unknown>();
    const workspaceState = {
      get: vi.fn((key: string) => stored.get(key)),
      update: vi.fn((key: string, value: unknown) => {
        stored.set(key, value);
        return Promise.resolve();
      }),
    };
    const before = new ContextProvider(vi.fn(), workspaceState);
    const terminal = { name: 'zsh', processId: Promise.resolve(42) };
    vscodeMock.window.activeTerminal = terminal;
    async function* output() {
      yield 'DONE  Packaged: varro-0.29.12.vsix\r\n';
    }
    try {
      vscodeMock.window.onDidStartTerminalShellExecution.mock.calls.at(-1)![0]!({
        terminal,
        execution: { commandLine: { value: 'npm run package' }, read: output },
      });
      await vi.advanceTimersByTimeAsync(1000);
    } finally {
      before.dispose();
    }

    const reconnected = { name: 'zsh', processId: Promise.resolve(42) };
    vscodeMock.window.activeTerminal = reconnected;
    vscodeMock.window.terminals = [reconnected];
    const after = new ContextProvider(vi.fn(), workspaceState);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(after.findTerminalText('DONE  Packaged: varro-0.29.12.vsix')).toEqual({
        text: 'DONE  Packaged: varro-0.29.12.vsix',
        terminalName: 'zsh',
      });
    } finally {
      after.dispose();
      vscodeMock.window.terminals = [];
      vi.useRealTimers();
    }
  });

  it('does not reuse stale clipboard text when terminal copy captures nothing', async () => {
    clipboardState.current = 'existing clipboard';
    clipboardState.terminalSelection = null;
    const provider = new ContextProvider(vi.fn());

    try {
      const result = await provider.captureTerminalSelection();

      expect(result).toEqual({ ok: false, reason: 'empty-selection' });
      expect(provider.terminalSelection).toBeNull();
      expect(vscodeMock.env.clipboard.writeText).toHaveBeenCalledWith('existing clipboard');
      expect(clipboardState.current).toBe('existing clipboard');
    } finally {
      provider.dispose();
    }
  });

  it('restores the clipboard after capturing terminal selection', async () => {
    clipboardState.current = 'existing clipboard';
    clipboardState.terminalSelection = 'new terminal output';
    const provider = new ContextProvider(vi.fn());

    try {
      const result = await provider.captureTerminalSelection();

      expect(result).toEqual({ ok: true, terminalName: 'Terminal 1' });
      expect(provider.terminalSelection).toEqual({
        text: 'new terminal output',
        terminalName: 'Terminal 1',
      });
      expect(vscodeMock.env.clipboard.writeText).toHaveBeenCalledWith('existing clipboard');
      expect(clipboardState.current).toBe('existing clipboard');
    } finally {
      provider.dispose();
    }
  });

  it('keeps a newer user copy made while terminal capture is finishing', async () => {
    clipboardState.current = 'existing clipboard';
    clipboardState.terminalSelection = 'terminal output';
    const originalRead = vscodeMock.env.clipboard.readText.getMockImplementation()!;
    let reads = 0;
    vscodeMock.env.clipboard.readText.mockImplementation(() => {
      reads += 1;
      if (reads === 3) clipboardState.current = 'new user copy';
      return originalRead();
    });
    const provider = new ContextProvider(vi.fn());

    try {
      await expect(provider.captureTerminalSelection()).resolves.toEqual({
        ok: true,
        terminalName: 'Terminal 1',
      });
      expect(clipboardState.current).toBe('new user copy');
      expect(clipboardState.writes).not.toContain('existing clipboard');
    } finally {
      provider.dispose();
    }
  });

  it('captures a terminal selection that matches the existing clipboard text', async () => {
    clipboardState.current = 'shared text';
    clipboardState.terminalSelection = 'shared text';
    const provider = new ContextProvider(vi.fn());

    try {
      const result = await provider.captureTerminalSelection();

      expect(result).toEqual({ ok: true, terminalName: 'Terminal 1' });
      expect(provider.terminalSelection).toEqual({
        text: 'shared text',
        terminalName: 'Terminal 1',
      });
      expect(clipboardState.current).toBe('shared text');
    } finally {
      provider.dispose();
    }
  });

  it('never surfaces the priming sentinel as a terminal selection', async () => {
    clipboardState.current = 'existing clipboard';
    clipboardState.terminalSelection = null;
    const provider = new ContextProvider(vi.fn());

    try {
      const result = await provider.captureTerminalSelection();

      expect(result).toEqual({ ok: false, reason: 'empty-selection' });
      expect(provider.terminalSelection).toBeNull();
      expect(
        clipboardState.writes.some((value) => value.includes('varro-terminal-selection-'))
      ).toBe(true);
      expect(clipboardState.current).not.toContain('varro-terminal-selection-');
    } finally {
      provider.dispose();
    }
  });

  it('serializes overlapping captures so neither reads the other sentinel', async () => {
    clipboardState.current = 'existing clipboard';
    clipboardState.terminalSelection = 'terminal output';
    const provider = new ContextProvider(vi.fn());

    try {
      const [first, second] = await Promise.all([
        provider.captureTerminalSelection(),
        provider.captureTerminalSelection(),
      ]);

      expect(first).toEqual({ ok: true, terminalName: 'Terminal 1' });
      expect(second).toEqual({ ok: true, terminalName: 'Terminal 1' });
      expect(provider.terminalSelection).toEqual({
        text: 'terminal output',
        terminalName: 'Terminal 1',
      });
      expect(clipboardState.current).toBe('existing clipboard');
      expect(clipboardState.current).not.toContain('varro-terminal-selection-');
    } finally {
      provider.dispose();
    }
  });

  it('does not strand a sentinel when overlapping captures find no selection', async () => {
    clipboardState.current = 'existing clipboard';
    clipboardState.terminalSelection = null;
    const provider = new ContextProvider(vi.fn());

    try {
      const results = await Promise.all([
        provider.captureTerminalSelection(),
        provider.captureTerminalSelection(),
        provider.captureTerminalSelection(),
      ]);

      for (const result of results) {
        expect(result).toEqual({ ok: false, reason: 'empty-selection' });
      }
      expect(clipboardState.current).toBe('existing clipboard');
    } finally {
      provider.dispose();
    }
  });

  it('does not leave the sentinel behind when the priming write resolves late', async () => {
    clipboardState.current = 'existing clipboard';
    clipboardState.terminalSelection = null;
    let releasePrime: () => void = noop;
    const primePromise = new Promise<void>((resolve) => {
      releasePrime = resolve;
    });
    clipboardState.deferWrite = { promise: primePromise, resolve: releasePrime };
    vi.useFakeTimers();
    const provider = new ContextProvider(vi.fn());

    try {
      const capture = provider.captureTerminalSelection();
      const settled = expect(capture).rejects.toThrow(/Timed out priming clipboard/);
      // Push past the 1500ms prime timeout *and* the bounded settle wait in the
      // restore, so the write really is still outstanding when cleanup runs.
      await vi.advanceTimersByTimeAsync(5_000);
      await settled;
      expect(clipboardState.current).toBe('existing clipboard');
      // A failed capture must not leave a previous selection behind.
      expect(provider.terminalSelection).toBeNull();

      // Now the abandoned write finally lands, clobbering the restore. It must
      // be undone rather than left as the user's clipboard contents.
      releasePrime();
      await vi.advanceTimersByTimeAsync(5_000);

      expect(clipboardState.current).toBe('existing clipboard');
      expect(clipboardState.current).not.toContain('varro-terminal-selection-');
    } finally {
      provider.dispose();
      vi.useRealTimers();
    }
  });

  it('does not overwrite an unknown clipboard value after a terminal copy times out', async () => {
    clipboardState.current = 'existing clipboard';
    clipboardState.terminalSelection = 'late terminal output';
    let releaseCopy: () => void = noop;
    const copyPromise = new Promise<void>((resolve) => {
      releaseCopy = resolve;
    });
    clipboardState.deferCopy = { promise: copyPromise, resolve: releaseCopy };
    vi.useFakeTimers();
    const provider = new ContextProvider(vi.fn());

    try {
      const firstCapture = provider.captureTerminalSelection();
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(firstCapture).rejects.toThrow(/Timed out copying terminal selection/);

      clipboardState.terminalSelection = null;
      const secondCapture = provider.captureTerminalSelection();
      const secondSettled = vi.fn();
      void secondCapture.then(secondSettled, secondSettled);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(secondSettled).not.toHaveBeenCalled();

      releaseCopy();
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(secondCapture).resolves.toEqual({ ok: false, reason: 'empty-selection' });
      expect(clipboardState.current).toBe('late terminal output');
    } finally {
      provider.dispose();
      vi.useRealTimers();
    }
  });

  it('keeps a user copy when a timed-out terminal command finishes without copying', async () => {
    clipboardState.current = 'existing clipboard';
    clipboardState.terminalSelection = null;
    let releaseCopy: () => void = noop;
    clipboardState.deferCopy = {
      promise: new Promise<void>((resolve) => {
        releaseCopy = resolve;
      }),
      resolve: () => releaseCopy(),
    };
    vi.useFakeTimers();
    const provider = new ContextProvider(vi.fn());

    try {
      const capture = provider.captureTerminalSelection();
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(capture).rejects.toThrow(/Timed out copying terminal selection/);
      clipboardState.current = 'new user copy';
      releaseCopy();
      await vi.advanceTimersByTimeAsync(1_000);

      expect(clipboardState.current).toBe('new user copy');
      expect(clipboardState.writes).not.toContain('new user copy');
    } finally {
      provider.dispose();
      vi.useRealTimers();
    }
  });

  it('does not wedge the capture queue when a clipboard restore never settles', async () => {
    clipboardState.current = 'existing clipboard';
    clipboardState.terminalSelection = 'first terminal output';
    const neverSettles = new Promise<void>(() => undefined);
    clipboardState.deferWrite = {
      promise: neverSettles,
      resolve: noop,
      value: 'existing clipboard',
    };
    vi.useFakeTimers();
    const provider = new ContextProvider(vi.fn());

    try {
      const firstCapture = provider.captureTerminalSelection();
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(firstCapture).resolves.toEqual({ ok: true, terminalName: 'Terminal 1' });

      clipboardState.terminalSelection = 'second terminal output';
      const secondCapture = provider.captureTerminalSelection();
      const secondSettled = vi.fn();
      void secondCapture.then(secondSettled, secondSettled);
      await vi.advanceTimersByTimeAsync(7_000);
      expect(secondSettled).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(3_000);

      await expect(secondCapture).resolves.toEqual({ ok: true, terminalName: 'Terminal 1' });
      expect(provider.terminalSelection).toEqual({
        text: 'second terminal output',
        terminalName: 'Terminal 1',
      });
    } finally {
      provider.dispose();
      vi.useRealTimers();
    }
  });

  it('waits for a timed-out clipboard restore to settle before starting the next capture', async () => {
    clipboardState.current = 'existing clipboard';
    clipboardState.terminalSelection = 'first terminal output';
    let releaseRestore: () => void = noop;
    const restorePromise = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    clipboardState.deferWrite = {
      promise: restorePromise,
      resolve: releaseRestore,
      value: 'existing clipboard',
    };
    vi.useFakeTimers();
    const provider = new ContextProvider(vi.fn());

    try {
      const firstCapture = provider.captureTerminalSelection();
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(firstCapture).resolves.toEqual({ ok: true, terminalName: 'Terminal 1' });

      clipboardState.terminalSelection = 'second terminal output';
      const secondCapture = provider.captureTerminalSelection();
      const secondSettled = vi.fn();
      void secondCapture.then(secondSettled, secondSettled);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(secondSettled).not.toHaveBeenCalled();
      expect(vscodeMock.commands.executeCommand).toHaveBeenCalledTimes(1);

      releaseRestore();
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(secondCapture).resolves.toEqual({ ok: true, terminalName: 'Terminal 1' });
      expect(vscodeMock.commands.executeCommand).toHaveBeenCalledTimes(2);
      expect(provider.terminalSelection).toEqual({
        text: 'second terminal output',
        terminalName: 'Terminal 1',
      });
      expect(clipboardState.current).toBe('existing clipboard');
    } finally {
      provider.dispose();
      vi.useRealTimers();
    }
  });

  it('clears a prior selection when a later capture throws', async () => {
    clipboardState.current = 'existing clipboard';
    clipboardState.terminalSelection = 'terminal output';
    const provider = new ContextProvider(vi.fn());

    try {
      await provider.captureTerminalSelection();
      expect(provider.terminalSelection).toEqual({
        text: 'terminal output',
        terminalName: 'Terminal 1',
      });

      // The copy command itself fails; the previous capture must not survive as
      // stale state, since it is replayed into webview initialization.
      vscodeMock.commands.executeCommand.mockRejectedValueOnce(new Error('command failed'));

      await expect(provider.captureTerminalSelection()).rejects.toThrow('command failed');
      expect(provider.terminalSelection).toBeNull();
      expect(clipboardState.current).toBe('existing clipboard');
    } finally {
      provider.dispose();
    }
  });

  it('allows a contained entry whose name begins with dots', async () => {
    const provider = new ContextProvider(vi.fn());

    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue({ uri: { fsPath: '/repo' } });
    vscodeMock.workspace.openTextDocument.mockResolvedValue({ getText: () => 'config' });

    try {
      // `..config` is a real entry inside the workspace, not a climb out of it.
      await expect(
        provider.readFile('/repo/..config/file', { restrictToWorkspace: true })
      ).resolves.toBe('config');
    } finally {
      provider.dispose();
    }
  });

  it('clears stale terminal selection when a later capture fails', async () => {
    clipboardState.current = 'existing clipboard';
    clipboardState.terminalSelection = 'new terminal output';
    const provider = new ContextProvider(vi.fn());

    try {
      await provider.captureTerminalSelection();
      expect(provider.terminalSelection).toEqual({
        text: 'new terminal output',
        terminalName: 'Terminal 1',
      });

      clipboardState.terminalSelection = null;
      const result = await provider.captureTerminalSelection();

      expect(result).toEqual({ ok: false, reason: 'empty-selection' });
      expect(provider.terminalSelection).toBeNull();
    } finally {
      provider.dispose();
    }
  });

  it('returns no-terminal and clears prior terminal selection when no terminal is active', async () => {
    clipboardState.current = 'existing clipboard';
    clipboardState.terminalSelection = 'new terminal output';
    const provider = new ContextProvider(vi.fn());

    try {
      await provider.captureTerminalSelection();
      expect(provider.terminalSelection).toEqual({
        text: 'new terminal output',
        terminalName: 'Terminal 1',
      });

      vscodeMock.window.activeTerminal = undefined;

      const result = await provider.captureTerminalSelection();

      expect(result).toEqual({ ok: false, reason: 'no-terminal' });
      expect(provider.terminalSelection).toBeNull();
    } finally {
      provider.dispose();
    }
  });

  it('reads absolute paths outside the workspace when unrestricted', async () => {
    const provider = new ContextProvider(vi.fn());

    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(undefined);
    vscodeMock.workspace.openTextDocument.mockResolvedValue({ getText: () => 'secret' });

    try {
      await expect(provider.readFile('/etc/passwd')).resolves.toBe('secret');
    } finally {
      provider.dispose();
    }
  });

  it('refuses absolute paths outside the workspace when restricted', async () => {
    const provider = new ContextProvider(vi.fn());

    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(undefined);
    vscodeMock.workspace.openTextDocument.mockResolvedValue({ getText: () => 'secret' });

    try {
      await expect(
        provider.readFile('/etc/passwd', { restrictToWorkspace: true })
      ).resolves.toBeNull();
      await expect(
        provider.resolvePath('/etc/passwd', { restrictToWorkspace: true })
      ).resolves.toBeNull();
      expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it('still reads restricted absolute paths inside the workspace', async () => {
    const provider = new ContextProvider(vi.fn());

    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue({ uri: { fsPath: '/repo' } });
    vscodeMock.workspace.openTextDocument.mockResolvedValue({ getText: () => 'source' });

    try {
      await expect(
        provider.readFile('/repo/src/app.ts', { restrictToWorkspace: true })
      ).resolves.toBe('source');
    } finally {
      provider.dispose();
    }
  });

  it('authorizes only exact open workspace roots', () => {
    vscodeMock.workspace.workspaceFolders = [
      { name: 'repo', uri: { fsPath: '/repo' } },
      { name: 'other', uri: { fsPath: 'C:\\Projects\\Other' } },
    ];
    const provider = new ContextProvider(vi.fn());

    try {
      expect(provider.isOpenWorkspaceRoot('/repo/')).toBe(true);
      expect(provider.isOpenWorkspaceRoot('c:/projects/other/')).toBe(true);
      expect(provider.getOpenWorkspaceRoot('c:/projects/other/')).toBe('C:\\Projects\\Other');
      expect(provider.isOpenWorkspaceRoot('/repo/nested')).toBe(false);
      expect(provider.isOpenWorkspaceRoot('/outside')).toBe(false);
    } finally {
      provider.dispose();
    }
  });

  it('binds restricted relative resolution to the requested open workspace root', async () => {
    const first = { name: 'first', uri: { fsPath: '/first' } };
    const second = { name: 'second', uri: { fsPath: '/second' } };
    vscodeMock.workspace.workspaceFolders = [first, second];
    vscodeMock.workspace.fs.stat.mockImplementation(async (uri: { fsPath: string }) => {
      if (uri.fsPath === '/second/RALPH.md') return { type: 0 };
      throw new Error('File not found');
    });
    vscodeMock.workspace.getWorkspaceFolder.mockImplementation((uri: { fsPath: string }) =>
      uri.fsPath.startsWith('/second/') ? second : first
    );
    vscodeMock.workspace.openTextDocument.mockResolvedValue({ getText: () => '# Plan' });
    const provider = new ContextProvider(vi.fn());

    try {
      await expect(
        provider.readFile('RALPH.md', {
          restrictToWorkspace: true,
          workspaceDirectory: '/second/',
        })
      ).resolves.toBe('# Plan');
      expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith({
        fsPath: '/second/RALPH.md',
      });
      expect(vscodeMock.workspace.fs.stat).not.toHaveBeenCalledWith({
        fsPath: '/first/RALPH.md',
      });
    } finally {
      provider.dispose();
    }
  });

  it('fails closed when a restricted workspace binding is not open', async () => {
    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    const provider = new ContextProvider(vi.fn());

    try {
      await expect(
        provider.readFile('RALPH.md', {
          restrictToWorkspace: true,
          workspaceDirectory: '/other',
        })
      ).resolves.toBeNull();
      expect(vscodeMock.workspace.fs.stat).not.toHaveBeenCalled();
      expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it('rejects an absolute plan in another open root when resolution is root-bound', async () => {
    const first = { name: 'first', uri: { fsPath: '/first' } };
    const second = { name: 'second', uri: { fsPath: '/second' } };
    vscodeMock.workspace.workspaceFolders = [first, second];
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(second);
    vscodeMock.workspace.asRelativePath.mockReturnValue('RALPH.md');
    vscodeMock.workspace.openTextDocument.mockResolvedValue({ getText: () => '# Other plan' });
    const provider = new ContextProvider(vi.fn());

    try {
      await expect(
        provider.readFile('/second/RALPH.md', {
          restrictToWorkspace: true,
          workspaceDirectory: '/first',
        })
      ).resolves.toBeNull();
      expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it('resolves sibling-root metadata without broadening restricted file reads', async () => {
    const first = { name: 'first', uri: { fsPath: '/first' } };
    const second = { name: 'second', uri: { fsPath: '/second' } };
    vscodeMock.workspace.workspaceFolders = [first, second];
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(second);
    vscodeMock.workspace.asRelativePath.mockReturnValue('RALPH.md');
    vscodeMock.workspace.openTextDocument.mockResolvedValue({ getText: () => '# Other plan' });
    const provider = new ContextProvider(vi.fn());

    try {
      await expect(
        provider.resolvePath('/second/RALPH.md', {
          restrictToWorkspace: true,
          workspaceDirectory: '/first',
          allowSiblingWorkspaceFolders: true,
        })
      ).resolves.toMatchObject({ path: '/second/RALPH.md', type: 'file' });
      await expect(
        provider.readFile('/second/RALPH.md', {
          restrictToWorkspace: true,
          workspaceDirectory: '/first',
        })
      ).resolves.toBeNull();
      expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it('rejects raw parent traversal before restricted absolute resolution', async () => {
    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    const provider = new ContextProvider(vi.fn());

    try {
      await expect(
        provider.readFile('/repo/src/../secret.txt', {
          restrictToWorkspace: true,
          workspaceDirectory: '/repo',
        })
      ).resolves.toBeNull();
      expect(vscodeMock.workspace.fs.stat).not.toHaveBeenCalled();
      expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it('allows trusted unrestricted absolute reads with lexical parent segments', async () => {
    const provider = new ContextProvider(vi.fn());
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(undefined);
    vscodeMock.workspace.openTextDocument.mockResolvedValue({ getText: () => 'trusted' });

    try {
      await expect(provider.readFile('/repo/src/../trusted.txt')).resolves.toBe('trusted');
      expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith({
        fsPath: '/repo/src/../trusted.txt',
      });
    } finally {
      provider.dispose();
    }
  });

  it('refuses an absolute path that reaches outside via a workspace symlink', async () => {
    const provider = new ContextProvider(vi.fn());

    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    // `/repo/vendor` is a symlink to `/etc`, so `/repo/vendor/passwd` is
    // lexically inside the workspace but canonically outside it.
    fsState.symlinks.set('/repo/vendor', '/etc');
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue({ uri: { fsPath: '/repo' } });
    vscodeMock.workspace.openTextDocument.mockResolvedValue({ getText: () => 'secret' });

    try {
      await expect(
        provider.readFile('/repo/vendor/passwd', { restrictToWorkspace: true })
      ).resolves.toBeNull();
      await expect(
        provider.resolvePath('/repo/vendor/passwd', { restrictToWorkspace: true })
      ).resolves.toBeNull();
      expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it('refuses a relative path that reaches outside via a workspace symlink', async () => {
    const provider = new ContextProvider(vi.fn());

    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    fsState.symlinks.set('/repo/vendor', '/etc');
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue({ uri: { fsPath: '/repo' } });
    vscodeMock.workspace.openTextDocument.mockResolvedValue({ getText: () => 'secret' });

    try {
      await expect(
        provider.readFile('vendor/passwd', { restrictToWorkspace: true })
      ).resolves.toBeNull();
      expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it('allows a symlink that stays inside the workspace', async () => {
    const provider = new ContextProvider(vi.fn());

    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    fsState.symlinks.set('/repo/link', '/repo/real');
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue({ uri: { fsPath: '/repo' } });
    vscodeMock.workspace.openTextDocument.mockResolvedValue({ getText: () => 'source' });

    try {
      await expect(
        provider.readFile('/repo/link/app.ts', { restrictToWorkspace: true })
      ).resolves.toBe('source');
    } finally {
      provider.dispose();
    }
  });

  it('opens the verified canonical path, not the unverified symlink path', async () => {
    const provider = new ContextProvider(vi.fn());

    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    fsState.symlinks.set('/repo/link', '/repo/real');
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue({ uri: { fsPath: '/repo' } });
    vscodeMock.workspace.openTextDocument.mockResolvedValue({ getText: () => 'source' });

    try {
      await provider.readFile('/repo/link/app.ts', { restrictToWorkspace: true });

      // Reading the original path would leave a window for the symlink to be
      // repointed between the containment check and the open.
      expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith({
        fsPath: '/repo/real/app.ts',
      });
    } finally {
      provider.dispose();
    }
  });

  it('opens the requested path unchanged when the caller is unrestricted', async () => {
    const provider = new ContextProvider(vi.fn());

    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    fsState.symlinks.set('/repo/link', '/repo/real');
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue({ uri: { fsPath: '/repo' } });
    vscodeMock.workspace.openTextDocument.mockResolvedValue({ getText: () => 'source' });

    try {
      await provider.readFile('/repo/link/app.ts');

      expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith({
        fsPath: '/repo/link/app.ts',
      });
    } finally {
      provider.dispose();
    }
  });

  it('returns the verified canonical path with lexical display metadata', async () => {
    const provider = new ContextProvider(vi.fn());

    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    fsState.symlinks.set('/repo/link', '/repo/real');
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue({ uri: { fsPath: '/repo' } });
    vscodeMock.workspace.asRelativePath.mockReturnValue('link/app.ts');

    try {
      await expect(
        provider.resolvePath('/repo/link/app.ts', { restrictToWorkspace: true })
      ).resolves.toEqual({
        path: '/repo/real/app.ts',
        relativePath: 'link/app.ts',
        type: 'file',
      });
      expect(vscodeMock.workspace.fs.stat).toHaveBeenLastCalledWith({
        fsPath: '/repo/real/app.ts',
      });
    } finally {
      provider.dispose();
    }
  });

  it('allows a workspace root that is itself reached through a symlink', async () => {
    const provider = new ContextProvider(vi.fn());

    // The workspace folder path is a symlink; both sides canonicalize together.
    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    fsState.symlinks.set('/repo', '/private/repo');
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue({ uri: { fsPath: '/repo' } });
    vscodeMock.workspace.openTextDocument.mockResolvedValue({ getText: () => 'source' });

    try {
      await expect(
        provider.readFile('/repo/src/app.ts', { restrictToWorkspace: true })
      ).resolves.toBe('source');
    } finally {
      provider.dispose();
    }
  });

  it('still follows a workspace symlink when the caller is unrestricted', async () => {
    const provider = new ContextProvider(vi.fn());

    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    fsState.symlinks.set('/repo/vendor', '/etc');
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue({ uri: { fsPath: '/repo' } });
    vscodeMock.workspace.openTextDocument.mockResolvedValue({ getText: () => 'contents' });

    try {
      await expect(provider.readFile('/repo/vendor/passwd')).resolves.toBe('contents');
    } finally {
      provider.dispose();
    }
  });

  it('refuses workspace-relative paths that climb out of the folder', async () => {
    const provider = new ContextProvider(vi.fn());

    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue({ uri: { fsPath: '/repo' } });
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.workspace.openTextDocument.mockResolvedValue({ getText: () => 'secret' });

    try {
      await expect(
        provider.readFile('../../etc/passwd', { restrictToWorkspace: true })
      ).resolves.toBeNull();
      expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it('does not open a missing diff path that climbs out of the workspace', async () => {
    const provider = new ContextProvider(vi.fn());

    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(undefined);
    vscodeMock.workspace.fs.stat.mockRejectedValue(new Error('File not found'));
    vscodeMock.extensions.getExtension.mockReturnValue(undefined);

    try {
      await provider.openPath('../outside/secret.ts', { kind: 'file', view: 'diff' });

      expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
      expect(vscodeMock.window.showTextDocument).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it.each(['png', 'jpg', 'svg', 'pdf', 'custom'])(
    'opens existing .%s response files with the registered editor instead of forcing text',
    async (extension) => {
      const provider = new ContextProvider(noop);
      const folder = { name: 'repo', uri: { fsPath: '/repo' } };
      const uri = { fsPath: `/repo/dist/dynatrace-after.${extension}` };
      vscodeMock.workspace.workspaceFolders = [folder];
      vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(folder);
      vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
      vscodeMock.workspace.openTextDocument.mockRejectedValue(new Error('File seems to be binary'));

      try {
        await expect(
          provider.openPath(`dist/dynatrace-after.${extension}`, {
            kind: 'file',
            workspaceDirectory: '/repo',
          })
        ).resolves.toBe('opened');
        expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith('vscode.open', uri, {
          preview: false,
        });
        expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
        expect(vscodeMock.window.showTextDocument).not.toHaveBeenCalled();
        expect(vscodeMock.workspace.findFiles).not.toHaveBeenCalled();
      } finally {
        provider.dispose();
      }
    }
  );

  it('opens the resolved report URI at its heading in the Markdown preview', async () => {
    const provider = new ContextProvider(noop);
    const fsPath = '/repo/reports/Expose flexibility and resource efficiency.md';
    const fragment = 'let-a-preview-start-only-the-host-it-needs';
    const uri = { fsPath, with: (change: { fragment: string }) => ({ fsPath, ...change }) };
    vscodeMock.Uri.file.mockReturnValueOnce(uri);
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: vscodeMock.FileType.File });
    try {
      await expect(provider.openPath(fsPath, { fragment, exact: true })).resolves.toBe('opened');
      expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith('markdown.showPreview', {
        fsPath,
        fragment,
      });
    } finally {
      provider.dispose();
    }
  });

  it('opens an existing report normally when its Markdown preview is unavailable', async () => {
    const provider = new ContextProvider(noop);
    const fsPath = '/repo/reports/plan.md';
    const uri = { fsPath, with: (change: { fragment: string }) => ({ fsPath, ...change }) };
    vscodeMock.Uri.file.mockReturnValueOnce(uri);
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: vscodeMock.FileType.File });
    vscodeMock.commands.executeCommand.mockRejectedValueOnce(
      new Error("command 'markdown.showPreview' not found")
    );
    try {
      await expect(
        provider.openPath(fsPath, { fragment: 'next-steps', exact: true })
      ).resolves.toBe('opened');
      expect(vscodeMock.commands.executeCommand).toHaveBeenLastCalledWith('vscode.open', uri, {
        preview: false,
      });
      expect(loggerMock.error).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it('reports an unavailable file when its registered editor fails to open', async () => {
    const provider = new ContextProvider(noop);
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.commands.executeCommand.mockRejectedValueOnce(new Error('Editor failed to open'));

    try {
      await expect(provider.openPath('/repo/dist/screenshot.png')).resolves.toBe('unavailable');
      expect(loggerMock.error).toHaveBeenCalledWith(
        'Failed to open file /repo/dist/screenshot.png:',
        expect.objectContaining({ message: 'Editor failed to open' })
      );
    } finally {
      provider.dispose();
    }
  });

  it('opens absolute paths outside the workspace', async () => {
    const provider = new ContextProvider(vi.fn());
    const uri = { fsPath: '/tmp/varro-drop.txt' };

    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(undefined);

    try {
      await provider.openPath('/tmp/varro-drop.txt');

      expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith('vscode.open', uri, {
        preview: false,
      });
    } finally {
      provider.dispose();
    }
  });

  it('uses an explicit workspace only for relative open paths', async () => {
    const provider = new ContextProvider(vi.fn());
    const repoA = { name: 'repo-a', uri: { fsPath: '/repo-a' } };
    const repoB = { name: 'repo-b', uri: { fsPath: '/repo-b' } };
    vscodeMock.workspace.workspaceFolders = [repoA, repoB];
    vscodeMock.workspace.getWorkspaceFolder.mockImplementation((uri: { fsPath: string }) =>
      uri.fsPath.startsWith('/repo-a/')
        ? repoA
        : uri.fsPath.startsWith('/repo-b/')
          ? repoB
          : undefined
    );
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });

    try {
      await provider.openPath('src/app.ts', { workspaceDirectory: '/repo-b' });
      await provider.openPath('/tmp/outside.ts', { workspaceDirectory: '/repo-b' });

      expect(vscodeMock.commands.executeCommand).toHaveBeenNthCalledWith(
        1,
        'vscode.open',
        { fsPath: '/repo-b/src/app.ts' },
        { preview: false }
      );
      expect(vscodeMock.commands.executeCommand).toHaveBeenNthCalledWith(
        2,
        'vscode.open',
        { fsPath: '/tmp/outside.ts' },
        { preview: false }
      );
    } finally {
      provider.dispose();
    }
  });

  it('does not search other roots when a relative path workspace is no longer open', async () => {
    const provider = new ContextProvider(vi.fn());
    vscodeMock.workspace.workspaceFolders = [{ name: 'repo-a', uri: { fsPath: '/repo-a' } }];
    vscodeMock.workspace.findFiles.mockResolvedValue([{ fsPath: '/repo-a/src/app.ts' }]);

    try {
      await expect(
        provider.openPath('src/app.ts', { workspaceDirectory: '/closed-repo' })
      ).resolves.toBe('unavailable');
      expect(vscodeMock.workspace.findFiles).not.toHaveBeenCalled();
      expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it('opens a unique workspace file for a missing root-level basename reference', async () => {
    const provider = new ContextProvider(vi.fn());
    const missingUri = { fsPath: '/repo/MarkdownRenderer.tsx' };
    const matchedUri = { fsPath: '/repo/src/webview/components/MarkdownRenderer.tsx' };
    const document = { uri: matchedUri, lineCount: 2000 };
    const editor = {
      selection: null,
      revealRange: vi.fn(),
    };

    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue({ uri: { fsPath: '/repo' } });
    vscodeMock.workspace.fs.stat.mockImplementation(async (uri: { fsPath: string }) => {
      if (uri.fsPath === missingUri.fsPath) throw new Error('File not found');
      return { type: 0 };
    });
    vscodeMock.workspace.findFiles.mockResolvedValue([matchedUri]);
    vscodeMock.workspace.openTextDocument.mockResolvedValue(document);
    vscodeMock.window.showTextDocument.mockResolvedValue(editor);

    try {
      await provider.openPath('/repo/MarkdownRenderer.tsx', { kind: 'file', line: 1447 });

      expect(vscodeMock.workspace.findFiles).toHaveBeenCalledWith(
        new vscodeMock.RelativePattern({ fsPath: '/repo' }, '**/MarkdownRenderer.tsx'),
        expect.any(vscodeMock.RelativePattern),
        100,
        expect.objectContaining({ isCancellationRequested: false })
      );
      expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith(matchedUri);
      expect(editor.selection).toEqual({
        start: { line: 1446, character: 0 },
        end: { line: 1446, character: 0 },
      });
      expect(editor.revealRange).toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it('leaves duplicate basename references unopened when the picker is cancelled', async () => {
    const provider = new ContextProvider(vi.fn());

    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    vscodeMock.workspace.fs.stat.mockRejectedValue(new Error('File not found'));
    vscodeMock.workspace.findFiles.mockResolvedValue([
      { fsPath: '/repo/src/first/Shared.ts' },
      { fsPath: '/repo/src/second/Shared.ts' },
    ]);

    try {
      await expect(provider.openPath('/repo/Shared.ts', { kind: 'file' })).resolves.toBe(
        'cancelled'
      );

      expect(vscodeMock.window.showQuickPick).toHaveBeenCalledWith(
        [
          {
            label: join('src', 'first', 'Shared.ts'),
            description: '/repo/src/first/Shared.ts',
            uri: { fsPath: '/repo/src/first/Shared.ts' },
          },
          {
            label: join('src', 'second', 'Shared.ts'),
            description: '/repo/src/second/Shared.ts',
            uri: { fsPath: '/repo/src/second/Shared.ts' },
          },
        ],
        expect.objectContaining({ matchOnDescription: true })
      );
      expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
      expect(vscodeMock.window.showTextDocument).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it('does not open an unrelated workspace match for a missing absolute file', async () => {
    const provider = new ContextProvider(vi.fn());
    const unrelatedUri = { fsPath: '/other/src/Shared.ts' };
    vscodeMock.workspace.workspaceFolders = [{ name: 'other', uri: { fsPath: '/other' } }];
    vscodeMock.workspace.fs.stat.mockImplementation(async (uri: { fsPath: string }) => {
      if (uri.fsPath === '/repo/Shared.ts') throw new Error('File not found');
      return { type: 0 };
    });
    vscodeMock.workspace.findFiles.mockImplementation(async (pattern: unknown) =>
      pattern instanceof vscodeMock.RelativePattern ? [] : [unrelatedUri]
    );
    vscodeMock.workspace.openTextDocument.mockResolvedValue({ uri: unrelatedUri });
    vscodeMock.window.showTextDocument.mockResolvedValue({});
    fsState.directories.set('/repo', []);

    try {
      await expect(provider.openPath('/repo/Shared.ts', { kind: 'file' })).resolves.toBe(
        'unavailable'
      );
      expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it.each(['/repo', '/repo/packages/app', '/worktrees/feature', '/scratch/no-project'])(
    'resolves relative references in the authorized session directory %s',
    async (sessionDirectory) => {
      const provider = new ContextProvider(vi.fn());
      const uri = { fsPath: `${sessionDirectory}/src/app.ts` };
      vscodeMock.workspace.workspaceFolders = [{ name: 'other', uri: { fsPath: '/other' } }];
      vscodeMock.workspace.fs.stat.mockImplementation(async (candidate: { fsPath: string }) => {
        if (candidate.fsPath !== uri.fsPath) throw new Error('File not found');
        return { type: 0 };
      });
      try {
        await expect(
          provider.openPath('./src/app.ts', {
            workspaceDirectory: '/other',
            sessionDirectory,
          })
        ).resolves.toBe('opened');
        expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith('vscode.open', uri, {
          preview: false,
        });
        expect(vscodeMock.workspace.findFiles).not.toHaveBeenCalled();
      } finally {
        provider.dispose();
      }
    }
  );

  it.each([
    'packages/app/src/file.py',
    './packages/app/src/file.py',
    'repo/packages/app/src/file.py',
  ])(
    'resolves nested-session workspace reference %s in its owning workspace',
    async (reference) => {
      const provider = new ContextProvider(vi.fn());
      const folder = { name: 'repo', uri: { fsPath: '/repo' } };
      const other = { name: 'other', uri: { fsPath: '/other' } };
      const uri = { fsPath: '/repo/packages/app/src/file.py' };
      vscodeMock.workspace.workspaceFolders = [other, folder];
      vscodeMock.workspace.getWorkspaceFolder.mockImplementation((candidate: { fsPath: string }) =>
        candidate.fsPath.startsWith('/repo/') ? folder : other
      );
      vscodeMock.workspace.fs.stat.mockImplementation(async (candidate: { fsPath: string }) => {
        if (candidate.fsPath !== uri.fsPath) throw new Error('File not found');
        return { type: 0 };
      });
      try {
        await expect(
          provider.openPath(reference, {
            workspaceDirectory: '/other',
            sessionDirectory: '/repo/packages/app',
          })
        ).resolves.toBe('opened');
        expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith('vscode.open', uri, {
          preview: false,
        });
      } finally {
        provider.dispose();
      }
    }
  );

  it('prefers an exact session-relative file over a workspace-relative namesake', async () => {
    const provider = new ContextProvider(vi.fn());
    const folder = { name: 'repo', uri: { fsPath: '/repo' } };
    vscodeMock.workspace.workspaceFolders = [folder];
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(folder);
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    try {
      await expect(
        provider.openPath('src/file.py', {
          workspaceDirectory: '/repo',
          sessionDirectory: '/repo/packages/app',
        })
      ).resolves.toBe('opened');
      expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
        'vscode.open',
        { fsPath: '/repo/packages/app/src/file.py' },
        { preview: false }
      );
      expect(vscodeMock.workspace.fs.stat).not.toHaveBeenCalledWith({
        fsPath: '/repo/src/file.py',
      });
    } finally {
      provider.dispose();
    }
  });

  it('does not fall back to an unrelated workspace for an external session', async () => {
    const provider = new ContextProvider(vi.fn());
    vscodeMock.workspace.workspaceFolders = [{ name: 'other', uri: { fsPath: '/other' } }];
    vscodeMock.workspace.fs.stat.mockImplementation(async (candidate: { fsPath: string }) => {
      if (candidate.fsPath !== '/other/src/file.py') throw new Error('File not found');
      return { type: 0 };
    });
    try {
      await expect(
        provider.openPath('src/file.py', {
          workspaceDirectory: '/other',
          sessionDirectory: '/worktrees/feature',
        })
      ).resolves.toBe('unavailable');
      expect(vscodeMock.workspace.fs.stat).not.toHaveBeenCalledWith({
        fsPath: '/other/src/file.py',
      });
      expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalledWith(
        'vscode.open',
        expect.anything(),
        expect.anything()
      );
    } finally {
      provider.dispose();
    }
  });

  it.each(['perceiver_lang_io.py', 'models/perceiver_lang_io.py', './models/perceiver_lang_io.py'])(
    'resolves missing relative reference %s by its complete suffix inside the session',
    async (reference) => {
      const provider = new ContextProvider(vi.fn());
      const uri = { fsPath: '/repo/packages/app/src/models/perceiver_lang_io.py' };
      const folder = { name: 'repo', uri: { fsPath: '/repo' } };
      vscodeMock.workspace.workspaceFolders = [folder];
      vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(folder);
      vscodeMock.workspace.fs.stat.mockImplementation(async (candidate: { fsPath: string }) => {
        if (
          candidate.fsPath !== uri.fsPath &&
          candidate.fsPath !== `/repo/${reference.replace(/^\.\//, '')}`
        ) {
          throw new Error('File not found');
        }
        return { type: 0 };
      });
      vscodeMock.workspace.findFiles.mockResolvedValue([uri]);
      const editor = { selection: null, revealRange: vi.fn() };
      vscodeMock.workspace.openTextDocument.mockResolvedValue({
        uri,
        lineCount: 800,
        lineAt: vi.fn(() => ({ text: 'last cited line' })),
      });
      vscodeMock.window.showTextDocument.mockResolvedValue(editor);
      try {
        await expect(
          provider.openPath(reference, {
            sessionDirectory: '/repo/packages/app',
            line: 710,
            endLine: 744,
          })
        ).resolves.toBe('opened');
        expect(vscodeMock.workspace.findFiles).toHaveBeenCalledWith(
          new vscodeMock.RelativePattern(
            { fsPath: '/repo/packages/app' },
            `**/${reference.replace(/^\.\//, '')}`
          ),
          expect.any(vscodeMock.RelativePattern),
          100,
          expect.objectContaining({ isCancellationRequested: false })
        );
        expect(editor.selection).toEqual({
          start: { line: 709, character: 0 },
          end: { line: 743, character: 15 },
        });
        expect(editor.revealRange).toHaveBeenCalledWith(
          editor.selection,
          vscodeMock.TextEditorRevealType.InCenter
        );
      } finally {
        provider.dispose();
      }
    }
  );

  it.each(['index', 'traversal'])(
    'opens the chosen ambiguous suffix match from %s results',
    async (source) => {
      const provider = new ContextProvider(vi.fn());
      const first = { fsPath: '/repo/first/models/shared.ts' };
      const second = { fsPath: '/repo/second/models/shared.ts' };
      vscodeMock.workspace.fs.stat.mockImplementation(async (uri: { fsPath: string }) => {
        if (uri.fsPath === second.fsPath) return { type: 0 };
        throw new Error('File not found');
      });
      if (source === 'index') {
        vscodeMock.workspace.findFiles.mockResolvedValue([first, second]);
      } else {
        vscodeMock.workspace.findFiles.mockRejectedValue(new Error('Index unavailable'));
        const directories: Record<string, [string, number][]> = {
          '/repo': [
            ['first', 2],
            ['second', 2],
            ['unrelated', 2],
          ],
          '/repo/first': [['models', 2]],
          '/repo/second': [['models', 2]],
          '/repo/first/models': [['shared.ts', 0]],
          '/repo/second/models': [['shared.ts', 0]],
          '/repo/unrelated': [['shared.ts', 0]],
        };
        vscodeMock.workspace.fs.readDirectory.mockImplementation(
          async (uri: { fsPath: string }) => directories[uri.fsPath] ?? []
        );
      }
      vscodeMock.window.showQuickPick.mockImplementation(async (items) => items[1]);
      try {
        await expect(
          provider.openPath('models/shared.ts', { sessionDirectory: '/repo' })
        ).resolves.toBe('opened');
        expect(vscodeMock.window.showQuickPick.mock.calls[0]![0]).toEqual([
          { label: join('first', 'models', 'shared.ts'), description: first.fsPath, uri: first },
          { label: join('second', 'models', 'shared.ts'), description: second.fsPath, uri: second },
        ]);
        expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith('vscode.open', second, {
          preview: false,
        });
      } finally {
        provider.dispose();
      }
    }
  );

  it('clamps a cited range to the document without selecting past the final line', async () => {
    const provider = new ContextProvider(vi.fn());
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.workspace.openTextDocument.mockResolvedValue({
      lineCount: 3,
      lineAt: vi.fn(() => ({ text: 'end' })),
    });
    const editor = { selection: null, revealRange: vi.fn() };
    vscodeMock.window.showTextDocument.mockResolvedValue(editor);
    try {
      await expect(provider.openPath('/repo/file.ts', { line: 710, endLine: 744 })).resolves.toBe(
        'opened'
      );
      expect(editor.selection).toEqual({
        start: { line: 2, character: 0 },
        end: { line: 2, character: 3 },
      });
    } finally {
      provider.dispose();
    }
  });

  it('does not search the whole filesystem for a missing root-level file', async () => {
    const provider = new ContextProvider(vi.fn());
    vscodeMock.workspace.fs.stat.mockRejectedValue(new Error('File not found'));

    try {
      await expect(provider.openPath('/Missing.ts', { kind: 'file' })).resolves.toBe('unavailable');
      expect(vscodeMock.workspace.findFiles).not.toHaveBeenCalled();
      expect(vscodeMock.workspace.fs.readDirectory).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it.each([undefined, '/repo'])('keeps basename lookup with workspace scope %s', async (scope) => {
    const provider = new ContextProvider(vi.fn());
    const folder = { name: 'repo', uri: { fsPath: '/repo' } };
    const matchedUri = { fsPath: '/repo/src/Shared.ts' };
    vscodeMock.workspace.workspaceFolders = [folder];
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(folder);
    vscodeMock.workspace.fs.stat.mockImplementation(async (uri: { fsPath: string }) => {
      if (uri.fsPath === '/repo/Shared.ts') throw new Error('File not found');
      return { type: 0 };
    });
    vscodeMock.workspace.findFiles.mockResolvedValue([matchedUri]);

    try {
      await expect(provider.openPath('Shared.ts', { workspaceDirectory: scope })).resolves.toBe(
        'opened'
      );
      expect(vscodeMock.workspace.findFiles).toHaveBeenCalledWith(
        new vscodeMock.RelativePattern(folder.uri, '**/Shared.ts'),
        expect.any(vscodeMock.RelativePattern),
        100,
        expect.objectContaining({ isCancellationRequested: false })
      );
      expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith('vscode.open', matchedUri, {
        preview: false,
      });
    } finally {
      provider.dispose();
    }
  });

  it('does not walk the filesystem after a successful empty citation search', async () => {
    const provider = new ContextProvider(vi.fn());
    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    vscodeMock.workspace.fs.stat.mockRejectedValue(new Error('File not found'));

    try {
      await expect(provider.openPath('missing.py', { sessionDirectory: '/repo' })).resolves.toBe(
        'unavailable'
      );
      expect(vscodeMock.workspace.findFiles).toHaveBeenCalledOnce();
      expect(vscodeMock.workspace.fs.readDirectory).not.toHaveBeenCalled();
      expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it.each([
    ['src/app.ts', resolvePath('/repo'), resolvePath('/repo/src/app.ts')],
    ['./src/app.ts', resolvePath('/repo'), resolvePath('/repo/src/app.ts')],
    ['app.ts', resolvePath('/repo'), resolvePath('/repo/app.ts')],
    [resolvePath('/outside/app.ts'), resolvePath('/repo'), resolvePath('/outside/app.ts')],
  ])('validates exact citation %s against its project root', async (input, directory, target) => {
    const provider = new ContextProvider(vi.fn());
    const targetUri = vscodeMock.Uri.file(target);
    vscodeMock.workspace.fs.stat.mockImplementation(async (uri: { fsPath: string }) => {
      if (uri.fsPath !== targetUri.fsPath) throw new Error('File not found');
      return { type: vscodeMock.FileType.File };
    });
    try {
      await expect(provider.validateCitationPaths([input], directory)).resolves.toEqual([target]);
      expect(vscodeMock.workspace.fs.stat).toHaveBeenCalledExactlyOnceWith(targetUri);
      expect(vscodeMock.workspace.findFiles).not.toHaveBeenCalled();
      expect(vscodeMock.workspace.fs.readDirectory).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it('leaves missing basenames and relative paths unresolved instead of discovering namesakes', async () => {
    const provider = new ContextProvider(vi.fn());
    const nestedUri = vscodeMock.Uri.file(resolvePath('/repo/src/app.ts'));
    const outsideUri = vscodeMock.Uri.file(resolvePath('/other/missing.ts'));
    vscodeMock.workspace.fs.stat.mockImplementation(async (uri: { fsPath: string }) => {
      if (uri.fsPath === nestedUri.fsPath || uri.fsPath === outsideUri.fsPath) return { type: 1 };
      throw new Error('File not found');
    });
    vscodeMock.workspace.findFiles.mockResolvedValue([nestedUri]);
    try {
      await expect(
        provider.validateCitationPaths(['app.ts', 'missing.ts'], resolvePath('/repo'))
      ).resolves.toEqual([null, null]);
      expect(vscodeMock.workspace.findFiles).not.toHaveBeenCalled();
      expect(vscodeMock.workspace.fs.readDirectory).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it('requires an absolute reference for files outside the project', async () => {
    const provider = new ContextProvider(vi.fn());
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 1 });
    try {
      await expect(
        provider.validateCitationPaths(['../outside.ts'], resolvePath('/repo'))
      ).resolves.toEqual([null]);
      expect(vscodeMock.workspace.fs.stat).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it('caches concurrent positive and negative citation checks and refreshes expired entries', async () => {
    vi.useFakeTimers();
    const provider = new ContextProvider(vi.fn());
    const directory = resolvePath('/repo');
    const appPath = join(directory, 'app.ts');
    const missingPath = join(directory, 'missing.ts');
    const missingUri = vscodeMock.Uri.file(missingPath);
    vscodeMock.workspace.fs.stat.mockImplementation(async (uri: { fsPath: string }) => {
      if (uri.fsPath === missingUri.fsPath) throw new Error('File not found');
      return { type: 1 };
    });
    try {
      const paths = ['app.ts', 'missing.ts'];
      await expect(
        Promise.all([
          provider.validateCitationPaths(paths, directory),
          provider.validateCitationPaths(paths, directory),
        ])
      ).resolves.toEqual([
        [appPath, null],
        [appPath, null],
      ]);
      expect(vscodeMock.workspace.fs.stat).toHaveBeenCalledTimes(2);
      await provider.validateCitationPaths(paths, resolvePath('/other'));
      expect(vscodeMock.workspace.fs.stat).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(15_001);
      vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 1 });
      await expect(provider.validateCitationPaths(paths, directory)).resolves.toEqual([
        appPath,
        missingPath,
      ]);
      expect(vscodeMock.workspace.fs.stat).toHaveBeenCalledTimes(6);
    } finally {
      provider.dispose();
      vi.useRealTimers();
    }
  });

  it('does not discover namesakes when an exact citation disappears before opening', async () => {
    const provider = new ContextProvider(vi.fn());
    vscodeMock.workspace.fs.stat.mockRejectedValue(new Error('File not found'));
    vscodeMock.workspace.findFiles.mockResolvedValue([{ fsPath: '/repo/other/app.ts' }]);
    try {
      await expect(provider.openPath('/repo/app.ts', { exact: true })).resolves.toBe('unavailable');
      expect(vscodeMock.workspace.findFiles).not.toHaveBeenCalled();
      expect(vscodeMock.workspace.fs.readDirectory).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it('refreshes newly created files after a short negative citation cache', async () => {
    vi.useFakeTimers();
    const provider = new ContextProvider(vi.fn());
    const directory = resolvePath('/repo');
    vscodeMock.workspace.fs.stat.mockRejectedValue(new Error('File not found'));
    try {
      await expect(provider.validateCitationPaths(['new.ts'], directory)).resolves.toEqual([null]);
      vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 1 });
      await expect(provider.validateCitationPaths(['new.ts'], directory)).resolves.toEqual([null]);
      expect(vscodeMock.workspace.fs.stat).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1_001);
      await expect(provider.validateCitationPaths(['new.ts'], directory)).resolves.toEqual([
        join(directory, 'new.ts'),
      ]);
      expect(vscodeMock.workspace.fs.stat).toHaveBeenCalledTimes(2);
    } finally {
      provider.dispose();
      vi.useRealTimers();
    }
  });

  it('returns cancelled without opening a file when discovery is disposed', async () => {
    const provider = new ContextProvider(vi.fn());
    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    vscodeMock.workspace.fs.stat.mockRejectedValue(new Error('File not found'));
    vscodeMock.workspace.findFiles.mockReturnValue(new Promise(() => {}));

    try {
      const result = provider.openPath('missing.py', { sessionDirectory: '/repo' });
      await vi.waitFor(() => expect(vscodeMock.workspace.findFiles).toHaveBeenCalledOnce());
      provider.dispose();

      await expect(result).resolves.toBe('cancelled');
      expect(vscodeMock.workspace.fs.readDirectory).not.toHaveBeenCalled();
      expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
      expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalledWith(
        'vscode.open',
        expect.anything(),
        expect.anything()
      );
    } finally {
      provider.dispose();
    }
  });

  it('walks the workspace when indexed basename search is unavailable', async () => {
    const provider = new ContextProvider(vi.fn());
    const matchedUri = { fsPath: '/repo/src/webview/components/MarkdownRenderer.tsx' };
    const document = { uri: matchedUri };

    vscodeMock.workspace.workspaceFolders = [];
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue({ uri: { fsPath: '/repo' } });
    vscodeMock.workspace.fs.stat.mockImplementation(async (uri: { fsPath: string }) => {
      if (uri.fsPath === '/repo/MarkdownRenderer.tsx') throw new Error('File not found');
      return { type: 0 };
    });
    vscodeMock.workspace.findFiles.mockRejectedValue(new Error('Index unavailable'));
    const directories: Record<string, [string, number][]> = {
      '/repo': [
        ['node_modules', vscodeMock.FileType.Directory],
        ['src', vscodeMock.FileType.Directory],
      ],
      '/repo/src': [['webview', vscodeMock.FileType.Directory]],
      '/repo/src/webview': [['components', vscodeMock.FileType.Directory]],
      '/repo/src/webview/components': [['MarkdownRenderer.tsx', 0]],
    };
    vscodeMock.workspace.fs.readDirectory.mockImplementation(
      async (uri: { fsPath: string }) => directories[uri.fsPath] ?? []
    );
    vscodeMock.workspace.openTextDocument.mockResolvedValue(document);
    vscodeMock.window.showTextDocument.mockResolvedValue({});

    try {
      await provider.openPath('/repo/MarkdownRenderer.tsx', { kind: 'file', line: 1447 });

      expect(vscodeMock.workspace.fs.readDirectory).not.toHaveBeenCalledWith({
        fsPath: '/repo/node_modules',
      });
      expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith(matchedUri);
    } finally {
      provider.dispose();
    }
  });

  it('walks the local project when VS Code filesystem traversal is unavailable', async () => {
    const provider = new ContextProvider(vi.fn());
    const matchedUri = { fsPath: '/repo/src/webview/components/MarkdownRenderer.tsx' };

    vscodeMock.workspace.workspaceFolders = [];
    vscodeMock.workspace.fs.stat.mockImplementation(async (uri: { fsPath: string }) => {
      if (uri.fsPath === '/repo/MarkdownRenderer.tsx') throw new Error('File not found');
      return { type: 0 };
    });
    vscodeMock.workspace.findFiles.mockRejectedValue(new Error('Index unavailable'));
    vscodeMock.workspace.fs.readDirectory.mockRejectedValue(new Error('Unavailable'));
    fsState.directories.set('/repo', [
      { name: 'node_modules', directory: true },
      { name: 'src', directory: true },
    ]);
    fsState.directories.set('/repo/src', [{ name: 'webview', directory: true }]);
    fsState.directories.set('/repo/src/webview', [{ name: 'components', directory: true }]);
    fsState.directories.set('/repo/src/webview/components', [
      { name: 'MarkdownRenderer.tsx', directory: false },
    ]);
    vscodeMock.workspace.openTextDocument.mockResolvedValue({ uri: matchedUri });
    vscodeMock.window.showTextDocument.mockResolvedValue({});

    try {
      await provider.openPath('/repo/MarkdownRenderer.tsx', { kind: 'file', line: 1447 });

      expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith(matchedUri);
    } finally {
      provider.dispose();
    }
  });

  it('reveals directories instead of opening them as files', async () => {
    const provider = new ContextProvider(vi.fn());
    const uri = { fsPath: '/tmp/varro-dir' };

    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: vscodeMock.FileType.Directory });
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(undefined);

    try {
      await provider.openPath('/tmp/varro-dir');

      expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith('revealInExplorer', uri);
      expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
      expect(vscodeMock.window.showTextDocument).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it('opens missing workspace-relative file paths in the Git diff editor', async () => {
    const provider = new ContextProvider(vi.fn());
    const uri = { fsPath: '/repo/src/deleted.ts' };

    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(undefined);
    vscodeMock.workspace.fs.stat.mockRejectedValue(new Error('File not found'));
    vscodeMock.extensions.getExtension.mockReturnValue({
      isActive: true,
      exports: {
        getAPI: () => ({
          repositories: [
            {
              state: { workingTreeChanges: [{ uri }], indexChanges: [], mergeChanges: [] },
            },
          ],
        }),
      },
    });

    try {
      await provider.openPath('src/deleted.ts', { kind: 'file', view: 'diff' });

      expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith('git.openChange', uri);
      expect(vscodeMock.workspace.fs.stat).toHaveBeenCalledWith(uri);
      expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
      expect(vscodeMock.window.showTextDocument).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it('opens the file when Git has no change to show', async () => {
    const provider = new ContextProvider(vi.fn());
    const uri = { fsPath: '/repo/src/session-only.ts' };

    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue({ uri: { fsPath: '/repo' } });
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.extensions.getExtension.mockReturnValue({
      isActive: true,
      exports: {
        getAPI: () => ({ repositories: [] }),
      },
    });

    try {
      await provider.openPath('src/session-only.ts', { kind: 'file', view: 'diff' });

      expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalledWith('git.openChange', uri);
      expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith('vscode.open', uri, {
        preview: false,
      });
    } finally {
      provider.dispose();
    }
  });

  it('opens the file when the Git diff command leaves an unrelated diff active', async () => {
    const provider = new ContextProvider(vi.fn());
    const uri = { fsPath: '/repo/src/stale-change.ts' };
    vscodeMock.window.tabGroups.activeTabGroup.activeTab = {
      input: new vscodeMock.TabInputTextDiff(
        { fsPath: '/repo/src/other.ts', scheme: 'git' },
        { fsPath: '/repo/src/other.ts', scheme: 'file' }
      ),
    };

    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue({ uri: { fsPath: '/repo' } });
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.extensions.getExtension.mockReturnValue({
      isActive: true,
      exports: {
        getAPI: () => ({
          repositories: [
            {
              state: { workingTreeChanges: [{ uri }], indexChanges: [], mergeChanges: [] },
            },
          ],
        }),
      },
    });

    try {
      await provider.openPath('src/stale-change.ts', { kind: 'file', view: 'diff' });

      expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith('git.openChange', uri);
      expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith('vscode.open', uri, {
        preview: false,
      });
    } finally {
      provider.dispose();
    }
  });

  it.each([false, true])(
    'keeps an already-active Git diff open when the file is deleted: %s',
    async (deleted) => {
      const provider = new ContextProvider(vi.fn());
      const uri = { fsPath: '/repo/src/changed.ts' };
      vscodeMock.window.tabGroups.activeTabGroup.activeTab = {
        input: new vscodeMock.TabInputTextDiff(
          { ...uri, scheme: 'git' },
          { ...uri, scheme: deleted ? 'git' : 'file' }
        ),
      };
      vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
      vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(
        vscodeMock.workspace.workspaceFolders[0]
      );
      if (deleted) vscodeMock.workspace.fs.stat.mockRejectedValue(new Error('File not found'));
      else vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
      vscodeMock.extensions.getExtension.mockReturnValue({
        isActive: true,
        exports: {
          getAPI: () => ({
            repositories: [
              { state: { workingTreeChanges: [{ uri }], indexChanges: [], mergeChanges: [] } },
            ],
          }),
        },
      });

      try {
        await expect(provider.openPath(uri.fsPath, { view: 'diff' })).resolves.toBe('opened');
        expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith('git.openChange', uri);
        expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
        expect(vscodeMock.window.showTextDocument).not.toHaveBeenCalled();
      } finally {
        provider.dispose();
      }
    }
  );

  it('captures editor context after the active editor settles back in', async () => {
    vi.useFakeTimers();
    const onChange = vi.fn();
    const uri = {
      fsPath: '/repo/src/app.ts',
      scheme: 'file',
      toString: () => 'file:///repo/src/app.ts',
    };
    const editor = {
      document: { uri, isUntitled: false, languageId: 'typescript' },
      selection: {
        isEmpty: false,
        start: { line: 1 },
        end: { line: 3 },
      },
    };
    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(
      vscodeMock.workspace.workspaceFolders[0]
    );
    vscodeMock.workspace.asRelativePath.mockReturnValue('src/app.ts');

    const provider = new ContextProvider(onChange);

    try {
      vscodeMock.window.activeTextEditor = editor;

      await vi.advanceTimersByTimeAsync(60);

      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenLastCalledWith({
        workspacePath: '/repo',
        workspaceDirectory: '/repo',
        workspaceFolders: [{ name: 'repo', path: '/repo' }],
        activeWorkspacePath: '/repo',
        activeFile: {
          path: '/repo/src/app.ts',
          relativePath: 'src/app.ts',
          language: 'typescript',
        },
        selection: {
          startLine: 2,
          endLine: 4,
        },
        editorText: null,
        diagnostics: [],
        diagnosticsTotal: 0,
        diagnosticCounts: { errors: 0, warnings: 0 },
      });
    } finally {
      provider.dispose();
      vi.useRealTimers();
    }
  });

  it('captures active file metadata from a text tab when the editor is not synchronized', async () => {
    vi.useFakeTimers();
    const onChange = vi.fn();
    const uri = {
      fsPath: '/repo/ingest.sh',
      scheme: 'file',
      toString: () => 'file:///repo/ingest.sh',
    };
    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(
      vscodeMock.workspace.workspaceFolders[0]
    );
    vscodeMock.workspace.asRelativePath.mockReturnValue('ingest.sh');
    vscodeMock.window.tabGroups.activeTabGroup.activeTab = {
      input: new vscodeMock.TabInputText(uri),
    };

    const provider = new ContextProvider(onChange);

    try {
      await vi.advanceTimersByTimeAsync(60);

      expect(onChange).toHaveBeenLastCalledWith({
        workspacePath: '/repo',
        workspaceDirectory: '/repo',
        workspaceFolders: [{ name: 'repo', path: '/repo' }],
        activeWorkspacePath: '/repo',
        activeFile: {
          path: '/repo/ingest.sh',
          relativePath: 'ingest.sh',
          language: '',
        },
        selection: null,
        editorText: null,
        diagnostics: [],
        diagnosticsTotal: 0,
        diagnosticCounts: { errors: 0, warnings: 0 },
      });
      expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
      vi.useRealTimers();
    }
  });

  it('captures an active Markdown preview as the active file', async () => {
    vi.useFakeTimers();
    const onChange = vi.fn();
    const tabsChanged = vi.fn();
    vscodeMock.window.tabGroups.onDidChangeTabs.mockImplementationOnce((listener?: () => void) => {
      if (listener) tabsChanged.mockImplementation(listener);
      return { dispose: vi.fn() };
    });
    const uri = {
      fsPath: '/Users/test/.config/opencode/plans/plan-031f5812af04fbb6.md',
      scheme: 'file',
      toString: () => 'file:///Users/test/.config/opencode/plans/plan-031f5812af04fbb6.md',
    };
    const provider = new ContextProvider(onChange);

    try {
      await vi.advanceTimersByTimeAsync(60);
      vscodeMock.window.tabGroups.activeTabGroup.activeTab = {
        input: new vscodeMock.TabInputCustom(uri, 'vscode.markdown.preview.editor'),
      };

      tabsChanged();
      await vi.advanceTimersByTimeAsync(60);

      expect(onChange).toHaveBeenLastCalledWith(
        expect.objectContaining({
          activeFile: {
            path: '/Users/test/.config/opencode/plans/plan-031f5812af04fbb6.md',
            relativePath: '/Users/test/.config/opencode/plans/plan-031f5812af04fbb6.md',
            language: 'markdown',
          },
        })
      );
    } finally {
      provider.dispose();
      vi.useRealTimers();
    }
  });

  it('counts all problems and reranks exact selection intersections before truncating', async () => {
    vi.useFakeTimers();
    const editor = {
      document: {
        uri: { fsPath: '/repo/app.ts', scheme: 'file', toString: () => 'file:///repo/app.ts' },
        languageId: 'typescript',
      },
      selection: {
        isEmpty: false,
        start: { line: 40, character: 10 },
        end: { line: 40, character: 20 },
        active: { line: 40, character: 20 },
      },
    };
    vscodeMock.window.activeTextEditor = editor;
    const selectedMessage = 'Selected warning\nwith full detail';
    vscodeMock.languages.getDiagnostics.mockReturnValue([
      ...Array.from({ length: 25 }, (_, line) => ({
        severity: DiagnosticSeverity.Error,
        message: `Error ${line}`,
        range: { start: { line, character: 0 }, end: { line, character: 1 } },
      })),
      {
        severity: DiagnosticSeverity.Warning,
        message: selectedMessage,
        source: 'eslint',
        code: 'rule-name',
        range: { start: { line: 40, character: 12 }, end: { line: 40, character: 16 } },
      },
    ]);
    let onSelectionChange: (() => void) | undefined;
    vscodeMock.window.onDidChangeTextEditorSelection.mockImplementation((listener) => {
      onSelectionChange = listener!;
      return { dispose: vi.fn() };
    });
    const provider = new ContextProvider(vi.fn());
    try {
      expect(provider.context.diagnosticCounts).toEqual({ errors: 25, warnings: 1 });
      expect(provider.context.diagnostics).toHaveLength(20);
      expect(provider.context.diagnostics[0]).toMatchObject({
        message: selectedMessage,
        source: 'eslint',
        code: 'rule-name',
        line: 41,
        column: 13,
        endLine: 41,
        endColumn: 17,
        intersectsSelection: true,
      });
      // A selection ending exactly at the diagnostic start does not intersect it.
      editor.selection.start.character = 0;
      editor.selection.end.character = 12;
      onSelectionChange?.();
      await vi.advanceTimersByTimeAsync(150);
      expect(provider.context.diagnostics.some((d) => d.intersectsSelection)).toBe(false);
      expect(provider.context.diagnostics[0]?.severity).toBe('error');
    } finally {
      provider.dispose();
      vi.useRealTimers();
    }
  });

  it('does not emit duplicate context updates for unchanged editor state', async () => {
    const onChange = vi.fn();
    const activeTextEditorListener = vi.fn();
    vscodeMock.window.onDidChangeActiveTextEditor.mockImplementation((listener?: () => void) => {
      if (listener) {
        activeTextEditorListener.mockImplementation(listener);
      }
      return { dispose: vi.fn() };
    });
    const uri = {
      fsPath: '/repo/src/app.ts',
      scheme: 'file',
      toString: () => 'file:///repo/src/app.ts',
    };
    const editor = {
      document: { uri, isUntitled: false, languageId: 'typescript' },
      selection: {
        isEmpty: false,
        start: { line: 2 },
        end: { line: 4 },
      },
    };
    vscodeMock.window.activeTextEditor = editor;
    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(
      vscodeMock.workspace.workspaceFolders[0]
    );
    vscodeMock.workspace.asRelativePath = vi.fn(() => 'src/app.ts');
    vscodeMock.languages.getDiagnostics.mockReturnValue([
      {
        severity: DiagnosticSeverity.Error,
        message: 'bad',
        range: { start: { line: 6 } },
      },
    ]);
    vscodeMock.workspace.asRelativePath.mockImplementation(() => 'src/app.ts');

    const provider = new ContextProvider(onChange);

    try {
      expect(onChange).toHaveBeenCalledTimes(1);

      activeTextEditorListener();

      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenLastCalledWith({
        workspacePath: '/repo',
        workspaceDirectory: '/repo',
        workspaceFolders: [{ name: 'repo', path: '/repo' }],
        activeWorkspacePath: '/repo',
        activeFile: {
          path: '/repo/src/app.ts',
          relativePath: 'src/app.ts',
          language: 'typescript',
        },
        selection: {
          startLine: 3,
          endLine: 5,
        },
        editorText: null,
        diagnostics: [
          {
            path: '/repo/src/app.ts',
            severity: 'error',
            message: 'bad',
            line: 7,
            column: 1,
            endLine: 7,
            endColumn: 1,
            intersectsSelection: false,
          },
        ],
        diagnosticsTotal: 1,
        diagnosticCounts: { errors: 1, warnings: 0 },
      });
    } finally {
      provider.dispose();
    }
  });

  it('surfaces external active files using the absolute fsPath as relativePath', async () => {
    const onChange = vi.fn();
    const uri = {
      fsPath: '/Users/andrew/.config/opencode/plans/plan-031f5812af04fbb6.md',
      scheme: 'file',
      toString: () => 'file:///Users/andrew/.config/opencode/plans/plan-031f5812af04fbb6.md',
    };
    const editor = {
      document: { uri, isUntitled: false, languageId: 'markdown' },
      selection: { isEmpty: true, start: { line: 0 }, end: { line: 0 } },
    };
    vscodeMock.window.activeTextEditor = editor;
    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(undefined);
    vscodeMock.languages.getDiagnostics.mockReturnValue([]);

    const provider = new ContextProvider(onChange);

    try {
      expect(onChange).toHaveBeenLastCalledWith(
        expect.objectContaining({
          activeFile: {
            path: '/Users/andrew/.config/opencode/plans/plan-031f5812af04fbb6.md',
            relativePath: '/Users/andrew/.config/opencode/plans/plan-031f5812af04fbb6.md',
            language: 'markdown',
          },
        })
      );
    } finally {
      provider.dispose();
    }
  });

  it.each(['saved', 'dirty', 'untitled'])(
    'uses inclusive selected lines for a %s editor',
    (kind) => {
      const selection = {
        isEmpty: false,
        start: { line: 2, character: 0 },
        end: { line: 4, character: 0 },
      };
      const getText = vi.fn(() => 'first\nsecond\n');
      vscodeMock.window.activeTextEditor = {
        document: {
          uri: {
            fsPath: '/repo/app.ts',
            scheme: kind === 'untitled' ? 'untitled' : 'file',
            toString: () => `${kind}:/repo/app.ts`,
          },
          fileName: 'app.ts',
          isUntitled: kind === 'untitled',
          isDirty: kind !== 'saved',
          languageId: 'typescript',
          getText,
        },
        selection,
      };

      for (const character of [0, 1]) {
        selection.end.character = character;
        const provider = new ContextProvider(noop);
        try {
          const range = { startLine: 3, endLine: character === 0 ? 4 : 5 };
          expect(provider.context.selection).toEqual(range);
          if (kind === 'saved') {
            expect(provider.context.editorText).toBeNull();
          } else {
            expect(provider.context.editorText).toMatchObject({ range, text: 'first\nsecond\n' });
            expect(getText).toHaveBeenCalledWith(selection);
          }
        } finally {
          provider.dispose();
        }
      }
    }
  );

  it('captures selected text from a dirty editor instead of relying on disk content', () => {
    const onChange = vi.fn();
    const uri = {
      fsPath: '/repo/src/app.ts',
      scheme: 'file',
      toString: () => 'file:///repo/src/app.ts',
    };
    vscodeMock.window.activeTextEditor = {
      document: {
        uri,
        isUntitled: false,
        isDirty: true,
        languageId: 'typescript',
        getText: vi.fn(() => 'const unsaved = true;'),
      },
      selection: {
        isEmpty: false,
        start: { line: 4 },
        end: { line: 4 },
        active: { line: 4 },
      },
    };
    vscodeMock.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' } }];
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(
      vscodeMock.workspace.workspaceFolders[0]
    );
    vscodeMock.workspace.asRelativePath.mockReturnValue('src/app.ts');

    const provider = new ContextProvider(onChange);
    try {
      expect(provider.context.editorText).toEqual({
        kind: 'selection',
        path: '/repo/src/app.ts',
        relativePath: 'src/app.ts',
        language: 'typescript',
        range: { startLine: 5, endLine: 5 },
        text: 'const unsaved = true;',
        truncated: false,
      });
    } finally {
      provider.dispose();
    }
  });

  it('captures a dirty untitled buffer without a selection', () => {
    const onChange = vi.fn();
    const uri = {
      fsPath: '/Untitled-1',
      scheme: 'untitled',
      toString: () => 'untitled:Untitled-1',
    };
    const text = '# Reproduction\nClick New Chat.\nReturn to the session.';
    const lines = text.split('\n');
    vscodeMock.window.activeTextEditor = {
      document: {
        uri,
        fileName: 'Untitled-1',
        isUntitled: true,
        isDirty: true,
        languageId: 'markdown',
        lineCount: lines.length,
        lineAt: vi.fn((line: number) => ({ text: lines[line] })),
        getText: vi.fn(() => text),
      },
      selection: {
        isEmpty: true,
        start: { line: 0 },
        end: { line: 0 },
        active: { line: 0 },
      },
    };

    const provider = new ContextProvider(onChange);
    try {
      expect(provider.context.activeFile).toBeNull();
      expect(provider.context.editorText).toEqual({
        kind: 'dirty-buffer',
        path: null,
        relativePath: 'Untitled-1',
        language: 'markdown',
        range: { startLine: 1, endLine: 3 },
        text,
        truncated: false,
      });
    } finally {
      provider.dispose();
    }
  });

  it('persists an explicit workspace root and stops following the active editor root', async () => {
    const workspaceState = { get: vi.fn(), update: vi.fn(() => Promise.resolve()) };
    const first = { name: 'first', uri: { fsPath: '/first' } };
    const second = { name: 'second', uri: { fsPath: '/second' } };
    const uri = {
      fsPath: '/first/app.ts',
      scheme: 'file',
      toString: () => 'file:///first/app.ts',
    };
    vscodeMock.workspace.workspaceFolders = [first, second];
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(first);
    vscodeMock.languages.getDiagnostics.mockReturnValue([
      {
        severity: DiagnosticSeverity.Error,
        message: 'first-root error',
        range: { start: { line: 1 } },
      },
    ]);
    vscodeMock.window.activeTextEditor = {
      document: { uri, isUntitled: false, isDirty: false, languageId: 'typescript' },
      selection: {
        isEmpty: true,
        start: { line: 0 },
        end: { line: 0 },
        active: { line: 0 },
      },
    };

    const provider = new ContextProvider(vi.fn(), workspaceState);
    try {
      await provider.selectWorkspace('/second');

      expect(provider.context.workspacePath).toBe('/second');
      expect(provider.context.activeWorkspacePath).toBe('/first');
      expect(provider.context.activeFile?.path).toBe('/first/app.ts');
      expect(workspaceState.update).toHaveBeenCalledWith(
        'varro.selectedWorkspaceFolder',
        '/second'
      );
    } finally {
      provider.dispose();
    }
  });

  it('restores and selects a canonical Windows workspace by path identity', async () => {
    const canonicalPath = 'C:\\Users\\Andrew\\Repo';
    const workspaceState = {
      get: vi.fn(() => 'c:/users/andrew/repo/'),
      update: vi.fn(() => Promise.resolve()),
    };
    vscodeMock.workspace.workspaceFolders = [{ name: 'Repo', uri: { fsPath: canonicalPath } }];

    const provider = new ContextProvider(vi.fn(), workspaceState);
    try {
      expect(provider.context.workspacePath).toBe(canonicalPath);
      expect(workspaceState.update).not.toHaveBeenCalled();

      await provider.selectWorkspace('c:/USERS/andrew/REPO');

      expect(provider.context.workspacePath).toBe(canonicalPath);
      expect(workspaceState.update).toHaveBeenCalledWith(
        'varro.selectedWorkspaceFolder',
        canonicalPath
      );
    } finally {
      provider.dispose();
    }
  });
});
