/* oxlint-disable anti-slop/no-module-mocking, anti-slop/no-object-parameters, anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion -- This support module supplies extension-host import fakes and protocol-shaped fixtures shared by sidebar tests. */
import { join } from 'node:path';
import { beforeAll, beforeEach, vi } from 'vitest';
import type { RmOptions } from 'fs';
import type * as FsPromises from 'fs/promises';
import type * as ChildProcessModule from 'child_process';
import type { EditorContext } from '../shared/protocol';
import type { StoredSessionSequence } from './session-sequence-reader';
import type { UriHandler } from 'vscode';

const mocks = vi.hoisted(() => ({
  configurationValues: new Map<string, unknown>(),
  userSettings: new Map<string, unknown>(),
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
  spawn: vi.fn(),
  mkdtemp: vi.fn(),
  open: vi.fn(),
  exportFileChunks: new Map<string, Buffer[]>(),
  providerSignatureFileSystem: {
    readFile: vi.fn(),
    stat: vi.fn(),
  },
  readFile: vi.fn(),
  stat: vi.fn(),
  rm: vi.fn(),
  readSessionSequences: vi.fn(async (): Promise<StoredSessionSequence[]> => []),
  vscode: {
    env: {
      remoteName: undefined as string | undefined,
      uriScheme: 'vscode',
      asExternalUri: vi.fn(async (uri: { toString(): string }) => ({
        toString: () => `${uri.toString()}&windowId=42`,
      })),
    },
    extensions: {
      getExtension: vi.fn(() => ({ packageJSON: { version: '0.26.4' } })),
    },
    window: {
      state: { focused: true, active: true },
      registerUriHandler: vi.fn((_handler: UriHandler) => ({ dispose: vi.fn() })),
      createStatusBarItem: vi.fn((_id: string, _alignment: number, _priority: number) => ({
        name: '',
        command: '',
        text: '',
        tooltip: '',
        backgroundColor: undefined,
        show: vi.fn(),
        hide: vi.fn(),
        dispose: vi.fn(),
      })),
      createWebviewPanel: vi.fn(),
      onDidChangeWindowState: vi.fn((_listener: () => void) => ({ dispose: vi.fn() })),
      onDidChangeActiveColorTheme: vi.fn(() => ({ dispose: vi.fn() })),
      activeColorTheme: { kind: 2 },
      showOpenDialog: vi.fn(() => Promise.resolve(undefined)),
      showTextDocument: vi.fn(() => Promise.resolve()),
      showInformationMessage: vi.fn(() => Promise.resolve(undefined)),
      showWarningMessage: vi.fn<(...args: unknown[]) => Promise<string | undefined>>(
        async () => undefined
      ),
      showErrorMessage: vi.fn(() => Promise.resolve(undefined)),
      createTerminal: vi.fn(() => ({ show: vi.fn(), sendText: vi.fn() })),
      onDidCloseTerminal: vi.fn(() => ({ dispose: vi.fn() })),
    },
    commands: {
      executeCommand: vi.fn(() => Promise.resolve(undefined)),
    },
    workspace: {
      workspaceFolders: [{ name: 'repo', uri: { fsPath: '/repo' }, index: 0 }],
      workspaceFile: undefined as { scheme: string; path: string; fsPath?: string } | undefined,
      asRelativePath: vi.fn((uri: { fsPath: string }) => uri.fsPath),
      textDocuments: [] as Array<{
        isDirty: boolean;
        uri: { fsPath: string; toString(): string };
      }>,
      createFileSystemWatcher: vi.fn(() => ({
        onDidCreate: vi.fn(() => ({ dispose: vi.fn() })),
        onDidDelete: vi.fn(() => ({ dispose: vi.fn() })),
        onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
        dispose: vi.fn(),
      })),
      onDidChangeConfiguration: vi.fn(
        (_listener?: (event: { affectsConfiguration(key: string): boolean }) => void) => ({
          dispose: vi.fn(),
        })
      ),
      registerTextDocumentContentProvider: vi.fn(() => ({ dispose: vi.fn() })),
      onDidCloseTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
      getWorkspaceFolder: vi.fn(() => undefined),
      getConfiguration: vi.fn(),
      fs: {
        readFile: vi.fn(),
        stat: vi.fn(),
        writeFile: vi.fn((_uri: { fsPath: string }, _bytes: Uint8Array) => Promise.resolve()),
        createDirectory: vi.fn(() => Promise.resolve()),
        delete: vi.fn((_uri: { fsPath: string }, _options?: unknown) => Promise.resolve()),
      },
      openTextDocument: vi.fn(() => Promise.resolve({})),
    },
    Range: class Range {
      constructor(
        public readonly start: unknown,
        public readonly end: unknown
      ) {}
    },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ViewColumn: { Active: -1 },
    TerminalLocation: { Panel: 1, Editor: 2 },
    ThemeColor: class ThemeColor {
      constructor(public readonly value: string) {}
    },
    ThemeIcon: class ThemeIcon {
      constructor(public readonly id: string) {}
    },
    RelativePattern: class RelativePattern {
      constructor(
        public readonly base: unknown,
        public readonly pattern: string
      ) {}
    },
    ColorThemeKind: {
      Light: 1,
      Dark: 2,
      HighContrast: 3,
      HighContrastLight: 4,
    },
    FileType: {
      Unknown: 0,
      File: 1,
      Directory: 2,
      SymbolicLink: 64,
    },
    ConfigurationTarget: { Global: 1 },
    Uri: {
      joinPath: vi.fn(() => ({ toString: () => 'vscode-resource://icon.png' })),
      file: vi.fn((fsPath: string) => ({ fsPath, path: fsPath, toString: () => fsPath })),
      from: vi.fn(
        (value: { scheme: string; path: string; authority?: string; query?: string }) => ({
          ...value,
          toString: () =>
            `${value.scheme}:${value.authority ? `//${value.authority}` : ''}${value.path}${value.query ? `?${value.query}` : ''}`,
        })
      ),
    },
  },
}));

