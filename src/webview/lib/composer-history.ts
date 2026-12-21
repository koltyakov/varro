import type { DroppedFile, InlineProblemAttachment } from '../../shared/protocol';
import { cloneInlineProblems } from './editor-problems';
import type { AttachedDiagnostics, ClipboardImage, NativePdfAttachment } from './app-state-types';

export type ComposerSnapshot = {
  text: string;
  caret: number;
  pastedPath?: string;
  files: DroppedFile[];
  images: ClipboardImage[];
  pdfs?: NativePdfAttachment[];
  problems?: AttachedDiagnostics | null;
  inlineProblems?: InlineProblemAttachment[];
  terminalSelection?: { text: string; terminalName: string } | null;
  pastedFileChips?: { path: string; ranges: string | null; text: string }[];
};

export type ComposerHistoryAction = 'undo' | 'redo';

type ComposerEditKind = 'insert' | 'delete' | 'replace' | 'attachments';

const DEFAULT_MAX_DEPTH = 200;
const DEFAULT_COALESCE_MS = 1000;

export function getComposerHistoryAction(event: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): ComposerHistoryAction | null {
  if (event.altKey) return null;
  const key = event.key.toLowerCase();
  if (key === 'z' && (event.metaKey || event.ctrlKey)) {
    return event.shiftKey ? 'redo' : 'undo';
  }
  if (key === 'y' && event.ctrlKey && !event.metaKey && !event.shiftKey) {
    return 'redo';
  }
  return null;
}

function getAttachmentSignature(snapshot: ComposerSnapshot): string {
  const fileSignature = snapshot.files
    .map((file) => `${file.path}\u0001${JSON.stringify(file.lineRanges ?? null)}`)
    .join('\u0001');
  const imageSignature = snapshot.images.map((image) => image.id).join('\u0001');
  const pdfSignature = (snapshot.pdfs ?? []).map((pdf) => pdf.id).join('\u0001');
  return `${fileSignature}\u0001${imageSignature}\u0001${pdfSignature}\u0001${JSON.stringify(snapshot.problems ?? null)}\u0001${JSON.stringify(snapshot.inlineProblems ?? [])}\u0001${JSON.stringify(snapshot.terminalSelection ?? null)}\u0001${JSON.stringify(snapshot.pastedFileChips ?? [])}`;
}

function cloneSnapshot(snapshot: ComposerSnapshot): ComposerSnapshot {
  const pdfs = snapshot.pdfs?.map((pdf) => ({
    ...pdf,
    contextFile: pdf.contextFile ? { ...pdf.contextFile } : undefined,
  }));
  return {
    text: snapshot.text,
    pastedPath: snapshot.pastedPath,
    inlineProblems: snapshot.inlineProblems?.length
      ? cloneInlineProblems(snapshot.inlineProblems)
      : undefined,
    caret: snapshot.caret,
    files: snapshot.files.map((file) => ({ ...file })),
    images: snapshot.images.map((image) => ({ ...image })),
    pdfs: pdfs?.length ? pdfs : undefined,
    problems: snapshot.problems
      ? { ...snapshot.problems, diagnostics: snapshot.problems.diagnostics.map((d) => ({ ...d })) }
      : undefined,
    terminalSelection: snapshot.terminalSelection ? { ...snapshot.terminalSelection } : undefined,
    pastedFileChips: snapshot.pastedFileChips?.map((chip) => ({ ...chip })),
  };
}

