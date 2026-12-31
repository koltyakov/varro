/* oxlint-disable anti-slop/no-module-mocking, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- These activation tests intentionally verify module wiring with minimal extension-host fixtures. */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import packageJson from '../../package.json';

const scratchMock = vi.hoisted(() => ({
  prepare: vi.fn(() => Promise.resolve()),
  folders: undefined as { uri: { fsPath: string } }[] | undefined,
}));
const promptTracePreference = vi.hoisted(() => ({ enabled: false }));
type ServerCommandSetting = { globalValue?: string; workspaceValue?: string };
/** The part of `vscode.env` activation reads; `remoteName` is set only for remote windows. */
type ExtensionHostEnv = { appName: string; uriScheme: string; remoteName?: string };
const serverCommandSetting = vi.hoisted<ServerCommandSetting>(() => ({}));
/** User-level values of other settings, such as released keys the startup migration moves. */
const otherSettings = vi.hoisted(() => new Map<string, string>());
/** Records user-settings writes and applies them to the fixtures. */
const configUpdateMock = vi.hoisted(() =>
  vi.fn(async (key: string, value: string | undefined, _target: number) => {
    if (key === 'server.command') {
      if (value === undefined) delete serverCommandSetting.globalValue;
      else serverCommandSetting.globalValue = value;
    } else if (value === undefined) otherSettings.delete(key);
    else otherSettings.set(key, value);
  })
);
vi.mock('./varro-state-paths', async (importOriginal) => ({
  ...(await importOriginal()),
  prepareVarroScratchDirectory: scratchMock.prepare,
}));

const { disposeProcessInspectionMock, prepareProcessInspectionMock } = vi.hoisted(() => ({
  disposeProcessInspectionMock: vi.fn(),
  prepareProcessInspectionMock: vi.fn(),
}));
vi.mock('./process-inspection', () => ({
  disposeProcessInspection: disposeProcessInspectionMock,
  prepareProcessInspection: prepareProcessInspectionMock,
}));

type ConfigChangeEvent = { affectsConfiguration: (key: string) => boolean };
type ConfigChangeListener = (event: ConfigChangeEvent) => void;

const {
  envMock,
  executeCommandMock,
  getCommandsMock,
  getMock,
  onDidChangeConfigurationMock,
  registerWebviewPanelSerializerMock,
  registerWebviewViewProviderMock,
  showInformationMessageMock,
  sweepStaleInjectedConfigDirectoriesMock,
} = vi.hoisted(() => ({
  envMock: { appName: 'Visual Studio Code', uriScheme: 'vscode' } as ExtensionHostEnv,
  executeCommandMock: vi.fn((_command: string, ..._args: unknown[]) => Promise.resolve()),
  getCommandsMock: vi.fn(() => Promise.resolve([] as string[])),
  // Activation tests install `readDefaultConfig` before each case.
  getMock: vi.fn((_key: string, fallback?: unknown) => fallback),
  onDidChangeConfigurationMock: vi.fn((_listener: ConfigChangeListener) => ({ dispose: vi.fn() })),
  registerWebviewPanelSerializerMock: vi.fn(() => ({ dispose: vi.fn() })),
  registerWebviewViewProviderMock: vi.fn(() => ({ dispose: vi.fn() })),
  showInformationMessageMock: vi.fn(() => Promise.resolve('Reload Window')),
  sweepStaleInjectedConfigDirectoriesMock: vi.fn(() => Promise.resolve()),
}));

const {
  contextProviderMock,
  contextChangeCallback,
  latestContextProviderInstance,
  latestServerInstance,
  latestSidebarProviderInstance,
  loggerMock,
  openCodeServerMock,
  registerCommandsMock,
  sidebarProviderMock,
} = vi.hoisted(() => ({
  contextProviderMock: vi.fn(),
  contextChangeCallback: {
    current: null as
      | null
      | ((context: {
          workspacePath: string | null;
          workspaceFolders?: { name: string; path: string }[];
          activeFile: null;
          selection: null;
          diagnostics: never[];
        }) => void),
  },
  latestContextProviderInstance: { current: null as null | { dispose: ReturnType<typeof vi.fn> } },
  latestServerInstance: {
    current: null as null | {
      disconnect: ReturnType<typeof vi.fn>;
      rescopeEventStream: ReturnType<typeof vi.fn>;
      updateLaunchSettings: ReturnType<typeof vi.fn>;
    },
  },
  latestSidebarProviderInstance: {
    current: null as null | {
      dispose: ReturnType<typeof vi.fn>;
      post: ReturnType<typeof vi.fn>;
      startProviderFileObservation: ReturnType<typeof vi.fn>;
      view: { visible: boolean };
    },
  },
  loggerMock: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    dispose: vi.fn(),
  },
  openCodeServerMock: vi.fn(),
  registerCommandsMock: vi.fn(),
  sidebarProviderMock: vi.fn(),
}));

vi.mock('vscode', () => ({
  version: '1.110.0',
  env: envMock,
  ConfigurationTarget: { Global: 1 },
  workspace: {
    get workspaceFolders() {
      return scratchMock.folders;
    },
    getConfiguration: vi.fn(() => ({
      get: getMock,
      update: configUpdateMock,
      inspect: (key: string) =>
        key === 'server.command'
          ? { ...serverCommandSetting }
          : {
              globalValue:
                key === 'promptTracing.enabled'
                  ? promptTracePreference.enabled
                  : otherSettings.get(key),
            },
    })),
    onDidChangeConfiguration: onDidChangeConfigurationMock,
  },
  window: {
    registerWebviewPanelSerializer: registerWebviewPanelSerializerMock,
    registerWebviewViewProvider: registerWebviewViewProviderMock,
    showInformationMessage: showInformationMessageMock,
  },
  commands: {
    executeCommand: executeCommandMock,
    getCommands: getCommandsMock,
  },
}));

vi.mock('./server', () => ({
  OpenCodeServer: class {
    updateLaunchSettings = vi.fn();
    disconnect = vi.fn(() => Promise.resolve());
    rescopeEventStream = vi.fn(() => Promise.resolve({ state: 'inactive', directory: undefined }));
    setBackgroundJudgeModelResolver = vi.fn();
    readInstalledCliVersion = vi.fn(() => Promise.resolve(null));
    on = vi.fn();
    off = vi.fn();
    status = { state: 'stopped' };
    url = 'http://127.0.0.1:4096';
    connectedProcessId = null;
    isAttachOnly = false;

    constructor(...args: unknown[]) {
      latestServerInstance.current = {
        updateLaunchSettings: this.updateLaunchSettings,
        disconnect: this.disconnect,
        rescopeEventStream: this.rescopeEventStream,
      };
      openCodeServerMock(...args);
    }
  },
}));
vi.mock('./open-code-process', async (importOriginal) => ({
  ...(await importOriginal()),
  sweepStaleInjectedConfigDirectories: sweepStaleInjectedConfigDirectoriesMock,
}));
vi.mock('./sidebar-provider', () => ({
  SidebarProvider: class {
    static viewType = 'varro.chat';
    static editorViewType = 'varro.editor';
    dispose = vi.fn(() => Promise.resolve());
    post = vi.fn();
    startProviderFileObservation = vi.fn();
    view = { visible: true };

    constructor(...args: unknown[]) {
      latestSidebarProviderInstance.current = {
        dispose: this.dispose,
        post: this.post,
        startProviderFileObservation: this.startProviderFileObservation,
        view: this.view,
      };
      sidebarProviderMock(...args);
    }
  },
}));
vi.mock('./context-provider', () => ({
  ContextProvider: class {
    dispose = vi.fn(() => Promise.resolve());

    constructor(...args: unknown[]) {
      latestContextProviderInstance.current = {
        dispose: this.dispose,
      };
      contextChangeCallback.current = args[0] as typeof contextChangeCallback.current;
      contextProviderMock(...args);
    }
  },
}));
vi.mock('./commands', () => ({ registerCommands: registerCommandsMock }));
vi.mock('./logger', () => ({ logger: loggerMock }));

/** Every contributed setting by full key, across the grouped configuration categories. */
function configurationProperties(): Record<string, Record<string, unknown>> {
  return Object.assign(
    {},
    ...packageJson.contributes.configuration.map((group) => group.properties)
  );
}

function readDefaultConfig(key: string, fallback?: unknown) {
  switch (key) {
    case 'server.port':
      return 4096;
    case 'server.autoStart':
      return true;
    case 'server.command':
      return '';
    case 'debug.simulateMissingCli':
    case 'debug.simulateNoProviders':
      return false;
    default:
      return fallback;
  }
}

const primarySidebarHosts: [string, string][] = [
  ['Cursor', 'cursor'],
  ['Windsurf', 'windsurf'],
  ['Devin', 'devin'],
  ['Trae', 'trae'],
  ['Trae CN', 'trae-cn'],
  ['TraeCN', 'traecn'],
  ['Cursor Insiders', 'cursor-insiders'],
  ['Unbranded Editor', 'windsurf-next'],
];

type ViewContributions = {
  viewsContainers: Record<string, { id: string }[]>;
  views: Record<string, { id: string }[]>;
};