export function getLoggerMock() {
  return mocks.logger;
}

/** Rows the fake OpenCode database returns to the outside-change check. */
export function getSessionSequencesMock() {
  return mocks.readSessionSequences;
}

export function getSpawnMock() {
  return mocks.spawn;
}

export function getProviderSignatureFileSystemMock() {
  return mocks.providerSignatureFileSystem;
}

export function getVscodeMock() {
  return mocks.vscode;
}

/** The status bar item the provider created with `id`, for example `varro.opencode-version`. */
export function getStatusBarItem(id: string) {
  const create = mocks.vscode.window.createStatusBarItem;
  return create.mock.results[create.mock.calls.findIndex(([itemId]) => itemId === id)]?.value;
}

/** The latest listener the provider registered on the fake server for `event`, e.g. `status`. */
export function getServerListener(server: ReturnType<typeof createServer>, event: string) {
  return server.on.mock.calls.findLast(([name]) => name === event)?.[1];
}

/** A value saved in user settings. Writes to any other target do not appear here. */
export function getConfigurationValue(key: string) {
  return mocks.userSettings.get(key);
}

vi.mock('vscode', () => mocks.vscode);
vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof ChildProcessModule>('child_process');
  return { ...actual, spawn: mocks.spawn, default: { ...actual, spawn: mocks.spawn } };
});
vi.mock('cross-spawn', () => ({ spawn: mocks.spawn }));
vi.mock('fs/promises', async () => {
  const actual = await vi.importActual<typeof FsPromises>('fs/promises');
  return {
    ...actual,
    mkdtemp: mocks.mkdtemp,
    open: mocks.open,
    readFile: mocks.readFile,
    stat: mocks.stat,
    rm: mocks.rm,
  };
});
vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof FsPromises>('fs/promises');
  return {
    ...actual,
    mkdtemp: mocks.mkdtemp,
    open: mocks.open,
    readFile: mocks.readFile,
    stat: mocks.stat,
    rm: mocks.rm,
  };
});
vi.mock('./logger', () => ({ logger: mocks.logger }));
// The real reader opens the OpenCode database of whoever runs the tests.
vi.mock('./session-sequence-reader', () => ({
  createSequenceReader: () => ({ read: mocks.readSessionSequences, dispose: vi.fn() }),
}));
vi.mock('./error-hub', () => ({
  errorHub: {
    report: vi.fn(),
    reportCliMissing: vi.fn(),
  },
}));

