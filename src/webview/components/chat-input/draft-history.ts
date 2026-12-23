import type { Accessor, Setter } from 'solid-js';
import { createEffect, createSignal, untrack } from 'solid-js';
import { storePath } from '@solidjs/signals';
import {
  createPastedText,
  isLargeTextPaste,
  pastedTextBytes,
  MAX_PASTED_TEXT_BYTES,
  MAX_PASTED_TEXT_TOTAL_BYTES,
} from '../../../shared/pasted-text';
import {
  createFollowupAttachment,
  type FollowupAttachment,
} from '../../../shared/followup-attachment';
import { writeStored } from '../../lib/state-storage';
import { draftProblemsKey } from '../../lib/input-draft-persistence';
import type { DroppedFile } from '../../../shared/protocol';
import { cloneInlineProblems } from '../../lib/editor-problems';
import {
  state,
  currentDraftKey,
  inputText,
  inputTextMutationVersion,
  setState,
  setInputText,
  addContextFile,
  replaceClipboardImages,
  replaceNativePdfs,
  replaceContextFiles,
} from '../../lib/state';
import { postMessage } from '../../lib/bridge';
import {
  createComposerHistory,
  type ComposerHistoryAction,
  type ComposerSnapshot,
} from '../../lib/composer-history';
import { showSessionActionFeedback } from '../chat/SessionActionFeedback';
import { type RichComposerPasteInsertion } from './RichComposerArea';
import { getInlineInsertionSuffix, shouldPadInlineInsertion } from './completion';
import { composerFiles } from './composer-context';

