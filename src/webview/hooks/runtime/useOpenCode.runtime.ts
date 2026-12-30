import {
  createOpenCodeRuntime,
  type EditMessageOptions,
  type ManualPermissionResponseOptions,
  type OpenCodeRuntime,
  type SendMessageOptions,
} from './open-code-runtime-instance';
import type { PermissionMode, QuestionAnswer, RecycleBinEntry } from '../../../shared/protocol';
import type { SessionSelectionOptions } from '../../lib/app-state-types';
import type { SessionLoadOptions } from '../data-loaders';
import type { SessionCommandOptions } from '../session/session-actions';
import type { StopOptions } from '../session/session-controls';
import type { SessionStatusCheck, SessionStatusCheckOptions } from '../session/session-status';

let currentOpenCodeRuntime = createOpenCodeRuntime();

function getCurrentOpenCodeRuntime() {
  return currentOpenCodeRuntime;
}

export { createOpenCodeRuntime, type OpenCodeRuntime };

export function installOpenCodeRuntime(runtime: OpenCodeRuntime) {
  const previous = currentOpenCodeRuntime;
  currentOpenCodeRuntime = runtime;
  return () => {
    currentOpenCodeRuntime = previous;
  };
}

export function useOpenCode() {
  return getCurrentOpenCodeRuntime().useOpenCode();
}

/** Resolves to what the check established. A check with a signal never joins a pending one. */
export async function recheckSessionStatus(
  sessionId: string,
  options?: SessionStatusCheckOptions
): Promise<SessionStatusCheck> {
  return getCurrentOpenCodeRuntime().recheckSessionStatus(sessionId, options);
}

export async function refreshRoutingState() {
  await getCurrentOpenCodeRuntime().refreshRoutingState();
}

export async function refreshProviderLimit(providerID: string, modelID?: string | null) {
  await getCurrentOpenCodeRuntime().refreshProviderLimit(providerID, modelID);
}

export async function continueInterruptedSession(sessionId: string) {
  await getCurrentOpenCodeRuntime().continueInterruptedSession(sessionId);
}

export async function resumeSteering(sessionId: string): Promise<boolean> {
  return getCurrentOpenCodeRuntime().resumeSteering(sessionId);
}

export async function applySessionMcps(names: string[], sessionId?: string | null) {
  await getCurrentOpenCodeRuntime().applySessionMcps(names, sessionId);
}

export async function refreshSessionMcps(sessionId?: string | null) {
  await getCurrentOpenCodeRuntime().refreshSessionMcps(sessionId);
}

export async function selectSession(id: string, options?: SessionSelectionOptions) {
  await getCurrentOpenCodeRuntime().selectSession(id, options);
}

export async function loadFullSessionHistory(sessionId: string) {
  await getCurrentOpenCodeRuntime().loadFullSessionHistory(sessionId);
}

export async function loadOlderSessionHistoryPage(
  sessionId: string,
  options?: { prefetchBoundaryPrompts?: boolean }
) {
  const runtime = getCurrentOpenCodeRuntime();
  return options
    ? runtime.loadOlderSessionHistoryPage(sessionId, options)
    : runtime.loadOlderSessionHistoryPage(sessionId);
}

export async function loadOlderSessionPrompts(sessionId: string, isOwnerCurrent?: () => boolean) {
  return getCurrentOpenCodeRuntime().loadOlderSessionPrompts(sessionId, isOwnerCurrent);
}

export async function createSession(title?: string, initialPermissionMode?: PermissionMode) {
  return getCurrentOpenCodeRuntime().createSession(title, initialPermissionMode);
}

export async function renameSession(id: string, title: string) {
  return getCurrentOpenCodeRuntime().renameSession(id, title);
}

export async function forkSession(id: string, messageID?: string, options?: { select?: boolean }) {
  return getCurrentOpenCodeRuntime().forkSession(id, messageID, options);
}

export async function deleteSession(id: string) {
  await getCurrentOpenCodeRuntime().deleteSession(id);
}

export const applySessionListAction: OpenCodeRuntime['applySessionListAction'] = (...args) =>
  getCurrentOpenCodeRuntime().applySessionListAction(...args);

export async function deleteSessionImmediately(id: string, options?: { directory?: string }) {
  const runtime = getCurrentOpenCodeRuntime();
  if (options) await runtime.deleteSessionImmediately(id, options);
  else await runtime.deleteSessionImmediately(id);
}

