import { MAX_PASTED_TEXT_BYTES, pastedTextBytes } from './pasted-text';
import { parseConnectionNotices } from './connection-notices';
import { isExtensionContexts } from './extension-context';
import {
  isDatabaseAttachment,
  isDatabaseContext,
  isDatabaseTableReference,
} from './database-context';
import {
  isChatMaxWidth,
  isComposerMaxWidth,
  isDefaultChatOpenMode,
  isDesktopSessionPaneSide,
  isPermissionMode,
  isSafePersistedSessionId,
  parseServerEvent,
  type ChatModelSelection,
  type ClipboardImageSnapshot,
  type ContextLineRange,
  type DroppedFile,
  type EditorContext,
  type InlineProblemAttachment,
  type ExtensionMessage,
  type ProviderLimitStatus,
  type RalphStatePayload,
  type RestartBlockedState,
  type ServerStatus,
  type SiblingWorkspaceAlert,
  type WebviewThemeKind,
} from './protocol';
import { MAX_NATIVE_PDF_TOTAL_BYTES, isNativePdfAttachment } from './native-pdf';
import { parseModelPreferences } from './model-preferences';
import { parseQuotaContinuation } from './quota-continuation';
import type { LearnedPromptCacheLifetime } from './prompt-cache-lifetime';
import { asRecord, isBoolean, isNumber, isString } from './type-utils';
import type { UnknownRecord } from './type-utils';

const KNOWN_TYPES = new Set<string>([
  'dictation/phrase',
  'dictation/result',
  'server/status',
  'server/restart-blocked',
  'server/event',
  'providers/refresh',
  'providers/status',
  'provider-limit/updated',
  'context/update',
  'starters/update',
  'workspace/select-failed',
  'terminal-selection/update',
  'files/dropped',
  'pdfs/picked',
  'pdfs/stored',
  'images/stored',
  'composer/images-sync',
  'files/removed',
  'files/search-results',
  'database/attached',
  'config/update',
  'session/catalog-invalidated',
  'session/history-options-invalidated',
  'session/transferred',
  'theme/update',
  'vscode/open-result',
  'api/response',
  'queued-messages/sync',
  'queued-messages/session-status',
  'queued-messages/claim-result',
  'pinned-sessions/sync',
  'todo-sessions/sync',
  'permission-modes/sync',
  'session-models/sync',
  'session-read-state/sync',
  'view-attention/update',
  'view/shown',
  'session-plan-state/sync',
  'session-plan-state/update',
  'model-preferences/sync',
  'editor-tabs/state',
  'connection-notices/update',
  'sibling-workspace-alerts/update',
  'schedules/summary',
  'quota-continuations/sync',
  'permission-automation/update',
  'permission/actionable',
  'recovery/interrupted-sessions',
  'command/new-session',
  'command/open-session',
  'command/highlight-session',
  'command/focus-input',
  'command/toggle-dictation',
  'command/attach-problems',
  'command/search-sessions',
  'command/open-attention-sessions',
  'command/open-completed-sessions',
  'command/open-skill-settings',
  'command/open-mcp-settings',
  'command/switch-session',
  'command/navigate-history',
  'command/abort',
  'ralph/state',
  'promptCache/learned',
]);

function draftTag<T>(key: T) {
  return isString(key) ? { draftKey: key } : {};
}

/**
 * Validate an incoming extension->webview message. Returns the message
 * typed if it matches a known shape, or null if it should be ignored.
 * This is a shallow structural check; it does not deep-validate payloads
 * beyond what is necessary to route the message safely.
 */
