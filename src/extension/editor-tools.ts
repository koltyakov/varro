import * as vscode from 'vscode';
import type { ClientMcpTool, ClientMcpToolResult } from '@opencode/client/mcp';
import { EDITOR_TOOLS, type EditorTool } from '../shared/editor-mcp';
import { getString, isNumber, isString, type UnknownRecord } from '../shared/type-utils';
import { workspaceFile } from './util/workspace-file';

const descriptions: Record<EditorTool, string> = {
  diagnostics:
    'List VS Code errors and warnings for a workspace file or, without path, the workspace.',
  workspace_symbols: 'Search workspace symbols by name in VS Code.',
  document_symbols: 'List the symbol outline of a workspace file in VS Code.',
  definition: 'Go to the definition of a symbol in VS Code.',
  find_references: 'Find references to a symbol in VS Code.',
  hover: 'Read type information and documentation at a symbol in VS Code.',
};
const positionFields = {
  line: { type: 'integer', minimum: 1, description: 'One-based line.' },
  character: { type: 'integer', minimum: 1, description: 'One-based UTF-16 column.' },
};
const pathField = {
  path: { type: 'string', minLength: 1, description: 'Workspace-relative file path.' },
};
const MAX_ROWS = 80;
const MAX_BYTES = 32 * 1024;
const MAX_LOCATIONS = 240;
// Commands can outlive the socket that started them.
let activeLookups = 0;

function schema(tool: EditorTool) {
  const properties =
    tool === 'workspace_symbols'
      ? { query: { type: 'string', minLength: 1, maxLength: 256 } }
      : tool === 'diagnostics' || tool === 'document_symbols'
        ? pathField
        : { ...pathField, ...positionFields };
  return {
    properties,
    additionalProperties: false,
    required: tool === 'diagnostics' ? [] : Object.keys(properties),
  };
}

function point(position: vscode.Position) {
  return `${position.line + 1}:${position.character + 1}`;
}

function* outline(symbols: readonly vscode.DocumentSymbol[], depth = 0): Generator<string> {
  for (const symbol of symbols) {
    yield `${point(symbol.selectionRange.start)} ${'  '.repeat(depth)}${symbol.name}`;
    if (depth < 20) yield* outline(symbol.children, depth + 1);
  }
}