export function createComposerHistory(options?: {
  maxDepth?: number;
  coalesceMs?: number;
  now?: () => number;
}) {
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
  const coalesceMs = options?.coalesceMs ?? DEFAULT_COALESCE_MS;
  const now = options?.now ?? (() => Date.now());

  let stack: ComposerSnapshot[] = [{ text: '', caret: 0, files: [], images: [] }];
  let entryIds = [0];
  let nextEntryId = 1;
  let index = 0;
  let lastEditTime = 0;
  let lastEditKind: ComposerEditKind | null = null;
  let breakNextCoalesce = false;

  function reset(snapshot: ComposerSnapshot) {
    stack = [cloneSnapshot(snapshot)];
    entryIds = [nextEntryId++];
    index = 0;
    lastEditTime = 0;
    lastEditKind = null;
    breakNextCoalesce = false;
  }

  function record(snapshot: ComposerSnapshot) {
    const current = stack[index]!;
    const attachmentsChanged =
      getAttachmentSignature(snapshot) !== getAttachmentSignature(current) ||
      snapshot.images.some((image, imageIndex) => image.url !== current.images[imageIndex]?.url);

    const pathChanged = snapshot.pastedPath !== current.pastedPath;
    if (snapshot.text === current.text && !attachmentsChanged && !pathChanged) {
      // Caret-only movement: keep the entry but track the latest caret so
      // undo/redo restores where the user actually was.
      stack[index] = cloneSnapshot(snapshot);
      return entryIds[index]!;
    }

    // A new edit invalidates the redo tail.
    stack.length = index + 1;
    entryIds.length = index + 1;

    const delta = snapshot.text.length - current.text.length;
    const kind: ComposerEditKind =
      snapshot.text === current.text
        ? 'attachments'
        : delta > 0
          ? 'insert'
          : delta < 0
            ? 'delete'
            : 'replace';
    const isSingleCharEdit = Math.abs(delta) === 1;
    const time = now();
    const shouldCoalesce =
      index > 0 &&
      isSingleCharEdit &&
      (kind === 'insert' || kind === 'delete') &&
      kind === lastEditKind &&
      !attachmentsChanged &&
      !pathChanged &&
      !breakNextCoalesce &&
      time - lastEditTime <= coalesceMs;

    if (shouldCoalesce) {
      stack[index] = cloneSnapshot(snapshot);
    } else {
      stack.push(cloneSnapshot(snapshot));
      entryIds.push(nextEntryId++);
      index += 1;
      if (stack.length > maxDepth) {
        const overflow = stack.length - maxDepth;
        stack.splice(0, overflow);
        entryIds.splice(0, overflow);
        index -= overflow;
      }
    }

    lastEditTime = time;
    lastEditKind = kind;
    // Whitespace ends a typing run so undo works word-by-word.
    breakNextCoalesce =
      kind === 'insert' && isSingleCharEdit && /\s/.test(snapshot.text[snapshot.caret - 1] ?? '');
    return entryIds[index]!;
  }

  function replaceCurrent(snapshot: ComposerSnapshot) {
    stack[index] = cloneSnapshot(snapshot);
    lastEditTime = 0;
    lastEditKind = null;
    breakNextCoalesce = false;
  }

  function rewriteFrom(entryId: number, rewrite: (snapshot: ComposerSnapshot) => ComposerSnapshot) {
    const start = entryIds.indexOf(entryId);
    if (start === -1) return false;
    for (let entryIndex = start; entryIndex < stack.length; entryIndex += 1) {
      stack[entryIndex] = cloneSnapshot(rewrite(cloneSnapshot(stack[entryIndex]!)));
    }
    lastEditTime = 0;
    lastEditKind = null;
    breakNextCoalesce = false;
    return true;
  }

  function undo(): ComposerSnapshot | null {
    if (index === 0) return null;
    index -= 1;
    lastEditKind = null;
    breakNextCoalesce = false;
    return cloneSnapshot(stack[index]!);
  }

  function redo(): ComposerSnapshot | null {
    if (index >= stack.length - 1) return null;
    index += 1;
    lastEditKind = null;
    breakNextCoalesce = false;
    return cloneSnapshot(stack[index]!);
  }

  return {
    record,
    replaceCurrent,
    rewriteFrom,
    undo,
    redo,
    reset,
    breakCoalescing: () => {
      breakNextCoalesce = true;
    },
    canUndo: () => index > 0,
    canRedo: () => index < stack.length - 1,
  };
}
