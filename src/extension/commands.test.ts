/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/no-module-mocking, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/require-safety-comment-for-type-assertion -- These tests exercise command import boundaries with malformed VS Code and process results. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
import { CodeActionTriggerKind, DiagnosticSeverity } from 'vscode';
import type * as VSCode from 'vscode';
import type { ReportedError } from './error-hub';

const { configInspectMock, configUpdateMock, registeredCommands, vscodeMock } = vi.hoisted(() => {
  const commands = new Map<string, (...args: unknown[]) => unknown>();
  const configInspect = vi.fn(() => undefined as { workspaceValue?: boolean } | undefined);
  const configUpdate = vi.fn(() => Promise.resolve());
  const vscode = {
    version: '1.120.0',
    languages: {
      registerCodeActionsProvider: vi.fn(
        (
          _selector: VSCode.DocumentSelector,
          _provider: VSCode.CodeActionProvider,
          _metadata?: VSCode.CodeActionProviderMetadata
        ) => ({ dispose: vi.fn() })
      ),
    },
    CodeActionKind: { QuickFix: { value: 'quickfix' } },
    CodeAction: class {
      diagnostics?: VSCode.Diagnostic[];
      command?: VSCode.Command;
      constructor(
        readonly title: string,
        readonly kind?: { value: string }
      ) {}
    },
    CodeActionTriggerKind: { Invoke: 1, Automatic: 2 },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    commands: {
      registerCommand: vi.fn((id: string, handler: (...args: unknown[]) => unknown) => {
        commands.set(id, handler);
        return { dispose: vi.fn() };
      }),
      executeCommand: vi.fn((_command: string, ..._args: unknown[]) => Promise.resolve()),
    },
    workspace: {
      fs: {
        createDirectory: vi.fn(() => Promise.resolve()),
        stat: vi.fn((_target: { fsPath: string }) => Promise.resolve({ type: 1 })),
        writeFile: vi.fn((_target: { fsPath: string }, _content: Uint8Array) => Promise.resolve()),
      },
      openTextDocument: vi.fn((uri: unknown) => Promise.resolve({ uri })),
      getConfiguration: vi.fn(() => ({
        get: vi.fn((_key: string, fallback: unknown) => fallback),
        inspect: configInspect,
        update: configUpdate,
      })),
      getWorkspaceFolder: vi.fn(() => undefined),
      asRelativePath: vi.fn((uri: { fsPath: string } | string) =>
        (typeof uri === 'string' ? uri : uri.fsPath).replace(/^\/repo\//, '')
      ),
      textDocuments: [],
      workspaceFolders: undefined as { name: string }[] | undefined,
    },
    window: {
      activeTextEditor: undefined,
      createWebviewPanel: vi.fn(() => ({
        visible: true,
        webview: {
          cspSource: 'vscode-webview-resource:',
          html: '',
          asWebviewUri: vi.fn((uri: { fsPath: string }) => ({
            toString: () => `webview:${uri.fsPath}`,
          })),
          onDidReceiveMessage: vi.fn((_handler: (message: unknown) => unknown) => ({
            dispose: vi.fn(),
          })),
          postMessage: vi.fn(async (_message: unknown) => true),
        },
        onDidDispose: vi.fn((_handler: () => void) => ({ dispose: vi.fn() })),
        reveal: vi.fn(),
      })),
      showTextDocument: vi.fn(() => Promise.resolve()),
      showWarningMessage: vi.fn(() => Promise.resolve()),
      showErrorMessage: vi.fn(() => Promise.resolve()),
      showInformationMessage: vi.fn(() => Promise.resolve()),
      showSaveDialog: vi.fn<() => Promise<{ fsPath: string } | undefined>>(async () => undefined),
    },
    Uri: {
      file: vi.fn((fsPath: string) => ({ fsPath })),
      parse: vi.fn((value: string) => ({ value })),
      joinPath: vi.fn((base: { fsPath: string }, ...parts: string[]) => ({
        fsPath: [base.fsPath.replace(/\/$/, ''), ...parts].join('/'),
      })),
    },
    env: {
      clipboard: { writeText: vi.fn((_text: string) => Promise.resolve()) },
      openExternal: vi.fn(() => Promise.resolve(true)),
    },
    FileType: { Directory: 2 },
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    ViewColumn: { Active: -1 },
  };
  return {
    configInspectMock: configInspect,
    configUpdateMock: configUpdate,
    registeredCommands: commands,
    vscodeMock: vscode,
  };
});

vi.mock('vscode', () => vscodeMock);
const { databaseDetails, readAboutDatabaseMock, invalidateAboutDatabaseMock } = vi.hoisted(() => {
  const details = () => ({
    location: '/Users/alex/.local/share/opencode/opencode.db',
    size: '1.2 GB',
    reusable: '300.0 MB',
    age: '9 months',
    projects: '12',
    sessions: '345',
    note: 'Stored V1 and V2 records. Size includes the SQLite WAL.',
  });
  return {
    databaseDetails: details,
    invalidateAboutDatabaseMock: vi.fn(),
    readAboutDatabaseMock: vi.fn(async () => details()),
  };
});
vi.mock('./about-database', () => ({
  AboutDatabase: class {
    private details = databaseDetails();
    async read() {
      this.details = await readAboutDatabaseMock();
      return this.details;
    }
    snapshot() {
      return this.details;
    }
    invalidate() {
      invalidateAboutDatabaseMock();
    }
  },
}));
const maintenance = vi.hoisted(() => ({ run: vi.fn(async () => {}) }));
vi.mock('./database-compaction', () => ({
  DatabaseCompaction: class {
    run() {
      return maintenance.run();
    }
  },
}));
vi.mock('./open-code-process', () => ({
  getOpenCodeConfigDirectory: () => '/config/opencode',
  getOpenCodeConfigPaths: () =>
    ['config.json', 'opencode.json', 'opencode.jsonc'].map((name) => `/config/opencode/${name}`),
}));
const { errorHubMock, loggerMock } = vi.hoisted(() => ({
  errorHubMock: { report: vi.fn<(error: ReportedError) => void>() },
  loggerMock: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), show: vi.fn() },
}));

vi.mock('./logger', () => ({ logger: loggerMock }));
vi.mock('./error-hub', () => ({ errorHub: errorHubMock }));

import { registerCommands } from './commands';
import { readMaximumTestedOpenCodeVersion } from './extension-manifest';
import { RestartBlockedError } from './server';

const MAXIMUM_TESTED_OPENCODE_VERSION = readMaximumTestedOpenCodeVersion();

function register(
  workspacePath: string | null = '/repo',
  server: unknown = {},
  viewContainerCommand: string | (() => Promise<unknown>) = 'workbench.view.extension.varro',
  outdatedServices?: unknown
) {
  registeredCommands.clear();
  const sidebar = {
    post: vi.fn(),
    postCommand: vi.fn(),
    openSession: vi.fn(async (_sessionId: string, _directory?: string) => {}),
    openNewEditor: vi.fn(() => Promise.resolve()),
    openNewWindow: vi.fn(() => Promise.resolve()),
    openNewTerminalEditor: vi.fn(),
    requestInputFocus: vi.fn(),
    searchSessions: vi.fn(),
    toggleDictation: vi.fn(async (reveal: () => PromiseLike<void>) => reveal()),
    openSkillSettings: vi.fn(),
    openMcpSettings: vi.fn(),
    switchSession: vi.fn(),
    navigateHistory: vi.fn(),
    getStatusBarClickAction: vi.fn<() => 'focus' | 'attention' | 'sibling'>(() => 'focus'),
    openAttentionSessions: vi.fn(),
    openCompletedSessions: vi.fn(),
    openSiblingWorkspaceSessions: vi.fn(() => Promise.resolve()),
    postDroppedFiles: vi.fn(),
    postTerminalSelection: vi.fn(),
    postProblems: vi.fn(),
    captureContextTarget: vi.fn(() => 'sidebar'),
    revealContextTarget: vi.fn(async (_target: string, reveal: () => Promise<unknown>) => reveal()),
    generateCommitMessage: vi.fn(() => Promise.resolve()),
    cancelCommitMessage: vi.fn(() => Promise.resolve()),
    generateUsageReport: vi.fn(() => Promise.resolve()),
    exportUsageCsv: vi.fn(() => Promise.resolve()),
    deleteOldSessions: vi.fn(() => Promise.resolve()),
    openMarkdownDocument: vi.fn(async (content: string, title: string, _show?: boolean) => {
      await vscodeMock.workspace.openTextDocument({
        language: 'markdown',
        content,
      });
      return { value: `varro-tool-output:/${title}.md` };
    }),
  };
  const contextProvider = {
    context: {
      workspacePath,
      workspaceFolders: workspacePath ? [{ name: 'repo', path: workspacePath }] : [],
    },
    terminalSelection: null as { text: string; terminalName: string } | null,
    captureTerminalSelection: vi.fn(),
  };
  const context = { extensionUri: { fsPath: '/extension' }, subscriptions: [] };
  const revealSidebar =
    typeof viewContainerCommand === 'function'
      ? viewContainerCommand
      : () => vscodeMock.commands.executeCommand(viewContainerCommand);

  (
    registerCommands as unknown as (
      context: unknown,
      sidebar: unknown,
      contextProvider: unknown,
      server: unknown,
      revealSidebar: () => Promise<unknown>,
      outdatedServices?: unknown
    ) => void
  )(context, sidebar, contextProvider, server, revealSidebar, outdatedServices);
  return { contextProvider, sidebar };
}

/** The awaited step settles within a few ticks, so poll tightly instead of idling for 50 ms. */
function waitFor(check: () => void | Promise<void>) {
  return vi.waitFor(check, { interval: 1 });
}

