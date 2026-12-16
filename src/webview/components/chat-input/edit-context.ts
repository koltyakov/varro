import { storePath } from '@solidjs/signals';
import type { DroppedFile } from '../../../shared/protocol';
import { cloneInlineProblems } from '../../lib/editor-problems';
import {
  state,
  inputText,
  setState,
  replaceClipboardImages,
  replaceNativePdfs,
  replaceContextFiles,
} from '../../lib/state';
import { type MessageEditContext } from '../../lib/message-edit-state';
import { getLeafPathName, isSamePath } from '../../lib/path-display';

export function captureEditDraftBackup(): MessageEditContext & { text: string } {
  return {
    text: inputText(),
    files: state.droppedFiles.map((file) => ({ ...file })),
    images: state.clipboardImages.map((image) => ({ ...image })),
    pdfs: state.nativePdfs.map((pdf) => ({ ...pdf })),
    terminalSelection: state.terminalSelection ? { ...state.terminalSelection } : null,
    inlineProblems: state.inlineProblems.length
      ? cloneInlineProblems(state.inlineProblems)
      : undefined,
    attachedDiagnostics: state.attachedDiagnostics
      ? {
          ...state.attachedDiagnostics,
          diagnostics: state.attachedDiagnostics.diagnostics.map((d) => ({ ...d })),
        }
      : undefined,
  };
}

export function normalizeEditFiles(files: DroppedFile[], mergeWholeFileIntoActiveContext: boolean) {
  const activeFile = state.editorContext.activeFile;
  return files.flatMap((file) => {
    const matchesActiveFile =
      activeFile &&
      file.type === 'file' &&
      (isSamePath(file.path, activeFile.path) ||
        isSamePath(file.path, activeFile.relativePath) ||
        isSamePath(file.relativePath, activeFile.relativePath) ||
        [file.path, file.relativePath].some((path) => {
          const normalizedPath = path.replace(/^\.\//, '');
          return (
            !normalizedPath.includes('/') &&
            !normalizedPath.includes('\\') &&
            isSamePath(normalizedPath, getLeafPathName(activeFile.relativePath))
          );
        }));
    if (!matchesActiveFile) return [file];
    if (mergeWholeFileIntoActiveContext && !file.lineRanges?.length) return [];
    return [{ ...file, path: activeFile.path, relativePath: activeFile.relativePath }];
  });
}

export function applyEditContext(context: MessageEditContext, files: DroppedFile[]) {
  setState(storePath('attachedDiagnostics', context.attachedDiagnostics ?? null));
  setState(storePath('inlineProblems', cloneInlineProblems(context.inlineProblems)));
  replaceContextFiles(files);
  const droppedImages = replaceClipboardImages(context.images);
  replaceNativePdfs(context.pdfs ?? []);
  setState(
    storePath(
      'terminalSelection',
      context.terminalSelection ? { ...context.terminalSelection } : null
    )
  );
  return droppedImages;
}
