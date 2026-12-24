import type { QueuedAttachmentSnapshot } from '../hooks/session/session-send';
import { currentDraftKey } from './app-state';
import { asRecord, isString } from './runtime-values';
import { STORAGE_KEYS, readStored, writeStored } from './state-storage';

export interface UnconfirmedSend {
  sessionId: string;
  messageId: string;
  /** Newest reply before the send, so a lookup need not read older history. */
  earlierMessageId?: string;
}

/** Recognizes a draft that is sent again. Digests keep long drafts from being stored twice. */
export interface DraftContent {
  /** Text, files and problems, which are restored together after a restart. */
  saved: string;
  hasText: boolean;
  /** Images, PDFs, terminal selections and diagnostics. A restart can lose these. */
  held?: string;
  editedMessageId?: string;
}

type TrackedSend = UnconfirmedSend & {
  draft?: DraftContent;
  /** The request is on its way, and the composer is empty because of that. */
  sending?: boolean;
  /** Comes from before the restart. */
  restored?: boolean;
};

// A send can fail after OpenCode received the prompt, for example when the connection drops.
// Its message ID stays with the draft, also when the app closes, so sending that draft again
// cannot repeat the prompt.
const sends = new Map<string, TrackedSend>();
const loadedDrafts = new Set<string>();

const storageKey = (draftKey: string) => `${STORAGE_KEYS.unconfirmedSend}:${draftKey}`;

function load(draftKey: string): TrackedSend | undefined {
  if (loadedDrafts.has(draftKey)) return sends.get(draftKey);
  loadedDrafts.add(draftKey);
  const stored = asRecord(readStored<unknown>(storageKey(draftKey)));
  const draft = asRecord(stored?.draft);
  if (!isString(stored?.sessionId) || !isString(stored.messageId) || !isString(draft?.saved)) {
    return undefined;
  }
  const optional = <T>(value: T) => (isString(value) ? value : undefined);
  const send: TrackedSend = {
    sessionId: stored.sessionId,
    messageId: stored.messageId,
    earlierMessageId: optional(stored.earlierMessageId),
    draft: {
      saved: draft.saved,
      hasText: draft.hasText === true,
      held: optional(draft.held),
      editedMessageId: optional(draft.editedMessageId),
    },
    restored: true,
  };
  sends.set(draftKey, send);
  return send;
}

/** Call before the request leaves. Without a draft, the send is only known until a restart. */
export function trackUnconfirmedSend(
  draftKey: string,
  { sessionId, messageId, earlierMessageId }: UnconfirmedSend,
  draft?: DraftContent
) {
  const send = { sessionId, messageId, earlierMessageId, draft };
  loadedDrafts.add(draftKey);
  sends.set(draftKey, { ...send, sending: true });
  if (draft) writeStored(storageKey(draftKey), send);
}

/** A send from before a restart did not arrive, or that is unknown. Its draft is back in place. */
export function restoreUnconfirmedSend(
  draftKey: string,
  { sessionId, messageId, earlierMessageId }: UnconfirmedSend,
  draft: DraftContent
) {
  const send = { sessionId, messageId, earlierMessageId, draft };
  loadedDrafts.add(draftKey);
  sends.set(draftKey, { ...send, restored: true });
  writeStored(storageKey(draftKey), send);
}

/**
 * The composer holds newer text, or OpenCode confirmed the prompt. From then on, finding the same
 * text after a restart does not mean that this send is repeated.
 */
export function detachUnconfirmedSend(draftKey: string) {
  const send = sends.get(draftKey);
  if (send?.draft && send.sending) writeStored(storageKey(draftKey), null);
}

/** The send ended. `keep` it if the draft is back in place to be sent again. */
export function settleUnconfirmedSend(draftKey: string, messageId: string, keep: boolean) {
  const send = sends.get(draftKey);
  // A newer send from the same draft may have taken over.
  if (send?.messageId !== messageId) return;
  if (!keep) {
    forgetUnconfirmedSend(draftKey);
    return;
  }
  const { sessionId, earlierMessageId, draft } = send;
  sends.set(draftKey, { ...send, sending: false });
  if (draft) writeStored(storageKey(draftKey), { sessionId, messageId, earlierMessageId, draft });
}

export function forgetUnconfirmedSend(draftKey: string) {
  const known = load(draftKey);
  sends.delete(draftKey);
  if (known?.draft) writeStored(storageKey(draftKey), null);
}

/**
 * Clearing a draft ends its send, so the same text typed later is a new prompt. That includes a
 * send from before a restart whose draft did not return.
 */
export function forgetClearedDraft(draftKey: string) {
  const send = load(draftKey);
  if (send?.draft?.hasText && !send.sending) forgetUnconfirmedSend(draftKey);
}

/** After a Stop, sending the draft again asks for a new run, even if the prompt had arrived. */
export function forgetStoppedSends(sessionIds: readonly string[]) {
  load(currentDraftKey());
  for (const [draftKey, send] of sends) {
    if (sessionIds.includes(send.sessionId)) forgetUnconfirmedSend(draftKey);
  }
}

export function findUnconfirmedSend(
  draftKey: string,
  sessionId: string | null,
  getDraft?: () => DraftContent
): UnconfirmedSend | undefined {
  const send = load(draftKey);
  if (!send || send.sessionId !== sessionId) return undefined;
  if (!send.draft || !getDraft) return send;
  const { draft, restored } = send;
  const current = getDraft();
  const unchanged = (before?: string, now?: string) =>
    before === now || (restored === true && now === undefined);
  return draft.saved === current.saved &&
    unchanged(draft.held, current.held) &&
    unchanged(draft.editedMessageId, current.editedMessageId)
    ? send
    : undefined;
}

/** Identifies a draft by its content. */
export function describeDraft(
  text: string,
  attachments: QueuedAttachmentSnapshot,
  editedMessageId?: string
): DraftContent {
  const { droppedFiles, inlineProblems, clipboardImages, nativePdfs } = attachments;
  const { terminalSelection, attachedDiagnostics } = attachments;
  const holds =
    clipboardImages?.length || nativePdfs?.length || terminalSelection || attachedDiagnostics;
  return {
    saved: digest([text, droppedFiles, inlineProblems]),
    hasText: !!text,
    held: holds
      ? digest([clipboardImages, nativePdfs, terminalSelection, attachedDiagnostics])
      : undefined,
    editedMessageId,
  };
}

// Images and PDFs have IDs, so their data is left out. The host copies them to new paths after a
// restart, and sequence numbers start over.
const VOLATILE_FIELDS = new Set(['url', 'contextFile', 'attachmentSequence']);

function digest<T>(value: T) {
  const json = JSON.stringify(value, (key, field) =>
    VOLATILE_FIELDS.has(key) ? undefined : field
  );
  // Two independent 32-bit hashes. This tells drafts apart, and protects nothing.
  let first = 0x811c9dc5;
  let second = 0x41c6ce57;
  for (let index = 0; index < json.length; index += 1) {
    const code = json.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x5bd1e995);
    second ^= second >>> 15;
  }
  return [json.length, first >>> 0, second >>> 0].map((part) => part.toString(36)).join('-');
}
