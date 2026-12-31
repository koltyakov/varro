/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters -- This module is the webview I/O decoder and must inspect untrusted message representations. */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Webview assertions occur only after bounded structural validation. */
import { Buffer } from 'buffer';
import {
  MAX_DROPPED_CONTENT_FILES,
  MAX_DROPPED_CONTENT_FILE_BYTES,
  MAX_DROPPED_CONTENT_TOTAL_BYTES,
  MAX_DROPPED_DIRECTORY_ENTRIES,
  isSafeDroppedRelativePath,
} from '../../shared/dropped-content-policy';
import type { DroppedContentDirectory } from '../../shared/dropped-content-policy';
import { OPENCODE_TERMINAL_COMMANDS } from '../../shared/opencode-install';
import { isConnectionNoticeKind, parseConnectionReport } from '../../shared/connection-notices';
import { parseQuotaContinuation } from '../../shared/quota-continuation';
import { fileFragmentKind } from '../../shared/file-reference';
import { isPermissionMode, isSafePersistedSessionId } from '../../shared/protocol';
import type {
  ChatModelSelection,
  PermissionMode,
  PromptCacheHistorySample,
  WebviewMessage,
} from '../../shared/protocol';
import { MAX_RALPH_ITERATIONS } from '../../shared/ralph';
import { asRecord, isString } from '../../shared/type-utils';
import {
  parseModelPreferences,
  parseRequiredModelPreferences,
} from '../../shared/model-preferences';
import { MAX_NATIVE_PDF_TOTAL_BYTES, isPdfBytes } from '../../shared/native-pdf';
import {
  MAX_DROPPED_CONTENT_NAME_LENGTH,
  MAX_PATH_LENGTH,
  MAX_QUERY_LENGTH,
  MAX_NATIVE_PDF_BASE64_LENGTH,
  MAX_RALPH_ID_LENGTH,
  getBase64DecodedSize,
  getString,
  getBoundedString,
  getOptionalBoundedString,
  parseOptionalSessionId,
  getSafeInteger,
  hasOwn,
  getDesktopSessionPaneSide,
  getPermissionMode,
} from './validation-utils';
import {
  parseRalphConfig,
  parseRalphSelectedModel,
  parseRalphRuns,
  getSafeRalphId,
  isWithinRalphStructuralBudget,
} from './ralph-validation';
import {
  INVALID_JSON_VALUE,
  sanitizeApiRequestBody,
  sanitizePromptBodyWithNativePdfs,
} from './api-body';
import { isAllowedApiRequest } from './api-policy';
import { WEBVIEW_MESSAGE_TYPES } from './message-types';
import { sanitizeQueuedMessages, sanitizeClipboardImages } from './queued-message-validation';
import { isAllowedExternalUrl } from './external-url-policy';

// The webview may only ask for commands Varro itself authored: the auth flows
// plus the install and update commands the server-status recovery states offer.
// Anything else is dropped, so a compromised webview cannot run arbitrary
// shell text in the user's terminal.
const ALLOWED_TERMINAL_COMMANDS = new Set<string>([
  'opencode auth login',
  'claude auth login',
  'opencode auth',
  'opencode auth logout',
  ...OPENCODE_TERMINAL_COMMANDS,
]);
const MAX_LOG_FIELD_LENGTH = 10_000;
const MAX_SEARCH_QUERY_LENGTH = 200;
/** Full tool output opened in an editor tab; generous but bounded so a runaway
 *  tool cannot push an unbounded string through the bridge. */
const MAX_OPEN_TEXT_LENGTH = 2_000_000;
/** Titles are display-only and derived from tool input such as a full shell
 *  command, so longer ones are truncated rather than rejected. */
