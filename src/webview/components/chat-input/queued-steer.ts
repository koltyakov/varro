import { createSignal } from 'solid-js';
import {
  claimQueuedMessageDispatch,
  getSelectedModelForSession,
  getSelectedAgentForSession,
  isActiveSessionWorking,
  isSessionTreeStatusWorking,
  ownsQueuedMessage,
  releaseQueuedMessageDispatch,
  removeQueuedMessage,
  replaceQueuedMessage,
  setError,
  setQueuedMessagePaused,
  state,
} from '../../lib/state';
import { sendMessage } from '../../hooks/useOpenCode';
import { isString, isObject } from '../../lib/runtime-values';
import { createOpenCodeMessageID } from '../../../shared/opencode-id';
import { resendMessageId } from '../../lib/admitted-prompt';
import { beginPrompt, promptStopped } from '../../lib/prompt-admission';
import { queuedMessageWasAdmitted } from './queued-message-history';
import type { ChatModelSelection } from '../../../shared/protocol';
import { matchesActiveTurnSelection } from './active-turn-selection';

export function canSteerQueuedMessage(
  item: Pick<(typeof state.queuedMessages)[number], 'sessionId' | 'agent' | 'queuedContext'>
) {
  const busy =
    item.sessionId === state.activeSessionId
      ? isActiveSessionWorking()
      : isSessionTreeStatusWorking(item.sessionId);
  if (!busy) return true;
  return matchesActiveTurnSelection(
    state.messages,
    item.sessionId,
    item.agent ?? getSelectedAgentForSession(item.sessionId) ?? state.selectedAgent,
    item.queuedContext?.editorContext.queuedModel?.selection ??
      getSelectedModelForSession(item.sessionId) ??
      state.selectedModel
  );
}

const [steeringQueuedMessageIds, setSteeringQueuedMessageIds] = createSignal<ReadonlySet<string>>(
  new Set()
);
const [failedSteerQueuedMessageIds, setFailedSteerQueuedMessageIds] = createSignal<
  ReadonlySet<string>
>(new Set());

export { steeringQueuedMessageIds, failedSteerQueuedMessageIds };

export function getQueuedMessageWorkspaceDirectory(
  item: (typeof state.queuedMessages)[number]
): string | undefined {
  // The selected folder can differ from a workspace-scoped session's owning directory.
  return (
    (state.sessions.find((session) => session.id === item.sessionId)?.directory ??
      item.queuedContext?.editorContext.workspacePath) ||
    undefined
  );
}

export function sendWithQueuedModelSnapshot<T>(
  item: (typeof state.queuedMessages)[number],
  send: (selectedModel: ChatModelSelection | undefined) => Promise<T>
): Promise<T> {
  const snapshot = item.queuedContext?.editorContext.queuedModel;
  const selectedModel =
    snapshot?.selection ?? getSelectedModelForSession(item.sessionId) ?? undefined;
  return send(selectedModel);
}

function updateQueuedSteerId(
  setter: typeof setSteeringQueuedMessageIds,
  id: string,
  active: boolean
) {
  setter((ids) => {
    const next = new Set(ids);
    if (active) {
      next.add(id);
    } else {
      next.delete(id);
    }
    return next;
  });
}

export function getPromptEventText<T>(prompt: T) {
  if (!prompt || !isObject(prompt)) return null;
  // SAFETY: The surrounding shape or discriminator check establishes the owner type contract used below.
  const text = (prompt as { text?: unknown }).text;
  return isString(text) ? text : null;
}

function matchesQueuedPromptText(itemText: string, promptText: string | null) {
  const text = itemText.trim();
  if (!text) return true;
  const prompt = promptText?.trim();
  return !!prompt && (prompt === text || prompt.startsWith(`${text}\n`));
}

export function acceptQueuedSteer(sessionId: string, promptText: string | null) {
  const steeringIds = steeringQueuedMessageIds();
  const item = state.queuedMessages.find(
    (queued) =>
      ownsQueuedMessage(queued) &&
      queued.sessionId === sessionId &&
      steeringIds.has(queued.id) &&
      matchesQueuedPromptText(queued.text, promptText)
  );
  if (!item) return;
  (() => {
    updateQueuedSteerId(setSteeringQueuedMessageIds, item.id, false);
    updateQueuedSteerId(setFailedSteerQueuedMessageIds, item.id, false);
    removeQueuedMessage(item.id);
  })();
}