export function parseExtensionMessage<T>(value: T): ExtensionMessage | null {
  const record = asRecord(value);
  if (!record) return null;
  const type = record.type;
  if (!isKnownExtensionMessageType(type)) return null;

  switch (type) {
    case 'dictation/phrase': {
      const payload = asRecord(record.payload);
      if (
        !payload ||
        !isString(payload.recordingId) ||
        !payload.recordingId ||
        payload.recordingId.length > 128 ||
        !isString(payload.text) ||
        !payload.text.trim() ||
        payload.text.length > 32_768
      )
        return null;
      return { type, payload: { recordingId: payload.recordingId, text: payload.text } };
    }
    case 'dictation/result': {
      const payload = asRecord(record.payload);
      if (
        !payload ||
        !isString(payload.requestId) ||
        !payload.requestId ||
        payload.requestId.length > 128 ||
        !isBoolean(payload.available) ||
        !isBoolean(payload.running) ||
        (payload.recordingId !== undefined &&
          (!isString(payload.recordingId) ||
            !payload.recordingId ||
            payload.recordingId.length > 128)) ||
        (payload.disabledReason !== undefined && !isString(payload.disabledReason)) ||
        (payload.provider !== undefined &&
          payload.provider !== 'handy' &&
          payload.provider !== 'hex' &&
          payload.provider !== 'wispr') ||
        (payload.state !== 'idle' &&
          payload.state !== 'recording' &&
          payload.state !== 'processing' &&
          payload.state !== 'unknown') ||
        (payload.revision !== undefined &&
          (!isNumber(payload.revision) ||
            !Number.isSafeInteger(payload.revision) ||
            payload.revision < 0)) ||
        (payload.error !== undefined && !isString(payload.error))
      )
        return null;
      const result: Extract<ExtensionMessage, { type: 'dictation/result' }>['payload'] = {
        requestId: payload.requestId,
        available: payload.available,
        running: payload.running,
        state: payload.state,
      };
      if (payload.error !== undefined) result.error = payload.error;
      if (payload.recordingId !== undefined) result.recordingId = payload.recordingId;
      if (payload.disabledReason !== undefined) result.disabledReason = payload.disabledReason;
      if (
        payload.provider === 'handy' ||
        payload.provider === 'hex' ||
        payload.provider === 'wispr'
      )
        result.provider = payload.provider;
      if (isNumber(payload.revision)) result.revision = payload.revision;
      return { type, payload: result };
    }
    case 'session/transferred': {
      const payload = asRecord(record.payload);
      if (
        !payload ||
        !isSafePersistedSessionId(payload.sessionId) ||
        !isString(payload.directory) ||
        !payload.directory.trim() ||
        payload.directory.length > 4096 ||
        /\p{Cc}/u.test(payload.directory) ||
        !isBoolean(payload.available)
      )
        return null;
      return {
        type,
        payload: {
          sessionId: payload.sessionId,
          directory: payload.directory,
          available: payload.available,
        },
      };
    }
    case 'command/attach-problems': {
      const payload = asRecord(record.payload);
      if (
        !payload ||
        !Array.isArray(payload.diagnostics) ||
        payload.diagnostics.length === 0 ||
        !payload.diagnostics.every(isDiagnostic)
      )
        return null;
      return { type, payload: { diagnostics: payload.diagnostics } };
    }
    case 'command/new-session': {
      if (record.payload === undefined) return { type };
      const payload = asRecord(record.payload);
      if (!payload || !isString(payload.prefill)) return null;
      return { type, payload: { prefill: payload.prefill } };
    }

    case 'command/open-session': {
      const payload = asRecord(record.payload);
      if (!payload || !isString(payload.sessionId)) return null;
      if (payload.directory !== undefined && !isString(payload.directory)) return null;
      const parsedPayload: Extract<ExtensionMessage, { type: 'command/open-session' }>['payload'] =
        { sessionId: payload.sessionId };
      if (isString(payload.directory)) parsedPayload.directory = payload.directory;
      return { type, payload: parsedPayload };
    }

    case 'command/highlight-session':
    case 'command/focus-input':
    case 'command/toggle-dictation':
    case 'command/search-sessions':
    case 'command/open-attention-sessions':
    case 'command/open-completed-sessions':
    case 'command/open-skill-settings':
    case 'command/open-mcp-settings':
    case 'command/abort':
      return { type };

    case 'providers/refresh': {
      if (record.payload === undefined) return { type };
      const payload = asRecord(record.payload);
      if (payload?.revalidateAuth !== true) return null;
      return { type, payload: { revalidateAuth: true } };
    }

    case 'provider-limit/updated': {
      const payload = asRecord(record.payload);
      const status = asRecord(payload?.status);
      if (
        !payload ||
        (payload.directory !== null && !isString(payload.directory)) ||
        !isProviderLimitStatus(status)
      )
        return null;
      return { type, payload: { directory: payload.directory, status } };
    }

    case 'providers/status': {
      const payload = asRecord(record.payload);
      if (!isBoolean(payload?.pending)) return null;
      return { type, payload: { pending: payload.pending } };
    }

    case 'command/switch-session': {
      const payload = asRecord(record.payload);
      if (payload?.direction !== 'previous' && payload?.direction !== 'next') return null;
      return { type, payload: { direction: payload.direction } };
    }

    case 'command/navigate-history': {
      const payload = asRecord(record.payload);
      if (payload?.direction !== 'back' && payload?.direction !== 'forward') return null;
      return { type, payload: { direction: payload.direction } };
    }

    case 'server/status': {
      const payload = asRecord(record.payload);
      return isServerStatus(payload) ? { type, payload } : null;
    }

    case 'server/restart-blocked': {
      const payload = parseRestartBlockedState(record.payload);
      return payload ? { type, payload } : null;
    }

    case 'server/event': {
      const payload = parseServerEvent(record.payload);
      return payload ? { type, payload } : null;
    }

    case 'context/update': {
      const payload = asRecord(record.payload);
      return isEditorContext(payload) ? { type, payload } : null;
    }

    case 'starters/update': {
      const payload = asRecord(record.payload);
      if (!payload) return null;
      const { path, empty, branch, defaultBranch, changed, changeKind, manifests } = payload;
      const { watchId, fileStatus, discovery } = payload;
      if (
        !isString(path) ||
        !(
          watchId === undefined ||
          (isNumber(watchId) && Number.isSafeInteger(watchId) && watchId >= 0)
        ) ||
        !(fileStatus === undefined || fileStatus === 'changed' || fileStatus === 'conflict') ||
        !(discovery === undefined || isBoolean(discovery)) ||
        !isBoolean(empty) ||
        !isBoolean(changed) ||
        !(
          changeKind === undefined ||
          changeKind === 'conflicts' ||
          changeKind === 'staged' ||
          changeKind === 'mixed'
        ) ||
        !(manifests === undefined || (Array.isArray(manifests) && manifests.every(isString))) ||
        !(branch === null || isString(branch)) ||
        !(defaultBranch === null || isString(defaultBranch))
      )
        return null;
      return {
        type,
        payload: {
          path,
          watchId,
          fileStatus,
          discovery,
          empty,
          branch,
          defaultBranch,
          changed,
          changeKind,
          manifests,
        },
      };
    }

    case 'workspace/select-failed': {
      const payload = asRecord(record.payload);
      if (
        !payload ||
        !isNumber(payload.requestId) ||
        !Number.isSafeInteger(payload.requestId) ||
        payload.requestId < 0 ||
        !isString(payload.path) ||
        !isString(payload.error)
      ) {
        return null;
      }
      return {
        type,
        payload: { requestId: payload.requestId, path: payload.path, error: payload.error },
      };
    }

    case 'connection-notices/update': {
      const payload = parseConnectionNotices(record.payload);
      return payload ? { type, payload } : null;
    }

    case 'sibling-workspace-alerts/update': {
      const payload = parseSiblingWorkspaceAlerts(record.payload);
      return payload ? { type, payload } : null;
    }

    case 'terminal-selection/update': {
      const owner = draftTag(record.draftKey);
      if (record.payload === null) return { type, payload: null, ...owner };
      const payload = asRecord(record.payload);
      if (!payload || !isString(payload.text) || !isString(payload.terminalName)) {
        return null;
      }
      return {
        type,
        payload: { text: payload.text, terminalName: payload.terminalName },
        ...owner,
      };
    }

    case 'files/dropped': {
      if (!Array.isArray(record.payload)) return null;
      const payload = record.payload.filter(isDroppedFile);
      return payload.length === record.payload.length
        ? { type, payload, ...draftTag(record.draftKey) }
        : null;
    }

    case 'pdfs/picked': {
      if (!Array.isArray(record.payload) || !record.payload.every(isNativePdfAttachment)) {
        return null;
      }
      const totalSize = record.payload.reduce((total, pdf) => total + pdf.size, 0);
      return totalSize <= MAX_NATIVE_PDF_TOTAL_BYTES
        ? {
            type,
            payload: record.payload,
            ...draftTag(record.draftKey),
          }
        : null;
    }

    case 'pdfs/stored':
    case 'images/stored': {
      const payload = asRecord(record.payload);
      if (!isString(payload?.id) || !isDroppedFile(payload.contextFile)) return null;
      return {
        type,
        payload: { id: payload.id, contextFile: payload.contextFile },
        ...draftTag(record.draftKey),
      };
    }

    case 'composer/images-sync': {
      const payload = asRecord(record.payload);
      if (!payload || !Array.isArray(payload.images) || !payload.images.every(isClipboardImage)) {
        return null;
      }
      return {
        type,
        payload: { images: payload.images },
        ...draftTag(record.draftKey),
      };
    }

    case 'files/removed': {
      const payload = asRecord(record.payload);
      if (!payload || !isString(payload.path)) return null;
      return {
        type,
        payload: { path: payload.path },
        ...draftTag(record.draftKey),
      };
    }

    case 'files/search-results': {
      const payload = asRecord(record.payload);
      if (
        !payload ||
        !isNumber(payload.requestId) ||
        !isString(payload.query) ||
        !Array.isArray(payload.files) ||
        !payload.files.every(isDroppedFile) ||
        (payload.tables !== undefined &&
          (!Array.isArray(payload.tables) ||
            payload.tables.length > 30 ||
            !payload.tables.every(isDatabaseTableReference)))
      ) {
        return null;
      }
      const parsedPayload: Extract<ExtensionMessage, { type: 'files/search-results' }>['payload'] =
        {
          requestId: payload.requestId,
          query: payload.query,
          files: payload.files,
        };
      if (payload.tables !== undefined) parsedPayload.tables = payload.tables;
      return { type, payload: parsedPayload };
    }

    case 'database/attached': {
      const payload = asRecord(record.payload);
      if (!payload || !isString(payload.requestId)) return null;
      if (isDroppedFile(payload.file))
        return { type, payload: { requestId: payload.requestId, file: payload.file } };
      if (isString(payload.error))
        return { type, payload: { requestId: payload.requestId, error: payload.error } };
      return null;
    }

    case 'config/update': {
      const payload = asRecord(record.payload);
      if (
        !payload ||
        !isDesktopSessionPaneSide(payload.desktopSessionPaneSide) ||
        !isPermissionMode(payload.defaultPermissionMode) ||
        !isChatFontSize(payload.chatFontSize) ||
        !isChatFontSize(payload.chatEditorFontSize) ||
        !isString(payload.chatFontFamily)
      ) {
        return null;
      }
      const config: Extract<ExtensionMessage, { type: 'config/update' }>['payload'] = {
        desktopSessionPaneSide: payload.desktopSessionPaneSide,
        defaultPermissionMode: payload.defaultPermissionMode,
        chatFontSize: payload.chatFontSize,
        chatEditorFontSize: payload.chatEditorFontSize,
        chatFontFamily: payload.chatFontFamily,
      };
      if (isChatMaxWidth(payload.chatMaxWidth)) config.chatMaxWidth = payload.chatMaxWidth;
      if (isComposerMaxWidth(payload.composerMaxWidth))
        config.composerMaxWidth = payload.composerMaxWidth;
      if (isBoolean(payload.showFileDiffs)) {
        config.showFileDiffs = payload.showFileDiffs;
      }
      if (isBoolean(payload.expandThinking)) config.expandThinking = payload.expandThinking;
      if (isBoolean(payload.groupActiveEdits)) config.groupActiveEdits = payload.groupActiveEdits;
      if (isBoolean(payload.answerScrollGestures))
        config.answerScrollGestures = payload.answerScrollGestures;
      if (isBoolean(payload.autoHideScrollbar))
        config.autoHideScrollbar = payload.autoHideScrollbar;
      if (isBoolean(payload.showChangedFiles)) config.showChangedFiles = payload.showChangedFiles;
      if (isBoolean(payload.showAutoApproveDots))
        config.showAutoApproveDots = payload.showAutoApproveDots;
      if (payload.busySendMode === 'queue' || payload.busySendMode === 'steer')
        config.busySendMode = payload.busySendMode;
      if (payload.draftScope === 'shared' || payload.draftScope === 'perSession')
        config.draftScope = payload.draftScope;
      if (isDefaultChatOpenMode(payload.defaultOpenMode))
        config.defaultOpenMode = payload.defaultOpenMode;
      if (
        payload.remoteImages === 'off' ||
        payload.remoteImages === 'ask' ||
        payload.remoteImages === 'on'
      )
        config.remoteImages = payload.remoteImages;
      if (isString(payload.promptCompletionModel))
        config.promptCompletionModel = payload.promptCompletionModel;
      if (isBoolean(payload.followupsEnabled)) config.followupsEnabled = payload.followupsEnabled;
      if (isBoolean(payload.shellTitlesEnabled))
        config.shellTitlesEnabled = payload.shellTitlesEnabled;
      if (isString(payload.followupModel)) config.followupModel = payload.followupModel;
      if (isBoolean(payload.debugShowQuotaWarning))
        config.debugShowQuotaWarning = payload.debugShowQuotaWarning;
      if (
        isNumber(payload.debugResetWarningDays) &&
        Number.isFinite(payload.debugResetWarningDays) &&
        payload.debugResetWarningDays >= 5
      )
        config.debugResetWarningDays = payload.debugResetWarningDays;
      if (
        isNumber(payload.promptCacheWarningTokens) &&
        Number.isFinite(payload.promptCacheWarningTokens) &&
        payload.promptCacheWarningTokens >= 0
      )
        config.promptCacheWarningTokens = payload.promptCacheWarningTokens;
      if (isBoolean(payload.autoAttachProblems))
        config.autoAttachProblems = payload.autoAttachProblems;
      if (isBoolean(payload.autoAttachActiveFile))
        config.autoAttachActiveFile = payload.autoAttachActiveFile;
      return { type, payload: config };
    }

    case 'pinned-sessions/sync':
    case 'todo-sessions/sync': {
      const payload = asRecord(record.payload);
      if (
        !Array.isArray(payload?.sessionIds) ||
        !payload.sessionIds.every(isSafePersistedSessionId)
      )
        return null;
      return { type, payload: { sessionIds: [...payload.sessionIds] } };
    }

    case 'session/catalog-invalidated':
    case 'session/history-options-invalidated':
    case 'view/shown':
      return { type };

    case 'theme/update': {
      const payload = asRecord(record.payload);
      if (!payload || !isWebviewThemeKind(payload.theme)) return null;
      if (payload.windowChatTheme !== undefined) {
        const windowTheme = asRecord(payload.windowChatTheme);
        if (!windowTheme || !isString(windowTheme.source)) return null;
        if (windowTheme.reversed !== undefined && !isBoolean(windowTheme.reversed)) return null;
        const reversed = isBoolean(windowTheme.reversed) ? windowTheme.reversed : undefined;
        if (windowTheme.counterpart === null) {
          return {
            type,
            payload: {
              theme: payload.theme,
              windowChatTheme: { source: windowTheme.source, reversed, counterpart: null },
            },
          };
        }
        const counterpart = asRecord(windowTheme.counterpart);
        const colors = asRecord(counterpart?.colors);
        if (
          !counterpart ||
          !isString(counterpart.name) ||
          !isWebviewThemeKind(counterpart.kind) ||
          !colors
        )
          return null;
        const parsedColors: Record<string, string> = {};
        for (const [key, color] of Object.entries(colors)) {
          if (!isString(color)) return null;
          parsedColors[key] = color;
        }
        return {
          type,
          payload: {
            theme: payload.theme,
            windowChatTheme: {
              source: windowTheme.source,
              reversed,
              counterpart: { name: counterpart.name, kind: counterpart.kind, colors: parsedColors },
            },
          },
        };
      }
      return { type, payload: { theme: payload.theme } };
    }

    case 'vscode/open-result': {
      const payload = asRecord(record.payload);
      if (
        !payload ||
        !isNumber(payload.requestId) ||
        (payload.status !== 'opened' &&
          payload.status !== 'unavailable' &&
          payload.status !== 'cancelled')
      ) {
        return null;
      }
      return { type, payload: { requestId: payload.requestId, status: payload.status } };
    }

    case 'api/response': {
      const payload = asRecord(record.payload);
      if (!payload || !isNumber(payload.id)) return null;
      const response: Extract<ExtensionMessage, { type: 'api/response' }>['payload'] = {
        id: payload.id,
      };
      if (payload.error !== undefined) response.error = String(payload.error);
      if (payload.encodedData !== undefined) {
        try {
          if (!(payload.encodedData instanceof Uint8Array)) throw new Error('not bytes');
          response.data = JSON.parse(new TextDecoder().decode(payload.encodedData));
        } catch {
          // Settle the request now instead of letting it wait for its timeout.
          response.error ??= 'Invalid encoded API response';
        }
      } else if (payload.data !== undefined) {
        response.data = payload.data;
      }
      return { type, payload: response };
    }

    case 'queued-messages/sync': {
      const payload = asRecord(record.payload);
      if (!payload || !Array.isArray(payload.messages)) return null;
      if (payload.mutationId !== undefined && !isString(payload.mutationId)) return null;
      for (const message of payload.messages) {
        const item = asRecord(message);
        const queuedContext = asRecord(item?.queuedContext);
        if (
          item?.inlineProblems !== undefined &&
          (!Array.isArray(item.inlineProblems) ||
            !item.inlineProblems.every(isInlineProblemAttachment))
        )
          return null;
        if (
          !item ||
          !isString(item.id) ||
          !isString(item.sessionId) ||
          !isString(item.text) ||
          (item.ownerViewId !== undefined && !isString(item.ownerViewId)) ||
          (item.queuedContext !== undefined && !queuedContext) ||
          (queuedContext?.issuesEnabled !== undefined && !isBoolean(queuedContext.issuesEnabled)) ||
          (queuedContext?.visionDelegationAvailable !== undefined &&
            !isBoolean(queuedContext.visionDelegationAvailable))
        ) {
          return null;
        }
      }
      return {
        type,
        payload: {
          // SAFETY: The extension owns this snapshot; routing-critical queue fields are validated above.
          messages: payload.messages as Extract<
            ExtensionMessage,
            { type: 'queued-messages/sync' }
          >['payload']['messages'],
          mutationId: payload.mutationId,
        },
      };
    }

    case 'queued-messages/session-status': {
      const payload = asRecord(record.payload);
      if (
        !isString(payload?.sessionId) ||
        (payload.status !== 'busy' && payload.status !== 'idle')
      ) {
        return null;
      }
      return { type, payload: { sessionId: payload.sessionId, status: payload.status } };
    }

    case 'queued-messages/claim-result': {
      const payload = asRecord(record.payload);
      const lease = payload?.lease;
      const deniedReason = payload?.deniedReason;
      if (
        !payload ||
        !isNumber(payload.requestId) ||
        !Number.isSafeInteger(payload.requestId) ||
        payload.requestId < 0 ||
        !isString(payload.itemId) ||
        !isString(payload.sessionId) ||
        !isBoolean(payload.granted) ||
        (lease !== undefined && (!isNumber(lease) || !Number.isSafeInteger(lease) || lease <= 0)) ||
        (payload.granted
          ? lease === undefined || deniedReason !== undefined
          : lease !== undefined) ||
        (deniedReason !== undefined && deniedReason !== 'missing')
      ) {
        return null;
      }
      const result: Extract<ExtensionMessage, { type: 'queued-messages/claim-result' }>['payload'] =
        {
          requestId: payload.requestId,
          itemId: payload.itemId,
          sessionId: payload.sessionId,
          granted: payload.granted,
        };
      if (lease !== undefined) result.lease = lease;
      if (deniedReason === 'missing') result.deniedReason = deniedReason;
      return { type, payload: result };
    }

    case 'permission-modes/sync': {
      const payload = asRecord(record.payload);
      const modes = asRecord(payload?.modes);
      if (!modes) return null;
      const entries: Array<
        [
          string,
          Extract<ExtensionMessage, { type: 'permission-modes/sync' }>['payload']['modes'][string],
        ]
      > = [];
      for (const [sessionId, mode] of Object.entries(modes)) {
        if (!isSafePersistedSessionId(sessionId) || !isPermissionMode(mode)) return null;
        entries.push([sessionId, mode]);
      }
      const recoveringSessionIds = payload?.recoveringSessionIds;
      if (
        recoveringSessionIds !== undefined &&
        (!Array.isArray(recoveringSessionIds) ||
          !recoveringSessionIds.every(isSafePersistedSessionId))
      ) {
        return null;
      }
      const parsedPayload: Extract<ExtensionMessage, { type: 'permission-modes/sync' }>['payload'] =
        {
          modes: Object.fromEntries(entries),
        };
      if (recoveringSessionIds) parsedPayload.recoveringSessionIds = recoveringSessionIds;
      return {
        type,
        payload: parsedPayload,
      };
    }

    case 'session-models/sync': {
      const payload = asRecord(record.payload);
      const models = asRecord(payload?.models);
      if (!models) return null;
      const entries: Array<[string, ChatModelSelection]> = [];
      for (const [sessionId, modelValue] of Object.entries(models)) {
        if (!isSafePersistedSessionId(sessionId)) return null;
        const model = asRecord(modelValue);
        if (!model || !isString(model.providerID) || !isString(model.modelID)) return null;
        if (model.variant !== undefined && !isString(model.variant)) return null;
        entries.push([
          sessionId,
          model.variant
            ? { providerID: model.providerID, modelID: model.modelID, variant: model.variant }
            : { providerID: model.providerID, modelID: model.modelID },
        ]);
      }
      const acknowledgement = asRecord(payload?.acknowledgement);
      if (payload?.acknowledgement !== undefined) {
        if (
          !acknowledgement ||
          !isSafePersistedSessionId(acknowledgement.sessionId) ||
          !isString(acknowledgement.selectionId)
        )
          return null;
        return {
          type,
          payload: {
            models: Object.fromEntries(entries),
            acknowledgement: {
              sessionId: acknowledgement.sessionId,
              selectionId: acknowledgement.selectionId,
            },
          },
        };
      }
      return {
        type,
        payload: {
          models: Object.fromEntries(entries),
        },
      };
    }

    case 'session-read-state/sync': {
      const state = asRecord(asRecord(record.payload)?.state);
      if (!state) return null;
      const entries: Array<[string, number]> = [];
      for (const [sessionId, seenAt] of Object.entries(state)) {
        if (
          !isSafePersistedSessionId(sessionId) ||
          !isNumber(seenAt) ||
          !Number.isFinite(seenAt) ||
          seenAt < 0
        )
          return null;
        entries.push([sessionId, seenAt]);
      }
      return { type, payload: { state: Object.fromEntries(entries) } };
    }

    case 'session-plan-state/sync': {
      const payload = asRecord(record.payload);
      const state = asRecord(payload?.state);
      const agents = asRecord(payload?.agents);
      if (!state || !agents) return null;
      const entries: Array<[string, number | null]> = [];
      for (const [sessionId, skippedAt] of Object.entries(state)) {
        if (
          !isSafePersistedSessionId(sessionId) ||
          (skippedAt !== null && (!isNumber(skippedAt) || !Number.isFinite(skippedAt)))
        ) {
          return null;
        }
        entries.push([sessionId, skippedAt]);
      }
      const agentEntries: Array<[string, string]> = [];
      for (const [sessionId, agent] of Object.entries(agents)) {
        if (!isSafePersistedSessionId(sessionId) || !isString(agent) || !agent.trim()) return null;
        agentEntries.push([sessionId, agent]);
      }
      return {
        type,
        payload: {
          state: Object.fromEntries(entries),
          agents: Object.fromEntries(agentEntries),
        },
      };
    }

    case 'session-plan-state/update': {
      const payload = asRecord(record.payload);
      const sessionId = payload?.sessionId;
      if (!isSafePersistedSessionId(sessionId)) return null;
      const skippedAt = payload?.skippedAt;
      if (
        skippedAt !== undefined &&
        skippedAt !== null &&
        (!isNumber(skippedAt) || !Number.isFinite(skippedAt))
      ) {
        return null;
      }
      const agent = payload?.agent;
      if (agent !== undefined && (!isString(agent) || !agent.trim())) return null;
      const selectionId = payload?.selectionId;
      if (
        selectionId !== undefined &&
        (!isString(selectionId) || !selectionId || selectionId.length > 128)
      )
        return null;
      if (skippedAt === undefined && agent === undefined && selectionId === undefined) return null;
      const result: Extract<ExtensionMessage, { type: 'session-plan-state/update' }> = {
        type,
        payload: { sessionId },
      };
      if (skippedAt !== undefined) result.payload.skippedAt = skippedAt;
      if (agent !== undefined) result.payload.agent = agent;
      if (selectionId !== undefined) result.payload.selectionId = selectionId;
      return result;
    }

    case 'model-preferences/sync': {
      if (!asRecord(record.payload)) return null;
      return { type, payload: parseModelPreferences(record.payload) };
    }

    case 'view-attention/update': {
      const payload = asRecord(record.payload);
      if (!payload || !isBoolean(payload.present) || !isBoolean(payload.active)) return null;
      const { present, active, visible } = payload;
      if (visible === undefined) return { type, payload: { present, active } };
      return isBoolean(visible) ? { type, payload: { present, active, visible } } : null;
    }

    case 'editor-tabs/state': {
      const payload = asRecord(record.payload);
      return payload &&
        isBoolean(payload.open) &&
        Array.isArray(payload.sessionIds) &&
        payload.sessionIds.every(isString) &&
        Array.isArray(payload.openSessionIds) &&
        payload.openSessionIds.every(isString) &&
        (payload.activeSessionId === undefined ||
          (isString(payload.activeSessionId) &&
            payload.sessionIds.includes(payload.activeSessionId)))
        ? {
            type,
            payload: {
              open: payload.open,
              sessionIds: payload.sessionIds,
              openSessionIds: payload.openSessionIds,
              activeSessionId: payload.activeSessionId,
            },
          }
        : null;
    }

    case 'quota-continuations/sync': {
      if (!Array.isArray(record.payload)) return null;
      const entries = record.payload.map(parseQuotaContinuation);
      if (!entries.every((entry) => entry !== null && entry.resetAt !== null)) return null;
      return { type, payload: entries };
    }
    case 'schedules/summary': {
      if (record.payload === null) return { type, payload: null };
      const payload = asRecord(record.payload);
      const isCount = (count: unknown): count is number =>
        isNumber(count) && Number.isSafeInteger(count) && count >= 0;
      return payload && isCount(payload.count) && isCount(payload.running)
        ? { type, payload: { count: payload.count, running: payload.running } }
        : null;
    }

    case 'permission-automation/update': {
      const payload = asRecord(record.payload);
      return payload &&
        isBoolean(payload.owner) &&
        isNumber(payload.lease) &&
        Number.isSafeInteger(payload.lease) &&
        payload.lease >= 0
        ? { type, payload: { owner: payload.owner, lease: payload.lease } }
        : null;
    }

    case 'permission/actionable': {
      const payload = asRecord(record.payload);
      return payload && isString(payload.permissionId)
        ? { type, payload: { permissionId: payload.permissionId } }
        : null;
    }

    case 'recovery/interrupted-sessions': {
      const payload = asRecord(record.payload);
      return payload &&
        isNumber(payload.claimId) &&
        Number.isSafeInteger(payload.claimId) &&
        payload.claimId > 0 &&
        Array.isArray(payload.sessionIds) &&
        payload.sessionIds.every(isString)
        ? {
            type,
            payload: { claimId: payload.claimId, sessionIds: [...new Set(payload.sessionIds)] },
          }
        : null;
    }

    case 'ralph/state': {
      const payload = asRecord(record.payload);
      const runs = asRecord(payload?.runs);
      if (!payload || !runs || !Array.isArray(payload.activeIds)) return null;
      for (const run of Object.values(runs)) {
        const acknowledged = asRecord(run)?.legacyMigrationAcknowledged;
        if (acknowledged !== undefined && acknowledged !== true) return null;
      }
      return {
        type,
        payload: {
          // SAFETY: Ralph run payloads are host-owned snapshots; the loop above validates the only migration-only field.
          runs: runs as RalphStatePayload['runs'],
          activeIds: payload.activeIds.filter(isString),
        },
      };
    }

    case 'promptCache/learned': {
      const learnedRecord = asRecord(asRecord(record.payload)?.learned);
      if (!learnedRecord) return null;
      const learned: Record<string, LearnedPromptCacheLifetime> = {};
      for (const [key, entry] of Object.entries(learnedRecord)) {
        const lifetime = asRecord(entry);
        if (key.length > 1024 || !isPositiveFinite(lifetime?.ms) || !isBoolean(lifetime?.bounded))
          return null;
        learned[key] = { ms: lifetime.ms, bounded: lifetime.bounded };
      }
      return { type, payload: { learned } };
    }

    default:
      return null;
  }
}