describe('varro.chat.openSession', () => {
  it('accepts an optional directory and propagates navigation errors to the caller', async () => {
    const { sidebar } = register();
    const open = registeredCommands.get('varro.chat.openSession')!;
    await open({ sessionId: 'ses_1' });
    expect(sidebar.openSession).toHaveBeenCalledWith('ses_1', undefined);
    sidebar.openSession.mockRejectedValueOnce(new Error('Workspace is closed'));
    await expect(open({ sessionId: 'ses_1', directory: '/repo' })).rejects.toThrow(
      'Workspace is closed'
    );
    expect(sidebar.openSession).toHaveBeenLastCalledWith('ses_1', '/repo');
  });

  it.each([
    undefined,
    'ses_1',
    {},
    { sessionId: ' ' },
    { sessionId: 'bad\0id' },
    { sessionId: 'ses_1', directory: 7 },
    { sessionId: 'ses_1', directory: 'relative' },
  ])('rejects invalid arguments %j before navigation', async (args) => {
    const { sidebar } = register();
    await expect(registeredCommands.get('varro.chat.openSession')!(args)).rejects.toThrow(
      'varro.chat.openSession'
    );
    expect(sidebar.openSession).not.toHaveBeenCalled();
  });
});

describe('Problems Add to Context action', () => {
  // Problems context is off by default; these cases turn it on, as a user would.
  beforeEach(() => {
    vscodeMock.workspace.getConfiguration.mockImplementation(() => ({
      get: vi.fn((key: string, fallback: unknown) =>
        key === 'chat.autoAttachProblems' ? true : fallback
      ),
      inspect: configInspectMock,
      update: configUpdateMock,
    }));
  });
  afterEach(() => {
    vscodeMock.workspace.getConfiguration.mockImplementation(() => ({
      get: vi.fn((_key: string, fallback: unknown) => fallback),
      inspect: configInspectMock,
      update: configUpdateMock,
    }));
  });

  it('contributes a quick fix and routes its captured details to the original chat target', async () => {
    const { sidebar } = register();
    sidebar.captureContextTarget.mockReturnValue('editor-one');
    sidebar.revealContextTarget.mockImplementationOnce(async () => {
      sidebar.captureContextTarget.mockReturnValue('sidebar');
    });
    const registration = vscodeMock.languages.registerCodeActionsProvider.mock.calls.at(-1)!;
    expect(registration[2]).toEqual({
      providedCodeActionKinds: [vscodeMock.CodeActionKind.QuickFix],
    });
    const diagnostic = {
      severity: DiagnosticSeverity.Error,
      message: 'Missing module',
      source: 'ts',
      code: 2307,
      range: { start: { line: 1, character: 3 }, end: { line: 1, character: 9 } },
    } as VSCode.Diagnostic;
    const actions = await registration[1].provideCodeActions(
      { uri: { fsPath: '/repo/a.ts' } } as VSCode.TextDocument,
      diagnostic.range,
      { diagnostics: [diagnostic], triggerKind: CodeActionTriggerKind.Invoke, only: undefined },
      { isCancellationRequested: false } as VSCode.CancellationToken
    );
    expect(actions).toHaveLength(1);
    const action = actions![0] as VSCode.CodeAction;
    expect(action.title).toBe('Varro: Add to Context');
    expect(action.kind).toBe(vscodeMock.CodeActionKind.QuickFix);
    diagnostic.message = 'Changed after the action was created';
    await registeredCommands.get(action.command!.command)!(...action.command!.arguments!);
    expect(sidebar.postProblems).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          path: '/repo/a.ts',
          line: 2,
          column: 4,
          message: 'Missing module',
          source: 'ts',
          code: 2307,
        }),
      ],
      'editor-one'
    );
    expect(sidebar.postCommand).not.toHaveBeenCalled();
  });

  it('rejects malformed diagnostic command arguments', async () => {
    const { sidebar } = register();
    await registeredCommands.get('varro.chat.addProblemsToContext')!({ diagnostics: [{}] });
    expect(sidebar.postProblems).not.toHaveBeenCalled();
    expect(vscodeMock.window.showWarningMessage).toHaveBeenCalledWith(
      'No valid problem details were provided'
    );
  });

  it('does not offer the action when the Problems integration is disabled', async () => {
    register();
    vscodeMock.workspace.getConfiguration.mockReturnValueOnce({
      get: vi.fn(() => false),
      inspect: configInspectMock,
      update: configUpdateMock,
    });
    const provider = vscodeMock.languages.registerCodeActionsProvider.mock.calls.at(-1)![1];
    const actions = await provider.provideCodeActions(
      {} as VSCode.TextDocument,
      {} as VSCode.Range,
      {
        diagnostics: [{} as VSCode.Diagnostic],
        triggerKind: CodeActionTriggerKind.Invoke,
        only: undefined,
      },
      { isCancellationRequested: false } as VSCode.CancellationToken
    );
    expect(actions).toEqual([]);
  });
});