export async function restoreSession(rootID: string) {
  await getCurrentOpenCodeRuntime().restoreSession(rootID);
}

export async function deleteSessionPermanently(rootID: string) {
  await getCurrentOpenCodeRuntime().deleteSessionPermanently(rootID);
}

export async function emptyRecycleBin(entries: readonly RecycleBinEntry[]) {
  await getCurrentOpenCodeRuntime().emptyRecycleBin(entries);
}

export async function reloadSessions(options?: SessionLoadOptions) {
  await getCurrentOpenCodeRuntime().reloadSessions(options);
}

export async function loadMoreSessions() {
  await getCurrentOpenCodeRuntime().loadMoreSessions();
}

export async function sendMessage(text: string, options?: SendMessageOptions): Promise<boolean> {
  return await getCurrentOpenCodeRuntime().sendMessage(text, options);
}

export async function retryMessage(messageId: string, sessionId?: string | null) {
  await getCurrentOpenCodeRuntime().retryMessage(messageId, sessionId);
}

export async function editMessage(messageId: string, text: string, options?: EditMessageOptions) {
  return await getCurrentOpenCodeRuntime().editMessage(messageId, text, options);
}

export async function implementPlan(prompt: string, sessionId?: string | null) {
  await getCurrentOpenCodeRuntime().implementPlan(prompt, sessionId);
}

export async function openPlan(markdown: string, sessionId?: string | null) {
  await getCurrentOpenCodeRuntime().openPlan(markdown, sessionId);
}

export async function abortSession(sessionId?: string, options?: StopOptions) {
  await getCurrentOpenCodeRuntime().abortSession(sessionId, options);
}

export async function manageChildTask(sessionId: string, action: 'stop' | 'background') {
  return getCurrentOpenCodeRuntime().manageChildTask(sessionId, action);
}

export async function undoSession() {
  await getCurrentOpenCodeRuntime().undoSession();
}

export async function redoSession() {
  await getCurrentOpenCodeRuntime().redoSession();
}

export async function initSession() {
  return getCurrentOpenCodeRuntime().initSession();
}

export async function runSlashCommandByName(
  name: string,
  args: string,
  options?: SessionCommandOptions
) {
  return getCurrentOpenCodeRuntime().runSlashCommandByName(name, args, options);
}

export async function reviewSession() {
  return getCurrentOpenCodeRuntime().reviewSession();
}

export async function compactSession() {
  await getCurrentOpenCodeRuntime().compactSession();
}

export async function respondPermission(
  sessionId: string,
  permissionId: string,
  response: 'once' | 'always' | 'reject',
  options?: ManualPermissionResponseOptions
) {
  await getCurrentOpenCodeRuntime().respondPermission(sessionId, permissionId, response, options);
}

export async function alwaysAllowPermissionForProject(
  sessionId: string,
  permissionId: string,
  patterns?: string[]
) {
  await getCurrentOpenCodeRuntime().alwaysAllowPermissionForProject(
    sessionId,
    permissionId,
    patterns
  );
}

export async function alwaysAllowPermissionForSession(
  sessionId: string,
  permissionId: string,
  patterns?: string[]
) {
  await getCurrentOpenCodeRuntime().alwaysAllowPermissionForSession(
    sessionId,
    permissionId,
    patterns
  );
}

export async function alwaysAllowPermissionForGlobal(
  sessionId: string,
  permissionId: string,
  patterns: string[]
) {
  await getCurrentOpenCodeRuntime().alwaysAllowPermissionForGlobal(
    sessionId,
    permissionId,
    patterns
  );
}

export async function respondQuestion(
  requestID: string,
  answers: QuestionAnswer,
  options?: { rethrow?: boolean }
) {
  await getCurrentOpenCodeRuntime().respondQuestion(requestID, answers, options);
}

export async function updatePermissionModeForSession(
  mode: PermissionMode,
  sessionId?: string | null
) {
  await getCurrentOpenCodeRuntime().updatePermissionModeForSession(mode, sessionId);
}

export async function rejectQuestion(requestID: string, options?: { rethrow?: boolean }) {
  await getCurrentOpenCodeRuntime().rejectQuestion(requestID, options);
}
