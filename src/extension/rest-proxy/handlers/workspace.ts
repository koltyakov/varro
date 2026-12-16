/* oxlint-disable anti-slop/no-runtime-typeof -- REST payloads are untrusted and validated against endpoint contracts before use. */
import * as vscode from 'vscode';
import { getSelectionRangesFromEditorContext } from '../../../shared/context-files';
import { isSafePersistedSessionId, VARRO_API_ENDPOINTS } from '../../../shared/protocol';
import type { WorkspaceFilePick } from '../../../shared/protocol';
import { getWorkspaceProblems } from '../../workspace-problems';
import { asRecord } from '../../sidebar-provider-utils';
import { getRelativePath } from '../../util/path';
import type { RestProxyCallbacks } from '../types';
import type { SessionCatalog } from '../session-catalog';
import {
  parseWorkspaceFileRequest,
  isWorkspaceFilePickRequest,
  parseWorkspaceResolveRequest,
} from '../request-parsers';
import type { RouteContext, RouteHandler } from '../request-context';

/** Clipboard text can arrive with CRLF on one side and LF on the other. */
function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

/**
 * Answered from state the host already holds, without touching the terminal
 * or clipboard. Terminal matches need a plain-text clipboard, since a
 * terminal copy carries no rich formats while editors and browsers add them.
 */
function matchCopiedSelection(
  callbacks: Pick<RestProxyCallbacks, 'contextProvider'>,
  text: string,
  plainTextOnly: boolean
) {
  const pasted = normalizeLineEndings(text);
  const editor = vscode.window.activeTextEditor;
  if (
    editor &&
    !editor.selection.isEmpty &&
    normalizeLineEndings(editor.document.getText(editor.selection)) === pasted
  ) {
    const uri = editor.document.uri;
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    // A file reference cannot carry unsaved buffer contents to the model.
    if (editor.document.isDirty) return null;
    if (!editor.document.isUntitled && folder) {
      return {
        type: 'file' as const,
        file: {
          path: uri.fsPath,
          relativePath: getRelativePath(uri, folder),
          type: 'file' as const,
          lineRanges: getSelectionRangesFromEditorContext({
            startLine: editor.selection.start.line + 1,
            endLine: editor.selection.end.line + (editor.selection.end.character === 0 ? 0 : 1),
          }),
        },
      };
    }
  }

  const selection = plainTextOnly ? callbacks.contextProvider.findTerminalText?.(text) : null;
  return selection ? { type: 'terminal' as const, selection } : null;
}

async function pickWorkspaceFile(
  callbacks: Pick<RestProxyCallbacks, 'contextProvider'>
): Promise<WorkspaceFilePick | null> {
  const result = await vscode.window.showOpenDialog({
    canSelectMany: false,
    canSelectFiles: true,
    canSelectFolders: false,
    title: 'Select Ralph plan document',
  });
  const selected = result?.[0];
  if (!selected) return null;

  const workspaceFolder = vscode.workspace.getWorkspaceFolder(selected);
  const workspaceDirectory = workspaceFolder
    ? callbacks.contextProvider.getOpenWorkspaceRoot(workspaceFolder.uri.fsPath)
    : null;
  if (!workspaceFolder || !workspaceDirectory) {
    throw new Error('Selected file is outside the open workspace folders');
  }
  return {
    path: getRelativePath(selected, workspaceFolder),
    workspaceDirectory,
  };
}