function isPositiveFinite<T>(value: T): value is T & number {
  return isNumber(value) && Number.isFinite(value) && value > 0;
}

function isChatFontSize<T>(value: T): value is T & number {
  return isNumber(value) && Number.isFinite(value) && value >= 6 && value <= 100;
}

function parseRestartBlockedState<T>(value: T): RestartBlockedState | null {
  const payload = asRecord(value);
  if (
    !payload ||
    !isNumber(payload.totalSessionCount) ||
    !Number.isSafeInteger(payload.totalSessionCount) ||
    payload.totalSessionCount <= 0 ||
    !Array.isArray(payload.directories)
  ) {
    return null;
  }
  const directories = payload.directories.map((directoryValue) => {
    const row = asRecord(directoryValue);
    if (
      !row ||
      (row.directory !== null && !isString(row.directory)) ||
      !isNumber(row.sessionCount) ||
      !Number.isSafeInteger(row.sessionCount) ||
      row.sessionCount <= 0
    ) {
      return null;
    }
    return {
      directory: row.directory,
      sessionCount: row.sessionCount,
    };
  });
  if (directories.some((row) => row === null)) return null;
  const typedDirectories = directories.filter((row) => row !== null);
  if (
    typedDirectories.reduce((total, row) => total + row.sessionCount, 0) !==
    payload.totalSessionCount
  ) {
    return null;
  }
  const result: RestartBlockedState = {
    totalSessionCount: payload.totalSessionCount,
    directories: typedDirectories,
  };
  if (isNumber(payload.checkId) && Number.isSafeInteger(payload.checkId) && payload.checkId >= 0) {
    result.checkId = payload.checkId;
  }
  return result;
}

