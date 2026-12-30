/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion -- The fakes implement only the VS Code and server members that a sidebar chat uses. Stored values and request bodies pass through unread. */
import { EventEmitter } from 'node:events';
import { OpenCodeTransport } from '../../src/extension/open-code-transport';
import type { OpenCodeRequestOptions } from '../../src/extension/open-code-transport';
import { SidebarProvider } from '../../src/extension/sidebar-provider';
import type { ExtensionMessage, ServerStatus, WebviewMessage } from '../../src/shared/protocol';
import { shownWarnings, Uri, workspaceFolder } from './vscode';

const disposable = { dispose() {} };

/** The production HTTP and event transport, without the process management around it. */
class AttachedServer extends EventEmitter {
  readonly isAttachOnly = true;
  status: ServerStatus = { state: 'stopped' };
  private readonly transport = new OpenCodeTransport({
    getUrl: () => this.url,
    getWorkspaceCwd: () => this.getWorkspaceCwd(),
    getStatus: () => this.status,
    isDisposing: () => false,
    updateEventStreamState: () => {},
    emitEvent: (event) => this.emit('event', event),
  });

  constructor(readonly url: string) {
    super();
  }

  get apiVersion() {
    return this.transport.version;
  }

  getWorkspaceCwd() {
    return workspaceFolder.path;
  }

  async start() {
    await this.transport.readHealthInfo();
    this.status = { state: 'running', url: this.url, apiVersion: this.apiVersion };
    void this.transport.startEventStream();
    this.emit('status', this.status);
    return this.url;
  }

  stop() {
    this.transport.stopEventStream();
  }

  setStopCheck(isStopped: (sessionID: string) => boolean) {
    this.transport.setStopCheck(isStopped);
  }

  readServerInfo() {
    return Promise.resolve({ managedProcess: false });
  }

  request(method: string, path: string, body?: unknown, options?: OpenCodeRequestOptions) {
    return this.transport.request(method, path, body, options);
  }
}

function createMemento() {
  const values = new Map<string, unknown>();
  return {
    keys: () => [...values.keys()],
    get: (key: string, fallback?: unknown) => values.get(key) ?? fallback,
    update: async (key: string, value: unknown) => {
      if (value === undefined) values.delete(key);
      else values.set(key, value);
    },
  };
}

/** Runs the production extension host with one sidebar chat. */
export async function startExtensionHost(
  serverUrl: string,
  post: (message: ExtensionMessage) => Promise<boolean>
) {
  const server = new AttachedServer(serverUrl);
  const contextProvider = {
    context: {
      workspacePath: workspaceFolder.path,
      workspaceDirectory: workspaceFolder.path,
      workspaceFolders: [workspaceFolder],
      activeFile: null,
      selection: null,
      diagnostics: [],
    },
    terminalSelection: null,
    getOpenWorkspaceRoot: (path: string) => (path === workspaceFolder.path ? path : null),
    selectWorkspace: async () => {},
  };
  const noFile = () => Promise.reject(Object.assign(new Error('No file'), { code: 'ENOENT' }));
  const provider = new SidebarProvider(
    Uri.file('/extension') as never,
    createMemento() as never,
    createMemento() as never,
    contextProvider as never,
    server as never,
    'koltyakov.varro',
    false,
    { readFile: noFile, stat: noFile }
  );

  let receive = async (_message: WebviewMessage): Promise<void> => {};
  const view = {
    visible: true,
    webview: {
      asWebviewUri: (uri: Uri) => uri,
      onDidReceiveMessage: (listener: typeof receive) => {
        receive = listener;
        return disposable;
      },
      postMessage: post,
    },
    onDidDispose: () => disposable,
    onDidChangeVisibility: () => disposable,
  };
  await server.start();
  await provider.resolveWebviewView(view as never, {} as never, {} as never);
  return {
    warnings: shownWarnings,
    receive: (message: WebviewMessage) => receive(message),
    dispose: async () => {
      await provider.dispose();
      server.stop();
    },
  };
}
