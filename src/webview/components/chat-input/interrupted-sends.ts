import { createEffect, createMemo, createSignal, untrack } from 'solid-js';
import {
  getQueuedAttachmentSnapshot,
  restoreClearedComposerAttachments,
} from '../../hooks/session/session-send';
import { promptWasAdmitted } from '../../lib/admitted-prompt';
import {
  claimInterruptedSends,
  releaseSendingDrafts,
  unclaimInterruptedSends,
  type SendingDraft,
} from '../../lib/sending-drafts';
import {
  connectionInitialized,
  currentDraftKey,
  inputText,
  readLatestDraftText,
  removeQueuedMessage,
  setInputText,
  setQueuedMessageEdit,
  state,
} from '../../lib/state';
import {
  describeDraft,
  findUnconfirmedSend,
  restoreUnconfirmedSend,
} from '../../lib/unconfirmed-send';
import { showSessionActionFeedback } from '../chat/SessionActionFeedback';
import { queuedMessageEdit } from './composer-context';

/** Without an answer by then, a prompt can return. Sending it again checks once more. */
const CHECK_TIMEOUT_MS = 5_000;

/** Prompts that cannot return without an answer are looked up again after this. */
const RETRY_DELAY_MS = 15_000;

/** Makes the open composer look again. */
const [recheck, setRecheck] = createSignal(0);
const checkAgain = () => setRecheck((count) => count + 1);

export function snapshotComposerAttachments() {
  return getQueuedAttachmentSnapshot({
    droppedFiles: state.droppedFiles,
    clipboardImages: state.clipboardImages,
    nativePdfs: state.nativePdfs,
    terminalSelection: state.terminalSelection,
    attachedDiagnostics: state.attachedDiagnostics,
    inlineProblems: state.inlineProblems,
  });
}

/** Returns prompts to the composer that a restart kept from reaching OpenCode. */
export function createInterruptedSendRecovery(isEditingMessage: () => boolean) {
  const openDraftKey = createMemo(() => {
    // Selecting another draft publishes its text.
    inputText();
    return isEditingMessage() ? null : currentDraftKey();
  });
  createEffect(
    () => ({
      draftKey: openDraftKey(),
      queuedEditId: queuedMessageEdit()?.id,
      connected: connectionInitialized(),
      recheck: recheck(),
    }),
    ({ draftKey, queuedEditId, connected }) => {
      if (!draftKey) return undefined;
      const isOpen = () =>
        currentDraftKey() === draftKey &&
        queuedMessageEdit()?.id === queuedEditId &&
        !isEditingMessage();
      const run = () =>
        void untrack(() =>
          recover(claimInterruptedSends(draftKey, queuedEditId), isOpen, connected)
        );
      if (connected) {
        run();
        return undefined;
      }
      const timer = window.setTimeout(run, CHECK_TIMEOUT_MS);
      return () => window.clearTimeout(timer);
    }
  );
}

async function recover(drafts: SendingDraft[], isOpen: () => boolean, connected: boolean) {
  if (!drafts.length) return;
  const arrivals = await Promise.all(drafts.map((draft) => hasArrived(draft, connected)));
  const arrived = drafts.filter((_, index) => arrivals[index] === true);
  for (const { queuedEditId } of arrived) {
    if (!queuedEditId) continue;
    removeQueuedMessage(queuedEditId);
    if (queuedMessageEdit()?.id === queuedEditId) setQueuedMessageEdit(null);
  }
  releaseSendingDrafts(arrived.map((draft) => draft.id));

  const missing = drafts.filter((draft) => !arrived.includes(draft));
  const isEmpty = !readLatestDraftText() && !hasComposerAttachments();
  // A prompt that may have arrived keeps its message ID only as a draft of its own. Next to other
  // content it could be sent twice, so it waits for an answer.
  const waiting = missing.filter(
    (draft) =>
      arrivals[drafts.indexOf(draft)] === undefined &&
      (missing.length > 1 || !(isEmpty || holdsSend(draft)))
  );
  const lost = missing.filter((draft) => !waiting.includes(draft));
  if (!isOpen()) {
    unclaimInterruptedSends(missing.map((draft) => draft.id));
    // The draft that is open now can have been skipped while these were claimed.
    checkAgain();
    return;
  }
  unclaimInterruptedSends(waiting.map((draft) => draft.id));
  if (waiting.length && connected) setTimeout(checkAgain, RETRY_DELAY_MS);
  if (!lost.length) return;
  returnToComposer(lost);
  releaseSendingDrafts(lost.map((draft) => draft.id));
}

export function hasComposerAttachments() {
  return (
    state.droppedFiles.length > 0 ||
    state.inlineProblems.length > 0 ||
    state.clipboardImages.length > 0 ||
    state.nativePdfs.length > 0 ||
    !!state.terminalSelection ||
    !!state.attachedDiagnostics
  );
}

/** The restart kept the draft itself. The same content added again does not have the message ID. */
function holdsSend({ key, request }: SendingDraft) {
  if (!request) return false;
  const known = findUnconfirmedSend(key, request.sessionId, () =>
    describeDraft(readLatestDraftText(), snapshotComposerAttachments())
  );
  return known?.messageId === request.messageId;
}

/** Resolves to nothing if OpenCode does not say. */
async function hasArrived({ request }: SendingDraft, connected: boolean) {
  if (!request) return false;
  if (!connected) return undefined;
  return Promise.race([
    promptWasAdmitted(request.sessionId, request.messageId, request.earlierMessageId).catch(
      () => undefined
    ),
    new Promise<undefined>((resolve) => setTimeout(resolve, CHECK_TIMEOUT_MS)),
  ]);
}

function returnToComposer(drafts: SendingDraft[]) {
  const draftKey = currentDraftKey();
  const newer = readLatestDraftText();
  // The host can have returned the same text already.
  const texts = drafts.map((draft) => draft.text).filter((text) => text && text !== newer);
  if (texts.length) setInputText([...texts, newer].filter(Boolean).join('\n\n'));
  restoreClearedComposerAttachments(
    {
      droppedFiles: drafts.flatMap((draft) => draft.droppedFiles ?? []),
      inlineProblems: drafts.flatMap((draft) => draft.inlineProblems ?? []),
      clipboardImages: [],
      nativePdfs: [],
      terminalSelection: null,
      attachedDiagnostics: null,
    },
    draftKey
  );

  const text = readLatestDraftText();
  const [only] = drafts;
  if (drafts.length === 1 && only?.request && only.text === text) {
    restoreUnconfirmedSend(draftKey, only.request, only.content);
  }
  const { held } = describeDraft(text, snapshotComposerAttachments());
  if (drafts.some(({ content }) => content.held && content.held !== held)) {
    showSessionActionFeedback(
      'Your unsent prompt is back, but not all of its attachments. Add them again.',
      'warning'
    );
  }
}