function isProviderLimitStatus(value: UnknownRecord | null): value is ProviderLimitStatus {
  if (
    !value ||
    !isString(value.providerID) ||
    !value.providerID ||
    (value.modelID !== undefined && value.modelID !== null && !isString(value.modelID)) ||
    (value.source !== 'provider' && value.source !== 'opencode') ||
    !isNumber(value.checkedAt) ||
    !Number.isFinite(value.checkedAt) ||
    value.checkedAt < 0 ||
    (value.note !== undefined && !isString(value.note))
  )
    return false;
  if (value.codexLoginRequired !== undefined) {
    const warning = asRecord(value.codexLoginRequired);
    if (
      value.status !== 'unsupported' ||
      value.providerID !== 'openai' ||
      value.source !== 'provider' ||
      !warning ||
      !isString(warning.connectionID) ||
      !warning.connectionID.trim()
    )
      return false;
  }
  if (value.status === 'error' || value.status === 'unsupported') return isString(value.note);
  if (value.status !== 'available' || !Array.isArray(value.windows)) return false;
  if (value.planName !== undefined && !isString(value.planName)) return false;
  if (
    value.creditBalance !== undefined &&
    (!isNumber(value.creditBalance) ||
      !Number.isFinite(value.creditBalance) ||
      value.creditBalance < 0)
  )
    return false;
  if (value.usageLimitResets !== undefined) {
    const resets = asRecord(value.usageLimitResets);
    if (
      !resets ||
      !isNumber(resets.availableCount) ||
      (resets.credits !== null &&
        (!Array.isArray(resets.credits) ||
          !resets.credits.every((item) => {
            const credit = asRecord(item);
            return (
              credit &&
              isString(credit.title) &&
              (credit.expiresAt === null || isNumber(credit.expiresAt))
            );
          })))
    )
      return false;
  }
  return value.windows.every((item) => {
    const window = asRecord(item);
    return (
      window &&
      isString(window.id) &&
      isString(window.label) &&
      ['requests', 'tokens', 'messages', 'credits', 'usd', 'unknown'].includes(
        String(window.unit)
      ) &&
      isNumber(window.remaining) &&
      Number.isFinite(window.remaining) &&
      (window.limit === null || (isNumber(window.limit) && Number.isFinite(window.limit))) &&
      (window.resetAt === null || (isNumber(window.resetAt) && Number.isFinite(window.resetAt))) &&
      (window.percent == null || (isNumber(window.percent) && Number.isFinite(window.percent)))
    );
  });
}