describe('About command', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('dispatches About compaction through the registered command and invalidates database details', async () => {
    register('/repo', {
      readServerInfo: vi.fn(async () => ({
        status: { state: 'running' },
        url: 'http://localhost:4096',
      })),
    });
    await runCommand('varro.about');
    const { receive } = aboutPanel();
    await receive({ action: 'compactDatabase' });
    expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith('varro.database.compact');
    await runCommand('varro.database.compact');
    expect(maintenance.run).toHaveBeenCalledOnce();
    expect(invalidateAboutDatabaseMock).toHaveBeenCalledOnce();
  });

  it('shows an outdated shared server and stops it only through the monitor', async () => {
    const service = {
      key: 'service-id',
      version: '2.4.6',
      pid: 30965,
      url: 'http://127.0.0.1:49374',
    };
    const outdatedServices = {
      refresh: vi.fn(async () => ({
        state: 'outdated',
        installedVersion: '2.5.1',
        service,
      })),
      snapshot: vi.fn(() => ({ state: 'outdated', service })),
      stopFromUser: vi.fn(async () => ({ kind: 'busy' })),
    };
    register(
      '/repo',
      { readServerInfo: vi.fn(async () => runningServerInfo()) },
      undefined,
      outdatedServices
    );
    await runCommand('varro.about');
    const { panel, receive } = aboutPanel();
    expect(panel.webview.postMessage).toHaveBeenLastCalledWith({
      type: 'about-update',
      data: expect.objectContaining({
        otherServers: 'OpenCode 2.4.6 · PID 30965 · outdated (installed 2.5.1)',
        outdatedServerKey: service.key,
        outdatedServerNotice: expect.stringContaining(
          'OpenCode 2.4.6 (PID 30965) uses this database while the installed OpenCode is 2.5.1'
        ),
      }),
    });
    await receive({ action: 'copyDiagnostics' });
    expect(vscodeMock.env.clipboard.writeText).toHaveBeenLastCalledWith(
      expect.stringContaining(
        '- **Other servers:** OpenCode 2.4.6 · PID 30965 · outdated (installed 2.5.1)'
      )
    );

    await receive({ action: 'stopOutdatedServer', key: 'previous-service' });
    expect(outdatedServices.stopFromUser).not.toHaveBeenCalled();
    await receive({ action: 'stopOutdatedServer', key: service.key });
    expect(outdatedServices.stopFromUser).toHaveBeenCalledExactlyOnceWith(service);

    outdatedServices.refresh.mockRejectedValueOnce(new Error('registry unreadable'));
    outdatedServices.snapshot.mockReturnValueOnce({ state: 'none', service });
    await receive({ action: 'refresh' });
    expect(panel.webview.postMessage).toHaveBeenLastCalledWith({
      type: 'about-update',
      data: expect.objectContaining({ otherServers: 'None detected' }),
    });
  });

  it('renders the page synchronously before server reads or report creation finish', async () => {
    const info = runningServerInfo();
    let finishServer!: (value: typeof info) => void;
    const readServerInfo = vi.fn(
      () =>
        new Promise<typeof info>((resolve) => {
          finishServer = resolve;
        })
    );
    const { sidebar } = register('/repo', { readServerInfo });
    const opening = runCommand('varro.about');
    try {
      expect(vscodeMock.window.createWebviewPanel).toHaveBeenCalledOnce();
      const panel = vscodeMock.window.createWebviewPanel.mock.results.at(-1)!.value;
      const initialHtml = panel.webview.html;
      expect(initialHtml).toContain('Loading details...');
      expect(initialHtml).toContain('OpenCode database');
      expect(sidebar.openMarkdownDocument).not.toHaveBeenCalled();
      await panel.webview.onDidReceiveMessage.mock.calls[0]![0]({ action: 'refresh' });
      expect(readServerInfo).toHaveBeenCalledOnce();
      finishServer(info);
      await opening;
      expect(panel.webview.html).toBe(initialHtml);
      expect(
        renderedAbout(panel).querySelector('[data-about-field="statusLabel"]')?.textContent
      ).toBe('System ready');
    } finally {
      finishServer(info);
      await opening;
    }
  });

  it('opens and refreshes About while database counts are still pending', async () => {
    const info = runningServerInfo();
    let finishDatabase!: (details: Awaited<ReturnType<typeof readAboutDatabaseMock>>) => void;
    const databaseRead = new Promise<Awaited<ReturnType<typeof readAboutDatabaseMock>>>(
      (resolve) => {
        finishDatabase = resolve;
      }
    );
    readAboutDatabaseMock.mockReturnValueOnce(databaseRead).mockReturnValueOnce(databaseRead);
    register('/repo', { readServerInfo: vi.fn().mockResolvedValue(info) });
    const opening = runCommand('varro.about');
    try {
      await vi.waitFor(() => expect(vscodeMock.window.createWebviewPanel).toHaveBeenCalledOnce(), {
        timeout: 200,
      });
      await opening;
      const { panel, receive } = aboutPanel();
      await receive({ action: 'refresh' });
      expect(panel.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'about-update' })
      );
    } finally {
      finishDatabase({
        location: '/data/opencode.db',
        size: '2.0 GB',
        reusable: '0.5 GB',
        age: '10 months',
        projects: '2',
        sessions: '3',
        note: 'Complete',
      });
      await opening;
      readAboutDatabaseMock.mockReset();
      readAboutDatabaseMock.mockResolvedValue(databaseDetails());
    }
  });

  it('refreshes visible page data and diagnostic exports without reloading the page', async () => {
    const info = {
      ...runningServerInfo(),
      cliVersion: '1.18.4',
      activeAgentCount: 0,
      processId: 1234,
      cliInstalledAt: new Date(2026, 8, 30, 12, 34, 56).getTime(),
      connections: {
        startedAt: new Date(2026, 8, 30, 12).getTime(),
        vscodeClients: 1,
        otherClients: 0,
      },
    };
    const readServerInfo = vi.fn().mockResolvedValue(info);
    const { sidebar } = register('/repo', { readServerInfo });
    await runCommand('varro.about');
    const { panel, receive } = aboutPanel();
    const html = panel.webview.html;
    const installedOn = new Date(2026, 8, 30, 12, 34, 56).toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
    });
    const root = renderedAbout(panel);
    expect(root.querySelector('[data-about-field="installedOn"]')?.textContent).toBe(installedOn);
    expect(root.querySelector('[data-about-field="vscodeClients"]')?.textContent).toBe('1');
    expect(root.querySelector('[data-about-field="otherClients"]')?.textContent).toBe('0');
    expect(root.querySelector('[data-about-field="serverProcessId"]')?.textContent).toBe('1234');
    expect(root.querySelector('[data-about-field="databaseLocation"]')?.textContent).toBe(
      '/Users/alex/.local/share/opencode/opencode.db'
    );
    expect(root.querySelector('[data-about-field="databaseSize"]')?.textContent).toBe('1.2 GB');
    expect(root.querySelector('[data-about-field="databaseAge"]')?.textContent).toBe('9 months');
    expect(root.querySelector('[data-about-field="databaseProjects"]')?.textContent).toBe('12');
    expect(root.querySelector('[data-about-field="databaseSessions"]')?.textContent).toBe('345');
    expect(root.querySelector('[data-about-field="databaseTurns"]')).toBeNull();
    expect(sidebar.openMarkdownDocument).toHaveBeenCalledWith(
      expect.stringContaining('## OpenCode database'),
      'Varro About',
      false
    );
    expect(sidebar.openMarkdownDocument).toHaveBeenCalledWith(
      expect.stringContaining('  - **PID:** `1234`'),
      'Varro About',
      false
    );
    expect(root.querySelector('[data-about-field="serverStartedOn"]')?.textContent).not.toBe(
      'Unknown'
    );
    expect(sidebar.openMarkdownDocument).toHaveBeenCalledWith(
      expect.stringContaining(`  - **Installed on:** ${installedOn} (CLI file creation date)`),
      'Varro About',
      false
    );
    readServerInfo.mockResolvedValue({
      ...info,
      activeAgentCount: 3,
      processId: null,
      health: { healthy: false, version: '1.18.9' },
      cliInstalledAt: null,
      connections: {
        startedAt: new Date(2026, 9, 1, 10).getTime(),
        vscodeClients: 2,
        otherClients: 1,
      },
    });

    readAboutDatabaseMock.mockResolvedValueOnce({
      location: '/Users/alex/.local/share/opencode/opencode.db',
      size: '1.3 GB',
      reusable: '0.4 GB',
      age: '10 months',
      projects: '13',
      sessions: '346',
      note: 'Updated database details.',
    });

    await receive({ action: 'refresh' });

    expect(readServerInfo).toHaveBeenCalledTimes(2);
    expect(panel.webview.postMessage).toHaveBeenLastCalledWith({
      type: 'about-update',
      data: expect.objectContaining({
        activeAgents: '3',
        healthy: false,
        serverVersion: '1.18.9',
        installedOn: 'Unknown',
        vscodeClients: '2',
        otherClients: '1',
        serverProcessId: 'Unknown',
        databaseSize: '1.3 GB',
        databaseAge: '10 months',
        databaseProjects: '13',
        databaseSessions: '346',
      }),
    });
    expect(panel.webview.html).toBe(html);
    expect(sidebar.openMarkdownDocument).toHaveBeenCalledOnce();
    await receive({ action: 'copyDiagnostics' });
    expect(vscodeMock.env.clipboard.writeText).toHaveBeenLastCalledWith(
      expect.stringContaining('  - **Active sessions:** `3`')
    );
    await receive({ action: 'copyDiagnostics', includePaths: true });
    expect(vscodeMock.env.clipboard.writeText).toHaveBeenLastCalledWith(
      expect.stringContaining('  - **Version:** `1.18.9`')
    );
    readServerInfo.mockResolvedValue({ ...info, processId: 5678 });
    await receive({ action: 'refresh' });
    expect(panel.webview.postMessage).toHaveBeenLastCalledWith({
      type: 'about-update',
      data: expect.objectContaining({ serverProcessId: '5678' }),
    });
  });

  it.each([null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1e20])(
    'shows Unknown when the CLI installation timestamp is %s',
    async (cliInstalledAt) => {
      register('/repo', {
        readServerInfo: vi.fn().mockResolvedValue({ ...runningServerInfo(), cliInstalledAt }),
      });
      await runCommand('varro.about');
      const panel = vscodeMock.window.createWebviewPanel.mock.results.at(-1)!.value;
      const root = renderedAbout(panel);
      expect(root.querySelector('[data-about-field="installedOn"]')?.textContent).toBe('Unknown');
    }
  );

  it('skips hidden, overlapping and disposed refresh requests', async () => {
    const info = runningServerInfo();
    const readServerInfo = vi.fn().mockResolvedValue(info);
    register('/repo', { readServerInfo });
    await runCommand('varro.about');
    const panel = vscodeMock.window.createWebviewPanel.mock.results.at(-1)!.value;
    panel.webview.postMessage.mockClear();
    const receive = panel.webview.onDidReceiveMessage.mock.calls[0]![0];
    panel.visible = false;
    await receive({ action: 'refresh' });
    expect(readServerInfo).toHaveBeenCalledOnce();

    panel.visible = true;
    let resolveRefresh: (value: typeof info) => void = () => {
      throw new Error('Refresh did not start');
    };
    readServerInfo.mockImplementationOnce(
      () =>
        new Promise<typeof info>((resolve) => {
          resolveRefresh = resolve;
        })
    );
    const refresh = receive({ action: 'refresh' });
    await receive({ action: 'refresh' });
    expect(readServerInfo).toHaveBeenCalledTimes(2);
    panel.onDidDispose.mock.calls[0]![0]();
    resolveRefresh(info);
    await refresh;
    expect(panel.webview.postMessage).not.toHaveBeenCalled();
    await receive({ action: 'refresh' });
    expect(readServerInfo).toHaveBeenCalledTimes(2);
  });

  it('keeps the last snapshot after a failed refresh and retries on the next request', async () => {
    const info = runningServerInfo();
    const readServerInfo = vi.fn().mockResolvedValue(info);
    register('/repo', { readServerInfo });
    await runCommand('varro.about');
    const panel = vscodeMock.window.createWebviewPanel.mock.results.at(-1)!.value;
    panel.webview.postMessage.mockClear();
    const receive = panel.webview.onDidReceiveMessage.mock.calls[0]![0];
    readServerInfo.mockRejectedValueOnce(new Error('server unreachable'));
    await receive({ action: 'refresh' });
    expect(loggerMock.warn).toHaveBeenLastCalledWith(
      'Failed to refresh Varro about: server unreachable'
    );
    expect(vscodeMock.window.showErrorMessage).not.toHaveBeenCalled();
    expect(panel.webview.postMessage).not.toHaveBeenCalled();
    await receive({ action: 'copyDiagnostics' });
    expect(vscodeMock.env.clipboard.writeText).toHaveBeenLastCalledWith(
      expect.stringContaining('  - **Version:** `1.18.4`')
    );
    await receive({ action: 'refresh' });
    expect(panel.webview.postMessage).toHaveBeenLastCalledWith({
      type: 'about-update',
      data: expect.objectContaining({ healthy: true }),
    });
  });

  it('copies and saves the same redacted snapshot with optional local paths', async () => {
    register('/repo', {
      readServerInfo: vi.fn().mockResolvedValue({
        ...runningServerInfo(),
        cliVersion: '1.18.4',
        resolvedCommand: '/Users/alex/opencode',
        activeAgentError: 'api_key=secret-credential',
      }),
    });
    await runCommand('varro.about');
    const { panel, receive } = aboutPanel();
    const root = document.createElement('div');
    root.innerHTML = panel.webview.html;
    expect(root.querySelector('#copy-diagnostics')?.textContent).toBe('Copy diagnostics');
    await receive({ action: 'copyDiagnostics' });
    const report = vscodeMock.env.clipboard.writeText.mock.calls.at(-1)![0];
    expect(report).toContain('Recent diagnostic events');
    expect(report).not.toContain('/Users/alex');
    expect(report).toContain('## OpenCode database');
    expect(report).toContain('- **Location:** `[local path]`');
    expect(report).not.toContain('secret-credential');
    expect(panel.webview.postMessage).toHaveBeenLastCalledWith({
      type: 'diagnostics-result',
      text: 'Copied',
    });
    await receive({ action: 'copyDiagnostics', includePaths: true });
    expect(vscodeMock.env.clipboard.writeText).toHaveBeenLastCalledWith(
      expect.stringContaining('/Users/alex/opencode')
    );
    const destination = { fsPath: '/tmp/varro-diagnostics.md' };
    vscodeMock.window.showSaveDialog.mockResolvedValueOnce(destination);
    await receive({ action: 'saveDiagnostics' });
    expect(vscodeMock.workspace.fs.writeFile).toHaveBeenLastCalledWith(
      destination,
      new TextEncoder().encode(report)
    );
    expect(panel.webview.postMessage).toHaveBeenLastCalledWith({
      type: 'diagnostics-result',
      text: 'Saved',
    });
    const writes = vscodeMock.workspace.fs.writeFile.mock.calls.length;
    await receive({ action: 'saveDiagnostics' });
    expect(vscodeMock.workspace.fs.writeFile.mock.calls).toHaveLength(writes);
    vscodeMock.env.clipboard.writeText.mockRejectedValueOnce(new Error('clipboard unavailable'));
    await receive({ action: 'copyDiagnostics' });
    expect(panel.webview.postMessage).toHaveBeenLastCalledWith({
      type: 'diagnostics-result',
      text: 'Export failed',
    });
  });
  it('shows OpenCode server details without redundant diagnostics', async () => {
    const { sidebar } = register('/repo', {
      readServerInfo: vi.fn().mockResolvedValue({
        ...localServerInfo(),
        searchedPaths: ['/home/me/.bun/bin'],
        activeAgentCount: 1,
      }),
    });

    await runCommand('varro.about');

    expect(sidebar.openMarkdownDocument).toHaveBeenCalledWith(
      expect.stringContaining('  - **Active sessions:** `1`'),
      'Varro About',
      false
    );
    const aboutMarkdown = sidebar.openMarkdownDocument.mock.calls[0]?.[0] ?? '';
    expect(aboutMarkdown).toMatch(/^# Varro\n/);
    expect(aboutMarkdown).not.toContain('# Varro About');
    expect(aboutMarkdown).toContain('> An OpenCode agent workbench built for Visual Studio Code.');
    expect(aboutMarkdown).toContain(
      '| Varro | OpenCode CLI | Server |\n| :--- | :--- | :--- |\n| `unknown` | `1.18.4` | **Healthy** |'
    );
    expect(aboutMarkdown).not.toMatch(
      /SDK version|Minimum supported version|Maximum tested version|CLI command/
    );
    expect(aboutMarkdown).toContain(
      '- **CLI:**\n  - **Version:** `1.18.4`\n  - **Install method:** bun\n  - **Binary:** `/home/me/.bun/bin/opencode`'
    );
    expect(aboutMarkdown).toContain(
      '- **Server:**\n  - **Version:** `1.18.4`\n  - **URL:** [http://127.0.0.1:4096](http://127.0.0.1:4096)\n  - **PID:** `Unknown`\n  - **Ownership:** managed by Varro\n  - **Status:** `running, event stream unknown`\n  - **Health:** healthy\n  - **Active sessions:** `1`\n  - **Started on:** Unknown\n  - **VS Code clients:** Unknown (local connected processes)\n  - **Other clients:** Unknown (local connected processes)\n- **Auto updates:** enabled'
    );
    expect(aboutMarkdown).not.toContain('## Diagnostics');
    expect(sidebar.openMarkdownDocument).toHaveBeenCalledWith(
      expect.stringContaining('[GitHub](https://github.com/koltyakov/varro)'),
      'Varro About',
      false
    );
    expect(sidebar.openMarkdownDocument).toHaveBeenCalledWith(
      expect.stringContaining(
        '[Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=koltyakov.varro)'
      ),
      'Varro About',
      false
    );
    expect(sidebar.openMarkdownDocument).toHaveBeenCalledWith(
      expect.stringContaining(
        '[Open VSX Registry](https://open-vsx.org/extension/koltyakov/varro)'
      ),
      'Varro About',
      false
    );
    expect(vscodeMock.window.createWebviewPanel).toHaveBeenCalledWith(
      'varro.about',
      'About Varro',
      vscodeMock.ViewColumn.Active,
      {
        enableScripts: true,
        localResourceRoots: [{ fsPath: '/extension/assets' }],
      }
    );
    const panel = vscodeMock.window.createWebviewPanel.mock.results.at(-1)?.value;
    expect(panel?.webview.html).toContain('<h1>Varro</h1>');
    expect(panel?.webview.html).toContain('src="webview:/extension/assets/icon.png"');
    expect(
      renderedAbout(panel!).querySelector('[data-about-field="statusLabel"]')?.textContent
    ).toBe('System ready');
    expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('  - **Active sessions:** `1`'),
      })
    );
    // The About report is the paste-ready hand-off for update bug reports.
    expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('  - **Install method:** bun'),
      })
    );
    expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('  - **Binary:** `/home/me/.bun/bin/opencode`'),
      })
    );
    const updateInstruction =
      process.platform === 'win32'
        ? 'Run this command to install the update:'
        : 'Varro installs it automatically and restarts the server when no sessions are active. To update now, run:';
    expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining(
          `**OpenCode ${MAXIMUM_TESTED_OPENCODE_VERSION} is available.**\n\n${updateInstruction}\n\n\`\`\`${process.platform === 'win32' ? 'powershell' : 'sh'}\nbun add -g opencode-ai@latest\n\`\`\``
        ),
      })
    );
    expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.not.stringContaining('Loaded workspaces') })
    );
    expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.not.stringContaining('Searched PATH entries') })
    );
  });

  it('shows the manual update command for a server Varro does not manage', async () => {
    const { sidebar } = register('/repo', {
      readServerInfo: vi
        .fn()
        .mockResolvedValue({ ...localServerInfo(), managedProcess: false, ownership: 'unmanaged' }),
    });

    await runCommand('varro.about');

    const aboutMarkdown = sidebar.openMarkdownDocument.mock.calls[0]?.[0] ?? '';
    expect(aboutMarkdown).toContain(
      `**OpenCode ${MAXIMUM_TESTED_OPENCODE_VERSION} is available.**\n\nRun this command to install the update:`
    );
    expect(aboutMarkdown).not.toContain('Varro installs it automatically');
    const panel = vscodeMock.window.createWebviewPanel.mock.results.at(-1)?.value;
    expect(renderedAbout(panel!).documentElement.outerHTML).toContain(
      `OpenCode ${MAXIMUM_TESTED_OPENCODE_VERSION} is available. Install it with: bun add -g opencode-ai@latest`
    );
  });

  it('reports a managed restart pending after a newer CLI is installed', async () => {
    const { sidebar } = register('/repo', {
      readServerInfo: vi.fn().mockResolvedValue({
        ...localServerInfo(),
        command: 'opencode2',
        managedProcess: false,
        ownership: 'other-host',
        cliVersion: '2.0.99',
        resolvedCommand: '/home/me/.bun/bin/opencode2',
        activeAgentCount: 1,
        health: { healthy: true, version: '2.0.22' },
      }),
    });

    await runCommand('varro.about');

    const aboutMarkdown = sidebar.openMarkdownDocument.mock.calls[0]?.[0] ?? '';
    expect(aboutMarkdown).toContain(
      '**OpenCode 2.0.99 is installed.**\n\nVarro restarts the server on it when no sessions are active.'
    );
    const panel = vscodeMock.window.createWebviewPanel.mock.results.at(-1)?.value;
    expect(renderedAbout(panel!).documentElement.outerHTML).toContain('OpenCode update installed');
    expect(renderedAbout(panel!).documentElement.outerHTML).not.toContain('Install it with');
  });

  it('does not distinguish which Varro window manages the server', async () => {
    register('/repo', {
      readServerInfo: vi.fn().mockResolvedValue({
        ...localServerInfo(),
        managedProcess: false,
        ownership: 'other-host',
        cliVersion: '1.18.9',
        installMethod: 'curl',
        resolvedCommand: '/home/me/.opencode/bin/opencode',
        health: { healthy: true, version: '1.18.9' },
      }),
    });

    await runCommand('varro.about');

    expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('  - **Ownership:** managed by Varro'),
      })
    );
  });

  it.each([1, 2] as const)(
    'hides the update notice at the v%s tested update ceiling',
    async (apiVersion) => {
      const testedVersion = readMaximumTestedOpenCodeVersion(undefined, apiVersion);
      register('/repo', {
        readServerInfo: vi.fn().mockResolvedValue({
          ...localServerInfo(),
          cliVersion: testedVersion,
          health: { healthy: true, version: testedVersion },
        }),
      });

      await runCommand('varro.about');

      expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.not.stringContaining('is available'),
        })
      );
    }
  );
});

