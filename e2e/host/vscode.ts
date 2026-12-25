/** The part of the VS Code API that the sidebar provider needs to serve one chat. */
const disposable = { dispose() {} };
const event = () => disposable;

/** Text of every VS Code warning. */
export const shownWarnings: string[] = [];
export const workspaceFolder = { name: 'varro', path: '/workspace/varro' };

class Uri {
  static file(path: string) {
    return new Uri('file', path);
  }
  static joinPath(base: Uri, ...segments: string[]) {
    return new Uri(base.scheme, [base.path, ...segments].join('/'));
  }
  static from({ scheme, path }: { scheme: string; path: string }) {
    return new Uri(scheme, path);
  }
  constructor(
    readonly scheme: string,
    readonly path: string
  ) {}
  get fsPath() {
    return this.path;
  }
  toString() {
    return `${this.scheme}://${this.path}`;
  }
}
export { Uri };

export class ThemeColor {
  constructor(readonly id: string) {}
}
export class ThemeIcon extends ThemeColor {}
export class RelativePattern {
  constructor(
    readonly base: Uri,
    readonly pattern: string
  ) {}
}
export const StatusBarAlignment = { Left: 1, Right: 2 };
export const ColorThemeKind = { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 };
export const ConfigurationTarget = { Global: 1, Workspace: 2, WorkspaceFolder: 3 };

export const env = { appName: 'Visual Studio Code', uriScheme: 'vscode', remoteName: undefined };
export const extensions = { getExtension: () => ({ packageJSON: { version: '1.0.0' } }) };
export const commands = { executeCommand: async () => undefined };
export const languages = { getDiagnostics: () => [], onDidChangeDiagnostics: event };

export const window = {
  state: { focused: true, active: true },
  activeColorTheme: { kind: ColorThemeKind.Dark },
  activeTextEditor: undefined,
  terminals: [],
  tabGroups: { all: [], onDidChangeTabs: event },
  createOutputChannel: () => ({
    appendLine() {},
    show() {},
    ...disposable,
  }),
  createStatusBarItem: () => ({ show() {}, hide() {}, ...disposable }),
  registerUriHandler: event,
  onDidChangeActiveColorTheme: event,
  onDidChangeWindowState: event,
  onDidCloseTerminal: event,
  showInformationMessage: async () => undefined,
  showErrorMessage: async () => undefined,
  showWarningMessage: async (message: string) => {
    shownWarnings.push(message);
  },
};

export const workspace = {
  isTrusted: true,
  textDocuments: [],
  workspaceFile: undefined,
  workspaceFolders: [{ name: workspaceFolder.name, uri: Uri.file(workspaceFolder.path), index: 0 }],
  getConfiguration: () => ({
    get: <T>(_key: string, fallback?: T) => fallback,
    inspect: () => undefined,
    update: async () => {},
  }),
  getWorkspaceFolder: () => undefined,
  createFileSystemWatcher: () => ({
    onDidChange: event,
    onDidCreate: event,
    onDidDelete: event,
    ...disposable,
  }),
  onDidChangeConfiguration: event,
  onDidChangeWorkspaceFolders: event,
  onDidCloseTextDocument: event,
  registerTextDocumentContentProvider: event,
};
