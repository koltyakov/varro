import { storePath } from '@solidjs/signals';
import { createSignal, flush } from 'solid-js';
import type { SessionSetupGuide } from '../../shared/session-setup';
import { isSameWorkspacePath } from '../../shared/workspace-path';
import { getDefaultPrimaryAgentName, isProvisionalNewChatAgent } from '../hooks/routing-state';
import {
  clearMessages,
  currentDraftKey,
  finishNewChatDraft,
  getPersistedSelectedAgent,
  getOpeningAgentForSession,
  readLatestDraftText,
  isSessionAwaitingInput,
  manualWorkspaceSelection,
  persistActiveSessionId,
  persistLastOpenedView,
  requestComposerFocus,
  restoreSelectedModelForComposer,
  setError,
  setPersistentShowSessionPicker,
  setSelectedAgent,
  setShowModelPicker,
  setShowModels,
  setShowSessionPicker,
  setState,
  showSessionPicker,
  state,
  stopLoading,
} from './state';
import { isUntouchedDraft } from './empty-session';
import { resetMessageEditState } from './message-edit-state';
import { resetToolCallExpansionState } from './tool-call-expansion-state';

let newChatDraftGeneration = 0;
// New Chat can reuse the already mounted blank draft.
const [newChatOpened, setNewChatOpened] = createSignal(0);
export { newChatOpened };
// Clearing a submitted draft precedes lazy session creation and the first
// optimistic message. Keep that interval distinct from an intentional clear.
const [firstSends, setFirstSends] = createSignal<
  { id: symbol; sessionId: string | null; fromList: boolean }[]
>([]);

export function beginFirstSend(sessionId: string | null, fromList = false) {
  if (sessionId && (sessionId !== state.activeSessionId || state.messages.length)) return;
  const id = Symbol();
  setFirstSends((pending) => [...pending, { id, sessionId, fromList }]);
  return () => setFirstSends((pending) => pending.filter((send) => send.id !== id));
}

export function adoptFirstSend(sessionId: string) {
  setFirstSends((pending) =>
    pending.map((send) => (send.sessionId === null ? { ...send, sessionId } : send))
  );
}

export function firstSendPending() {
  return firstSends().some((send) => send.sessionId === state.activeSessionId);
}

/** The blank chat only bridges the list and the sent message, so it hides the logo and Shortcuts. */
export function listSendPending() {
  return firstSends().some((send) => send.fromList && send.sessionId === state.activeSessionId);
}

let newChatDraftSetup: { guide: SessionSetupGuide; generation: number } | null = null;
const [draftLocation, setDraftLocation] = createSignal<{
  directory: string;
  isWorktree: boolean;
} | null>(null);

export function getNewChatDraftWorktree(): string | null {
  const location = draftLocation();
  return location?.isWorktree ? location.directory : null;
}

export function clearNewChatDraftDirectory() {
  setDraftLocation(null);
}

export function getNewChatDraftGeneration() {
  return newChatDraftGeneration;
}

/** Marks the current new-chat draft as an installation chat until its session is created. */
export function setNewChatDraftSetup(guide: SessionSetupGuide | null) {
  newChatDraftSetup = guide ? { guide, generation: newChatDraftGeneration } : null;
}

/** Returns the setup guide for a session created from the current draft, once. */
export function takeNewChatDraftSetup(): SessionSetupGuide | null {
  const pending = newChatDraftSetup;
  newChatDraftSetup = null;
  return pending?.generation === newChatDraftGeneration ? pending.guide : null;
}

export function getDiscardableActiveBlankSessionId(): string | false {
  const sessionId = state.activeSessionId;
  if (!sessionId || state.messagesLoading || state.messages.length > 0) return false;
  const session = state.sessions.find((item) => item.id === sessionId);
  if (!session || !isUntouchedDraft(session)) return false;
  if (state.queuedMessages.some((item) => item.sessionId === sessionId)) return false;
  if (isSessionAwaitingInput(sessionId)) return false;
  const statusType = state.sessionStatus[sessionId]?.type;
  return statusType !== 'busy' && statusType !== 'retry' ? sessionId : false;
}

/** A null selection means the whole workspace in a multi-root window. */
export function getComposerWorkspacePath(newSession = false): string | null {
  const session = state.sessions.find((item) => item.id === state.activeSessionId);
  if (
    newSession ||
    !session ||
    (getDiscardableActiveBlankSessionId() && manualWorkspaceSelection())
  ) {
    const directory = draftLocation()?.directory;
    if (directory) return directory;
    return manualWorkspaceSelection()
      ? (state.pendingWorkspaceSelectionPath ?? state.editorContext.workspacePath)
      : null;
  }
  return session.workspaceScope === 'workspace' ? null : (session.directory ?? null);
}