/** Server details as a running local server reports them to About. */
function runningServerInfo() {
  return {
    status: { state: 'running', url: 'http://localhost:4096' },
    url: 'http://localhost:4096',
    health: { healthy: true, version: '1.18.4' },
    installMethod: 'bun',
  };
}

/** Complete server details for a Bun-installed CLI managed by this Varro host. */
function localServerInfo() {
  return {
    status: { state: 'running', url: 'http://127.0.0.1:4096' },
    url: 'http://127.0.0.1:4096',
    port: 4096,
    command: 'opencode',
    managedProcess: true,
    cliVersion: '1.18.4',
    cliVersionError: null,
    installMethod: 'bun',
    resolvedCommand: '/home/me/.bun/bin/opencode',
    searchedPaths: [],
    activeAgentCount: 0,
    activeAgentError: null,
    health: { healthy: true, version: '1.18.4' },
    workspaceCwd: '/repo',
  };
}

/** The most recent About panel and its webview message handler. */
function aboutPanel() {
  const panel = vscodeMock.window.createWebviewPanel.mock.results.at(-1)!.value;
  const receive = panel.webview.onDidReceiveMessage.mock.calls[0]![0];
  return { panel, receive };
}

function renderedAbout(panel: ReturnType<typeof vscodeMock.window.createWebviewPanel>): Document {
  const page = document.implementation.createHTMLDocument();
  page.documentElement.innerHTML = panel.webview.html;
  const events = new window.EventTarget();
  runInNewContext(page.querySelector('script')!.textContent!, {
    document: page,
    window: events,
    acquireVsCodeApi: () => ({ postMessage: () => {} }),
    setInterval: () => 0,
    clearInterval: () => {},
  });
  for (const [message] of panel.webview.postMessage.mock.calls) {
    events.dispatchEvent(new MessageEvent('message', { data: message }));
  }
  return page;
}

function fileUri(fsPath: string) {
  return { fsPath };
}

async function runCommand(id: string, ...args: unknown[]) {
  const handler = registeredCommands.get(id);
  expect(handler).toBeTypeOf('function');
  await handler?.(...args);
}