async function* results(
  directory: string,
  tool: EditorTool,
  args: UnknownRecord,
  signal: AbortSignal
) {
  const allowed = schema(tool).properties;
  if (Object.keys(args).some((key) => !Object.hasOwn(allowed, key)))
    throw new Error('Unexpected argument');
  const file =
    args.path !== undefined ? await workspaceFile(directory, getString(args.path)) : null;
  if (args.path !== undefined && !file) throw new Error('Expected a workspace file');
  const cache = new Map<string, string | null>();
  async function local(uri: vscode.Uri) {
    signal.throwIfAborted();
    if (uri.scheme !== 'file') return null;
    if (!cache.has(uri.fsPath))
      cache.set(uri.fsPath, (await workspaceFile(directory, uri.fsPath))?.relative ?? null);
    return cache.get(uri.fsPath);
  }
  signal.throwIfAborted();
  if (tool === 'diagnostics') {
    const uri = file ? vscode.Uri.file(file.path) : undefined;
    const groups: [vscode.Uri, readonly vscode.Diagnostic[]][] = uri
      ? [[uri, vscode.languages.getDiagnostics(uri)]]
      : vscode.languages.getDiagnostics();
    for (const [source, items] of groups.slice(0, MAX_LOCATIONS)) {
      const name = await local(source);
      if (!name) continue;
      for (const d of items) {
        if (d.severity > vscode.DiagnosticSeverity.Warning) continue;
        yield `${name}:${point(d.range.start)} ${d.severity === vscode.DiagnosticSeverity.Error ? 'error' : 'warning'} ${d.message}`;
      }
    }
    if (groups.length > MAX_LOCATIONS) yield '… diagnostic files truncated';
    return;
  }
  if (tool === 'workspace_symbols') {
    const query = getString(args.query);
    if (!query || query.length > 256) throw new Error('Expected a symbol name');
    const symbols = await vscode.commands.executeCommand<vscode.SymbolInformation[]>(
      'vscode.executeWorkspaceSymbolProvider',
      query
    );
    for (const s of (symbols ?? []).slice(0, MAX_LOCATIONS)) {
      const name = await local(s.location.uri);
      if (name) yield `${name}:${point(s.location.range.start)} ${s.name}`;
    }
    if (symbols?.length > MAX_LOCATIONS) yield '… symbols truncated';
    return;
  }
  if (!file) throw new Error('Expected a path');
  const uri = vscode.Uri.file(file.path);
  if (tool === 'document_symbols') {
    const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
      'vscode.executeDocumentSymbolProvider',
      uri
    );
    yield* outline(symbols ?? []);
    return;
  }
  const { line, character } = args;
  if (
    !isNumber(line) ||
    !isNumber(character) ||
    !Number.isSafeInteger(line) ||
    !Number.isSafeInteger(character) ||
    line < 1 ||
    character < 1
  )
    throw new Error('Expected one-based position');
  const position = new vscode.Position(line - 1, character - 1);
  if (tool === 'hover') {
    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
      'vscode.executeHoverProvider',
      uri,
      position
    );
    for (const hover of hovers ?? []) {
      for (const entry of hover.contents) yield isString(entry) ? entry : entry.value;
    }
    return;
  }
  const locations = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>(
    tool === 'definition' ? 'vscode.executeDefinitionProvider' : 'vscode.executeReferenceProvider',
    uri,
    position
  );
  for (const location of (locations ?? []).slice(0, MAX_LOCATIONS)) {
    const link = 'targetUri' in location;
    const name = await local(link ? location.targetUri : location.uri);
    const range = link ? (location.targetSelectionRange ?? location.targetRange) : location.range;
    if (name) yield `${name}:${point(range.start)}`;
  }
  if (locations?.length > MAX_LOCATIONS) yield '… locations truncated';
}

export async function editorResult(
  directory: string,
  tool: EditorTool,
  args: UnknownRecord,
  signal: AbortSignal
) {
  const lines: string[] = [];
  let remaining = MAX_BYTES - 48;
  for await (const value of results(directory, tool, args, signal)) {
    signal.throwIfAborted();
    const line = value.length > 8000 ? value.slice(0, 8000) + '…' : value;
    remaining -= Buffer.byteLength(line) + 1;
    if (remaining < 0 || lines.length >= MAX_ROWS) {
      lines.push('… results truncated');
      break;
    }
    lines.push(line);
  }
  return (
    lines.join('\n') ||
    'No workspace results. A language provider may be unavailable; try text search.'
  );
}

function response(text: string, isError = false): ClientMcpToolResult {
  return { content: [{ type: 'text', text }], isError };
}

export function editorTools(
  directory: string,
  authorize: (id: string, signal: AbortSignal, tool: EditorTool) => Promise<boolean>
): ClientMcpTool[] {
  return EDITOR_TOOLS.map((name) => ({
    name,
    description: descriptions[name],
    inputSchema: schema(name),
    async handler(args, { sessionID }) {
      if (!sessionID || activeLookups >= 4)
        return response('VS Code tools unavailable for this request.', true);
      const signal = AbortSignal.timeout(10000);
      activeLookups++;
      // A provider command cannot be cancelled. Keep its slot until it actually settles.
      const run = async () => {
        if (!(await authorize(sessionID, signal, name)))
          return response('VS Code tools are unavailable for this chat.', true);
        const text = await editorResult(directory, name, args, signal);
        if (!(await authorize(sessionID, signal, name)))
          return response('VS Code workspace changed.', true);
        return response(text);
      };
      return Promise.race([
        run()
          .catch(() =>
            response(
              'VS Code lookup failed. Check the workspace path, arguments and language provider.',
              true
            )
          )
          .finally(() => {
            activeLookups--;
          }),
        new Promise<ClientMcpToolResult>((resolve) =>
          signal.addEventListener(
            'abort',
            () => resolve(response('VS Code lookup timed out.', true)),
            { once: true }
          )
        ),
      ]);
    },
  }));
}
