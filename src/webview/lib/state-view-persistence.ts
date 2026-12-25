import type { SelectedModel } from './app-state-types';
import {
  getRelativePathWithinWorkspace,
  normalizeWorkspaceIdentity,
} from '../../shared/workspace-path';
import {
  readLatestActiveSessionId,
  sessionListOwnsComposer,
  setShowSessionPicker,
  state,
} from './app-state';
import { resolveAgentSwitchModel, resolveNewChatAgentModel } from './agent-model-selection';
import {
  canBeNewChatDefaultAgent,
  getSelectedModelForSession,
  setSelectedModel,
} from './state-model-selection';
import { STORAGE_KEYS, readStored, writeStored } from './state-storage';
import {
  readStoredSelectedModelForWorkspace,
  readStoredString,
  readWebviewInstanceContext,
} from './state-stored-values';
import { isNumber, isString, type UnknownRecord, isObject } from './runtime-values';

export type LastOpenedView =
  | { type: 'new-session'; timestamp: number }
  | { type: 'sessions-list'; timestamp: number }
  | { type: 'session'; sessionId: string; directory?: string; timestamp: number };

type LastOpenedViewInput =
  | { type: 'new-session' }
  | { type: 'sessions-list' }
  | { type: 'session'; sessionId: string; directory?: string };

export function setPersistentShowSessionPicker(value: boolean) {
  setShowSessionPicker(value);
  if (value) {
    // A covered list keeps the visible chat's composer and its model.
    if (sessionListOwnsComposer()) restoreSelectedModelForComposer(null);
    persistLastOpenedView({ type: 'sessions-list' });
    return;
  }
  // Opening a session and closing the list happen in one tick.
  const activeSessionId = readLatestActiveSessionId();
  restoreSelectedModelForComposer(activeSessionId);
  persistLastOpenedView(
    activeSessionId
      ? {
          type: 'session',
          sessionId: activeSessionId,
          directory: state.sessions.find((session) => session.id === activeSessionId)?.directory,
        }
      : { type: 'new-session' }
  );
}

export function getEffectiveComposerSessionId(): string | null {
  return sessionListOwnsComposer() ? null : state.activeSessionId;
}

export function restoreSelectedModelForComposer(
  sessionId: string | null,
  newChatAgent = state.selectedAgent
) {
  const model =
    (sessionId ? getSelectedModelForSession(sessionId) : resolveNewChatAgentModel(newChatAgent)) ??
    getPersistedSelectedModel();
  setSelectedModel(model, { persistGlobal: false, composerSessionId: sessionId });
}

/**
 * Applies the new-chat agent's model once agents or providers finish loading. A replaced agent's
 * own model must not carry over, just as when the user switches agents.
 */
export function syncNewChatComposerAgentModel(replacedAgent?: string | null) {
  if (getEffectiveComposerSessionId()) return;
  const agent = state.selectedAgent;
  const model =
    replacedAgent && agent
      ? resolveAgentSwitchModel({
          sessionId: null,
          previousAgent: replacedAgent,
          nextAgent: agent,
          currentModel: state.selectedModel,
        })
      : resolveNewChatAgentModel(agent);
  if (model) setSelectedModel(model, { persistGlobal: false, composerSessionId: null });
}

export function persistActiveSessionId(id: string | null) {
  writeStored(viewStorageKey(STORAGE_KEYS.lastActiveSessionId), id);
}

function viewStorageKey(key: string): string {
  // Editor tabs have their own route. Only the main chat follows the selected folder.
  if (readWebviewInstanceContext()?.surface === 'editor') return key;
  const workspaceIdentity = normalizeWorkspaceIdentity(state.editorContext.workspacePath);
  return workspaceIdentity ? `${key}:${workspaceIdentity}` : key;
}

function normalizeLastOpenedView<T>(value: T): LastOpenedView | null {
  if (!value || !isObject(value)) return null;
  // SAFETY: The surrounding shape or discriminator check establishes the UnknownRecord contract used below.
  const record = value as UnknownRecord;
  const timestamp = isNumber(record.timestamp) ? record.timestamp : null;
  if (timestamp === null || !Number.isFinite(timestamp)) return null;

  if (record.type === 'new-session') return { type: 'new-session', timestamp };
  if (record.type === 'sessions-list') return { type: 'sessions-list', timestamp };
  if (record.type === 'session' && isString(record.sessionId)) {
    return isString(record.directory)
      ? { type: 'session', sessionId: record.sessionId, directory: record.directory, timestamp }
      : { type: 'session', sessionId: record.sessionId, timestamp };
  }
  return null;
}

export function persistLastOpenedView(view: LastOpenedViewInput, now = Date.now()) {
  writeStored(viewStorageKey(STORAGE_KEYS.lastOpenedView), { ...view, timestamp: now });
}

export function getPersistedLastOpenedView(): LastOpenedView | null {
  const key = viewStorageKey(STORAGE_KEYS.lastOpenedView);
  const stored = readStored<unknown>(key);
  if (stored !== null || key === STORAGE_KEYS.lastOpenedView)
    return normalizeLastOpenedView(stored);

  // Migrate the old shared route only when its directory belongs to this folder.
  const legacy = normalizeLastOpenedView(readStored<unknown>(STORAGE_KEYS.lastOpenedView));
  if (
    legacy?.type !== 'session' ||
    getRelativePathWithinWorkspace(legacy.directory, state.editorContext.workspacePath) === null
  ) {
    return null;
  }
  writeStored(key, legacy);
  return legacy;
}

export function getPersistedSelectedModel(): SelectedModel | null {
  return readStoredSelectedModelForWorkspace(state.editorContext.workspacePath);
}

export function getPersistedSelectedAgent(): string | null {
  const agent = readStoredString(STORAGE_KEYS.selectedAgent);
  // Earlier versions also saved Ask and Plan.
  return agent && canBeNewChatDefaultAgent(agent) ? agent : null;
}

export function getPersistedActiveSessionId(): string | null {
  return readStoredString(viewStorageKey(STORAGE_KEYS.lastActiveSessionId));
}
