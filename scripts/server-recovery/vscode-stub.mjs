// The editor surface used by the server lifecycle. Prompts are recorded and never accepted.
export const editor = {
  settings: {
    'server.autoUpdate': false,
    ...JSON.parse(process.env.VARRO_RECOVERY_SETTINGS || '{}'),
  },
  notify: () => {},
  log: () => {},
};
const show = (level) => async (message) => {
  editor.notify(level, message);
  return undefined;
};
const channel = () => {
  const line = (value) => editor.log(String(value));
  return {
    appendLine: line,
    append: line,
    info: line,
    warn: line,
    error: line,
    debug: line,
    trace: line,
    show() {},
    dispose() {},
    clear() {},
  };
};
export const window = {
  activeTextEditor: undefined,
  createOutputChannel: channel,
  showErrorMessage: show('error'),
  showWarningMessage: show('warning'),
  showInformationMessage: show('information'),
  showInputBox: show('input'),
  createTerminal: () => ({ show() {}, sendText() {} }),
  onDidCloseTerminal: () => ({ dispose() {} }),
};
export const workspace = {
  workspaceFolders: [{ uri: { fsPath: process.cwd() }, name: 'workspace', index: 0 }],
  getWorkspaceFolder: () => undefined,
  getConfiguration: () => ({ get: (key, fallback) => editor.settings[key] ?? fallback }),
};
export const env = { openExternal: async () => false };
export const Uri = { parse: (value) => value, file: (value) => ({ fsPath: value }) };
export const commands = { executeCommand: async () => undefined };
export class EventEmitter {
  event = () => ({ dispose() {} });
  fire() {}
  dispose() {}
}