export function detachDiscardableActiveBlankSession(): string | false {
  const sessionId = getDiscardableActiveBlankSessionId();
  if (!sessionId) return false;

  newChatDraftGeneration += 1;
  setState(storePath('activeSessionId', null));
  persistActiveSessionId(null);
  return sessionId;
}

/**
 * The list draft and the covered chat share the visible composer selection.
 * A fresh list uses the default; an open list revealed by resizing keeps its pick.
 */
export function restoreComposerSelectionForView(
  sessionId: string,
  sessionListVisible: boolean,
  draftAgent: string | null
) {
  if (!sessionListVisible) {
    const sessionAgent = getOpeningAgentForSession(sessionId);
    if (sessionAgent) setSelectedAgent(sessionAgent, { persistGlobal: false });
    // Closing the picker already restores the destination model. Widening leaves it open.
    if (showSessionPicker()) restoreSelectedModelForComposer(sessionId);
    return;
  }
  const agent = getDefaultPrimaryAgentName(state.agents, draftAgent ?? getPersistedSelectedAgent());
  if (!agent) return;
  setSelectedAgent(agent, { persistGlobal: false });
  restoreSelectedModelForComposer(null, agent);
}

/**
 * Switches the UI to a blank "New Chat" draft without creating a session on
 * the server; the session is created lazily when the first message is sent.
 * An untouched blank active session is reused instead of being abandoned.
 */
export function startNewChatDraft(directory?: string | null, isWorktree = false) {
  let blankSessionId = getDiscardableActiveBlankSessionId();
  if (blankSessionId && directory) {
    const blankSession = state.sessions.find((item) => item.id === blankSessionId);
    if (
      !blankSession ||
      blankSession.workspaceScope === 'workspace' ||
      !isSameWorkspacePath(blankSession.directory, directory)
    ) {
      detachDiscardableActiveBlankSession();
      blankSessionId = false;
    }
  }
  setFirstSends([]);
  newChatDraftGeneration += 1;
  const draftGeneration = newChatDraftGeneration;
  setDraftLocation(directory ? { directory, isWorktree } : null);
  setNewChatOpened(draftGeneration);
  const deferTranscriptClear = !blankSessionId && state.messages.length > 0;
  const craftedText = readLatestDraftText();
  const sourceKey = currentDraftKey();
  // A scoped draft switch needs the edit backup to restore the departing chat.
  if (state.draftScope === 'shared') resetMessageEditState();
  resetToolCallExpansionState();
  // Detach first so a live virtualized transcript can unmount before its
  // backing entries disappear. Clearing both in one reactive flush can leave
  // rows and streaming effects reading entries that were just removed.
  if (!deferTranscriptClear) clearMessages();
  setState(storePath('messagesLoading', false));
  setState(storePath('pendingSessionSelectionId', null));
  if (!blankSessionId) {
    setState(storePath('activeSessionId', null));
    persistActiveSessionId(null);
  }
  setError(null);
  setShowModels(false);
  setShowModelPicker(false);
  stopLoading();
  setPersistentShowSessionPicker(false);
  finishNewChatDraft(sourceKey, craftedText);
  if (state.draftScope === 'perSession') resetMessageEditState();
  const preferredAgent = getPersistedSelectedAgent();
  const agent = getDefaultPrimaryAgentName(state.agents, preferredAgent);
  setSelectedAgent(agent, {
    sessionId: blankSessionId || null,
    persistGlobal: false,
    provisional: isProvisionalNewChatAgent(agent, preferredAgent),
  });
  // The new chat model follows the default agent, as in OpenCode.
  // Pass the agent because state still holds the previous one in this tick.
  restoreSelectedModelForComposer(null, agent);
  requestComposerFocus();

  if (deferTranscriptClear) {
    requestAnimationFrame(() => {
      setTimeout(() => {
        // A selection, send, or another New Chat now owns the transcript.
        if (newChatDraftGeneration !== draftGeneration || state.activeSessionId) return;
        clearMessages();
      }, 0);
    });
  }
}

/**
 * Replaces the session list with a blank chat before its first message is sent. Creating the
 * session takes several requests, and the list has no way to show that a send is pending.
 * The list composer already edits the new-chat draft, so its text, agent, model, and folder stay.
 */
export function openNewChatForListSend() {
  // A selection still loading must not take over the new chat.
  newChatDraftGeneration += 1;
  // The list covers the transcript, so no mounted row can still read these messages.
  clearMessages();
  setState(storePath('messagesLoading', false));
  setState(storePath('pendingSessionSelectionId', null));
  setState(storePath('activeSessionId', null));
  persistActiveSessionId(null);
  setError(null);
  stopLoading();
  setShowSessionPicker(false);
  persistLastOpenedView({ type: 'new-session' });
  // Session creation reads the active session in this tick to detect later navigation.
  flush();
}