export async function sendQueuedAsSteer(item: (typeof state.queuedMessages)[number]) {
  if (!ownsQueuedMessage(item)) return;
  if (!canSteerQueuedMessage(item)) return;
  if (state.messagesLoading && state.activeSessionId === item.sessionId) return;
  if (steeringQueuedMessageIds().has(item.id)) return;
  updateQueuedSteerId(setSteeringQueuedMessageIds, item.id, true);
  updateQueuedSteerId(setFailedSteerQueuedMessageIds, item.id, false);
  if (state.activeSessionId === item.sessionId) setError(null);
  const { messageId: priorAttemptId, heldAt, paused } = item;
  let messageId = priorAttemptId ?? createOpenCodeMessageID();
  const workspaceDirectory = getQueuedMessageWorkspaceDirectory(item);
  if (!priorAttemptId) replaceQueuedMessage(item.id, { ...item, messageId });
  let sent = false;
  let dispatchLease: number | null = null;
  let finish = beginPrompt(messageId, item.sessionId);
  // A host snapshot can replace the row while history or the next claim is pending.
  // A person may steer a paused row, but a new Stop must still park it.
  const currentEntry = () =>
    state.queuedMessages.find(
      (entry) =>
        entry.id === item.id &&
        entry.sessionId === item.sessionId &&
        entry.messageId === messageId &&
        ownsQueuedMessage(entry) &&
        entry.heldAt === heldAt &&
        (paused || !entry.paused)
    );
  try {
    if (priorAttemptId) {
      dispatchLease = await claimQueuedMessageDispatch(item, 'steer');
      if (dispatchLease === null)
        throw new Error('Could not claim queued message dispatch. Try again.');
      const admitted = await queuedMessageWasAdmitted(
        item.sessionId,
        priorAttemptId,
        workspaceDirectory,
        { itemId: item.id, lease: dispatchLease }
      );
      releaseQueuedMessageDispatch(item, dispatchLease);
      dispatchLease = null;
      if (admitted) {
        removeQueuedMessage(item.id);
        return;
      }
      if (promptStopped(messageId)) return;
      const current = currentEntry();
      if (!current) return;
      const resendId = resendMessageId(messageId);
      if (resendId !== messageId) {
        // Register the new ID before retiring the old one so both share the same Stop cutoff.
        const finishPrevious = finish;
        finish = beginPrompt(resendId, item.sessionId, messageId);
        finishPrevious();
        messageId = resendId;
        if (!replaceQueuedMessage(item.id, { ...current, messageId })) return;
      }
    }
    dispatchLease = await claimQueuedMessageDispatch(item, 'steer');
    if (dispatchLease === null)
      throw new Error('Could not claim queued message dispatch. Try again.');
    if (state.messagesLoading && state.activeSessionId === item.sessionId) return;
    if (promptStopped(messageId) || !currentEntry() || !canSteerQueuedMessage(item)) return;
    sent = await sendWithQueuedModelSnapshot(item, async (selectedModel) => {
      const options: NonNullable<Parameters<typeof sendMessage>[1]> & {
        selectedModel?: ChatModelSelection;
      } = {
        messageId,
        delivery: 'steer' as const,
        agent: item.agent ? item.agent : undefined,
        queuedAttachments: {
          droppedFiles: item.droppedFiles,
          clipboardImages: item.clipboardImages,
          nativePdfs: item.nativePdfs,
          terminalSelection: item.terminalSelection,
          attachedDiagnostics: item.attachedDiagnostics ? item.attachedDiagnostics : undefined,
          inlineProblems: item.inlineProblems,
        },
        queuedContext: item.queuedContext,
        preserveComposer: true,
        targetSessionId: item.sessionId,
        workspaceDirectory,
        queuedMessageDispatch: { itemId: item.id, lease: dispatchLease! },
        renewQueuedDispatch: async (renewedId) => {
          replaceQueuedMessage(item.id, { ...item, messageId: renewedId });
          dispatchLease = await claimQueuedMessageDispatch(item, 'steer');
          if (dispatchLease === null)
            throw new Error('Could not claim queued message dispatch. Try again.');
          return { itemId: item.id, lease: dispatchLease };
        },
      };
      if (item.followupTitle) {
        options.followupTitle = item.followupTitle;
        options.omitContext = true;
      }
      if (selectedModel) options.selectedModel = selectedModel;
      return (await sendMessage(item.text, options)) !== false;
    });
  } catch (error) {
    sent = false;
    if (state.activeSessionId === item.sessionId) {
      setError(
        `Could not send steering message: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  } finally {
    if (!sent && promptStopped(messageId)) setQueuedMessagePaused(item.id, true);
    finish();
    if (!sent && dispatchLease !== null) releaseQueuedMessageDispatch(item, dispatchLease);
    (() => {
      if (sent) removeQueuedMessage(item.id);
      updateQueuedSteerId(setSteeringQueuedMessageIds, item.id, false);
    })();
  }
  if (sent) return;
  if (!state.queuedMessages.some((queued) => queued.id === item.id && !queued.paused)) return;
  if (state.activeSessionId === item.sessionId) {
    setError((current) => current ?? 'Could not send steering message. Try again.');
  }
  updateQueuedSteerId(setFailedSteerQueuedMessageIds, item.id, true);
}