function isServerStatus(value: UnknownRecord | null): value is ServerStatus {
  if (!value) return false;
  switch (value.state) {
    case 'starting':
      return value.waitingForWindow === undefined || isBoolean(value.waitingForWindow);
    case 'stopped':
      return true;
    case 'running':
      return isString(value.url);
    case 'error':
      return isString(value.message);
    default:
      return false;
  }
}

function isWebviewThemeKind<T>(value: T): value is T & WebviewThemeKind {
  return (
    value === 'light' ||
    value === 'dark' ||
    value === 'high-contrast' ||
    value === 'high-contrast-light'
  );
}

export function isEditorContext<T>(value: T): value is T & EditorContext {
  const record = asRecord(value);
  if (!record) return false;
  if (record.workspacePath !== null && !isString(record.workspacePath)) return false;
  if (
    record.activeWorkspacePath !== undefined &&
    record.activeWorkspacePath !== null &&
    !isString(record.activeWorkspacePath)
  ) {
    return false;
  }
  if (!isActiveFile(record.activeFile)) return false;
  if (!isSelection(record.selection)) return false;
  if (record.workspaceFolders !== undefined && !isWorkspaceFolders(record.workspaceFolders)) {
    return false;
  }
  if (record.editorText !== undefined && !isEditorText(record.editorText)) return false;
  if (record.databaseContext != null && !isDatabaseContext(record.databaseContext)) return false;
  if (record.extensionContexts !== undefined && !isExtensionContexts(record.extensionContexts))
    return false;
  if (!Array.isArray(record.diagnostics)) return false;
  if (
    record.diagnosticsTotal !== undefined &&
    (!isNumber(record.diagnosticsTotal) ||
      !Number.isInteger(record.diagnosticsTotal) ||
      record.diagnosticsTotal < 0)
  ) {
    return false;
  }
  if (record.diagnosticCounts !== undefined) {
    const counts = asRecord(record.diagnosticCounts);
    if (
      !counts ||
      ![counts.errors, counts.warnings].every(
        (count) => isNumber(count) && Number.isSafeInteger(count) && count >= 0
      )
    )
      return false;
  }
  return record.diagnostics.every(isDiagnostic);
}