interface HistoryOptions {
  readonly richEditorRef: HTMLDivElement | undefined;
  composerSessionId: () => string | null;
  setHistoryIndex: Setter<number | null>;
  setHistoryDraft: Setter<string>;
  caretPosition: Accessor<number>;
  setCaretPosition: Setter<number>;
  setCompletionIndex: Setter<number>;
  setSuppressCompletion: Setter<boolean>;
}
export function createDraftHistory(options: HistoryOptions) {
  const {
    composerSessionId,
    setHistoryIndex,
    setHistoryDraft,
    caretPosition,
    setCaretPosition,
    setCompletionIndex,
    setSuppressCompletion,
  } = options;

  // Keep the exact pasted text with history so undo restores partial-line selections too.
  const pastedFileChipText = new Map<string, { ranges: string | null; text: string }>();
  const [pastedPath, setPastedPath] = createSignal<string>();
  // Keep a pasted leading path literal while the user edits the rest of the draft.
  function isPastedPath(text: string) {
    const path = pastedPath();
    return !!path && text.trimStart().split(/\s/, 1)[0] === path;
  }
  const [pendingCopiedSelectionPaste, setPendingCopiedSelectionPaste] = createSignal<{
    sessionId: string | null;
    mutationVersion: number;
    value: string;
    insertion: RichComposerPasteInsertion;
  } | null>(null);
  const pendingPasteInsertion = () => {
    const pending = pendingCopiedSelectionPaste();
    return pending &&
      pending.sessionId === composerSessionId() &&
      pending.mutationVersion === inputTextMutationVersion() &&
      pending.value === inputText()
      ? pending.insertion
      : undefined;
  };

  /** Attaches generated text, such as a plan, within the same limits as a paste. */
  function attachPlanText(name: string, text: string) {
    const size = pastedTextBytes(text);
    if (
      size > MAX_PASTED_TEXT_BYTES ||
      size +
        composerFiles().reduce((sum, file) => sum + pastedTextBytes(file.pastedText ?? ''), 0) >
        MAX_PASTED_TEXT_TOTAL_BYTES
    ) {
      showSessionActionFeedback(
        'The plan is too large to attach. The linked session still holds it.',
        'warning'
      );
      return null;
    }
    const file = { ...createPastedText(text), relativePath: name };
    addContextFile(file);
    return file;
  }

  function attachLargePaste(text: string, insertion: RichComposerPasteInsertion) {
    if (!isLargeTextPaste(text)) return;
    const size = pastedTextBytes(text);
    if (
      size > MAX_PASTED_TEXT_BYTES ||
      size +
        composerFiles().reduce((sum, file) => sum + pastedTextBytes(file.pastedText ?? ''), 0) >
        MAX_PASTED_TEXT_TOTAL_BYTES
    ) {
      showSessionActionFeedback(
        'This paste remains inline. Text attachments support 64 KB per paste and 256 KB per draft.',
        'warning'
      );
      return;
    }
    const file = createPastedText(text);
    const before = insertion.value.slice(0, insertion.start);
    const after = insertion.value.slice(insertion.end);
    const prefix = shouldPadInlineInsertion(before.at(-1)) ? ' ' : '';
    const suffix = after ? getInlineInsertionSuffix(`${before}${after}`, before.length) : '';
    const replacement = `${prefix}@${file.relativePath}${suffix}`;
    applyingComposerHistory = true;
    try {
      (() => {
        addContextFile(file);
        setInputText(`${before}${replacement}${after}`);
        setCaretPosition(before.length + replacement.length);
      })();
      setState((draft) => {
        composerHistory.replaceCurrent(
          captureComposerSnapshot(
            `${before}${replacement}${after}`,
            before.length + replacement.length,
            draft
          )
        );
      });
    } finally {
      applyingComposerHistory = false;
    }
  }

  function captureComposerSnapshot(
    text = inputText(),
    caret = caretPosition(),
    source = state
  ): ComposerSnapshot {
    return {
      text,
      caret,
      pastedPath: isPastedPath(text) ? pastedPath() : undefined,
      files: source.droppedFiles.map((file) => ({
        ...file,
        ...(file.lineRanges && { lineRanges: file.lineRanges.map((range) => ({ ...range })) }),
      })),
      images: source.clipboardImages.map((image) => ({ ...image })),
      pdfs: source.nativePdfs.map((pdf) => ({
        ...pdf,
        ...(pdf.contextFile && { contextFile: { ...pdf.contextFile } }),
      })),
      problems: source.attachedDiagnostics
        ? {
            ...source.attachedDiagnostics,
            diagnostics: source.attachedDiagnostics.diagnostics.map((diagnostic) => ({
              ...diagnostic,
            })),
          }
        : null,
      inlineProblems: cloneInlineProblems(source.inlineProblems),
      terminalSelection: source.terminalSelection ? { ...source.terminalSelection } : null,
      pastedFileChips: [...pastedFileChipText].map(([path, pasted]) => ({ path, ...pasted })),
    };
  }

  function attachChatAnnotation(file: DroppedFile) {
    const totalBytes = composerFiles().reduce(
      (sum, item) => sum + pastedTextBytes(item.pastedText ?? ''),
      pastedTextBytes(file.pastedText ?? '')
    );
    if (totalBytes > MAX_PASTED_TEXT_TOTAL_BYTES) {
      throw new Error('Annotations and pasted text are limited to 256 KB per draft.');
    }
    (() => {
      const text = inputText();
      const prefix = shouldPadInlineInsertion(text.at(-1)) ? ' ' : '';
      const nextText = `${text}${prefix}@${file.relativePath} `;
      addContextFile(file);
      setInputText(nextText);
      setCaretPosition(nextText.length);
    })();
    queueMicrotask(() => options.richEditorRef?.focus({ preventScroll: true }));
  }

  /** Inserts a follow-up chip at the caret, or attaches it when there is no draft caret to use. */
  function attachFollowup(action: FollowupAttachment, inline: boolean) {
    const file = createFollowupAttachment(action);
    if (composerFiles().some((item) => item.pastedText === file.pastedText)) {
      showSessionActionFeedback('This follow-up is already in the prompt', 'warning');
      return;
    }
    const totalBytes = composerFiles().reduce(
      (sum, item) => sum + pastedTextBytes(item.pastedText ?? ''),
      pastedTextBytes(file.pastedText ?? '')
    );
    if (totalBytes > MAX_PASTED_TEXT_TOTAL_BYTES) {
      showSessionActionFeedback(
        'Follow-ups and pasted text are limited to 256 KB per draft.',
        'warning'
      );
      return;
    }
    const text = inputText();
    addContextFile(file);
    // Like a pasted image, an empty draft keeps the chip in the attachment strip.
    if (!inline || !text.trim()) return;
    const caret = Math.min(caretPosition(), text.length);
    const before = text.slice(0, caret);
    const prefix = shouldPadInlineInsertion(before.at(-1)) ? ' ' : '';
    const insertion = `${prefix}@${file.relativePath}${getInlineInsertionSuffix(text, caret)}`;
    setInputText(`${before}${insertion}${text.slice(caret)}`);
    setCaretPosition(caret + insertion.length);
    queueMicrotask(() => options.richEditorRef?.focus({ preventScroll: true }));
  }

  const composerHistory = createComposerHistory();
  createEffect(
    () => (state.inlineProblems.length ? cloneInlineProblems(state.inlineProblems) : null),
    (problems) => {
      writeStored(draftProblemsKey(currentDraftKey()), problems);
    }
  );
  let applyingComposerHistory = false;
  composerHistory.reset(untrack(captureComposerSnapshot));

  function applyComposerHistoryAction(action: ComposerHistoryAction) {
    const snapshot = action === 'undo' ? composerHistory.undo() : composerHistory.redo();
    if (!snapshot) return;

    const removedFilePaths = state.droppedFiles
      .filter((file) => !snapshot.files.some((item) => item.path === file.path))
      .map((file) => file.path);
    const clearsTerminalSelection = !!state.terminalSelection && !snapshot.terminalSelection;

    applyingComposerHistory = true;
    try {
      pastedFileChipText.clear();
      for (const { path, ranges, text } of snapshot.pastedFileChips ?? []) {
        pastedFileChipText.set(path, { ranges, text });
      }
      (() => {
        setHistoryIndex(null);
        setHistoryDraft('');
        setInputText(snapshot.text);
        setPastedPath(snapshot.pastedPath);
        setCaretPosition(snapshot.caret);
        replaceContextFiles(snapshot.files);
        replaceClipboardImages(snapshot.images);
        replaceNativePdfs(snapshot.pdfs ?? []);
        setState(storePath('attachedDiagnostics', snapshot.problems ?? null));
        setState(storePath('inlineProblems', cloneInlineProblems(snapshot.inlineProblems)));
        setState(
          storePath(
            'terminalSelection',
            snapshot.terminalSelection ? { ...snapshot.terminalSelection } : null
          )
        );
        setCompletionIndex(0);
        setSuppressCompletion(false);
      })();
    } finally {
      applyingComposerHistory = false;
    }

    for (const path of removedFilePaths) {
      postMessage({ type: 'files/remove', payload: { path } });
    }
    if (clearsTerminalSelection) postMessage({ type: 'terminal-selection/clear' });
  }
  return {
    pastedFileChipText,
    isPastedPath,
    setPastedPath,
    pendingCopiedSelectionPaste,
    setPendingCopiedSelectionPaste,
    pendingPasteInsertion,
    attachPlanText,
    attachLargePaste,
    captureComposerSnapshot,
    attachChatAnnotation,
    attachFollowup,
    composerHistory,
    applyComposerHistoryAction,
    get applyingComposerHistory() {
      return applyingComposerHistory;
    },
    set applyingComposerHistory(value: boolean) {
      applyingComposerHistory = value;
    },
  };
}