const fileStateRoot = process.env.VARRO_TEST_STATE_ROOT;
if (!fileStateRoot) throw new Error('Provider tests need an isolated state root');
let testCount = 0;

export function createWorkspaceState() {
  return {
    get: vi.fn((_key: string, fallback?: unknown) => fallback),
    update: vi.fn((_key: string, _value: unknown) => Promise.resolve()),
  };
}

export function createStoredWorkspaceState(storage: Map<string, unknown>) {
  return {
    get: vi.fn((key: string, fallback?: unknown) =>
      storage.has(key) ? storage.get(key) : fallback
    ),
    update: vi.fn((key: string, value: unknown) => {
      if (value === undefined) storage.delete(key);
      else storage.set(key, value);
      return Promise.resolve();
    }),
  };
}

export function createContextProvider() {
  const context: EditorContext = {
    workspacePath: '/repo',
    activeFile: null,
    selection: null,
    diagnostics: [],
  };
  const provider = {
    context,
    terminalSelection: null,
    getOpenWorkspaceRoot: vi.fn<(path: string) => string | null>((path: string) => path),
    clearTerminalSelection: vi.fn(),
    readFile: vi.fn(() => Promise.resolve()),
    openPath: vi.fn(() => Promise.resolve()),
    selectWorkspace: vi.fn(async (path: string) => {
      provider.context.workspacePath = path;
    }),
  };
  return provider;
}

export function createServer(
  overrides: Partial<{
    isAttachOnly: boolean;
    isConnectionDeclined: boolean;
    url: string;
    apiVersion: 1 | 2;
    status: { state: string; url?: string; message?: string };
    on: ReturnType<typeof vi.fn>;
    off: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    request: ReturnType<typeof vi.fn>;
    restart: ReturnType<typeof vi.fn>;
    readServerInfo: ReturnType<typeof vi.fn>;
    readRestartBlockers: ReturnType<typeof vi.fn>;
    getWorkspaceCwd: ReturnType<typeof vi.fn>;
    resolveCommand: ReturnType<typeof vi.fn>;
    prepareForWindowsCliUpgrade: ReturnType<typeof vi.fn>;
    finishWindowsCliUpgrade: ReturnType<typeof vi.fn>;
  }> = {}
) {
  return {
    apiVersion: 1 as const,
    isAttachOnly: false,
    isConnectionDeclined: false,
    url: 'http://127.0.0.1:4096',
    status: { state: 'running', url: 'http://127.0.0.1:4096' },
    on: vi.fn(),
    off: vi.fn(),
    start: vi.fn(() => Promise.resolve('http://127.0.0.1:4096')),
    request: vi.fn(),
    restart: vi.fn(() => Promise.resolve('http://127.0.0.1:4096')),
    readServerInfo: vi.fn(() => Promise.resolve({ managedProcess: true })),
    readRestartBlockers: vi.fn(() => Promise.resolve({ totalSessionCount: 0, directories: [] })),
    getWorkspaceCwd: vi.fn(() => '/repo'),
    editorDirectory: vi.fn((directory: string) => directory),
    workspaceDirectory: vi.fn((directory: string) => directory),
    savedDirectories: vi.fn(async (_directory: string): Promise<string[]> => []),
    learnLoadedDirectories: vi.fn(async (_signal?: AbortSignal): Promise<string[]> => []),
    setStopCheck: vi.fn(),
    resolveCommand: vi.fn(() => 'opencode'),
    prepareForWindowsCliUpgrade: vi.fn(() => Promise.resolve()),
    finishWindowsCliUpgrade: vi.fn(),
    ...overrides,
  };
}