function isWorkspaceFolders<T>(value: T): boolean {
  return (
    Array.isArray(value) &&
    value.every((item) => {
      const record = asRecord(item);
      return !!record && isString(record.name) && isString(record.path);
    })
  );
}

function parseSiblingWorkspaceAlerts<T>(value: T): SiblingWorkspaceAlert[] | null {
  if (!Array.isArray(value) || value.length > 100) return null;
  const alerts: SiblingWorkspaceAlert[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (
      !record ||
      !isString(record.name) ||
      !isString(record.path) ||
      !isNumber(record.count) ||
      !Number.isSafeInteger(record.count) ||
      record.count < 1 ||
      !Array.isArray(record.kinds) ||
      record.kinds.length < 1 ||
      record.kinds.length > 4 ||
      new Set(record.kinds).size !== record.kinds.length ||
      record.kinds.some(
        (kind) =>
          kind !== 'attention' && kind !== 'completed' && kind !== 'error' && kind !== 'plan-ready'
      )
    ) {
      return null;
    }
    alerts.push({
      name: record.name,
      path: record.path,
      count: record.count,
      kinds: record.kinds,
    });
  }
  return alerts;
}

function isEditorText<T>(value: T): boolean {
  if (value === null) return true;
  const record = asRecord(value);
  return (
    !!record &&
    (record.kind === 'selection' || record.kind === 'dirty-buffer') &&
    (record.path === null || isString(record.path)) &&
    isString(record.relativePath) &&
    isString(record.language) &&
    isSelection(record.range) &&
    record.range !== null &&
    isString(record.text) &&
    isBoolean(record.truncated)
  );
}

