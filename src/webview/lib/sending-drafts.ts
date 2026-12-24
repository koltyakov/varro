import type { DroppedFile, InlineProblemAttachment } from '../../shared/protocol';
import { asRecord, isString } from './runtime-values';
import { STORAGE_KEYS, readStored, writeStored } from './state-storage';
import { readWebviewInstanceContext } from './state-stored-values';
import type { DraftContent, UnconfirmedSend } from './unconfirmed-send';

const STORAGE_KEY = `${STORAGE_KEYS.inputDraft}:sending`;

export interface SendingDraft {
  id: string;
  /** The draft it was sent from. */
  key: string;
  text: string;
  droppedFiles?: DroppedFile[];
  inlineProblems?: InlineProblemAttachment[];
  content: DraftContent;
  /** The queued prompt that this send replaces. */
  queuedEditId?: string;
  /** Unset until the request leaves. After that, OpenCode may have the prompt. */
  request?: UnconfirmedSend;
}

/** Sends of this launch, and earlier ones that are being recovered. */
const claimed = new Set<string>();

function read(): SendingDraft[] {
  const stored = readStored<unknown>(STORAGE_KEY);
  if (!Array.isArray(stored)) return [];
  return stored.filter((item): item is SendingDraft => {
    const draft = asRecord(item);
    return (
      isString(draft?.id) &&
      isString(draft.key) &&
      isString(draft.text) &&
      !!asRecord(draft.content)
    );
  });
}

function write(drafts: SendingDraft[]) {
  writeStored(STORAGE_KEY, drafts.length ? drafts : null);
}

/**
 * Sending empties the composer before OpenCode has the prompt. Keep a copy until then, so closing
 * the app in between cannot lose it. Release it once the prompt arrived or is a draft again.
 */
export function keepSendingDraft(draft: Omit<SendingDraft, 'id'>) {
  const id = crypto.randomUUID();
  claimed.add(id);
  // Browser tabs share their storage, and would take over each other's sends.
  if (readWebviewInstanceContext()) write([...read(), { ...draft, id }]);
  return {
    dispatched(request: UnconfirmedSend) {
      write(read().map((item) => (item.id === id ? { ...item, request } : item)));
    },
    release: () => releaseSendingDrafts([id]),
  };
}

/** Creating a chat moves its draft. Sends are found by ID, so they can move along. */
export function moveSendingDrafts(from: string, to: string) {
  write(read().map((draft) => (draft.key === from ? { ...draft, key: to } : draft)));
}

/**
 * Sends from this draft that a restart cut off. Afterwards, release or unclaim each of them. While
 * the composer edits a queued prompt, only sends of that edit belong in it.
 */
export function claimInterruptedSends(key: string, queuedEditId?: string) {
  const drafts = read().filter(
    (draft) =>
      draft.key === key &&
      !claimed.has(draft.id) &&
      (!queuedEditId || draft.queuedEditId === queuedEditId)
  );
  for (const { id } of drafts) claimed.add(id);
  return drafts;
}

export function unclaimInterruptedSends(ids: readonly string[]) {
  for (const id of ids) claimed.delete(id);
}

export function releaseSendingDrafts(ids: readonly string[]) {
  const drafts = read();
  const kept = drafts.filter((draft) => !ids.includes(draft.id));
  if (kept.length < drafts.length) write(kept);
  unclaimInterruptedSends(ids);
}