// Model the editor registration contract, not a successful move command: Cursor rejects
// Secondary, container registration is first-wins, and saved view moves override defaults.
// See ViewsExtensionHandler.addCustomViewContainers/addViews and
// ViewDescriptorService.regroupViews in the editor's workbench sources.
function registerChatContribution(
  contributions: ViewContributions,
  acceptsSecondary: boolean,
  savedViewContainer?: string,
  savedContainerLocations: Record<string, string> = {}
) {
  const containerLocations = new Map<string, string>([['workbench.view.explorer', 'activitybar']]);
  for (const [location, containers] of Object.entries(contributions.viewsContainers)) {
    if (location === 'secondarySidebar' && !acceptsSecondary) continue;
    for (const { id } of containers) {
      const containerId = `workbench.view.extension.${id}`;
      if (!containerLocations.has(containerId)) containerLocations.set(containerId, location);
    }
  }
  for (const [container, location] of Object.entries(savedContainerLocations)) {
    containerLocations.set(container, location);
  }
  for (const [container, views] of Object.entries(contributions.views)) {
    if (!views.some(({ id }) => id === 'varro.chat')) continue;
    const declaredContainer = `workbench.view.extension.${container}`;
    const defaultContainer = containerLocations.has(declaredContainer)
      ? declaredContainer
      : 'workbench.view.explorer';
    const currentContainer = savedViewContainer ?? defaultContainer;
    return {
      defaultContainer,
      currentContainer,
      location: containerLocations.get(currentContainer),
    };
  }
  throw new Error('The manifest does not declare varro.chat');
}

/** The awaited step settles within a few ticks, so poll tightly instead of idling for 50 ms. */
function waitFor(check: () => void | Promise<void>) {
  return vi.waitFor(check, { interval: 1 });
}

describe('view registration in restricted forks', () => {
  it('repairs a rejected-container Explorer default before activation, without migration markers', () => {
    const rejectedContributions = {
      ...packageJson.contributes,
      viewsContainers: {
        ...packageJson.contributes.viewsContainers,
        activitybar: packageJson.contributes.viewsContainers.activitybar.filter(
          ({ id }) => id !== 'varro'
        ),
      },
    };
    expect(registerChatContribution(rejectedContributions, false)).toEqual({
      defaultContainer: 'workbench.view.explorer',
      currentContainer: 'workbench.view.explorer',
      location: 'activitybar',
    });
    expect(registerChatContribution(packageJson.contributes, false)).toEqual({
      defaultContainer: 'workbench.view.extension.varro',
      currentContainer: 'workbench.view.extension.varro',
      location: 'activitybar',
    });
  });

  it('keeps native Secondary registration when the host accepts it', () => {
    expect(registerChatContribution(packageJson.contributes, true)).toEqual({
      defaultContainer: 'workbench.view.extension.varro',
      currentContainer: 'workbench.view.extension.varro',
      location: 'secondarySidebar',
    });
  });

  it.each([
    ['workbench.view.explorer', 'activitybar'],
    ['workbench.view.extension.varro-primary', 'activitybar'],
    ['workbench.views.service.panel.saved-varro', 'panel'],
    ['workbench.views.service.sidebar.saved-varro', 'activitybar'],
    ['workbench.view.extension.other-extension', 'activitybar'],
  ])('preserves an intentional saved placement in %s', (container, location) => {
    expect(
      registerChatContribution(packageJson.contributes, false, container, { [container]: location })
    ).toEqual({
      defaultContainer: 'workbench.view.extension.varro',
      currentContainer: container,
      location,
    });
  });

  it('preserves a user-relocated Varro container instead of resetting it to Primary', () => {
    expect(
      registerChatContribution(packageJson.contributes, false, undefined, {
        'workbench.view.extension.varro': 'panel',
      })
    ).toEqual({
      defaultContainer: 'workbench.view.extension.varro',
      currentContainer: 'workbench.view.extension.varro',
      location: 'panel',
    });
  });
});

/** A context update that moves the window to `workspacePath` with no editor state. */
function workspaceChange(workspacePath: string) {
  return { workspacePath, activeFile: null, selection: null, diagnostics: [] as never[] };
}

/** The view revealer activation hands to command registration. */
function registeredRevealer() {
  return registerCommandsMock.mock.calls[0]?.[4] as () => Promise<void>;
}

/** Commands executed for view placement, without context-key updates. */
function layoutCommands() {
  return executeCommandMock.mock.calls.filter(([command]) => command !== 'setContext');
}

function createGlobalState(read: (key: string) => boolean) {
  return { get: vi.fn(read), update: vi.fn(() => Promise.resolve()) };
}

function extensionContext(overrides: Record<string, unknown> = {}) {
  return {
    extensionUri: {},
    extension: { id: 'koltyakov.varro' },
    workspaceState: {},
    subscriptions: [],
    ...overrides,
  } as never;
}

