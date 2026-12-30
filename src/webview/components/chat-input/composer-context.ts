import { storePath } from '@solidjs/signals';
import { normalizeWorkspaceIdentity } from '../../../shared/workspace-path';
import {
  state,
  inputText,
  setState,
  removeClipboardImage,
  removeNativePdf,
  getCurrentDocumentEnabled,
  getSessionTreeRootId,
  getSessionTreeIds,
  setSessionUsageLimit,
} from '../../lib/state';
import { postMessage } from '../../lib/bridge';
import { abortSession } from '../../hooks/useOpenCode';
import { type RichComposerPasteInsertion } from './RichComposerArea';
import { getLeadingSlashCommand } from './completion';

export function composerFiles() {
  return state.droppedFiles;
}

export function composerClipboardImages() {
  return state.clipboardImages;
}

export function composerNativePdfs() {
  return state.nativePdfs;
}

export function removeClipboardImageWithCleanup(id: string) {
  const path = state.clipboardImages.find((image) => image.id === id)?.contextFile?.path;
  removeClipboardImage(id);
  if (path) {
    postMessage({
      type: 'images/release',
      payload: { paths: [path], deferred: false },
    });
  }
}

export function removeNativePdfWithCleanup(id: string) {
  const path = state.nativePdfs.find((pdf) => pdf.id === id)?.contextFile?.path;
  removeNativePdf(id);
  if (path) {
    postMessage({
      type: 'images/release',
      payload: { paths: [path], deferred: false },
    });
  }
}

export function composerSelection() {
  return state.editorContext.selection;
}

export function composerTerminalSelection() {
  return state.terminalSelection;
}

export function composerActiveFile() {
  return state.editorContext.activeFile;
}

export function queuedMessageEdit() {
  return state.queuedMessageEdit;
}

export function dispatchingQueuedMessageId() {
  return state.queuedMessageDispatchingId;
}

export function failedQueuedMessageIds() {
  return new Set(state.failedQueuedMessageIds);
}

export function canEditQueuedMessage() {
  return (
    inputText().length === 0 &&
    state.droppedFiles.length === 0 &&
    state.clipboardImages.length === 0 &&
    state.nativePdfs.length === 0 &&
    !state.terminalSelection &&
    !state.attachedDiagnostics
  );
}

export function activeContextEnabled(sessionId?: string | null) {
  return getCurrentDocumentEnabled(sessionId);
}

export function getSessionTreeIdsForSession(sessionId: string | null | undefined) {
  if (!sessionId) return [];
  const rootId = getSessionTreeRootId(sessionId) || sessionId;
  const treeIds = getSessionTreeIds(rootId);
  return treeIds.length > 0 ? treeIds : [sessionId];
}

export function clearUsageLimitsForSessionTree(sessionId: string | null | undefined) {
  for (const id of getSessionTreeIdsForSession(sessionId)) {
    setSessionUsageLimit(id, null);
  }
}

export function isAbortSlashCommand(text: string) {
  const command = getLeadingSlashCommand(text);
  return !!command && !command.args && (command.name === 'abort' || command.name === 'stop');
}

export function requestAbortSession() {
  void abortSession(undefined, { hold: true }).catch(() => {});
}

export const pendingWorkspacePath = () => state.pendingWorkspaceSelectionPath;

export const setPendingWorkspacePath = (path: string | null) =>
  setState(storePath('pendingWorkspaceSelectionPath', path));

export function getFileSearchScopeKey() {
  return JSON.stringify({
    primary: normalizeWorkspaceIdentity(state.editorContext.workspacePath),
    folders: (state.editorContext.workspaceFolders ?? []).map((folder) => [
      folder.name,
      normalizeWorkspaceIdentity(folder.path),
    ]),
  });
}

export function getPastedImageFilename(index: number) {
  return `Image ${index}`;
}

/**
 * Removes the exact span the paste inserted, identified by its recorded offset
 * rather than by searching for its text - a composer that already contained the
 * same mention would otherwise lose the wrong copy. Any edit since the paste
 * (the value no longer matches the snapshot) leaves the text untouched.
 */
export function withdrawPastedText(
  insertion: RichComposerPasteInsertion,
  setValue: (value: string) => void,
  setCaret: (caret: number) => void
) {
  if (!insertion.text || inputText() !== insertion.value) return;
  if (insertion.value.slice(insertion.start, insertion.end) !== insertion.text) return;
  setValue(insertion.value.slice(0, insertion.start) + insertion.value.slice(insertion.end));
  setCaret(insertion.start);
}

export function clickedOutside(target: Node | null, trigger?: HTMLElement, popup?: HTMLElement) {
  if (!target) return true;
  if (trigger?.contains(target)) return false;
  if (popup?.contains(target)) return false;
  return true;
}

export function createAttachmentID() {
  if (globalThis.crypto !== undefined && 'randomUUID' in globalThis.crypto) {
    return globalThis.crypto.randomUUID();
  }
  return `img-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