describe('OpenCode.json command', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('opens the existing global JSONC config without a project', async () => {
    const uri = fileUri('/config/opencode/opencode.jsonc');
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 1 });
    register(null);

    await runCommand('varro.chat.openOpenCodeConfig');

    expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith(uri);
    expect(vscodeMock.window.showTextDocument).toHaveBeenCalledWith({ uri }, { preview: false });
    expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
  });

  it('creates and opens a global opencode.json when no config exists', async () => {
    const uri = fileUri('/config/opencode/opencode.json');
    vscodeMock.workspace.fs.stat.mockRejectedValue({ code: 'FileNotFound' });
    register();

    await runCommand('varro.chat.openOpenCodeConfig');

    expect(vscodeMock.workspace.fs.createDirectory).toHaveBeenCalledWith(
      fileUri('/config/opencode')
    );
    expect(vscodeMock.workspace.fs.writeFile).toHaveBeenCalledWith(
      uri,
      new TextEncoder().encode('{\n  "$schema": "https://opencode.ai/config.json"\n}\n')
    );
    expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith(uri);
  });

  it('directs attach-only users to the server host', async () => {
    register('/repo', { isAttachOnly: true });

    await runCommand('varro.chat.openOpenCodeConfig');

    expect(vscodeMock.window.showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining('server host')
    );
    expect(vscodeMock.workspace.fs.stat).not.toHaveBeenCalled();
    expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
  });
});

describe('AGENTS.md commands', () => {
  it('explains external global configuration without touching local files', async () => {
    register('/repo', { isAttachOnly: true });
    await expect(runCommand('varro.agents.openGlobal')).resolves.toBeUndefined();
    expect(vscodeMock.window.showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining('attach-only mode')
    );
    expect(vscodeMock.workspace.fs.stat).not.toHaveBeenCalled();
    expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
    expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 1 });
  });

  it('creates and opens the global AGENTS.md when it is absent', async () => {
    vscodeMock.workspace.fs.stat.mockRejectedValueOnce({ code: 'FileNotFound' });
    register();

    await runCommand('varro.agents.openGlobal');

    expect(vscodeMock.workspace.fs.createDirectory).toHaveBeenCalledWith({
      fsPath: '/config/opencode',
    });
    expect(vscodeMock.workspace.fs.writeFile).toHaveBeenCalledWith(
      { fsPath: '/config/opencode/AGENTS.md' },
      expect.any(Uint8Array)
    );
    expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith({
      fsPath: '/config/opencode/AGENTS.md',
    });
    expect(vscodeMock.window.showTextDocument).toHaveBeenCalledWith(expect.anything(), {
      preview: false,
    });
  });

  it('opens an existing project AGENTS.md without overwriting it and prefills /init', async () => {
    const { sidebar } = register('/repo');

    await runCommand('varro.agents.initializeProject');

    expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
    expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith({
      fsPath: '/repo/AGENTS.md',
    });
    expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
      'workbench.view.extension.varro'
    );
    expect(sidebar.postCommand).toHaveBeenCalledWith('new-session', { prefill: '/init' });
    expect(sidebar.requestInputFocus).toHaveBeenCalledOnce();
  });

  it('creates an empty project AGENTS.md when it is absent', async () => {
    vscodeMock.workspace.fs.stat.mockRejectedValueOnce({ code: 'FileNotFound' });
    register('/repo');

    await runCommand('varro.agents.initializeProject');

    const [, content] = vscodeMock.workspace.fs.writeFile.mock.calls[0] ?? [];
    expect(content).toBeInstanceOf(Uint8Array);
    expect(content).toHaveLength(0);
  });

  it('requires an open project before initializing project AGENTS.md', async () => {
    const { sidebar } = register(null);

    await runCommand('varro.agents.initializeProject');

    expect(vscodeMock.window.showWarningMessage).toHaveBeenCalledWith(
      'Varro: Open a project before initializing AGENTS.md.'
    );
    expect(vscodeMock.workspace.fs.createDirectory).not.toHaveBeenCalled();
    expect(sidebar.post).not.toHaveBeenCalled();
  });

  it('does not initialize project AGENTS.md in the no-project scratch folder', async () => {
    const { contextProvider, sidebar } = register('/varro/scratch');
    contextProvider.context.workspaceFolders = [];
    await runCommand('varro.agents.initializeProject');
    expect(vscodeMock.window.showWarningMessage).toHaveBeenCalledWith(
      'Varro: Open a project before initializing AGENTS.md.'
    );
    expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
    expect(sidebar.postCommand).not.toHaveBeenCalled();
  });
});

describe('terminal selection command', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['no-terminal', 'Varro: Open and focus a terminal first.'],
    ['empty-selection', 'Varro: Select text in the terminal first.'],
  ] as const)('clears the webview after a %s recapture', async (reason, warning) => {
    const { contextProvider, sidebar } = register();
    contextProvider.terminalSelection = { text: 'stale output', terminalName: 'Terminal 1' };
    contextProvider.captureTerminalSelection.mockResolvedValue({ ok: false, reason });

    await runCommand('varro.chat.addTerminalSelectionToContext');

    expect(sidebar.postTerminalSelection).toHaveBeenCalledWith(null);
    expect(vscodeMock.window.showWarningMessage).toHaveBeenCalledWith(warning);
    expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalledWith(
      'workbench.view.extension.varro'
    );
  });

  it('clears the webview when terminal recapture throws', async () => {
    const { contextProvider, sidebar } = register();
    contextProvider.terminalSelection = { text: 'stale output', terminalName: 'Terminal 1' };
    contextProvider.captureTerminalSelection.mockRejectedValue(new Error('copy failed'));

    await runCommand('varro.chat.addTerminalSelectionToContext');

    expect(sidebar.postTerminalSelection).toHaveBeenCalledWith(null);
    expect(vscodeMock.window.showWarningMessage).not.toHaveBeenCalled();
    expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalledWith(
      'workbench.view.extension.varro'
    );
  });

  it('posts a successful capture only to the selected editor target', async () => {
    const { contextProvider, sidebar } = register();
    sidebar.captureContextTarget.mockReturnValue('editor-1');
    sidebar.revealContextTarget.mockResolvedValue(undefined);
    contextProvider.terminalSelection = { text: 'npm test', terminalName: 'Terminal 1' };
    contextProvider.captureTerminalSelection.mockResolvedValue({
      ok: true,
      terminalName: 'Terminal 1',
    });

    await runCommand('varro.chat.addTerminalSelectionToContext');

    expect(sidebar.postTerminalSelection).toHaveBeenCalledWith(
      { text: 'npm test', terminalName: 'Terminal 1' },
      'editor-1'
    );
    expect(sidebar.revealContextTarget).toHaveBeenCalledWith('editor-1', expect.any(Function));
  });
});

describe('varro.chat.addToContext', () => {
  const FILE = 1;
  const DIRECTORY = 2;

  async function addToContext(...args: unknown[]) {
    const handler = registeredCommands.get('varro.chat.addToContext');
    expect(handler).toBeTypeOf('function');
    await handler?.(...args);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vscodeMock.window.activeTextEditor = undefined;
    vscodeMock.workspace.workspaceFolders = undefined;
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: FILE });
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(undefined);
  });

  it('posts an explicit multi-selection and ignores the single-uri argument', async () => {
    const { sidebar } = register();

    await addToContext(fileUri('/repo/ignored.ts'), [fileUri('/repo/a.ts'), fileUri('/repo/b.ts')]);

    expect(sidebar.postDroppedFiles).toHaveBeenCalledWith([
      { path: '/repo/a.ts', relativePath: 'a.ts', type: 'file' },
      { path: '/repo/b.ts', relativePath: 'b.ts', type: 'file' },
    ]);
    expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
      'workbench.view.extension.varro'
    );
  });

  it('posts files only to the selected editor target', async () => {
    const { sidebar } = register();
    sidebar.captureContextTarget.mockReturnValue('editor-1');
    sidebar.revealContextTarget.mockResolvedValue(undefined);

    await addToContext(fileUri('/repo/a.ts'));

    expect(sidebar.postDroppedFiles).toHaveBeenCalledWith(
      [{ path: '/repo/a.ts', relativePath: 'a.ts', type: 'file' }],
      'editor-1'
    );
    expect(sidebar.revealContextTarget).toHaveBeenCalledWith('editor-1', expect.any(Function));
    expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalledWith(
      'workbench.view.extension.varro'
    );
  });

  it('falls back to the single uri when the multi-selection is empty', async () => {
    const { sidebar } = register();

    await addToContext(fileUri('/repo/a.ts'), []);

    expect(sidebar.postDroppedFiles).toHaveBeenCalledWith([
      { path: '/repo/a.ts', relativePath: 'a.ts', type: 'file' },
    ]);
  });

  it('falls back to the active editor when invoked with no arguments', async () => {
    const { sidebar } = register();
    vscodeMock.window.activeTextEditor = { document: { uri: fileUri('/repo/open.ts') } } as never;

    await addToContext();

    expect(sidebar.postDroppedFiles).toHaveBeenCalledWith([
      { path: '/repo/open.ts', relativePath: 'open.ts', type: 'file' },
    ]);
  });

  it('does nothing when there is no target and no active editor', async () => {
    const { sidebar } = register();

    await addToContext();

    expect(sidebar.postDroppedFiles).not.toHaveBeenCalled();
    expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalled();
  });

  it('marks directories so the webview can expand them', async () => {
    const { sidebar } = register();
    vscodeMock.workspace.fs.stat.mockImplementation((target: { fsPath: string }) =>
      Promise.resolve({ type: target.fsPath.endsWith('/src') ? DIRECTORY : FILE })
    );

    await addToContext(undefined, [fileUri('/repo/src'), fileUri('/repo/a.ts')]);

    expect(sidebar.postDroppedFiles).toHaveBeenCalledWith([
      { path: '/repo/src', relativePath: 'src', type: 'directory' },
      { path: '/repo/a.ts', relativePath: 'a.ts', type: 'file' },
    ]);
  });

  it('treats a symlinked directory as a directory', async () => {
    const { sidebar } = register();
    // FileType is a bitfield: Directory | SymbolicLink === 66.
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: DIRECTORY | 64 });

    await addToContext(fileUri('/repo/src'));

    expect(sidebar.postDroppedFiles).toHaveBeenCalledWith([
      expect.objectContaining({ type: 'directory' }),
    ]);
  });

  it('skips targets that cannot be stat-ed but still posts the rest', async () => {
    const { sidebar } = register();
    vscodeMock.workspace.fs.stat.mockImplementation((target: { fsPath: string }) =>
      target.fsPath.endsWith('/missing.ts')
        ? Promise.reject(new Error('ENOENT'))
        : Promise.resolve({ type: FILE })
    );

    await addToContext(undefined, [fileUri('/repo/missing.ts'), fileUri('/repo/a.ts')]);

    expect(sidebar.postDroppedFiles).toHaveBeenCalledWith([
      { path: '/repo/a.ts', relativePath: 'a.ts', type: 'file' },
    ]);
  });

  it('does not reveal the sidebar when every target fails to stat', async () => {
    const { sidebar } = register();
    vscodeMock.workspace.fs.stat.mockRejectedValue(new Error('ENOENT'));

    await addToContext(fileUri('/repo/missing.ts'));

    expect(sidebar.postDroppedFiles).not.toHaveBeenCalled();
    expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalled();
  });

  it('prefixes the folder name in a multi-root workspace', async () => {
    const { sidebar } = register();
    vscodeMock.workspace.workspaceFolders = [{ name: 'repo' }, { name: 'other' }];
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue({ name: 'repo' } as never);

    await addToContext(fileUri('/repo/a.ts'));

    expect(sidebar.postDroppedFiles).toHaveBeenCalledWith([
      expect.objectContaining({ relativePath: 'repo/a.ts' }),
    ]);
  });
});