export function matchCitation(
  {
    payload,
    method,
    requestGeneration,
    requestPathname,
    requestSignal,
  }: Pick<
    RouteContext,
    'payload' | 'method' | 'requestGeneration' | 'requestPathname' | 'requestSignal'
  >,
  callbacks: Pick<RestProxyCallbacks, 'contextProvider' | 'postApiResponse'>,
  catalog: Pick<SessionCatalog, 'getCurrentWorkspaceResolutionRoot' | 'requireOpenWorkspaceRoot'>,
  authorize: SessionCatalog['authorizeSessionDirectory']
): RouteHandler | undefined {
  if (
    method === 'POST' &&
    (requestPathname === VARRO_API_ENDPOINTS.citationPaths ||
      requestPathname === VARRO_API_ENDPOINTS.citationSymbols)
  )
    return async () => {
      const symbolRequest = requestPathname === VARRO_API_ENDPOINTS.citationSymbols;
      const body = asRecord(payload.body);
      const paths = symbolRequest ? body?.symbols : body?.paths;
      if (
        !Array.isArray(paths) ||
        paths.length > (symbolRequest ? 32 : 64) ||
        !paths.every(
          (path): path is string =>
            typeof path === 'string' &&
            path.length > 0 &&
            path.length <= (symbolRequest ? 128 : 4096)
        )
      )
        throw new Error(symbolRequest ? 'Invalid citation symbols' : 'Invalid citation paths');
      const requestedDirectory = body?.directory;
      const sessionID = body?.sessionID;
      if (
        requestedDirectory !== undefined &&
        (typeof requestedDirectory !== 'string' ||
          !requestedDirectory.trim() ||
          requestedDirectory.length > 4096)
      )
        throw new Error('Invalid citation directory');
      if (sessionID !== undefined && !isSafePersistedSessionId(sessionID))
        throw new Error('Invalid citation session');
      const directory =
        typeof requestedDirectory === 'string'
          ? requestedDirectory
          : catalog.getCurrentWorkspaceResolutionRoot();
      if (directory) {
        if (typeof sessionID === 'string') {
          if (!(await authorize(sessionID, directory)))
            throw new Error('Session workspace folder is not open');
        } else catalog.requireOpenWorkspaceRoot(directory);
      }
      const data = symbolRequest
        ? await callbacks.contextProvider.resolveCitationSymbols(
            paths,
            directory ?? undefined,
            requestSignal
          )
        : await callbacks.contextProvider.validateCitationPaths(
            paths,
            directory ?? undefined,
            requestSignal
          );
      requestSignal?.throwIfAborted();
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  return undefined;
}

export function matchWorkspace(
  { payload, method, requestGeneration, requestPathname, scopedWorkspaceDirectory }: RouteContext,
  callbacks: Pick<
    RestProxyCallbacks,
    'postApiResponse' | 'contextProvider' | 'hideTransferredSession'
  >,
  catalog: Pick<SessionCatalog, 'getCurrentWorkspaceResolutionRoot' | 'getOpenWorkspaceRoots'>
): RouteHandler | undefined {
  // These paths arrive from the webview, so they stay confined to the
  // workspace - the extension host must not be a read primitive for
  // arbitrary local files.
  const workspaceFileRequest = parseWorkspaceFileRequest(method, payload.path);
  if (method === 'GET' && payload.path === VARRO_API_ENDPOINTS.workspaceProblems)
    return () => {
      const data = getWorkspaceProblems(catalog.getCurrentWorkspaceResolutionRoot());
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };
  if (workspaceFileRequest)
    return async () => {
      const data = await callbacks.contextProvider.readFile(workspaceFileRequest.path, {
        restrictToWorkspace: true,
        workspaceDirectory: catalog.getCurrentWorkspaceResolutionRoot(),
      });
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  const workspaceResolveRequest = parseWorkspaceResolveRequest(method, payload.path);
  if (workspaceResolveRequest)
    return async () => {
      const data = await callbacks.contextProvider.resolvePath(workspaceResolveRequest.path, {
        restrictToWorkspace: true,
        workspaceDirectory: catalog.getCurrentWorkspaceResolutionRoot(),
        allowSiblingWorkspaceFolders: true,
      });
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  if (method === 'POST' && payload.path === VARRO_API_ENDPOINTS.copiedSelectionMatch)
    return () => {
      const body = asRecord(payload.body);
      const text = body?.text;
      if (typeof text !== 'string' || !text.trim() || text.length > 256 * 1024) {
        throw new Error('Invalid copied selection text');
      }
      const data = matchCopiedSelection(callbacks, text, body?.plainTextOnly === true);
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  if (isWorkspaceFilePickRequest(method, payload.path))
    return async () => {
      const data = await pickWorkspaceFile(callbacks);
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  if (method === 'POST' && requestPathname === VARRO_API_ENDPOINTS.sessionTransferHide)
    return async () => {
      const sessionID = asRecord(payload.body)?.sessionID;
      if (!isSafePersistedSessionId(sessionID)) throw new Error('Invalid session ID');
      const roots = scopedWorkspaceDirectory
        ? [scopedWorkspaceDirectory]
        : catalog.getOpenWorkspaceRoots();
      if (!(await callbacks.hideTransferredSession?.(sessionID, roots))) {
        throw new Error('404 Transferred session not found');
      }
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data: true });
    };

  return undefined;
}