function isActiveFile<T>(
  value: T
): value is T & ({ path: string; relativePath: string; language: string } | null) {
  if (value === null) return true;
  const record = asRecord(value);
  return (
    !!record && isString(record.path) && isString(record.relativePath) && isString(record.language)
  );
}

function isSelection<T>(value: T): value is T & ({ startLine: number; endLine: number } | null) {
  if (value === null) return true;
  const record = asRecord(value);
  return (
    !!record &&
    isNumber(record.startLine) &&
    isNumber(record.endLine) &&
    Number.isFinite(record.startLine) &&
    Number.isFinite(record.endLine)
  );
}

export function isInlineProblemAttachment<T>(value: T): value is T & InlineProblemAttachment {
  const record = asRecord(value);
  return (
    !!record &&
    isString(record.id) &&
    /^[\w-]+$/.test(record.id) &&
    isDiagnostic(record.diagnostic) &&
    (record.group === undefined ||
      (Array.isArray(record.group) && record.group.length > 0 && record.group.every(isDiagnostic)))
  );
}

export { isDiagnostic as isEditorDiagnostic };

function isDiagnostic<T>(value: T): value is T & EditorContext['diagnostics'][number] {
  const record = asRecord(value);
  return (
    !!record &&
    isString(record.path) &&
    (record.severity === 'error' || record.severity === 'warning' || record.severity === 'info') &&
    isString(record.message) &&
    isNumber(record.line) &&
    Number.isFinite(record.line) &&
    [record.column, record.endLine, record.endColumn].every(
      (coordinate) =>
        coordinate === undefined ||
        (isNumber(coordinate) && Number.isSafeInteger(coordinate) && coordinate >= 1)
    ) &&
    (record.source === undefined || isString(record.source)) &&
    (record.code === undefined ||
      isString(record.code) ||
      (isNumber(record.code) && Number.isFinite(record.code))) &&
    (record.intersectsSelection === undefined || isBoolean(record.intersectsSelection)) &&
    (record.relatedInformation === undefined ||
      (Array.isArray(record.relatedInformation) &&
        record.relatedInformation.every((item) => {
          const related = asRecord(item);
          return (
            related &&
            isString(related.path) &&
            isString(related.message) &&
            [related.line, related.column].every(
              (coordinate) =>
                isNumber(coordinate) && Number.isSafeInteger(coordinate) && coordinate >= 1
            )
          );
        })))
  );
}

