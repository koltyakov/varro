import { createSignal } from 'solid-js';
import { HELD_BEFORE_ADMISSION } from '../../shared/opencode-endpoints';
import { renewMessageID } from '../../shared/opencode-id';
import { postMessage } from './bridge';
import { getNewChatDraftGeneration } from './new-chat-draft';
import { forgetStoppedSends } from './unconfirmed-send';

// Register before the first await, including queue claims and edits. The ID
// follows the send across lazy creation, where no session ID exists yet.
const preparing = new Map<string, { stopped: boolean; sessionId: string | null; draft?: number }>();
const stopping = new Map<string, { pending: Promise<void>; hold: boolean }>();
const [revision, changed] = createSignal(0);

export function beginPrompt(
  messageID: string,
  sessionID: string | null,
  previousMessageID?: string
) {
  // A queued send may already have registered before claiming its dispatch lease.
  if (preparing.has(messageID)) return () => {};
  preparing.set(messageID, {
    stopped: false,
    sessionId: sessionID,
    draft: sessionID ? undefined : getNewChatDraftGeneration(),
  });
  changed((value) => value + 1);
  postMessage({
    type: 'session/send-pending',
    payload: { messageID, pending: true, previousMessageID },
  });
  return () => {
    preparing.delete(messageID);
    changed((value) => value + 1);
    postMessage({ type: 'session/send-pending', payload: { messageID, pending: false } });
  };
}

export function markPromptStopped(messageID: string) {
  const prompt = preparing.get(messageID);
  if (prompt) prompt.stopped = true;
  changed((value) => value + 1);
}

export function preparingPrompt(sessionId: string | null) {
  revision();
  for (const prompt of preparing.values()) {
    if (
      !prompt.stopped &&
      prompt.sessionId === sessionId &&
      (sessionId || prompt.draft === getNewChatDraftGeneration())
    )
      return true;
  }
  return false;
}

// A list command keeps the picker open until acceptance. While it creates a
// session the active ID can still point at the conversation behind the picker.
export function pendingDraftTarget() {
  revision();
  for (const prompt of preparing.values()) {
    if (!prompt.stopped && prompt.draft === getNewChatDraftGeneration()) return prompt.sessionId;
  }
  return undefined;
}

export function promptStopped(messageID: string) {
  return preparing.get(messageID)?.stopped === true;
}

/**
 * Sends a prompt, and again under a new ID each time the host held it until another turn ended.
 * `renew` moves whatever tracks the prompt to the new ID. A Stop still finds it by the first one.
 */
export async function sendRenewing<T>(
  messageID: string,
  send: (messageID: string) => Promise<T>,
  renew?: (messageID: string, previousID: string) => Promise<void>
): Promise<T> {
  for (let id = messageID; ;) {
    try {
      return await send(id);
    } catch (err) {
      const isHeld = err instanceof Error && err.message === HELD_BEFORE_ADMISSION;
      if (!isHeld || promptStopped(messageID)) throw err;
      const previousID = id;
      id = renewMessageID(previousID);
      await renew?.(id, previousID);
      if (promptStopped(messageID)) throw err;
    }
  }
}

export function adoptPreparingPrompts(sessionID: string) {
  const draft = getNewChatDraftGeneration();
  for (const prompt of preparing.values()) {
    if (!prompt.sessionId && prompt.draft === draft) prompt.sessionId = sessionID;
  }
  changed((value) => value + 1);
}

export function pendingStop(id: string | null) {
  revision();
  return id ? stopping.get(id)?.pending : undefined;
}

/** A Stop by a person holds more than Varro's own interrupt, so it does not join one. */
export function stopPrompts(ids: string[], abort: () => Promise<void>, hold = false) {
  forgetStoppedSends(ids);
  const draft = getNewChatDraftGeneration();
  for (const prompt of preparing.values()) {
    const id = prompt.sessionId;
    if (id ? ids.includes(id) : !ids.length && prompt.draft === draft) prompt.stopped = true;
  }
  const active = ids.length ? stopping.get(ids[0]!) : undefined;
  if (!ids.length || (active && (active.hold || !hold))) {
    changed((value) => value + 1);
    return active?.pending ?? Promise.resolve();
  }
  const pending = abort().finally(() => {
    for (const id of ids) if (stopping.get(id)?.pending === pending) stopping.delete(id);
    changed((value) => value + 1);
  });
  for (const id of ids) stopping.set(id, { pending, hold });
  changed((value) => value + 1);
  return pending;
}
