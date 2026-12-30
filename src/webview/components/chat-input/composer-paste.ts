import type { Accessor, Setter } from 'solid-js';
import { storePath } from '@solidjs/signals';
import type { DroppedFile } from '../../../shared/protocol';
import {
  state,
  inputText,
  inputTextMutationVersion,
  setState,
  setInputText,
  nextPastedImageIndex,
  setNextPastedImageIndex,
  addClipboardImages,
  MAX_CLIPBOARD_IMAGES,
  MAX_CLIPBOARD_IMAGE_SIZE,
  addContextFile,
} from '../../lib/state';
import { client } from '../../lib/client';
import type { ClipboardImage } from '../../lib/app-state-types';
import { reserveAttachmentSequence } from '../../lib/attachment-order';
import { isAbsolutePath, isSamePath } from '../../lib/path-display';
import { splitExternalLinkText } from '../../lib/external-link';
import { isLargeTextPaste } from '../../../shared/pasted-text';
import {
  formatContextLineRanges,
  subtractContextLineRanges,
  TERMINAL_SELECTION_MARKER,
} from '../../../shared/context-files';
import { type ComposerSnapshot } from '../../lib/composer-history';
import { preloadInlineImageDimensions } from '../InlineMessageImage';
import { showComposerNotice } from './ComposerNotice';
import { type RichComposerPasteInsertion } from './RichComposerArea';
import { getInlineInsertionSuffix, shouldPadInlineInsertion } from './completion';
import { readFileAsDataUrl } from './drop-paths';
import {
  getPastedContextFiles,
  getPromptTextWithoutContextReferences,
  resolvePastedMentionContextFiles,
} from './pasted-context';
import { logError } from '../../lib/log';
import { isPdfFile } from './composer-drop';
import {
  composerFiles,
  composerTerminalSelection,
  getPastedImageFilename,
  withdrawPastedText,
  createAttachmentID,
} from './composer-context';
import type { createDraftHistory } from './draft-history';

type StagedPastedImage = { url: string; mime: string; size: number; attachmentSequence?: number };

type PastedImageRejection = 'duplicate' | 'limit' | 'oversized' | 'unreadable';

const PASTED_IMAGE_DECODE_CONCURRENCY = 2;

const PASTED_IMAGE_READ_TIMEOUT_MS = 10_000;

// The host answers from memory in a few milliseconds; this only bounds a stalled host.
const COPIED_SELECTION_MATCH_TIMEOUT_MS = 150;

