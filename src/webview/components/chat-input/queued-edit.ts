import type { Setter } from 'solid-js';
import { untrack } from 'solid-js';
import { storePath } from '@solidjs/signals';
import {
  state,
  currentDraftKey,
  writeOwnedDraft,
  setState,
  resetPastedImageIndex,
  clearClipboardImages,
  clearNativePdfs,
  clearContextFiles,
  setQueuedMessageEdit,
  overrideCurrentDocumentEnabledForSession,
  stripClipboardImagePlaceholders,
} from '../../lib/state';
import { postMessage } from '../../lib/bridge';
import { type MessageEditContext } from '../../lib/message-edit-state';
import { isSamePath } from '../../lib/path-display';
import { getSelectionRangesFromEditorContext } from '../../../shared/context-files';
import { type QueuedMessageItem } from './QueuedMessages';
import { steeringQueuedMessageIds } from './queued-steer';
import {
  queuedMessageEdit,
  dispatchingQueuedMessageId,
  canEditQueuedMessage,
  activeContextEnabled,
} from './composer-context';
import { normalizeEditFiles, applyEditContext } from './edit-context';

interface EditingOptions {
  ownsQueuedMessage: (item: (typeof state.queuedMessages)[number]) => boolean;
  composerSessionId: () => string | null;
  invalidatePendingPdfAttachments: () => void;
  restoreQueuedEditCurrentDocument: (() => void) | null;
  setHistoryIndex: Setter<number | null>;
  setHistoryDraft: Setter<string>;
  setCompletionIndex: Setter<number>;
  setSuppressCompletion: Setter<boolean>;
  setComposerValue: (value: string) => void;
}
export function createQueuedEdit(options: EditingOptions) {
  const {
    ownsQueuedMessage,
    composerSessionId,
    invalidatePendingPdfAttachments,
    setHistoryIndex,
    setHistoryDraft,
    setCompletionIndex,
    setSuppressCompletion,
    setComposerValue,
  } = options;

  /**
   * Applies an edit/restore snapshot as one unit. The image cap can discard
   * attachments the snapshot's text still references, so the markers for those
   * are blanked here rather than left pointing at nothing.
   */
  function applyComposerEditState(
    context: MessageEditContext,
    text: string,
    files = normalizeEditFiles(context.files, false)
  ) {
    const droppedImages = applyEditContext(context, files);
    setComposerValue(stripClipboardImagePlaceholders(text, droppedImages));
  }

  // Remount restores the owner once; editQueuedMessage records subsequent edits.
  let queuedEditDraftKey: string | null = untrack(() =>
    state.queuedMessageEdit?.sessionId === composerSessionId() ? currentDraftKey() : null
  );
  function cancelQueuedMessageEdit() {
    const edit = queuedMessageEdit();
    if (!edit) return;
    if (
      (queuedEditDraftKey && queuedEditDraftKey !== currentDraftKey()) ||
      edit.sessionId !== composerSessionId()
    ) {
      if (queuedEditDraftKey && queuedEditDraftKey !== currentDraftKey()) {
        writeOwnedDraft(queuedEditDraftKey, '');
      }
      setQueuedMessageEdit(null);
      queuedEditDraftKey = null;
      return;
    }
    (() => {
      setQueuedMessageEdit(null);
      setHistoryIndex(null);
      setHistoryDraft('');
      setCompletionIndex(0);
      setSuppressCompletion(false);
      clearContextFiles();
      setState(storePath('terminalSelection', null));
      setState(storePath('attachedDiagnostics', null));
      setState(storePath('inlineProblems', []));
      clearClipboardImages();
      clearNativePdfs();
      invalidatePendingPdfAttachments();
      resetPastedImageIndex();
      setComposerValue('');
    })();
    postMessage({ type: 'files/clear' });
    postMessage({ type: 'terminal-selection/clear' });
  }

  function editQueuedMessage(item: QueuedMessageItem) {
    const queued = state.queuedMessages.find((message) => message.id === item.id);
    if (
      !queued ||
      !ownsQueuedMessage(queued) ||
      queued.sessionId !== composerSessionId() ||
      !canEditQueuedMessage() ||
      dispatchingQueuedMessageId() === queued.id ||
      steeringQueuedMessageIds().has(queued.id)
    ) {
      return;
    }

    (() => {
      setHistoryIndex(null);
      setHistoryDraft('');
      setCompletionIndex(0);
      setSuppressCompletion(false);
      const queuedContext = queued.queuedContext;
      if (
        queuedContext &&
        activeContextEnabled(queued.sessionId) !== queuedContext.currentDocumentEnabled
      ) {
        options.restoreQueuedEditCurrentDocument?.();
        options.restoreQueuedEditCurrentDocument = overrideCurrentDocumentEnabledForSession(
          queued.sessionId,
          queuedContext.currentDocumentEnabled
        );
      }
      const autoAttachedFile = queuedContext?.editorContext.activeFile;
      const autoAttachedPath = queuedContext?.autoAttachedFilePath;
      const files = (queued.droppedFiles ?? []).filter((file) => {
        if (!autoAttachedFile || !queuedContext?.currentDocumentEnabled) return true;
        if (!isSamePath(file.path, autoAttachedPath ?? autoAttachedFile.path)) return true;
        if (autoAttachedPath) return false;
        // Queues saved before auto-attachment provenance was recorded have no
        // sequence on their generated file. Keep explicitly attached files.
        const ranges = getSelectionRangesFromEditorContext(queuedContext.editorContext.selection);
        return (
          file.attachmentSequence !== undefined ||
          JSON.stringify(file.lineRanges ?? []) !== JSON.stringify(ranges)
        );
      });
      queuedEditDraftKey = currentDraftKey();
      applyComposerEditState(
        {
          files,
          images: queued.clipboardImages ?? [],
          pdfs: queued.nativePdfs ?? [],
          terminalSelection: queued.terminalSelection ?? null,
          inlineProblems: queued.inlineProblems,
        },
        queued.text
      );
      setState(storePath('attachedDiagnostics', queued.attachedDiagnostics ?? null));
      setQueuedMessageEdit({ id: queued.id, sessionId: queued.sessionId });
    })();
  }
  return { applyComposerEditState, cancelQueuedMessageEdit, editQueuedMessage };
}