export function attachTestView(provider: object) {
  const posted: unknown[] = [];
  const view = {
    visible: true,
    webview: {
      options: {},
      html: '',
      postMessage: vi.fn((message: unknown) => {
        posted.push(message);
        return true;
      }),
      onDidReceiveMessage: vi.fn(() => ({ dispose: vi.fn() })),
      asWebviewUri: vi.fn((uri: { toString?: () => string }) => uri),
    },
    onDidDispose: vi.fn(() => ({ dispose: vi.fn() })),
    onDidChangeVisibility: vi.fn(() => ({ dispose: vi.fn() })),
  };

  (provider as { view?: unknown }).view = view;
  return { posted, view };
}

/**
 * `vi.waitFor` polling every 5 ms instead of the default 50 ms. The 1 s timeout is unchanged, so
 * only the delay after a condition becomes true shrinks. Use with real timers only: under fake
 * timers each poll also advances the fake clock by the interval.
 */
export function waitFor<T>(callback: () => T | Promise<T>): Promise<T> {
  return vi.waitFor(callback, { interval: 5 });
}

export async function loadSidebarProvider() {
  return import('./sidebar-provider');
}

export async function createSidebarProviderInstance(
  options: {
    extensionUri?: { fsPath: string };
    workspaceState?: ReturnType<typeof createWorkspaceState>;
    globalState?: ReturnType<typeof createWorkspaceState>;
    globalStorageUri?: { fsPath: string; scheme: string; authority: string };
    contextProvider?: ReturnType<typeof createContextProvider>;
    providerSignatureFileSystem?: typeof mocks.providerSignatureFileSystem;
    server?: ReturnType<typeof createServer>;
  } = {}
) {
  const { SidebarProvider } = await loadSidebarProvider();
  const workspaceState = options.workspaceState ?? createWorkspaceState();
  const globalState = options.globalState ?? createWorkspaceState();
  const contextProvider = options.contextProvider ?? createContextProvider();
  const server = options.server ?? createServer();
  const provider = new SidebarProvider(
    (options.extensionUri ?? { fsPath: '/extension' }) as never,
    workspaceState as never,
    globalState as never,
    contextProvider as never,
    server as never,
    'koltyakov.varro',
    false,
    options.providerSignatureFileSystem ?? mocks.providerSignatureFileSystem,
    undefined,
    options.globalStorageUri as never
  );

  return { SidebarProvider, provider, workspaceState, globalState, contextProvider, server };
}