const MAX_OPEN_TEXT_TITLE_LENGTH = 200;
/** Shape of a VS Code language ID; the provider still checks it is registered. */
const OPEN_TEXT_LANGUAGE_ID = /^[A-Za-z0-9][\w.+#-]{0,39}$/;
const MAX_DROPPED_PATHS = 100;
/** A session history contributes at most this many idle-gap samples per message. */
export const MAX_PROMPT_CACHE_SAMPLES = 500;

const MAX_DROPPED_CONTENT_BASE64_LENGTH = Math.ceil(MAX_DROPPED_CONTENT_FILE_BYTES / 3) * 4;

function parseDraftKey(value: unknown): string | null | undefined {
  if (value === null) return null;
  const key = getBoundedString(value, MAX_PATH_LENGTH * 2);
  return key?.startsWith('varro.inputDraft:') && key.endsWith(':session') ? key : undefined;
}

export function parseWebviewMessage(value: unknown): WebviewMessage | null {
  const message = asRecord(value);
  const type = getString(message?.type);
  if (!type || !hasOwn(WEBVIEW_MESSAGE_TYPES, type)) return null;

  switch (type) {
    case 'dictation/request': {
      const payload = asRecord(message?.payload);
      const requestId = getString(payload?.requestId);
      const action = payload?.action;
      const provider = payload?.provider;
      const recordingId = getString(payload?.recordingId);
      if (
        !requestId ||
        requestId.length > 128 ||
        (payload?.recordingId !== undefined &&
          (!recordingId ||
            recordingId.length > 128 ||
            (action !== 'cancel' && action !== 'stop'))) ||
        (provider !== undefined &&
          provider !== 'handy' &&
          provider !== 'hex' &&
          provider !== 'wispr') ||
        (action !== 'status' && action !== 'start' && action !== 'stop' && action !== 'cancel')
      )
        return null;
      const result: Extract<WebviewMessage, { type: 'dictation/request' }> = {
        type,
        payload: { requestId, action },
      };
      if (provider) result.payload.provider = provider;
      if (recordingId) result.payload.recordingId = recordingId;
      return result;
    }
    case 'context/request':
    case 'providers/refresh':
    case 'providers/auth-changed':
    case 'terminal-selection/clear':
    case 'files/pick':
    case 'webview/reload':
    case 'vscode/show-output':
    case 'schedules/open':
    case 'chat/new-editor':
    case 'chat/new-window':
    case 'promptCache/sync':
      return { type };

    case 'vscode/open-folder': {
      if (message?.payload === undefined) return { type };
      const payload = asRecord(message.payload);
      const sessionId = payload?.sessionId;
      const directory = getBoundedString(payload?.directory, MAX_PATH_LENGTH);
      return isSafePersistedSessionId(sessionId) && /^[A-Za-z0-9_-]+$/.test(sessionId) && directory
        ? { type, payload: { sessionId, directory } }
        : null;
    }

    case 'ready': {
      if (message?.payload === undefined) return { type };
      const payload = asRecord(message.payload);
      if (payload?.documentId === undefined) return { type };
      const documentId = getSafeInteger(payload?.documentId);
      if (documentId === null) return null;
      if (payload?.instanceId === undefined) return { type, payload: { documentId } };
      const instanceId = getString(payload.instanceId);
      return instanceId ? { type, payload: { documentId, instanceId } } : null;
    }

    case 'usage/report': {
      const payload = asRecord(message?.payload);
      return typeof payload?.includeAllTime === 'boolean'
        ? { type, payload: { includeAllTime: payload.includeAllTime } }
        : null;
    }

    case 'window-chat-theme/set-reversed': {
      const payload = asRecord(message?.payload);
      return typeof payload?.reversed === 'boolean'
        ? { type, payload: { reversed: payload.reversed } }
        : null;
    }

    case 'model-preferences/update': {
      const payload = asRecord(message?.payload);
      if (!payload) return null;
      const base = asRecord(payload.base);
      const preferences = asRecord(payload.preferences);
      if (!base || !preferences) return null;
      const parsedBase = parseRequiredModelPreferences(base);
      const parsedPreferences = parseRequiredModelPreferences(preferences);
      if (!parsedBase || !parsedPreferences) return null;
      return {
        type,
        payload: {
          base: parsedBase,
          preferences: parsedPreferences,
        },
      };
    }

    case 'model-preferences/migrate': {
      const payload = asRecord(message?.payload);
      if (!payload) return null;
      return { type, payload: parseModelPreferences(payload) };
    }

    case 'session/open-transferred':
    case 'session/seen': {
      const payload = asRecord(message?.payload);
      const sessionId = payload?.sessionId;
      return isSafePersistedSessionId(sessionId) ? { type, payload: { sessionId } } : null;
    }

    case 'session-read-state/update': {
      const payload = asRecord(message?.payload);
      const sessionId = payload?.sessionId;
      const seenAt = payload?.seenAt;
      if (
        !isSafePersistedSessionId(sessionId) ||
        typeof seenAt !== 'number' ||
        !Number.isFinite(seenAt) ||
        seenAt < 0
      )
        return null;
      return { type, payload: { sessionId, seenAt } };
    }

    case 'vscode/mermaid-preview': {
      const payload = asRecord(message?.payload);
      return typeof payload?.open === 'boolean' ? { type, payload: { open: payload.open } } : null;
    }

    case 'server/setup': {
      const action = asRecord(message?.payload)?.action;
      switch (action) {
        case 'choose':
        case 'automatic':
        case 'detect':
        case 'check':
        case 'show-terminal':
          return { type, payload: { action } };
        default:
          return null;
      }
    }
    case 'server/restart': {
      const payload = asRecord(message?.payload);
      return payload?.force === true ? { type, payload: { force: true } } : { type };
    }

    case 'quota-continuation/update': {
      const payload = parseQuotaContinuation(message?.payload);
      return payload ? { type, payload } : null;
    }
    case 'queued-messages/update': {
      const payload = asRecord(message?.payload);
      const messages = sanitizeQueuedMessages(payload?.messages);
      if (!messages) {
        return null;
      }
      const update: Extract<WebviewMessage, { type: 'queued-messages/update' }> = {
        type,
        payload: { messages },
      };
      if (isString(payload?.mutationId)) update.payload.mutationId = payload.mutationId;
      return update;
    }

    case 'queued-messages/claim': {
      const payload = asRecord(message?.payload);
      const requestId = getSafeInteger(payload?.requestId);
      const itemId = getBoundedString(payload?.itemId, 512);
      const sessionId = getBoundedString(payload?.sessionId, 512);
      const mode = payload?.mode;
      if (
        requestId === null ||
        requestId < 0 ||
        !itemId ||
        !sessionId ||
        (mode !== undefined && mode !== 'next' && mode !== 'steer')
      ) {
        return null;
      }
      return {
        type,
        payload:
          mode === undefined
            ? { requestId, itemId, sessionId }
            : { requestId, itemId, sessionId, mode },
      };
    }

    case 'queued-messages/release': {
      const payload = asRecord(message?.payload);
      const itemId = getBoundedString(payload?.itemId, 512);
      const sessionId = getBoundedString(payload?.sessionId, 512);
      const lease = getSafeInteger(payload?.lease);
      return itemId && sessionId && lease !== null && lease > 0
        ? { type, payload: { itemId, sessionId, lease } }
        : null;
    }

    case 'recovery/interrupted-sessions-ack': {
      const payload = asRecord(message?.payload);
      const claimId = getSafeInteger(payload?.claimId);
      const consumedSessionIds = payload?.consumedSessionIds;
      if (
        claimId === null ||
        claimId <= 0 ||
        !Array.isArray(consumedSessionIds) ||
        consumedSessionIds.length > 1_000 ||
        !consumedSessionIds.every(isSafePersistedSessionId)
      ) {
        return null;
      }
      return {
        type,
        payload: { claimId, consumedSessionIds: [...new Set(consumedSessionIds)] },
      };
    }

    case 'permission-mode/update': {
      const payload = asRecord(message?.payload);
      if (!payload) return null;
      const sessionId = payload.sessionId;
      if (!isSafePersistedSessionId(sessionId)) return null;
      const mode = payload.mode;
      if (mode !== null && !isPermissionMode(mode)) return null;
      return { type, payload: { sessionId, mode } };
    }

    case 'permission-modes/migrate': {
      const payload = asRecord(message?.payload);
      const modes = asRecord(payload?.modes);
      if (!modes || Object.keys(modes).length > 5_000) return null;
      const entries: Array<[string, PermissionMode]> = [];
      for (const [sessionId, mode] of Object.entries(modes)) {
        if (!isSafePersistedSessionId(sessionId) || !isPermissionMode(mode)) return null;
        entries.push([sessionId, mode]);
      }
      return { type, payload: { modes: Object.fromEntries(entries) } };
    }

    case 'session-model/update': {
      const payload = asRecord(message?.payload);
      const sessionId = payload?.sessionId;
      if (!isSafePersistedSessionId(sessionId)) return null;
      const selectionId =
        payload?.selectionId === undefined
          ? undefined
          : getBoundedString(payload.selectionId, MAX_RALPH_ID_LENGTH);
      if (payload?.selectionId !== undefined && !selectionId) return null;
      const acknowledgement = selectionId ? { selectionId } : {};
      if (payload?.model === null)
        return { type, payload: { sessionId, model: null, ...acknowledgement } };
      const model = parseChatModelSelection(payload?.model);
      if (!model) return null;
      return { type, payload: { sessionId, model, ...acknowledgement } };
    }

    case 'session-models/migrate': {
      const payload = asRecord(message?.payload);
      const models = asRecord(payload?.models);
      if (!models || Object.keys(models).length > 5_000) return null;
      const entries: Array<[string, ChatModelSelection]> = [];
      for (const [sessionId, modelValue] of Object.entries(models)) {
        if (!isSafePersistedSessionId(sessionId)) return null;
        const model = parseChatModelSelection(modelValue);
        if (!model) return null;
        entries.push([sessionId, model]);
      }
      return { type, payload: { models: Object.fromEntries(entries) } };
    }

    case 'session-plan-state/update': {
      const payload = asRecord(message?.payload);
      const sessionId = payload?.sessionId;
      if (!isSafePersistedSessionId(sessionId)) return null;
      const skippedAt = payload?.skippedAt;
      if (skippedAt !== undefined && skippedAt !== null && !Number.isFinite(skippedAt)) return null;
      const rawAgent = payload?.agent;
      const agent = rawAgent === undefined ? undefined : getString(rawAgent);
      if (rawAgent !== undefined && !agent?.trim()) return null;
      const selectionId = payload?.selectionId;
      if (
        selectionId !== undefined &&
        (!agent || typeof selectionId !== 'string' || !selectionId || selectionId.length > 128)
      )
        return null;
      if (skippedAt === undefined && agent === undefined) return null;
      const result: Extract<WebviewMessage, { type: 'session-plan-state/update' }> = {
        type,
        payload: { sessionId },
      };
      if (skippedAt !== undefined) result.payload.skippedAt = skippedAt as number | null;
      if (agent) result.payload.agent = agent;
      if (selectionId !== undefined) result.payload.selectionId = selectionId;
      return result;
    }

    case 'session-unread-state/update': {
      const payload = asRecord(message?.payload);
      const sessionId = payload?.sessionId;
      const kind = payload?.kind;
      const unread = payload?.unread;
      const directory = payload?.directory;
      const markerAt = payload?.markerAt;
      if (
        !isSafePersistedSessionId(sessionId) ||
        (kind !== 'completed' && kind !== 'plan-ready') ||
        typeof unread !== 'boolean'
      ) {
        return null;
      }
      if (directory !== undefined && (typeof directory !== 'string' || !directory.trim())) {
        return null;
      }
      if (markerAt !== undefined && (typeof markerAt !== 'number' || !Number.isFinite(markerAt))) {
        return null;
      }
      const parsedPayload: Extract<
        WebviewMessage,
        { type: 'session-unread-state/update' }
      >['payload'] = { sessionId, kind, unread };
      if (typeof directory === 'string') parsedPayload.directory = directory;
      if (typeof markerAt === 'number') parsedPayload.markerAt = markerAt;
      return { type, payload: parsedPayload };
    }

    case 'composer/draft-select':
    case 'composer/draft-commit': {
      const payload = asRecord(message?.payload);
      if (!payload) return null;
      const key = parseDraftKey(payload.key);
      if (key === undefined) return null;
      if (type === 'composer/draft-select') {
        if (payload.adoptFrom !== undefined) {
          const adoptFrom = parseDraftKey(payload.adoptFrom);
          if (!key || !adoptFrom || payload.restore !== false) return null;
          return { type, payload: { key, restore: false, adoptFrom } };
        }
        return typeof payload.restore === 'boolean'
          ? { type, payload: { key, restore: payload.restore } }
          : null;
      }
      const { sessionId, paths, terminal } = payload;
      if (
        !isSafePersistedSessionId(sessionId) ||
        typeof terminal !== 'boolean' ||
        !Array.isArray(paths) ||
        paths.length > MAX_DROPPED_PATHS ||
        !paths.every((path) => getBoundedString(path, MAX_PATH_LENGTH))
      )
        return null;
      return { type, payload: { key, sessionId, paths, terminal } };
    }
    case 'composer/images-update': {
      const payload = asRecord(message?.payload);
      const images = sanitizeClipboardImages(payload?.images);
      if (!images) return null;
      if (payload?.key !== undefined) {
        const key = parseDraftKey(payload.key);
        if (key === undefined) return null;
        return { type, payload: { images, key } };
      }
      return {
        type,
        payload: { images },
      };
    }

    case 'promptCache/samples': {
      const payload = asRecord(message?.payload);
      const sessionId = getBoundedString(payload?.sessionId, 512);
      if (!sessionId || !/^[A-Za-z0-9_-]+$/.test(sessionId)) return null;
      if (!Array.isArray(payload?.samples) || payload.samples.length > MAX_PROMPT_CACHE_SAMPLES)
        return null;
      const samples: PromptCacheHistorySample[] = [];
      for (const entry of payload.samples) {
        const sample = asRecord(entry);
        const providerID = getBoundedString(sample?.providerID, 256);
        const modelID = getBoundedString(sample?.modelID, 256);
        const { at, gapMs, hit } = sample ?? {};
        if (
          !providerID ||
          !modelID ||
          !Number.isFinite(at) ||
          !Number.isFinite(gapMs) ||
          Number(gapMs) <= 0 ||
          typeof hit !== 'boolean'
        )
          return null;
        samples.push({ providerID, modelID, at: Number(at), gapMs: Number(gapMs), hit });
      }
      return { type, payload: { sessionId, samples } };
    }

    case 'server/restart/check': {
      const payload = asRecord(message?.payload);
      return Number.isSafeInteger(payload?.checkId) && (payload?.checkId as number) >= 0
        ? { type, payload: { checkId: payload?.checkId as number } }
        : null;
    }

    case 'session/open-in-editor': {
      const payload = asRecord(message?.payload);
      if (payload?.inWindow !== undefined && typeof payload.inWindow !== 'boolean') return null;
      const sessionId = getBoundedString(payload?.sessionId, 512);
      const directory = getBoundedString(payload?.directory, MAX_PATH_LENGTH);
      const rootSessionId = getBoundedString(payload?.rootSessionId, 512);
      const title = getBoundedString(payload?.title, 512);
      if (!sessionId || !/^[A-Za-z0-9_-]+$/.test(sessionId)) return null;
      if (payload?.directory !== undefined && !directory) return null;
      if (
        payload?.rootSessionId !== undefined &&
        (!rootSessionId || !/^[A-Za-z0-9_-]+$/.test(rootSessionId))
      ) {
        return null;
      }
      const model = parseChatModelSelection(payload?.model);
      if (payload?.model !== undefined && !model) return null;
      const parsedPayload: Extract<WebviewMessage, { type: 'session/open-in-editor' }>['payload'] =
        { sessionId };
      if (directory) parsedPayload.directory = directory;
      if (rootSessionId) parsedPayload.rootSessionId = rootSessionId;
      if (title) parsedPayload.title = title;
      if (model) parsedPayload.model = model;
      if (payload?.inWindow !== undefined) parsedPayload.inWindow = payload.inWindow;
      return { type, payload: parsedPayload };
    }

    case 'session/open-in-sidebar':
    case 'session/open-in-opencode': {
      const payload = asRecord(message?.payload);
      const sessionId = getBoundedString(payload?.sessionId, 512);
      const directory = getBoundedString(payload?.directory, MAX_PATH_LENGTH);
      if (!sessionId || !/^[A-Za-z0-9_-]+$/.test(sessionId)) return null;
      if (payload?.directory !== undefined && !directory) return null;
      const parsedPayload: Extract<
        WebviewMessage,
        { type: 'session/open-in-sidebar' | 'session/open-in-opencode' }
      >['payload'] = { sessionId };
      if (directory) parsedPayload.directory = directory;
      return { type, payload: parsedPayload };
    }

    case 'session/import-v1': {
      const payload = asRecord(message?.payload);
      const sessionId = getBoundedString(payload?.sessionId, 512);
      const directory = getBoundedString(payload?.directory, MAX_PATH_LENGTH);
      if (!sessionId || !/^[A-Za-z0-9_-]+$/.test(sessionId) || !directory) return null;
      return { type, payload: { sessionId, directory } };
    }

    case 'connection-notices/report': {
      const payload = parseConnectionReport(message?.payload);
      return payload ? { type, payload } : null;
    }

    case 'connection-notices/dismiss': {
      const kind = asRecord(message?.payload)?.kind;
      return isConnectionNoticeKind(kind) ? { type, payload: { kind } } : null;
    }

    case 'editor/route-changed': {
      const payload = asRecord(message?.payload);
      const route = asRecord(payload?.route);
      if (route?.type === 'new-session')
        return { type, payload: { route: { type: 'new-session' } } };
      const sessionId = getBoundedString(route?.sessionId, 512);
      const directory = getBoundedString(route?.directory, MAX_PATH_LENGTH);
      const rootSessionId = getBoundedString(route?.rootSessionId, 512);
      const title = getBoundedString(route?.title, 512);
      if (route?.type !== 'session' || !sessionId || !/^[A-Za-z0-9_-]+$/.test(sessionId)) {
        return null;
      }
      if (route.directory !== undefined && !directory) return null;
      if (
        route.rootSessionId !== undefined &&
        (!rootSessionId || !/^[A-Za-z0-9_-]+$/.test(rootSessionId))
      ) {
        return null;
      }
      const parsedRoute: Extract<
        WebviewMessage,
        { type: 'editor/route-changed' }
      >['payload']['route'] = { type: 'session', sessionId };
      if (directory) parsedRoute.directory = directory;
      if (rootSessionId) parsedRoute.rootSessionId = rootSessionId;
      if (title) parsedRoute.title = title;
      return { type, payload: { route: parsedRoute } };
    }

    case 'session/export':
    case 'usage/session-report': {
      const payload = asRecord(message?.payload);
      const sessionId = getBoundedString(payload?.sessionId, 512);
      const directory = getBoundedString(payload?.directory, MAX_PATH_LENGTH);
      if (payload?.directory !== undefined && !directory) return null;
      if (!sessionId) return null;
      const parsedPayload: Extract<
        WebviewMessage,
        { type: 'session/export' | 'usage/session-report' }
      >['payload'] = { sessionId };
      if (directory) parsedPayload.directory = directory;
      return { type, payload: parsedPayload };
    }

    case 'starters/watch': {
      const payload = asRecord(message?.payload);
      if (payload?.path === null) return { type, payload: { path: null } };
      const path = getBoundedString(payload?.path, MAX_PATH_LENGTH);
      if (!path) return null;
      const watchId = getSafeInteger(payload?.watchId);
      const filePath = getBoundedString(payload?.filePath, MAX_PATH_LENGTH);
      if (payload?.watchId !== undefined && watchId === null) return null;
      if (payload?.filePath !== undefined && !filePath) return null;
      return {
        type,
        payload: { path, ...(watchId !== null && { watchId }), ...(filePath && { filePath }) },
      };
    }
    case 'workspace/select': {
      const payload = asRecord(message?.payload);
      const path = getBoundedString(payload?.path, MAX_PATH_LENGTH);
      const requestId = getSafeInteger(payload?.requestId);
      return path && requestId !== null ? { type, payload: { path, requestId } } : null;
    }

    case 'commands/state': {
      const payload = asRecord(message?.payload);
      if (
        typeof payload?.canAbort !== 'boolean' ||
        typeof payload.canSwitchSessions !== 'boolean' ||
        (payload.canNavigateBack !== undefined && typeof payload.canNavigateBack !== 'boolean') ||
        (payload.canNavigateForward !== undefined &&
          typeof payload.canNavigateForward !== 'boolean') ||
        (payload.modelVisible !== undefined && typeof payload.modelVisible !== 'boolean')
      ) {
        return null;
      }
      if (payload.model === null) {
        const sessionId = parseOptionalSessionId(payload.sessionId);
        if (!sessionId.valid) return null;
        const commandState: Extract<WebviewMessage, { type: 'commands/state' }>['payload'] = {
          canAbort: payload.canAbort,
          canSwitchSessions: payload.canSwitchSessions,
          model: null,
        };
        if (sessionId.value !== undefined) commandState.sessionId = sessionId.value;
        if (payload.modelVisible !== undefined) commandState.modelVisible = payload.modelVisible;
        if (payload.canNavigateBack !== undefined) {
          commandState.canNavigateBack = payload.canNavigateBack;
        }
        if (payload.canNavigateForward !== undefined) {
          commandState.canNavigateForward = payload.canNavigateForward;
        }
        return { type, payload: commandState };
      }
      const selectedModel = parseChatModelSelection(payload.model);
      if (!selectedModel) return null;
      const sessionId = parseOptionalSessionId(payload.sessionId);
      if (!sessionId.valid) return null;
      const commandState: Extract<WebviewMessage, { type: 'commands/state' }>['payload'] = {
        canAbort: payload.canAbort,
        canSwitchSessions: payload.canSwitchSessions,
        model: selectedModel,
      };
      if (sessionId.value !== undefined) commandState.sessionId = sessionId.value;
      if (payload.modelVisible !== undefined) commandState.modelVisible = payload.modelVisible;
      if (payload.canNavigateBack !== undefined) {
        commandState.canNavigateBack = payload.canNavigateBack;
      }
      if (payload.canNavigateForward !== undefined) {
        commandState.canNavigateForward = payload.canNavigateForward;
      }
      return { type, payload: commandState };
    }

    case 'vscode/open-settings': {
      const payload = asRecord(message?.payload);
      const query = getOptionalBoundedString(payload?.query, 200);
      return query ? { type, payload: { query } } : { type, payload: {} };
    }

    case 'webview/focus': {
      const payload = asRecord(message?.payload);
      return typeof payload?.focused === 'boolean'
        ? { type, payload: { focused: payload.focused } }
        : null;
    }

    case 'permission/reveal': {
      const payload = asRecord(message?.payload);
      const permissionId = getBoundedString(payload?.permissionId, 512);
      return permissionId ? { type, payload: { permissionId } } : null;
    }

    case 'providers/watch': {
      const payload = asRecord(message?.payload);
      return typeof payload?.active === 'boolean'
        ? { type, payload: { active: payload.active } }
        : null;
    }

    case 'terminal/run': {
      const payload = asRecord(message?.payload);
      const command = getBoundedString(payload?.command, 200);
      const title = getOptionalBoundedString(payload?.title, 120);
      if (!command || !ALLOWED_TERMINAL_COMMANDS.has(command)) return null;
      return { type, payload: title ? { command, title } : { command } };
    }

    case 'files/drop': {
      const payload = asRecord(message?.payload);
      if (!Array.isArray(payload?.paths) || payload.paths.length > MAX_DROPPED_PATHS) return null;
      const paths = payload.paths.map((path) => getBoundedString(path, MAX_PATH_LENGTH));
      return paths.every((path): path is string => Boolean(path))
        ? { type, payload: { paths } }
        : null;
    }

    case 'files/drop-content': {
      const payload = asRecord(message?.payload);
      if (!Array.isArray(payload?.files)) return null;
      let directory: DroppedContentDirectory | undefined;
      if (payload.directory !== undefined) {
        const record = asRecord(payload.directory);
        const name = getBoundedString(record?.name, 255);
        if (
          !name ||
          name.includes('/') ||
          !isSafeDroppedRelativePath(name) ||
          !Array.isArray(record?.directories) ||
          record.directories.length + payload.files.length > MAX_DROPPED_DIRECTORY_ENTRIES ||
          !record.directories.every(
            (path): path is string => isString(path) && isSafeDroppedRelativePath(path)
          )
        )
          return null;
        directory = { name, directories: record.directories };
      }
      if (!directory && payload.files.length === 0) return null;
      if (payload.files.length > MAX_DROPPED_CONTENT_FILES) return null;
      const files: Array<{ name: string; content: string; size: number }> = [];
      let totalSize = 0;
      for (const entry of payload.files) {
        const record = asRecord(entry);
        const name = getBoundedString(
          record?.name,
          directory ? 1024 : MAX_DROPPED_CONTENT_NAME_LENGTH
        );
        const content = getBoundedString(record?.content, MAX_DROPPED_CONTENT_BASE64_LENGTH, true);
        const size = getSafeInteger(record?.size);
        if (
          !name ||
          (directory && !isSafeDroppedRelativePath(name)) ||
          content === null ||
          size === null ||
          size > MAX_DROPPED_CONTENT_FILE_BYTES ||
          getBase64DecodedSize(content) !== size
        ) {
          return null;
        }
        totalSize += size;
        if (totalSize > MAX_DROPPED_CONTENT_TOTAL_BYTES) return null;
        files.push({ name, content, size });
      }
      return { type, payload: directory ? { files, directory } : { files } };
    }

    case 'pdfs/store': {
      const payload = asRecord(message?.payload);
      const id = getBoundedString(payload?.id, 512);
      const name = getBoundedString(payload?.name, MAX_DROPPED_CONTENT_NAME_LENGTH);
      const content = getBoundedString(payload?.content, MAX_NATIVE_PDF_BASE64_LENGTH, true);
      const size = getSafeInteger(payload?.size);
      if (
        !id ||
        !name ||
        content === null ||
        size === null ||
        size > MAX_NATIVE_PDF_TOTAL_BYTES ||
        getBase64DecodedSize(content) !== size ||
        !isPdfBytes(Buffer.from(content.slice(0, 8), 'base64'))
      ) {
        return null;
      }
      return { type, payload: { id, name, content, size } };
    }

    case 'images/store': {
      const payload = asRecord(message?.payload);
      const id = getBoundedString(payload?.id, 512);
      const name = getBoundedString(payload?.name, MAX_DROPPED_CONTENT_NAME_LENGTH);
      const content = getBoundedString(payload?.content, MAX_DROPPED_CONTENT_BASE64_LENGTH, true);
      const size = getSafeInteger(payload?.size);
      if (
        !id ||
        !name ||
        content === null ||
        size === null ||
        size > MAX_DROPPED_CONTENT_FILE_BYTES ||
        getBase64DecodedSize(content) !== size
      ) {
        return null;
      }
      return { type, payload: { id, name, content, size } };
    }

    case 'images/release': {
      const payload = asRecord(message?.payload);
      if (!Array.isArray(payload?.paths) || payload.paths.length > 5) return null;
      const paths = payload.paths.map((path) => getBoundedString(path, MAX_PATH_LENGTH));
      if (!paths.every((path): path is string => Boolean(path))) return null;
      if (typeof payload.deferred !== 'boolean') return null;
      const sessionId = getBoundedString(payload.sessionId, 512);
      if (payload.sessionId !== undefined && !sessionId) return null;
      const releasePayload: Extract<WebviewMessage, { type: 'images/release' }>['payload'] = {
        paths,
        deferred: payload.deferred,
      };
      if (sessionId) releasePayload.sessionId = sessionId;
      return {
        type,
        payload: releasePayload,
      };
    }

    case 'files/clear': {
      if (message?.payload === undefined) return { type };
      const payload = asRecord(message.payload);
      if (payload?.sentSessionId === undefined) return { type };
      const sentSessionId = getString(payload?.sentSessionId);
      return sentSessionId ? { type, payload: { sentSessionId } } : null;
    }

    case 'files/remove': {
      const payload = asRecord(message?.payload);
      const path = getBoundedString(payload?.path, MAX_PATH_LENGTH);
      if (!path) return null;
      if (payload?.sentSessionId === undefined) return { type, payload: { path } };
      const sentSessionId = getString(payload.sentSessionId);
      return sentSessionId ? { type, payload: { path, sentSessionId } } : null;
    }

    case 'file/read': {
      const payload = asRecord(message?.payload);
      const path = getBoundedString(payload?.path, MAX_PATH_LENGTH);
      return path ? { type, payload: { path } } : null;
    }

    case 'files/search': {
      const payload = asRecord(message?.payload);
      const requestId = getSafeInteger(payload?.requestId);
      const query = getBoundedString(payload?.query, MAX_SEARCH_QUERY_LENGTH, true);
      const limit = payload?.limit === undefined ? undefined : getSafeInteger(payload.limit);
      if (
        requestId === null ||
        query === null ||
        (payload?.limit !== undefined && limit === null)
      ) {
        return null;
      }
      return {
        type,
        payload: limit == null ? { requestId, query } : { requestId, query, limit },
      };
    }

    case 'database/attach': {
      const payload = asRecord(message?.payload);
      const requestId = getString(payload?.requestId);
      const id = getString(payload?.id);
      return requestId && id && requestId.length <= 128 && id.length <= 128
        ? { type, payload: { requestId, id } }
        : null;
    }

    case 'vscode/open': {
      const payload = asRecord(message?.payload);
      const path = getBoundedString(payload?.path, MAX_PATH_LENGTH);
      const line = payload?.line === undefined ? undefined : getSafeInteger(payload.line);
      const endLine = payload?.endLine === undefined ? undefined : getSafeInteger(payload.endLine);
      const fragment = getString(payload?.fragment);
      const kind = payload?.kind;
      const view = payload?.view;
      const sessionID = getOptionalBoundedString(payload?.sessionID, 512);
      const directory = getOptionalBoundedString(payload?.directory, MAX_PATH_LENGTH);
      const requestId =
        payload?.requestId === undefined ? undefined : getSafeInteger(payload.requestId);
      if (!path || (payload?.line !== undefined && line === null)) return null;
      if (
        payload?.endLine !== undefined &&
        (endLine == null || line == null || line < 1 || endLine < line)
      )
        return null;
      if (payload?.requestId !== undefined && requestId === null) return null;
      if (payload?.sessionID !== undefined && !sessionID) return null;
      if (payload?.directory !== undefined && !directory) return null;
      if (kind !== undefined && kind !== 'auto' && kind !== 'file' && kind !== 'directory')
        return null;
      if (view !== undefined && view !== 'diff' && view !== 'workspace-diff') return null;
      if (
        payload?.fragment !== undefined &&
        (!fragment ||
          !fileFragmentKind(path, fragment) ||
          line !== undefined ||
          view ||
          kind === 'directory')
      )
        return null;
      if (payload?.exact !== undefined && typeof payload.exact !== 'boolean') return null;
      const openPayload: Extract<WebviewMessage, { type: 'vscode/open' }>['payload'] = { path };
      if (line !== undefined && line !== null) openPayload.line = line;
      if (endLine !== undefined && endLine !== null) openPayload.endLine = endLine;
      if (fragment) openPayload.fragment = fragment;
      if (kind) openPayload.kind = kind;
      if (view) openPayload.view = view;
      if (payload?.exact !== undefined) openPayload.exact = payload.exact;
      if (sessionID) openPayload.sessionID = sessionID;
      if (directory) openPayload.directory = directory;
      if (requestId !== undefined && requestId !== null) openPayload.requestId = requestId;
      return { type, payload: openPayload };
    }

    case 'vscode/open-text': {
      const payload = asRecord(message?.payload);
      const content = getBoundedString(payload?.content, MAX_OPEN_TEXT_LENGTH, true);
      const title = getString(payload?.title)?.slice(0, MAX_OPEN_TEXT_TITLE_LENGTH);
      const rawLanguage = payload?.language;
      // A bad hint costs highlighting, not the click that asked to open the text.
      const language =
        rawLanguage === undefined || rawLanguage === null
          ? undefined
          : typeof rawLanguage === 'string' && OPEN_TEXT_LANGUAGE_ID.test(rawLanguage)
            ? rawLanguage
            : 'plaintext';
      const view = getOptionalBoundedString(payload?.view, 40);
      if (content === null || !title) return null;
      if (view !== undefined && view !== 'markdown-preview') return null;
      const openTextPayload: Extract<WebviewMessage, { type: 'vscode/open-text' }>['payload'] = {
        content,
        title,
      };
      if (language) openTextPayload.language = language;
      if (view) openTextPayload.view = view;
      return { type, payload: openTextPayload };
    }

    case 'vscode/open-external': {
      const payload = asRecord(message?.payload);
      const url = getBoundedString(payload?.url, MAX_PATH_LENGTH);
      return url && isAllowedExternalUrl(url) ? { type, payload: { url } } : null;
    }

    case 'config/update': {
      const payload = asRecord(message?.payload);
      const desktopSessionPaneSide = getDesktopSessionPaneSide(payload?.desktopSessionPaneSide);
      if (!desktopSessionPaneSide) return null;
      if (payload?.defaultPermissionMode === undefined)
        return { type, payload: { desktopSessionPaneSide } };
      const defaultPermissionMode = getPermissionMode(payload.defaultPermissionMode);
      return defaultPermissionMode
        ? { type, payload: { desktopSessionPaneSide, defaultPermissionMode } }
        : null;
    }

    case 'api/request': {
      const payload = asRecord(message?.payload);
      const id = getSafeInteger(payload?.id);
      const cancelKey =
        payload?.cancelKey === undefined ? undefined : getBoundedString(payload.cancelKey, 128);
      const method = getBoundedString(payload?.method, 16)?.toUpperCase() || null;
      const path = getBoundedString(payload?.path, MAX_PATH_LENGTH + MAX_QUERY_LENGTH);
      const permissionAutomationLease = getSafeInteger(payload?.permissionAutomationLease);
      const permissionAutomationSessionID = payload?.permissionAutomationSessionID;
      const queuedMessageDispatch = asRecord(payload?.queuedMessageDispatch);
      const queuedMessageItemId = getBoundedString(queuedMessageDispatch?.itemId, 512);
      const queuedMessageLease = getSafeInteger(queuedMessageDispatch?.lease);
      const interruptedRecovery = payload?.interruptedRecovery;
      if (
        id === null ||
        (payload?.cancelKey !== undefined && !cancelKey) ||
        (payload?.permissionAutomationLease !== undefined && permissionAutomationLease === null) ||
        (permissionAutomationSessionID !== undefined &&
          (permissionAutomationLease === null ||
            !isSafePersistedSessionId(permissionAutomationSessionID))) ||
        (payload?.queuedMessageDispatch !== undefined &&
          (!queuedMessageDispatch ||
            !queuedMessageItemId ||
            queuedMessageLease === null ||
            queuedMessageLease <= 0)) ||
        (interruptedRecovery !== undefined && interruptedRecovery !== true) ||
        !method ||
        !path ||
        !isAllowedApiRequest(method, path)
      ) {
        return null;
      }
      const requestPayload: Extract<WebviewMessage, { type: 'api/request' }>['payload'] = {
        id,
        method,
        path,
      };
      if (cancelKey) requestPayload.cancelKey = cancelKey;
      if (permissionAutomationLease !== null) {
        requestPayload.permissionAutomationLease = permissionAutomationLease;
      }
      if (isSafePersistedSessionId(permissionAutomationSessionID)) {
        requestPayload.permissionAutomationSessionID = permissionAutomationSessionID;
      }
      if (queuedMessageItemId && queuedMessageLease !== null) {
        requestPayload.queuedMessageDispatch = {
          itemId: queuedMessageItemId,
          lease: queuedMessageLease,
        };
      }
      if (interruptedRecovery === true) requestPayload.interruptedRecovery = true;
      if (payload?.body === undefined) {
        return { type, payload: requestPayload };
      }
      const body = /\/session\/[^/]+\/prompt_async(?:\?|$)/.test(path)
        ? sanitizePromptBodyWithNativePdfs(payload.body)
        : sanitizeApiRequestBody(payload.body);
      if (body === INVALID_JSON_VALUE) return null;
      requestPayload.body = body;
      return { type, payload: requestPayload };
    }

    case 'session/send-pending': {
      const payload = asRecord(message?.payload);
      const messageID = payload?.messageID;
      const pending = payload?.pending;
      const previousMessageID = payload?.previousMessageID;
      if (!isSafePersistedSessionId(messageID) || typeof pending !== 'boolean') return null;
      if (previousMessageID === undefined) return { type, payload: { messageID, pending } };
      return pending && isSafePersistedSessionId(previousMessageID)
        ? { type, payload: { messageID, pending, previousMessageID } }
        : null;
    }

    case 'api/cancel': {
      const payload = asRecord(message?.payload);
      const id = getSafeInteger(payload?.id);
      const cancelKey = getBoundedString(payload?.cancelKey, 128);
      return id === null || !cancelKey ? null : { type, payload: { id, cancelKey } };
    }

    case 'ralph/start': {
      const payload = asRecord(message?.payload);
      if (!payload || !isWithinRalphStructuralBudget(payload)) return null;
      const config = parseRalphConfig(payload?.config, MAX_RALPH_ITERATIONS, false);
      return config ? { type, payload: { config } } : null;
    }

    case 'ralph/stop':
    case 'ralph/pause':
    case 'ralph/resume': {
      const payload = asRecord(message?.payload);
      if (!payload || !isWithinRalphStructuralBudget(payload)) return null;
      const managerSessionId = getSafeRalphId(payload.managerSessionId);
      return managerSessionId ? { type, payload: { managerSessionId } } : null;
    }

    case 'ralph/update-model': {
      const payload = asRecord(message?.payload);
      if (!payload || !isWithinRalphStructuralBudget(payload)) return null;
      const managerSessionId = getSafeRalphId(payload.managerSessionId);
      if (!managerSessionId) return null;
      if (payload?.model === null) {
        return { type, payload: { managerSessionId, model: null } };
      }
      const model = parseRalphSelectedModel(payload?.model);
      return model ? { type, payload: { managerSessionId, model } } : null;
    }

    case 'ralph/sync': {
      const payload = asRecord(message?.payload);
      if (!payload || !isWithinRalphStructuralBudget(payload)) return null;
      if (payload.legacyRuns === undefined) return { type, payload: {} };
      const legacyRuns = parseRalphRuns(payload.legacyRuns, { pathEntries: 0 });
      return legacyRuns ? { type, payload: { legacyRuns } } : null;
    }

    case 'log': {
      const payload = asRecord(message?.payload);
      const msg = getBoundedString(payload?.msg, MAX_LOG_FIELD_LENGTH);
      const data = getOptionalBoundedString(payload?.data, MAX_LOG_FIELD_LENGTH);
      const error = getOptionalBoundedString(payload?.error, MAX_LOG_FIELD_LENGTH);
      const level = payload?.level;
      if (!msg) return null;
      if (level !== undefined && level !== 'info' && level !== 'warn' && level !== 'error')
        return null;
      const logPayload: Extract<WebviewMessage, { type: 'log' }>['payload'] = { msg };
      if (data) logPayload.data = data;
      if (error) logPayload.error = error;
      if (level) logPayload.level = level;
      return { type, payload: logPayload };
    }

    default: {
      const exhaustive: never = type;
      return exhaustive;
    }
  }
}

function parseChatModelSelection(value: unknown) {
  const model = asRecord(value);
  const providerID = getBoundedString(model?.providerID, MAX_RALPH_ID_LENGTH);
  const modelID = getBoundedString(model?.modelID, MAX_RALPH_ID_LENGTH);
  if (!providerID || !modelID) return null;
  const variant =
    model?.variant === undefined ? undefined : getBoundedString(model.variant, MAX_RALPH_ID_LENGTH);
  if (model?.variant !== undefined && !variant) return null;
  return variant ? { providerID, modelID, variant } : { providerID, modelID };
}