function isLineRange<T>(value: T): value is T & ContextLineRange {
  const record = asRecord(value);
  return (
    !!record &&
    isNumber(record.startLine) &&
    isNumber(record.endLine) &&
    Number.isFinite(record.startLine) &&
    Number.isFinite(record.endLine)
  );
}

function isDroppedFile<T>(value: T): value is T & DroppedFile {
  const record = asRecord(value);
  if (!record) return false;
  if (!isString(record.path) || !isString(record.relativePath)) return false;
  if (record.type !== 'file' && record.type !== 'directory') return false;
  if (
    record.pastedText !== undefined &&
    (record.type !== 'file' ||
      !isString(record.pastedText) ||
      pastedTextBytes(record.pastedText) > MAX_PASTED_TEXT_BYTES)
  )
    return false;
  if (
    record.attachmentSequence !== undefined &&
    (!isNumber(record.attachmentSequence) || !Number.isFinite(record.attachmentSequence))
  ) {
    return false;
  }
  if (
    record.database !== undefined &&
    (record.type !== 'file' || !isDatabaseAttachment(record.database))
  )
    return false;
  if (record.lineRanges === undefined) return true;
  return Array.isArray(record.lineRanges) && record.lineRanges.every(isLineRange);
}

function isClipboardImage<T>(value: T): value is T & ClipboardImageSnapshot {
  const record = asRecord(value);
  return (
    !!record &&
    isString(record.id) &&
    isString(record.url) &&
    isString(record.mime) &&
    isString(record.filename) &&
    isNumber(record.size) &&
    Number.isFinite(record.size) &&
    (record.contentKey === undefined || isString(record.contentKey)) &&
    (record.attachmentSequence === undefined ||
      (isNumber(record.attachmentSequence) && Number.isSafeInteger(record.attachmentSequence))) &&
    (record.contextFile === undefined || isDroppedFile(record.contextFile))
  );
}

function isKnownExtensionMessageType<T>(value: T): value is T & ExtensionMessage['type'] {
  return isString(value) && KNOWN_TYPES.has(value);
}