beforeAll(async () => {
  // The first import also reads and transforms the provider's whole module graph, which took ten
  // seconds on a Windows host with cold files. Imports after the reset below reuse that work, so
  // test deadlines measure only the provider.
  await loadSidebarProvider();
}, 30_000);

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.configurationValues.clear();
  mocks.userSettings.clear();
  mocks.vscode.window.state.focused = true;
  mocks.vscode.workspace.workspaceFolders = [{ name: 'repo', uri: { fsPath: '/repo' }, index: 0 }];
  mocks.vscode.workspace.getConfiguration.mockReset();
  mocks.vscode.workspace.getConfiguration.mockImplementation(() => ({
    inspect: vi.fn((key: string) => ({ globalValue: mocks.configurationValues.get(key) })),
    get: vi.fn((key: string, fallback?: unknown) =>
      mocks.configurationValues.has(key) ? mocks.configurationValues.get(key) : fallback
    ),
    update: vi.fn((key: string, value: unknown, target?: unknown) => {
      const stores = [mocks.configurationValues];
      if (target === mocks.vscode.ConfigurationTarget.Global) stores.push(mocks.userSettings);
      for (const store of stores) {
        if (value === undefined) store.delete(key);
        else store.set(key, value);
      }
      return Promise.resolve();
    }),
  }));

  mocks.spawn.mockReset();
  mocks.mkdtemp.mockReset();
  mocks.mkdtemp.mockResolvedValue('/tmp/varro-opencode-export-123');
  mocks.open.mockReset();
  mocks.exportFileChunks.clear();
  mocks.open.mockImplementation(async (filename: string) => {
    const chunks: Buffer[] = [];
    mocks.exportFileChunks.set(filename, chunks);
    return {
      fd: 17,
      write: vi.fn(async (chunk: Buffer, offset: number, length: number) => {
        chunks.push(Buffer.from(chunk.subarray(offset, offset + length)));
        return { bytesWritten: length };
      }),
      close: vi.fn(() => Promise.resolve()),
    };
  });
  mocks.readFile.mockReset();
  mocks.readFile.mockImplementation(async (filename: string) => {
    const chunks = mocks.exportFileChunks.get(filename);
    return chunks ? Buffer.concat(chunks).toString('utf8') : undefined;
  });
  const actualFs = await vi.importActual<typeof FsPromises>('fs/promises');
  // Marks are shared by every window of one state root. Providers from earlier tests can still be
  // writing theirs, so give each test a new root inside the file's isolated one.
  const stateRoot = join(fileStateRoot, `test-${++testCount}`);
  process.env.VARRO_TEST_STATE_ROOT = stateRoot;
  mocks.stat.mockReset();
  mocks.stat.mockImplementation((...args: Parameters<typeof actualFs.stat>) => {
    const chunks = mocks.exportFileChunks.get(String(args[0]));
    return chunks
      ? Promise.resolve({ size: Buffer.concat(chunks).length })
      : actualFs.stat(...args);
  });
  mocks.providerSignatureFileSystem.readFile.mockReset();
  mocks.providerSignatureFileSystem.stat.mockReset();
  mocks.providerSignatureFileSystem.stat.mockRejectedValue(
    Object.assign(new Error('missing'), { code: 'ENOENT' })
  );
  mocks.rm.mockReset();
  mocks.rm.mockImplementation(async (path: string, options?: RmOptions) => {
    // File locks must be able to clean up in the isolated state directory.
    if (path.startsWith(stateRoot)) await actualFs.rm(path, options);
  });

  mocks.logger.info.mockReset();
  mocks.logger.warn.mockReset();
  mocks.logger.error.mockReset();

  mocks.vscode.window.showTextDocument.mockReset();
  mocks.vscode.window.showInformationMessage.mockReset();
  mocks.vscode.window.showInformationMessage.mockResolvedValue(undefined);
  mocks.vscode.window.createWebviewPanel.mockReset();
  mocks.vscode.window.showTextDocument.mockResolvedValue(undefined);
  mocks.vscode.window.showWarningMessage.mockReset();
  mocks.vscode.window.showWarningMessage.mockResolvedValue(undefined);
  mocks.vscode.window.showErrorMessage.mockReset();
  mocks.vscode.window.showErrorMessage.mockResolvedValue(undefined);
  mocks.vscode.window.showOpenDialog.mockReset();
  mocks.vscode.window.showOpenDialog.mockResolvedValue(undefined);
  mocks.vscode.commands.executeCommand.mockReset();
  mocks.vscode.commands.executeCommand.mockResolvedValue(undefined);

  mocks.vscode.workspace.asRelativePath.mockReset();
  mocks.vscode.workspace.asRelativePath.mockImplementation((uri: { fsPath: string }) => uri.fsPath);
  mocks.vscode.workspace.textDocuments = [];
  mocks.vscode.workspace.getWorkspaceFolder.mockReset();
  mocks.vscode.workspace.getWorkspaceFolder.mockReturnValue(undefined);
  mocks.vscode.workspace.fs.readFile.mockReset();
  mocks.vscode.workspace.fs.stat.mockReset();
  mocks.vscode.workspace.fs.writeFile.mockReset();
  mocks.vscode.workspace.fs.stat.mockResolvedValue({ mtime: 1, size: 1, type: 0, ctime: 0 });
  mocks.vscode.workspace.fs.writeFile.mockResolvedValue(undefined);
  mocks.vscode.workspace.fs.delete.mockReset();
  mocks.vscode.workspace.fs.delete.mockResolvedValue(undefined);
  mocks.vscode.workspace.openTextDocument.mockReset();
  mocks.vscode.workspace.openTextDocument.mockResolvedValue({});
});