describe('sidebar navigation commands', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configInspectMock.mockReturnValue(undefined);
  });

  it('leaves the generated view-focus command registered by VS Code untouched', () => {
    register();

    expect(registeredCommands.has('varro.chat.focus')).toBe(false);
    expect(registeredCommands.has('varro.chat.focusInput')).toBe(true);
  });

  it('reveals the view and focuses the composer', async () => {
    const { sidebar } = register();

    await runCommand('varro.chat.focusInput');

    expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
      'workbench.view.extension.varro'
    );
    expect(sidebar.requestInputFocus).toHaveBeenCalledOnce();
  });

  it('lets the provider reveal the chat for dictation and logs a failure', async () => {
    const { sidebar } = register();

    await runCommand('varro.chat.toggleDictation');
    expect(sidebar.toggleDictation).toHaveBeenCalledOnce();
    expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
      'workbench.view.extension.varro'
    );

    vscodeMock.commands.executeCommand.mockRejectedValueOnce(new Error('no such view'));
    await expect(runCommand('varro.chat.toggleDictation')).resolves.toBeUndefined();
  });

  it('reveals the primary container for every direct navigation path in fork hosts', async () => {
    const primaryContainer = 'workbench.view.extension.varro-primary';
    register('/repo', {}, primaryContainer);

    for (const command of [
      'varro.chat.focusInput',
      'varro.chat.statusBarClick',
      'varro.chat.newSession',
      'varro.chat.searchSessions',
      'varro.chat.abort',
      'varro.chat.previousSession',
      'varro.chat.nextSession',
    ]) {
      await runCommand(command);
    }

    const revealCalls = vscodeMock.commands.executeCommand.mock.calls.filter(([command]) =>
      String(command).startsWith('workbench.view.extension.varro')
    );
    expect(revealCalls).toHaveLength(7);
    expect(revealCalls.every(([command]) => command === primaryContainer)).toBe(true);
  });

  it('reveals the primary container for project and context paths in fork hosts', async () => {
    const primaryContainer = 'workbench.view.extension.varro-primary';
    const { contextProvider } = register('/repo', {}, primaryContainer);
    contextProvider.terminalSelection = { text: 'selected output', terminalName: 'Terminal 1' };
    contextProvider.captureTerminalSelection.mockResolvedValue({ ok: true });
    vscodeMock.window.activeTextEditor = editorWithSelection('/repo/a.ts', 0, 1) as never;

    await runCommand('varro.agents.initializeProject');
    await runCommand('varro.chat.addTerminalSelectionToContext');
    await runCommand('varro.chat.addSelectionToContext');
    await runCommand('varro.chat.addToContext', fileUri('/repo/a.ts'));

    const revealCalls = vscodeMock.commands.executeCommand.mock.calls.filter(([command]) =>
      String(command).startsWith('workbench.view.extension.varro')
    );
    expect(revealCalls).toHaveLength(4);
    expect(revealCalls.every(([command]) => command === primaryContainer)).toBe(true);
  });

  it('swallows a reveal failure so the command never surfaces an error', async () => {
    const { sidebar } = register();
    vscodeMock.commands.executeCommand.mockRejectedValueOnce(new Error('no such view'));

    await expect(runCommand('varro.chat.focusInput')).resolves.toBeUndefined();

    expect(sidebar.requestInputFocus).not.toHaveBeenCalled();
    expect(vscodeMock.window.showErrorMessage).not.toHaveBeenCalled();
  });

  it('opens attention sessions from the status bar when something needs attention', async () => {
    const { sidebar } = register();
    sidebar.getStatusBarClickAction.mockReturnValue('attention');

    await runCommand('varro.chat.statusBarClick');

    expect(sidebar.openAttentionSessions).toHaveBeenCalledOnce();
    expect(sidebar.requestInputFocus).not.toHaveBeenCalled();
  });

  it('opens sibling workspace sessions from the workspace event status item', async () => {
    const { sidebar } = register();
    sidebar.getStatusBarClickAction.mockReturnValue('sibling');

    await runCommand('varro.chat.statusBarClick');

    expect(sidebar.openSiblingWorkspaceSessions).toHaveBeenCalledOnce();
    expect(sidebar.requestInputFocus).not.toHaveBeenCalled();
  });

  it('focuses the composer from the status bar when nothing needs attention', async () => {
    const { sidebar } = register();

    await runCommand('varro.chat.statusBarClick');

    expect(sidebar.openAttentionSessions).not.toHaveBeenCalled();
    expect(sidebar.requestInputFocus).toHaveBeenCalledOnce();
  });

  it('reveals the view before opening session search', async () => {
    const { sidebar } = register();

    await runCommand('varro.chat.searchSessions');

    expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
      'workbench.view.extension.varro'
    );
    expect(sidebar.searchSessions).toHaveBeenCalledOnce();
  });

  it('opens the same Varro settings search as the settings slash command', async () => {
    register();

    await runCommand('varro.chat.openSettings');

    expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
      'workbench.action.openSettings',
      'Varro >'
    );
  });

  it('shows inline file changes in the user setting by default', async () => {
    register();

    await runCommand('varro.chat.showFileDiffs');

    expect(configUpdateMock).toHaveBeenCalledWith('chat.showFileDiffs', true, 1);
  });

  it('hides inline file changes in an existing workspace override', async () => {
    configInspectMock.mockReturnValue({ workspaceValue: true });
    register();

    await runCommand('varro.chat.hideFileDiffs');

    expect(configUpdateMock).toHaveBeenCalledWith('chat.showFileDiffs', false, 2);
  });

  it('opens the same usage report as the stats slash command', async () => {
    const { sidebar } = register();

    await runCommand('varro.chat.openStats');

    expect(sidebar.generateUsageReport).toHaveBeenCalledOnce();
  });

  it('opens skill settings in the revealed view', async () => {
    const { sidebar } = register();

    await runCommand('varro.chat.openSkillSettings');

    expect(sidebar.openSkillSettings).toHaveBeenCalledOnce();
    expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
      'workbench.view.extension.varro'
    );
  });

  it('opens MCP settings in the revealed view', async () => {
    const { sidebar } = register();

    await runCommand('varro.chat.openMcpSettings');

    expect(sidebar.openMcpSettings).toHaveBeenCalledOnce();
    expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
      'workbench.view.extension.varro'
    );
  });

  it('runs the global session cleanup command', async () => {
    const { sidebar } = register();
    await runCommand('varro.chat.deleteOldSessions');
    expect(sidebar.deleteOldSessions).toHaveBeenCalledOnce();
    expect(invalidateAboutDatabaseMock).toHaveBeenCalledOnce();
  });

  it('invalidates database details even if cleanup stops after a partial run', async () => {
    const { sidebar } = register();
    sidebar.deleteOldSessions.mockRejectedValueOnce(new Error('Cleanup stopped'));
    await expect(runCommand('varro.chat.deleteOldSessions')).rejects.toThrow('Cleanup stopped');
    expect(invalidateAboutDatabaseMock).toHaveBeenCalledOnce();
  });

  it('exports all-time usage as CSV through the report service', async () => {
    const { sidebar } = register();
    await runCommand('varro.chat.exportUsageCsv');
    expect(sidebar.exportUsageCsv).toHaveBeenCalledOnce();
  });

  it('contains a CSV export rejection after the service displays its error', async () => {
    const { sidebar } = register();
    sidebar.exportUsageCsv.mockRejectedValueOnce(new Error('Export failed'));
    await expect(runCommand('varro.chat.exportUsageCsv')).resolves.toBeUndefined();
    expect(loggerMock.warn).toHaveBeenCalledWith('Usage CSV export failed: Export failed');
  });

  it('contains a usage-report rejection after the service displays its error', async () => {
    const { sidebar } = register();
    sidebar.generateUsageReport.mockRejectedValueOnce(new Error('API report limit exceeded'));
    await expect(runCommand('varro.chat.openStats')).resolves.toBeUndefined();
    expect(loggerMock.warn).toHaveBeenCalledWith('Usage report failed: API report limit exceeded');
  });

  it('opens the Varro GitHub repository', async () => {
    register();

    await runCommand('varro.openGitHub');

    expect(vscodeMock.Uri.parse).toHaveBeenCalledWith('https://github.com/koltyakov/varro');
    expect(vscodeMock.env.openExternal).toHaveBeenCalledWith({
      value: 'https://github.com/koltyakov/varro',
    });
  });

  it.each(['http://localhost:3000', 'http://example.com/docs?q=one&two=2', 'https://example.com'])(
    'copies the context-menu link %s without opening it',
    async (url) => {
      register();

      await runCommand('varro.chat.copyLink', {
        webviewSection: 'varroExternalLink',
        varroLinkUrl: url,
      });

      expect(vscodeMock.env.clipboard.writeText).toHaveBeenCalledWith(url);
      expect(vscodeMock.env.openExternal).not.toHaveBeenCalled();
    }
  );

  it.each([
    'Project folder',
    'Permission request states',
    'protocol.ts (line 12-15)',
    'https://example.com/docs?q=one&next=two#section',
  ])('copies the whole link text %s independently of the selected word', async (text) => {
    register();
    await runCommand('varro.chat.copyLinkText', { varroLinkText: text });
    expect(vscodeMock.env.clipboard.writeText).toHaveBeenCalledExactlyOnceWith(text);
    expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalled();
    expect(vscodeMock.env.openExternal).not.toHaveBeenCalled();
  });

  it('copies the whole quote text from a blockquote context', async () => {
    register();
    const text = 'A few additions.\n\n- Is CORS set up?';
    await runCommand('varro.chat.copyQuote', { varroQuoteText: text });
    expect(vscodeMock.env.clipboard.writeText).toHaveBeenCalledExactlyOnceWith(text);
  });

  it.each([undefined, null, {}, { varroQuoteText: 42 }, { varroQuoteText: '' }])(
    'rejects malformed copy-quote context %j',
    async (context) => {
      register();
      await expect(runCommand('varro.chat.copyQuote', context)).rejects.toThrow(
        'No valid quote text was provided'
      );
      expect(vscodeMock.env.clipboard.writeText).not.toHaveBeenCalled();
    }
  );

  it.each([undefined, null, {}, { varroLinkText: 42 }, { varroLinkText: '' }])(
    'rejects malformed copy-text context %j',
    async (context) => {
      register();
      await expect(runCommand('varro.chat.copyLinkText', context)).rejects.toThrow(
        'No valid link text was provided'
      );
      expect(vscodeMock.env.clipboard.writeText).not.toHaveBeenCalled();
    }
  );

  it.each([undefined, null, {}, { varroLinkUrl: 42 }, { varroLinkUrl: 'javascript:alert(1)' }])(
    'rejects malformed copy-link context %j',
    async (context) => {
      register();

      await expect(runCommand('varro.chat.copyLink', context)).rejects.toThrow(
        'No valid external link was provided'
      );
      expect(vscodeMock.env.clipboard.writeText).not.toHaveBeenCalled();
    }
  );

  it('does not open session search when the view cannot be revealed', async () => {
    const { sidebar } = register();
    vscodeMock.commands.executeCommand.mockRejectedValueOnce(new Error('no such view'));

    await runCommand('varro.chat.searchSessions');

    expect(sidebar.searchSessions).not.toHaveBeenCalled();
  });

  it.each([
    '/repo/src/shared/protocol.ts',
    '/repo/src',
    '/repo/folder with spaces/file.ts',
    'C:/repo/src/App.tsx',
  ])('copies the full context-menu file path %s without opening it', async (path) => {
    register();

    await runCommand('varro.chat.copyPath', {
      webviewSection: 'varroFileLink',
      varroFilePath: path,
    });

    expect(vscodeMock.env.clipboard.writeText).toHaveBeenCalledExactlyOnceWith(path);
    expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalled();
    expect(vscodeMock.env.openExternal).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    null,
    {},
    { varroFilePath: 42 },
    { varroFilePath: '' },
    { varroFilePath: ' ' },
  ])('rejects malformed copy-path context %j', async (fileContext) => {
    register();

    await expect(runCommand('varro.chat.copyPath', fileContext)).rejects.toThrow(
      'No valid file path was provided'
    );
    expect(vscodeMock.env.clipboard.writeText).not.toHaveBeenCalled();
  });

  it('forwards new-session and abort to the webview as commands', async () => {
    const { sidebar } = register();

    await runCommand('varro.chat.newSession');
    await runCommand('varro.chat.abort');

    expect(sidebar.postCommand).toHaveBeenNthCalledWith(1, 'new-session');
    expect(sidebar.postCommand).toHaveBeenNthCalledWith(2, 'abort');
  });

  it('opens a new editor chat from the editor-title action', async () => {
    const { sidebar } = register();

    await runCommand('varro.chat.newEditor');

    expect(sidebar.openNewEditor).toHaveBeenCalledOnce();
  });

  it('opens a new terminal from the editor-title action', async () => {
    const { sidebar } = register();

    await runCommand('varro.chat.newTerminalEditor');

    expect(sidebar.openNewTerminalEditor).toHaveBeenCalledOnce();
  });

  it('opens a compact chat window from the command palette', async () => {
    const { sidebar } = register();
    await runCommand('varro.chat.newWindow');
    expect(sidebar.openNewWindow).toHaveBeenCalledOnce();
  });

  it('switches sessions in both directions', async () => {
    const { sidebar } = register();

    await runCommand('varro.chat.previousSession');
    await runCommand('varro.chat.nextSession');

    expect(sidebar.switchSession).toHaveBeenNthCalledWith(1, 'previous');
    expect(sidebar.switchSession).toHaveBeenNthCalledWith(2, 'next');
  });

  it.each([
    'varro.chat.previousSession',
    'varro.chat.nextSession',
    'varro.chat.navigateBack',
    'varro.chat.navigateForward',
  ])('focuses the composer after %s has revealed the view', async (command) => {
    const { sidebar } = register();
    const order: string[] = [];
    sidebar.switchSession.mockImplementation(() => order.push('switch'));
    sidebar.navigateHistory.mockImplementation(() => order.push('switch'));
    sidebar.requestInputFocus.mockImplementation(() => order.push('focus'));
    vscodeMock.commands.executeCommand.mockImplementationOnce(async () => {
      await Promise.resolve();
      order.push('revealed');
    });

    await runCommand(command);

    expect(order).toEqual(['switch', 'revealed', 'focus']);
  });

  it('navigates session history in both directions', async () => {
    const { sidebar } = register();

    await runCommand('varro.chat.navigateBack');
    await runCommand('varro.chat.navigateForward');

    expect(sidebar.navigateHistory).toHaveBeenNthCalledWith(1, 'back');
    expect(sidebar.navigateHistory).toHaveBeenNthCalledWith(2, 'forward');
  });

  it('opens the source control view', async () => {
    register();

    await runCommand('varro.openSourceControl');

    expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith('workbench.view.scm');
  });

  it('forwards the selected source control to commit-message generation', async () => {
    const { sidebar } = register();
    const sourceControl = { id: 'git', rootUri: fileUri('/repo') };

    await runCommand('varro.generateCommitMessage', sourceControl);

    expect(sidebar.generateCommitMessage).toHaveBeenCalledWith(sourceControl);
  });

  it('forwards the selected source control to commit-message cancellation', async () => {
    const { sidebar } = register();
    const sourceControl = { id: 'git', rootUri: fileUri('/repo') };
    await runCommand('varro.cancelCommitMessage', sourceControl);
    expect(sidebar.cancelCommitMessage).toHaveBeenCalledWith(sourceControl);
  });

  it.each([
    [
      'varro.chat.explainSelection',
      'Explain the selected code clearly, including its purpose, control flow, important assumptions, and any non-obvious behavior.',
    ],
    [
      'varro.chat.reviewSelection',
      'Review the selected code for correctness, regressions, security, maintainability, and missing tests. Lead with concrete findings ordered by severity.',
    ],
    [
      'varro.chat.improveSelection',
      'Improve the selected code. Preserve its intended behavior unless a change is needed to fix a concrete problem, and verify the result.',
    ],
  ])('starts a focused session for %s', async (command, prompt) => {
    const { sidebar } = register();
    vscodeMock.workspace.workspaceFolders = undefined;
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(undefined);
    vscodeMock.window.activeTextEditor = editorWithSelection('/repo/a.ts', 2, 4) as never;

    await runCommand(command);

    expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
      'workbench.view.extension.varro'
    );
    expect(sidebar.postCommand).toHaveBeenCalledWith('new-session', { prefill: prompt });
    expect(sidebar.postDroppedFiles).toHaveBeenCalledWith([
      {
        path: '/repo/a.ts',
        relativePath: 'a.ts',
        type: 'file',
        lineRanges: [{ startLine: 3, endLine: 5 }],
      },
    ]);
    expect(sidebar.requestInputFocus).toHaveBeenCalledOnce();
  });

  it('warns instead of opening a selection action without a saved selection', async () => {
    const { sidebar } = register();
    vscodeMock.window.activeTextEditor = undefined;

    await runCommand('varro.chat.explainSelection');

    expect(vscodeMock.window.showWarningMessage).toHaveBeenCalledWith(
      'Varro: Select text in a saved workspace file first.'
    );
    expect(sidebar.postCommand).not.toHaveBeenCalled();
  });
});