describe('extension activation', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    prepareProcessInspectionMock.mockReset().mockResolvedValue(undefined);
    executeCommandMock.mockImplementation(() => Promise.resolve());
    getCommandsMock.mockReset().mockResolvedValue([]);
    latestContextProviderInstance.current = null;
    contextChangeCallback.current = null;
    latestServerInstance.current = null;
    latestSidebarProviderInstance.current = null;
    envMock.appName = 'Visual Studio Code';
    envMock.uriScheme = 'vscode';
    getMock.mockImplementation(readDefaultConfig);
    sweepStaleInjectedConfigDirectoriesMock.mockResolvedValue(undefined);
    scratchMock.folders = undefined;
    scratchMock.prepare.mockResolvedValue(undefined);
    promptTracePreference.enabled = false;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('binds live prompt-tracing preferences only for the active editor host', async () => {
    const { activate, deactivate } = await import('./extension');
    const { tracePrompt } = await import('./prompt-trace');
    const server = { request: vi.fn() };
    const input = {
      purpose: 'commit-message' as const,
      directory: '/repo',
      prompt: 'Write a commit',
    };
    promptTracePreference.enabled = true;
    expect(await tracePrompt(server, input)).toBe(input.prompt);
    await activate(extensionContext());
    expect(await tracePrompt(server, input)).toMatch(/^VARRO_TRACE_V1 /);
    promptTracePreference.enabled = false;
    expect(await tracePrompt(server, input)).toBe(input.prompt);
    promptTracePreference.enabled = true;
    await deactivate();
    expect(await tracePrompt(server, input)).toBe(input.prompt);
    expect(server.request).not.toHaveBeenCalled();
  });

  it('does not wait for native helper preparation before registering the server and views', async () => {
    prepareProcessInspectionMock.mockReturnValue(new Promise<void>(() => {}));
    const { activate } = await import('./extension');
    await activate(extensionContext());
    expect(prepareProcessInspectionMock).toHaveBeenCalledOnce();
    expect(openCodeServerMock).toHaveBeenCalledOnce();
    expect(registerWebviewViewProviderMock).toHaveBeenCalledOnce();
    expect(prepareProcessInspectionMock.mock.invocationCallOrder[0]).toBeLessThan(
      openCodeServerMock.mock.invocationCallOrder[0]!
    );
  });

  it('logs failed helper preparation while continuing activation', async () => {
    prepareProcessInspectionMock.mockRejectedValue(new Error('Preparation timed out'));
    const { activate } = await import('./extension');
    await activate(extensionContext());
    expect(loggerMock.warn).toHaveBeenCalledWith(
      'Could not prepare Windows process inspection: Preparation timed out'
    );
    expect(openCodeServerMock).toHaveBeenCalledOnce();
    expect(registerWebviewViewProviderMock).toHaveBeenCalledOnce();
  });

  it('passes secret storage into OpenCodeServer without reading compaction settings', async () => {
    const { activate } = await import('./extension');
    const secrets = { get: vi.fn(), store: vi.fn(), delete: vi.fn() };

    await activate(extensionContext({ secrets }));

    expect(openCodeServerMock).toHaveBeenCalledWith(
      4096,
      true,
      '',
      false,
      undefined,
      secrets,
      false,
      {}
    );
    expect(scratchMock.prepare).toHaveBeenCalledOnce();
    expect(getMock).not.toHaveBeenCalledWith('chat.autoCompact', expect.anything());
    expect(getMock).not.toHaveBeenCalledWith(
      'chat.autoCompactionReservedTokens',
      expect.anything()
    );
    expect(scratchMock.prepare.mock.invocationCallOrder[0]).toBeLessThan(
      openCodeServerMock.mock.invocationCallOrder[0]!
    );
  });

  it('passes global state and notification storage to the sidebar provider', async () => {
    const { activate } = await import('./extension');
    const workspaceState = {};
    const globalState = { get: vi.fn(), update: vi.fn(() => Promise.resolve()) };
    const globalStorageUri = { fsPath: '/extension-storage' };
    const secrets = { get: vi.fn(), store: vi.fn(), delete: vi.fn() };

    await activate(extensionContext({ workspaceState, globalState, globalStorageUri, secrets }));

    expect(sidebarProviderMock).toHaveBeenCalledWith(
      {},
      workspaceState,
      globalState,
      expect.anything(),
      expect.anything(),
      'koltyakov.varro',
      false,
      undefined,
      secrets,
      globalStorageUri
    );
  });

  it('does not prepare scratch when a project is open', async () => {
    scratchMock.folders = [{ uri: { fsPath: '/repo' } }];
    const { activate } = await import('./extension');
    await activate(extensionContext());
    expect(scratchMock.prepare).not.toHaveBeenCalled();
  });

  it('prepares scratch before rescoping after the last folder closes', async () => {
    scratchMock.folders = [{ uri: { fsPath: '/repo' } }];
    const { activate } = await import('./extension');
    await activate(extensionContext());
    // A fake clock lets the test pass the 50 ms rescope retry interval without waiting.
    vi.useFakeTimers();
    const scratchContext = {
      workspacePath: '/varro/scratch',
      workspaceFolders: [],
      activeFile: null,
      selection: null,
      diagnostics: [],
    };
    contextChangeCallback.current?.(scratchContext);
    await waitFor(() =>
      expect(latestServerInstance.current?.rescopeEventStream).toHaveBeenCalledWith(
        '/varro/scratch'
      )
    );
    await vi.advanceTimersByTimeAsync(51);
    expect(scratchMock.prepare).toHaveBeenCalledOnce();
    expect(latestServerInstance.current?.rescopeEventStream).toHaveBeenCalledOnce();
    expect(latestSidebarProviderInstance.current?.post).toHaveBeenCalledExactlyOnceWith({
      type: 'context/update',
      payload: scratchContext,
    });
    expect(scratchMock.prepare.mock.invocationCallOrder[0]).toBeLessThan(
      latestServerInstance.current!.rescopeEventStream.mock.invocationCallOrder[0]!
    );
  });

  it('fails activation rather than inheriting a cwd if scratch cannot be created', async () => {
    scratchMock.prepare.mockRejectedValueOnce(new Error('Scratch is not writable'));
    const { activate } = await import('./extension');
    await expect(activate(extensionContext())).rejects.toThrow('Scratch is not writable');
    expect(openCodeServerMock).not.toHaveBeenCalled();
  });

  it.each([null, undefined, 'auto'])(
    'starts in automatic port mode for the unset or legacy value %s',
    async (configuredPort) => {
      getMock.mockImplementation((key: string, fallback?: unknown) =>
        key === 'server.port' ? configuredPort : readDefaultConfig(key, fallback)
      );
      const { activate } = await import('./extension');

      await activate(extensionContext());

      expect(openCodeServerMock.mock.lastCall?.[0]).toBe('auto');
    }
  );

  it.each([false, true])(
    'remembers whether automatic mode is migrating an existing installation: %s',
    async (existing) => {
      getMock.mockImplementation((key: string, fallback?: unknown) =>
        key === 'server.port' ? 'auto' : readDefaultConfig(key, fallback)
      );
      const values = new Map<string, unknown>();
      if (existing) values.set('layout.initialSidebarReveal.v1', true);
      const globalState = {
        get: vi.fn((key: string) => values.get(key)),
        update: vi.fn(async (key: string, value: unknown) => {
          values.set(key, value);
        }),
      };
      const { activate } = await import('./extension');
      await activate(extensionContext({ globalState }));
      expect(openCodeServerMock.mock.calls.at(-1)?.[0]).toBe('auto');
      expect(openCodeServerMock.mock.calls.at(-1)?.[6]).toBe(existing);
      expect(globalState.update).toHaveBeenCalledWith(
        'varro.server.legacyDefaultEndpoint',
        existing
      );
    }
  );

  it('initializes and refreshes the inline file changes toolbar context', async () => {
    let fileDiffs = true;
    getMock.mockImplementation((key: string, fallback?: unknown) =>
      key === 'chat.showFileDiffs' ? fileDiffs : fallback
    );
    const { activate } = await import('./extension');

    await activate(extensionContext());

    expect(executeCommandMock).toHaveBeenCalledWith('setContext', 'varro:showFileDiffs', true);

    fileDiffs = false;
    const listener = onDidChangeConfigurationMock.mock.lastCall?.[0];
    listener?.({
      affectsConfiguration: (key: string) => key === 'varro.chat.showFileDiffs',
    });

    expect(executeCommandMock).toHaveBeenCalledWith('setContext', 'varro:showFileDiffs', false);
  });

  it('does not expose removed settings or react to their changes', async () => {
    const { activate } = await import('./extension');

    await activate(extensionContext());

    const listener = onDidChangeConfigurationMock.mock.lastCall?.[0];
    expect(listener).toBeTypeOf('function');
    getMock.mockClear();

    for (const setting of [
      'varro.chat.autoCompact',
      'varro.chat.autoCompactionReservedTokens',
      'varro.chat.showEmptyStateHistogram',
      'varro.decisions.jev.autoApprove',
      'varro.autoApprove.useJev',
      'varro.autoApprove.jev.enabled',
      'varro.chat.promptCacheWarming',
      'varro.chat.promptCacheWarmingMinutes',
      'varro.chat.defaultPermissionMode',
      'varro.chat.autoApproveDecisionModel',
      'varro.chat.followupsEnabled',
      'varro.chat.followupModel',
      'varro.chat.groupComposerBlocks',
      'varro.debug.showNativeDecisionModels',
      'varro.chat.desktopSessionPaneSide',
      'varro.chat.autoRenameUntitledSessions',
      'varro.chat.promptCacheWarningTokens',
      'varro.chat.permissionGuidance',
      'varro.chat.permissionGuidanceText',
      'varro.chat.promptCompletionModel',
      'varro.chat.promptTrace',
      'varro.providerLimits.statusBarDisplay',
      'varro.review.model',
      // Names used only during development, never released.
      'varro.chat.autoExpandThinking',
      'varro.cli.path',
      'varro.cli.autoUpdate',
      'varro.promptCache.expiryWarningTokens',
      'varro.promptCache.warningTokens',
      'varro.promptCache.keepWarm',
      'varro.promptCache.keepWarmMinutes',
      'varro.autoApprove.model',
      'varro.autoApprove.decisionModel',
      'varro.permissions.rejectionGuidance',
      'varro.permissions.rejectionGuidanceText',
    ]) {
      expect(Object.keys(configurationProperties())).not.toContain(setting);
      listener?.({ affectsConfiguration: (key: string) => key === setting });
    }

    expect(getMock).not.toHaveBeenCalled();
    expect(latestServerInstance.current?.updateLaunchSettings).not.toHaveBeenCalled();
    expect(showInformationMessageMock).not.toHaveBeenCalled();
  });

  it('reapplies launch settings when configuration changes', async () => {
    const { activate } = await import('./extension');

    await activate(extensionContext());

    const listener = onDidChangeConfigurationMock.mock.lastCall?.[0];
    listener?.({
      affectsConfiguration: (key: string) => key === 'varro.server.command',
    });

    expect(latestServerInstance.current?.updateLaunchSettings).toHaveBeenCalledWith({
      autoStart: true,
      command: '',
    });
  });

  it('moves released user settings to their new keys before creating the server', async () => {
    otherSettings.set('chat.autoApproveModel', 'openai/judge');
    try {
      const { activate } = await import('./extension');
      openCodeServerMock.mockImplementationOnce(() => {
        // The server is constructed only after the move has finished.
        expect(configUpdateMock.mock.calls).toEqual([
          ['permissions.approveModel', 'openai/judge', 1],
          ['chat.autoApproveModel', undefined, 1],
        ]);
      });

      await activate(extensionContext());

      expect(openCodeServerMock).toHaveBeenCalledTimes(1);
      expect(otherSettings.get('permissions.approveModel')).toBe('openai/judge');
      expect(otherSettings.has('chat.autoApproveModel')).toBe(false);
    } finally {
      otherSettings.clear();
    }
  });

  it('writes no settings on startup when no released user value is set', async () => {
    const { activate } = await import('./extension');

    await activate(extensionContext());

    expect(openCodeServerMock).toHaveBeenCalledTimes(1);
    expect(configUpdateMock).not.toHaveBeenCalled();
  });

  it('does not move released user settings in a remote window', async () => {
    otherSettings.set('chat.autoApproveModel', 'openai/judge');
    envMock.remoteName = 'ssh-remote';
    try {
      const { activate } = await import('./extension');

      await activate(extensionContext());

      expect(configUpdateMock).not.toHaveBeenCalled();
      expect(openCodeServerMock).toHaveBeenCalledTimes(1);
    } finally {
      otherSettings.clear();
      delete envMock.remoteName;
    }
  });

  it('launches the OpenCode executable configured in user settings', async () => {
    serverCommandSetting.globalValue = '/opt/opencode/bin/opencode';
    try {
      const { activate } = await import('./extension');

      await activate(extensionContext());

      expect(openCodeServerMock.mock.lastCall?.[2]).toBe('/opt/opencode/bin/opencode');
      expect(loggerMock.warn).not.toHaveBeenCalledWith(expect.stringContaining('Ignoring varro.'));
    } finally {
      delete serverCommandSetting.globalValue;
    }
  });

  it('ignores an executable path from workspace settings and says so in the log', async () => {
    serverCommandSetting.workspaceValue = './tools/opencode';
    try {
      const { activate } = await import('./extension');

      await activate(extensionContext());

      expect(openCodeServerMock.mock.lastCall?.[2]).toBe('');
      expect(loggerMock.warn).toHaveBeenCalledWith(
        'Ignoring varro.server.command from workspace settings. Set the OpenCode executable path in user or remote settings.'
      );

      const listener = onDidChangeConfigurationMock.mock.lastCall?.[0];
      listener?.({
        affectsConfiguration: (key: string) => key === 'varro.server.command',
      });
      expect(latestServerInstance.current?.updateLaunchSettings).toHaveBeenCalledWith({
        autoStart: true,
        command: '',
      });
    } finally {
      delete serverCommandSetting.workspaceValue;
    }
  });

  it('offers to reload the window when the configured server port changes', async () => {
    const { activate } = await import('./extension');

    await activate(extensionContext());

    const listener = onDidChangeConfigurationMock.mock.lastCall?.[0];
    listener?.({
      affectsConfiguration: (key: string) => key === 'varro.server.port',
    });
    await Promise.resolve();

    expect(showInformationMessageMock).toHaveBeenCalledWith(
      'Reload VS Code to apply the new Varro server port.',
      'Reload Window'
    );
    expect(executeCommandMock).toHaveBeenCalledWith('workbench.action.reloadWindow');
  });

  it('registers the sidebar view provider, commands, and activation context', async () => {
    const { activate } = await import('./extension');
    const context = {
      extensionUri: { path: '/extension' },
      extension: { id: 'koltyakov.varro' },
      workspaceState: { get: vi.fn(), update: vi.fn() },
      subscriptions: [] as Array<{ dispose: () => void }>,
    };

    await activate(context as never);

    expect(registerWebviewViewProviderMock).toHaveBeenCalledWith('varro.chat', expect.anything(), {
      webviewOptions: { retainContextWhenHidden: true },
    });
    expect(registerWebviewPanelSerializerMock).toHaveBeenCalledWith(
      'varro.editor',
      expect.anything()
    );
    expect(registerCommandsMock).toHaveBeenCalledWith(
      context as never,
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.any(Function),
      expect.anything()
    );
    expect(registerCommandsMock.mock.calls[0]?.[1]).toMatchObject(
      latestSidebarProviderInstance.current!
    );
    expect(registerCommandsMock.mock.calls[0]?.[2]).toMatchObject(
      latestContextProviderInstance.current!
    );
    expect(registerCommandsMock.mock.calls[0]?.[3]).toMatchObject(latestServerInstance.current!);
    expect(executeCommandMock).toHaveBeenCalledWith('setContext', 'varro:activated', true);
    expect(
      latestSidebarProviderInstance.current?.startProviderFileObservation
    ).toHaveBeenCalledOnce();
    expect(context.subscriptions).toHaveLength(3);
  });

  it.each(primarySidebarHosts)(
    'moves a new installation to the primary sidebar in %s',
    async (appName, uriScheme) => {
      envMock.appName = appName;
      envMock.uriScheme = uriScheme;
      getCommandsMock.mockResolvedValueOnce(['vscode.moveViews']);
      const globalState = createGlobalState(() => false);
      const { activate } = await import('./extension');

      await activate(extensionContext({ globalState }));

      expect(executeCommandMock).toHaveBeenCalledWith('vscode.moveViews', {
        viewIds: ['varro.chat'],
        destinationId: 'workbench.view.extension.varro-primary',
      });
      expect(globalState.update).toHaveBeenCalledWith('layout.cursorPrimarySidebar.v1', true);
      expect(registerCommandsMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.any(Function),
        expect.anything()
      );
    }
  );

  it('skips startup migration after the marker but registers a repairing revealer', async () => {
    envMock.appName = 'Devin';
    envMock.uriScheme = 'devin';
    const globalState = createGlobalState(() => true);
    const { activate } = await import('./extension');

    await activate(extensionContext({ globalState }));

    expect(getCommandsMock).not.toHaveBeenCalled();
    expect(executeCommandMock).not.toHaveBeenCalledWith('vscode.moveViews', expect.anything());
    expect(globalState.update).not.toHaveBeenCalled();
    expect(registerCommandsMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.any(Function),
      expect.anything()
    );
  });

  it('preserves a working fork placement when revealing after a persisted migration', async () => {
    envMock.appName = 'Cursor';
    envMock.uriScheme = 'cursor';
    const globalState = createGlobalState(() => true);
    const { activate } = await import('./extension');
    await activate(extensionContext({ globalState }));
    const reveal = registerCommandsMock.mock.calls[0]?.[4];

    expect(reveal).toBeTypeOf('function');
    executeCommandMock.mockClear();
    await (reveal as () => Promise<void>)();

    expect(executeCommandMock.mock.calls).toEqual([['varro.chat.focus']]);
  });

  it.each(primarySidebarHosts)(
    'preserves an existing user placement in %s without requiring an old migration marker',
    async (appName, uriScheme) => {
      envMock.appName = appName;
      envMock.uriScheme = uriScheme;
      const globalState = createGlobalState(
        (key: string) => key === 'layout.initialSidebarReveal.v1'
      );
      const { activate } = await import('./extension');
      await activate(extensionContext({ globalState }));
      const reveal = registeredRevealer();

      expect(layoutCommands()).toEqual([]);
      await reveal();

      expect(layoutCommands()).toEqual([['varro.chat.focus']]);
      expect(globalState.update).not.toHaveBeenCalled();
    }
  );

  it.each([undefined, 'workbench.view.explorer', 'workbench.views.service.panel.saved-varro'])(
    'does not force an upgrade move after rejected Secondary registration with saved location %s',
    async (savedContainer) => {
      envMock.appName = 'Cursor';
      envMock.uriScheme = 'cursor';
      const registration = registerChatContribution(
        packageJson.contributes,
        false,
        savedContainer,
        {
          'workbench.views.service.panel.saved-varro': 'panel',
        }
      );
      const globalState = createGlobalState(
        (key: string) =>
          key === 'layout.initialSidebarReveal.v1' || key === 'layout.cursorPrimarySidebar.v1'
      );
      sidebarProviderMock.mockImplementationOnce(() => {
        latestSidebarProviderInstance.current!.view.visible = false;
      });
      executeCommandMock.mockImplementation((command: string) => {
        if (command === 'varro.chat.focus') {
          latestSidebarProviderInstance.current!.view.visible = registration.location !== undefined;
        }
        return Promise.resolve();
      });
      const { activate } = await import('./extension');
      await activate(extensionContext({ globalState }));

      expect(layoutCommands()).toEqual([]);
      const reveal = registeredRevealer();
      await reveal();
      await reveal();

      expect(registration.currentContainer).toBe(
        savedContainer ?? 'workbench.view.extension.varro'
      );
      expect(layoutCommands()).toEqual([['varro.chat.focus'], ['varro.chat.focus']]);
      expect(getCommandsMock).not.toHaveBeenCalled();
      expect(globalState.update).not.toHaveBeenCalled();
    }
  );

  it.each(primarySidebarHosts)(
    'recovers a hidden secondary view in %s after a persisted migration',
    async (appName, uriScheme) => {
      envMock.appName = appName;
      envMock.uriScheme = uriScheme;
      const { activate } = await import('./extension');
      await activate(extensionContext({ globalState: { get: () => true } }));
      const reveal = registeredRevealer();
      const view = latestSidebarProviderInstance.current!.view;
      view.visible = false;
      executeCommandMock.mockClear();
      executeCommandMock.mockImplementation((command: string) => {
        if (command === 'vscode.moveViews') view.visible = true;
        return Promise.resolve();
      });

      await reveal();

      expect(executeCommandMock.mock.calls).toEqual([
        ['varro.chat.focus'],
        [
          'vscode.moveViews',
          { viewIds: ['varro.chat'], destinationId: 'workbench.view.extension.varro-primary' },
        ],
        ['varro.chat.focus'],
      ]);
      executeCommandMock.mockClear();
      await reveal();
      expect(executeCommandMock.mock.calls).toEqual([['varro.chat.focus']]);
    }
  );

  it.each(['focus rejects', 'move rejects', 'move silently does nothing'])(
    'handles fork recovery when %s without resetting to the unsupported secondary location',
    async (failure) => {
      envMock.appName = 'Cursor';
      envMock.uriScheme = 'cursor';
      const { activate } = await import('./extension');
      await activate(extensionContext({ globalState: { get: () => true } }));
      const reveal = registeredRevealer();
      const view = latestSidebarProviderInstance.current!.view;
      view.visible = false;
      executeCommandMock.mockClear();
      executeCommandMock.mockImplementation((command: string) => {
        if (command === 'varro.chat.focus' && failure === 'focus rejects' && !view.visible) {
          return Promise.reject(new Error('secondary view unavailable'));
        }
        if (command === 'vscode.moveViews') {
          if (failure === 'move rejects') return Promise.reject(new Error('move unavailable'));
          if (failure !== 'move silently does nothing') view.visible = true;
        }
        return Promise.resolve();
      });

      if (failure === 'focus rejects') {
        await expect(reveal()).resolves.toBeUndefined();
      } else {
        await expect(reveal()).rejects.toThrow(
          failure === 'move rejects'
            ? 'move unavailable'
            : 'The host did not reveal Varro in the Primary Sidebar'
        );
      }
      expect(executeCommandMock).toHaveBeenCalledWith('vscode.moveViews', {
        viewIds: ['varro.chat'],
        destinationId: 'workbench.view.extension.varro-primary',
      });
      expect(executeCommandMock).not.toHaveBeenCalledWith('varro.chat.resetViewLocation');
    }
  );

  it('does not remember a failed first-run fork migration or reveal', async () => {
    // A fake clock lets the test outlast a late marker write after the failure is logged.
    vi.useFakeTimers();
    envMock.appName = 'Cursor';
    envMock.uriScheme = 'cursor';
    getCommandsMock.mockResolvedValue(['vscode.moveViews']);
    const globalState = createGlobalState(() => false);
    executeCommandMock.mockImplementation((command: string) => {
      if (command === 'vscode.moveViews') return Promise.reject(new Error('move unavailable'));
      if (command === 'varro.chat.focus') return Promise.reject(new Error('view unavailable'));
      return Promise.resolve();
    });
    const { activate } = await import('./extension');

    await activate(extensionContext({ globalState }));

    await waitFor(() => {
      expect(loggerMock.warn).toHaveBeenCalledWith(
        'Failed to reveal Varro after installation: move unavailable'
      );
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(globalState.update).not.toHaveBeenCalled();
    expect(executeCommandMock).not.toHaveBeenCalledWith('varro.chat.resetViewLocation');
  });

  it.each([
    ['Visual Studio Code', 'vscode'],
    ['VSCodium', 'vscodium'],
    ['Cursorish Editor', 'vscode'],
  ])(
    'corrects legacy placement once in %s even when the old migration marker is set',
    async (appName, uriScheme) => {
      envMock.appName = appName;
      envMock.uriScheme = uriScheme;
      const globalState = createGlobalState(
        (key: string) =>
          key === 'layout.initialSidebarReveal.v1' || key === 'layout.standardSecondarySidebar.v1'
      );
      const { activate } = await import('./extension');

      await activate(extensionContext({ globalState }));

      await waitFor(() => {
        expect(globalState.update).toHaveBeenCalledWith(
          'layout.secondarySidebarRegistration.v2',
          true
        );
      });
      expect(layoutCommands()).toEqual([
        ['workbench.view.extension.varro.resetViewContainerLocation'],
        [
          'vscode.moveViews',
          { viewIds: ['varro.chat'], destinationId: 'workbench.view.extension.varro' },
        ],
        ['varro.chat.focus'],
      ]);
      expect(executeCommandMock).not.toHaveBeenCalledWith('workbench.action.resetViewLocations');
      expect(registerCommandsMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.any(Function),
        expect.anything()
      );
    }
  );

  it.each([
    'varro.chat.focus',
    'vscode.moveViews',
    'workbench.view.extension.varro.resetViewContainerLocation',
  ])('finishes first-run activation while %s waits for activation', async (blockedCommand) => {
    vi.useFakeTimers();
    if (blockedCommand === 'vscode.moveViews') {
      envMock.appName = 'Cursor';
      envMock.uriScheme = 'cursor';
      getCommandsMock.mockResolvedValueOnce(['vscode.moveViews']);
    }
    let releaseCommand!: () => void;
    const commandPending = new Promise<void>((resolve) => {
      releaseCommand = resolve;
    });
    executeCommandMock.mockImplementation((command: string) =>
      command === blockedCommand ? commandPending : Promise.resolve()
    );
    const globalState = createGlobalState(
      (key: string) =>
        blockedCommand.endsWith('.resetViewContainerLocation') &&
        key === 'layout.initialSidebarReveal.v1'
    );
    const { activate } = await import('./extension');
    let activated = false;
    const activation = activate(extensionContext({ globalState })).then(() => {
      activated = true;
    });

    await vi.advanceTimersByTimeAsync(50);
    const finishedBeforeCommand = activated;
    expect(executeCommandMock.mock.calls.some(([command]) => command === blockedCommand)).toBe(
      true
    );
    expect(globalState.update).not.toHaveBeenCalledWith('layout.initialSidebarReveal.v1', true);
    releaseCommand();
    await activation;
    await vi.advanceTimersByTimeAsync(0);

    expect(finishedBeforeCommand).toBe(true);
    if (blockedCommand.endsWith('.resetViewContainerLocation')) {
      expect(globalState.update).toHaveBeenCalledWith(
        'layout.secondarySidebarRegistration.v2',
        true
      );
    } else {
      expect(globalState.update).toHaveBeenCalledWith('layout.initialSidebarReveal.v1', true);
    }
    expect(
      latestSidebarProviderInstance.current?.startProviderFileObservation
    ).toHaveBeenCalledOnce();
    executeCommandMock.mockImplementation(() => Promise.resolve());
  });

  it('reveals the declared secondary view without moving it after installation in VS Code', async () => {
    // A fake clock lets the test outlast a late layout command after the marker write.
    vi.useFakeTimers();
    const globalState = createGlobalState(() => false);
    const { activate } = await import('./extension');

    await activate(extensionContext({ globalState }));

    await waitFor(() => {
      expect(globalState.update).toHaveBeenCalledWith('layout.initialSidebarReveal.v1', true);
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(executeCommandMock).toHaveBeenCalledWith('varro.chat.focus');
    expect(layoutCommands()).toEqual([['varro.chat.focus']]);
    expect(globalState.update).toHaveBeenCalledWith('layout.initialSidebarReveal.v1', true);
    expect(globalState.update).toHaveBeenCalledWith('layout.secondarySidebarRegistration.v2', true);
  });

  it.each(['varro.chat.focus'])(
    'does not remember the initial reveal when %s fails',
    async (failedCommand) => {
      vi.useFakeTimers();
      executeCommandMock.mockImplementation((command: string) =>
        command === failedCommand
          ? Promise.reject(new Error('view unavailable'))
          : Promise.resolve()
      );
      const globalState = createGlobalState(() => false);
      const { activate } = await import('./extension');

      await activate(extensionContext({ globalState }));

      await waitFor(() => {
        expect(loggerMock.warn).toHaveBeenCalledWith(
          'Failed to reveal Varro after installation: view unavailable'
        );
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(globalState.update).not.toHaveBeenCalledWith('layout.initialSidebarReveal.v1', true);
      expect(executeCommandMock).toHaveBeenCalledWith('setContext', 'varro:activated', true);
    }
  );

  it('preserves saved placement and visibility after secondary migration', async () => {
    const globalState = createGlobalState(
      (key: string) =>
        key === 'layout.initialSidebarReveal.v1' || key === 'layout.secondarySidebarRegistration.v2'
    );
    const { activate } = await import('./extension');

    await activate(extensionContext({ globalState }));

    expect(getCommandsMock).not.toHaveBeenCalled();
    expect(executeCommandMock).not.toHaveBeenCalledWith('workbench.view.extension.varro');
    expect(executeCommandMock).not.toHaveBeenCalledWith('workbench.view.extension.varro-primary');
    expect(executeCommandMock).not.toHaveBeenCalledWith('varro.chat.focus');
    expect(executeCommandMock).not.toHaveBeenCalledWith('vscode.moveViews', expect.anything());
    expect(globalState.update).not.toHaveBeenCalled();
  });

  it.each([
    'workbench.view.extension.varro.resetViewContainerLocation',
    'vscode.moveViews',
    'varro.chat.focus',
    'invisible view',
  ])('does not mark the legacy migration complete when %s fails', async (failure) => {
    vi.useFakeTimers();
    const globalState = createGlobalState(
      (key: string) => key === 'layout.initialSidebarReveal.v1'
    );
    if (failure === 'invisible view') {
      sidebarProviderMock.mockImplementationOnce(() => {
        latestSidebarProviderInstance.current!.view.visible = false;
      });
    }
    executeCommandMock.mockImplementation((command: string) =>
      command === failure ? Promise.reject(new Error('layout command failed')) : Promise.resolve()
    );
    const { activate } = await import('./extension');

    await activate(extensionContext({ globalState }));

    await waitFor(() => {
      expect(loggerMock.warn).toHaveBeenCalledWith(
        failure === 'invisible view'
          ? 'Failed to migrate Varro to the Secondary Sidebar: The host did not reveal Varro in the Secondary Sidebar'
          : 'Failed to migrate Varro to the Secondary Sidebar: layout command failed'
      );
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(globalState.update).not.toHaveBeenCalledWith(
      'layout.secondarySidebarRegistration.v2',
      true
    );
  });

  it('logs a failed migration-marker write without reporting completion', async () => {
    const globalState = {
      get: vi.fn((key: string) => key === 'layout.initialSidebarReveal.v1'),
      update: vi.fn(() => Promise.reject(new Error('storage unavailable'))),
    };
    const { activate } = await import('./extension');

    await activate(extensionContext({ globalState }));

    await waitFor(() => {
      expect(loggerMock.warn).toHaveBeenCalledWith(
        "Failed to remember Varro's Secondary Sidebar registration: storage unavailable"
      );
    });
  });

  it('reveals the saved standard-host location on every reveal without moving or resetting it', async () => {
    const { activate } = await import('./extension');
    await activate(extensionContext());
    const reveal = registerCommandsMock.mock.calls[0]?.[4];

    expect(reveal).toBeTypeOf('function');
    executeCommandMock.mockClear();
    await (reveal as () => Promise<void>)();
    await (reveal as () => Promise<void>)();

    expect(executeCommandMock.mock.calls).toEqual([['varro.chat.focus'], ['varro.chat.focus']]);
  });

  it('does not reset a saved standard-host placement when revealing fails', async () => {
    const { activate } = await import('./extension');
    await activate(extensionContext());
    const reveal = registerCommandsMock.mock.calls[0]?.[4];
    expect(reveal).toBeTypeOf('function');
    executeCommandMock.mockClear();
    executeCommandMock.mockRejectedValueOnce(new Error('view unavailable'));

    await expect((reveal as () => Promise<void>)()).rejects.toThrow('view unavailable');

    expect(executeCommandMock.mock.calls).toEqual([['varro.chat.focus']]);
  });

  it.each([0, -1, 1.5, 65_536, Number.NaN, Number.POSITIVE_INFINITY, '4096', 'fixed'])(
    'rejects invalid configured server port %s before constructing the server',
    async (configuredPort) => {
      getMock.mockImplementation((key: string, fallback?: unknown) =>
        key === 'server.port' ? configuredPort : fallback
      );
      const { activate } = await import('./extension');

      await expect(activate(extensionContext())).rejects.toThrow('varro.server.port');

      expect(openCodeServerMock).not.toHaveBeenCalled();
    }
  );

  it('registers the provider and commands before starting non-blocking stale cleanup', async () => {
    sweepStaleInjectedConfigDirectoriesMock.mockReturnValueOnce(new Promise(() => {}));
    const { activate } = await import('./extension');

    await expect(activate(extensionContext())).resolves.toBeUndefined();

    expect(sweepStaleInjectedConfigDirectoriesMock).toHaveBeenCalledOnce();
    expect(registerWebviewViewProviderMock.mock.invocationCallOrder[0]).toBeLessThan(
      sweepStaleInjectedConfigDirectoriesMock.mock.invocationCallOrder[0] ?? 0
    );
    expect(registerCommandsMock.mock.invocationCallOrder[0]).toBeLessThan(
      sweepStaleInjectedConfigDirectoriesMock.mock.invocationCallOrder[0] ?? 0
    );
  });

  it('logs stale cleanup failures without rejecting activation', async () => {
    sweepStaleInjectedConfigDirectoriesMock.mockRejectedValueOnce(new Error('cleanup failed'));
    const { activate } = await import('./extension');

    await activate(extensionContext());
    await Promise.resolve();

    expect(loggerMock.warn).toHaveBeenCalledWith(
      'Failed to clean up stale temporary config directories: cleanup failed'
    );
  });

  it('posts a changed workspace only after the event stream is rescoped', async () => {
    let finishRescope!: () => void;
    const rescope = new Promise<{ state: 'connected'; directory: string }>((resolve) => {
      finishRescope = () => resolve({ state: 'connected', directory: '/repo-b' });
    });
    const { activate } = await import('./extension');
    await activate(extensionContext());
    latestServerInstance.current?.rescopeEventStream.mockReturnValueOnce(rescope);
    const nextContext = workspaceChange('/repo-b');

    contextChangeCallback.current?.(nextContext);
    expect(latestServerInstance.current?.rescopeEventStream).toHaveBeenCalledWith('/repo-b');
    expect(latestSidebarProviderInstance.current?.post).not.toHaveBeenCalled();

    finishRescope();
    await rescope;
    await Promise.resolve();
    expect(latestSidebarProviderInstance.current?.post).toHaveBeenCalledWith({
      type: 'context/update',
      payload: nextContext,
    });
  });

  it('publishes a changed workspace after a degraded rescope timeout', async () => {
    const { activate } = await import('./extension');
    await activate(extensionContext());
    latestServerInstance.current?.rescopeEventStream.mockResolvedValueOnce({
      state: 'degraded',
      directory: '/repo-b',
    });
    const nextContext = workspaceChange('/repo-b');

    contextChangeCallback.current?.(nextContext);
    await Promise.resolve();
    await Promise.resolve();

    expect(latestSidebarProviderInstance.current?.post).toHaveBeenCalledWith({
      type: 'context/update',
      payload: nextContext,
    });
  });

  it('retries and publishes the latest context after restart cancellation', async () => {
    vi.useFakeTimers();
    const { activate } = await import('./extension');
    await activate(extensionContext());
    latestServerInstance.current?.rescopeEventStream
      .mockResolvedValueOnce({ state: 'cancelled', directory: '/repo-b' })
      .mockResolvedValueOnce({ state: 'inactive', directory: '/repo-b' })
      .mockResolvedValueOnce({ state: 'connected', directory: '/repo-b' });
    const nextContext = workspaceChange('/repo-b');

    contextChangeCallback.current?.(nextContext);
    await Promise.resolve();
    expect(latestSidebarProviderInstance.current?.post).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(100);

    expect(latestServerInstance.current?.rescopeEventStream).toHaveBeenCalledTimes(3);
    expect(latestSidebarProviderInstance.current?.post).toHaveBeenCalledWith({
      type: 'context/update',
      payload: nextContext,
    });
    vi.useRealTimers();
  });

  it('publishes only C during rapid A to B to C rescoping', async () => {
    let resolveB!: (value: { state: 'superseded'; directory: string }) => void;
    const scopeB = new Promise<{ state: 'superseded'; directory: string }>((resolve) => {
      resolveB = resolve;
    });
    const { activate } = await import('./extension');
    await activate(extensionContext());
    latestServerInstance.current?.rescopeEventStream
      .mockReturnValueOnce(scopeB)
      .mockResolvedValueOnce({ state: 'connected', directory: '/repo-c' });
    const contextB = workspaceChange('/repo-b');
    const contextC = { ...contextB, workspacePath: '/repo-c' };

    contextChangeCallback.current?.(contextB);
    contextChangeCallback.current?.(contextC);
    await Promise.resolve();
    await Promise.resolve();
    resolveB({ state: 'superseded', directory: '/repo-b' });
    await scopeB;
    await Promise.resolve();

    expect(latestServerInstance.current?.rescopeEventStream.mock.calls).toEqual([
      ['/repo-b'],
      ['/repo-c'],
    ]);
    expect(latestSidebarProviderInstance.current?.post).toHaveBeenCalledTimes(1);
    expect(latestSidebarProviderInstance.current?.post).toHaveBeenCalledWith({
      type: 'context/update',
      payload: contextC,
    });
  });

  it('does not publish a workspace scope when event stream rescoping fails', async () => {
    const { activate } = await import('./extension');
    await activate(extensionContext());
    latestServerInstance.current?.rescopeEventStream.mockRejectedValueOnce(
      new Error('stream failed')
    );

    contextChangeCallback.current?.(workspaceChange('/repo-b'));
    await Promise.resolve();
    await Promise.resolve();

    expect(latestSidebarProviderInstance.current?.post).not.toHaveBeenCalled();
    expect(loggerMock.warn).toHaveBeenCalledWith(
      'Failed to rescope OpenCode event stream: stream failed'
    );
  });

  it('disposes the sidebar, context provider, and server during deactivation', async () => {
    const { activate, deactivate } = await import('./extension');

    await activate(extensionContext());

    await deactivate();

    expect(latestSidebarProviderInstance.current?.dispose).toHaveBeenCalledTimes(1);
    expect(latestContextProviderInstance.current?.dispose).toHaveBeenCalledTimes(1);
    expect(latestServerInstance.current?.disconnect).toHaveBeenCalledTimes(1);
    expect(disposeProcessInspectionMock).toHaveBeenCalledOnce();
    expect(executeCommandMock).toHaveBeenCalledWith('setContext', 'varro:activated', false);
    expect(loggerMock.dispose).toHaveBeenCalledTimes(1);
  });

  it('logs disposal errors and continues tearing down the extension', async () => {
    const { activate, deactivate } = await import('./extension');

    await activate(extensionContext());

    latestSidebarProviderInstance.current?.dispose.mockRejectedValueOnce(
      new Error('sidebar failed')
    );

    await deactivate();

    expect(loggerMock.error).toHaveBeenCalledWith(
      'Error during sidebarProvider dispose: sidebar failed'
    );
    expect(latestContextProviderInstance.current?.dispose).toHaveBeenCalledTimes(1);
    expect(latestServerInstance.current?.disconnect).toHaveBeenCalledTimes(1);
    expect(executeCommandMock).toHaveBeenCalledWith('setContext', 'varro:activated', false);
  });
});

describe('extension manifest', () => {
  it('uses a packaged square vector icon for all editor view locations', () => {
    const icon = 'assets/workbench-icon.svg';
    for (const containers of Object.values(packageJson.contributes.viewsContainers)) {
      for (const container of containers) expect(container.icon).toBe(icon);
    }
    for (const views of Object.values(packageJson.contributes.views)) {
      for (const view of views) expect(view.icon).toBe(icon);
    }
    expect(packageJson.files).toContain(icon);
    expect(packageJson.icon).toBe('assets/icon.png');
    const svg = readFileSync(new URL('../../assets/workbench-icon.svg', import.meta.url), 'utf8');
    expect(svg).toContain('width="24" height="24" viewBox="0 0 24 24"');
    expect(svg).toContain('@media (max-width: 16px)');
    expect(svg).toContain('.regular { display: none; }');
    expect(svg).toContain('.compact { display: inline; }');
    expect(svg).toContain('class="compact" transform="scale(1.5)"');
    expect(svg).not.toMatch(/<image\b/);
    const readAttribute = (tag: string, name: string): number => {
      const value = new RegExp(`\\s${name}="([^"]+)"`).exec(tag)?.[1];
      expect(value).toBeDefined();
      return Number(value);
    };
    const compactStart = svg.indexOf('<g class="compact"');
    expect(compactStart).toBeGreaterThan(svg.indexOf('<g class="regular"'));
    const variants = [
      [svg.slice(0, compactStart), 0.7, 4],
      [svg.slice(compactStart), 0.49, 3.5],
    ] as const;
    for (const [variant, minimumGap, minimumConnectorLength] of variants) {
      const nodes = [...variant.matchAll(/<circle\s[^>]+\/>/g)].map(([circle]) => ({
        x: readAttribute(circle, 'cx'),
        y: readAttribute(circle, 'cy'),
        radius: readAttribute(circle, 'r'),
      }));
      const connectors = [...variant.matchAll(/<line\s[^>]+\/>/g)].map(([line]) => line);
      expect(nodes).toHaveLength(3);
      expect(connectors).toHaveLength(3);
      expect(variant).toContain('stroke-linecap="butt"');
      for (const connector of connectors) {
        expect(
          Math.hypot(
            readAttribute(connector, 'x2') - readAttribute(connector, 'x1'),
            readAttribute(connector, 'y2') - readAttribute(connector, 'y1')
          )
        ).toBeGreaterThanOrEqual(minimumConnectorLength);
        for (const endpoint of ['1', '2']) {
          const x = readAttribute(connector, `x${endpoint}`);
          const y = readAttribute(connector, `y${endpoint}`);
          for (const node of nodes) {
            expect(Math.hypot(x - node.x, y - node.y) - node.radius).toBeGreaterThanOrEqual(
              minimumGap
            );
          }
        }
      }
    }
  });

  it('contributes quick actions to the Varro view title', () => {
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'varro.chat.openSettings',
      title: 'Varro: Open Settings',
      shortTitle: 'Settings',
      icon: '$(gear)',
    });
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'varro.chat.showFileDiffs',
      title: 'Varro: Show File Diffs',
      shortTitle: 'Show File Diffs',
      icon: '$(diff-single)',
    });
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'varro.chat.hideFileDiffs',
      title: 'Varro: Hide File Diffs',
      shortTitle: 'Hide File Diffs',
      icon: '$(list-flat)',
    });
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'varro.chat.openSkillSettings',
      title: 'Varro: Manage Skills',
      shortTitle: 'Manage Skills',
    });
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'varro.chat.openMcpSettings',
      title: 'Varro: Manage MCPs',
      shortTitle: 'Manage MCPs',
    });
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'varro.chat.openOpenCodeConfig',
      title: 'Varro: Open Global OpenCode Config',
      shortTitle: 'OpenCode.json',
    });
    expect(packageJson.contributes.submenus).toContainEqual({
      id: 'varro.viewActions',
      label: 'More Actions',
      icon: '$(more)',
    });
    expect(packageJson.contributes.menus['view/title']).toEqual([
      {
        command: 'varro.chat.showFileDiffs',
        when: 'view == varro.chat && !varro:showFileDiffs',
        group: 'navigation@0',
      },
      {
        command: 'varro.chat.hideFileDiffs',
        when: 'view == varro.chat && varro:showFileDiffs',
        group: 'navigation@0',
      },
      {
        command: 'varro.chat.openSettings',
        when: 'view == varro.chat',
        group: 'navigation@1',
      },
      {
        submenu: 'varro.viewActions',
        when: 'view == varro.chat',
        group: 'navigation@2',
      },
      {
        command: 'varro.worktreeFiles.find',
        when: 'view == varro.worktreeFiles',
        group: 'navigation@0',
      },
      {
        command: 'varro.worktreeFiles.refresh',
        when: 'view == varro.worktreeFiles',
        group: 'navigation@1',
      },
      {
        command: 'varro.worktreeFiles.close',
        when: 'view == varro.worktreeFiles',
        group: 'navigation@2',
      },
    ]);
    expect(packageJson.contributes.menus['varro.viewActions']).toEqual([
      { command: 'varro.about', group: '1_main@1' },
      { command: 'varro.chat.openStats', group: '1_main@2' },
      { command: 'varro.chat.openSkillSettings', group: '1_main@3' },
      { command: 'varro.chat.openMcpSettings', group: '1_main@4' },
      { command: 'varro.chat.openOpenCodeConfig', group: '1_main@5' },
      { command: 'varro.openGitHub', group: '1_main@6' },
    ]);
    expect(packageJson.contributes.menus.commandPalette).toEqual(
      expect.arrayContaining([
        {
          command: 'varro.chat.showFileDiffs',
          when: '!varro:showFileDiffs',
        },
        {
          command: 'varro.chat.hideFileDiffs',
          when: 'varro:showFileDiffs',
        },
        {
          command: 'varro.server.forgetTrustedServers',
          when: 'varro:hasTrustedServers',
        },
      ])
    );
  });

  it('contributes new chat and terminal actions to Varro editor tabs', () => {
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'varro.chat.newEditor',
      title: 'Varro: New Chat Editor',
      shortTitle: 'New Chat Editor',
      icon: '$(add)',
    });
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'varro.chat.newTerminalEditor',
      title: 'Varro: New Terminal Editor',
      shortTitle: 'New Terminal Editor',
      icon: '$(terminal)',
    });
    expect(packageJson.contributes.menus['editor/title']).toEqual([
      {
        command: 'varro.chat.newEditor',
        when: 'activeWebviewPanelId == varro.editor',
        group: 'navigation@1',
      },
      {
        command: 'varro.chat.newTerminalEditor',
        when: 'activeWebviewPanelId == varro.editor',
        group: 'navigation@2',
      },
    ]);
  });

  it('contributes commit-message generation and repository-scoped cancellation', () => {
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'varro.generateCommitMessage',
      title: 'Varro: Generate Commit Message',
      icon: '$(wand)',
    });
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'varro.cancelCommitMessage',
      title: 'Varro: Cancel Commit Message Generation',
      icon: '$(debug-stop)',
      enablement: 'varro:generatingCommitMessage',
    });
    expect(packageJson.contributes.menus['scm/title']).toEqual([
      {
        command: 'varro.generateCommitMessage',
        when: 'scmProvider == git && scmProviderRootUri not in varro:commitMessageGenerationRoots',
        group: 'navigation@99',
      },
      {
        command: 'varro.cancelCommitMessage',
        when: 'scmProvider == git && scmProviderRootUri in varro:commitMessageGenerationRoots',
        group: 'navigation@99',
      },
    ]);
  });

  it('contributes repository-scoped commit-message rules', () => {
    expect(configurationProperties()['varro.commitMessage.rules']).toMatchObject({
      type: 'string',
      scope: 'resource',
      default: '',
    });
  });

  it('keeps every contributed setting key to varro.<group>.<name>', () => {
    for (const [key, property] of Object.entries(configurationProperties())) {
      // Deprecated stubs keep their released names.
      if ('markdownDeprecationMessage' in property) continue;
      expect(key.split('.'), key).toHaveLength(3);
      expect(key.split('.')[0], key).toBe('varro');
    }
  });

  it.each(['varro.chat', 'varro.permissions', 'varro.debug'])(
    'keeps the %s category to its own key prefix, apart from released stubs',
    (id) => {
      const group = packageJson.contributes.configuration.find((item) => item.id === id);
      const keys = Object.entries(group?.properties ?? {})
        .filter(([, property]) => !('markdownDeprecationMessage' in property))
        .map(([key]) => key);

      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys) expect(key.startsWith(`${id}.`), key).toBe(true);
    }
  );

  it('lists the settings of each category in order', () => {
    expect(
      Object.fromEntries(
        packageJson.contributes.configuration.map((group) => [
          group.title,
          Object.entries(group.properties)
            .filter(([, property]) => !('markdownDeprecationMessage' in property))
            .map(([key]) => key),
        ])
      )
    ).toEqual({
      Chat: [
        'varro.chat.autoAttachActiveFile',
        'varro.chat.autoAttachProblems',
        'varro.chat.busySendMode',
        'varro.chat.draftScope',
        'varro.chat.showFileDiffs',
        'varro.chat.expandThinking',
        'varro.chat.groupActiveEdits',
        'varro.chat.remoteImages',
        'varro.chat.showChangedFiles',
        'varro.chat.sessionsPaneSide',
        'varro.chat.maxWidth',
        'varro.chat.inputMaxWidth',
        'varro.chat.fontSize',
        'varro.chat.answerScrollGestures',
        'varro.chat.autoHideScrollbar',
      ],
      Permissions: [
        'varro.permissions.defaultMode',
        'varro.permissions.externalMode',
        'varro.permissions.approveModel',
        'varro.permissions.decisionModel',
        'varro.permissions.onReject',
        'varro.permissions.onRejectCustom',
        'varro.permissions.showAutoApproveDots',
      ],
      Utilities: [
        'varro.followups.enabled',
        'varro.followups.model',
        'varro.promptCompletion.model',
        'varro.commitMessage.model',
        'varro.commitMessage.rules',
        'varro.walkthrough.model',
        'varro.promptTracing.enabled',
        'varro.chat.fallbackTitle',
        'varro.shellTitles.enabled',
        'varro.vscodeMcp.enableIntegration',
        'varro.vscodeMcp.enableBrowser',
      ],
      Notifications: ['varro.notifications.native', 'varro.notifications.sound'],
      'Usage and Limits': [
        'varro.providerLimits.statusBar',
        'varro.chat.cacheWarningTokens',
        'varro.usageReports.showCacheWrite',
        'varro.usageReports.showTodayInStatusBar',
      ],
      'OpenCode CLI and Server': [
        'varro.server.command',
        'varro.server.autoUpdate',
        'varro.server.autoStart',
        'varro.server.autoRestart',
        'varro.server.warnAboutOutdatedServices',
        'varro.server.port',
      ],
      Debug: [
        'varro.debug.simulateMissingCli',
        'varro.debug.simulateNoProviders',
        'varro.debug.simulateUpgradeFailure',
        'varro.debug.showQuotaWarning',
        'varro.debug.resetWarningDays',
        'varro.debug.showDecisionModels',
      ],
    });
  });

  it('constrains the server port setting to valid TCP ports', () => {
    const properties = configurationProperties();

    // A nullable integer renders as a number box in the Settings editor; `oneOf` does not.
    expect(properties['varro.server.port']).toMatchObject({
      type: ['integer', 'null'],
      minimum: 1,
      maximum: 65_535,
      default: null,
    });
    expect(properties['varro.server.port']).not.toHaveProperty('oneOf');
  });

  it('contributes user-scoped helper model settings', () => {
    const properties = configurationProperties();

    for (const key of ['varro.commitMessage.model', 'varro.permissions.approveModel']) {
      expect(properties[key]).toMatchObject({
        type: 'string',
        scope: 'application',
        default: '',
        pattern: '^$|^[^/\\s]+/[^\\s]+$',
      });
    }
  });

  it('offers named chat widths with Standard selected by default', () => {
    expect(configurationProperties()['varro.chat.maxWidth']).toMatchObject({
      type: 'string',
      enum: ['narrow', 'standard', 'wide', 'extraWide'],
      enumItemLabels: ['Narrow', 'Standard', 'Wide', 'Extra Wide'],
      default: 'standard',
    });
  });

  it('matches the chat width unless a composer limit is selected', () => {
    expect(configurationProperties()['varro.chat.inputMaxWidth']).toMatchObject({
      type: 'string',
      enum: ['matchChat', 'compact', 'narrow', 'standard', 'wide'],
      enumItemLabels: ['Match Chat', 'Compact', 'Narrow', 'Standard', 'Wide'],
      default: 'matchChat',
    });
  });

  it('contributes a nullable Varro chat font-size override', () => {
    const properties = configurationProperties();

    expect(properties['varro.chat.fontSize']).toMatchObject({
      type: ['number', 'null'],
      minimum: 6,
      maximum: 100,
      default: null,
    });
  });

  it('keeps auto-approve activity dots off by default', () => {
    const properties = configurationProperties();

    expect(properties['varro.permissions.showAutoApproveDots']).toMatchObject({
      type: 'boolean',
      default: false,
    });
  });

  it('contributes the queue-by-default busy send mode setting', () => {
    const properties = configurationProperties();

    expect(properties['varro.chat.busySendMode']).toMatchObject({
      type: 'string',
      enum: ['queue', 'steer'],
      default: 'queue',
    });
  });

  it('offers a dictation shortcut that users can rebind', () => {
    expect(packageJson.contributes.commands).toContainEqual(
      expect.objectContaining({ command: 'varro.chat.toggleDictation' })
    );
    expect(packageJson.contributes.keybindings).toContainEqual({
      command: 'varro.chat.toggleDictation',
      key: 'ctrl+alt+m',
      mac: 'ctrl+alt+m',
      when: 'varro:chatFocused',
    });
  });

  it('offers Hide without taking over native editor shortcuts', () => {
    expect(configurationProperties()['varro.chat.sessionsPaneSide']).toMatchObject({
      enum: ['left', 'right', 'hidden'],
      enumItemLabels: ['Left', 'Right', 'Hide'],
      default: 'right',
    });
    for (const { key, mac } of packageJson.contributes.keybindings) {
      expect(key).not.toMatch(/^ctrl\+[le]$/i);
      expect(mac).not.toMatch(/^(cmd|ctrl)\+[le]$/i);
    }
  });

  it('groups settings into uniquely titled categories with an explicit order', () => {
    const groups = packageJson.contributes.configuration;

    expect(groups.map((group) => group.title)).toEqual([
      'Chat',
      'Permissions',
      'Utilities',
      'Notifications',
      'Usage and Limits',
      'OpenCode CLI and Server',
      'Debug',
    ]);
    expect(groups.map((group) => group.order)).toEqual(groups.map((_, index) => index + 1));
    expect(new Set(groups.map((group) => group.id)).size).toBe(groups.length);
    const keys = groups.flatMap((group) => Object.keys(group.properties));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('orders every setting explicitly, with renamed settings last in their category', () => {
    for (const group of packageJson.contributes.configuration) {
      const properties: Record<string, unknown>[] = Object.values(group.properties);
      // VS Code sorts settings without an order lexicographically, not in manifest order.
      expect(properties.map((property) => property.order)).toEqual(
        properties.map((_, index) => index + 1)
      );
      const firstDeprecated = properties.findIndex(
        (property) => 'markdownDeprecationMessage' in property
      );
      if (firstDeprecated === -1) continue;
      expect(
        properties
          .slice(firstDeprecated)
          .every((property) => 'markdownDeprecationMessage' in property)
      ).toBe(true);
    }
  });

  it('hides only debug settings and the deliberate few as advanced', () => {
    const advanced = Object.entries(configurationProperties())
      .filter(([key, property]) => !key.startsWith('varro.debug.') && property.tags !== undefined)
      .map(([key, property]) => [key, property.tags]);
    expect(advanced).toEqual([['varro.promptCompletion.model', ['advanced']]]);
    // Decision review, including TypeSafe's Jev, is a supported setting, not an experiment.
    expect(configurationProperties()['varro.permissions.decisionModel']).not.toHaveProperty('tags');
  });

  it('enables automatic title fallback by default', () => {
    expect(configurationProperties()['varro.chat.fallbackTitle']).toHaveProperty('default', true);
  });

  it('hides debug settings as advanced instead of marking them deprecated', () => {
    const debug = Object.entries(configurationProperties()).filter(([key]) =>
      key.startsWith('varro.debug.')
    );

    expect(debug).toHaveLength(6);
    for (const [, property] of debug) {
      expect(property.tags).toEqual(['advanced']);
      expect(property).not.toHaveProperty('deprecationMessage');
      expect(property).not.toHaveProperty('markdownDeprecationMessage');
    }
  });

  it('declares scopes that keep user-only settings out of workspace settings', () => {
    const properties = configurationProperties();

    expect(properties['varro.permissions.externalMode']).toMatchObject({
      type: 'string',
      default: 'inherit',
      enum: ['inherit', 'default', 'auto', 'full'],
      enumItemLabels: ['Inherit', 'Default', 'Auto approve', 'Full access'],
    });
    for (const key of [
      'varro.permissions.externalMode',
      'varro.permissions.approveModel',
      'varro.permissions.decisionModel',
      'varro.permissions.onReject',
      'varro.permissions.onRejectCustom',
      'varro.followups.enabled',
      'varro.followups.model',
      'varro.promptTracing.enabled',
      'varro.chat.remoteImages',
    ]) {
      expect(properties[key]?.scope, key).toBe('application');
    }
    // Machine scope would drop a local user value in remote windows; Varro reads only user
    // and remote settings itself and ignores workspace values.
    expect(properties['varro.server.command']).not.toHaveProperty('scope');
  });

  it('gives every provider/model setting a pattern error message', () => {
    for (const [key, property] of Object.entries(configurationProperties())) {
      if (!('pattern' in property) || 'markdownDeprecationMessage' in property) continue;
      expect(property.patternErrorMessage, key).toEqual(expect.any(String));
    }
  });

  it('links other settings only from Markdown descriptions and only to contributed settings', () => {
    const properties = configurationProperties();

    for (const [key, property] of Object.entries(properties)) {
      for (const field of ['description', 'enumDescriptions'] as const) {
        expect(JSON.stringify(property[field] ?? ''), `${key}.${field}`).not.toMatch(/#varro\./);
      }
      const markdown = JSON.stringify([
        property.markdownDescription,
        property.markdownEnumDescriptions,
        property.markdownDeprecationMessage,
      ]);
      for (const match of markdown.matchAll(/`#(varro\.[\w.]+)#`/g)) {
        const linked = match[1] ?? '';
        expect(properties[linked], `${key} links ${linked}`).toBeDefined();
        expect(properties[linked], `${key} links deprecated ${linked}`).not.toHaveProperty(
          'markdownDeprecationMessage'
        );
      }
    }
  });

  it.each([['varro.permissions.approveModel', 'varro.chat.autoApproveModel']])(
    'contributes %s and keeps %s as a deprecated stub',
    (key, legacyKey) => {
      const properties = configurationProperties();
      const current = properties[key];
      const stub = properties[legacyKey];

      expect(current).toBeDefined();
      expect(current).not.toHaveProperty('markdownDeprecationMessage');
      expect(stub?.markdownDeprecationMessage).toBe(
        `Renamed to \`#${key}#\`. Varro moves a user setting to the new name when it starts, and reads this one only while the new setting is unset.`
      );
      // The stub keeps the same scope, or VS Code would accept values Varro ignores.
      expect(stub?.scope).toBe(current?.scope);
      expect(stub?.default).toEqual(current?.default);
      expect(stub?.enum).toEqual(current?.enum);
      expect(stub?.pattern).toEqual(current?.pattern);
      expect(stub).not.toHaveProperty('description');
      expect(stub).not.toHaveProperty('markdownDescription');
      // The stub sits in the same category as its replacement.
      const group = packageJson.contributes.configuration.find((item) => key in item.properties);
      expect(group?.properties).toHaveProperty([legacyKey]);
    }
  );

  it('describes settings without the "composer" jargon', () => {
    expect(JSON.stringify(packageJson.contributes.configuration)).not.toMatch(/composer/i);
  });

  it('keeps a deprecated stub for exactly the released renames', () => {
    const stubs = Object.entries(configurationProperties())
      .filter(([, property]) => 'markdownDeprecationMessage' in property)
      .map(([key]) => key)
      .toSorted();
    expect(stubs).toEqual(['varro.chat.autoApproveModel']);
  });

  it('contributes no Jev on/off setting under any name', () => {
    for (const key of [
      'varro.autoApprove.jev.enabled',
      'varro.autoApprove.useJev',
      'varro.decisions.jev.autoApprove',
    ]) {
      expect(configurationProperties()).not.toHaveProperty([key]);
    }
  });

  it('uses integer types for whole-number settings', () => {
    const properties = configurationProperties();

    expect(properties['varro.chat.cacheWarningTokens']?.type).toBe('integer');
    expect(properties['varro.chat.cacheWarningTokens']?.default).toBe(300_000);
    expect(properties['varro.debug.resetWarningDays']?.type).toBe('integer');
  });

  it('activates on Varro use instead of every VS Code startup', () => {
    expect(packageJson.contributes.views.varro).toContainEqual(
      expect.objectContaining({ id: 'varro.chat' })
    );
    expect(packageJson.activationEvents).not.toContain('onView:varro.chat');
    expect(packageJson.activationEvents).not.toContain('onStartupFinished');
  });

  it('declares Secondary first and the same container in Primary for hosts that reject Secondary', () => {
    expect(Object.keys(packageJson.contributes.viewsContainers)).toEqual([
      'secondarySidebar',
      'activitybar',
    ]);
    expect(packageJson.contributes.viewsContainers.secondarySidebar).toContainEqual(
      expect.objectContaining({ id: 'varro' })
    );
    expect(packageJson.contributes.viewsContainers.activitybar).toContainEqual(
      expect.objectContaining({ id: 'varro-primary' })
    );
    expect(packageJson.contributes.viewsContainers.activitybar).toContainEqual(
      expect.objectContaining({ id: 'varro' })
    );
    expect(Object.keys(packageJson.contributes.views)).toEqual(['explorer', 'varro']);
    expect(packageJson.contributes.views.explorer).toEqual([
      expect.objectContaining({ id: 'varro.worktreeFiles', when: 'varro:worktreeFilesOpen' }),
    ]);
    expect(packageJson.contributes.commands).toContainEqual(
      expect.objectContaining({ command: 'varro.chat.focusInput' })
    );
    expect(packageJson.contributes.commands).not.toContainEqual(
      expect.objectContaining({ command: 'varro.chat.focus' })
    );
  });
});