const POSSIBLE_MENTION = /(^|[\s(])@\S+/;

const MAX_PENDING_PASTE_TRANSACTIONS = 16;

const MAX_PENDING_PASTE_IMAGE_BYTES = MAX_CLIPBOARD_IMAGES * MAX_CLIPBOARD_IMAGE_SIZE;

export type PasteTransaction = {
  event: ClipboardEvent | null;
  sessionId: string | null;
  mutationVersion: number;
  value: string;
  pastedText: string;
  contextFiles: DroppedFile[];
  insertion: RichComposerPasteInsertion | null | undefined;
  start: number;
  end: number;
  historyEntry: number | null;
  images: Array<StagedPastedImage | null> | undefined;
  imageRejections: Set<PastedImageRejection>;
  imageFiles: File[];
  imageSequences: Map<File, number>;
  imageWorkStarted: boolean;
  mentions: Awaited<ReturnType<typeof resolvePastedMentionContextFiles>> | undefined;
};

function notifyPastedImageRejections(rejections: Set<PastedImageRejection>) {
  if (rejections.size === 0) return;

  let message: string;
  if (rejections.size > 1) {
    const reasons: string[] = [];
    if (rejections.has('duplicate')) reasons.push('already attached');
    if (rejections.has('limit')) reasons.push(`${MAX_CLIPBOARD_IMAGES}-image limit reached`);
    if (rejections.has('oversized')) {
      reasons.push(`larger than ${MAX_CLIPBOARD_IMAGE_SIZE / (1024 * 1024)} MB`);
    }
    if (rejections.has('unreadable')) reasons.push('could not be read');
    message = `Some images were not pasted: ${reasons.join(', ')}`;
  } else if (rejections.has('duplicate')) {
    message = 'This image is already attached';
  } else if (rejections.has('limit')) {
    message = `You can attach up to ${MAX_CLIPBOARD_IMAGES} images`;
  } else if (rejections.has('oversized')) {
    message = `Images must be ${MAX_CLIPBOARD_IMAGE_SIZE / (1024 * 1024)} MB or smaller`;
  } else {
    message = "Couldn't read the pasted image. Copy it again, or attach it as a file.";
  }

  showComposerNotice(message);
}

function mergeTransactionFiles(files: DroppedFile[], committedFiles: DroppedFile[]) {
  const next = files.map((file) => ({ ...file }));
  for (const file of committedFiles) {
    const index = next.findIndex((item) => isSamePath(item.path, file.path));
    if (index === -1) next.push({ ...file });
    else next[index] = { ...file };
  }
  return next;
}

function mergeTransactionImages(
  images: ComposerSnapshot['images'],
  committedImages: ComposerSnapshot['images']
) {
  const next = images.map((image) => ({ ...image }));
  for (const image of committedImages) {
    const index = next.findIndex((item) => item.id === image.id);
    if (index === -1) next.push({ ...image });
    else next[index] = { ...image };
  }
  return next;
}

function applyPasteTransactionText(
  snapshot: ComposerSnapshot,
  transaction: PasteTransaction,
  withdrawPastedMention: boolean,
  imageFilenames: string[]
) {
  const insertion = transaction.insertion;
  if (insertion === undefined) return snapshot;
  const start = Math.min(transaction.start, snapshot.text.length);
  const end = Math.min(transaction.end, snapshot.text.length);
  const insertedText = snapshot.text.slice(start, end);
  if (insertion && insertedText !== insertion.text) return snapshot;

  const sourceText = insertion && !withdrawPastedMention ? insertedText : '';
  const before = snapshot.text.slice(0, start);
  const after = snapshot.text.slice(end);
  const textWithoutMarker = `${before}${sourceText}${after}`;
  const marker = imageFilenames.map((filename) => `[${filename}]`).join(' ');
  const markerOffset = before.length + sourceText.length;
  const shouldInsertMarker = marker.length > 0 && insertion !== null;
  const prefix =
    shouldInsertMarker && shouldPadInlineInsertion(textWithoutMarker[markerOffset - 1]) ? ' ' : '';
  const suffix =
    shouldInsertMarker && markerOffset < textWithoutMarker.length
      ? getInlineInsertionSuffix(textWithoutMarker, markerOffset)
      : '';
  const replacement = `${sourceText}${prefix}${shouldInsertMarker ? marker : ''}${suffix}`;
  const nextText = `${before}${replacement}${after}`;
  const delta = replacement.length - (end - start);
  const nextCaret =
    snapshot.caret > end
      ? snapshot.caret + delta
      : snapshot.caret >= start
        ? start + replacement.length
        : snapshot.caret;
  return { ...snapshot, text: nextText, caret: nextCaret };
}
interface ClipboardOptions {
  readonly composerDisposed: boolean;
  composerSessionId: () => string | null;
  attachNativePdfFiles: (files: File[], sequences?: ReadonlyMap<File, number>) => Promise<void>;
  caretPosition: Accessor<number>;
  setCaretPosition: Setter<number>;
  pendingPasteTransactions: PasteTransaction[];
  pasteTransactionsByEvent: Map<ClipboardEvent, PasteTransaction>;
  currentPromptCanHandleImages: () => boolean;
  history: ReturnType<typeof createDraftHistory>;
}
export function createComposerPaste(options: ClipboardOptions) {
  const {
    composerSessionId,
    attachNativePdfFiles,
    caretPosition,
    setCaretPosition,
    pendingPasteTransactions,
    pasteTransactionsByEvent,
    currentPromptCanHandleImages,
  } = options;
  const {
    pastedFileChipText,
    pendingCopiedSelectionPaste,
    setPendingCopiedSelectionPaste,
    attachLargePaste,
    captureComposerSnapshot,
    composerHistory,
  } = options.history;

  const pastedImageDecodeQueues = Array.from({ length: PASTED_IMAGE_DECODE_CONCURRENCY }, () =>
    Promise.resolve()
  );
  let nextPastedImageDecodeQueue = 0;
  let pendingPasteImageBytes = 0;
  const preloadPastedImageDimensions = (url: string) => {
    const queueIndex = nextPastedImageDecodeQueue++ % pastedImageDecodeQueues.length;
    const operation = pastedImageDecodeQueues[queueIndex]!.then(() =>
      options.composerDisposed ? undefined : preloadInlineImageDimensions(url)
    );
    pastedImageDecodeQueues[queueIndex] = operation.catch(() => {});
    return operation;
  };

  function updatePasteTransactionOwners(
    sessionId: string | null,
    previousMutationVersion: number,
    previousValue: string,
    nextValue = inputText()
  ) {
    for (const transaction of pendingPasteTransactions) {
      if (
        transaction.sessionId !== sessionId ||
        transaction.mutationVersion !== previousMutationVersion ||
        transaction.value !== previousValue
      ) {
        continue;
      }
      transaction.mutationVersion = inputTextMutationVersion();
      transaction.value = nextValue;
    }
  }

  function commitPasteTransaction(transaction: PasteTransaction) {
    setState((draft) => {
      const mentions = transaction.mentions!;
      const contextFiles = [...transaction.contextFiles, ...mentions.files];
      const withdrawPastedMention =
        !!transaction.insertion &&
        mentions.mentionCount > 0 &&
        mentions.resolvedCount === mentions.mentionCount &&
        getPromptTextWithoutContextReferences(transaction.pastedText).length === 0;
      const previousMutationVersion = transaction.mutationVersion;
      const previousValue = transaction.value;
      const committedImageIds: string[] = [];
      const imageFilenames: string[] = [];
      const pendingImages: ClipboardImage[] = [];
      const availableSlots = Math.max(0, MAX_CLIPBOARD_IMAGES - draft.clipboardImages.length);
      const usedFilenames = new Set(draft.clipboardImages.map((image) => image.filename));
      const usedImageContentKeys = new Set(
        draft.clipboardImages.map((image) => image.contentKey ?? image.url)
      );
      let imageIndex = nextPastedImageIndex();
      let committedText = transaction.value;
      let committedCaret = caretPosition();

      options.history.applyingComposerHistory = true;
      try {
        (() => {
          for (const file of contextFiles) addContextFile(file);
          for (const image of transaction.images!) {
            if (!image) continue;
            if (imageFilenames.length >= availableSlots) {
              transaction.imageRejections.add('limit');
              continue;
            }
            const duplicateKey = image.url;
            if (usedImageContentKeys.has(duplicateKey)) {
              transaction.imageRejections.add('duplicate');
              continue;
            }

            let filename = getPastedImageFilename(imageIndex);
            while (usedFilenames.has(filename)) {
              imageIndex += 1;
              filename = getPastedImageFilename(imageIndex);
            }

            const id = createAttachmentID();
            pendingImages.push({ id, ...image, filename });
            imageFilenames.push(filename);
            usedFilenames.add(filename);
            usedImageContentKeys.add(duplicateKey);
            imageIndex += 1;
          }
          const committedImages = addClipboardImages(pendingImages);
          committedImageIds.push(...committedImages.map((image) => image.id));
          if (committedImages.length > 0) setNextPastedImageIndex(imageIndex);

          const next = applyPasteTransactionText(
            captureComposerSnapshot(transaction.value, committedCaret, draft),
            transaction,
            withdrawPastedMention,
            imageFilenames
          );
          setInputText(next.text);
          setCaretPosition(next.caret);
          committedText = next.text;
          committedCaret = next.caret;
        })();

        const committedFiles = draft.droppedFiles.filter((file) =>
          contextFiles.some((candidate) => isSamePath(candidate.path, file.path))
        );
        const committedImages = draft.clipboardImages.filter((image) =>
          committedImageIds.includes(image.id)
        );
        const rewrite = (snapshot: ComposerSnapshot) => {
          const next = applyPasteTransactionText(
            snapshot,
            transaction,
            withdrawPastedMention,
            imageFilenames
          );
          return {
            ...next,
            files: mergeTransactionFiles(next.files, committedFiles),
            images: mergeTransactionImages(next.images, committedImages),
          };
        };
        if (transaction.historyEntry === null) {
          composerHistory.record(captureComposerSnapshot(committedText, committedCaret, draft));
        } else {
          composerHistory.rewriteFrom(transaction.historyEntry, rewrite);
        }
      } finally {
        options.history.applyingComposerHistory = false;
      }
      notifyPastedImageRejections(transaction.imageRejections);

      const textDelta = committedText.length - previousValue.length;
      if (textDelta !== 0) {
        for (const pending of pendingPasteTransactions) {
          if (pending === transaction || pending.start < transaction.end) continue;
          pending.start += textDelta;
          pending.end += textDelta;
        }
      }
      updatePasteTransactionOwners(
        transaction.sessionId,
        previousMutationVersion,
        previousValue,
        committedText
      );
    });
  }

  function drainPasteTransactions() {
    while (pendingPasteTransactions.length > 0) {
      const transaction = pendingPasteTransactions[0]!;
      if (
        transaction.insertion === undefined ||
        transaction.images === undefined ||
        transaction.mentions === undefined
      ) {
        startPendingPasteImageWork();
        return;
      }
      pendingPasteTransactions.shift();
      if (transaction.event) pasteTransactionsByEvent.delete(transaction.event);
      transaction.event = null;
      pendingPasteImageBytes = Math.max(
        0,
        pendingPasteImageBytes -
          transaction.imageFiles.reduce((total, file) => total + file.size, 0)
      );
      if (
        options.composerDisposed ||
        composerSessionId() !== transaction.sessionId ||
        inputTextMutationVersion() !== transaction.mutationVersion ||
        inputText() !== transaction.value
      ) {
        continue;
      }
      commitPasteTransaction(transaction);
      // Let the committed text/caret catch up before admitting the next paste.
      queueMicrotask(drainPasteTransactions);
      return;
    }
  }

  function startPendingPasteImageWork() {
    const transaction = pendingPasteTransactions[0];
    if (!transaction || transaction.imageWorkStarted) return;
    transaction.imageWorkStarted = true;
    const availableImageSlots = Math.max(0, MAX_CLIPBOARD_IMAGES - state.clipboardImages.length);
    const imageFiles = transaction.imageFiles.slice(0, availableImageSlots);
    if (imageFiles.length < transaction.imageFiles.length) {
      transaction.imageRejections.add('limit');
    }
    void Promise.all(
      imageFiles.map(async (file) => {
        try {
          const url = await readFileAsDataUrl(file, PASTED_IMAGE_READ_TIMEOUT_MS);
          await preloadPastedImageDimensions(url);
          return {
            url,
            mime: file.type || 'image/png',
            size: file.size,
            attachmentSequence: transaction.imageSequences.get(file),
          };
        } catch (err) {
          logError('chat-input:readPastedImage', err);
          transaction.imageRejections.add('unreadable');
          return null;
        }
      })
    ).then((images) => {
      transaction.images = images;
      drainPasteTransactions();
    });
  }

  function handlePaste(e: ClipboardEvent) {
    const clipboardData = e.clipboardData;
    if (!clipboardData) return;

    const pastedText = clipboardData.getData('text/plain');
    const pastedContextFiles = getPastedContextFiles(pastedText, state.editorContext.workspacePath);
    const pastedPromptText = getPromptTextWithoutContextReferences(pastedText);
    const pasteHandledAsContextOnly =
      pastedContextFiles.length > 0 && pastedPromptText.trim().length === 0;
    if (pastedContextFiles.length > 0) {
      // SAFETY: The surrounding shape or discriminator check establishes the ClipboardEvent contract used below.
      (e as ClipboardEvent & { __varroPasteText?: string }).__varroPasteText = pastedPromptText;
    }

    const imageItems = Array.from(clipboardData.items).filter(
      (item) => item.kind === 'file' && item.type.startsWith('image/')
    );
    const itemSequences = new Map<DataTransferItem, number>();
    const pdfSequences = new Map<File, number>();
    const pdfFiles = Array.from(clipboardData.items).flatMap((item) => {
      if (item.kind !== 'file') return [];
      const file = item.getAsFile();
      if (!file || (!item.type.startsWith('image/') && !isPdfFile(file))) return [];
      // Reserve before asynchronous reads so decode completion cannot reorder mixed media.
      const sequence = reserveAttachmentSequence();
      itemSequences.set(item, sequence);
      if (!isPdfFile(file)) return [];
      pdfSequences.set(file, sequence);
      return [file];
    });
    if (pdfFiles.length > 0) {
      if (!pastedText) e.preventDefault();
      void attachNativePdfFiles(pdfFiles, pdfSequences);
    }
    if (
      imageItems.length === 0 &&
      pdfFiles.length === 0 &&
      pastedText.trim() &&
      pastedContextFiles.length === 0 &&
      (!POSSIBLE_MENTION.test(pastedText) || isLargeTextPaste(pastedText))
    ) {
      // SAFETY: handlePasteInsertion reads this flag from the same paste event
      // after RichComposerArea inserts the text synchronously.
      (e as ClipboardEvent & { varroCopiedSelectionPaste?: boolean }).varroCopiedSelectionPaste =
        true;
      composerHistory.breakCoalescing();
      return;
    }
    if (imageItems.length === 0) {
      for (const file of pastedContextFiles) addContextFile(file);
      if (pasteHandledAsContextOnly) {
        e.preventDefault();
        resolvePastedMentions(pastedText, null);
      }
      return;
    }

    if (!currentPromptCanHandleImages()) {
      showComposerNotice(
        "This model can't read images. To send this one, choose a model or add a subagent with vision."
      );
    }

    if (pendingPasteTransactions.length >= MAX_PENDING_PASTE_TRANSACTIONS) {
      if (pastedText.trim().length === 0 || pasteHandledAsContextOnly) e.preventDefault();
      for (const file of pastedContextFiles) addContextFile(file);
      showComposerNotice('Earlier images are still pasting. Paste again when they finish.');
      return;
    }

    if (pastedText.trim().length === 0 || pasteHandledAsContextOnly) e.preventDefault();
    const transaction: PasteTransaction = {
      event: e,
      sessionId: composerSessionId(),
      mutationVersion: inputTextMutationVersion(),
      value: inputText(),
      pastedText,
      contextFiles: pastedContextFiles,
      insertion: undefined,
      start: caretPosition(),
      end: caretPosition(),
      historyEntry: null,
      images: undefined,
      imageRejections: new Set(),
      imageFiles: [],
      imageSequences: new Map(),
      imageWorkStarted: false,
      mentions: undefined,
    };
    pendingPasteTransactions.push(transaction);
    pasteTransactionsByEvent.set(e, transaction);

    const imageFiles: File[] = [];
    for (const item of imageItems) {
      if (imageFiles.length >= MAX_CLIPBOARD_IMAGES) {
        transaction.imageRejections.add('limit');
        continue;
      }
      const file = item.getAsFile();
      if (!file) {
        transaction.imageRejections.add('unreadable');
        continue;
      }
      if (file.size > MAX_CLIPBOARD_IMAGE_SIZE) {
        transaction.imageRejections.add('oversized');
        continue;
      }
      if (pendingPasteImageBytes + file.size > MAX_PENDING_PASTE_IMAGE_BYTES) {
        transaction.imageRejections.add('limit');
        continue;
      }
      imageFiles.push(file);
      const sequence = itemSequences.get(item);
      if (sequence !== undefined) transaction.imageSequences.set(file, sequence);
      pendingPasteImageBytes += file.size;
    }
    transaction.imageFiles = imageFiles;
    startPendingPasteImageWork();
    void resolvePastedMentionContextFiles(pastedText)
      .then((mentions) => {
        transaction.mentions = mentions;
      })
      .catch((err) => {
        logError('chat-input:resolvePastedMentions', err);
        transaction.mentions = { mentionCount: 0, resolvedCount: 0, files: [] };
      })
      .then(drainPasteTransactions);
  }

  function handlePasteInsertion(
    e: ClipboardEvent,
    insertion: RichComposerPasteInsertion | null
  ): RichComposerPasteInsertion | undefined {
    const transaction = pasteTransactionsByEvent.get(e);
    if (transaction) {
      pasteTransactionsByEvent.delete(e);
      transaction.event = null;
      const previousMutationVersion = transaction.mutationVersion;
      const previousValue = transaction.value;
      const resolvedInsertion =
        insertion &&
        transaction.value.trim().length === 0 &&
        transaction.pastedText.trim().length === 0
          ? null
          : insertion;
      transaction.insertion = resolvedInsertion;
      if (resolvedInsertion) {
        transaction.start = resolvedInsertion.start;
        transaction.end = resolvedInsertion.end;
        updatePasteTransactionOwners(
          transaction.sessionId,
          previousMutationVersion,
          previousValue,
          resolvedInsertion.value
        );
        transaction.historyEntry = composerHistory.record(
          captureComposerSnapshot(resolvedInsertion.value, resolvedInsertion.end)
        );
      }
      drainPasteTransactions();
      return;
    }
    // SAFETY: handlePaste marks this same clipboard event for source matching.
    if ((e as ClipboardEvent & { varroCopiedSelectionPaste?: boolean }).varroCopiedSelectionPaste) {
      if (!insertion) return;
      const pastedText = e.clipboardData?.getData('text/plain') ?? '';
      // VS Code's terminal copies plain text only; editors and browsers add rich formats.
      const types = Array.from(e.clipboardData?.types ?? []);
      const plainTextOnly =
        types.length > 0 && types.every((type) => type.split(';')[0] === 'text/plain');
      return resolveCopiedSelection(pastedText, insertion, plainTextOnly);
    }
    if (!insertion) return;
    // SAFETY: handlePaste assigns this optional marker on clipboard events containing context files.
    if ((e as ClipboardEvent & { __varroPasteText?: string }).__varroPasteText === '') return;
    const pastedText = e.clipboardData?.getData('text/plain') ?? '';
    if (!pastedText) return;

    resolvePastedMentions(pastedText, insertion);
    return undefined;
  }

  function resolveCopiedSelection(
    pastedText: string,
    insertion: RichComposerPasteInsertion,
    plainTextOnly: boolean
  ) {
    const matchSource =
      pastedText.length <= 256 * 1024 && pastedText.split(/\r\n|\r|\n/, 10).length === 10;
    if (!matchSource) {
      if (!isLargeTextPaste(pastedText)) return;
      const value = pastedText.trim();
      if (!/[\r\n]/.test(value)) {
        if (isAbsolutePath(value) || /^(?:\.{1,2}|~)[\\/]/.test(value)) return;
        const [link, rest] = splitExternalLinkText(value);
        if (link?.type === 'external-link' && !rest) return;
      }
    }

    // The paste is already editable and sendable. Only upgrade it while this
    // lookup still owns the unchanged draft and its undo entry.
    const owner = {
      sessionId: composerSessionId(),
      mutationVersion: inputTextMutationVersion(),
      value: insertion.value,
      insertion,
    };
    setPendingCopiedSelectionPaste(owner);
    let upgradedValue = insertion.value;
    let upgradedCaret = insertion.end;
    let settled = false;
    const settle = (match: Awaited<ReturnType<typeof client.varro.matchCopiedSelection>>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (
        options.composerDisposed ||
        composerSessionId() !== owner.sessionId ||
        inputTextMutationVersion() !== owner.mutationVersion ||
        inputText() !== owner.value
      ) {
        if (pendingCopiedSelectionPaste() === owner) setPendingCopiedSelectionPaste(null);
        return;
      }
      options.history.applyingComposerHistory = true;
      try {
        if (match && insertCopiedSelectionChip(match)) {
          setState((draft) => {
            composerHistory.replaceCurrent(
              captureComposerSnapshot(upgradedValue, upgradedCaret, draft)
            );
          });
          return;
        }
      } finally {
        options.history.applyingComposerHistory = false;
        if (pendingCopiedSelectionPaste() === owner) setPendingCopiedSelectionPaste(null);
      }
      if (match) return;
      if (POSSIBLE_MENTION.test(pastedText)) resolvePastedMentions(pastedText, insertion, true);
      else attachLargePaste(pastedText, insertion);
    };
    const timeout = setTimeout(() => settle(null), COPIED_SELECTION_MATCH_TIMEOUT_MS);
    // Let the native insertion publish its undo entry even when no lookup is needed.
    const lookup = matchSource
      ? client.varro.matchCopiedSelection(pastedText, plainTextOnly)
      : Promise.resolve(null);
    void lookup.then(settle, (err) => {
      logError('chat-input:matchCopiedSelection', err);
      settle(null);
    });
    return insertion;

    /** Returns false when the paste should stay plain text. */
    function insertCopiedSelectionChip(
      match: NonNullable<Awaited<ReturnType<typeof client.varro.matchCopiedSelection>>>
    ) {
      const before = insertion.value.slice(0, insertion.start);
      const after = insertion.value.slice(insertion.end);
      const rest = `${before}${after}`;
      let marker: string;
      if (match.type === 'terminal') {
        marker = TERMINAL_SELECTION_MARKER;
        const current = composerTerminalSelection();
        const sameSelection =
          current?.text === match.selection.text &&
          current.terminalName === match.selection.terminalName;
        // The composer holds one terminal selection. A repeat paste folds into
        // its chip; a different one stays plain text instead of replacing it.
        if (current && !sameSelection) return false;
        if (sameSelection && rest.includes(marker)) {
          (() => {
            upgradedValue = setInputText(rest);
            upgradedCaret = setCaretPosition(before.length);
          })();
          return true;
        }
      } else {
        marker = `@${match.file.relativePath || match.file.path}`;
        const existing = rest.includes(marker)
          ? composerFiles().find((file) => isSamePath(file.path, match.file.path))
          : undefined;
        if (existing) {
          const covered =
            !existing.lineRanges?.length ||
            (!!match.file.lineRanges?.length &&
              subtractContextLineRanges(match.file.lineRanges, existing.lineRanges).length === 0);
          (() => {
            if (!covered) addContextFile(match.file);
            upgradedValue = setInputText(rest);
            upgradedCaret = setCaretPosition(before.length);
          })();
          return true;
        }
      }
      const prefix = shouldPadInlineInsertion(before.at(-1)) ? ' ' : '';
      const suffix = after ? getInlineInsertionSuffix(rest, before.length) : '';
      const replacement = `${prefix}${marker}${suffix}`;
      (() => {
        if (match.type === 'file') {
          addContextFile(match.file);
          pastedFileChipText.set(match.file.path, {
            ranges: formatContextLineRanges(match.file.lineRanges),
            text: pastedText,
          });
        } else {
          setState(storePath('terminalSelection', { ...match.selection }));
        }
        upgradedValue = setInputText(`${before}${replacement}${after}`);
        upgradedCaret = setCaretPosition(before.length + replacement.length);
      })();
      return true;
    }
  }

  function resolvePastedMentions(
    pastedText: string,
    insertion: RichComposerPasteInsertion | null,
    attachIfUnresolved = false
  ) {
    const owner = {
      sessionId: composerSessionId(),
      mutationVersion: inputTextMutationVersion(),
      value: insertion?.value ?? inputText(),
    };
    const ownsActiveComposer = () =>
      !options.composerDisposed &&
      composerSessionId() === owner.sessionId &&
      inputTextMutationVersion() === owner.mutationVersion &&
      inputText() === owner.value;

    void resolvePastedMentionContextFiles(pastedText)
      .then((mentions) => {
        if (!ownsActiveComposer()) return;
        // Names and package references can look like @file mentions in a long paste.
        if (attachIfUnresolved && insertion && mentions.resolvedCount === 0) {
          attachLargePaste(pastedText, insertion);
          return;
        }
        for (const file of mentions.files) {
          addContextFile(file);
        }
        if (!insertion) return;
        if (mentions.mentionCount === 0 || mentions.resolvedCount < mentions.mentionCount) return;
        if (getPromptTextWithoutContextReferences(pastedText).length > 0) return;
        if (!ownsActiveComposer()) return;
        (() => {
          withdrawPastedText(insertion, setInputText, setCaretPosition);
        })();
      })
      .catch((err) => {
        logError('chat-input:resolvePastedMentions', err);
      });
  }
  return {
    handlePaste,
    handlePasteInsertion,
    resetPendingBytes() {
      pendingPasteImageBytes = 0;
    },
  };
}