describe('context reveal completion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vscodeMock.window.activeTextEditor = undefined;
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 1 });
  });

  it.each(['terminal', 'selection', 'explorer'] as const)(
    'awaits the %s reveal before completing the command',
    async (source) => {
      let finishReveal!: () => void;
      const revealSidebar = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishReveal = resolve;
          })
      );
      const { contextProvider } = register('/repo', {}, revealSidebar);
      let command = 'varro.chat.addTerminalSelectionToContext';
      let args: unknown[] = [];
      if (source === 'terminal') {
        contextProvider.terminalSelection = {
          text: 'selected output',
          terminalName: 'Terminal 1',
        };
        contextProvider.captureTerminalSelection.mockResolvedValue({ ok: true });
      } else if (source === 'selection') {
        command = 'varro.chat.addSelectionToContext';
        vscodeMock.window.activeTextEditor = editorWithSelection('/repo/a.ts', 0, 1) as never;
      } else {
        command = 'varro.chat.addToContext';
        args = [fileUri('/repo/a.ts')];
      }
      let settled = false;

      const operation = runCommand(command, ...args).then(() => {
        settled = true;
      });
      await waitFor(() => expect(revealSidebar).toHaveBeenCalledOnce());

      expect(settled).toBe(false);
      finishReveal();
      await operation;
      expect(settled).toBe(true);
    }
  );
});

