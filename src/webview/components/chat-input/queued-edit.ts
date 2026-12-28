import type { Setter } from 'solid-js';
import { untrack } from 'solid-js';
import { storePath } from '@solidjs/signals';
import {
  state,
  currentDraftKey,
  readLatestDraftText,
  replaceQueuedMessage,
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
import type { QueuedMessage } from '../../lib/app-state-types';
import { getQueuedAttachmentSnapshot } from '../../hooks/session/session-send';
import { describeDraft } from '../../lib/unconfirmed-send';
import { postMessage } from '../../lib/bridge';
import { type MessageEditContext } from '../../lib/message-edit-state';
import { isSamePath } from '../../lib/path-display';
import {
  getSelectionRangesFromEditorContext,
  mergeContextFile,
} from '../../../shared/context-files';
import { type QueuedMessageItem } from './QueuedMessages';
import { steeringQueuedMessageIds } from './queued-steer';
import {
  queuedMessageEdit,
  dispatchingQueuedMessageId,
  canEditQueuedMessage,
  activeContextEnabled,
  createAttachmentID,
} from './composer-context';
import { normalizeEditFiles, applyEditContext } from './edit-context';

/** The document chip represents this file separately from the editable attachments. */
function autoAttachedFile(queued: QueuedMessage) {
  const context = queued.queuedContext;
  const active = context?.editorContext.activeFile;
  if (!active || !context.currentDocumentEnabled) return;
  const path = context.autoAttachedFilePath;
  return queued.droppedFiles?.find((file) => {
    if (!isSamePath(file.path, path ?? active.path)) return false;
    if (path) return true;
    // Older queues have no explicit provenance. Generated files had no sequence.
    const ranges = getSelectionRangesFromEditorContext(context.editorContext.selection);
    return (
      file.attachmentSequence === undefined &&
      JSON.stringify(file.lineRanges ?? []) === JSON.stringify(ranges)
    );
  });
}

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

  function savePausedEditBeforeSwitch(id: string) {
    // Read the outgoing tray in the route transaction, before Solid publishes the last edit.
    setState((draft) => {
      const queued = draft.queuedMessages.find((item) => item.id === id);
      if (!queued?.paused || queued.sessionId !== composerSessionId() || !ownsQueuedMessage(queued))
        return;

      const text = readLatestDraftText();
      if (
        !text.trim() &&
        !draft.droppedFiles.length &&
        !draft.clipboardImages.length &&
        !draft.nativePdfs.length &&
        !draft.terminalSelection &&
        !draft.attachedDiagnostics
      )
        return;

      // Keep the row's captured context, even if the editor or model changed since Cmd+S.
      const attachments = getQueuedAttachmentSnapshot(draft);
      const context = queued.queuedContext;
      const currentDocumentEnabled = activeContextEnabled(queued.sessionId);
      const automatic = autoAttachedFile(queued);
      if (
        text === queued.text &&
        (!context || context.currentDocumentEnabled === currentDocumentEnabled)
      ) {
        const original = describeDraft(
          '',
          getQueuedAttachmentSnapshot({
            ...queued,
            droppedFiles: (queued.droppedFiles ?? []).filter((file) => file !== automatic),
            clipboardImages: queued.clipboardImages ?? [],
            terminalSelection: queued.terminalSelection ?? null,
          })
        );
        const current = describeDraft('', attachments);
        if (current.saved === original.saved && current.held === original.held) return;
      }

      const { messageId, ...revision } = queued;
      // The host keeps the previous attempt's message ID for the same queue ID.
      if (messageId) revision.id = createAttachmentID();
      if (context && currentDocumentEnabled !== context.currentDocumentEnabled) {
        revision.queuedContext = {
          ...context,
          currentDocumentEnabled,
          autoAttachedFilePath: undefined,
        };
      } else if (automatic && context) {
        const files = attachments.droppedFiles ?? [];
        const index = files.findIndex((file) => isSamePath(file.path, automatic.path));
        if (index < 0) files.push(automatic);
        else {
          files[index] = mergeContextFile(files[index], automatic);
          revision.queuedContext = { ...context, autoAttachedFilePath: undefined };
        }
      }
      replaceQueuedMessage(queued.id, { ...revision, ...attachments, text });
    });
  }

  function finishQueuedMessageEdit(reason: 'cancel' | 'switch') {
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
    if (reason === 'switch') savePausedEditBeforeSwitch(edit.id);
    setQueuedMessageEdit(null);
    queuedEditDraftKey = null;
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
      const automatic = autoAttachedFile(queued);
      const files = (queued.droppedFiles ?? []).filter((file) => file !== automatic);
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
  return {
    applyComposerEditState,
    cancelQueuedMessageEdit: () => finishQueuedMessageEdit('cancel'),
    editQueuedMessage,
    leaveQueuedMessageEdit: () => finishQueuedMessageEdit('switch'),
  };
}