describe('varro.server.restart', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refreshes providers after a successful restart', async () => {
    const { sidebar } = register('/repo', {
      restart: vi.fn().mockResolvedValue('http://127.0.0.1:4096'),
      status: { state: 'running' },
    });

    await runCommand('varro.server.restart');

    expect(sidebar.post).toHaveBeenCalledWith({ type: 'providers/refresh' });
  });

  it('opens the sidebar with blocker details when active sessions prevent restart', async () => {
    const blockers = {
      totalSessionCount: 2,
      directories: [{ directory: '/repo', sessionCount: 2 }],
    };
    const { sidebar } = register(
      '/repo',
      {
        restart: vi.fn().mockRejectedValue(new RestartBlockedError(blockers)),
        status: { state: 'running' },
      },
      'workbench.view.extension.varro-primary'
    );

    await runCommand('varro.server.restart');

    expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
      'workbench.view.extension.varro-primary'
    );
    expect(sidebar.post).toHaveBeenCalledWith({
      type: 'server/restart-blocked',
      payload: blockers,
    });
    expect(errorHubMock.report).not.toHaveBeenCalled();
    expect(vscodeMock.window.showErrorMessage).not.toHaveBeenCalled();
  });

  it('passes the force option to the server', async () => {
    const restart = vi.fn().mockResolvedValue('http://127.0.0.1:4096');
    register('/repo', { restart, status: { state: 'running' } });

    await runCommand('varro.server.restart', { force: true });

    expect(restart).toHaveBeenCalledWith({ force: true });
  });

  it('reports a restart failure through the error hub when the server is not already errored', async () => {
    const { sidebar } = register('/repo', {
      restart: vi.fn().mockRejectedValue(new Error('port busy')),
      status: { state: 'running' },
    });

    await runCommand('varro.server.restart');

    expect(errorHubMock.report).toHaveBeenCalledWith({
      code: 'server-start',
      message: 'Failed to restart server: port busy',
      actions: [{ title: 'Show Output', run: expect.any(Function) }],
    });
    expect(sidebar.post).not.toHaveBeenCalled();
  });

  it('reports an explicit restart failure even when startup already reported an error', async () => {
    register('/repo', {
      restart: vi.fn().mockRejectedValue(new Error('port busy')),
      status: { state: 'error' },
    });

    await runCommand('varro.server.restart');

    expect(errorHubMock.report).toHaveBeenCalledExactlyOnceWith({
      code: 'server-start',
      message: 'Failed to restart server: port busy',
      actions: [{ title: 'Show Output', run: expect.any(Function) }],
    });
    const [report] = errorHubMock.report.mock.calls[0]!;
    await report.actions![0]!.run();
    expect(loggerMock.show).toHaveBeenCalledOnce();
  });
});

describe('varro.server.forgetTrustedServers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('clears trusted servers through the server instance', async () => {
    const forgetTrustedServers = vi.fn().mockResolvedValue(undefined);
    register('/repo', { forgetTrustedServers });

    await runCommand('varro.server.forgetTrustedServers');

    expect(forgetTrustedServers).toHaveBeenCalledOnce();
    expect(vscodeMock.window.showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining('ask again')
    );
    expect(errorHubMock.report).not.toHaveBeenCalled();
  });

  it('reports a failure to clear trusted servers', async () => {
    register('/repo', {
      forgetTrustedServers: vi.fn().mockRejectedValue(new Error('workspace state unavailable')),
    });

    await runCommand('varro.server.forgetTrustedServers');

    expect(errorHubMock.report).toHaveBeenCalledWith({
      code: 'server-start',
      message: 'Failed to forget trusted servers: workspace state unavailable',
      actions: [{ title: 'Show Output', run: expect.any(Function) }],
    });
    expect(vscodeMock.window.showInformationMessage).not.toHaveBeenCalled();
  });
});

describe('varro.showOutput', () => {
  it('shows the extension output channel', async () => {
    vi.clearAllMocks();
    register();

    await runCommand('varro.showOutput');

    expect(loggerMock.show).toHaveBeenCalledOnce();
  });
});

describe('varro.about', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('surfaces a failure to read server info', async () => {
    register('/repo', {
      readServerInfo: vi.fn().mockRejectedValue(new Error('server unreachable')),
    });

    await runCommand('varro.about');

    expect(vscodeMock.window.showErrorMessage).toHaveBeenCalledWith(
      'Failed to open Varro about: server unreachable'
    );
    expect(vscodeMock.window.showTextDocument).not.toHaveBeenCalled();
  });
});

function editorWithSelection(
  fsPath: string,
  startLine: number,
  endLine: number,
  overrides: { isUntitled?: boolean; scheme?: string; isEmpty?: boolean } = {}
) {
  return {
    document: {
      uri: { fsPath, scheme: overrides.scheme ?? 'file' },
      isUntitled: overrides.isUntitled ?? false,
    },
    selection: {
      isEmpty: overrides.isEmpty ?? false,
      start: { line: startLine },
      end: { line: endLine },
    },
  };
}

describe('varro.chat.addSelectionToContext', () => {
  const FILE = 1;
  const DIRECTORY = 2;

  beforeEach(() => {
    vi.clearAllMocks();
    vscodeMock.window.activeTextEditor = undefined;
    vscodeMock.workspace.workspaceFolders = undefined;
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: FILE });
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(undefined);
  });

  it.each([0, 1])('respects the exclusive selection end at character %i', async (character) => {
    const { sidebar } = register();
    const editor = editorWithSelection('/repo/a.ts', 2, 4);
    vscodeMock.window.activeTextEditor = {
      ...editor,
      selection: { ...editor.selection, end: { line: 4, character } },
    } as never;

    await runCommand('varro.chat.addSelectionToContext');

    expect(sidebar.postDroppedFiles).toHaveBeenCalledWith([
      expect.objectContaining({
        lineRanges: [{ startLine: 3, endLine: character === 0 ? 4 : 5 }],
      }),
    ]);
  });

  it('posts the selected range as a one-based line range', async () => {
    const { sidebar } = register();
    vscodeMock.window.activeTextEditor = editorWithSelection('/repo/a.ts', 11, 19) as never;

    await runCommand('varro.chat.addSelectionToContext');

    expect(sidebar.postDroppedFiles).toHaveBeenCalledWith([
      expect.objectContaining({
        path: '/repo/a.ts',
        relativePath: 'a.ts',
        type: 'file',
        lineRanges: [{ startLine: 12, endLine: 20 }],
      }),
    ]);
    expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
      'workbench.view.extension.varro'
    );
  });

  it('does nothing without an active editor', async () => {
    const { sidebar } = register();

    await runCommand('varro.chat.addSelectionToContext');

    expect(sidebar.postDroppedFiles).not.toHaveBeenCalled();
    expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalled();
  });

  it('does nothing when the selection is empty', async () => {
    const { sidebar } = register();
    vscodeMock.window.activeTextEditor = editorWithSelection('/repo/a.ts', 1, 1, {
      isEmpty: true,
    }) as never;

    await runCommand('varro.chat.addSelectionToContext');

    expect(sidebar.postDroppedFiles).not.toHaveBeenCalled();
  });

  it('ignores an untitled document that has no file on disk', async () => {
    const { sidebar } = register();
    vscodeMock.window.activeTextEditor = editorWithSelection('/untitled-1', 0, 2, {
      isUntitled: true,
    }) as never;

    await runCommand('varro.chat.addSelectionToContext');

    expect(sidebar.postDroppedFiles).not.toHaveBeenCalled();
  });

  it('ignores a document served over the untitled scheme', async () => {
    const { sidebar } = register();
    vscodeMock.window.activeTextEditor = editorWithSelection('/untitled-1', 0, 2, {
      scheme: 'untitled',
    }) as never;

    await runCommand('varro.chat.addSelectionToContext');

    expect(sidebar.postDroppedFiles).not.toHaveBeenCalled();
  });

  it('ignores a selection whose target stats as a directory', async () => {
    const { sidebar } = register();
    vscodeMock.window.activeTextEditor = editorWithSelection('/repo/src', 0, 2) as never;
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: DIRECTORY });

    await runCommand('varro.chat.addSelectionToContext');

    expect(sidebar.postDroppedFiles).not.toHaveBeenCalled();
  });

  it('ignores a selection whose target cannot be stat-ed', async () => {
    const { sidebar } = register();
    vscodeMock.window.activeTextEditor = editorWithSelection('/repo/a.ts', 0, 2) as never;
    vscodeMock.workspace.fs.stat.mockRejectedValue(new Error('ENOENT'));

    await runCommand('varro.chat.addSelectionToContext');

    expect(sidebar.postDroppedFiles).not.toHaveBeenCalled();
  });

  it('prefixes the folder name in a multi-root workspace', async () => {
    const { sidebar } = register();
    vscodeMock.window.activeTextEditor = editorWithSelection('/repo/a.ts', 0, 0) as never;
    vscodeMock.workspace.workspaceFolders = [{ name: 'repo' }, { name: 'other' }];
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue({ name: 'repo' } as never);

    await runCommand('varro.chat.addSelectionToContext');

    expect(sidebar.postDroppedFiles).toHaveBeenCalledWith([
      expect.objectContaining({ relativePath: 'repo/a.ts' }),
    ]);
  });
});
