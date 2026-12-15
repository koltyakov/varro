import {
  Show,
  Loading,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
  untrack,
} from 'solid-js';
import type { JSX } from '@solidjs/web';
import { storePath } from '@solidjs/signals';
import {
  getAgentConfiguredModel,
  rememberAgentModel,
  resolveAgentSwitchModel,
} from '../lib/agent-model-selection';
import { ariaBoolean } from '../lib/aria';
import {
  consumePlanImplementationDraft,
  isPlanImplementationDraftRequestCurrent,
  planImplementationDraftRequest,
} from '../lib/plan-implementation-draft';
import { getBuildAgentName } from '../hooks/routing-state';
import {
  getPastedTextLanguage,
  createPastedText,
  isLargeTextPaste,
  pastedTextBytes,
  MAX_PASTED_TEXT_BYTES,
  MAX_PASTED_TEXT_TOTAL_BYTES,
} from '../../shared/pasted-text';
import { captureExtensionContexts, hostMetadata } from '../host/extensions';
import { getFollowupActionTitle } from '../../shared/followups';
import { createRecordSnapshots } from '../lib/record-snapshots';
import type { ExtensionContext } from '../../shared/extension-context';
import { cloneExtensionContexts } from '../../shared/extension-context';
import {
  cloneDatabaseContext,
  databaseContextDetail,
  databaseAttachmentDetail,
} from '../../shared/database-context';
import { isSameWorkspacePath, normalizeWorkspaceIdentity } from '../../shared/workspace-path';
import { requestWorkspaceSelection } from '../lib/workspace-selection';
import { traceQueue } from '../lib/queue-trace';
import { toggleIssuesEnabled } from '../lib/state-attachments';
import { prepareForComposerCollapse } from '../lib/message-list-layout';
import { STORAGE_KEYS, writeStored } from '../lib/state-storage';
import type {
  EditorDiagnostic,
  WorkspaceProblemsSnapshot,
  ChatModelSelection,
  DroppedFile,
  DatabaseTableReference,
  ExtensionMessage,
  InitialWebviewState,
  SessionModelRoute,
  SessionTokenBreakdown,
  SessionWorkspaceTarget,
} from '../../shared/protocol';
import {
  formatAttachedDiagnostics,
  formatEditorProblems,
  getEditorIssueCount,
  getProblemsSeverity,
  PROBLEMS_REFERENCE,
  cloneInlineProblems,
  problemReferenceMarker,
  problemReferenceLocation,
  problemReferenceLabel,
  problemReferenceDetails,
  problemReferenceSeverity,
  uniqueProblems,
  attachedProblemKeys,
  hasInlineProblemsForFile,
} from '../lib/editor-problems';
import {
  state,
  inputText,
  readLatestDraftText,
  currentDraftKey,
  draftSessionId,
  onBeforeDraftSwitch,
  writeOwnedDraft,
  inputTextMutationVersion,
  setState,
  setInputText,
  manualWorkspaceSelection,
  setManualWorkspaceSelection,
  nextPastedImageIndex,
  setNextPastedImageIndex,
  resetPastedImageIndex,
  hasActiveQuestion,
  hasActivePermission,
  setSelectedAgent,
  requestComposerFocus,
  setSelectedModel,
  resolveSelectedModel,
  addClipboardImages,
  addNativePdf,
  clearClipboardImages,
  clearNativePdfs,
  MAX_CLIPBOARD_IMAGES,
  MAX_CLIPBOARD_IMAGE_SIZE,
  showModelPicker,
  setShowModelPicker,
  setShowPermissionSettings,
  setShowMcpSettings,
  composerFocusKey,
  removeClipboardImage,
  removeNativePdf,
  addContextFile,
  clearContextFiles,
  removeContextFile,
  enqueueMessage,
  reorderQueuedMessage,
  setQueuedMessagePaused,
  replaceQueuedMessage,
  removeQueuedMessage,
  claimQueuedMessageDispatch,
  releaseQueuedMessageDispatch,
  setQueuedMessageDispatchingId as setDispatchingQueuedMessageId,
  setQueuedMessageFailed,
  setQueuedMessageEdit,
  getPermissionModeForSession,
  requestMessageListScrollToBottom,
  getCurrentDocumentEnabled,
  overrideCurrentDocumentEnabledForSession,
  getProviderLimit,
  getModelDisplayName,
  getSelectedMcpsForSession,
  getAvailableMcpNames,
  toggleCurrentDocumentEnabled,
  getActiveUsageLimitNotice,
  isActiveSessionWorking,
  getSessionTreeRootId,
  getSessionTreeIds,
  getSelectedModelForSession,
  getStoredVariantForModel,
  setSessionUsageLimit,
  isSessionCompacting,
  isSessionAwaitingInput,
  isSessionStatusWorking,
  replaceClipboardImages,
  replaceNativePdfs,
  setNativePdfContextFile,
  setClipboardImageContextFile,
  stripClipboardImagePlaceholders,
  replaceContextFiles,
  connectionInitialized,
  isLoading,
  setErrorRetry,
  loadingLastActivityAt,
  loadingStartedAt,
  getModelRouteNames,
  getReviewerModelNames,
  getMessageLookup,
} from '../lib/state';
import { onMessage, postMessage } from '../lib/bridge';
import { readWebviewInstanceContext } from '../lib/state-stored-values';
import { client, serverEvents } from '../lib/client';
import { requestProviderConnection } from '../lib/provider-connection-state';
import type { ClipboardImage } from '../lib/app-state-types';
import {
  applySessionMcps,
  sendMessage,
  abortSession,
  continueInterruptedSession,
  resumeSteering,
  compactSession,
  editMessage,
  initSession,
  loadOlderSessionPrompts,
  refreshProviderLimit,
  redoSession,
  runSlashCommandByName,
  undoSession,
  reviewSession,
  updatePermissionModeForSession,
} from '../hooks/useOpenCode';
import { normalizeModelVariant } from '../../shared/model-variant';
import { getPromptCompletionVariant } from '../../shared/prompt-completion';
import {
  promptCacheHistorySamples,
  promptCacheLifetimeFor,
  promptCacheUsedAt,
} from '../../shared/prompt-cache-lifetime';
import {
  editingMessage,
  getMessageEditDraftBackup,
  resetMessageEditState,
  setMessageEditDraftBackup,
  startEditingMessage,
  type MessageEditContext,
  type MessageEditRequest,
} from '../lib/message-edit-state';
import { ralphStore } from '../lib/stores/ralph-store';
import { ralphRunner } from './ralph/ralph-runner';
import type { RalphSelectedModel } from '../../shared/ralph';
import type { SessionGoal } from '../../shared/session-goal';
import {
  formatAgentInitial,
  formatAgentLabel,
  formatProviderLimitTitle,
  formatVariantInitial,
  formatVariantLabel,
  getProviderLimitCompactBadges,
  isProviderLimitStale,
} from '../lib/format';
import { createProviderLimitDisplay } from '../lib/provider-limit-display';
import { getVariantsForModel } from '../lib/model-variants';
import {
  getContextWindow,
  isAssistantMessage,
  isContinuationAssistantFinish,
} from '../lib/message-metrics';
import { getPromptTextForClipboardImages } from '../lib/clipboard-images';
import {
  modelSupportsPdf,
  modelPdfInputSupport,
  modelSupportsTools,
  modelSupportsVision,
} from '../lib/model-capabilities';
import { canDelegateVision } from '../lib/vision-delegation';
import {
  getClipboardImageAttachmentSequence,
  getContextFileAttachmentSequence,
  getNativePdfAttachmentSequence,
  reserveAttachmentSequence,
} from '../lib/attachment-order';
import { getLeafPathName, isSamePath } from '../lib/path-display';
import { splitExternalLinkText } from '../lib/external-link';
import { editPencilIcon } from '../lib/ui-icons';
import type { MessageEntry, Session } from '../types';
import {
  formatContextLineRanges,
  getSelectionRangesFromEditorContext,
  hasExplicitContextForPath,
  mergeContextFile,
  subtractContextLineRanges,
  TERMINAL_SELECTION_MARKER,
} from '../../shared/context-files';
import { normalizeSessionTitle } from '../../shared/session-title';
import { SESSION_ID_RE } from '../lib/session-reference';
import { lookupSessionReference } from '../lib/session-reference-lookups';
import { isSubagentCardVisible } from '../lib/subagent-visibility';
import { createOpenCodeMessageID } from '../../shared/opencode-id';
import { getQueuedAttachmentSnapshot } from '../hooks/session/session-send';
import {
  createComposerHistory,
  getComposerHistoryAction,
  type ComposerHistoryAction,
  type ComposerSnapshot,
} from '../lib/composer-history';
import { getCachedSessionMessages, getSessionHistoryPrompts } from '../lib/message-window';
import { recordSessionPause } from '../lib/session-pauses';
import { isSessionResumeMessage } from '../../shared/session-pauses';
import { setError } from '../lib/app-state';
import {
  beginFirstSend,
  detachDiscardableActiveBlankSession,
  getComposerWorkspacePath,
  getDiscardableActiveBlankSessionId,
  getNewChatDraftGeneration,
} from '../lib/new-chat-draft';
import { collapseExpandedDiffOverlays, hasExpandedDiffOverlay } from '../lib/diff-overlay-state';
import { isResolvedTodoStatus, TodoList } from './TodoList';
import { ChangedFilesList, type ChangedFilesSummary } from './ChangedFilesList';
import { ImagePreviewOverlay, createImagePreviewEffect, type PreviewImage } from './ImagePreview';
import { preloadInlineImageDimensions } from './InlineMessageImage';
import { UiIcon } from './UiIcon';
import { showSessionActionFeedback } from './chat/SessionActionFeedback';
import { AttachmentStrip } from './chat-input/AttachmentStrip';
import { isAgentPickerSearchable } from './chat-input/agent-picker-groups';
import { ImageCompressionMenu } from './chat-input/ImageCompressionMenu';
import {
  analyzeImageCompression,
  formatImageBytes,
  hasMeaningfulImageSavings,
} from '../lib/image-compression';
import type { CompressedImage, ImageCompressionAnalysis } from '../lib/image-compression';
import { loadImage } from '../lib/image-loading';
import { ChatInputMainToolbar, ChatInputMetaToolbar } from './chat-input/ChatInputToolbar';
import type { ToolbarSharedProps } from './chat-input/ChatInputToolbar';
import type { PromptCacheActivity } from './chat-input/ContextPopup';
import { dismissComposerOverlays } from './chat-input/composer-overlay-dismiss';
import {
  RichComposerArea,
  type RichComposerChip,
  type RichComposerPasteInsertion,
} from './chat-input/RichComposerArea';
import { DropOverlay } from './chat-input/DropOverlay';
import {
  PendingSteers,
  QUEUED_MESSAGE_DRAG_TYPE,
  QueuedMessages,
  type QueuedMessageItem,
} from './chat-input/QueuedMessages';
import { BackgroundServices } from './chat-input/BackgroundServices';
import { SessionGoalRow } from './chat-input/SessionGoalRow';
import { ComposerBlockGroup, type ComposerBlock } from './chat-input/ComposerBlockGroup';
import { SessionRewindRow } from './chat-input/SessionRewindRow';
import { captureSessionStatusSnapshotTime, sessionStore } from '../lib/stores/session-store';
import { hasUserMessageContent, parseUserMessageContent } from './message/UserMessageContent';
import { formatResetClock, UsageLimitBanner } from './chat-input/UsageLimitBanner';
import { ProviderQuotaWarning } from './chat-input/ProviderQuotaWarning';
import {
  combineContextCharacters,
  countContextCharacters,
  estimateContextBreakdown,
  estimateNestedContextBreakdown,
  type ContextMessageEntry,
} from '../../shared/context-breakdown';
import { createSettledHistoryRanges, sameEntries } from './message-list/history-segments';
import {
  MAX_DROPPED_CONTENT_FILES,
  MAX_DROPPED_CONTENT_FILE_BYTES,
  MAX_DROPPED_CONTENT_TOTAL_BYTES,
} from '../../shared/dropped-content-policy';
import {
  MAX_NATIVE_PDF_TOTAL_BYTES,
  MAX_NATIVE_PDF_FILENAME_LENGTH,
  NATIVE_PDF_MIME,
  getPdfInputError,
  isPdfBytes,
} from '../../shared/native-pdf';
import {
  deriveUsageLimitNotice,
  getExhaustedQuotaResetAt,
  getReportedQuotaResetAt,
  getSafeUsageLimitAction,
  getUsageLimitPresentation,
  isUsageLimitNoticeVisibleForModel,
  shouldDisplayUsageLimitNotice,
} from '../lib/usage-limit';
import {
  getLatestAssistantMessageInfo,
  getLatestAssistantMessageInfoWithTokens,
  getSessionCost,
  accumulateSessionMessageTotals,
  collectSessionModels,
  getSessionTreeTokenBreakdown,
  getSessionTreeTokenBreakdownFromTotals,
  getUserMessageHistoryText,
  mergeCompleteTokenBreakdown,
} from './chat-input/message-usage';
import {
  canToolbarModelEllipsize,
  filterCompactProviderLimitForModel,
  isToolbarControlCompacted,
  isToolbarControlHidden,
  isToolbarInactiveMicHidden,
  isToolbarProviderIconHidden,
  type ToolbarCompactMode,
  type ToolbarControl,
} from './chat-input/toolbar-compact';
import { createToolbarFitter } from './chat-input/toolbar-fit';
import { getLowQuotaWindows } from './chat-input/provider-quota-warning';
import { planMessageHistoryNavigation } from './chat-input/message-history-navigation';
import { PromptCompletion } from './chat-input/prompt-completion';
import { queuedMessageWasAdmitted } from './chat-input/queued-message-history';
import {
  SKILLS_COMMAND_NAME,
  PROBLEMS_COMMAND_NAME,
  getProblemCompletionItems,
  applySlashCompletion,
  createMentionCompletionSource,
  getActiveCompletion,
  getAgentBadgeLine,
  getCompletionSelection,
  getInlineInsertionSuffix,
  getLeadingSlashCommand,
  getMentionCompletionItems,
  getMentionInsertionTrailingSpace,
  getSessionCompletionItems,
  getSessionReferenceIds,
  normalizeSessionLookupQuery,
  shouldPadInlineInsertion,
  shouldRequestMentionFileSearch,
} from './chat-input/completion';
import { forkActiveSession, getSlashCommands } from './chat-input/slash-commands';
import {
  openSideQuestion,
  SIDE_QUESTION_IMAGE_HINT,
  sideQuestionUnavailableReason,
} from '../lib/side-question';
import { getSideQuestionText } from '../../shared/side-question';
import { formatSkillReference, getSkillReferences } from '../lib/skill-reference';
import type { SessionCommandOptions } from '../hooks/session/session-actions';
import {
  collectDroppedPaths,
  parseDroppedText,
  readFileAsBase64,
  readFileAsDataUrl,
  readItemByType,
} from './chat-input/drop-paths';
import { readDroppedDirectory } from './chat-input/drop-directories';
import {
  getPastedContextFiles,
  getPromptTextWithoutContextReferences,
  resolvePastedMentionContextFiles,
} from './chat-input/pasted-context';
import { logError } from '../lib/log';
import {
  acceptQueuedSteer,
  failedSteerQueuedMessageIds,
  getPromptEventText,
  getQueuedMessageWorkspaceDirectory,
  sendWithQueuedModelSnapshot,
  sendQueuedAsSteer,
  canSteerQueuedMessage,
  steeringQueuedMessageIds,
} from './chat-input/queued-steer';
import {
  matchesActiveTurnSelection,
  getActiveTurnSelection,
} from './chat-input/active-turn-selection';
import { isString } from '../lib/runtime-values';
import { LspPicker } from './LspPicker';
import {
  getChatAnnotationLabel,
  readChatAnnotation,
  readChatAnnotationFilePart,
} from '../../shared/chat-annotation';
import { ChatTextAnnotation } from './chat-input/ChatTextAnnotation';
import { McpPicker } from './McpPicker';
import { ModelPicker } from './ModelPicker';

const COMPOSER_BUSY_DISPLAY_SETTLE_DELAY_MS = 700;
/** Root sessions whose history this webview already sent for prompt cache learning. */
const sentPromptCacheHistory = new Set<string>();
const AUTHORITATIVE_QUEUED_STATUS_MAX_AGE_MS = 5_000;
const QUEUED_STATUS_RECONCILIATION_DELAY_MS = 1_000;
const QUEUED_RUNNING_STATUS_RECONCILIATION_DELAY_MS = 5_000;

interface CurrentComposerModel {
  providerID: string | null;
  modelID: string | null;
  variant: string | null;
  providerName: string;
  modelName: string;
  contextLimit: number | null;
}

const EMPTY_CURRENT_COMPOSER_MODEL: CurrentComposerModel = {
  providerID: null,
  modelID: null,
  variant: null,
  providerName: '',
  modelName: '',
  contextLimit: null,
};

function equalStringSets(previous: Set<string>, next: Set<string>) {
  if (previous.size !== next.size) return false;
  for (const value of previous) {
    if (!next.has(value)) return false;
  }
  return true;
}

function isRemoteExtensionHost() {
  return (
    // SAFETY: The surrounding shape or discriminator check establishes the typeof contract used below.
    (window as typeof window & { __initialWebviewState?: Partial<InitialWebviewState> })
      .__initialWebviewState?.remoteExtensionHost === true
  );
}

function composerFiles() {
  return state.droppedFiles;
}

function composerClipboardImages() {
  return state.clipboardImages;
}

function composerNativePdfs() {
  return state.nativePdfs;
}

function removeClipboardImageWithCleanup(id: string) {
  const path = state.clipboardImages.find((image) => image.id === id)?.contextFile?.path;
  removeClipboardImage(id);
  if (path) {
    postMessage({
      type: 'images/release',
      payload: { paths: [path], deferred: false },
    });
  }
}

function removeNativePdfWithCleanup(id: string) {
  const path = state.nativePdfs.find((pdf) => pdf.id === id)?.contextFile?.path;
  removeNativePdf(id);
  if (path) {
    postMessage({
      type: 'images/release',
      payload: { paths: [path], deferred: false },
    });
  }
}

function composerSelection() {
  return state.editorContext.selection;
}

function composerTerminalSelection() {
  return state.terminalSelection;
}

function composerActiveFile() {
  return state.editorContext.activeFile;
}

function queuedMessageEdit() {
  return state.queuedMessageEdit;
}

function dispatchingQueuedMessageId() {
  return state.queuedMessageDispatchingId;
}

function failedQueuedMessageIds() {
  return new Set(state.failedQueuedMessageIds);
}

type QueuedSessionDispatchPhase = {
  itemId: string;
  phase: 'dispatching' | 'admitted' | 'running';
  admittedAt?: number;
  completedBeforeAdmission?: boolean;
  statusCheckAfter?: number;
  statusCheckInFlight?: boolean;
  statusCheckOwner?: symbol;
};

const queuedSessionDispatchPhases = new Map<string, QueuedSessionDispatchPhase>();

function canEditQueuedMessage() {
  return (
    inputText().length === 0 &&
    state.droppedFiles.length === 0 &&
    state.clipboardImages.length === 0 &&
    state.nativePdfs.length === 0 &&
    !state.terminalSelection &&
    !state.attachedDiagnostics
  );
}

function setAttachmentDropEffect(transfer: DataTransfer | null) {
  if (!transfer) return;
  // Chromium suppresses drop when the requested effect is not allowed by the
  // source. Prefer copy, but accept move-only Windows/Shift drags as well.
  switch (transfer.effectAllowed) {
    case 'move':
      transfer.dropEffect = 'move';
      break;
    case 'link':
    case 'linkMove':
      transfer.dropEffect = 'link';
      break;
    case 'none':
      transfer.dropEffect = 'none';
      break;
    default:
      transfer.dropEffect = 'copy';
  }
}

function activeContextEnabled(sessionId?: string | null) {
  return getCurrentDocumentEnabled(sessionId);
}

function openContextFileInEditor(file: DroppedFile) {
  if (file.pastedText !== undefined) {
    postMessage({
      type: 'vscode/open-text',
      payload: {
        content: file.pastedText,
        title: file.relativePath,
        language: getPastedTextLanguage(file.relativePath),
      },
    });
    return;
  }
  postMessage({
    type: 'vscode/open',
    payload: { path: file.path, kind: file.type, line: file.lineRanges?.[0]?.startLine },
  });
}

function captureEditDraftBackup(): MessageEditContext & { text: string } {
  return {
    text: inputText(),
    files: state.droppedFiles.map((file) => ({ ...file })),
    images: state.clipboardImages.map((image) => ({ ...image })),
    pdfs: state.nativePdfs.map((pdf) => ({ ...pdf })),
    terminalSelection: state.terminalSelection ? { ...state.terminalSelection } : null,
    inlineProblems: state.inlineProblems.length
      ? cloneInlineProblems(state.inlineProblems)
      : undefined,
    attachedDiagnostics: state.attachedDiagnostics
      ? {
          ...state.attachedDiagnostics,
          diagnostics: state.attachedDiagnostics.diagnostics.map((d) => ({ ...d })),
        }
      : undefined,
  };
}

function normalizeEditFiles(files: DroppedFile[], mergeWholeFileIntoActiveContext: boolean) {
  const activeFile = state.editorContext.activeFile;
  return files.flatMap((file) => {
    const matchesActiveFile =
      activeFile &&
      file.type === 'file' &&
      (isSamePath(file.path, activeFile.path) ||
        isSamePath(file.path, activeFile.relativePath) ||
        isSamePath(file.relativePath, activeFile.relativePath) ||
        [file.path, file.relativePath].some((path) => {
          const normalizedPath = path.replace(/^\.\//, '');
          return (
            !normalizedPath.includes('/') &&
            !normalizedPath.includes('\\') &&
            isSamePath(normalizedPath, getLeafPathName(activeFile.relativePath))
          );
        }));
    if (!matchesActiveFile) return [file];
    if (mergeWholeFileIntoActiveContext && !file.lineRanges?.length) return [];
    return [{ ...file, path: activeFile.path, relativePath: activeFile.relativePath }];
  });
}

function applyEditContext(context: MessageEditContext, files: DroppedFile[]) {
  setState(storePath('attachedDiagnostics', context.attachedDiagnostics ?? null));
  setState(storePath('inlineProblems', cloneInlineProblems(context.inlineProblems)));
  replaceContextFiles(files);
  const droppedImages = replaceClipboardImages(context.images);
  replaceNativePdfs(context.pdfs ?? []);
  setState(
    storePath(
      'terminalSelection',
      context.terminalSelection ? { ...context.terminalSelection } : null
    )
  );
  return droppedImages;
}

function getSessionTreeIdsForSession(sessionId: string | null | undefined) {
  if (!sessionId) return [];
  const rootId = getSessionTreeRootId(sessionId) || sessionId;
  const treeIds = getSessionTreeIds(rootId);
  return treeIds.length > 0 ? treeIds : [sessionId];
}

function clearUsageLimitsForSessionTree(sessionId: string | null | undefined) {
  for (const id of getSessionTreeIdsForSession(sessionId)) {
    setSessionUsageLimit(id, null);
  }
}

function isAbortSlashCommand(text: string) {
  const command = getLeadingSlashCommand(text);
  return !!command && !command.args && (command.name === 'abort' || command.name === 'stop');
}

function requestAbortSession() {
  void abortSession().catch(() => {});
}

type StagedPastedImage = { url: string; mime: string; size: number; attachmentSequence?: number };
type PastedImageRejection = 'duplicate' | 'limit' | 'oversized' | 'unreadable';
const PASTED_IMAGE_DECODE_CONCURRENCY = 2;
const PASTED_IMAGE_READ_TIMEOUT_MS = 10_000;
// The host answers from memory in a few milliseconds; this only bounds a stalled host.
const COPIED_SELECTION_MATCH_TIMEOUT_MS = 150;
const MAX_PENDING_PASTE_TRANSACTIONS = 16;
const MAX_PENDING_PASTE_IMAGE_BYTES = MAX_CLIPBOARD_IMAGES * MAX_CLIPBOARD_IMAGE_SIZE;

type PasteTransaction = {
  event: ClipboardEvent | null;
  sessionId: string | null;
  mutationVersion: number;
  value: string;
  pastedText: string;
  contextFiles: DroppedFile[];
  insertion: RichComposerPasteInsertion | null | undefined;
  start: number;
  end: number;
  historyEntry: number | null;
  images: Array<StagedPastedImage | null> | undefined;
  imageRejections: Set<PastedImageRejection>;
  imageFiles: File[];
  imageSequences: Map<File, number>;
  imageWorkStarted: boolean;
  mentions: Awaited<ReturnType<typeof resolvePastedMentionContextFiles>> | undefined;
};

function notifyPastedImageRejections(
  rejections: Set<PastedImageRejection>,
  anchor: HTMLElement | undefined
) {
  if (rejections.size === 0) return;

  let message: string;
  if (rejections.size > 1) {
    const reasons: string[] = [];
    if (rejections.has('duplicate')) reasons.push('already attached');
    if (rejections.has('limit')) reasons.push(`${MAX_CLIPBOARD_IMAGES}-image limit reached`);
    if (rejections.has('oversized')) {
      reasons.push(`larger than ${MAX_CLIPBOARD_IMAGE_SIZE / (1024 * 1024)} MB`);
    }
    if (rejections.has('unreadable')) reasons.push('could not be read');
    message = `Some images were not pasted: ${reasons.join(', ')}`;
  } else if (rejections.has('duplicate')) {
    message = 'This image is already attached';
  } else if (rejections.has('limit')) {
    message = `You can attach up to ${MAX_CLIPBOARD_IMAGES} images`;
  } else if (rejections.has('oversized')) {
    message = `Images must be ${MAX_CLIPBOARD_IMAGE_SIZE / (1024 * 1024)} MB or smaller`;
  } else {
    message = 'Could not read the pasted image';
  }

  if (rejections.has('duplicate')) showSessionActionFeedback(message, 'warning', anchor);
  else showSessionActionFeedback(message, 'warning');
}

function mergeTransactionFiles(files: DroppedFile[], committedFiles: DroppedFile[]) {
  const next = files.map((file) => ({ ...file }));
  for (const file of committedFiles) {
    const index = next.findIndex((item) => isSamePath(item.path, file.path));
    if (index === -1) next.push({ ...file });
    else next[index] = { ...file };
  }
  return next;
}

function mergeTransactionImages(
  images: ComposerSnapshot['images'],
  committedImages: ComposerSnapshot['images']
) {
  const next = images.map((image) => ({ ...image }));
  for (const image of committedImages) {
    const index = next.findIndex((item) => item.id === image.id);
    if (index === -1) next.push({ ...image });
    else next[index] = { ...image };
  }
  return next;
}

function applyPasteTransactionText(
  snapshot: ComposerSnapshot,
  transaction: PasteTransaction,
  withdrawPastedMention: boolean,
  imageFilenames: string[]
) {
  const insertion = transaction.insertion;
  if (insertion === undefined) return snapshot;
  const start = Math.min(transaction.start, snapshot.text.length);
  const end = Math.min(transaction.end, snapshot.text.length);
  const insertedText = snapshot.text.slice(start, end);
  if (insertion && insertedText !== insertion.text) return snapshot;

  const sourceText = insertion && !withdrawPastedMention ? insertedText : '';
  const before = snapshot.text.slice(0, start);
  const after = snapshot.text.slice(end);
  const textWithoutMarker = `${before}${sourceText}${after}`;
  const marker = imageFilenames.map((filename) => `[${filename}]`).join(' ');
  const markerOffset = before.length + sourceText.length;
  const shouldInsertMarker = marker.length > 0 && insertion !== null;
  const prefix =
    shouldInsertMarker && shouldPadInlineInsertion(textWithoutMarker[markerOffset - 1]) ? ' ' : '';
  const suffix =
    shouldInsertMarker && markerOffset < textWithoutMarker.length
      ? getInlineInsertionSuffix(textWithoutMarker, markerOffset)
      : '';
  const replacement = `${sourceText}${prefix}${shouldInsertMarker ? marker : ''}${suffix}`;
  const nextText = `${before}${replacement}${after}`;
  const delta = replacement.length - (end - start);
  const nextCaret =
    snapshot.caret > end
      ? snapshot.caret + delta
      : snapshot.caret >= start
        ? start + replacement.length
        : snapshot.caret;
  return { ...snapshot, text: nextText, caret: nextCaret };
}

export async function sendDroppedContent(droppedFiles: File[]) {
  if (droppedFiles.length === 0) return;

  const acceptedFiles: File[] = [];
  let totalSize = 0;
  for (const file of droppedFiles.slice(0, MAX_DROPPED_CONTENT_FILES)) {
    if (
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      file.size > MAX_DROPPED_CONTENT_FILE_BYTES ||
      totalSize + file.size > MAX_DROPPED_CONTENT_TOTAL_BYTES
    ) {
      continue;
    }
    totalSize += file.size;
    acceptedFiles.push(file);
  }

  for (const file of acceptedFiles) {
    try {
      const base64 = await readFileAsBase64(file);
      postMessage({
        type: 'files/drop-content',
        payload: { files: [{ name: file.name, content: base64, size: file.size }] },
      });
    } catch (err) {
      postMessage({
        type: 'log',
        payload: {
          msg: 'sendDroppedContent:readFailed',
          error: err instanceof Error ? err.message : String(err),
          level: 'warn',
        },
      });
    }
  }
}

function isPdfFile(file: File) {
  return file.type === NATIVE_PDF_MIME || file.name.toLowerCase().endsWith('.pdf');
}

async function readPdfFile(file: File) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!isPdfBytes(bytes)) throw new Error('Invalid PDF header');
  const dataUrl = await readFileAsDataUrl(file);
  const encoded = dataUrl.slice(dataUrl.indexOf(',') + 1);
  if (!encoded) throw new Error('Failed to encode PDF');
  return {
    url: `data:${NATIVE_PDF_MIME};base64,${encoded}`,
    size: bytes.byteLength,
  };
}

function attachCurrentDiagnostics() {
  if (!state.autoAttachProblems) {
    showSessionActionFeedback('Problems context is disabled in settings');
    return;
  }
  if (state.editorContext.diagnostics.length === 0) {
    showSessionActionFeedback('No issues found');
    return;
  }
  setState(
    storePath('attachedDiagnostics', {
      diagnostics: state.editorContext.diagnostics.map((diagnostic) => ({ ...diagnostic })),
      total: state.editorContext.diagnosticsTotal ?? state.editorContext.diagnostics.length,
    })
  );
}

function postSessionModelSelection(
  sessionId: string,
  model: RalphSelectedModel,
  selectionId?: string
) {
  postMessage({
    type: 'session-model/update',
    payload: {
      sessionId,
      selectionId,
      model: {
        providerID: model.providerID,
        modelID: model.modelID,
        variant: model.variant ? model.variant : undefined,
      },
    },
  });
}

function isQueuedSessionHydrating(sessionId: string) {
  return state.messagesLoading && state.activeSessionId === sessionId;
}

const pendingWorkspacePath = () => state.pendingWorkspaceSelectionPath;
const setPendingWorkspacePath = (path: string | null) =>
  setState(storePath('pendingWorkspaceSelectionPath', path));

function detachBlankSessionForWorkspace(path: string | null) {
  const blankSessionId = getDiscardableActiveBlankSessionId();
  if (!blankSessionId) return;
  const session = state.sessions.find((item) => item.id === blankSessionId);
  if (!session) return;
  const matchesTarget =
    path === null
      ? session.workspaceScope === 'workspace'
      : session.workspaceScope !== 'workspace' && isSameWorkspacePath(session.directory, path);
  if (!matchesTarget) detachDiscardableActiveBlankSession();
}

function getFileSearchScopeKey() {
  return JSON.stringify({
    primary: normalizeWorkspaceIdentity(state.editorContext.workspacePath),
    folders: (state.editorContext.workspaceFolders ?? []).map((folder) => [
      folder.name,
      normalizeWorkspaceIdentity(folder.path),
    ]),
  });
}

export type QuotaResetSection = { messageId(): string | undefined; render(): JSX.Element };

export function ChatInput(
  props: {
    newSession?: boolean;
    onBeforeSend?: () => void;
    onQuotaResetSection?: (section: QuotaResetSection | null) => void;
  } = {}
) {
  const queueOwnerViewId = readWebviewInstanceContext()?.viewId ?? 'sidebar';
  const ownsQueuedMessage = (item: (typeof state.queuedMessages)[number]) =>
    (item.ownerViewId ?? 'sidebar') === queueOwnerViewId;
  let richEditorRef: HTMLDivElement | undefined;
  let containerRef: HTMLDivElement | undefined;
  let inputFrameRef: HTMLDivElement | undefined;
  let composerDisposed = false;
  let pdfAttachmentEpoch = 0;
  let permissionPickerRef: HTMLButtonElement | undefined;
  let permissionPopoverRef: HTMLDivElement | undefined;
  let agentPickerRef: HTMLButtonElement | undefined;
  let agentPopoverRef: HTMLDivElement | undefined;
  let workspacePickerRef: HTMLButtonElement | undefined;
  let workspacePopoverRef: HTMLDivElement | undefined;
  let modelPickerRef: HTMLButtonElement | undefined;
  let modelPopoverRef: HTMLDivElement | undefined;
  let mcpPickerRef: HTMLButtonElement | undefined;
  let mcpPopoverRef: HTMLDivElement | undefined;
  let mcpAuthDialogRef: HTMLDivElement | undefined;
  let lspPickerRef: HTMLButtonElement | undefined;
  let lspPopoverRef: HTMLDivElement | undefined;
  let toolbarRef: HTMLDivElement | undefined;
  let toolbarLeftRef: HTMLDivElement | undefined;
  let toolbarRightRef: HTMLDivElement | undefined;
  let variantPickerRef: HTMLButtonElement | undefined;
  let variantPopoverRef: HTMLDivElement | undefined;
  let contextButtonRef: HTMLButtonElement | undefined;
  let contextPopupRef: HTMLDivElement | undefined;
  let providerLimitButtonRef: HTMLButtonElement | undefined;
  let providerLimitPopupRef: HTMLDivElement | undefined;
  let busyMenuRef: HTMLDivElement | undefined;
  let busyToggleRef: HTMLButtonElement | undefined;
  const [isDraggingOver, setIsDraggingOver] = createSignal(false);
  const [showAgentPicker, setShowAgentPicker] = createSignal(false);
  const [showWorkspacePicker, setShowWorkspacePicker] = createSignal(false);
  const [agentFocusIndex, setAgentFocusIndex] = createSignal(0);
  const [showBusyMenu, setShowBusyMenu] = createSignal(false);
  const [showVariantPicker, setShowVariantPicker] = createSignal(false);
  const [showPermissionModePicker, setShowPermissionModePicker] = createSignal(false);
  const [showContextPopup, setShowContextPopup] = createSignal(false);
  const [completeTokenBreakdown, setCompleteTokenBreakdown] = createSignal<{
    rootId: string;
    breakdown: SessionTokenBreakdown;
    nestedBreakdown: ReturnType<typeof estimateNestedContextBreakdown>;
    models: SessionModelRoute[];
  } | null>(null);
  const [showProviderLimitPopup, setShowProviderLimitPopup] = createSignal(false);
  const [showMcpPicker, setShowMcpPicker] = createSignal(false);
  const [mcpPickerQuery, setMcpPickerQuery] = createSignal('');
  const [showLspPicker, setShowLspPicker] = createSignal(false);
  const [editSelectedModel, setEditSelectedModel] = createSignal<RalphSelectedModel | null>(null);
  const [editSelectedAgent, setEditSelectedAgent] = createSignal<string | null>(null);
  // Set only when the user picks an agent while editing, not when the edit loads its own.
  let pickedEditAgent: { messageId: string; originalAgent: string | null; agent: string } | null =
    null;
  const [workspaceSendPending, setWorkspaceSendPending] = createSignal(false);
  const authoritativeQueuedSessionStatuses = new Map<
    string,
    { status: 'busy' | 'idle'; observedAt: number; revision: number; snapshotStartedAt?: number }
  >();
  let authoritativeQueuedStatusRevision = 0;
  const queuedStatusReconciliationOwner = Symbol();
  // Queue effects can run during construction, before the dispatch helpers below are reached.
  let queueDispatchTimer: ReturnType<typeof setTimeout> | 0 = 0;
  let queuedStatusReconciliationTimer: ReturnType<typeof setTimeout> | 0 = 0;
  let queueDispatchDisposed = false;
  const composerSessionId = () => (props.newSession ? null : draftSessionId());
  let pdfAttachmentSessionId = untrack(composerSessionId);
  const invalidatePendingPdfAttachments = () => {
    pdfAttachmentEpoch += 1;
  };
  createEffect(composerSessionId, (sessionId) => {
    if (sessionId === pdfAttachmentSessionId) return;
    pdfAttachmentSessionId = sessionId;
    invalidatePendingPdfAttachments();
  });
  const composerEditingMessage = () => (props.newSession ? null : editingMessage());
  const composerSelectedAgent = () =>
    composerEditingMessage()
      ? (editSelectedAgent() ?? composerEditingMessage()?.agent ?? state.selectedAgent)
      : state.selectedAgent;
  const [submittingEdit, setSubmittingEdit] = createSignal<MessageEditRequest | null>(null);
  const editReconciliationPending = () => {
    const editing = composerEditingMessage();
    return !!editing && editing === submittingEdit() && editing.sessionId === composerSessionId();
  };
  const composerHasActiveQuestion = () => !props.newSession && hasActiveQuestion();
  const composerHasActivePermission = () => !props.newSession && hasActivePermission();
  const canSelectWorkspace = createMemo(
    () =>
      !!props.newSession ||
      (!state.messagesLoading &&
        !getMessageLookup().bySessionId.get(composerSessionId() ?? '')?.length)
  );
  const selectedWorkspacePath = createMemo(() => getComposerWorkspacePath(props.newSession));

  let previousDraftNonempty = untrack(
    () =>
      inputText().trim().length > 0 ||
      state.droppedFiles.length > 0 ||
      state.clipboardImages.length > 0 ||
      state.nativePdfs.length > 0 ||
      !!state.terminalSelection ||
      !!state.attachedDiagnostics
  );

  async function attachNativePdfFiles(files: File[], sequences?: ReadonlyMap<File, number>) {
    const ownerSessionId = composerSessionId();
    const ownerEpoch = pdfAttachmentEpoch;
    const ownsComposer = () =>
      !composerDisposed &&
      composerSessionId() === ownerSessionId &&
      pdfAttachmentEpoch === ownerEpoch;
    const fileSequences =
      sequences ?? new Map(files.map((file) => [file, reserveAttachmentSequence()]));
    let remaining =
      MAX_NATIVE_PDF_TOTAL_BYTES - state.nativePdfs.reduce((total, pdf) => total + pdf.size, 0);
    let rejected = false;
    for (const file of files) {
      if (
        !Number.isSafeInteger(file.size) ||
        file.size <= 0 ||
        file.size > remaining ||
        file.name.length > MAX_NATIVE_PDF_FILENAME_LENGTH
      ) {
        rejected = true;
        continue;
      }
      try {
        const content = await readPdfFile(file);
        if (!ownsComposer()) return;
        if (content.size !== file.size) throw new Error('PDF size changed while reading');
        const id = createAttachmentID();
        // SAFETY: The surrounding shape or discriminator check establishes the File contract used below.
        const path = (file as File & { path?: string }).path;
        const added = addNativePdf({
          id,
          url: content.url,
          mime: NATIVE_PDF_MIME,
          filename: file.name || 'document.pdf',
          size: content.size,
          attachmentSequence: fileSequences.get(file),
          contextFile: path
            ? { path, relativePath: file.name || path, type: 'file' as const }
            : undefined,
        });
        if (added) {
          remaining -= content.size;
          if (!path) {
            postMessage({
              type: 'pdfs/store',
              payload: {
                id,
                name: file.name || 'document.pdf',
                content: content.url.slice(content.url.indexOf(',') + 1),
                size: content.size,
              },
            });
          }
        } else rejected = true;
      } catch (err) {
        if (!ownsComposer()) return;
        logError('chat-input:readPdf', err);
        rejected = true;
      }
    }
    if (rejected) {
      showSessionActionFeedback(
        'PDFs need a PDF header, filenames of 512 characters or less, and a total size of 20 MiB or less',
        'warning'
      );
    }
  }

  // Editing a queued message shows its document toggle for that session only;
  // the composer's own preference returns once the edit ends.
  let restoreQueuedEditCurrentDocument: (() => void) | null = null;
  const restoreCurrentDocumentAfterQueuedEdit = () => {
    const restore = restoreQueuedEditCurrentDocument;
    restoreQueuedEditCurrentDocument = null;
    if (restore) untrack(restore);
  };
  // A settled cleanup may write app state on unmount; an onCleanup write is an owned write.
  onSettled(() => restoreCurrentDocumentAfterQueuedEdit);
  createEffect(queuedMessageEdit, (edit) => {
    if (!edit) restoreCurrentDocumentAfterQueuedEdit();
  });

  createEffect(
    () => {
      const queuedEdit = queuedMessageEdit();
      if (!queuedEdit) return;
      const queuedEditExists = state.queuedMessages.some((message) => message.id === queuedEdit.id);
      if (!queuedEditExists || composerSessionId() !== queuedEdit.sessionId) return 'cancel';
      if (composerEditingMessage()) return 'clear';
      return undefined;
    },
    (action) => {
      if (action === 'cancel') untrack(cancelQueuedMessageEdit);
      else if (action === 'clear') setQueuedMessageEdit(null);
    }
  );

  type PopupKind =
    | 'workspace'
    | 'agent'
    | 'variant'
    | 'model'
    | 'permission'
    | 'context'
    | 'providerLimit'
    | 'busy'
    | 'lsp'
    | 'mcp';
  const closePopups = (except?: PopupKind) => {
    if (except !== 'workspace') setShowWorkspacePicker(false);
    if (except !== 'agent') setShowAgentPicker(false);
    if (except !== 'variant') setShowVariantPicker(false);
    if (except !== 'model') setShowModelPicker(false);
    if (except !== 'mcp') setShowMcpPicker(false);
    if (except !== 'lsp') setShowLspPicker(false);
    if (except !== 'permission') setShowPermissionModePicker(false);
    if (except !== 'context') setShowContextPopup(false);
    if (except !== 'providerLimit') setShowProviderLimitPopup(false);
    if (except !== 'busy') setShowBusyMenu(false);
  };
  // Toggles one popup, closing every other popup first, and returns its new open state.
  const togglePopup = (
    kind: PopupKind,
    shown: () => boolean,
    setShown: (next: boolean) => void
  ) => {
    const next = !shown();
    closePopups(next ? kind : undefined);
    setShown(next);
    return next;
  };
  const anyComposerPopupOpen = () =>
    showWorkspacePicker() ||
    showAgentPicker() ||
    showVariantPicker() ||
    showModelPicker() ||
    showMcpPicker() ||
    showLspPicker() ||
    showPermissionModePicker() ||
    showContextPopup() ||
    showProviderLimitPopup() ||
    showBusyMenu();

  createEffect(
    () => {
      const pending = pendingWorkspacePath();
      return pending && isSameWorkspacePath(state.editorContext.workspacePath, pending);
    },
    (selected) => {
      if (selected) {
        setPendingWorkspacePath(null);
      }
    }
  );

  const [isFocused, setIsFocused] = createSignal(false);
  // The dictation button reports deactivation from cleanup when it unmounts.
  const [dictationRequested, setDictationRequested] = createSignal(false, { ownedWrite: true });
  const [promptComposing, setPromptComposing] = createSignal(false);
  const [composerSelectionCollapsed, setComposerSelectionCollapsed] = createSignal(true);
  const [historyIndex, setHistoryIndex] = createSignal<number | null>(null);
  const [historyDraft, setHistoryDraft] = createSignal('');
  const [loadingOlderMessageHistory, setLoadingOlderMessageHistory] = createSignal(false);
  const [caretPosition, setCaretPosition] = createSignal(0);
  // Guards async attachment follow-ups against landing in a torn-down composer.
  const pendingPasteTransactions: PasteTransaction[] = [];
  const pasteTransactionsByEvent = new Map<ClipboardEvent, PasteTransaction>();
  const pendingImageStores = new Map<string, string>();
  const [imageStoreRevision, setImageStoreRevision] = createSignal(0);
  const [imageLoadResults, setImageLoadResults] = createSignal(
    new Map<string, { url: string; error: string | null }>()
  );
  const pendingImageLoads = new Map<string, { url: string }>();
  const [imageAnalyses, setImageAnalyses] = createSignal(
    new Map<string, { url: string; analysis: ImageCompressionAnalysis | null }>()
  );
  const [originalImages, setOriginalImages] = createSignal(new Map<string, ClipboardImage>());
  const [compressionMenu, setCompressionMenu] = createSignal<{
    id: string;
    x: number;
    y: number;
  } | null>(null);
  const [compressionBusy, setCompressionBusy] = createSignal(false);
  const [compressionError, setCompressionError] = createSignal<string | null>(null);
  let compressionEpoch = 0;
  let imageAnalysisQueue = Promise.resolve();
  const pendingImageAnalyses = new Map<
    string,
    { id: string; url: string; controller: AbortController }
  >();
  const cancelImageAnalyses = () => {
    for (const pending of pendingImageAnalyses.values()) pending.controller.abort();
    pendingImageAnalyses.clear();
  };
  onCleanup(cancelImageAnalyses);
  const compressionOwner = createMemo(() =>
    JSON.stringify([
      composerSessionId(),
      getFileSearchScopeKey(),
      getNewChatDraftGeneration(),
      composerEditingMessage()?.messageId,
    ])
  );
  const pendingTableAttachments = new Map<
    string,
    {
      sessionId: string | null;
      scope: string;
      generation: number;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const [pendingTableCount, setPendingTableCount] = createSignal(0);
  const [pendingProblems, setPendingProblems] = createSignal(false);
  const [workspaceProblems, setWorkspaceProblems] = createSignal<WorkspaceProblemsSnapshot | null>(
    null
  );
  const [problemsError, setProblemsError] = createSignal<string | null>(null);
  let problemsRequest: AbortController | undefined;
  onCleanup(() => problemsRequest?.abort());
  const cancelPendingTableAttachments = () => {
    for (const request of pendingTableAttachments.values()) clearTimeout(request.timer);
    pendingTableAttachments.clear();
  };
  const clearPendingTableAttachments = () => {
    cancelPendingTableAttachments();
    setPendingTableCount(0);
  };
  createEffect(
    () => [composerSessionId(), getFileSearchScopeKey()] as const,
    ([sessionId, scope]) => {
      for (const request of pendingTableAttachments.values()) {
        if (request.sessionId !== sessionId || request.scope !== scope) {
          clearPendingTableAttachments();
          break;
        }
      }
    }
  );
  const pastedImageDecodeQueues = Array.from({ length: PASTED_IMAGE_DECODE_CONCURRENCY }, () =>
    Promise.resolve()
  );
  let nextPastedImageDecodeQueue = 0;
  let pendingPasteImageBytes = 0;
  const preloadPastedImageDimensions = (url: string) => {
    const queueIndex = nextPastedImageDecodeQueue++ % pastedImageDecodeQueues.length;
    const operation = pastedImageDecodeQueues[queueIndex]!.then(() =>
      composerDisposed ? undefined : preloadInlineImageDimensions(url)
    );
    pastedImageDecodeQueues[queueIndex] = operation.catch(() => {});
    return operation;
  };
  onCleanup(() => {
    composerDisposed = true;
    invalidatePendingPdfAttachments();
    pendingPasteTransactions.length = 0;
    pasteTransactionsByEvent.clear();
    pendingImageStores.clear();
    pendingImageLoads.clear();
    cancelPendingTableAttachments();
    pendingPasteImageBytes = 0;
  });
  const [completionIndex, setCompletionIndex] = createSignal(0);
  const [fileSearchResults, setFileSearchResults] = createSignal<DroppedFile[]>([]);
  const [tableSearchResults, setTableSearchResults] = createSignal<DatabaseTableReference[]>([]);
  const [sessionSearchResults, setSessionSearchResults] = createSignal<Session[]>([]);
  const [sessionReferences, setSessionReferences] = createSignal<
    Record<string, Pick<Session, 'id' | 'title' | 'directory'>>
  >({});
  const [showFileSearchHint, setShowFileSearchHint] = createSignal(false);
  const [suppressCompletion, setSuppressCompletion] = createSignal(false);
  const [toolbarCompactMode, setToolbarCompactMode] = createSignal<ToolbarCompactMode>('full');
  const [sendComposerMinHeight, publishSendComposerMinHeight] = createSignal(0);
  // Queueing holds and releases in one tick, before the signal publishes the held height.
  let heldSendComposerMinHeight = 0;
  const setSendComposerMinHeight = (height: number) => {
    heldSendComposerMinHeight = height;
    publishSendComposerMinHeight(height);
  };
  let latestFileSearchRequestId = 0;
  let latestFileSearchQuery = '';
  let latestFileSearchScope = untrack(getFileSearchScopeKey);
  let fileSearchTimer: ReturnType<typeof setTimeout> | null = null;
  let sessionSearchTimer: ReturnType<typeof setTimeout> | null = null;
  let sessionSearchAbortController: AbortController | undefined;
  const pendingSessionReferenceIds = new Set<string>();
  let micAvailable = false;
  const toolbarFitter = createToolbarFitter({
    getToolbar: () => toolbarRef,
    getLeftGroup: () => toolbarLeftRef,
    getRightGroup: () => toolbarRightRef,
    isMicAvailable: () => micAvailable,
    setMode: setToolbarCompactMode,
  });
  let heldComposerSessionId: string | null = null;
  let heldComposerMessageCount = 0;
  let composerCollapseFrame = 0;
  const [sendAnimationActive, setSendAnimationActive] = createSignal(false);
  let clearSendAnimation: (() => void) | undefined;

  function animateSubmittedContent() {
    clearSendAnimation?.();
    const frame = inputFrameRef;
    if (!frame || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const bounds = frame.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const overlay = document.createElement('div');
    overlay.className = 'composer-send-exit';
    overlay.inert = true;
    overlay.setAttribute('aria-hidden', 'true');
    frame.append(overlay);
    setSendAnimationActive(true);
    for (const source of frame.querySelectorAll<HTMLElement>(
      ':scope > .chat-attachments-container, :scope > .chat-editor-container'
    )) {
      const sourceBounds = source.getBoundingClientRect();
      const clone = source.cloneNode(true);
      if (!(clone instanceof HTMLElement)) continue;
      // Context toggles remain available for the next draft; only submitted chips exit.
      for (const toggle of clone.querySelectorAll<HTMLElement>(
        '.chat-attachment-chip[aria-pressed]'
      )) {
        toggle.style.visibility = 'hidden';
      }
      for (const element of [clone, ...clone.querySelectorAll<HTMLElement>('*')]) {
        element.removeAttribute('id');
        element.removeAttribute('role');
        element.removeAttribute('contenteditable');
        element.removeAttribute('tabindex');
      }
      Object.assign(clone.style, {
        position: 'absolute',
        margin: '0',
        left: `${sourceBounds.left - bounds.left - frame.clientLeft}px`,
        top: `${sourceBounds.top - bounds.top - frame.clientTop}px`,
        width: `${sourceBounds.width}px`,
        height: `${sourceBounds.height}px`,
        overflow: 'hidden',
      });
      overlay.append(clone);
      const clonedEditor = clone.querySelector('.rich-composer');
      if (clonedEditor && richEditorRef) clonedEditor.scrollTop = richEditorRef.scrollTop;
    }
    const clear = () => {
      clearTimeout(timeout);
      overlay.remove();
      if (clearSendAnimation === clear) {
        clearSendAnimation = undefined;
        setSendAnimationActive(false);
      }
    };
    const timeout = setTimeout(clear, 220);
    overlay.addEventListener('animationend', (event) => {
      if (event.target === overlay) clear();
    });
    clearSendAnimation = clear;
  }

  createEffect(
    composerSessionId,
    (sessionId, previousSessionId) => {
      if (previousSessionId || !sessionId) clearSendAnimation?.();
    },
    { defer: true }
  );
  onCleanup(() => {
    // Detach first so teardown removes the overlay without writing the disposed animation state.
    const clear = clearSendAnimation;
    clearSendAnimation = undefined;
    clear?.();
  });

  function holdComposerHeightUntilMessageAppend(sessionId: string | null) {
    if (!inputFrameRef) return;
    const height = inputFrameRef.getBoundingClientRect().height;
    releaseHeldComposerHeight();
    heldComposerSessionId = sessionId;
    heldComposerMessageCount = state.messages.length;
    setSendComposerMinHeight(height);
  }

  function releaseHeldComposerHeight(animate = false) {
    heldComposerSessionId = null;
    heldComposerMessageCount = 0;
    if (animate && heldSendComposerMinHeight > 0) {
      if (composerCollapseFrame) return;
      // Wait for both the text and attachment clears to reach the DOM before measuring.
      composerCollapseFrame = requestAnimationFrame((startedAt) => {
        composerCollapseFrame = 0;
        const frame = inputFrameRef;
        const divider = frame?.querySelector('.chat-input-toolbar-divider');
        if (
          !frame?.isConnected ||
          !divider ||
          window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        ) {
          setSendComposerMinHeight(0);
          return;
        }
        const bounds = frame.getBoundingClientRect();
        // The divider's auto margin keeps the toolbar at the bottom. Subtract that
        // free space to measure natural height without briefly releasing the hold.
        const toHeight = bounds.height - parseFloat(getComputedStyle(divider).marginTop);
        if (bounds.height <= toHeight + 1) {
          setSendComposerMinHeight(0);
          return;
        }
        const step = (now: number) => {
          const progress = Math.min(1, (now - startedAt) / 220);
          const eased = progress * progress * (3 - 2 * progress);
          const nextHeight = bounds.height + (toHeight - bounds.height) * eased;
          const currentBounds = frame.getBoundingClientRect();
          const naturalHeight =
            currentBounds.height - parseFloat(getComputedStyle(divider).marginTop);
          // Reserve each disappearing slice before layout can clamp the transcript.
          prepareForComposerCollapse(
            frame,
            currentBounds.height - Math.max(naturalHeight, nextHeight)
          );
          // A minimum height lets a newly typed draft grow freely during the collapse.
          setSendComposerMinHeight(progress < 1 ? nextHeight : 0);
          composerCollapseFrame = progress < 1 ? requestAnimationFrame(step) : 0;
        };
        composerCollapseFrame = requestAnimationFrame(step);
      });
      return;
    }
    if (animate) return;
    cancelAnimationFrame(composerCollapseFrame);
    composerCollapseFrame = 0;
    setSendComposerMinHeight(0);
  }

  createEffect(
    composerSessionId,
    (sessionId, previousSessionId) => {
      // Creating the first session keeps this composer mounted through the send.
      releaseHeldComposerHeight(!previousSessionId && !!sessionId);
    },
    { defer: true }
  );
  // The held height is disposed with the composer; only its collapse frame outlives it.
  onCleanup(() => {
    cancelAnimationFrame(composerCollapseFrame);
    composerCollapseFrame = 0;
  });

  createEffect(
    () => {
      if (sendComposerMinHeight() <= 0) return;
      const heldSessionId = heldComposerSessionId;
      if (!heldSessionId) return;
      const activeSessionId = state.activeSessionId;
      const messageCount = state.messages.length;
      if (activeSessionId !== heldSessionId || messageCount > heldComposerMessageCount) {
        return activeSessionId === heldSessionId;
      }
      return undefined;
    },
    (animate) => {
      if (animate !== undefined) releaseHeldComposerHeight(animate);
    }
  );

  // Keep the exact pasted text with history so undo restores partial-line selections too.
  const pastedFileChipText = new Map<string, { ranges: string | null; text: string }>();
  const [pendingCopiedSelectionPaste, setPendingCopiedSelectionPaste] = createSignal<{
    sessionId: string | null;
    mutationVersion: number;
    value: string;
    insertion: RichComposerPasteInsertion;
  } | null>(null);
  const pendingPasteInsertion = () => {
    const pending = pendingCopiedSelectionPaste();
    return pending &&
      pending.sessionId === composerSessionId() &&
      pending.mutationVersion === inputTextMutationVersion() &&
      pending.value === inputText()
      ? pending.insertion
      : undefined;
  };

  /** Attaches generated text, such as a plan, within the same limits as a paste. */
  function attachPlanText(name: string, text: string) {
    const size = pastedTextBytes(text);
    if (
      size > MAX_PASTED_TEXT_BYTES ||
      size +
        composerFiles().reduce((sum, file) => sum + pastedTextBytes(file.pastedText ?? ''), 0) >
        MAX_PASTED_TEXT_TOTAL_BYTES
    ) {
      showSessionActionFeedback(
        'The plan is too large to attach. The linked session still holds it.',
        'warning'
      );
      return null;
    }
    const file = { ...createPastedText(text), relativePath: name };
    addContextFile(file);
    return file;
  }

  function attachLargePaste(text: string, insertion: RichComposerPasteInsertion) {
    if (!isLargeTextPaste(text)) return;
    const size = pastedTextBytes(text);
    if (
      size > MAX_PASTED_TEXT_BYTES ||
      size +
        composerFiles().reduce((sum, file) => sum + pastedTextBytes(file.pastedText ?? ''), 0) >
        MAX_PASTED_TEXT_TOTAL_BYTES
    ) {
      showSessionActionFeedback(
        'This paste remains inline. Text attachments support 64 KB per paste and 256 KB per draft.',
        'warning'
      );
      return;
    }
    const file = createPastedText(text);
    const before = insertion.value.slice(0, insertion.start);
    const after = insertion.value.slice(insertion.end);
    const prefix = shouldPadInlineInsertion(before.at(-1)) ? ' ' : '';
    const suffix = after ? getInlineInsertionSuffix(`${before}${after}`, before.length) : '';
    const replacement = `${prefix}@${file.relativePath}${suffix}`;
    applyingComposerHistory = true;
    try {
      (() => {
        addContextFile(file);
        setInputText(`${before}${replacement}${after}`);
        setCaretPosition(before.length + replacement.length);
      })();
      setState((draft) => {
        composerHistory.replaceCurrent(
          captureComposerSnapshot(
            `${before}${replacement}${after}`,
            before.length + replacement.length,
            draft
          )
        );
      });
    } finally {
      applyingComposerHistory = false;
    }
  }

  function captureComposerSnapshot(
    text = inputText(),
    caret = caretPosition(),
    source = state
  ): ComposerSnapshot {
    return {
      text,
      caret,
      files: source.droppedFiles.map((file) => ({
        ...file,
        ...(file.lineRanges && { lineRanges: file.lineRanges.map((range) => ({ ...range })) }),
      })),
      images: source.clipboardImages.map((image) => ({ ...image })),
      pdfs: source.nativePdfs.map((pdf) => ({
        ...pdf,
        ...(pdf.contextFile && { contextFile: { ...pdf.contextFile } }),
      })),
      problems: source.attachedDiagnostics
        ? {
            ...source.attachedDiagnostics,
            diagnostics: source.attachedDiagnostics.diagnostics.map((diagnostic) => ({
              ...diagnostic,
            })),
          }
        : null,
      inlineProblems: cloneInlineProblems(source.inlineProblems),
      terminalSelection: source.terminalSelection ? { ...source.terminalSelection } : null,
      pastedFileChips: [...pastedFileChipText].map(([path, pasted]) => ({ path, ...pasted })),
    };
  }

  function attachChatAnnotation(file: DroppedFile) {
    const totalBytes = composerFiles().reduce(
      (sum, item) => sum + pastedTextBytes(item.pastedText ?? ''),
      pastedTextBytes(file.pastedText ?? '')
    );
    if (totalBytes > MAX_PASTED_TEXT_TOTAL_BYTES) {
      throw new Error('Annotations and pasted text are limited to 256 KB per draft.');
    }
    (() => {
      const text = inputText();
      const prefix = shouldPadInlineInsertion(text.at(-1)) ? ' ' : '';
      const nextText = `${text}${prefix}@${file.relativePath} `;
      addContextFile(file);
      setInputText(nextText);
      setCaretPosition(nextText.length);
    })();
    queueMicrotask(() => richEditorRef?.focus({ preventScroll: true }));
  }

  const composerHistory = createComposerHistory();
  createEffect(
    () => (state.inlineProblems.length ? cloneInlineProblems(state.inlineProblems) : null),
    (problems) => {
      writeStored(STORAGE_KEYS.inputDraftProblems, problems);
    }
  );
  let applyingComposerHistory = false;
  composerHistory.reset(untrack(captureComposerSnapshot));

  function applyComposerHistoryAction(action: ComposerHistoryAction) {
    const snapshot = action === 'undo' ? composerHistory.undo() : composerHistory.redo();
    if (!snapshot) return;

    const removedFilePaths = state.droppedFiles
      .filter((file) => !snapshot.files.some((item) => item.path === file.path))
      .map((file) => file.path);
    const clearsTerminalSelection = !!state.terminalSelection && !snapshot.terminalSelection;

    applyingComposerHistory = true;
    try {
      pastedFileChipText.clear();
      for (const { path, ranges, text } of snapshot.pastedFileChips ?? []) {
        pastedFileChipText.set(path, { ranges, text });
      }
      (() => {
        setHistoryIndex(null);
        setHistoryDraft('');
        setInputText(snapshot.text);
        setCaretPosition(snapshot.caret);
        replaceContextFiles(snapshot.files);
        replaceClipboardImages(snapshot.images);
        replaceNativePdfs(snapshot.pdfs ?? []);
        setState(storePath('attachedDiagnostics', snapshot.problems ?? null));
        setState(storePath('inlineProblems', cloneInlineProblems(snapshot.inlineProblems)));
        setState(
          storePath(
            'terminalSelection',
            snapshot.terminalSelection ? { ...snapshot.terminalSelection } : null
          )
        );
        setCompletionIndex(0);
        setSuppressCompletion(false);
      })();
    } finally {
      applyingComposerHistory = false;
    }

    for (const path of removedFilePaths) {
      postMessage({ type: 'files/remove', payload: { path } });
    }
    if (clearsTerminalSelection) postMessage({ type: 'terminal-selection/clear' });
  }

  const explicitContextForActiveFile = () =>
    hasExplicitContextForPath(composerFiles(), composerActiveFile()?.path);

  const currentModel = createMemo<CurrentComposerModel>(
    (previous = EMPTY_CURRENT_COMPOSER_MODEL) => {
      const editing = composerEditingMessage();
      const editSelection = editing ? editSelectedModel() || editing.model : null;
      const resolvedSelection = resolveSelectedModel(
        state.selectedModel,
        state.providers,
        state.providerDefaults,
        { allowHidden: true }
      );
      const selected =
        editSelection?.providerID && editSelection.modelID
          ? editSelection
          : resolvedSelection || state.selectedModel;
      if (selected) {
        const provider = state.providers.find((item) => item.id === selected.providerID);
        const model = provider?.models[selected.modelID];
        const preservePresentation =
          previous.providerID === selected.providerID && previous.modelID === selected.modelID;
        return {
          providerID: selected.providerID,
          modelID: selected.modelID,
          variant: selected.variant || null,
          providerName:
            provider?.name || (preservePresentation ? previous.providerName : selected.providerID),
          modelName: model
            ? getModelDisplayName(selected.providerID, selected.modelID, model.name)
            : preservePresentation
              ? previous.modelName
              : getModelDisplayName(selected.providerID, selected.modelID, selected.modelID),
          contextLimit: model?.limit?.context || null,
        };
      }

      const latestAuto = getLatestAssistantMessageInfo(state.messages);
      if (latestAuto) {
        const provider = state.providers.find((item) => item.id === latestAuto.providerID);
        const model = provider?.models[latestAuto.modelID];
        return {
          providerID: latestAuto.providerID,
          modelID: latestAuto.modelID,
          variant: latestAuto.variant || null,
          providerName: provider?.name || latestAuto.providerID,
          modelName: model
            ? getModelDisplayName(latestAuto.providerID, latestAuto.modelID, model.name)
            : latestAuto.modelID,
          contextLimit: model?.limit?.context || null,
        };
      }

      for (const provider of state.providers) {
        const defaultModelID = state.providerDefaults[provider.id];
        if (defaultModelID && provider.models[defaultModelID]) {
          const model = provider.models[defaultModelID];
          return {
            providerID: provider.id,
            modelID: model.id,
            variant: null,
            providerName: provider.name,
            modelName: getModelDisplayName(provider.id, model.id, model.name),
            contextLimit: model.limit?.context || null,
          };
        }
      }

      const firstProvider = state.providers[0];
      if (firstProvider) {
        const firstModel = Object.values(firstProvider.models)[0];
        if (firstModel) {
          return {
            providerID: firstProvider.id,
            modelID: firstModel.id,
            variant: null,
            providerName: firstProvider.name,
            modelName: getModelDisplayName(firstProvider.id, firstModel.id, firstModel.name),
            contextLimit: firstModel.limit?.context || null,
          };
        }
      }

      return EMPTY_CURRENT_COMPOSER_MODEL;
    }
  );

  const hasMentions = () =>
    visibleFiles().length > 0 ||
    visibleClipboardImages().length > 0 ||
    visibleNativePdfs().length > 0;

  function rememberSessionReference(session: Pick<Session, 'id' | 'title' | 'directory'>) {
    setSessionReferences((current) =>
      current[session.id] === session ? current : { ...current, [session.id]: session }
    );
  }

  createEffect(
    () => {
      const ids = getSessionReferenceIds(inputText());
      const references = sessionReferences();
      return ids
        .filter((id) => !references[id])
        .map((id) => ({
          id,
          loaded: state.sessions.find((session) => session.id === id),
        }));
    },
    (missing) => {
      for (const { id, loaded } of missing) {
        if (loaded) {
          rememberSessionReference(loaded);
          continue;
        }
        if (pendingSessionReferenceIds.has(id)) continue;
        pendingSessionReferenceIds.add(id);
        // A one-time lookup with the current workspace scope; the compute above decides when.
        void untrack(() => lookupSessionReference(id))
          .then((session) => {
            if (!session) return;
            if (!getSessionReferenceIds(inputText()).includes(id)) return;
            rememberSessionReference(session);
          })
          .catch(() => {})
          .finally(() => pendingSessionReferenceIds.delete(id));
      }
    }
  );

  const explicitProblemAttachment = createMemo(() => {
    const attached = state.attachedDiagnostics;
    return attached
      ? {
          count: attached.total,
          inline: attached.inline,
          text: formatAttachedDiagnostics(
            attached.diagnostics,
            attached.total,
            state.editorContext.workspacePath
          ),
        }
      : (composerEditingMessage()?.context.issues ?? null);
  });

  const inlineChips = createMemo((): RichComposerChip[] => {
    const chips: RichComposerChip[] = [];
    const text = inputText();
    const sideQuestion = getSideQuestionText(text) !== null;
    const problems = explicitProblemAttachment();
    const terminal = composerTerminalSelection();
    if (terminal && text.includes(TERMINAL_SELECTION_MARKER)) {
      const lines = terminal.text.trimEnd().split(/\r?\n/).length;
      chips.push({
        id: 'terminal-selection',
        type: 'mention-terminal',
        label: terminal.terminalName,
        detail: `${lines} ${lines === 1 ? 'line' : 'lines'}`,
        title: terminal.text,
        icon: 'terminal',
        textMarker: TERMINAL_SELECTION_MARKER,
      });
    }
    for (const reference of state.inlineProblems) {
      const marker = problemReferenceMarker(reference);
      if (!text.includes(marker)) continue;
      chips.push({
        id: `problem:${reference.id}`,
        type: 'mention-problems',
        label: problemReferenceLabel(reference),
        detail: problemReferenceLocation(reference),
        icon: 'problems',
        severity: problemReferenceSeverity(reference),
        problemDetails: problemReferenceDetails(reference, state.editorContext.workspacePath),
        disabled: !state.autoAttachProblems,
        textMarker: marker,
      });
    }
    if (problems && text.includes(PROBLEMS_REFERENCE)) {
      chips.push({
        id: 'problems',
        type: 'mention-problems',
        label: 'Problems',
        detail: String(problems.count),
        icon: 'problems',
        severity: getProblemsSeverity(problems.text),
        problemDetails: problems.text,
        disabled: !state.autoAttachProblems,
        textMarker: PROBLEMS_REFERENCE,
      });
    }

    for (const name of getSkillReferences(text)) {
      chips.push({
        id: `skill:${name}`,
        type: 'mention-skill',
        label: name,
        title: `Skill: ${name}`,
        icon: 'skill',
        textMarker: formatSkillReference(name),
      });
    }
    const leadingCommand = getLeadingSlashCommand(text);
    const leadingSkill = leadingCommand
      ? state.commands.find(
          (command) =>
            command.source === 'skill' && command.name.toLowerCase() === leadingCommand.name
        )
      : undefined;
    if (leadingSkill) {
      chips.push({
        id: `skill-command:${leadingSkill.name}`,
        type: 'mention-skill',
        label: leadingSkill.name,
        title: `Skill: ${leadingSkill.name}`,
        icon: 'skill',
        textMarker: text.trimStart().split(/\s/, 1)[0]!,
      });
    }

    for (const file of composerFiles()) {
      const annotation = readChatAnnotation(file);
      const label = annotation
        ? getChatAnnotationLabel(annotation.note)
        : (file.database?.name ?? getLeafPathName(file.relativePath || file.path));
      const marker = `@${file.relativePath || file.path}`;
      const directoryMarker = marker.endsWith('/') ? marker : `${marker}/`;
      const hasDirectorySlash = file.type === 'directory' && text.includes(directoryMarker);
      if (text.includes(marker)) {
        const lineRange = file.database
          ? databaseAttachmentDetail(file.database)
          : formatContextLineRanges(file.lineRanges);
        const title = file.database
          ? `${file.database.name} · ${file.database.dataSource ?? ''}`
          : lineRange
            ? `${file.relativePath || file.path} ${lineRange}`
            : file.relativePath || file.path;
        chips.push({
          id: `file:${file.path}`,
          type: 'mention-file',
          label: hasDirectorySlash ? `${label}/` : label,
          path: file.relativePath || file.path,
          title: annotation ? undefined : title,
          annotation: annotation ?? undefined,
          detail: lineRange || undefined,
          icon: annotation
            ? 'message-text'
            : file.database
              ? 'table'
              : file.type === 'directory'
                ? 'folder'
                : 'file',
          textMarker: hasDirectorySlash ? directoryMarker : marker,
        });
      }
    }

    for (const image of composerClipboardImages()) {
      const marker = `[${image.filename}]`;
      if (text.includes(marker)) {
        chips.push({
          id: `img:${image.id}`,
          type: 'image',
          label: image.filename,
          path: image.filename,
          icon: 'image',
          disabled: sideQuestion,
          title: sideQuestion ? SIDE_QUESTION_IMAGE_HINT : imageError(image.id),
          previewImage: canPreviewImage(image.id)
            ? { url: image.url, alt: image.filename }
            : undefined,
          textMarker: marker,
          compressible: canCompressImage(image.id),
          compressionHint: sideQuestion ? undefined : imageCompressionHint(image.id),
        });
      }
    }

    for (const agent of state.allAgents) {
      const marker = `@${agent.name}`;
      if (text.includes(marker)) {
        chips.push({
          id: `agent:${agent.name}`,
          type: 'mention-agent',
          label: agent.name,
          icon: 'agent',
          textMarker: marker,
        });
      }
    }

    for (const session of Object.values(sessionReferences())) {
      const markers = new Set(
        Array.from(text.matchAll(SESSION_ID_RE))
          .filter((match) => (match[1] || match[2]) === session.id)
          .map((match) => match[0])
      );
      for (const marker of markers) {
        const title = normalizeSessionTitle(session.title) || 'Untitled';
        chips.push({
          id: marker.startsWith('session:') ? marker : `session-raw:${session.id}`,
          type: 'mention-session',
          label: title,
          title,
          icon: 'session',
          textMarker: marker,
        });
      }
    }

    const externalLinks = new Map(
      splitExternalLinkText(text).flatMap((segment) =>
        segment.type === 'external-link' ? [[segment.href, segment.kind] as const] : []
      )
    );
    for (const [href, kind] of externalLinks) {
      chips.push({
        id: `external-link:${href}`,
        type: 'external-link',
        label: href,
        title: href,
        icon: kind === 'git' ? 'git' : 'external-link',
        textMarker: href,
      });
    }

    return chips;
  });

  const inlineAttachmentChipIds = createMemo(
    () => {
      const ids = new Set<string>();
      for (const chip of inlineChips()) {
        if (chip.type === 'mention-file' || chip.type === 'image') ids.add(chip.id);
      }
      return ids;
    },
    { equals: equalStringSets }
  );

  const [sendingInlineAttachments, setSendingInlineAttachments] = createSignal<{
    sessionId: string | null;
    ids: Set<string>;
    terminal: typeof state.terminalSelection;
    diagnostics: typeof state.attachedDiagnostics;
  } | null>(null);
  createEffect(composerSessionId, (sessionId, previousSessionId) => {
    const sending = untrack(sendingInlineAttachments);
    if (!sending || sending.sessionId === sessionId) return;
    // The first send acquires a session ID before its attachments are cleared.
    // Keep that same submitted draft hidden through this ownership handoff.
    if (previousSessionId === null && sending.sessionId === null && sessionId) {
      setSendingInlineAttachments({ ...sending, sessionId });
    } else {
      setSendingInlineAttachments(null);
    }
  });
  const sendingAttachments = () => {
    const sending = sendingInlineAttachments();
    return sending?.sessionId === composerSessionId() ? sending : null;
  };
  const visibleTerminalSelection = () =>
    sendingAttachments()?.terminal === composerTerminalSelection()
      ? null
      : composerTerminalSelection();
  const visibleDiagnostics = () =>
    sendingAttachments()?.diagnostics === state.attachedDiagnostics
      ? null
      : state.attachedDiagnostics;
  function hideSubmittedAttachments(sessionId: string | null) {
    setSendingInlineAttachments({
      sessionId,
      ids: new Set([
        ...inlineAttachmentChipIds(),
        ...composerFiles().map((file) => `file:${file.path}`),
        ...composerClipboardImages().map((image) => `img:${image.id}`),
        ...composerNativePdfs().map((pdf) => `pdf:${pdf.id}`),
      ]),
      terminal: composerTerminalSelection(),
      diagnostics: state.attachedDiagnostics,
    });
  }
  const isInlineAttachment = (id: string) => {
    const sending = sendingInlineAttachments();
    return (
      inlineAttachmentChipIds().has(id) ||
      (sending?.sessionId === composerSessionId() && sending.ids.has(id))
    );
  };

  function canCompressImage(id: string): boolean {
    const image = state.clipboardImages.find((item) => item.id === id);
    if (!image || imageError(id)) return false;
    const original = originalImages().get(id);
    const entry = imageAnalyses().get(id);
    return (
      !!(original && original.url !== image.url) ||
      !!(entry?.url === image.url && (entry.analysis?.recommended || entry.analysis?.smaller))
    );
  }

  function imageCompressionHint(id: string): string | undefined {
    const image = state.clipboardImages.find((item) => item.id === id);
    const entry = imageAnalyses().get(id);
    if (
      !image ||
      imageError(id) ||
      entry?.url !== image.url ||
      !(entry.analysis?.recommended || entry.analysis?.smaller)
    )
      return undefined;
    return `Large image · ${formatImageBytes(image.size)} · Right-click for compression options to shrink it.`;
  }

  function openImageCompression(id: string, event: MouseEvent) {
    if (!canCompressImage(id)) return;
    dismissComposerOverlays();
    const target =
      event.target instanceof Element
        ? event.target
            .closest<HTMLElement>('.inline-chip, .chat-attachment-chip')
            ?.getBoundingClientRect()
        : null;
    setCompressionError(null);
    setCompressionMenu({
      id,
      x: target?.left ?? event.clientX,
      y: target?.top ?? event.clientY,
    });
  }

  function closeImageCompression(restoreFocus = false) {
    setCompressionMenu(null);
    if (restoreFocus) richEditorRef?.focus();
  }

  createEffect(compressionOwner, () => {
    compressionEpoch += 1;
    cancelImageAnalyses();
    setOriginalImages(new Map());
    setImageAnalyses(new Map());
    setCompressionMenu(null);
    setCompressionBusy(false);
  });

  function imageError(id: string): string | undefined {
    const image = composerClipboardImages().find((item) => item.id === id);
    const result = imageLoadResults().get(id);
    return image && result?.url === image.url && result.error
      ? `Preview unavailable: ${result.error}. The original image is attached.`
      : undefined;
  }

  function canPreviewImage(id: string): boolean {
    const image = composerClipboardImages().find((item) => item.id === id);
    const result = imageLoadResults().get(id);
    return !!image && result?.url === image.url && result.error === null;
  }

  // Decode readiness belongs to image content, not the chat or compression owner.
  createEffect(
    () => composerClipboardImages().map((image) => ({ id: image.id, url: image.url })),
    (images) => {
      const current = untrack(imageLoadResults);
      setImageLoadResults(
        new Map(
          [...current].filter(([id, result]) =>
            images.some((image) => image.id === id && image.url === result.url)
          )
        )
      );
      for (const [id, pending] of pendingImageLoads) {
        if (!images.some((image) => image.id === id && image.url === pending.url)) {
          pendingImageLoads.delete(id);
        }
      }
      for (const image of images) {
        if (
          current.get(image.id)?.url === image.url ||
          pendingImageLoads.get(image.id)?.url === image.url
        )
          continue;
        const pending = { url: image.url };
        pendingImageLoads.set(image.id, pending);
        const complete = (error: string | null) => {
          if (composerDisposed || pendingImageLoads.get(image.id) !== pending) return;
          pendingImageLoads.delete(image.id);
          setImageLoadResults((results) =>
            new Map(results).set(image.id, { url: image.url, error })
          );
        };
        void (async () => {
          try {
            await loadImage(image.url);
            complete(null);
          } catch (error) {
            complete(error instanceof Error ? error.message : 'Could not decode the image');
          }
        })();
      }
    }
  );

  createEffect(
    () => {
      void compressionOwner();
      return composerClipboardImages().map((image) => ({ ...image }));
    },
    (images) => {
      const epoch = compressionEpoch;
      const current = untrack(imageAnalyses);
      setImageAnalyses(
        new Map(
          [...current].filter(([id, entry]) =>
            images.some((image) => image.id === id && image.url === entry.url)
          )
        )
      );
      const menu = untrack(compressionMenu);
      if (menu && !images.some((image) => image.id === menu.id)) setCompressionMenu(null);
      for (const [key, pending] of pendingImageAnalyses) {
        if (images.some((image) => image.id === pending.id && image.url === pending.url)) continue;
        pending.controller.abort();
        pendingImageAnalyses.delete(key);
      }
      for (const image of images) {
        const key = `${epoch}:${image.id}`;
        if (current.get(image.id)?.url === image.url || pendingImageAnalyses.has(key)) continue;
        const controller = new AbortController();
        pendingImageAnalyses.set(key, { id: image.id, url: image.url, controller });
        imageAnalysisQueue = imageAnalysisQueue
          .then(async () => {
            if (
              controller.signal.aborted ||
              composerDisposed ||
              compressionEpoch !== epoch ||
              !state.clipboardImages.some((item) => item.id === image.id && item.url === image.url)
            )
              return;
            let analysis: ImageCompressionAnalysis | null = null;
            try {
              analysis = await analyzeImageCompression(image, controller.signal);
            } catch (error) {
              if (!controller.signal.aborted) logError('chat-input:analyzeImageCompression', error);
            }
            if (
              controller.signal.aborted ||
              composerDisposed ||
              compressionEpoch !== epoch ||
              !state.clipboardImages.some((item) => item.id === image.id && item.url === image.url)
            )
              return;
            setImageAnalyses((entries) =>
              new Map(entries).set(image.id, { url: image.url, analysis })
            );
          })
          .finally(() => {
            if (pendingImageAnalyses.get(key)?.controller === controller)
              pendingImageAnalyses.delete(key);
          });
      }
    }
  );

  function replaceCompressedImage(id: string, replacement: ClipboardImage) {
    const previous = state.clipboardImages.find((image) => image.id === id);
    if (
      !previous ||
      pendingImageStores.has(id) ||
      sendingAttachments()?.ids.has(`img:${id}`) ||
      workspaceSendPending()
    ) {
      setCompressionError('Wait for the current image operation to finish, then try again.');
      return;
    }
    if (previous.contextFile && previous.contextFile.path !== replacement.contextFile?.path) {
      postMessage({
        type: 'images/release',
        payload: {
          paths: [previous.contextFile.path],
          deferred: true,
          sessionId: composerSessionId() ?? undefined,
        },
      });
    }
    replaceClipboardImages(
      state.clipboardImages.map((image) => (image.id === id ? replacement : { ...image }))
    );
    closeImageCompression(true);
  }

  function applyImageCompression(compressed: CompressedImage) {
    const menu = compressionMenu();
    const image = state.clipboardImages.find((item) => item.id === menu?.id);
    if (!menu || !image || compressionBusy()) return;
    const snapshot = { ...image };
    const epoch = compressionEpoch;
    setCompressionBusy(true);
    setCompressionError(null);
    try {
      if (
        composerDisposed ||
        epoch !== compressionEpoch ||
        compressionMenu() !== menu ||
        !state.clipboardImages.some((item) => item.id === snapshot.id && item.url === snapshot.url)
      )
        return;
      if (!hasMeaningfulImageSavings(snapshot.size, compressed.size))
        throw new Error('This option no longer meaningfully reduces the image size.');
      if (
        pendingImageStores.has(snapshot.id) ||
        sendingAttachments()?.ids.has(`img:${snapshot.id}`) ||
        workspaceSendPending()
      )
        throw new Error('Wait for the current image operation to finish, then try again.');
      setOriginalImages((entries) =>
        new Map(entries).set(snapshot.id, entries.get(snapshot.id) ?? snapshot)
      );
      replaceCompressedImage(snapshot.id, {
        ...snapshot,
        url: compressed.url,
        mime: compressed.mime,
        size: compressed.size,
        contentKey: snapshot.contentKey ?? snapshot.url,
        contextFile: undefined,
      });
    } catch (error) {
      if (epoch === compressionEpoch && compressionMenu() === menu)
        setCompressionError(
          error instanceof Error ? error.message : 'Could not compress the image'
        );
    } finally {
      if (epoch === compressionEpoch) setCompressionBusy(false);
    }
  }

  const visibleFiles = createMemo(() =>
    composerFiles()
      .filter((f) => !isInlineAttachment(`file:${f.path}`))
      .map((file) => ({
        ...file,
        attachmentSequence: file.attachmentSequence ?? getContextFileAttachmentSequence(file.path),
      }))
  );
  const visibleClipboardImages = createMemo(() =>
    composerClipboardImages()
      .filter((img) => !isInlineAttachment(`img:${img.id}`))
      .map((image) => ({
        ...image,
        attachmentSequence:
          image.attachmentSequence ?? getClipboardImageAttachmentSequence(image.id),
      }))
  );
  const visibleNativePdfs = createMemo(() =>
    composerNativePdfs()
      .filter((pdf) => !isInlineAttachment(`pdf:${pdf.id}`))
      .map((pdf) => ({
        ...pdf,
        attachmentSequence: pdf.attachmentSequence ?? getNativePdfAttachmentSequence(pdf.id),
      }))
  );

  const [previewImageId, setPreviewImageId] = createSignal<string | null>(null);
  const previewableImages = createMemo(() =>
    composerClipboardImages().filter((image) => canPreviewImage(image.id))
  );
  const previewImageIndex = createMemo(() => {
    const id = previewImageId();
    if (!id) return -1;
    return previewableImages().findIndex((image) => image.id === id);
  });
  const previewImage = (): PreviewImage | null => {
    const image = previewableImages()[previewImageIndex()];
    if (!image) return null;
    return { url: image.url, alt: image.filename, title: image.filename, mime: image.mime };
  };
  const stepImagePreview = (delta: number) => {
    const images = previewableImages();
    const index = previewImageIndex();
    if (images.length <= 1 || index < 0) return;
    setPreviewImageId(images[(index + delta + images.length) % images.length]!.id);
  };
  createImagePreviewEffect(
    () => previewImage() !== null,
    () => setPreviewImageId(null),
    {
      canNavigate: () => composerClipboardImages().length > 1,
      onPrevious: () => stepImagePreview(-1),
      onNext: () => stepImagePreview(1),
    }
  );

  const activeContext = createMemo(() => {
    if (
      !composerEditingMessage() &&
      composerExtensionContexts()?.some((context) => context.placement === 'replace-document')
    )
      return null;
    const database = state.editorContext.databaseContext;
    if (database && !composerEditingMessage())
      return {
        filename: database.name,
        icon: 'table' as const,
        lineRange: databaseContextDetail(database),
      };
    if (!state.autoAttachActiveFile) return null;
    const file = composerActiveFile();
    const editorText = state.editorContext.editorText;
    if (!file && !editorText) return null;
    const selectedLines = editorText
      ? [editorText.range]
      : getSelectionRangesFromEditorContext(composerSelection());
    const explicitFile = file && !editorText ? explicitContextForActiveFile() : null;
    if (
      explicitFile &&
      selectedLines.length > 0 &&
      subtractContextLineRanges(selectedLines, explicitFile.lineRanges).length === 0
    ) {
      return null;
    }
    if (
      file &&
      !editorText &&
      explicitFile &&
      (composerEditingMessage() || selectedLines.length === 0)
    )
      return null;
    const displayPath = getLeafPathName(
      editorText?.relativePath || file?.relativePath || file?.path || ''
    );
    const lineRange = formatContextLineRanges(selectedLines);
    return {
      filename: displayPath,
      lineRange,
    };
  });
  const activeContextTitle = createMemo(() => {
    const context = activeContext();
    if (!context) return null;
    const label = context.lineRange ? `${context.filename} ${context.lineRange}` : context.filename;
    const source = state.editorContext.databaseContext ? 'database' : 'document';
    return `${label}${
      activeContextEnabled(composerSessionId())
        ? ` · Click to disable current ${source} context`
        : ` · Current ${source} context is disabled. Click to enable it again`
    }`;
  });
  const canPinActiveContext = () => {
    const context = activeContext();
    if (!context || context.icon === 'table') return false;
    if (!composerActiveFile()?.path) return false;
    const explicitFile = explicitContextForActiveFile();
    if (!explicitFile) return true;
    return (
      !!explicitFile.lineRanges?.length &&
      subtractContextLineRanges(
        getSelectionRangesFromEditorContext(composerSelection()),
        explicitFile.lineRanges
      ).length > 0
    );
  };
  const pinActiveContext = () => {
    const file = composerActiveFile();
    if (!file?.path) return;
    const lineRanges = getSelectionRangesFromEditorContext(composerSelection());
    addContextFile({
      path: file.path,
      relativePath: file.relativePath,
      type: 'file',
      lineRanges: lineRanges.length > 0 ? lineRanges : undefined,
    });
  };
  const hasAttachmentStripItems = () =>
    !!composerExtensionContexts()?.length ||
    !!activeContext() ||
    composerIssueCount() > 0 ||
    (!!visibleTerminalSelection() && !inputText().includes(TERMINAL_SELECTION_MARKER)) ||
    (state.autoAttachProblems && !!visibleDiagnostics() && !visibleDiagnostics()!.inline) ||
    hasMentions();

  const composerIssueCount = createMemo(() => {
    if (!state.autoAttachProblems) return 0;
    if (state.attachedDiagnostics) return 0;
    const editing = composerEditingMessage();
    return editing
      ? editing.context.issues?.inline
        ? 0
        : (editing.context.issues?.count ?? 0)
      : hasInlineProblemsForFile(
            inputText(),
            state.inlineProblems,
            state.editorContext.activeFile?.path
          )
        ? 0
        : getEditorIssueCount(state.editorContext);
  });

  function composerExtensionContexts() {
    const editing = composerEditingMessage();
    if (editing) return editing.context.extensionContexts ?? [];
    const queued = state.queuedMessages.find((item) => item.id === queuedMessageEdit()?.id);
    return queued?.queuedContext
      ? queued.queuedContext.editorContext.extensionContexts
      : state.editorContext.extensionContexts;
  }

  const composerProblemDetails = createMemo(() => {
    if (!state.autoAttachProblems) return null;
    const attached = state.attachedDiagnostics;
    if (attached)
      return formatAttachedDiagnostics(
        attached.diagnostics,
        attached.total,
        state.editorContext.workspacePath
      );
    const editing = composerEditingMessage();
    return editing
      ? (editing.context.issues?.text ?? null)
      : formatEditorProblems(state.editorContext);
  });

  const mentionAgents = createMemo(() =>
    state.allAgents
      .filter((agent) => agent.mode === 'subagent' || agent.mode === 'all')
      .toSorted((a, b) => a.name.localeCompare(b.name))
  );

  const mentionCompletionSource = createMemo(() =>
    createMentionCompletionSource({
      agents: mentionAgents(),
      files: fileSearchResults(),
      tables: tableSearchResults(),
    })
  );

  const skillCommands = createMemo(() =>
    state.commands.filter((command) => command.source === 'skill')
  );
  const composerBackgroundPending = createMemo(() => {
    const sessionId = composerSessionId();
    if (props.newSession || !sessionId) return false;
    const rootId = getSessionTreeRootId(sessionId) || sessionId;
    return [rootId, sessionId, ...getSessionTreeIds(rootId)].some((id) => {
      const status = state.sessionStatus[id];
      return status?.type === 'busy' && status.background === true;
    });
  });
  const composerBackgroundServices = createMemo(() => {
    return sessionStore.getBackgroundServiceCount(composerSessionId());
  });
  const composerBackgroundServiceDirectory = createMemo(
    () => state.sessions.find((session) => session.id === composerSessionId())?.directory
  );
  const latestAssistantResponseIsTerminal = createMemo(() => {
    const sessionId = composerSessionId();
    if (!sessionId || composerBackgroundPending()) return false;
    for (let index = state.messages.length - 1; index >= 0; index -= 1) {
      const message = state.messages[index];
      if (!message || message.info.sessionID !== sessionId) continue;
      if (message.info.role === 'user') return false;
      if (!isAssistantMessage(message.info)) continue;
      return (
        (!!message.info.time.completed || !!message.info.error) &&
        (!isContinuationAssistantFinish(message.info.finish) || !!message.info.error)
      );
    }
    return false;
  });
  const isComposerBusy = createMemo(() => !props.newSession && isActiveSessionWorking());
  const workingSubagentIds = createMemo(() => {
    const sessionId = composerSessionId();
    if (!sessionId) return [];
    return getSessionTreeIds(sessionId).filter(
      (id) => id !== sessionId && isSessionStatusWorking(state.sessionStatus[id])
    );
  });
  const waitingForSubagents = createMemo(
    () =>
      workingSubagentIds().length > 0 &&
      (latestAssistantResponseIsTerminal() ||
        !isSessionStatusWorking(state.sessionStatus[composerSessionId()!]))
  );
  const workingSubagentTitles = createMemo(() => {
    if (!waitingForSubagents()) return '';
    const ids = new Set(workingSubagentIds());
    return state.sessions
      .filter((session) => ids.has(session.id))
      .map((session) => normalizeSessionTitle(session.title) || 'Untitled subagent')
      .join(', ');
  });
  const showSubagentWaitingStatus = createMemo(
    () => waitingForSubagents() && workingSubagentIds().some((id) => !isSubagentCardVisible(id))
  );
  // A short idle gap can separate steps in one turn. Never carry that grace
  // period into another session, even before its first messages arrive.
  const [busyDisplayOwner, setBusyDisplayOwner] = createSignal(
    untrack(() => (isComposerBusy() ? state.activeSessionId : undefined))
  );
  let composerBusyDisplayTimer: ReturnType<typeof setTimeout> | 0 = 0;
  const clearComposerBusyDisplayTimer = () => {
    if (!composerBusyDisplayTimer) return;
    clearTimeout(composerBusyDisplayTimer);
    composerBusyDisplayTimer = 0;
  };

  createEffect(
    () => ({ busy: isComposerBusy(), sessionId: state.activeSessionId }),
    ({ busy, sessionId }, previous) => {
      clearComposerBusyDisplayTimer();
      if (busy) {
        setBusyDisplayOwner(sessionId);
        return;
      }
      if (!previous?.busy || previous.sessionId !== sessionId) {
        setBusyDisplayOwner(undefined);
        return;
      }
      composerBusyDisplayTimer = setTimeout(() => {
        composerBusyDisplayTimer = 0;
        if (!isComposerBusy()) setBusyDisplayOwner(undefined);
      }, COMPOSER_BUSY_DISPLAY_SETTLE_DELAY_MS);
    }
  );
  onCleanup(clearComposerBusyDisplayTimer);
  const isComposerDisplayBusy = createMemo(
    () =>
      workingSubagentIds().length > 0 ||
      (!latestAssistantResponseIsTerminal() &&
        (isComposerBusy() || busyDisplayOwner() === state.activeSessionId))
  );

  const slashCommands = createMemo(() =>
    getSlashCommands({
      hasCurrentSession: !!composerSessionId(),
      canInit: !composerSessionId() || state.messages.length === 0,
      onPauseSession: requestPauseSession,
      onSideQuestion: requestSideQuestion,
      onConnectProvider: () => requestProviderConnection(),
      onOpenMcps: (query) => {
        if (getAvailableMcpNames().length === 0) {
          closePopups();
          setShowMcpSettings(true);
          return;
        }
        closePopups('mcp');
        setMcpPickerQuery(query);
        setShowMcpPicker(true);
      },
      onOpenSettings: () =>
        postMessage({ type: 'vscode/open-settings', payload: { query: 'Varro >' } }),
      onExportSession: () => {
        const sessionId = composerSessionId();
        if (!sessionId) return;
        postMessage({
          type: 'session/export',
          payload: {
            sessionId,
            directory: state.sessions.find((session) => session.id === sessionId)?.directory,
          },
        });
      },
      onGenerateStats: (includeAllTime) => {
        postMessage({ type: 'usage/report', payload: { includeAllTime } });
      },
      customCommands: state.commands,
    })
  );
  const skillSlashCompletionEntries = createMemo(() =>
    skillCommands().map((command) => ({
      item: {
        name: command.name,
        aliases: [],
        description: command.description || command.template,
        acceptsArguments: true,
        action: () => {},
        key: `skill:${command.name}`,
        type: 'slash' as const,
        source: 'skill' as const,
      },
      name: command.name.toLowerCase(),
      description: (command.description || command.template).toLowerCase(),
      hints: (command.hints || []).map((hint) => hint.toLowerCase()),
    }))
  );
  const recognizedSlashCommandNames = createMemo(
    () =>
      new Set([
        // These commands also support direct submission without a completion entry.
        'abort',
        'stop',
        'undo',
        'revert',
        'redo',
        'fork',
        'diagnostics',
        'init',
        ...slashCommands().flatMap((command) => [command.name, ...command.aliases]),
        ...skillSlashCompletionEntries().map((entry) => entry.name),
      ])
  );
  const slashCompletionEntries = createMemo(() =>
    slashCommands()
      .filter((command) => command.source !== 'skill')
      .map((command) => ({
        item: {
          ...command,
          key: `slash:${command.name}`,
          type: 'slash' as const,
        },
        name: command.name,
        aliases: command.aliases,
        description: command.description.toLowerCase(),
      }))
  );

  const commandArgumentHint = createMemo(() => {
    const match = /^[ \t]*\/(\S+)([ \t]*)$/.exec(inputText());
    if (!match) return '';
    const name = match[1]!.toLowerCase();
    const selectedCommand = slashCommands().find(
      (command) => command.name.toLowerCase() === name || command.aliases.includes(name)
    );
    const hint = selectedCommand?.argumentHint;
    return hint ? `${match[2] ? '' : ' '}${hint}` : '';
  });

  const activeCompletion = createMemo(() => {
    const fallbackCursor = caretPosition();
    const text = inputText();
    const completion = getActiveCompletion(text, fallbackCursor);
    if (
      completion?.type === 'mention' &&
      inlineChips().some(
        (chip) =>
          chip.type === 'mention-file' &&
          text.startsWith(chip.textMarker, completion.start) &&
          fallbackCursor <= completion.start + chip.textMarker.length
      )
    ) {
      return null;
    }
    return completion;
  });

  createEffect(
    () => [activeCompletion(), getFileSearchScopeKey()] as const,
    ([completion, fileSearchScope]) => {
      if (fileSearchScope !== latestFileSearchScope) {
        latestFileSearchScope = fileSearchScope;
        latestFileSearchRequestId += 1;
        latestFileSearchQuery = '';
        setFileSearchResults([]);
        setTableSearchResults([]);
      }
      if (completion?.type !== 'mention') {
        if (fileSearchTimer) {
          clearTimeout(fileSearchTimer);
          fileSearchTimer = null;
        }
        latestFileSearchQuery = '';
        setFileSearchResults([]);
        setShowFileSearchHint(false);
        setTableSearchResults([]);
        return;
      }

      const rawQuery = completion.query.trim();

      setShowFileSearchHint(rawQuery.length === 0);

      if (!rawQuery) {
        if (fileSearchTimer) {
          clearTimeout(fileSearchTimer);
          fileSearchTimer = null;
        }
        latestFileSearchQuery = '';
        setFileSearchResults([]);
        setTableSearchResults([]);
        return;
      }

      if (!shouldRequestMentionFileSearch(latestFileSearchQuery, rawQuery)) return;

      latestFileSearchRequestId += 1;
      const requestId = latestFileSearchRequestId;
      latestFileSearchQuery = rawQuery;
      if (fileSearchTimer) clearTimeout(fileSearchTimer);
      fileSearchTimer = setTimeout(() => {
        fileSearchTimer = null;
        postMessage({
          type: 'files/search',
          payload: { requestId, query: rawQuery, limit: 12 },
        });
      }, 120);
    }
  );

  createEffect(
    () => {
      const completion = activeCompletion();
      if (completion?.type !== 'session') return;

      const query = normalizeSessionLookupQuery(completion.query);
      const exactSessionId =
        /^sessions?:/i.test(completion.query.trim()) || /^ses_[a-z0-9]+$/i.test(query)
          ? query
          : null;
      const currentSessionId = composerSessionId();
      const localResults = state.sessions.filter((session) => {
        if (session.id === currentSessionId || session.parentID) return false;
        if (!query) return true;
        return (
          session.id.toLowerCase().includes(query) || session.title.toLowerCase().includes(query)
        );
      });
      return { query, currentSessionId, exactSessionId, localResults };
    },
    (search) => {
      sessionSearchAbortController?.abort();
      sessionSearchAbortController = undefined;
      if (sessionSearchTimer) {
        clearTimeout(sessionSearchTimer);
        sessionSearchTimer = null;
      }
      if (!search) {
        setSessionSearchResults([]);
        return;
      }
      const { query, currentSessionId, exactSessionId, localResults } = search;
      setSessionSearchResults(localResults.slice(0, 30));

      sessionSearchTimer = setTimeout(
        () => {
          sessionSearchTimer = null;
          const controller = new AbortController();
          sessionSearchAbortController = controller;
          const listRequest = client.session
            .list({
              limit: 30,
              search: query ? query : undefined,
              roots: true,
              signal: controller.signal,
            })
            .catch(() => null);
          void listRequest.then((page) => {
            if (controller.signal.aborted) return;
            const sessions = page ? [...(Array.isArray(page) ? page : page.items)] : [];
            const exactSession = exactSessionId
              ? sessions.find((session) => session.id.toLowerCase() === exactSessionId)
              : undefined;
            if (exactSession) sessions.unshift(exactSession);
            const seen = new Set<string>();
            const results = sessions.filter((session) => {
              if (session.id === currentSessionId || seen.has(session.id)) return false;
              seen.add(session.id);
              return true;
            });
            if (results.length > 0 || page) setSessionSearchResults(results.slice(0, 30));
          });
        },
        query ? 120 : 0
      );
    }
  );

  onCleanup(() => {
    if (sessionSearchTimer) clearTimeout(sessionSearchTimer);
    sessionSearchAbortController?.abort();
  });

  const mentionCompletions = createMemo(() => {
    const completion = activeCompletion();
    if (completion?.type !== 'mention') return [];

    return getMentionCompletionItems({
      rawQuery: completion.query.trim(),
      source: mentionCompletionSource(),
      meta: { showFileSearchHint: showFileSearchHint() },
    });
  });

  const sessionCompletions = createMemo(() => {
    if (activeCompletion()?.type !== 'session') return [];
    return getSessionCompletionItems(
      sessionSearchResults(),
      state.editorContext.workspaceFolders ?? []
    );
  });

  const problemsPickerScope = createMemo(() => {
    const completion = activeCompletion();
    return state.autoAttachProblems &&
      completion?.type === 'slash' &&
      completion.query.toLowerCase().startsWith(`${PROBLEMS_COMMAND_NAME} `)
      ? JSON.stringify([getFileSearchScopeKey(), composerSessionId(), getNewChatDraftGeneration()])
      : null;
  });
  createEffect(problemsPickerScope, (scope) => {
    problemsRequest?.abort();
    problemsRequest = undefined;
    setPendingProblems(false);
    setWorkspaceProblems(null);
    setProblemsError(null);
    if (scope) untrack(() => void requestWorkspaceProblems());
  });

  const selectedProblemKeys = createMemo(() =>
    attachedProblemKeys(
      inputText(),
      state.inlineProblems,
      state.attachedDiagnostics?.diagnostics ?? []
    )
  );

  const slashCompletions = createMemo(() => {
    const completion = activeCompletion();
    if (completion?.type !== 'slash') return [];

    const query = completion.query.toLowerCase();
    if (query.startsWith(`${PROBLEMS_COMMAND_NAME} `)) {
      return getProblemCompletionItems(
        workspaceProblems(),
        query.slice(PROBLEMS_COMMAND_NAME.length + 1),
        state.editorContext.workspacePath,
        selectedProblemKeys()
      );
    }
    if (query.startsWith(`${SKILLS_COMMAND_NAME} `)) {
      const skillQuery = query.slice(SKILLS_COMMAND_NAME.length + 1).trim();
      return skillSlashCompletionEntries()
        .filter((entry) => {
          if (!skillQuery) return true;
          return (
            entry.name.includes(skillQuery) ||
            entry.description.includes(skillQuery) ||
            entry.hints.some((hint) => hint.includes(skillQuery))
          );
        })
        .map((entry) => entry.item);
    }

    const commandItems = slashCompletionEntries()
      .filter(
        (entry) =>
          completion.start === 0 ||
          entry.name === SKILLS_COMMAND_NAME ||
          entry.name === PROBLEMS_COMMAND_NAME
      )
      .filter((entry) => {
        if (!query) return true;
        return (
          entry.name.includes(query) ||
          entry.aliases.some((alias) => alias.includes(query)) ||
          entry.description.includes(query)
        );
      })
      .map((entry) => entry.item);

    if (!query) return commandItems;

    const skillItems = skillSlashCompletionEntries()
      .filter(
        (entry) =>
          entry.name.includes(query) ||
          entry.description.includes(query) ||
          entry.hints.some((hint) => hint.includes(query))
      )
      .map((entry) => entry.item);
    return [...commandItems, ...skillItems];
  });

  const composerCompletions = createMemo(() => {
    const completion = activeCompletion();
    if (!completion) return [];
    if (completion.type === 'slash') return slashCompletions();
    if (completion.type === 'skill') {
      const query = completion.query.toLowerCase();
      return skillSlashCompletionEntries()
        .filter(
          (entry) =>
            !query ||
            entry.name.includes(query) ||
            entry.description.includes(query) ||
            entry.hints.some((hint) => hint.includes(query))
        )
        .map((entry) => ({ ...entry.item, type: 'skill' as const }));
    }
    return completion.type === 'session' ? sessionCompletions() : mentionCompletions();
  });

  const completionHeader = createMemo(() => {
    if (problemsPickerScope()) return 'Problems';
    const completion = activeCompletion();
    if (completion?.type === 'skill') return 'Skills';
    if (completion?.type === 'session') return undefined;
    if (showFileSearchHint()) return 'Type to search workspace files';
    if (
      completion?.type === 'slash' &&
      completion.query.toLowerCase().startsWith(`${SKILLS_COMMAND_NAME} `)
    ) {
      return 'Skills';
    }
    return undefined;
  });

  const completionEmptyMessage = createMemo(() => {
    if (!problemsPickerScope()) return undefined;
    if (pendingProblems()) return 'Loading problems…';
    if (problemsError()) return problemsError()!;
    if (!workspaceProblems()?.total) return 'No problems in this workspace';
    if (
      getProblemCompletionItems(
        workspaceProblems(),
        '',
        state.editorContext.workspacePath,
        selectedProblemKeys()
      ).length === 0
    )
      return 'All problems already added to context';
    return slashCompletions().length === 0 ? 'No matching problems' : undefined;
  });

  createEffect(
    () => {
      const completion = activeCompletion();
      if (!problemsPickerScope() || completion?.type !== 'slash') return;
      const searching = completion.query.slice(PROBLEMS_COMMAND_NAME.length + 1).trim().length > 0;
      const items = slashCompletions();
      const match = searching
        ? items.findIndex((item) => item.type === 'problems' && item.diagnostic !== null)
        : 0;
      return Math.max(0, match);
    },
    (index) => {
      if (index !== undefined) setCompletionIndex(index);
    }
  );

  const showCompletionMenu = () => {
    if (suppressCompletion()) return false;
    const completion = activeCompletion();
    if (!completion) return false;
    return (
      composerCompletions().length > 0 ||
      !!problemsPickerScope() ||
      (completion.type === 'mention' && showFileSearchHint()) ||
      completion.type === 'session'
    );
  };

  const showMentionCompletionMenu = createMemo(
    () =>
      isFocused() &&
      (activeCompletion()?.type === 'mention' || activeCompletion()?.type === 'session') &&
      showCompletionMenu()
  );

  const showFloatingInputPopover = createMemo(
    () =>
      showWorkspacePicker() ||
      showModelPicker() ||
      showMcpPicker() ||
      showLspPicker() ||
      showAgentPicker() ||
      showVariantPicker() ||
      showPermissionModePicker() ||
      showBusyMenu() ||
      showContextPopup() ||
      showProviderLimitPopup() ||
      (isFocused() && showCompletionMenu())
  );

  createEffect(
    () => composerCompletions().length,
    (length) => {
      if (length === 0) {
        setCompletionIndex(0);
        return;
      }
      setCompletionIndex((current) => Math.max(0, Math.min(current, length - 1)));
    }
  );

  function handleKeydown(e: KeyboardEvent) {
    if (e.key.toLowerCase() === 's' && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      if (e.isComposing || e.repeat) return;
      sendFromUi('queue-paused');
      return;
    }

    const historyAction = getComposerHistoryAction(e);
    if (historyAction) {
      // Always swallow the shortcut so native contenteditable undo never
      // fires against the programmatically managed editor DOM.
      e.preventDefault();
      if (!e.isComposing) applyComposerHistoryAction(historyAction);
      return;
    }

    const showingCompletions =
      isFocused() && composerCompletions().length > 0 && !suppressCompletion();

    // A searchable agent picker owns list navigation from its search field.
    if (
      showAgentPicker() &&
      !isAgentPickerSearchable(state.agents.length) &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey
    ) {
      const agents = state.agents;
      if (agents.length === 0) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setShowAgentPicker(false);
        }
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setAgentFocusIndex((i) => (i + 1) % agents.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setAgentFocusIndex((i) => (i <= 0 ? agents.length - 1 : i - 1));
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        const agent = agents[agentFocusIndex()];
        if (agent) {
          selectComposerAgent(agent.name);
          setShowAgentPicker(false);
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setShowAgentPicker(false);
        setShowWorkspacePicker(false);
        return;
      }
    }

    if (showingCompletions && !e.altKey && !e.ctrlKey && !e.metaKey && !e.isComposing) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        moveCompletionSelection(e.key === 'ArrowDown' ? 1 : -1);
        return;
      }

      if (e.key === 'Tab') {
        e.preventDefault();
        acceptHighlightedCompletion();
        return;
      }
    }

    // Even an empty or loading completion menu owns Escape before session navigation.
    if (
      e.key === 'Escape' &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.isComposing &&
      isFocused() &&
      showCompletionMenu()
    ) {
      e.preventDefault();
      setCompletionIndex(0);
      const completion = activeCompletion();
      if (completion?.type === 'slash' && completion.start === 0) setInputText('');
      else setSuppressCompletion(true);
      return;
    }

    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      if (showingCompletions) {
        e.preventDefault();
        acceptHighlightedCompletion();
        return;
      }
    }

    if (
      promptCompletion.suggestion() &&
      !anyComposerPopupOpen() &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      !e.isComposing
    ) {
      if (e.key === 'Tab') {
        e.preventDefault();
        const value = inputText() + promptCompletion.suggestion();
        (() => {
          setComposerValue(value);
          promptCompletion.dismiss(value);
        })();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        promptCompletion.dismiss();
        return;
      }
    }

    if (!e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.isComposing) {
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        if (navigateMessageHistory(e.key === 'ArrowUp' ? -1 : 1)) {
          e.preventDefault();
          return;
        }
      }

      if (e.key === 'Escape') {
        if (anyComposerPopupOpen()) {
          e.preventDefault();
          closePopups();
          return;
        }
        if (composerEditingMessage()) {
          e.preventDefault();
          cancelMessageEdit();
          return;
        }
      }
    }

    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!canSend(readLatestDraftText())) {
        reportBlockedSend();
        return;
      }
      sendWithBusyDefault(e.ctrlKey || e.metaKey);
    }
  }

  function handlePopupEscape(e: KeyboardEvent) {
    if (
      e.defaultPrevented ||
      e.key !== 'Escape' ||
      e.altKey ||
      e.ctrlKey ||
      e.metaKey ||
      e.shiftKey ||
      e.isComposing ||
      mcpAuthDialogRef ||
      !anyComposerPopupOpen()
    ) {
      return;
    }

    e.preventDefault();
    e.stopPropagation();
    Object.assign(e, { varroHandled: true });
    closePopups();
  }

  function moveCompletionSelection(direction: 1 | -1) {
    const items = composerCompletions();
    if (items.length === 0) return;
    setCompletionIndex((current) => {
      const next = current + direction;
      if (next < 0) return items.length - 1;
      if (next >= items.length) return 0;
      return next;
    });
  }

  // Accepts the highlighted item; /skills and /problems keep completions open for sub-items.
  function acceptHighlightedCompletion() {
    const items = composerCompletions();
    const item = items[Math.min(completionIndex(), items.length - 1)];
    void applyActiveCompletion();
    setSuppressCompletion(
      item?.type !== 'slash' ||
        (item.name !== SKILLS_COMMAND_NAME && item.name !== PROBLEMS_COMMAND_NAME)
    );
  }

  async function applyActiveCompletion() {
    const completion = activeCompletion();
    const items = composerCompletions();
    const item = items[Math.min(completionIndex(), items.length - 1)];
    const completionSelection = getCompletionSelection(completion, item);
    if (!completionSelection) return;
    if (completionSelection.type === 'attach-problems') {
      attachPickedProblems(completionSelection.diagnostic);
      return;
    }

    if (completionSelection.type === 'run-slash') {
      await runSlashCommand(completionSelection.value);
      return;
    }

    if (completionSelection.type === 'set-slash') {
      if (completion?.type !== 'slash') return;
      applySlashCompletionValue(completion, completionSelection.value);
      return;
    }

    if (completionSelection.file) addContextFile(completionSelection.file);
    if (completionSelection.table) requestTableAttachment(completionSelection.table);
    if (completionSelection.session) rememberSessionReference(completionSelection.session);
    if (
      completion?.type !== 'mention' &&
      completion?.type !== 'session' &&
      completion?.type !== 'skill' &&
      completion?.type !== 'slash'
    )
      return;
    applyCompletionValue(completion, completionSelection.value);
  }

  function applySlashCompletionValue(
    completion: Extract<ReturnType<typeof getActiveCompletion>, { type: 'slash' }>,
    value: string
  ) {
    const result = applySlashCompletion(inputText(), completion, value);
    (() => {
      setInputText(result.value);
      setCaretPosition(result.cursor);
      setCompletionIndex(0);
    })();
    queueMicrotask(() => richEditorRef?.focus());
  }

  function requestTableAttachment(table: DatabaseTableReference) {
    const requestId = createAttachmentID();
    pendingTableAttachments.set(requestId, {
      sessionId: composerSessionId(),
      scope: getFileSearchScopeKey(),
      generation: getNewChatDraftGeneration(),
      timer: setTimeout(() => {
        if (!pendingTableAttachments.delete(requestId)) return;
        setPendingTableCount(pendingTableAttachments.size);
        showSessionActionFeedback('Table attachment timed out. Try selecting it again.', 'warning');
      }, 30_000),
    });
    setPendingTableCount(pendingTableAttachments.size);
    postMessage({ type: 'database/attach', payload: { requestId, id: table.id } });
  }

  async function requestWorkspaceProblems(): Promise<boolean> {
    // A scope change clears the request in the same tick, before pendingProblems() publishes.
    if (!state.autoAttachProblems || problemsRequest) return false;
    const scope = getFileSearchScopeKey();
    const sessionId = composerSessionId();
    const generation = getNewChatDraftGeneration();
    const controller = new AbortController();
    problemsRequest = controller;
    setPendingProblems(true);
    const isCurrent = () =>
      !controller.signal.aborted &&
      scope === getFileSearchScopeKey() &&
      sessionId === composerSessionId() &&
      generation === getNewChatDraftGeneration() &&
      state.autoAttachProblems;
    try {
      const snapshot = await client.varro.workspaceProblems({ signal: controller.signal });
      if (!isCurrent()) return false;
      setWorkspaceProblems(snapshot);
      return true;
    } catch (error) {
      if (isCurrent())
        setProblemsError(
          error instanceof Error ? error.message : 'Could not load workspace problems'
        );
      return false;
    } finally {
      if (problemsRequest === controller) {
        problemsRequest = undefined;
        setPendingProblems(false);
      }
    }
  }

  function attachPickedProblems(diagnostic: EditorDiagnostic | null) {
    const snapshot = workspaceProblems();
    const completion = activeCompletion();
    if (!state.autoAttachProblems || !snapshot || completion?.type !== 'slash') return;
    if (snapshot.diagnostics.length === 0) return;
    const references = [...state.inlineProblems];
    const text = inputText();
    const added = uniqueProblems(
      diagnostic ? [diagnostic] : snapshot.diagnostics,
      attachedProblemKeys(text, references, state.attachedDiagnostics?.diagnostics ?? [])
    );
    let insertion = '';
    if (added.length > 0) {
      const reference = cloneInlineProblems([
        {
          id: createAttachmentID(),
          diagnostic: added[0]!,
          group: diagnostic ? undefined : added,
        },
      ])[0]!;
      references.push(reference);
      const marker = problemReferenceMarker(reference);
      insertion = `${marker}${getMentionInsertionTrailingSpace(marker, text[completion.end])}`;
    }
    (() => {
      setState(storePath('inlineProblems', references));
      setInputText(text.slice(0, completion.start) + insertion + text.slice(completion.end));
      setCaretPosition(completion.start + insertion.length);
      setCompletionIndex(0);
    })();
    if (added.length === 0) showSessionActionFeedback('Problems already added to context');
    queueMicrotask(() => richEditorRef?.focus());
  }

  function attachProblemsFromEditor(added: EditorDiagnostic[]) {
    if (!state.autoAttachProblems || added.length === 0) return;
    const existing = uniqueProblems(state.attachedDiagnostics?.diagnostics ?? []);
    const additions = uniqueProblems(
      added,
      attachedProblemKeys(inputText(), state.inlineProblems, existing)
    );
    if (additions.length === 0) {
      showSessionActionFeedback('Problems already added to context');
      queueMicrotask(() => richEditorRef?.focus());
      return;
    }
    const diagnostics = [...existing, ...additions];
    setState(
      storePath('attachedDiagnostics', { diagnostics, total: diagnostics.length, inline: false })
    );
    queueMicrotask(() => richEditorRef?.focus());
  }

  function applyCompletionValue(
    completion: Extract<
      ReturnType<typeof getActiveCompletion>,
      { type: 'mention' | 'session' | 'skill' | 'slash' }
    >,
    value: string
  ) {
    const text = inputText();
    const trailingSpace = getMentionInsertionTrailingSpace(value, text[completion.end]);
    const nextValue = `${text.slice(0, completion.start)}${value}${trailingSpace}${text.slice(completion.end)}`;
    const nextCursor = completion.start + value.length + trailingSpace.length;
    (() => {
      setInputText(nextValue);
      setCaretPosition(nextCursor);
      setCompletionIndex(0);
      setFileSearchResults([]);
      setTableSearchResults([]);
      setSessionSearchResults([]);
    })();
    latestFileSearchQuery = '';

    queueMicrotask(() => {
      if (richEditorRef) {
        richEditorRef.focus();
      }
    });
  }

  function isPauseSlashCommand(text: string) {
    const command = getLeadingSlashCommand(text);
    return (
      !!composerSessionId() &&
      state.serverStatus.state === 'running' &&
      state.serverStatus.apiVersion === 2 &&
      command?.name === 'pause' &&
      !command.args
    );
  }

  async function requestPauseSession() {
    const sessionId = composerSessionId();
    if (!sessionId) return;
    const sessionIds = new Set(getSessionTreeIdsForSession(sessionId));
    // Park the queue before abort publishes idle and triggers automatic dispatch.
    for (const item of state.queuedMessages) {
      if (sessionIds.has(item.sessionId) && ownsQueuedMessage(item)) {
        setQueuedMessagePaused(item.id, true);
      }
    }
    try {
      await abortSession();
    } catch {
      // abortSession reports the failure; keep queued messages parked for an explicit retry.
      return;
    }
    if (composerSessionId() === sessionId && isPauseSlashCommand(inputText())) setInputText('');
    try {
      await recordSessionPause(sessionId);
    } catch (error) {
      setError(
        `The session stopped, but its pause marker could not be saved: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  function sideQuestionSendUnavailableReason(draft = inputText()) {
    if (pendingTableCount() > 0 || pendingProblems() || pendingPasteTransactions.length > 0) {
      return 'Wait for attachments to finish';
    }
    return sideQuestionUnavailableReason(true, draft);
  }

  function requestSideQuestion(question: string, draft = inputText()) {
    if (!composerSessionId() || props.newSession) {
      showSessionActionFeedback('Open a conversation', 'warning');
      return;
    }
    if (composerEditingMessage() || queuedMessageEdit()) {
      showSessionActionFeedback('Finish editing first', 'warning');
      return;
    }
    const reason = sideQuestionSendUnavailableReason(draft);
    if (reason) {
      showSessionActionFeedback(reason, 'warning');
      return;
    }
    if (!openSideQuestion(question, draft)) return;
    setInputText('');
    setCompletionIndex(0);
  }

  function askSideQuestionFromDraft() {
    setShowBusyMenu(false);
    requestSideQuestion(getSideQuestionText(inputText()) ?? inputText().trim());
  }

  async function runSlashCommand(raw: string, options?: SessionCommandOptions) {
    const sideQuestion = getSideQuestionText(raw);
    if (sideQuestion !== null) {
      // Completion supplies the full command while the editor can still contain /bt.
      requestSideQuestion(sideQuestion, raw);
      return true;
    }
    const parsed = getLeadingSlashCommand(raw);
    if (!parsed) return false;
    const commandDraftKey = currentDraftKey();

    const { name, args } = parsed;
    if (isPauseSlashCommand(raw)) {
      await requestPauseSession();
      return true;
    }
    if ((name === PROBLEMS_COMMAND_NAME || name === 'promlems') && state.autoAttachProblems) {
      setComposerValue(`/${PROBLEMS_COMMAND_NAME} ${args}`);
      return true;
    }
    if (name === SKILLS_COMMAND_NAME) {
      setComposerValue(`/${SKILLS_COMMAND_NAME} `);
      return true;
    }
    if (name === 'mcp' || name === 'mcps') {
      setHistoryIndex(null);
      setHistoryDraft('');
      setInputText('');
      setCompletionIndex(0);
      await slashCommands()
        .find((item) => item.name === 'mcp')
        ?.action(args);
      return true;
    }
    if ((name === 'abort' || name === 'stop') && !args) {
      requestAbortSession();
      return true;
    }
    const runBuiltInSlashCommand = () => {
      if ((name === 'undo' || name === 'revert') && !args) {
        return undoSession();
      }
      if (name === 'redo' && !args) {
        return redoSession();
      }
      if (name === 'review' && !args) {
        return reviewSession();
      }
      if ((name === 'compact' || name === 'summarize') && !args) {
        return compactSession();
      }
      if (name === 'fork' && !args) {
        return forkActiveSession();
      }
      if (name === 'init' && !args) {
        return initSession();
      }
      if (name === 'diagnostics' && !args) {
        attachCurrentDiagnostics();
        return Promise.resolve();
      }
      return null;
    };

    const builtInCommand = runBuiltInSlashCommand();
    const fallbackCommand =
      builtInCommand === null
        ? slashCommands().find((item) => item.name === name || item.aliases.includes(name))
        : null;
    const skillCommand =
      builtInCommand === null && !fallbackCommand
        ? state.commands.find(
            (command) => command.source === 'skill' && command.name.toLowerCase() === name
          )
        : undefined;
    const serverCommandName = fallbackCommand?.serverCommand ?? skillCommand?.name;
    if (builtInCommand === null && !fallbackCommand && !serverCommandName) return false;
    const finishFirstSend = serverCommandName ? beginFirstSend(composerSessionId()) : undefined;
    setHistoryIndex(null);
    setHistoryDraft('');
    invalidatePendingPdfAttachments();
    setInputText('');
    const clearedInputVersion = inputTextMutationVersion();
    resetPastedImageIndex();
    setCompletionIndex(0);
    if (builtInCommand) {
      await builtInCommand;
      return true;
    }
    if (serverCommandName) {
      setWorkspaceSendPending(true);
      let sent = false;
      try {
        sent = options
          ? await runSlashCommandByName(serverCommandName, args, options)
          : await runSlashCommandByName(serverCommandName, args);
      } catch (error) {
        setError(error instanceof Error ? error.message : String(error));
      } finally {
        if (
          !sent &&
          currentDraftKey() === commandDraftKey &&
          inputTextMutationVersion() === clearedInputVersion &&
          inputText() === ''
        ) {
          setInputText(raw);
        }
        finishFirstSend?.();
        setWorkspaceSendPending(false);
      }
      // A failed recognized command must not fall through to a normal prompt send.
      return true;
    }
    if (!fallbackCommand) return false;
    await fallbackCommand.action(args);
    return true;
  }

  function captureQueuedModelSnapshot(sessionId: string) {
    const persistedSelection = getSelectedModelForSession(sessionId);
    const current = currentModel();
    // Queue the model shown by this composer, not an older session snapshot.
    const selection =
      current.providerID && current.modelID
        ? {
            providerID: current.providerID,
            modelID: current.modelID,
            variant: effectiveVariant() || undefined,
          }
        : persistedSelection;
    if (!selection) return {};
    return {
      queuedModel: {
        selection: { ...selection },
        capabilities: {
          vision: modelSupportsVision(selection.providerID, selection.modelID, state.providers),
          pdf: modelSupportsPdf(selection.providerID, selection.modelID, state.providers),
          tools: modelSupportsTools(selection.providerID, selection.modelID, state.providers),
        },
      },
    };
  }

  function sendFromUi(mode?: 'queue' | 'queue-paused' | 'steer') {
    void handleSend(mode).catch((err) => logError('Failed to send message', err));
  }

  /** Plain Enter and the send button use `varro.chat.busySendMode`; Cmd/Ctrl+Enter inverts it. */
  function sendWithBusyDefault(invert = false) {
    // An unsteered busy send queues; handleSend also queues steers for a queue-only selection.
    if ((state.busySendMode === 'steer') !== invert && canSteerFromComposer()) {
      sendFromUi('steer');
    } else {
      sendFromUi();
    }
  }

  function canSteerFromComposer() {
    return (
      isComposerBusy() &&
      !isSideQuestionDraft() &&
      !hasPendingApproval() &&
      !composerEditingMessage()
    );
  }

  async function handleSend(mode?: 'queue' | 'queue-paused' | 'steer' | 'after-stop') {
    if (editReconciliationPending()) return;
    const sendDraftKey = currentDraftKey();
    const savePaused = mode === 'queue-paused';
    if (savePaused) {
      if (!composerSessionId()) return;
      if (getSendBlockedReason()) {
        reportBlockedSend();
        return;
      }
      if (composerEditingMessage()) {
        showSessionActionFeedback('Finish editing first', 'warning');
        return;
      }
    }
    const text = readLatestDraftText();
    const command = getLeadingSlashCommand(text);
    if (
      !savePaused &&
      !composerEditingMessage() &&
      (command?.name === 'mcp' || command?.name === 'mcps')
    ) {
      await runSlashCommand(text);
      return;
    }
    const sideQuestion = getSideQuestionText(text);
    if (!savePaused && sideQuestion !== null) {
      requestSideQuestion(sideQuestion);
      return;
    }
    if (!savePaused && isPauseSlashCommand(text)) {
      await requestPauseSession();
      return;
    }
    if (!savePaused && isAbortSlashCommand(text)) {
      requestAbortSession();
      return;
    }
    if (pendingProblems() || (!savePaused && problemsPickerScope())) return;
    if (
      !savePaused &&
      /^\/(?:problems|promlems)(?:\s|$)/i.test(text.trim()) &&
      state.autoAttachProblems
    ) {
      await runSlashCommand(text);
      return;
    }
    if (pendingTableCount() > 0) {
      showSessionActionFeedback('Preparing table attachments', 'warning');
      return;
    }
    const sendSessionId = composerSessionId();
    const sendSessionWasBusy = isComposerBusy();
    traceQueue('send.intent', sendSessionId, { mode: mode ?? 'default', busy: sendSessionWasBusy });
    const queuedEdit = queuedMessageEdit();
    const pendingApproval = hasPendingApproval();
    if (
      sendSessionWasBusy &&
      !composerEditingMessage() &&
      queueOnlySelection() &&
      mode === 'steer'
    ) {
      mode = 'queue';
    }
    if (
      pendingApproval &&
      (mode === 'steer' || mode === 'after-stop' || composerEditingMessage())
    ) {
      return;
    }
    const shouldQueue = savePaused || mode === 'queue' || pendingApproval;
    const sendableText = getSendableInputText(text);
    const hasImagePreviewErrors = state.clipboardImages.some((image) => imageError(image.id));
    const hasSendableImages = hasSendableClipboardImages();
    if (
      !sendableText.trim() &&
      state.droppedFiles.length === 0 &&
      !hasSendableImages &&
      state.nativePdfs.length === 0 &&
      !state.terminalSelection &&
      !state.attachedDiagnostics
    )
      return;

    collapseExpandedDiffOverlays();

    const queuedAttachments = getQueuedAttachmentSnapshot({
      droppedFiles: state.droppedFiles,
      clipboardImages: state.clipboardImages,
      nativePdfs: state.nativePdfs,
      terminalSelection: state.terminalSelection,
      attachedDiagnostics: state.attachedDiagnostics,
      inlineProblems: state.inlineProblems,
    });
    const selectedPath = selectedWorkspacePath();
    const workspaceFolders = state.editorContext.workspaceFolders ?? [];
    const newSessionWorkspace: SessionWorkspaceTarget | undefined = !sendSessionId
      ? selectedPath || workspaceFolders.length <= 1
        ? {
            scope: 'folder',
            directory: selectedPath ?? state.editorContext.workspacePath,
          }
        : {
            scope: 'workspace',
            directory: state.editorContext.workspaceDirectory ?? workspaceFolders[0]?.path ?? null,
          }
      : undefined;

    const hasQueuedAttachments =
      queuedAttachments.droppedFiles?.length ||
      queuedAttachments.clipboardImages?.length ||
      queuedAttachments.nativePdfs?.length ||
      queuedAttachments.terminalSelection ||
      queuedAttachments.attachedDiagnostics ||
      queuedAttachments.inlineProblems?.length;

    const editing = composerEditingMessage();
    if (editing) {
      const selectedAgent = composerSelectedAgent() ?? undefined;
      const submittedAgentPick =
        pickedEditAgent?.messageId === editing.messageId && pickedEditAgent.agent === selectedAgent
          ? pickedEditAgent
          : null;
      const model = currentModel();
      const selectedModel =
        model.providerID && model.modelID
          ? {
              providerID: model.providerID,
              modelID: model.modelID,
              variant: effectiveVariant() ? effectiveVariant()! : undefined,
            }
          : editing.model || undefined;
      const submittedEdit = captureEditDraftBackup();
      submittedEdit.issues = editing.context.issues;
      submittedEdit.extensionContexts = cloneExtensionContexts(editing.context.extensionContexts);
      const previousDraft = getMessageEditDraftBackup();
      const hasEditableAttachments =
        !!editing.context.extensionContexts?.length ||
        state.droppedFiles.length > 0 ||
        hasSendableImages ||
        !!state.terminalSelection ||
        !!state.attachedDiagnostics;
      if (!sendableText.trim() && !hasEditableAttachments) return;
      const editTargetExists = state.messages.some(
        (entry) => entry.info.role === 'user' && entry.info.id === editing.messageId
      );
      setHistoryIndex(null);
      setHistoryDraft('');
      setCompletionIndex(0);
      invalidatePendingPdfAttachments();
      setSubmittingEdit(editing);
      hideSubmittedAttachments(sendSessionId);
      setInputText('');
      const clearedInputVersion = inputTextMutationVersion();
      resetPastedImageIndex();
      let sent = false;
      let optimisticPublished = false;
      try {
        if (editTargetExists) {
          clearUsageLimitsForSessionTree(composerSessionId());
          sent = await editMessage(editing.messageId, sendableText, {
            allowEmptyText: hasEditableAttachments,
            queuedAttachments: {
              ...queuedAttachments,
              issuesAttachment: editing.context.issues ?? null,
              extensionContexts: activeContextEnabled(sendSessionId)
                ? (editing.context.extensionContexts ?? [])
                : [],
            },
            selectedModel,
            selectedAgent,
            onOptimisticPublish: () => {
              optimisticPublished = true;
              setSubmittingEdit(null);
              resetMessageEditState();
            },
          });
        } else {
          clearUsageLimitsForSessionTree(composerSessionId());
          sent = await sendMessage(text, {
            agent: selectedAgent,
            queuedAttachments: {
              ...queuedAttachments,
              issuesAttachment: editing.context.issues ?? null,
              extensionContexts: activeContextEnabled(sendSessionId)
                ? (editing.context.extensionContexts ?? [])
                : [],
            },
          });
        }
      } finally {
        if (submittingEdit() === editing) setSubmittingEdit(null);
      }
      if (sent) {
        if (selectedAgent) {
          setSelectedAgent(selectedAgent, {
            sessionId: editing.sessionId,
            persistGlobal:
              submittedAgentPick !== null && selectedAgent !== submittedAgentPick.originalAgent,
          });
        }
        if (selectedModel) {
          setSelectedModel(selectedModel, {
            sessionId: editing.sessionId,
            persistGlobal: true,
            rememberVariant: selectedModel.variant ?? null,
          });
          postSessionModelSelection(editing.sessionId, selectedModel);
        }
        if (!optimisticPublished) resetMessageEditState();
      } else if (
        composerSessionId() === sendSessionId &&
        inputTextMutationVersion() === clearedInputVersion &&
        inputText() === ''
      ) {
        if (optimisticPublished) {
          startEditingMessage(
            editing.messageId,
            editing.sessionId,
            text,
            submittedEdit,
            selectedModel || null,
            selectedAgent ?? null
          );
          pickedEditAgent = submittedAgentPick;
          if (previousDraft) setMessageEditDraftBackup(previousDraft);
        }
        setInputText(text);
      }
      if (!sent) clearSendAnimation?.();
      setSendingInlineAttachments(null);
      return;
    }

    if (!shouldQueue && !hasQueuedAttachments) {
      const ranSlashCommand = await runSlashCommand(
        text,
        props.newSession
          ? {
              targetSessionId: sendSessionId,
              newSessionWorkspace,
              onAccepted: props.onBeforeSend,
            }
          : undefined
      );
      if (ranSlashCommand) {
        if (queuedEdit) removeQueuedMessage(queuedEdit.id);
        setQueuedMessageEdit(null);
        return;
      }
    }

    if (mode === 'steer' && queueOnlySelection()) mode = 'queue';

    if (
      mode !== 'steer' &&
      mode !== 'after-stop' &&
      (shouldQueue || sendSessionWasBusy || queuedEdit?.sessionId === sendSessionId) &&
      sendSessionId &&
      (sendableText.trim() || hasQueuedAttachments)
    ) {
      requestMessageListScrollToBottom();
      const sessionId = sendSessionId;
      const existingQueuedMessage =
        queuedEdit && state.queuedMessages.find((item) => item.id === queuedEdit.id);
      const queuedMessagePaused = existingQueuedMessage?.paused;
      const queuedDroppedFiles = [...(queuedAttachments.droppedFiles ?? [])];
      const activeFile = composerActiveFile();
      let autoAttachedFilePath: string | undefined;
      if (
        activeFile &&
        state.autoAttachActiveFile &&
        activeContextEnabled(sessionId) &&
        !composerExtensionContexts()?.some((context) => context.placement === 'replace-document')
      ) {
        const activeFileContext = {
          path: activeFile.path,
          relativePath: activeFile.relativePath,
          type: 'file' as const,
          lineRanges: getSelectionRangesFromEditorContext(composerSelection()),
        };
        const existingIndex = queuedDroppedFiles.findIndex((file) =>
          isSamePath(file.path, activeFile.path)
        );
        if (existingIndex === -1) {
          queuedDroppedFiles.push(activeFileContext);
          autoAttachedFilePath = activeFile.path;
        } else {
          queuedDroppedFiles[existingIndex] = mergeContextFile(
            queuedDroppedFiles[existingIndex],
            activeFileContext
          );
        }
      }
      let extensionContexts: ExtensionContext[] | undefined;
      try {
        extensionContexts = activeContextEnabled(sessionId)
          ? captureExtensionContexts(composerExtensionContexts())
          : cloneExtensionContexts(composerExtensionContexts());
      } catch (error) {
        setError(error instanceof Error ? error.message : String(error));
        return;
      }
      const message = {
        id: createAttachmentID(),
        sessionId,
        text: sendableText,
        agent: state.selectedAgent ? state.selectedAgent : undefined,
        paused: savePaused || queuedMessagePaused ? true : undefined,
        droppedFiles: queuedDroppedFiles,
        clipboardImages: queuedAttachments.clipboardImages,
        nativePdfs: queuedAttachments.nativePdfs,
        terminalSelection: queuedAttachments.terminalSelection,
        attachedDiagnostics: queuedAttachments.attachedDiagnostics,
        inlineProblems: queuedAttachments.inlineProblems,
        queuedContext: {
          editorContext: {
            ...state.editorContext,
            databaseContext: cloneDatabaseContext(state.editorContext.databaseContext),
            extensionContexts,
            workspaceFolders: state.editorContext.workspaceFolders?.map((folder) => ({
              ...folder,
            })),
            activeFile: state.editorContext.activeFile
              ? { ...state.editorContext.activeFile }
              : null,
            selection: state.editorContext.selection ? { ...state.editorContext.selection } : null,
            editorText: state.editorContext.editorText
              ? {
                  ...state.editorContext.editorText,
                  range: { ...state.editorContext.editorText.range },
                }
              : state.editorContext.editorText,
            diagnostics: state.editorContext.diagnostics.map((diagnostic) => ({ ...diagnostic })),
            ...captureQueuedModelSnapshot(sessionId),
          },
          currentDocumentEnabled: activeContextEnabled(sessionId),
          autoAttachedFilePath,
          issuesEnabled: state.issuesEnabled,
          visionDelegationAvailable: canDelegateCurrentImages(),
        },
      };
      const replaced =
        queuedEdit?.sessionId === sessionId && replaceQueuedMessage(queuedEdit.id, message);
      holdComposerHeightUntilMessageAppend(sessionId);
      if (!replaced) enqueueMessage(message);
      traceQueue('send.queued', sessionId, { itemId: message.id });
      if (currentDraftKey() !== sendDraftKey) {
        writeOwnedDraft(sendDraftKey, '');
        releaseHeldComposerHeight(true);
        return;
      }
      setQueuedMessageEdit(null);
      setHistoryIndex(null);
      setHistoryDraft('');
      setCompletionIndex(0);
      invalidatePendingPdfAttachments();
      animateSubmittedContent();
      setInputText('');
      clearContextFiles();
      setState(storePath('terminalSelection', null));
      setState(storePath('attachedDiagnostics', null));
      setState(storePath('inlineProblems', []));
      clearClipboardImages();
      clearNativePdfs();
      resetPastedImageIndex();
      releaseHeldComposerHeight(true);
      postMessage({ type: 'files/clear', payload: { sentSessionId: sessionId } });
      postMessage({ type: 'terminal-selection/clear' });
      return;
    }

    setHistoryIndex(null);
    setHistoryDraft('');
    setCompletionIndex(0);
    holdComposerHeightUntilMessageAppend(sendSessionId);
    setWorkspaceSendPending(true);
    invalidatePendingPdfAttachments();
    animateSubmittedContent();
    hideSubmittedAttachments(sendSessionId);
    const finishFirstSend = beginFirstSend(sendSessionId);
    writeOwnedDraft(sendDraftKey, '');
    const clearedInputVersion = inputTextMutationVersion();
    resetPastedImageIndex();
    clearUsageLimitsForSessionTree(sendSessionId);
    let sent = false;
    try {
      // Slash-command detection is async. Keep the send attached to the composer
      // where Enter was pressed if navigation changes the active session meanwhile.
      const capturedTarget =
        props.newSession ||
        state.activeSessionId !== sendSessionId ||
        currentDraftKey() !== sendDraftKey
          ? sendSessionId
          : undefined;
      const sendOptions: NonNullable<Parameters<typeof sendMessage>[1]> =
        mode === 'steer'
          ? { delivery: 'steer' }
          : {
              noReply: false,
              queuedAttachments: props.newSession ? queuedAttachments : undefined,
              newSessionWorkspace,
              onOptimisticPublish: props.newSession ? props.onBeforeSend : undefined,
            };
      if (capturedTarget !== undefined) sendOptions.targetSessionId = capturedTarget;
      if (hasImagePreviewErrors) sendOptions.queuedAttachments = queuedAttachments;
      if (queuedEdit)
        sendOptions.queuedAttachments = {
          ...queuedAttachments,
          extensionContexts: activeContextEnabled(sendSessionId)
            ? captureExtensionContexts(composerExtensionContexts())
            : [],
        };
      traceQueue('send.direct', sendSessionId, { mode: mode ?? 'default' });
      const pendingSend = sendMessage(sendableText, sendOptions);
      sent = await pendingSend;
    } catch {
      sent = false;
    } finally {
      finishFirstSend?.();
    }
    if (sent) {
      if (queuedEdit) removeQueuedMessage(queuedEdit.id);
      setQueuedMessageEdit(null);
    }
    releaseHeldComposerHeight(sent);
    const shouldRestoreFailedInput =
      !sent &&
      currentDraftKey() === sendDraftKey &&
      inputTextMutationVersion() === clearedInputVersion &&
      inputText() === '';
    (() => {
      if (!sent) clearSendAnimation?.();
      if (shouldRestoreFailedInput) setInputText(text);
      setSendingInlineAttachments(null);
      setWorkspaceSendPending(false);
    })();
    if (shouldRestoreFailedInput && composerSessionId() === sendSessionId) {
      setErrorRetry(() => {
        setErrorRetry(null);
        void handleSend();
      });
    }
  }

  async function handleStopAndSend() {
    if (getSideQuestionText(inputText()) !== null) {
      await handleSend();
      setShowBusyMenu(false);
      return;
    }
    if (hasPendingApproval() || queueOnlySelection()) return;
    try {
      await abortSession();
    } catch {
      return;
    }
    await handleSend('after-stop');
    setShowBusyMenu(false);
  }

  async function dispatchQueuedMessage(item: (typeof state.queuedMessages)[number], retry = false) {
    if (!ownsQueuedMessage(item)) return;
    if (isQueuedSessionHydrating(item.sessionId)) return;
    if (isSessionAwaitingInput(item.sessionId)) return;
    let claimed = false;
    setState((draft) => {
      const queued = draft.queuedMessages.find((entry) => entry.id === item.id);
      if (!queued || draft.queuedMessageDispatchingId) return;
      if (!retry && (queued.paused || draft.failedQueuedMessageIds.includes(item.id))) return;
      draft.queuedMessageDispatchingId = item.id;
      claimed = true;
    });
    if (!claimed) return;
    setQueuedMessageFailed(item.id, false);
    const priorAttemptId = item.messageId;
    const messageId = priorAttemptId ?? createOpenCodeMessageID();
    const workspaceDirectory = getQueuedMessageWorkspaceDirectory(item);
    const currentWorkspaceDirectory = state.editorContext.workspacePath;
    const isForeignWorkspace =
      !!workspaceDirectory &&
      (!currentWorkspaceDirectory ||
        !isSameWorkspacePath(workspaceDirectory, currentWorkspaceDirectory));
    if (!priorAttemptId) replaceQueuedMessage(item.id, { ...item, messageId });
    let sent = false;
    let dispatchLease: number | null = null;
    try {
      if (priorAttemptId) {
        dispatchLease = await claimQueuedMessageDispatch(item);
        if (dispatchLease === null) return;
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
      }
      dispatchLease = await claimQueuedMessageDispatch(item);
      if (dispatchLease === null) return;
      if (isQueuedSessionHydrating(item.sessionId)) return;
      if (isForeignWorkspace || item.sessionId !== state.activeSessionId) {
        authoritativeQueuedSessionStatuses.delete(item.sessionId);
        queuedSessionDispatchPhases.set(item.sessionId, {
          itemId: item.id,
          phase: 'dispatching',
        });
      }
      sent = await sendWithQueuedModelSnapshot(item, (selectedModel) => {
        const options: NonNullable<Parameters<typeof sendMessage>[1]> & {
          selectedModel?: ChatModelSelection;
        } = {
          messageId,
          agent: item.agent ? item.agent : undefined,
          queuedAttachments: {
            droppedFiles: item.droppedFiles,
            clipboardImages: item.clipboardImages,
            nativePdfs: item.nativePdfs,
            terminalSelection: item.terminalSelection,
            attachedDiagnostics: item.attachedDiagnostics ? item.attachedDiagnostics : undefined,
            inlineProblems: item.inlineProblems,
          },
          queuedContext: item.queuedContext ?? {
            editorContext: {
              workspacePath:
                state.sessions.find((session) => session.id === item.sessionId)?.directory ?? null,
              activeFile: null,
              selection: null,
              diagnostics: [],
            },
            currentDocumentEnabled: false,
          },
          preserveComposer: true,
          targetSessionId: item.sessionId,
          workspaceDirectory,
          queuedMessageDispatch: { itemId: item.id, lease: dispatchLease! },
        };
        if (item.followupTitle) {
          options.followupTitle = item.followupTitle;
          options.omitContext = true;
        }
        if (selectedModel) options.selectedModel = selectedModel;
        traceQueue('dispatch.send', item.sessionId, { itemId: item.id, messageId });
        return sendMessage(item.text, options);
      });
    } catch {
      sent = false;
    } finally {
      traceQueue('dispatch.finish', item.sessionId, { itemId: item.id, sent });
      if (!sent && dispatchLease !== null) {
        releaseQueuedMessageDispatch(item, dispatchLease);
        if (queuedSessionDispatchPhases.get(item.sessionId)?.itemId === item.id) {
          queuedSessionDispatchPhases.delete(item.sessionId);
        }
      }
      setDispatchingQueuedMessageId(null);
    }
    if (sent) {
      let completedBeforeAdmission = false;
      const dispatch = queuedSessionDispatchPhases.get(item.sessionId);
      if (dispatch?.itemId === item.id) {
        dispatch.admittedAt = Date.now();
        if (dispatch.completedBeforeAdmission) {
          queuedSessionDispatchPhases.delete(item.sessionId);
          completedBeforeAdmission = true;
        } else if (dispatch.phase !== 'running') {
          dispatch.phase = 'admitted';
          dispatch.statusCheckAfter = dispatch.admittedAt + QUEUED_STATUS_RECONCILIATION_DELAY_MS;
        }
      }
      const hasNextForSession = state.queuedMessages.some(
        (queued) => queued.id !== item.id && queued.sessionId === item.sessionId
      );
      removeQueuedMessage(item.id);
      if (
        !hasNextForSession &&
        queuedSessionDispatchPhases.get(item.sessionId)?.itemId === item.id
      ) {
        queuedSessionDispatchPhases.delete(item.sessionId);
      }
      if (hasNextForSession && completedBeforeAdmission) {
        dispatchAfterAuthoritativeIdle(item.sessionId);
      } else {
        scheduleQueuedStatusReconciliation();
      }
    } else if (state.queuedMessages.some((queued) => queued.id === item.id)) {
      setQueuedMessageFailed(item.id, true);
    }
  }

  const getAuthoritativeQueuedSessionStatus = (sessionId: string) => {
    const entry = authoritativeQueuedSessionStatuses.get(sessionId);
    if (!entry) return undefined;
    if (
      Date.now() - entry.observedAt <= AUTHORITATIVE_QUEUED_STATUS_MAX_AGE_MS &&
      (entry.snapshotStartedAt === undefined ||
        !sessionStore.isSessionStatusSnapshotStale(sessionId, entry.snapshotStartedAt))
    ) {
      return entry.status;
    }
    return undefined;
  };
  const getQueuedSessionStatusType = (sessionId: string) =>
    sessionId !== state.activeSessionId
      ? (getAuthoritativeQueuedSessionStatus(sessionId) ?? state.sessionStatus[sessionId]?.type)
      : state.sessionStatus[sessionId]?.type;
  const isOtherQueuedTreeSessionWorking = (sessionId: string) =>
    getSessionTreeIdsForSession(sessionId).some((id) => {
      if (id === sessionId) return false;
      const reconciled = getAuthoritativeQueuedSessionStatus(id);
      return (
        sessionStore.isProviderRetryScheduled(id) ||
        (reconciled === undefined
          ? isSessionStatusWorking(state.sessionStatus[id])
          : reconciled === 'busy')
      );
    });
  const isQueuedSessionTreeWorking = (sessionId: string) => {
    const status = getQueuedSessionStatusType(sessionId);
    return (
      status === 'busy' ||
      status === 'retry' ||
      sessionStore.isProviderRetryScheduled(sessionId) ||
      isOtherQueuedTreeSessionWorking(sessionId)
    );
  };

  createEffect(
    () => {
      const queuedStatusSessionIds = new Set(
        state.queuedMessages.filter(ownsQueuedMessage).map((message) => message.sessionId)
      );
      const queuedTreeSessionIds = new Set(
        [...queuedStatusSessionIds].flatMap(getSessionTreeIdsForSession)
      );
      return { queuedStatusSessionIds, queuedTreeSessionIds };
    },
    ({ queuedStatusSessionIds, queuedTreeSessionIds }) => {
      for (const sessionId of authoritativeQueuedSessionStatuses.keys()) {
        if (!queuedTreeSessionIds.has(sessionId)) {
          authoritativeQueuedSessionStatuses.delete(sessionId);
        }
      }
      for (const sessionId of queuedSessionDispatchPhases.keys()) {
        if (!queuedStatusSessionIds.has(sessionId)) {
          queuedSessionDispatchPhases.delete(sessionId);
        }
      }
      scheduleQueuedStatusReconciliation();
    }
  );

  function findNextQueuedMessageForDispatch() {
    const steeringIds = steeringQueuedMessageIds();
    const failedSteerIds = failedSteerQueuedMessageIds();
    const failedIds = failedQueuedMessageIds();
    const editingItemId = queuedMessageEdit()?.id;
    const editingSessionId = state.queuedMessages.find(
      (item) => item.id === editingItemId && ownsQueuedMessage(item)
    )?.sessionId;
    const steeringSessionIds = new Set(
      state.queuedMessages
        .filter((item) => ownsQueuedMessage(item) && steeringIds.has(item.id))
        .map((item) => item.sessionId)
    );
    const blockedSessionIds = new Set<string>();

    for (const item of state.queuedMessages) {
      if (!ownsQueuedMessage(item)) continue;
      if (item.paused || steeringIds.has(item.id) || failedSteerIds.has(item.id)) continue;
      if (blockedSessionIds.has(item.sessionId)) continue;
      if (queuedSessionDispatchPhases.has(item.sessionId)) {
        blockedSessionIds.add(item.sessionId);
        continue;
      }
      if (isQueuedSessionHydrating(item.sessionId)) {
        blockedSessionIds.add(item.sessionId);
        continue;
      }
      if (failedIds.has(item.id)) {
        blockedSessionIds.add(item.sessionId);
        continue;
      }
      if (
        getSessionTreeIdsForSession(item.sessionId).some(
          (sessionId) =>
            state.failedSessionIds.includes(sessionId) &&
            getQueuedSessionStatusType(sessionId) !== 'busy'
        )
      ) {
        blockedSessionIds.add(item.sessionId);
        continue;
      }
      if (
        steeringSessionIds.has(item.sessionId) ||
        editingSessionId === item.sessionId ||
        isSessionAwaitingInput(item.sessionId) ||
        (item.sessionId === state.activeSessionId
          ? isActiveSessionWorking()
          : isQueuedSessionTreeWorking(item.sessionId))
      ) {
        blockedSessionIds.add(item.sessionId);
        continue;
      }
      return item;
    }

    return undefined;
  }

  createEffect(
    () => {
      const initialized = connectionInitialized();
      const dispatchingId = dispatchingQueuedMessageId();
      const next = findNextQueuedMessageForDispatch();
      return initialized && !dispatchingId && !!next;
    },
    (ready) => {
      if (queueDispatchTimer) {
        clearTimeout(queueDispatchTimer);
        queueDispatchTimer = 0;
      }
      if (!ready) return;
      queueDispatchTimer = setTimeout(() => {
        queueDispatchTimer = 0;
        if (!connectionInitialized()) return;
        if (dispatchingQueuedMessageId()) return;
        const nextQueued = findNextQueuedMessageForDispatch();
        if (!nextQueued) return;
        void dispatchQueuedMessage(nextQueued);
      }, 250);
    }
  );
  const observeQueuedSessionStatus = (
    sessionId: string,
    status: 'busy' | 'idle',
    snapshotStartedAt?: number
  ) => {
    if (
      state.queuedMessages.some(
        (message) =>
          ownsQueuedMessage(message) &&
          (message.sessionId === sessionId ||
            getSessionTreeIdsForSession(message.sessionId).includes(sessionId))
      )
    ) {
      authoritativeQueuedSessionStatuses.set(sessionId, {
        status,
        observedAt: Date.now(),
        revision: ++authoritativeQueuedStatusRevision,
        snapshotStartedAt,
      });
      traceQueue('queue.status', sessionId, {
        incoming: status,
        revision: authoritativeQueuedStatusRevision,
        snapshotStartedAt,
      });
    } else {
      authoritativeQueuedSessionStatuses.delete(sessionId);
    }
    const dispatch = queuedSessionDispatchPhases.get(sessionId);
    if (!dispatch) return true;
    if (status === 'busy') {
      dispatch.phase = 'running';
      dispatch.completedBeforeAdmission = false;
      dispatch.statusCheckAfter = Date.now() + QUEUED_RUNNING_STATUS_RECONCILIATION_DELAY_MS;
      scheduleQueuedStatusReconciliation();
      return false;
    }
    if (
      sessionStore.isProviderRetryScheduled(sessionId) ||
      isOtherQueuedTreeSessionWorking(sessionId)
    ) {
      scheduleQueuedStatusReconciliation();
      return false;
    }
    if (dispatch.admittedAt === undefined) {
      if (dispatch.phase === 'running') dispatch.completedBeforeAdmission = true;
      return false;
    }
    if (dispatch.phase !== 'running' && snapshotStartedAt === undefined) {
      scheduleQueuedStatusReconciliation();
      return false;
    }
    queuedSessionDispatchPhases.delete(sessionId);
    scheduleQueuedStatusReconciliation();
    return true;
  };
  function dispatchAfterAuthoritativeIdle(sessionId: string) {
    queueMicrotask(() => {
      if (queueDispatchDisposed || !connectionInitialized() || dispatchingQueuedMessageId()) return;
      const next = findNextQueuedMessageForDispatch();
      if (!next) return;
      const completedRootId = getSessionTreeRootId(sessionId) || sessionId;
      const queuedRootId = getSessionTreeRootId(next.sessionId) || next.sessionId;
      if (completedRootId !== queuedRootId) return;
      void dispatchQueuedMessage(next);
    });
  }
  function scheduleQueuedStatusReconciliation() {
    if (queuedStatusReconciliationTimer) {
      clearTimeout(queuedStatusReconciliationTimer);
      queuedStatusReconciliationTimer = 0;
    }
    if (queueDispatchDisposed) return;

    const now = Date.now();
    let candidate: { sessionId: string; dispatch: QueuedSessionDispatchPhase } | undefined;
    let reconcileAt = Number.POSITIVE_INFINITY;
    for (const [sessionId, dispatch] of queuedSessionDispatchPhases) {
      // A reconnect can restore idle through a snapshot without replaying its event.
      // Keep checking running admissions too, or that lost event blocks the queue forever.
      if (
        dispatch.phase === 'dispatching' ||
        dispatch.admittedAt === undefined ||
        dispatch.statusCheckInFlight
      )
        continue;
      const nextCheckAt = dispatch.statusCheckAfter ?? now;
      if (nextCheckAt >= reconcileAt) continue;
      candidate = { sessionId, dispatch };
      reconcileAt = nextCheckAt;
    }
    if (!candidate) return;

    queuedStatusReconciliationTimer = setTimeout(
      () => {
        queuedStatusReconciliationTimer = 0;
        void reconcileQueuedSessionStatus(candidate.sessionId, candidate.dispatch);
      },
      Math.max(0, reconcileAt - now)
    );
  }
  async function reconcileQueuedSessionStatus(
    sessionId: string,
    dispatch: QueuedSessionDispatchPhase
  ) {
    if (queueDispatchDisposed || queuedSessionDispatchPhases.get(sessionId) !== dispatch) return;
    if (dispatch.admittedAt === undefined) return;
    const statusRevision = authoritativeQueuedStatusRevision;
    const snapshotStartedAt = captureSessionStatusSnapshotTime();
    dispatch.statusCheckInFlight = true;
    dispatch.statusCheckOwner = queuedStatusReconciliationOwner;
    try {
      const statuses = await client.session.status({ fresh: true });
      if (
        queueDispatchDisposed ||
        queuedSessionDispatchPhases.get(sessionId) !== dispatch ||
        dispatch.statusCheckOwner !== queuedStatusReconciliationOwner
      ) {
        return;
      }
      const latestStatus = authoritativeQueuedSessionStatuses.get(sessionId);
      if (
        (latestStatus && latestStatus.revision > statusRevision) ||
        sessionStore.isSessionStatusSnapshotStale(sessionId, snapshotStartedAt)
      ) {
        dispatch.statusCheckInFlight = false;
        dispatch.statusCheckOwner = undefined;
        dispatch.statusCheckAfter = Date.now() + QUEUED_RUNNING_STATUS_RECONCILIATION_DELAY_MS;
        return;
      }
      const tree = getSessionTreeIdsForSession(sessionId);
      for (const id of tree) {
        if (
          id === sessionId ||
          (authoritativeQueuedSessionStatuses.get(id)?.revision ?? 0) > statusRevision ||
          sessionStore.isSessionStatusSnapshotStale(id, snapshotStartedAt)
        )
          continue;
        // Reconcile only this queue's tree. An idle session can be absent from the snapshot.
        authoritativeQueuedSessionStatuses.set(id, {
          status: isSessionStatusWorking(statuses[id]) ? 'busy' : 'idle',
          observedAt: Date.now(),
          revision: ++authoritativeQueuedStatusRevision,
          snapshotStartedAt,
        });
      }
      if (
        isSessionStatusWorking(statuses[sessionId]) ||
        isOtherQueuedTreeSessionWorking(sessionId) ||
        sessionStore.isProviderRetryScheduled(sessionId)
      ) {
        dispatch.statusCheckInFlight = false;
        dispatch.statusCheckOwner = undefined;
        observeQueuedSessionStatus(sessionId, 'busy', snapshotStartedAt);
        return;
      }
      if (observeQueuedSessionStatus(sessionId, 'idle', snapshotStartedAt)) {
        dispatchAfterAuthoritativeIdle(sessionId);
      }
    } catch {
      if (
        !queueDispatchDisposed &&
        queuedSessionDispatchPhases.get(sessionId) === dispatch &&
        dispatch.statusCheckOwner === queuedStatusReconciliationOwner
      ) {
        dispatch.statusCheckInFlight = false;
        dispatch.statusCheckAfter = Date.now() + QUEUED_STATUS_RECONCILIATION_DELAY_MS;
        dispatch.statusCheckOwner = undefined;
      }
    } finally {
      scheduleQueuedStatusReconciliation();
    }
  }
  const queuedSteerAdmissionCleanups = [
    serverEvents.on('session.status', (event) => {
      const properties = event.properties;
      if (!isString(properties?.sessionID)) return;
      const status = properties.status?.type;
      if (status === 'busy' || status === 'retry') {
        observeQueuedSessionStatus(properties.sessionID, 'busy');
        return;
      }
      if (status !== 'idle' || !observeQueuedSessionStatus(properties.sessionID, 'idle')) return;
      dispatchAfterAuthoritativeIdle(properties.sessionID);
    }),
    serverEvents.on('session.idle', (event) => {
      const sessionId = event.properties?.sessionID;
      if (isString(sessionId) && observeQueuedSessionStatus(sessionId, 'idle')) {
        dispatchAfterAuthoritativeIdle(sessionId);
      }
    }),
    serverEvents.on('session.next.prompted', (event) => {
      const properties = event.properties;
      if (properties?.delivery !== 'steer') return;
      acceptQueuedSteer(properties.sessionID, getPromptEventText(properties.prompt));
    }),
    serverEvents.on('session.next.prompt.admitted', (event) => {
      const properties = event.properties;
      if (properties?.delivery !== 'steer') return;
      acceptQueuedSteer(properties.sessionID, getPromptEventText(properties.prompt));
    }),
  ];
  onCleanup(() => {
    queueDispatchDisposed = true;
    if (queueDispatchTimer) clearTimeout(queueDispatchTimer);
    if (queuedStatusReconciliationTimer) clearTimeout(queuedStatusReconciliationTimer);
    for (const dispatch of queuedSessionDispatchPhases.values()) {
      if (dispatch.statusCheckOwner !== queuedStatusReconciliationOwner) continue;
      dispatch.statusCheckInFlight = false;
      dispatch.statusCheckAfter = undefined;
      dispatch.statusCheckOwner = undefined;
    }
    if (fileSearchTimer) clearTimeout(fileSearchTimer);
    for (const cleanup of queuedSteerAdmissionCleanups) cleanup();
  });

  function setComposerValue(value: string) {
    (() => {
      setInputText(value);
      setCaretPosition(value.length);
      if (value.trim().length === 0 && state.clipboardImages.length === 0) resetPastedImageIndex();
      setCompletionIndex(0);
    })();
    queueMicrotask(() => {
      if (richEditorRef) {
        richEditorRef.focus();
      }
    });
  }

  /**
   * Applies an edit/restore snapshot as one unit. The image cap can discard
   * attachments the snapshot's text still references, so the markers for those
   * are blanked here rather than left pointing at nothing.
   */
  function applyComposerEditState(
    context: MessageEditContext,
    text: string,
    files = normalizeEditFiles(context.files, false)
  ) {
    const droppedImages = applyEditContext(context, files);
    setComposerValue(stripClipboardImagePlaceholders(text, droppedImages));
  }

  // Remount restores the owner once; editQueuedMessage records subsequent edits.
  let queuedEditDraftKey: string | null = untrack(() =>
    state.queuedMessageEdit?.sessionId === composerSessionId() ? currentDraftKey() : null
  );
  function cancelQueuedMessageEdit() {
    const edit = queuedMessageEdit();
    if (!edit) return;
    if (
      (queuedEditDraftKey && queuedEditDraftKey !== currentDraftKey()) ||
      edit.sessionId !== composerSessionId()
    ) {
      if (queuedEditDraftKey && queuedEditDraftKey !== currentDraftKey()) {
        writeOwnedDraft(queuedEditDraftKey, '');
      }
      setQueuedMessageEdit(null);
      queuedEditDraftKey = null;
      return;
    }
    (() => {
      setQueuedMessageEdit(null);
      setHistoryIndex(null);
      setHistoryDraft('');
      setCompletionIndex(0);
      setSuppressCompletion(false);
      clearContextFiles();
      setState(storePath('terminalSelection', null));
      setState(storePath('attachedDiagnostics', null));
      setState(storePath('inlineProblems', []));
      clearClipboardImages();
      clearNativePdfs();
      invalidatePendingPdfAttachments();
      resetPastedImageIndex();
      setComposerValue('');
    })();
    postMessage({ type: 'files/clear' });
    postMessage({ type: 'terminal-selection/clear' });
  }

  function editQueuedMessage(item: QueuedMessageItem) {
    const queued = state.queuedMessages.find((message) => message.id === item.id);
    if (
      !queued ||
      !ownsQueuedMessage(queued) ||
      queued.sessionId !== composerSessionId() ||
      !canEditQueuedMessage() ||
      dispatchingQueuedMessageId() === queued.id ||
      steeringQueuedMessageIds().has(queued.id)
    ) {
      return;
    }

    (() => {
      setHistoryIndex(null);
      setHistoryDraft('');
      setCompletionIndex(0);
      setSuppressCompletion(false);
      const queuedContext = queued.queuedContext;
      if (
        queuedContext &&
        activeContextEnabled(queued.sessionId) !== queuedContext.currentDocumentEnabled
      ) {
        restoreQueuedEditCurrentDocument?.();
        restoreQueuedEditCurrentDocument = overrideCurrentDocumentEnabledForSession(
          queued.sessionId,
          queuedContext.currentDocumentEnabled
        );
      }
      const autoAttachedFile = queuedContext?.editorContext.activeFile;
      const autoAttachedPath = queuedContext?.autoAttachedFilePath;
      const files = (queued.droppedFiles ?? []).filter((file) => {
        if (!autoAttachedFile || !queuedContext?.currentDocumentEnabled) return true;
        if (!isSamePath(file.path, autoAttachedPath ?? autoAttachedFile.path)) return true;
        if (autoAttachedPath) return false;
        // Queues saved before auto-attachment provenance was recorded have no
        // sequence on their generated file. Keep explicitly attached files.
        const ranges = getSelectionRangesFromEditorContext(queuedContext.editorContext.selection);
        return (
          file.attachmentSequence !== undefined ||
          JSON.stringify(file.lineRanges ?? []) !== JSON.stringify(ranges)
        );
      });
      queuedEditDraftKey = currentDraftKey();
      applyComposerEditState(
        {
          files,
          images: queued.clipboardImages ?? [],
          pdfs: queued.nativePdfs ?? [],
          terminalSelection: queued.terminalSelection ?? null,
          inlineProblems: queued.inlineProblems,
        },
        queued.text
      );
      setState(storePath('attachedDiagnostics', queued.attachedDiagnostics ?? null));
      setQueuedMessageEdit({ id: queued.id, sessionId: queued.sessionId });
    })();
  }

  const messageHistory = createMemo(() => {
    const sessionId = composerSessionId();
    if (!sessionId) return [];
    const entries = [
      ...getSessionHistoryPrompts(sessionId),
      ...(getMessageLookup().bySessionId.get(sessionId) ?? []),
    ];
    const seen = new Set<string>();
    return entries
      .map((entry) => {
        if (
          entry.info.sessionID !== sessionId ||
          entry.info.role !== 'user' ||
          getFollowupActionTitle(entry.info, entry.parts) !== null ||
          seen.has(entry.info.id)
        )
          return null;
        seen.add(entry.info.id);
        return getUserMessageHistoryText(entry.parts);
      })
      .filter((text): text is string => !!text);
  });

  const promptCompletion = new PromptCompletion({
    draft: inputText,
    model: () => state.promptCompletionModel,
    scope: () =>
      JSON.stringify([
        getFileSearchScopeKey(),
        selectedWorkspacePath(),
        composerSessionId(),
        getNewChatDraftGeneration(),
      ]),
    history: messageHistory,
    lastAssistantResponse: () => {
      const sessionId = composerSessionId();
      if (!sessionId) return undefined;
      const live = getMessageLookup().bySessionId.get(sessionId);
      const entries = live?.length ? live : getCachedSessionMessages(sessionId);
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index]!;
        if (
          entry.info.sessionID !== sessionId ||
          entry.info.role !== 'assistant' ||
          entry.info.summary
        )
          continue;
        const text = entry.parts
          .flatMap((part) =>
            part.type === 'text' &&
            !part.synthetic &&
            !part.ignored &&
            part.sessionID === sessionId &&
            part.messageID === entry.info.id
              ? [part.text]
              : []
          )
          .join('\n\n')
          .trim();
        if (text) return text;
      }
      return undefined;
    },
    eligible: () =>
      isFocused() &&
      connectionInitialized() &&
      !promptComposing() &&
      composerSelectionCollapsed() &&
      caretPosition() === inputText().length &&
      !activeCompletion() &&
      !anyComposerPopupOpen() &&
      !composerEditingMessage() &&
      !state.queuedMessageEdit &&
      !sendAnimationActive() &&
      !workspaceSendPending(),
    request: (input, signal) =>
      client.varro.completePrompt(
        {
          ...input,
          variant: getPromptCompletionVariant(state.promptCompletionModel, state.providers),
        },
        {
          signal,
          directory: selectedWorkspacePath() ?? state.editorContext?.workspacePath ?? undefined,
        }
      ),
  });

  async function navigateToOlderMessageHistory(
    sessionId: string,
    previousLength: number,
    previousIndex: number | null,
    previousText: string
  ) {
    if (loadingOlderMessageHistory()) return;
    setLoadingOlderMessageHistory(true);
    try {
      const loaded = await loadOlderSessionPrompts(sessionId);
      if (
        !loaded ||
        composerSessionId() !== sessionId ||
        historyIndex() !== previousIndex ||
        inputText() !== previousText
      ) {
        return;
      }

      const history = messageHistory();
      const added = history.length - previousLength;
      if (added <= 0) return;
      const nextIndex = previousIndex === null ? history.length - 1 : added - 1;
      setHistoryIndex(nextIndex);
      setComposerValue(history[nextIndex]!);
    } finally {
      setLoadingOlderMessageHistory(false);
    }
  }

  function navigateMessageHistory(direction: -1 | 1) {
    const history = messageHistory();
    const text = inputText();
    const plan = planMessageHistoryNavigation({
      history,
      currentIndex: historyIndex(),
      inputText: text,
      sessionId: composerSessionId(),
      direction,
    });

    if (plan.kind === 'ignore') return false;

    if (plan.kind === 'stash-draft') {
      setHistoryDraft(text);
      return false;
    }

    if (plan.kind === 'load-older') {
      if (plan.stashDraft) setHistoryDraft(text);
      void navigateToOlderMessageHistory(
        plan.sessionId,
        plan.previousLength,
        plan.previousIndex,
        text
      );
      return true;
    }

    if (plan.kind === 'restore-draft') {
      setHistoryIndex(null);
      setComposerValue(historyDraft());
      return true;
    }

    if (plan.stashDraft) setHistoryDraft(text);
    setHistoryIndex(plan.index);
    setComposerValue(history[plan.index]!);
    return true;
  }

  function isInternalDrag(event: DragEvent) {
    return Array.from(event.dataTransfer?.types ?? []).some(
      (type) => type === QUEUED_MESSAGE_DRAG_TYPE || type.startsWith('application/x-varro-')
    );
  }

  function handleDropEvent(e: DragEvent) {
    void handleDrop(e).catch((err) => logError('Failed to attach dropped content', err));
  }

  async function handleDrop(e: DragEvent) {
    if (isInternalDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOver(false);

    const dataTransfer = e.dataTransfer;
    if (!dataTransfer) return;

    // Capture entries and start path reads before yielding. The browser invalidates
    // DataTransfer when the drop handler returns, but captured entries remain readable.
    const directoryEntries = Array.from(dataTransfer.items || [])
      .map((item) => item.webkitGetAsEntry?.())
      .filter((entry): entry is FileSystemDirectoryEntry => entry?.isDirectory === true);
    const directoryNames = new Set(directoryEntries.map((entry) => entry.name));
    const droppedFiles = Array.from(dataTransfer.files || []);
    const regularFiles = droppedFiles.filter((file) => !directoryNames.has(file.name));
    const pdfFiles = regularFiles.filter(isPdfFile);
    const remainingFiles = regularFiles.filter((file) => !isPdfFile(file));
    const preferFileContent =
      isRemoteExtensionHost() && (remainingFiles.length > 0 || directoryEntries.length > 0);
    const pathsPromise = collectDroppedPaths(dataTransfer, {
      includeFilePaths: !preferFileContent,
      preferFileContent,
    });
    if (pdfFiles.length > 0) {
      await attachNativePdfFiles(pdfFiles);
    }

    const pdfPaths = new Set<string>();
    for (const file of pdfFiles) {
      // SAFETY: The surrounding shape or discriminator check establishes the File contract used below.
      const path = (file as File & { path?: string }).path;
      if (path) pdfPaths.add(path);
    }
    const paths = (await pathsPromise).filter((path) => !pdfPaths.has(path));
    if (paths.length > 0) {
      postMessage({ type: 'files/drop', payload: { paths } });
      return;
    }
    for (const directory of directoryEntries) {
      try {
        postMessage({ type: 'files/drop-content', payload: await readDroppedDirectory(directory) });
      } catch (err) {
        showSessionActionFeedback(
          err instanceof Error ? err.message : 'The dropped folder could not be read.',
          'warning'
        );
      }
    }
    if (preferFileContent || directoryEntries.length > 0) {
      await sendDroppedContent(remainingFiles);
      return;
    }

    // Async fallback: try reading items one by one via getAsString
    const uriList = await readItemByType(dataTransfer, 'text/uri-list');
    if (uriList) {
      const uris = parseDroppedText(uriList);
      if (uris.length > 0) {
        postMessage({ type: 'files/drop', payload: { paths: uris } });
        return;
      }
    }

    // Try any vscode-specific type
    for (const type of Array.from(dataTransfer.types || [])) {
      if (type.startsWith('application/vnd.code.')) {
        const data = await readItemByType(dataTransfer, type);
        const uris = parseDroppedText(data);
        if (uris.length > 0) {
          postMessage({ type: 'files/drop', payload: { paths: uris } });
          return;
        }
      }
    }

    const plainText = await readItemByType(dataTransfer, 'text/plain');
    if (plainText) {
      const uris = parseDroppedText(plainText);
      if (uris.length > 0) {
        postMessage({ type: 'files/drop', payload: { paths: uris } });
        return;
      }
    }

    // Final fallback: no paths extractable (e.g. Finder drop on Electron 32+,
    // where File.path is stripped). Read the file bytes and ship the content.
    await sendDroppedContent(remainingFiles);
  }

  function updatePasteTransactionOwners(
    sessionId: string | null,
    previousMutationVersion: number,
    previousValue: string,
    nextValue = inputText()
  ) {
    for (const transaction of pendingPasteTransactions) {
      if (
        transaction.sessionId !== sessionId ||
        transaction.mutationVersion !== previousMutationVersion ||
        transaction.value !== previousValue
      ) {
        continue;
      }
      transaction.mutationVersion = inputTextMutationVersion();
      transaction.value = nextValue;
    }
  }

  function commitPasteTransaction(transaction: PasteTransaction) {
    setState((draft) => {
      const mentions = transaction.mentions!;
      const contextFiles = [...transaction.contextFiles, ...mentions.files];
      const withdrawPastedMention =
        !!transaction.insertion &&
        mentions.mentionCount > 0 &&
        mentions.resolvedCount === mentions.mentionCount &&
        getPromptTextWithoutContextReferences(transaction.pastedText).length === 0;
      const previousMutationVersion = transaction.mutationVersion;
      const previousValue = transaction.value;
      const committedImageIds: string[] = [];
      const imageFilenames: string[] = [];
      const pendingImages: ClipboardImage[] = [];
      const availableSlots = Math.max(0, MAX_CLIPBOARD_IMAGES - draft.clipboardImages.length);
      const usedFilenames = new Set(draft.clipboardImages.map((image) => image.filename));
      const usedImageContentKeys = new Set(
        draft.clipboardImages.map((image) => image.contentKey ?? image.url)
      );
      let imageIndex = nextPastedImageIndex();
      let committedText = transaction.value;
      let committedCaret = caretPosition();

      applyingComposerHistory = true;
      try {
        (() => {
          for (const file of contextFiles) addContextFile(file);
          for (const image of transaction.images!) {
            if (!image) continue;
            if (imageFilenames.length >= availableSlots) {
              transaction.imageRejections.add('limit');
              continue;
            }
            const duplicateKey = image.url;
            if (usedImageContentKeys.has(duplicateKey)) {
              transaction.imageRejections.add('duplicate');
              continue;
            }

            let filename = getPastedImageFilename(imageIndex);
            while (usedFilenames.has(filename)) {
              imageIndex += 1;
              filename = getPastedImageFilename(imageIndex);
            }

            const id = createAttachmentID();
            pendingImages.push({ id, ...image, filename });
            imageFilenames.push(filename);
            usedFilenames.add(filename);
            usedImageContentKeys.add(duplicateKey);
            imageIndex += 1;
          }
          const committedImages = addClipboardImages(pendingImages);
          committedImageIds.push(...committedImages.map((image) => image.id));
          if (committedImages.length > 0) setNextPastedImageIndex(imageIndex);

          const next = applyPasteTransactionText(
            captureComposerSnapshot(transaction.value, committedCaret, draft),
            transaction,
            withdrawPastedMention,
            imageFilenames
          );
          setInputText(next.text);
          setCaretPosition(next.caret);
          committedText = next.text;
          committedCaret = next.caret;
        })();

        const committedFiles = draft.droppedFiles.filter((file) =>
          contextFiles.some((candidate) => isSamePath(candidate.path, file.path))
        );
        const committedImages = draft.clipboardImages.filter((image) =>
          committedImageIds.includes(image.id)
        );
        const rewrite = (snapshot: ComposerSnapshot) => {
          const next = applyPasteTransactionText(
            snapshot,
            transaction,
            withdrawPastedMention,
            imageFilenames
          );
          return {
            ...next,
            files: mergeTransactionFiles(next.files, committedFiles),
            images: mergeTransactionImages(next.images, committedImages),
          };
        };
        if (transaction.historyEntry === null) {
          composerHistory.record(captureComposerSnapshot(committedText, committedCaret, draft));
        } else {
          composerHistory.rewriteFrom(transaction.historyEntry, rewrite);
        }
      } finally {
        applyingComposerHistory = false;
      }
      notifyPastedImageRejections(transaction.imageRejections, containerRef);

      const textDelta = committedText.length - previousValue.length;
      if (textDelta !== 0) {
        for (const pending of pendingPasteTransactions) {
          if (pending === transaction || pending.start < transaction.end) continue;
          pending.start += textDelta;
          pending.end += textDelta;
        }
      }
      updatePasteTransactionOwners(
        transaction.sessionId,
        previousMutationVersion,
        previousValue,
        committedText
      );
    });
  }

  function drainPasteTransactions() {
    while (pendingPasteTransactions.length > 0) {
      const transaction = pendingPasteTransactions[0]!;
      if (
        transaction.insertion === undefined ||
        transaction.images === undefined ||
        transaction.mentions === undefined
      ) {
        startPendingPasteImageWork();
        return;
      }
      pendingPasteTransactions.shift();
      if (transaction.event) pasteTransactionsByEvent.delete(transaction.event);
      transaction.event = null;
      pendingPasteImageBytes = Math.max(
        0,
        pendingPasteImageBytes -
          transaction.imageFiles.reduce((total, file) => total + file.size, 0)
      );
      if (
        composerDisposed ||
        composerSessionId() !== transaction.sessionId ||
        inputTextMutationVersion() !== transaction.mutationVersion ||
        inputText() !== transaction.value
      ) {
        continue;
      }
      commitPasteTransaction(transaction);
      // Let the committed text/caret catch up before admitting the next paste.
      queueMicrotask(drainPasteTransactions);
      return;
    }
  }

  function startPendingPasteImageWork() {
    const transaction = pendingPasteTransactions[0];
    if (!transaction || transaction.imageWorkStarted) return;
    transaction.imageWorkStarted = true;
    const availableImageSlots = Math.max(0, MAX_CLIPBOARD_IMAGES - state.clipboardImages.length);
    const imageFiles = transaction.imageFiles.slice(0, availableImageSlots);
    if (imageFiles.length < transaction.imageFiles.length) {
      transaction.imageRejections.add('limit');
    }
    void Promise.all(
      imageFiles.map(async (file) => {
        try {
          const url = await readFileAsDataUrl(file, PASTED_IMAGE_READ_TIMEOUT_MS);
          await preloadPastedImageDimensions(url);
          return {
            url,
            mime: file.type || 'image/png',
            size: file.size,
            attachmentSequence: transaction.imageSequences.get(file),
          };
        } catch (err) {
          logError('chat-input:readPastedImage', err);
          transaction.imageRejections.add('unreadable');
          return null;
        }
      })
    ).then((images) => {
      transaction.images = images;
      drainPasteTransactions();
    });
  }

  function handlePaste(e: ClipboardEvent) {
    const clipboardData = e.clipboardData;
    if (!clipboardData) return;

    const pastedText = clipboardData.getData('text/plain');
    const pastedContextFiles = getPastedContextFiles(pastedText, state.editorContext.workspacePath);
    const pastedPromptText = getPromptTextWithoutContextReferences(pastedText);
    const pasteHandledAsContextOnly =
      pastedContextFiles.length > 0 && pastedPromptText.trim().length === 0;
    if (pastedContextFiles.length > 0) {
      // SAFETY: The surrounding shape or discriminator check establishes the ClipboardEvent contract used below.
      (e as ClipboardEvent & { __varroPasteText?: string }).__varroPasteText = pastedPromptText;
    }

    const imageItems = Array.from(clipboardData.items).filter(
      (item) => item.kind === 'file' && item.type.startsWith('image/')
    );
    const itemSequences = new Map<DataTransferItem, number>();
    const pdfSequences = new Map<File, number>();
    const pdfFiles = Array.from(clipboardData.items).flatMap((item) => {
      if (item.kind !== 'file') return [];
      const file = item.getAsFile();
      if (!file || (!item.type.startsWith('image/') && !isPdfFile(file))) return [];
      // Reserve before asynchronous reads so decode completion cannot reorder mixed media.
      const sequence = reserveAttachmentSequence();
      itemSequences.set(item, sequence);
      if (!isPdfFile(file)) return [];
      pdfSequences.set(file, sequence);
      return [file];
    });
    if (pdfFiles.length > 0) {
      if (!pastedText) e.preventDefault();
      void attachNativePdfFiles(pdfFiles, pdfSequences);
    }
    if (
      imageItems.length === 0 &&
      pdfFiles.length === 0 &&
      pastedText.trim() &&
      pastedText.length <= 256 * 1024 &&
      pastedContextFiles.length === 0 &&
      !/(^|\s)@\S+/.test(pastedText)
    ) {
      // SAFETY: handlePasteInsertion reads this flag from the same paste event
      // after RichComposerArea inserts the text synchronously.
      (e as ClipboardEvent & { varroCopiedSelectionPaste?: boolean }).varroCopiedSelectionPaste =
        true;
      composerHistory.breakCoalescing();
      return;
    }
    if (imageItems.length === 0) {
      for (const file of pastedContextFiles) addContextFile(file);
      if (pasteHandledAsContextOnly) {
        e.preventDefault();
        resolvePastedMentions(pastedText, null);
      }
      return;
    }

    if (!currentPromptCanHandleImages()) {
      showSessionActionFeedback(
        'Image attached; use a vision-capable model or vision subagent to send it',
        'warning',
        inputFrameRef
      );
    }

    if (pendingPasteTransactions.length >= MAX_PENDING_PASTE_TRANSACTIONS) {
      if (pastedText.trim().length === 0 || pasteHandledAsContextOnly) e.preventDefault();
      for (const file of pastedContextFiles) addContextFile(file);
      showSessionActionFeedback('Wait for pending image pastes to finish', 'warning');
      return;
    }

    if (pastedText.trim().length === 0 || pasteHandledAsContextOnly) e.preventDefault();
    const transaction: PasteTransaction = {
      event: e,
      sessionId: composerSessionId(),
      mutationVersion: inputTextMutationVersion(),
      value: inputText(),
      pastedText,
      contextFiles: pastedContextFiles,
      insertion: undefined,
      start: caretPosition(),
      end: caretPosition(),
      historyEntry: null,
      images: undefined,
      imageRejections: new Set(),
      imageFiles: [],
      imageSequences: new Map(),
      imageWorkStarted: false,
      mentions: undefined,
    };
    pendingPasteTransactions.push(transaction);
    pasteTransactionsByEvent.set(e, transaction);

    const imageFiles: File[] = [];
    for (const item of imageItems) {
      if (imageFiles.length >= MAX_CLIPBOARD_IMAGES) {
        transaction.imageRejections.add('limit');
        continue;
      }
      const file = item.getAsFile();
      if (!file) {
        transaction.imageRejections.add('unreadable');
        continue;
      }
      if (file.size > MAX_CLIPBOARD_IMAGE_SIZE) {
        transaction.imageRejections.add('oversized');
        continue;
      }
      if (pendingPasteImageBytes + file.size > MAX_PENDING_PASTE_IMAGE_BYTES) {
        transaction.imageRejections.add('limit');
        continue;
      }
      imageFiles.push(file);
      const sequence = itemSequences.get(item);
      if (sequence !== undefined) transaction.imageSequences.set(file, sequence);
      pendingPasteImageBytes += file.size;
    }
    transaction.imageFiles = imageFiles;
    startPendingPasteImageWork();
    void resolvePastedMentionContextFiles(pastedText)
      .then((mentions) => {
        transaction.mentions = mentions;
      })
      .catch((err) => {
        logError('chat-input:resolvePastedMentions', err);
        transaction.mentions = { mentionCount: 0, resolvedCount: 0, files: [] };
      })
      .then(drainPasteTransactions);
  }

  function handlePasteInsertion(
    e: ClipboardEvent,
    insertion: RichComposerPasteInsertion | null
  ): RichComposerPasteInsertion | undefined {
    const transaction = pasteTransactionsByEvent.get(e);
    if (transaction) {
      pasteTransactionsByEvent.delete(e);
      transaction.event = null;
      const previousMutationVersion = transaction.mutationVersion;
      const previousValue = transaction.value;
      const resolvedInsertion =
        insertion &&
        transaction.value.trim().length === 0 &&
        transaction.pastedText.trim().length === 0
          ? null
          : insertion;
      transaction.insertion = resolvedInsertion;
      if (resolvedInsertion) {
        transaction.start = resolvedInsertion.start;
        transaction.end = resolvedInsertion.end;
        updatePasteTransactionOwners(
          transaction.sessionId,
          previousMutationVersion,
          previousValue,
          resolvedInsertion.value
        );
        transaction.historyEntry = composerHistory.record(
          captureComposerSnapshot(resolvedInsertion.value, resolvedInsertion.end)
        );
      }
      drainPasteTransactions();
      return;
    }
    // SAFETY: handlePaste marks this same clipboard event for source matching.
    if ((e as ClipboardEvent & { varroCopiedSelectionPaste?: boolean }).varroCopiedSelectionPaste) {
      if (!insertion) return;
      const pastedText = e.clipboardData?.getData('text/plain') ?? '';
      // VS Code's terminal copies plain text only; editors and browsers add rich formats.
      const types = Array.from(e.clipboardData?.types ?? []);
      const plainTextOnly =
        types.length > 0 && types.every((type) => type.split(';')[0] === 'text/plain');
      return resolveCopiedSelection(pastedText, insertion, plainTextOnly);
    }
    if (!insertion) return;
    // SAFETY: handlePaste assigns this optional marker on clipboard events containing context files.
    if ((e as ClipboardEvent & { __varroPasteText?: string }).__varroPasteText === '') return;
    const pastedText = e.clipboardData?.getData('text/plain') ?? '';
    if (!pastedText) return;

    resolvePastedMentions(pastedText, insertion);
    return undefined;
  }

  function resolveCopiedSelection(
    pastedText: string,
    insertion: RichComposerPasteInsertion,
    plainTextOnly: boolean
  ) {
    if (pastedText.split(/\r\n|\r|\n/).length < 10) return;

    // The paste is already editable and sendable. Only upgrade it while this
    // lookup still owns the unchanged draft and its undo entry.
    const owner = {
      sessionId: composerSessionId(),
      mutationVersion: inputTextMutationVersion(),
      value: insertion.value,
      insertion,
    };
    setPendingCopiedSelectionPaste(owner);
    let upgradedValue = insertion.value;
    let upgradedCaret = insertion.end;
    let settled = false;
    const settle = (match: Awaited<ReturnType<typeof client.varro.matchCopiedSelection>>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (
        composerDisposed ||
        composerSessionId() !== owner.sessionId ||
        inputTextMutationVersion() !== owner.mutationVersion ||
        inputText() !== owner.value
      ) {
        if (pendingCopiedSelectionPaste() === owner) setPendingCopiedSelectionPaste(null);
        return;
      }
      applyingComposerHistory = true;
      try {
        if (match && insertCopiedSelectionChip(match)) {
          setState((draft) => {
            composerHistory.replaceCurrent(
              captureComposerSnapshot(upgradedValue, upgradedCaret, draft)
            );
          });
          return;
        }
      } finally {
        applyingComposerHistory = false;
        if (pendingCopiedSelectionPaste() === owner) setPendingCopiedSelectionPaste(null);
      }
      resolvePastedMentions(pastedText, insertion);
      if (!match) attachLargePaste(pastedText, insertion);
    };
    const timeout = setTimeout(() => settle(null), COPIED_SELECTION_MATCH_TIMEOUT_MS);
    void client.varro.matchCopiedSelection(pastedText, plainTextOnly).then(settle, (err) => {
      logError('chat-input:matchCopiedSelection', err);
      settle(null);
    });
    return insertion;

    /** Returns false when the paste should stay plain text. */
    function insertCopiedSelectionChip(
      match: NonNullable<Awaited<ReturnType<typeof client.varro.matchCopiedSelection>>>
    ) {
      const before = insertion.value.slice(0, insertion.start);
      const after = insertion.value.slice(insertion.end);
      const rest = `${before}${after}`;
      let marker: string;
      if (match.type === 'terminal') {
        marker = TERMINAL_SELECTION_MARKER;
        const current = composerTerminalSelection();
        const sameSelection =
          current?.text === match.selection.text &&
          current.terminalName === match.selection.terminalName;
        // The composer holds one terminal selection. A repeat paste folds into
        // its chip; a different one stays plain text instead of replacing it.
        if (current && !sameSelection) return false;
        if (sameSelection && rest.includes(marker)) {
          (() => {
            upgradedValue = setInputText(rest);
            upgradedCaret = setCaretPosition(before.length);
          })();
          return true;
        }
      } else {
        marker = `@${match.file.relativePath || match.file.path}`;
        const existing = rest.includes(marker)
          ? composerFiles().find((file) => isSamePath(file.path, match.file.path))
          : undefined;
        if (existing) {
          const covered =
            !existing.lineRanges?.length ||
            (!!match.file.lineRanges?.length &&
              subtractContextLineRanges(match.file.lineRanges, existing.lineRanges).length === 0);
          (() => {
            if (!covered) addContextFile(match.file);
            upgradedValue = setInputText(rest);
            upgradedCaret = setCaretPosition(before.length);
          })();
          return true;
        }
      }
      const prefix = shouldPadInlineInsertion(before.at(-1)) ? ' ' : '';
      const suffix = after ? getInlineInsertionSuffix(rest, before.length) : '';
      const replacement = `${prefix}${marker}${suffix}`;
      (() => {
        if (match.type === 'file') {
          addContextFile(match.file);
          pastedFileChipText.set(match.file.path, {
            ranges: formatContextLineRanges(match.file.lineRanges),
            text: pastedText,
          });
        } else {
          setState(storePath('terminalSelection', { ...match.selection }));
        }
        upgradedValue = setInputText(`${before}${replacement}${after}`);
        upgradedCaret = setCaretPosition(before.length + replacement.length);
      })();
      return true;
    }
  }

  function expandableFile(chipId: string) {
    if (!chipId.startsWith('file:')) return null;
    const path = chipId.slice(5);
    const file = composerFiles().find((item) => isSamePath(item.path, path));
    return file?.type === 'file' && (file.pastedText !== undefined || file.lineRanges?.length)
      ? file
      : null;
  }

  function isChipExpandable(chipId: string) {
    return chipId === 'terminal-selection'
      ? !!composerTerminalSelection()
      : !!expandableFile(chipId);
  }

  async function readContextLines(file: DroppedFile) {
    const content = await client.varro.readWorkspaceFile(file.path);
    if (content === null) return null;
    const lines = content.split(/\r?\n/);
    return (file.lineRanges ?? [])
      .map((range) => lines.slice(range.startLine - 1, range.endLine).join('\n'))
      .join('\n');
  }

  async function expandChip(chipId: string) {
    const chip = inlineChips().find((item) => item.id === chipId);
    if (!chip) return;
    const owner = {
      sessionId: composerSessionId(),
      mutationVersion: inputTextMutationVersion(),
      value: inputText(),
    };
    let text: string | null;
    let detach: () => void;
    const terminal = composerTerminalSelection();
    if (chipId === 'terminal-selection' && terminal) {
      text = terminal.text;
      detach = () => {
        setState(storePath('terminalSelection', null));
        postMessage({ type: 'terminal-selection/clear' });
      };
    } else {
      const file = expandableFile(chipId);
      if (!file) return;
      const pasted = pastedFileChipText.get(file.path);
      try {
        text =
          file.pastedText ??
          (pasted?.ranges === formatContextLineRanges(file.lineRanges)
            ? pasted.text
            : await readContextLines(file));
      } catch (err) {
        logError('chat-input:expandChip', err);
        return;
      }
      detach = () => {
        removeContextFile(file.path);
      };
    }
    if (
      text === null ||
      composerDisposed ||
      composerSessionId() !== owner.sessionId ||
      inputTextMutationVersion() !== owner.mutationVersion ||
      inputText() !== owner.value
    ) {
      return;
    }
    const [first = '', ...rest] = owner.value.split(chip.textMarker);
    const expanded = text;
    (() => {
      detach();
      setInputText([first, ...rest].join(expanded));
      setCaretPosition(first.length + expanded.length);
    })();
  }

  function resolvePastedMentions(pastedText: string, insertion: RichComposerPasteInsertion | null) {
    const owner = {
      sessionId: composerSessionId(),
      mutationVersion: inputTextMutationVersion(),
      value: insertion?.value ?? inputText(),
    };
    const ownsActiveComposer = () =>
      !composerDisposed &&
      composerSessionId() === owner.sessionId &&
      inputTextMutationVersion() === owner.mutationVersion &&
      inputText() === owner.value;

    void resolvePastedMentionContextFiles(pastedText)
      .then((mentions) => {
        if (!ownsActiveComposer()) return;
        for (const file of mentions.files) {
          addContextFile(file);
        }
        if (!insertion) return;
        if (mentions.mentionCount === 0 || mentions.resolvedCount < mentions.mentionCount) return;
        if (getPromptTextWithoutContextReferences(pastedText).length > 0) return;
        if (!ownsActiveComposer()) return;
        (() => {
          withdrawPastedText(insertion, setInputText, setCaretPosition);
        })();
      })
      .catch((err) => {
        logError('chat-input:resolvePastedMentions', err);
      });
  }

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    const disposeBridge = onMessage((msg: ExtensionMessage) => {
      if (msg.type === 'command/attach-problems') {
        attachProblemsFromEditor(msg.payload.diagnostics);
        return;
      }
      if (msg.type === 'queued-messages/session-status') {
        if (msg.payload.status === 'busy') {
          observeQueuedSessionStatus(msg.payload.sessionId, 'busy');
        } else if (observeQueuedSessionStatus(msg.payload.sessionId, 'idle')) {
          dispatchAfterAuthoritativeIdle(msg.payload.sessionId);
        }
        return;
      }
      if (msg.type === 'pdfs/picked') {
        const rejected = msg.payload.filter((pdf) => !addNativePdf(pdf));
        if (rejected.length > 0) {
          showSessionActionFeedback('PDFs must total 20 MiB or less', 'warning');
        }
        return;
      }
      if (msg.type === 'pdfs/stored') {
        if (!setNativePdfContextFile(msg.payload.id, msg.payload.contextFile)) {
          postMessage({
            type: 'images/release',
            payload: { paths: [msg.payload.contextFile.path], deferred: false },
          });
        }
        return;
      }
      if (msg.type === 'images/stored') {
        const storedUrl = pendingImageStores.get(msg.payload.id);
        pendingImageStores.delete(msg.payload.id);
        const current = state.clipboardImages.find((image) => image.id === msg.payload.id);
        if (
          (storedUrl !== undefined && current?.url !== storedUrl) ||
          !setClipboardImageContextFile(msg.payload.id, msg.payload.contextFile)
        ) {
          postMessage({
            type: 'images/release',
            payload: { paths: [msg.payload.contextFile.path], deferred: false },
          });
        }
        setImageStoreRevision((revision) => revision + 1);
        return;
      }
      if (msg.type === 'database/attached') {
        const request = pendingTableAttachments.get(msg.payload.requestId);
        if (!request) return;
        clearTimeout(request.timer);
        pendingTableAttachments.delete(msg.payload.requestId);
        setPendingTableCount(pendingTableAttachments.size);
        if (
          request.sessionId !== composerSessionId() ||
          request.scope !== getFileSearchScopeKey() ||
          request.generation !== getNewChatDraftGeneration()
        )
          return;
        if ('file' in msg.payload) addContextFile(msg.payload.file);
        else showSessionActionFeedback(msg.payload.error, 'warning');
        return;
      }
      if (msg.type !== 'files/search-results') return;
      if (msg.payload.requestId !== latestFileSearchRequestId) return;
      if (msg.payload.query !== latestFileSearchQuery) return;
      setFileSearchResults(msg.payload.files);
      setTableSearchResults(msg.payload.tables ?? []);
    });

    const handleWindowClick = (e: MouseEvent) => {
      // SAFETY: The surrounding shape or discriminator check establishes the Node contract used below.
      const target = e.target as Node | null;
      if (target && mcpAuthDialogRef?.contains(target)) return;
      const clickedInsideInteractiveArea =
        !!target && (containerRef?.contains(target) || modelPopoverRef?.contains(target));

      if (!clickedInsideInteractiveArea) {
        setShowAgentPicker(false);
        setShowWorkspacePicker(false);
        setShowModelPicker(false);
        setShowMcpPicker(false);
        setShowLspPicker(false);
        setShowVariantPicker(false);
        setShowPermissionModePicker(false);
        setShowBusyMenu(false);
        setShowContextPopup(false);
        setShowProviderLimitPopup(false);
        setCompletionIndex(0);
        return;
      }

      if (
        showPermissionModePicker() &&
        clickedOutside(target, permissionPickerRef, permissionPopoverRef)
      ) {
        setShowPermissionModePicker(false);
      }
      if (showAgentPicker() && clickedOutside(target, agentPickerRef, agentPopoverRef)) {
        setShowAgentPicker(false);
      }
      if (
        showWorkspacePicker() &&
        clickedOutside(target, workspacePickerRef, workspacePopoverRef)
      ) {
        setShowWorkspacePicker(false);
      }
      if (showModelPicker() && clickedOutside(target, modelPickerRef, modelPopoverRef)) {
        setShowModelPicker(false);
      }
      if (showMcpPicker() && clickedOutside(target, mcpPickerRef, mcpPopoverRef)) {
        setShowMcpPicker(false);
      }
      if (showLspPicker() && clickedOutside(target, lspPickerRef, lspPopoverRef)) {
        setShowLspPicker(false);
      }
      if (showVariantPicker() && clickedOutside(target, variantPickerRef, variantPopoverRef)) {
        setShowVariantPicker(false);
      }
      if (showBusyMenu() && clickedOutside(target, busyToggleRef, busyMenuRef)) {
        setShowBusyMenu(false);
      }
      if (showContextPopup() && clickedOutside(target, contextButtonRef, contextPopupRef)) {
        setShowContextPopup(false);
      }
      if (
        showProviderLimitPopup() &&
        clickedOutside(target, providerLimitButtonRef, providerLimitPopupRef)
      ) {
        setShowProviderLimitPopup(false);
      }
    };

    const hideDropTarget = () => setIsDraggingOver(false);

    const handleWindowDragStart = (e: DragEvent) => {
      hideDropTarget();
      if (e.defaultPrevented) return;
      // Mark this drag, not the composer: cancelled/outgoing drags can miss
      // dragend. Run after source handlers, which may clear the native payload.
      e.dataTransfer?.setData('application/x-varro-chat-origin', 'true');
    };

    const beginDropTarget = (e: DragEvent) => {
      if (isInternalDrag(e)) return;
      e.preventDefault();
      // VS Code's bubbling dragover handler forwards even default-prevented
      // native drags to the workbench, which disables webview pointer events.
      // Claim accepted drags across the whole chat, not just the composer.
      e.stopPropagation();
      setAttachmentDropEffect(e.dataTransfer);
      setIsDraggingOver(true);
    };

    const handleWindowDragOver = (e: DragEvent) => {
      // Always accept drops so the browser fires the drop event.
      // VS Code explorer drags may not expose MIME types during dragover.
      beginDropTarget(e);
    };

    const handleWindowDrop = (e: DragEvent) => {
      hideDropTarget();
      if (isInternalDrag(e)) return;
      e.preventDefault();
      handleDropEvent(e);
    };

    const handleWindowDragLeave = (e: DragEvent) => {
      if (isInternalDrag(e)) return;
      if (e.relatedTarget) return;
      setIsDraggingOver(false);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        hideDropTarget();
        cancelQueuedMessageEdit();
      }
    };

    const handleAttachmentPaste = (e: ClipboardEvent) => {
      const attachmentRow = inputFrameRef?.querySelector('.chat-attachments-container');
      // VS Code's execCommand('paste') can target the retained document selection
      // instead of the focused row. Focus owns placement, not the event target.
      if (!attachmentRow?.contains(document.activeElement)) return;
      const hasImage = Array.from(e.clipboardData?.items ?? []).some(
        (item) => item.kind === 'file' && item.type.startsWith('image/')
      );
      if (!hasImage) return;

      e.preventDefault();
      e.stopPropagation();
      handlePaste(e);
      handlePasteInsertion(e, null);
    };

    window.addEventListener('keydown', handlePopupEscape, true);
    window.addEventListener('click', handleWindowClick, true);
    window.addEventListener('blur', hideDropTarget);
    document.addEventListener('paste', handleAttachmentPaste, true);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    document.addEventListener('dragstart', handleWindowDragStart);
    document.addEventListener('dragend', hideDropTarget, true);
    document.addEventListener('dragenter', beginDropTarget, true);
    document.addEventListener('dragover', handleWindowDragOver, true);
    document.addEventListener('drop', handleWindowDrop, true);
    document.addEventListener('dragleave', handleWindowDragLeave, true);

    cleanups.push(() => {
      disposeBridge();
      window.removeEventListener('keydown', handlePopupEscape, true);
      window.removeEventListener('click', handleWindowClick, true);
      window.removeEventListener('blur', hideDropTarget);
      document.removeEventListener('paste', handleAttachmentPaste, true);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      document.removeEventListener('dragstart', handleWindowDragStart);
      document.removeEventListener('dragend', hideDropTarget, true);
      document.removeEventListener('dragenter', beginDropTarget, true);
      document.removeEventListener('dragover', handleWindowDragOver, true);
      document.removeEventListener('drop', handleWindowDrop, true);
      document.removeEventListener('dragleave', handleWindowDragLeave, true);
    });

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    if (!toolbarRef)
      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    let lastObservedToolbarWidth = toolbarRef.clientWidth;
    const observer = new ResizeObserver((entries) => {
      const entry = entries.find((candidate) => candidate.target === toolbarRef);
      const width = entry?.borderBoxSize?.[0]?.inlineSize ?? entry?.contentRect.width;
      if (width !== undefined && Math.abs(width - lastObservedToolbarWidth) <= 0.5) return;
      if (width !== undefined) lastObservedToolbarWidth = width;
      if (
        showAgentPicker() ||
        showVariantPicker() ||
        showModelPicker() ||
        showMcpPicker() ||
        showLspPicker() ||
        showPermissionModePicker()
      )
        return;
      if (showBusyMenu() || showContextPopup() || showProviderLimitPopup()) return;
      toolbarFitter.schedule();
    });
    observer.observe(toolbarRef);

    cleanups.push(() => {
      observer.disconnect();
      toolbarFitter.cancel();
    });

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  createEffect(composerSessionId, () => {
    pastedFileChipText.clear();
    setHistoryIndex(null);
    setHistoryDraft('');
    setCompletionIndex(0);
    composerHistory.reset(untrack(captureComposerSnapshot));
  });

  createEffect(
    () => {
      const snapshot = captureComposerSnapshot();
      return {
        snapshot,
        stalePaths: [...pastedFileChipText].filter(
          ([path, pasted]) =>
            !snapshot.files.some(
              (file) =>
                file.path === path && formatContextLineRanges(file.lineRanges) === pasted.ranges
            )
        ),
      };
    },
    ({ snapshot, stalePaths }) => {
      for (const [path] of stalePaths) pastedFileChipText.delete(path);
      snapshot.pastedFileChips = snapshot.pastedFileChips?.filter(({ path }) =>
        pastedFileChipText.has(path)
      );
      if (applyingComposerHistory) return;
      untrack(() => composerHistory.record(snapshot));
    }
  );

  createEffect(
    () => inputText().trim().length === 0 && state.clipboardImages.length === 0,
    (empty) => {
      if (empty) {
        resetPastedImageIndex();
      }
    }
  );

  // Plan menu actions: switch like the agent picker, then hold the prompt. A new-chat
  // request targets the composer that appears after the switch to the draft.
  createEffect(
    () => [planImplementationDraftRequest(), composerSessionId()] as const,
    ([request, sessionId]) => {
      if (!request) return;
      untrack(() => {
        if (request.sessionId !== sessionId || composerEditingMessage()) return;
        consumePlanImplementationDraft(request.id);
        if (!isPlanImplementationDraftRequestCurrent(request)) return;
        const buildAgent = getBuildAgentName(state.agents);
        if (buildAgent && buildAgent !== state.selectedAgent) selectComposerAgent(buildAgent);
        let prompt = request.prompt;
        if (request.attachment) {
          const attached = attachPlanText(request.attachment.name, request.attachment.text);
          if (attached) prompt = `@${attached.relativePath} ${prompt}`;
        }
        const current = inputText().trimEnd();
        const next = current ? `${current}\n\n${prompt}` : prompt;
        setInputText(next);
        setCaretPosition(next.length);
        requestComposerFocus();
      });
    }
  );

  createEffect(composerFocusKey, (focusKey) => {
    if (focusKey === 0) return;

    queueMicrotask(() => {
      if (richEditorRef) {
        richEditorRef.focus();
        setCaretPosition(inputText().length);
        setIsFocused(true);
      }
    });
  });

  // Message editing reuses this composer: entering edit mode stashes the
  // current draft, loads the message text/context, and focuses the editor.
  let activeEditMessageId: string | null = null;
  let inlineEditDraftKey: string | null = null;

  createEffect(
    () => {
      const editing = composerEditingMessage();
      if (!editing || editing.messageId === activeEditMessageId) return { editing };
      return {
        editing,
        sessionId: composerSessionId(),
        files: normalizeEditFiles(editing.context.files, activeContextEnabled(editing.sessionId)),
      };
    },
    ({ editing, sessionId, files }) => {
      if (!editing) {
        activeEditMessageId = null;
        setEditSelectedModel(null);
        setEditSelectedAgent(null);
        pickedEditAgent = null;
        return;
      }
      if (editing.sessionId !== sessionId) return;
      if (editing.messageId === activeEditMessageId) return;
      if (activeEditMessageId === null && !getMessageEditDraftBackup()) {
        setMessageEditDraftBackup(untrack(captureEditDraftBackup));
      }
      activeEditMessageId = editing.messageId;
      inlineEditDraftKey = currentDraftKey();
      setEditSelectedModel(editing.model ? { ...editing.model } : null);
      setEditSelectedAgent(editing.agent);
      applyComposerEditState(editing.context, editing.text, files);
      queueMicrotask(() => {
        if (richEditorRef) {
          richEditorRef.focus();
          setIsFocused(true);
        }
      });
    }
  );

  function cancelMessageEdit() {
    if (!untrack(editingMessage)) return;
    const draft = getMessageEditDraftBackup();
    resetMessageEditState();
    if (inlineEditDraftKey && inlineEditDraftKey !== currentDraftKey()) {
      writeOwnedDraft(inlineEditDraftKey, draft?.text ?? '');
      return;
    }
    if (draft) {
      applyComposerEditState(draft, draft.text);
    } else {
      setComposerValue('');
    }
  }
  onCleanup(
    onBeforeDraftSwitch(() => {
      if (queuedMessageEdit()?.sessionId === composerSessionId()) cancelQueuedMessageEdit();
      if (editingMessage()?.sessionId === composerSessionId()) cancelMessageEdit();
    })
  );

  createEffect(
    () => {
      const editing = composerEditingMessage();
      return editing && composerSessionId() !== editing.sessionId;
    },
    (changedSession) => {
      if (changedSession) {
        untrack(cancelMessageEdit);
      }
    }
  );

  function currentModelSupportsVision() {
    const current = currentModel();
    if (!current.providerID || !current.modelID) return true;
    return modelSupportsVision(current.providerID, current.modelID, state.providers);
  }

  function currentModelSupportsPdf() {
    const current = currentModel();
    if (!current.providerID || !current.modelID) return false;
    return modelSupportsPdf(current.providerID, current.modelID, state.providers);
  }

  function currentModelSupportsTools() {
    const current = currentModel();
    if (!current.providerID || !current.modelID) return false;
    return modelSupportsTools(current.providerID, current.modelID, state.providers);
  }

  const canDelegateCurrentImages = createMemo(() =>
    canDelegateVision(state.allAgents, state.providers)
  );

  // Effect computations run during registration, so image capability memos must exist first.
  createEffect(
    () => [workspaceSendPending(), hasSendableComposerContent()] as const,
    ([sendPending, draftNonempty]) => {
      if (sendPending) return;
      if (!draftNonempty && previousDraftNonempty) setManualWorkspaceSelection(false);
      previousDraftNonempty = draftNonempty;
    }
  );

  createEffect(
    () => {
      const activeWorkspacePath = state.editorContext.activeWorkspacePath;
      if (
        !activeWorkspacePath ||
        !canSelectWorkspace() ||
        hasSendableComposerContent() ||
        manualWorkspaceSelection() ||
        isSameWorkspacePath(activeWorkspacePath, state.editorContext.workspacePath) ||
        isSameWorkspacePath(activeWorkspacePath, pendingWorkspacePath())
      ) {
        return;
      }

      return activeWorkspacePath;
    },
    (path) => {
      if (path) requestWorkspaceSelection(path);
    }
  );

  function currentPromptCanHandleImages() {
    return (
      currentModelSupportsVision() || (currentModelSupportsTools() && canDelegateCurrentImages())
    );
  }

  const pdfSendError = () => {
    if (state.nativePdfs.length === 0) return null;
    const current = currentModel();
    return getPdfInputError(
      modelPdfInputSupport(current.providerID, current.modelID, state.providers)
    );
  };

  function hasSendableClipboardImages() {
    return state.clipboardImages.length > 0 && currentPromptCanHandleImages();
  }

  function hasSendableComposerContent() {
    return !!(
      getSendableInputText().trim() ||
      state.droppedFiles.length > 0 ||
      hasSendableClipboardImages() ||
      state.nativePdfs.length > 0 ||
      state.terminalSelection ||
      state.attachedDiagnostics
    );
  }

  function getSendableInputText(text = inputText()) {
    if (state.clipboardImages.length === 0) return text;
    return getPromptTextForClipboardImages(
      text,
      state.clipboardImages,
      currentPromptCanHandleImages()
    );
  }

  const hasPendingDelegatedImages = () =>
    state.clipboardImages.some((image) => !image.contextFile) &&
    !currentModelSupportsVision() &&
    currentModelSupportsTools() &&
    canDelegateCurrentImages();

  createEffect(
    () => {
      void imageStoreRevision();
      const images = composerClipboardImages();
      if (!images.some((image) => !image.contextFile)) return;
      if (currentModelSupportsVision() || !currentModelSupportsTools()) return;
      if (!canDelegateCurrentImages()) return;
      return images
        .filter((image) => !image.contextFile && !pendingImageStores.has(image.id))
        .map(({ id, filename, url, size }) => ({ id, filename, url, size }));
    },
    (pending) => {
      if (!pending) return;
      for (const image of pending) {
        pendingImageStores.set(image.id, image.url);
        postMessage({
          type: 'images/store',
          payload: {
            id: image.id,
            name: image.filename,
            content: image.url.slice(image.url.indexOf(',') + 1),
            size: image.size,
          },
        });
      }
    }
  );

  const hasPendingApproval = () => composerHasActiveQuestion() || composerHasActivePermission();
  const isSideQuestionDraft = createMemo(() => getSideQuestionText(inputText()) !== null);
  const canAskSideQuestion = () =>
    !props.newSession &&
    !!composerSessionId() &&
    !composerEditingMessage() &&
    !queuedMessageEdit() &&
    state.serverStatus.state === 'running' &&
    state.serverStatus.apiVersion === 2;
  createEffect(isSideQuestionDraft, (sideQuestion) => {
    if (sideQuestion) setShowBusyMenu(false);
  });
  const canSend = (draft = inputText()) =>
    connectionInitialized() &&
    !state.messagesLoading &&
    (getSideQuestionText(draft) !== null
      ? !sideQuestionSendUnavailableReason(draft)
      : isAbortSlashCommand(draft) ||
        isPauseSlashCommand(draft) ||
        (!state.workspaceCatalogReloadPending &&
          !pendingWorkspacePath() &&
          !pdfSendError() &&
          pendingTableCount() === 0 &&
          !pendingProblems() &&
          !hasPendingDelegatedImages() &&
          (!hasPendingApproval() || !composerEditingMessage()) &&
          (getSendableInputText(draft).trim().length > 0 ||
            state.droppedFiles.length > 0 ||
            hasSendableClipboardImages() ||
            state.nativePdfs.length > 0 ||
            !!state.terminalSelection ||
            !!state.attachedDiagnostics)));
  // A silently disabled send button is undebuggable in the field; when the user
  // tries to send actual content, name the global gate that is blocking it.
  const getSendBlockedReason = () => {
    const hasContent =
      getSendableInputText().trim().length > 0 ||
      state.droppedFiles.length > 0 ||
      hasSendableClipboardImages() ||
      state.nativePdfs.length > 0 ||
      !!state.terminalSelection ||
      !!state.attachedDiagnostics;
    if (!hasContent) return null;
    if (!connectionInitialized()) return 'Still connecting to the server';
    if (state.messagesLoading) return 'Messages are still loading';
    if (state.workspaceCatalogReloadPending) {
      return 'Waiting for the workspace catalog to reload';
    }
    const pendingWorkspace = pendingWorkspacePath();
    if (pendingWorkspace) return `Waiting for the workspace to switch to ${pendingWorkspace}`;
    const pdfError = pdfSendError();
    if (pdfError) return pdfError;
    if (hasPendingDelegatedImages()) {
      return 'Preparing attachments: storing images for vision delegation';
    }
    if (pendingTableCount() > 0) return 'Preparing attachments: loading database tables';
    if (pendingProblems()) return 'Preparing attachments: loading problems';
    return null;
  };
  const reportBlockedSend = () => {
    const blockedReason = getSendBlockedReason();
    if (!blockedReason) return;
    showSessionActionFeedback(blockedReason, 'warning');
    postMessage({
      type: 'log',
      payload: {
        level: 'warn',
        msg: 'composer send blocked',
        data: JSON.stringify({
          reason: blockedReason,
          connectionInitialized: connectionInitialized(),
          messagesLoading: state.messagesLoading,
          providerRefreshPending: state.providerRefreshPending,
          workspaceCatalogReloadPending: state.workspaceCatalogReloadPending,
          pendingWorkspaceSelectionPath: state.pendingWorkspaceSelectionPath,
          model: currentModel(),
          pendingImageDecodeIds: composerClipboardImages()
            .filter((image) => imageLoadResults().get(image.id)?.url !== image.url)
            .map((image) => image.id),
          pendingImageStoreIds: [...pendingImageStores.keys()],
          pdfInputBlocked: pdfSendError() !== null,
          pendingDelegatedImages: hasPendingDelegatedImages(),
          pendingTableCount: pendingTableCount(),
          pendingProblems: pendingProblems(),
        }),
      },
    });
  };
  const isBusyWithoutInterruption = createMemo(
    () => isComposerBusy() && !composerHasActiveQuestion() && !composerHasActivePermission()
  );
  const isDisplayBusyWithoutInterruption = createMemo(
    () => isComposerDisplayBusy() && !composerHasActiveQuestion() && !composerHasActivePermission()
  );
  const showBusySendControls = createMemo(
    () =>
      (isBusyWithoutInterruption() || hasPendingApproval()) &&
      canSend() &&
      !isSideQuestionDraft() &&
      !composerEditingMessage()
  );
  const showBusySendOptions = createMemo(
    () => isBusyWithoutInterruption() && !isSideQuestionDraft()
  );

  const clipboardImagesNeedVision = () =>
    composerClipboardImages().length > 0 && !currentPromptCanHandleImages();
  const composerMessageSnapshots = createRecordSnapshots(() => state.messages);
  const messagesBySession = createMemo(() => {
    const bySessionId = new Map<string, MessageEntry[]>();
    for (const entry of composerMessageSnapshots()) {
      const entries = bySessionId.get(entry.info.sessionID);
      if (entries) entries.push(entry);
      else bySessionId.set(entry.info.sessionID, [entry]);
    }
    return bySessionId;
  });
  const sessionsById = createMemo(
    () => new Map(state.sessions.map((session) => [session.id, session]))
  );
  const currentSessionMessageEntries = createMemo(() =>
    composerSessionId() ? messagesBySession().get(composerSessionId()!) || [] : []
  );
  const activeTurnStartedAt = createMemo(() => {
    if (props.newSession) return null;
    const entries = currentSessionMessageEntries();
    let latestAssistant: ReturnType<typeof getLatestAssistantMessageInfo> = null;
    let startedAt: number | null = null;
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index];
      if (!entry) continue;
      if (isAssistantMessage(entry.info) && entry.info.mode !== 'subagent') {
        if (
          startedAt !== null &&
          !entry.info.retry &&
          (entry.info.time.completed || entry.info.error) &&
          (!isContinuationAssistantFinish(entry.info.finish) || entry.info.error)
        ) {
          break;
        }
        if (!latestAssistant) latestAssistant = entry.info;
      }
      if (entry.info.role !== 'user') continue;
      // Automatic records continue the existing turn, even when their parts arrive later.
      if (
        entry.info.pendingDelivery ||
        entry.info.delivery === 'steer' ||
        (!isSessionResumeMessage(entry.parts) &&
          !hasUserMessageContent(parseUserMessageContent(entry.parts)))
      )
        continue;

      // Delivered steering joins the unfinished turn rather than restarting its clock.
      startedAt = entry.info.time.created;
    }
    const terminalAssistantSettled =
      latestAssistant &&
      !latestAssistant.retry &&
      (!!latestAssistant.time.completed || !!latestAssistant.error) &&
      (!isContinuationAssistantFinish(latestAssistant.finish) || !!latestAssistant.error);
    if (terminalAssistantSettled && !composerBackgroundPending()) return null;

    const incompleteAssistant =
      latestAssistant && !latestAssistant.time.completed && !latestAssistant.error;
    if (!isComposerDisplayBusy() && !isLoading() && !incompleteAssistant) return null;
    return startedAt ?? loadingStartedAt();
  });

  const contextUsage = createMemo(() => {
    if (!composerSessionId()) return null;

    const best = getLatestAssistantMessageInfoWithTokens(currentSessionMessageEntries(), {
      includeSubagents: true,
    });
    if (best) {
      const ctx = getContextWindow(best, state.providers);
      if (ctx) return ctx;
    }

    const limit = currentModel().contextLimit;
    if (!limit) return null;
    return { used: 0, limit, percent: 0 };
  });

  // Settled history character counts are reused while the trailing turn streams.
  const contextHistory = createSettledHistoryRanges(currentSessionMessageEntries);
  const contextFrozenCharacters = createMemo(() => countContextCharacters(contextHistory.frozen()));
  const contextHistoryCharacters = createMemo(() =>
    combineContextCharacters(
      contextFrozenCharacters(),
      countContextCharacters(contextHistory.recent())
    )
  );
  const countSessionContextCharacters = (messages: readonly ContextMessageEntry[]) =>
    messages === currentSessionMessageEntries()
      ? combineContextCharacters(
          contextHistoryCharacters(),
          countContextCharacters(messages.slice(contextHistory.historyEnd()))
        )
      : countContextCharacters(messages);
  const contextBreakdown = createMemo(() => {
    const inputTokens = getLatestAssistantMessageInfoWithTokens(currentSessionMessageEntries(), {
      includeSubagents: true,
    })?.tokens.input;
    return estimateContextBreakdown(
      currentSessionMessageEntries(),
      inputTokens ?? 0,
      countSessionContextCharacters
    );
  });
  const nestedContextBreakdown = createMemo(() => {
    const sessionId = composerSessionId();
    if (!sessionId) return [];
    const rootId = getSessionTreeRootId(sessionId) || sessionId;
    const sessionIds = new Set(getSessionTreeIds(rootId));
    const complete = completeTokenBreakdown();
    if (complete?.rootId === rootId && complete.nestedBreakdown.length > 0) {
      return complete.nestedBreakdown;
    }
    return estimateNestedContextBreakdown(
      [...sessionIds].map((id) => messagesBySession().get(id) || []),
      countSessionContextCharacters
    );
  });

  // Settled transcript usage is summed once; streaming updates continue from its totals.
  const tokenTreeRootId = createMemo(() => {
    const sessionId = composerSessionId();
    return sessionId ? getSessionTreeRootId(sessionId) || sessionId : null;
  });
  const tokenTreeSessionIds = createMemo(
    () => {
      const rootId = tokenTreeRootId();
      return rootId ? getSessionTreeIds(rootId) : [];
    },
    { equals: sameEntries }
  );
  const tokenHistory = createSettledHistoryRanges(() => state.messages);
  const tokenFrozenTotals = createMemo(() =>
    accumulateSessionMessageTotals(tokenHistory.frozen(), tokenTreeSessionIds())
  );
  const tokenHistoryTotals = createMemo(() =>
    accumulateSessionMessageTotals(
      tokenHistory.recent(),
      tokenTreeSessionIds(),
      tokenFrozenTotals()
    )
  );
  const localSessionTokenBreakdown = createMemo(() => {
    const rootId = tokenTreeRootId();
    if (!rootId) {
      return getSessionTreeTokenBreakdown([], [], [], '');
    }
    const sessionIds = tokenTreeSessionIds();
    return getSessionTreeTokenBreakdownFromTotals(
      accumulateSessionMessageTotals(
        state.messages.slice(tokenHistory.historyEnd()),
        sessionIds,
        tokenHistoryTotals()
      ),
      state.sessions,
      sessionIds,
      rootId
    );
  });

  const sessionTokenBreakdown = createMemo(() => {
    const sessionId = composerSessionId();
    const rootId = sessionId ? getSessionTreeRootId(sessionId) || sessionId : null;
    return mergeCompleteTokenBreakdown(
      localSessionTokenBreakdown(),
      completeTokenBreakdown(),
      rootId
    );
  });

  const sessionCost = createMemo(() => {
    const sessionId = composerSessionId();
    if (!sessionId) return null;
    const rootId = getSessionTreeRootId(sessionId) || sessionId;
    return getSessionCost(messagesBySession().get(rootId) || [], sessionsById().get(rootId));
  });

  // Each session's history teaches the extension how long this user's caches last. It is sent once
  // per webview; the extension also ignores samples it has already counted.
  createEffect(
    () => {
      const sessionId = composerSessionId();
      if (!sessionId || !state.promptCacheLearned) return null;
      const rootId = getSessionTreeRootId(sessionId) || sessionId;
      if (sentPromptCacheHistory.has(rootId)) return null;
      const messages = messagesBySession().get(rootId);
      return messages && messages.length > 1 ? { rootId, messages } : null;
    },
    (history) => {
      if (!history) return;
      sentPromptCacheHistory.add(history.rootId);
      const samples = promptCacheHistorySamples(history.messages, state.providers);
      if (samples.length > 0)
        postMessage({
          type: 'promptCache/samples',
          payload: { sessionId: history.rootId, samples },
        });
    }
  );

  const promptCacheActivity = createMemo(
    (): PromptCacheActivity | null => {
      const sessionId = composerSessionId();
      if (!sessionId) return null;
      const rootId = getSessionTreeRootId(sessionId) || sessionId;
      const messages = messagesBySession().get(rootId) || [];
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const entry = messages[index]!;
        const info = entry.info;
        if (info.role !== 'assistant' || !info.time.completed) continue;
        const cache = info.tokens?.cache;
        if (!cache || (cache.read <= 0 && cache.write <= 0)) return null;
        const lifetime = promptCacheLifetimeFor(
          state.providers,
          { providerID: info.providerID, modelID: info.modelID },
          state.promptCacheLearned ?? undefined
        );
        let steps = 0;
        for (const part of entry.parts) if (part.type === 'step-finish') steps += 1;
        const usedAt = promptCacheUsedAt(
          { created: info.time.created, completed: info.time.completed },
          steps,
          lifetime
        );
        return {
          lastUsedAt: usedAt,
          inUse: isComposerBusy(),
          ttlMs: lifetime.ttlMs,
          likelyMs: lifetime.likelyMs ?? lifetime.ttlMs,
          description: lifetime.description,
        };
      }
      return null;
    },
    {
      equals: (previous, next) =>
        previous === next ||
        (!!previous &&
          !!next &&
          previous.lastUsedAt === next.lastUsedAt &&
          previous.inUse === next.inUse &&
          previous.ttlMs === next.ttlMs &&
          previous.likelyMs === next.likelyMs &&
          previous.description === next.description),
    }
  );

  let tokenBreakdownRequestId = 0;
  onCleanup(() => tokenBreakdownRequestId++);
  async function loadCompleteTokenBreakdown() {
    const sessionId = composerSessionId();
    if (!sessionId) return;
    const rootId = getSessionTreeRootId(sessionId) || sessionId;
    const requestId = ++tokenBreakdownRequestId;
    try {
      const directory = sessionsById().get(rootId)?.directory;
      const summary = await client.varro.session.diffSummary(rootId, undefined, { directory });
      if (
        requestId !== tokenBreakdownRequestId ||
        (getSessionTreeRootId(composerSessionId()) || composerSessionId()) !== rootId ||
        !summary.tokenBreakdown
      ) {
        return;
      }
      setCompleteTokenBreakdown({
        rootId,
        breakdown: summary.tokenBreakdown,
        nestedBreakdown: summary.nestedContextBreakdown ?? [],
        models: summary.models ?? [],
      });
    } catch {}
  }

  function toggleContextPopup() {
    if (togglePopup('context', showContextPopup, setShowContextPopup))
      void loadCompleteTokenBreakdown();
  }

  // Only scanned while the popup is open; the server summary adds unloaded nested sessions.
  const sessionModels = createMemo(() => {
    const rootId = tokenTreeRootId();
    if (!showContextPopup() || !rootId) return [];
    const complete = completeTokenBreakdown();
    const lookup = messagesBySession();
    return collectSessionModels(
      tokenTreeSessionIds().map((id) => lookup.get(id) ?? []),
      complete?.rootId === rootId ? complete.models : []
    ).map((route) => getModelRouteNames(route));
  });

  function openSessionUsageReport() {
    const rootId = tokenTreeRootId();
    if (!rootId) return;
    const directory = sessionsById().get(rootId)?.directory;
    postMessage({
      type: 'usage/session-report',
      payload: directory ? { sessionId: rootId, directory } : { sessionId: rootId },
    });
  }

  const activeUsageLimit = createMemo(() => {
    const activeSessionId = composerSessionId();
    for (const sessionId of getSessionTreeIdsForSession(activeSessionId)) {
      void state.sessionUsageLimits[sessionId];
    }
    return getActiveUsageLimitNotice(activeSessionId);
  });
  const currentProviderLimit = createProviderLimitDisplay(() => {
    const current = currentModel();
    if (!current.providerID) return null;
    return getProviderLimit(current.providerID, current.modelID);
  });
  const currentCompactProviderLimit = createMemo(() => {
    const current = currentModel();
    return filterCompactProviderLimitForModel(
      currentProviderLimit(),
      current.modelID,
      current.modelName
    );
  });
  const currentProviderLimitBadges = createMemo(() =>
    getProviderLimitCompactBadges(currentCompactProviderLimit())
  );
  const showCurrentProviderLimit = createMemo(() => currentProviderLimitBadges().length > 0);

  const currentProviderLimitTitle = createMemo(() =>
    showCurrentProviderLimit() ? formatProviderLimitTitle(currentCompactProviderLimit()) : null
  );
  const availableMcpNames = createMemo(() => [
    ...new Set([
      ...Object.keys(state.mcpStatus),
      ...Object.keys(state.mcpDefaults?.effective ?? {}),
    ]),
  ]);
  const enabledMcpCount = createMemo(() => {
    const available = new Set(availableMcpNames());
    return (getSelectedMcpsForSession(composerSessionId()) ?? []).filter((name) =>
      available.has(name)
    ).length;
  });
  const showMcpControl = createMemo(() => availableMcpNames().length > 0);
  const activeLspNames = createMemo(() =>
    state.lspStatus
      .map((status) => status.name)
      .toSorted((left, right) => left.localeCompare(right))
  );
  createEffect(
    () => !showCurrentProviderLimit() && showProviderLimitPopup(),
    (close) => {
      if (close) {
        setShowProviderLimitPopup(false);
      }
    }
  );
  const failedQuota = createMemo(() => {
    const entry = currentSessionMessageEntries().at(-1);
    if (entry?.info.role !== 'assistant' || !entry.info.error) return null;
    const notice = deriveUsageLimitNotice({
      sessionID: entry.info.sessionID,
      status: null,
      messages: [entry],
    });
    return notice && getUsageLimitPresentation(notice).kind === 'quota' ? notice : null;
  });
  const visibleUsageLimit = createMemo(() => {
    const notice = activeUsageLimit() ?? failedQuota();
    const hasActiveAssistantContext = getLatestAssistantMessageInfo(state.messages) !== null;
    return notice &&
      shouldDisplayUsageLimitNotice(notice) &&
      isUsageLimitNoticeVisibleForModel(notice, currentModel(), hasActiveAssistantContext)
      ? notice
      : null;
  });
  const activeUsageLimitPresentation = createMemo(() => {
    const notice = visibleUsageLimit();
    return notice ? getUsageLimitPresentation(notice) : null;
  });
  const activeUsageLimitAction = createMemo(() =>
    getSafeUsageLimitAction(visibleUsageLimit()?.action)
  );
  const activeUsageLimitModelLabel = createMemo(() => {
    const notice = visibleUsageLimit();
    if (!notice) return null;
    const current = currentModel();
    if (notice.providerID && current.providerID && notice.providerID !== current.providerID) {
      return notice.modelID || notice.providerID;
    }
    if (notice.modelID && current.modelID && notice.modelID !== current.modelID) {
      return notice.modelID;
    }
    return current.modelName || notice.modelID || null;
  });
  const stoppedQuota = () =>
    visibleUsageLimit()?.source !== 'status' && activeUsageLimitPresentation()?.kind === 'quota';
  const polledResetAt = createMemo(() => {
    if (!visibleUsageLimit()) return null;
    const model = currentModel();
    const windows = getLowQuotaWindows(currentProviderLimit(), model.modelID, model.modelName);
    return getExhaustedQuotaResetAt(windows, Date.now());
  });
  const stoppedReset = createMemo<{ messageId: string; resetAt: number } | null>((previous) => {
    const notice = failedQuota();
    if (!stoppedQuota() || !notice) return null;
    const messageId = currentSessionMessageEntries().at(-1)!.info.id;
    const reported = getReportedQuotaResetAt(notice.message);
    const limit = currentProviderLimit();
    // An unsuccessful refresh says nothing about the window that stopped this reply.
    const retained =
      (limit?.status !== 'available' || !limit.windows.length) && previous?.messageId === messageId
        ? previous.resetAt
        : 0;
    const resetAt = Math.max(polledResetAt() ?? 0, reported ?? 0, retained);
    if (resetAt <= Date.now()) return null;
    return {
      messageId,
      resetAt: Math.max(resetAt, notice.retryAt ?? 0, visibleUsageLimit()?.retryAt ?? 0),
    };
  });
  const activeUsageLimitResetAt = createMemo(() => {
    const notice = visibleUsageLimit();
    if (!notice) return null;
    if (stoppedQuota()) return stoppedReset()?.resetAt ?? null;
    return (
      Math.max(polledResetAt() ?? 0, notice.source === 'status' ? 0 : (notice.retryAt ?? 0)) || null
    );
  });
  const scheduledContinuation = createMemo(() =>
    state.quotaContinuations?.find((entry) => entry.sessionId === composerSessionId())
  );
  const quotaResetTurn = createMemo(() => {
    const notice = visibleUsageLimit();
    const resetAt = activeUsageLimitResetAt();
    const sessionId = composerSessionId();
    if (
      !sessionId ||
      !resetAt ||
      !notice ||
      !stoppedQuota() ||
      (notice.sessionID && notice.sessionID !== sessionId) ||
      isComposerBusy() ||
      composerEditingMessage() ||
      composerHasActivePermission() ||
      composerHasActiveQuestion()
    )
      return null;
    const info = currentSessionMessageEntries().at(-1)?.info;
    if (info?.role !== 'assistant' || !info.error) return null;
    const directory = sessionsById().get(sessionId)?.directory;
    const { providerID, modelID } = currentModel();
    const agent = composerSelectedAgent() || info.agent;
    if (
      !directory ||
      !agent ||
      !providerID ||
      !modelID ||
      (info.providerID && info.providerID !== providerID) ||
      (info.modelID && info.modelID !== modelID)
    )
      return null;
    return {
      sessionId,
      messageId: info.id,
      directory,
      resetAt,
      agent,
      model: { providerID, modelID, variant: info.variant ?? currentModel().variant ?? undefined },
    };
  });
  const activeRalphManagerSessionId = createMemo(() =>
    ralphStore.isRalphSession(composerSessionId())
      ? composerSessionId()
      : ralphStore.findManagerSessionIdForChild(composerSessionId())
  );
  const activeRalphRun = createMemo(() => ralphStore.getRun(activeRalphManagerSessionId()));

  const availableVariants = createMemo(() => {
    const model = currentModel();
    return getVariantsForModel(model.providerID, model.modelID, state.providers);
  });

  const effectiveVariant = createMemo(() => {
    if (composerEditingMessage()) return currentModel().variant;

    const variants = availableVariants();
    if (variants.length === 0) return null;
    if (currentModel().variant && variants.includes(currentModel().variant!)) {
      return currentModel().variant;
    }

    const sessionModel = getSelectedModelForSession(composerSessionId());
    if (
      sessionModel &&
      sessionModel.providerID === currentModel().providerID &&
      sessionModel.modelID === currentModel().modelID &&
      !sessionModel.variant
    ) {
      return null;
    }

    const rememberedVariant = getStoredVariantForModel(
      currentModel().providerID,
      currentModel().modelID
    );
    if (rememberedVariant === null) return null;
    if (rememberedVariant && variants.includes(rememberedVariant)) return rememberedVariant;

    return null;
  });

  const selectionCostWarning = createMemo(() => {
    const sessionId = composerSessionId();
    if (!sessionId || state.messagesLoading || composerEditingMessage()) return null;
    const messages = messagesBySession().get(sessionId) || [];
    // Status and message metadata arrive separately. Use the same parent-aware
    // selection while idle and busy, and do not compare an unhydrated model route.
    const previous = getActiveTurnSelection(messages, sessionId)?.model;
    const current = currentModel();
    if (!previous?.providerID || !previous.modelID || !current.providerID || !current.modelID)
      return null;
    const changed =
      previous.providerID !== current.providerID ||
      previous.modelID !== current.modelID ||
      normalizeModelVariant(previous.modelID, previous.variant) !==
        normalizeModelVariant(current.modelID, effectiveVariant());
    if (!changed) return null;

    const provider = state.providers.find((item) => item.id === previous.providerID);
    const model = provider?.models[previous.modelID];
    return {
      providerName: provider?.name || previous.providerID,
      modelName: model
        ? getModelDisplayName(previous.providerID, previous.modelID, model.name)
        : previous.modelID,
      reasoningLabel: previous.variant ? formatVariantLabel(previous.variant) : 'Default',
    };
  });
  const queueOnlySelection = createMemo(() => {
    const sessionId = composerSessionId();
    if (!sessionId || !isComposerBusy() || composerEditingMessage()) return false;
    const model = currentModel();
    return !matchesActiveTurnSelection(
      messagesBySession().get(sessionId) ?? [],
      sessionId,
      state.selectedAgent,
      model.providerID && model.modelID
        ? {
            providerID: model.providerID,
            modelID: model.modelID,
            variant: effectiveVariant() ?? undefined,
          }
        : null
    );
  });
  const enterSteers = createMemo(
    () => state.busySendMode === 'steer' && canSteerFromComposer() && !queueOnlySelection()
  );

  const toolbarFitDependencies = createMemo(() => ({
    agents: state.agents.length,
    selectedAgent: composerSelectedAgent(),
    modelProvider: currentModel().providerID,
    modelId: currentModel().modelID,
    modelName: currentModel().modelName,
    providerLimit: currentProviderLimitBadges()
      .map((badge) => badge.label)
      .join('|'),
    providerLimitStale: isProviderLimitStale(currentCompactProviderLimit()),
    variant: effectiveVariant(),
    selectionCostWarning: selectionCostWarning(),
    hasPromptCompletionError: !!promptCompletion.error(),
    hasContextUsage: !!contextUsage(),
    loading: isComposerBusy(),
    hasQuestion: composerHasActiveQuestion(),
    hasPermission: composerHasActivePermission(),
    showBusySendControls: showBusySendControls(),
    showAgentPicker: showAgentPicker(),
    showVariantPicker: showVariantPicker(),
    showModelPicker: showModelPicker(),
    showMcpPicker: showMcpPicker(),
    showLspPicker: showLspPicker(),
    showPermissionModePicker: showPermissionModePicker(),
    showBusyMenu: showBusyMenu(),
    showContextPopup: showContextPopup(),
    showProviderLimitPopup: showProviderLimitPopup(),
  }));

  const activePermissionMode = createMemo(() => getPermissionModeForSession(composerSessionId()));
  const [resolvedAutoApproveJudgeModel, setResolvedAutoApproveJudgeModel] =
    createSignal<Awaited<ReturnType<typeof client.varro.resolveJudgeModel>>>(null);
  const autoPermissionActivity = createMemo(() => {
    if (!state.showAutoApproveDots || activePermissionMode() !== 'auto') return undefined;
    const sessionId = composerSessionId();
    if (!sessionId) return undefined;
    const sessionIds = getSessionTreeIdsForSession(sessionId);
    const rootSessionId = getSessionTreeRootId(sessionId) || sessionId;
    const latestPromptCreatedAt = (messagesBySession().get(rootSessionId) ?? []).reduce(
      (latest, entry) =>
        entry.info.role === 'user' && entry.info.sessionID === rootSessionId
          ? Math.max(latest, entry.info.time.created)
          : latest,
      Number.NEGATIVE_INFINITY
    );
    return sessionIds
      .flatMap((id) => state.sessionAutoPermissionActivity[id] ?? [])
      .filter((activity) => activity.createdAt >= latestPromptCreatedAt)
      .toSorted((a, b) => a.createdAt - b.createdAt);
  });
  const autoApproveJudgeModel = createMemo(() => {
    const route = resolvedAutoApproveJudgeModel();
    return route ? getReviewerModelNames(route) : null;
  });
  let judgeModelRequestId = 0;
  createEffect(
    () => {
      if (activePermissionMode() !== 'auto') return;
      const current = currentModel();
      const fallback =
        current.providerID && current.modelID
          ? {
              providerID: current.providerID,
              modelID: current.modelID,
              variant: effectiveVariant() ? effectiveVariant()! : undefined,
            }
          : undefined;
      void state.providerRefreshPending;
      return { fallback };
    },
    (route) => {
      if (!route) return;
      const requestId = ++judgeModelRequestId;
      void client.varro
        .resolveJudgeModel(route.fallback)
        .then((model) => {
          if (requestId === judgeModelRequestId) setResolvedAutoApproveJudgeModel(model);
        })
        .catch(() => {});
    }
  );
  onCleanup(() => judgeModelRequestId++);

  function syncActiveRalphModel(nextModel: RalphSelectedModel) {
    const managerSessionId = activeRalphManagerSessionId();
    if (!managerSessionId) return;
    ralphStore.updateRunModel(managerSessionId, nextModel);
  }

  function selectComposerAgent(agentName: string) {
    const sessionId = composerSessionId();
    const previousAgent = composerSelectedAgent();
    const model = currentModel();
    let current: RalphSelectedModel | null = null;
    if (model.providerID && model.modelID) {
      current = { providerID: model.providerID, modelID: model.modelID };
      if (model.variant) current.variant = model.variant;
    }
    const nextModel = resolveAgentSwitchModel({
      sessionId,
      previousAgent,
      nextAgent: agentName,
      currentModel: current,
    });
    const editing = composerEditingMessage();
    if (editing) {
      // A failed edit reopens with its submitted agent, but keeps the original for comparison.
      const originalAgent =
        pickedEditAgent?.messageId === editing.messageId
          ? pickedEditAgent.originalAgent
          : previousAgent;
      setEditSelectedAgent(agentName);
      pickedEditAgent = { messageId: editing.messageId, originalAgent, agent: agentName };
    } else setSelectedAgent(agentName, { sessionId });
    // Like OpenCode, picking an agent also picks its model without making it the folder default.
    if (nextModel) void handleSelectedModelChange(nextModel, undefined, { fromAgent: true });
  }

  async function handleSelectedModelChange(
    nextModel: RalphSelectedModel,
    rememberVariant?: string | null,
    options?: { fromAgent?: boolean }
  ) {
    void refreshProviderLimit(nextModel.providerID, nextModel.modelID);
    if (composerEditingMessage()) {
      setEditSelectedModel(nextModel);
      return;
    }

    const activeRun = activeRalphRun();
    const activeRunWasRunning = activeRun?.status === 'running';
    const previousRalphModel = activeRun?.config.model ?? null;
    const currentSelection = {
      providerID: state.selectedModel?.providerID,
      modelID: state.selectedModel?.modelID,
      variant: state.selectedModel?.variant,
    };

    const selectedSessionId = composerSessionId();
    const selectionId = selectedSessionId ? crypto.randomUUID() : undefined;
    setSelectedModel(nextModel, {
      sessionId: selectedSessionId,
      persistGlobal: !options?.fromAgent,
      rememberVariant,
      selectionId,
    });
    if (!options?.fromAgent) rememberAgentModel(selectedSessionId, state.selectedAgent, nextModel);
    if (selectedSessionId) postSessionModelSelection(selectedSessionId, nextModel, selectionId);
    syncActiveRalphModel(nextModel);

    const usageLimit = activeUsageLimit();
    const visibleLimit = visibleUsageLimit();
    const activeSessionId = composerSessionId();
    const providerModelChanged =
      currentSelection.providerID !== nextModel.providerID ||
      currentSelection.modelID !== nextModel.modelID;
    const ralphModelChanged =
      previousRalphModel?.providerID !== nextModel.providerID ||
      previousRalphModel?.modelID !== nextModel.modelID ||
      previousRalphModel?.variant !== nextModel.variant;
    const switchedAwayFromLimitedProvider =
      !!usageLimit && !!usageLimit.providerID && usageLimit.providerID !== nextModel.providerID;
    const switchedAwayFromLimitedModel =
      !!usageLimit &&
      !!usageLimit.modelID &&
      usageLimit.providerID === nextModel.providerID &&
      usageLimit.modelID !== nextModel.modelID;
    const shouldClearUsageLimit =
      !!usageLimit &&
      (!!visibleLimit ||
        switchedAwayFromLimitedProvider ||
        switchedAwayFromLimitedModel ||
        (!usageLimit.providerID && !usageLimit.modelID && providerModelChanged));

    if (
      (!providerModelChanged && !ralphModelChanged) ||
      !activeSessionId ||
      !shouldClearUsageLimit
    ) {
      return;
    }

    const treeSessionIds = getSessionTreeIdsForSession(activeSessionId);
    const retryingSessionIds = treeSessionIds.filter(
      (sessionId) => state.sessionStatus[sessionId]?.type === 'retry'
    );
    const shouldResumeActiveSession =
      retryingSessionIds.includes(activeSessionId) && (activeRunWasRunning || !activeRun);

    if (retryingSessionIds.length > 0) {
      try {
        await abortSession();
      } catch {
        return;
      }
    }

    if (activeRunWasRunning && retryingSessionIds.includes(activeSessionId)) {
      ralphRunner.pause(activeRun.config.managerSessionId);
    }

    if (retryingSessionIds.length > 0) {
      setState(
        storePath('sessionStatus', (current) => ({
          ...current,
          ...Object.fromEntries(
            retryingSessionIds.map((sessionId) => [sessionId, { type: 'idle' }])
          ),
        }))
      );
    }

    for (const sessionId of treeSessionIds) {
      setSessionUsageLimit(sessionId, null);
    }

    if (shouldResumeActiveSession) {
      try {
        await continueInterruptedSession(activeSessionId);
      } catch {}
    }
  }

  async function handleUsageLimitContinue() {
    const sessionId = composerSessionId();
    if (!sessionId) return;
    closePopups();
    clearUsageLimitsForSessionTree(sessionId);
    await sendMessage('Continue', { noReply: false });
  }

  const queuedForSession = createMemo(() =>
    composerSessionId()
      ? state.queuedMessages.filter(
          (item) => item.sessionId === composerSessionId() && ownsQueuedMessage(item)
        )
      : []
  );

  const pendingSteersForSession = createMemo(() => {
    const steering = queuedForSession().filter((item) => steeringQueuedMessageIds().has(item.id));
    // Delivery is only checked while steering messages are queued.
    const deliveredIds =
      steering.length === 0
        ? new Set<string>()
        : new Set(
            composerMessageSnapshots()
              .filter((entry) => entry.info.role === 'user' && !entry.info.pendingDelivery)
              .map((entry) => entry.info.id)
          );
    const queued = steering.filter((item) => !deliveredIds.has(item.messageId ?? ''));
    const queuedMessageIds = new Set(queued.map((item) => item.messageId));
    const sessionId = composerSessionId();
    return [
      ...queued,
      ...((sessionId && messagesBySession().get(sessionId)) || [])
        .filter(
          (entry) =>
            entry.info.sessionID === composerSessionId() &&
            entry.info.role === 'user' &&
            entry.info.pendingDelivery === 'steer' &&
            !queuedMessageIds.has(entry.info.id)
        )
        .map((entry) => {
          const parsed = parseUserMessageContent(entry.parts);
          const annotationLabels: Record<string, string> = {};
          for (const part of parsed.fileParts) {
            const annotation = readChatAnnotationFilePart(part);
            if (annotation && part.filename) {
              annotationLabels[`@${part.filename}`] = getChatAnnotationLabel(annotation.note);
            }
          }
          return {
            id: entry.info.id,
            sessionId: entry.info.sessionID,
            text: parsed.messageTexts.join('\n'),
            annotationLabels,
            imageCount: parsed.fileParts.filter((part) => part.mime.startsWith('image/')).length,
            attachmentCount:
              parsed.attachments.length +
              parsed.fileParts.filter((part) => !part.mime.startsWith('image/')).length,
          };
        }),
    ];
  });

  const [resumingSteering, setResumingSteering] = createSignal(false);
  const canResumeSteering = () =>
    !resumingSteering() &&
    !isComposerBusy() &&
    !state.messagesLoading &&
    !hasPendingApproval() &&
    state.messages.some(
      (entry) =>
        entry.info.sessionID === composerSessionId() &&
        entry.info.role === 'user' &&
        entry.info.pendingDelivery === 'steer'
    );
  async function resumePendingSteering() {
    const sessionId = composerSessionId();
    if (!sessionId || !canResumeSteering()) return;
    setResumingSteering(true);
    try {
      await resumeSteering(sessionId);
    } catch (err) {
      logError('resumePendingSteering', err);
      if (composerSessionId() === sessionId)
        setError(err instanceof Error ? err.message : 'Failed to resume steering');
    } finally {
      setResumingSteering(false);
    }
  }

  const selectedAgentLabel = () => {
    const name = composerSelectedAgent();
    if (!name) return 'Agent';
    const agent = state.agents.find((a) => a.name === name);
    const label = formatAgentLabel(agent?.name || name);
    return isToolbarControlCompacted(toolbarCompactMode(), 'agent')
      ? formatAgentInitial(label)
      : label;
  };

  const selectedVariantLabel = () => {
    const variant = effectiveVariant();
    if (!variant) {
      return isToolbarControlCompacted(toolbarCompactMode(), 'reasoning') ? 'D' : 'Default';
    }
    return isToolbarControlCompacted(toolbarCompactMode(), 'reasoning')
      ? formatVariantInitial(variant)
      : formatVariantLabel(variant);
  };

  const isToolbarControlVisible = (control: ToolbarControl) =>
    !isToolbarControlHidden(toolbarCompactMode(), control);
  const showStopButton = createMemo(
    () =>
      isDisplayBusyWithoutInterruption() &&
      isToolbarControlVisible('stop') &&
      !canSend() &&
      !isSideQuestionDraft()
  );
  const showSendControl = createMemo(
    () =>
      isToolbarControlVisible('send') &&
      (!isDisplayBusyWithoutInterruption() || canSend() || isSideQuestionDraft())
  );

  createEffect(toolbarFitDependencies, (deps) => {
    if (
      deps.showAgentPicker ||
      deps.showVariantPicker ||
      deps.showModelPicker ||
      deps.showMcpPicker ||
      deps.showLspPicker ||
      deps.showPermissionModePicker
    )
      return;
    if (deps.showBusyMenu || deps.showContextPopup || deps.showProviderLimitPopup) return;

    toolbarFitter.schedule({ contentChanged: true });
  });

  // Refs and handlers the main and meta toolbars share; reactive values stay on each toolbar.
  const sharedToolbarHandlers = {
    permissionButtonRef: (el) => {
      permissionPickerRef = el;
    },
    permissionPopoverRef: (el) => {
      permissionPopoverRef = el;
    },
    onTogglePermissionPicker: () =>
      void togglePopup('permission', showPermissionModePicker, setShowPermissionModePicker),
    onSelectPermissionMode: (mode) => {
      void updatePermissionModeForSession(mode, composerSessionId());
      setShowPermissionModePicker(false);
    },
    onOpenPermissionSettings: () => {
      setShowPermissionModePicker(false);
      setShowPermissionSettings(true);
    },
    agentButtonRef: (el) => {
      agentPickerRef = el;
    },
    agentPopoverRef: (el) => {
      agentPopoverRef = el;
    },
    getAgentLabel: (agent) => formatAgentLabel(agent.name),
    getAgentDetail: (agent) => agent.description || getAgentBadgeLine(agent),
    getAgentModel: (agent) => {
      const configured = agent.model;
      if (!configured?.providerID || !configured.modelID) return null;
      // Resolved like an agent switch: a remembered reasoning choice wins over the agent default.
      const model = getAgentConfiguredModel(agent.name);
      const provider = state.providers.find((item) => item.id === configured.providerID);
      const info = model ? provider?.models[model.modelID] : undefined;
      const variant = model ? model.variant : (configured.variant ?? agent.variant);
      return {
        providerID: configured.providerID,
        providerName: provider?.name,
        // The provider shows as an icon, so the name never repeats it.
        name: info
          ? getModelDisplayName(configured.providerID, configured.modelID, info.name)
          : configured.modelID,
        reasoning: variant ? formatVariantLabel(variant) : null,
        available: !!info,
      };
    },
    onToggleAgentPicker: () => {
      if (togglePopup('agent', showAgentPicker, setShowAgentPicker)) setAgentFocusIndex(0);
    },
    onSelectAgent: (agent) => {
      selectComposerAgent(agent.name);
      setShowAgentPicker(false);
    },
    onAgentFocusIndex: setAgentFocusIndex,
    modelButtonRef: (el) => {
      modelPickerRef = el;
    },
    onToggleModelPicker: () => void togglePopup('model', showModelPicker, setShowModelPicker),
    providerLimitButtonRef: (el) => {
      providerLimitButtonRef = el;
    },
    providerLimitPopupRef: (el) => {
      providerLimitPopupRef = el;
    },
    onToggleProviderLimitPopup: () => {
      if (!showCurrentProviderLimit()) return;
      togglePopup('providerLimit', showProviderLimitPopup, setShowProviderLimitPopup);
    },
    onCloseProviderLimitPopup: () => setShowProviderLimitPopup(false),
    variantButtonRef: (el) => {
      variantPickerRef = el;
    },
    variantPopoverRef: (el) => {
      variantPopoverRef = el;
    },
    getVariantLabel: formatVariantLabel,
    onToggleVariantPicker: () =>
      void togglePopup('variant', showVariantPicker, setShowVariantPicker),
    onSelectVariant: (variant) => {
      const m = currentModel();
      void handleSelectedModelChange(
        {
          providerID: m.providerID!,
          modelID: m.modelID!,
          variant: variant || undefined,
        },
        variant
      );
      setShowVariantPicker(false);
    },
    contextButtonRef: (el) => {
      contextButtonRef = el;
    },
    contextPopupRef: (el) => {
      contextPopupRef = el;
    },
    onToggleContextPopup: toggleContextPopup,
    onCloseContextPopup: () => setShowContextPopup(false),
    onCompactSession: () => {
      void compactSession();
    },
    onOpenSessionUsageReport: openSessionUsageReport,
    onAttach: () => postMessage({ type: 'files/pick' }),
    onStop: requestAbortSession,
    busyToggleRef: (el) => {
      busyToggleRef = el;
    },
    onSend: () => sendWithBusyDefault(),
    onToggleBusyMenu: () => void togglePopup('busy', showBusyMenu, setShowBusyMenu),
    busyMenuRef: (el) => {
      busyMenuRef = el;
    },
    onQueue: () => {
      sendFromUi('queue');
      setShowBusyMenu(false);
    },
    onSteer: () => {
      sendFromUi('steer');
      setShowBusyMenu(false);
    },
    onStopAndSend: () => void handleStopAndSend(),
  } satisfies Partial<ToolbarSharedProps>;

  const showComposerSessionRows = () =>
    !props.newSession && !hasExpandedDiffOverlay() && !composerEditingMessage();
  // The goal row clears its status from cleanup when it unmounts.
  const [composerGoalStatus, setComposerGoalStatus] = createSignal<SessionGoal['status'] | null>(
    null,
    { ownedWrite: true }
  );
  // The changed-files list clears its summary from cleanup when it unmounts.
  const [changedFilesSummary, setChangedFilesSummary] = createSignal<ChangedFilesSummary | null>(
    null,
    { ownedWrite: true }
  );
  const visibleQueuedItems = createMemo(() =>
    queuedForSession().filter((item) => !steeringQueuedMessageIds().has(item.id))
  );
  const showMessagePanels = () => !hasExpandedDiffOverlay() && !composerEditingMessage();
  const queueCount = () => (showMessagePanels() && visibleQueuedItems().length) || null;
  // Todos already present when a session is shown, including a startup restore that mounts
  // the composer with them, are existing state. Only todos that appear after this session was
  // shown settled without any are new progress that animates in.
  const [todoEntranceSessionId, setTodoEntranceSessionId] = createSignal<string | null>(null);
  createEffect(
    () => ({
      sessionId: composerSessionId(),
      settledEmpty: !state.messagesLoading && state.todos.length === 0,
    }),
    ({ sessionId, settledEmpty }) => {
      if (settledEmpty) setTodoEntranceSessionId(sessionId);
      else if (untrack(todoEntranceSessionId) !== sessionId) setTodoEntranceSessionId(null);
    }
  );
  const showTodoList = () =>
    !hasExpandedDiffOverlay() &&
    !props.newSession &&
    state.todos.length > 0 &&
    !composerEditingMessage();
  const sessionGoalBlock = () => (
    <Show
      when={
        showComposerSessionRows() &&
        state.serverStatus.state === 'running' &&
        state.serverStatus.apiVersion === 2
      }
    >
      <SessionGoalRow
        sessionID={composerSessionId()}
        directory={composerBackgroundServiceDirectory()}
        onStatusChange={setComposerGoalStatus}
      />
    </Show>
  );
  const backgroundServicesBlock = () => (
    <Show when={showComposerSessionRows()}>
      <BackgroundServices
        sessionID={composerSessionId()}
        directory={composerBackgroundServiceDirectory()}
        count={composerBackgroundServices()}
      />
    </Show>
  );
  const showSubagentWaiting = () =>
    showSubagentWaitingStatus() && !hasExpandedDiffOverlay() && !composerEditingMessage();
  const subagentWaitingBlock = () => (
    <Show when={showSubagentWaiting()}>
      <div class="chat-subagent-waiting" role="status">
        <span class="chat-subagent-waiting-label">
          Waiting for {workingSubagentIds().length}{' '}
          {workingSubagentIds().length === 1 ? 'subagent' : 'subagents'}
        </span>
        <span class="chat-subagent-waiting-titles" title={workingSubagentTitles()}>
          {workingSubagentTitles()}
        </span>
      </div>
    </Show>
  );
  const queuedMessagesBlock = () => (
    <Show when={queueCount()}>
      <QueuedMessages
        items={visibleQueuedItems()}
        dispatchingItemId={dispatchingQueuedMessageId()}
        failedDispatchItemIds={failedQueuedMessageIds()}
        steeringItemIds={steeringQueuedMessageIds()}
        failedSteerItemIds={failedSteerQueuedMessageIds()}
        editingItemId={queuedMessageEdit()?.id}
        canEdit={canEditQueuedMessage()}
        canSendImmediately={!state.messagesLoading && !hasPendingApproval()}
        canSteerItem={canSteerQueuedMessage}
        onRetryDispatch={(item) => void dispatchQueuedMessage(item, true)}
        onSendAsSteer={(item) => {
          if (!state.messagesLoading && !hasPendingApproval()) void sendQueuedAsSteer(item);
        }}
        onSetPaused={(item, paused, allRows) => setQueuedMessagePaused(item.id, paused, allRows)}
        onReorder={reorderQueuedMessage}
        onEdit={editQueuedMessage}
        onCancelEdit={cancelQueuedMessageEdit}
        onRemove={removeQueuedMessage}
      />
    </Show>
  );
  const todoListBlock = () => (
    <Show when={showTodoList()}>
      <TodoList animateEntrance={todoEntranceSessionId() === composerSessionId()} />
    </Show>
  );
  const changedFilesBlock = () => (
    <Show when={showComposerSessionRows()}>
      <ChangedFilesList onSummaryChange={setChangedFilesSummary} />
    </Show>
  );
  const composerBlocks: ComposerBlock[] = [
    {
      kind: 'queue',
      count: queueCount,
      render: queuedMessagesBlock,
    },
    {
      kind: 'goal',
      count: () => (showComposerSessionRows() && composerGoalStatus() ? 1 : null),
      // A session has at most one goal, so the tab shows its status instead of a counter.
      countLabel: () => null,
      status: () => {
        const status = composerGoalStatus();
        if (status === 'complete') return 'achieved';
        return status === 'paused' ? 'paused' : status ? 'running' : null;
      },
      render: sessionGoalBlock,
    },
    {
      kind: 'todos',
      count: () => (showTodoList() ? state.todos.length : null),
      countLabel: () =>
        `${state.todos.filter((todo) => isResolvedTodoStatus(todo.status)).length}/${state.todos.length}`,
      render: todoListBlock,
    },
    {
      kind: 'background',
      // Background services and subagents still running share one tab as separate blocks.
      count: () => {
        const services =
          showComposerSessionRows() && composerSessionId() ? composerBackgroundServices() : 0;
        const subagents = showSubagentWaiting() ? workingSubagentIds().length : 0;
        return services + subagents || null;
      },
      render: () => (
        <>
          {backgroundServicesBlock()}
          {subagentWaitingBlock()}
        </>
      ),
    },
    {
      kind: 'files',
      count: () => (showComposerSessionRows() ? (changedFilesSummary()?.files ?? null) : null),
      countLabel: () => {
        const summary = changedFilesSummary();
        if (!summary?.truncated) return String(summary?.files ?? 0);
        return summary.files > 0 ? `${summary.files}+` : '…';
      },
      render: changedFilesBlock,
    },
  ];

  const [excludedQuotaProvider, setExcludedQuotaProvider] = createSignal<string | null>(null);
  createEffect(showModelPicker, (open) => {
    if (!open) setExcludedQuotaProvider(null);
  });
  const renderUsageLimit = () => (
    <UsageLimitBanner
      inactive={!!scheduledContinuation()}
      kind={activeUsageLimitPresentation()!.kind}
      title={activeUsageLimitPresentation()!.title}
      message={visibleUsageLimit()!.action?.message.trim() || visibleUsageLimit()!.message}
      summary={activeUsageLimitPresentation()!.summary}
      modelLabel={activeUsageLimitModelLabel()}
      retrying={visibleUsageLimit()!.source === 'status'}
      retryAt={visibleUsageLimit()!.retryAt}
      attempt={visibleUsageLimit()!.attempt}
      resetAt={activeUsageLimitResetAt()}
      onContinue={() => void handleUsageLimitContinue()}
      onSchedule={
        state.quotaContinuations && quotaResetTurn()
          ? () => {
              const entry = quotaResetTurn();
              if (entry && entry.resetAt > Date.now())
                postMessage({ type: 'quota-continuation/update', payload: entry });
            }
          : undefined
      }
      externalAction={activeUsageLimitAction()}
      onExternalAction={(url) => postMessage({ type: 'vscode/open-external', payload: { url } })}
      showStopRetrying={
        !stoppedQuota() &&
        (isComposerBusy() ||
          visibleUsageLimit()!.source === 'status' ||
          (visibleUsageLimit()!.attempt !== null && visibleUsageLimit()!.retryAt !== null)) &&
        !composerHasActiveQuestion() &&
        !composerHasActivePermission()
      }
      onStopRetrying={requestAbortSession}
      onSwitchProvider={() => {
        closePopups();
        setExcludedQuotaProvider(visibleUsageLimit()?.providerID || currentModel().providerID);
        setShowModelPicker(true);
      }}
    />
  );
  onSettled(() => {
    if (!props.onQuotaResetSection) return;
    props.onQuotaResetSection({
      messageId: () =>
        !hasExpandedDiffOverlay()
          ? (scheduledContinuation()?.messageId ?? quotaResetTurn()?.messageId)
          : undefined,
      render: () => (
        <>
          <Show when={quotaResetTurn()}>{renderUsageLimit()}</Show>
          <Show when={scheduledContinuation()} keyed>
            {(entry) => (
              <div class="chat-usage-limit-banner" data-tone="warning" role="status">
                <span class="chat-usage-limit-copy">
                  Resumes {formatResetClock(entry.resetAt, Date.now())}
                </span>
                <button
                  type="button"
                  class="chat-usage-limit-action"
                  title="Cancel the scheduled continuation"
                  onClick={() =>
                    postMessage({
                      type: 'quota-continuation/update',
                      payload: {
                        sessionId: entry.sessionId,
                        messageId: entry.messageId,
                        resetAt: null,
                      },
                    })
                  }
                >
                  Cancel
                </button>
              </div>
            )}
          </Show>
        </>
      ),
    });
    return () => props.onQuotaResetSection?.(null);
  });

  return (
    <div
      class={`interactive-input-part ${composerEditingMessage() ? ' editing-message' : ''}${editReconciliationPending() ? ' is-edit-reconciling' : ''} ${showModelPicker() ? 'model-picker-open' : ''} ${showMentionCompletionMenu() ? 'mention-completion-open' : ''}`}
      aria-busy={ariaBoolean(editReconciliationPending())}
    >
      <Show when={!props.newSession}>
        <ChatTextAnnotation
          chatRoot={() => containerRef?.closest<HTMLElement>('.chat-main-column-shell') ?? null}
          sessionId={composerSessionId()}
          onSave={attachChatAnnotation}
        />
      </Show>
      <Show when={editReconciliationPending()}>
        <div
          class="composer-edit-loading chat-messages-loading"
          role="status"
          aria-label="Updating conversation"
        >
          <span class="composer-edit-loading-title">Updating conversation</span>
          <span class="chat-messages-loading-dot" />
          <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.3s' }} />
          <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.6s' }} />
        </div>
      </Show>
      <Show when={isDraggingOver()}>
        <DropOverlay />
      </Show>

      <Show when={showComposerSessionRows()}>
        <SessionRewindRow
          sessionID={composerSessionId()}
          directory={composerBackgroundServiceDirectory()}
        />
      </Show>
      {/* Steers have already been sent. Keep them visible above the panels until delivery. */}
      <Show when={showMessagePanels() && pendingSteersForSession().length > 0}>
        <PendingSteers
          items={pendingSteersForSession()}
          onResume={canResumeSteering() ? () => void resumePendingSteering() : undefined}
        />
      </Show>
      <ComposerBlockGroup blocks={composerBlocks} />

      <Show when={!hasExpandedDiffOverlay() && composerEditingMessage()}>
        <div class="composer-edit-banner" inert={editReconciliationPending()}>
          <UiIcon
            source={editPencilIcon}
            class="composer-edit-banner-icon"
            width="14"
            height="14"
          />
          <span class="composer-edit-banner-label">Editing message</span>
          <button
            type="button"
            class="composer-edit-banner-cancel"
            title="Cancel editing (Esc)"
            onClick={() => cancelMessageEdit()}
          >
            Cancel
          </button>
        </div>
      </Show>

      <Show
        when={
          !hasExpandedDiffOverlay() &&
          !scheduledContinuation() &&
          visibleUsageLimit() &&
          !stoppedQuota()
        }
      >
        {renderUsageLimit()}
      </Show>

      <Show
        when={
          !hasExpandedDiffOverlay() &&
          (!visibleUsageLimit() || stoppedQuota()) &&
          !composerEditingMessage()
        }
      >
        <ProviderQuotaWarning
          hideExhaustedWindows={stoppedQuota() || !!scheduledContinuation()}
          limit={currentProviderLimit()}
          forceShow={state.debugShowQuotaWarning}
          resetWarningDays={state.debugResetWarningDays}
          modelID={currentModel().modelID}
          modelName={currentModel().modelName}
          providerName={currentModel().providerName}
          promptCache={{
            sessionId: composerSessionId(),
            activity: promptCacheActivity(),
            contextTokens: contextUsage()?.used ?? 0,
            thresholdTokens: state.promptCacheWarningTokens,
          }}
          openCodeV1={state.serverStatus.state === 'running' && state.serverStatus.apiVersion === 1}
          varroVersion={hostMetadata().version}
          onRefresh={() => {
            const model = currentModel();
            if (model.providerID) void refreshProviderLimit(model.providerID, model.modelID);
          }}
        />
      </Show>

      <div
        ref={(el) => {
          containerRef = el;
        }}
        class={`chat-input-shell ${showFloatingInputPopover() ? 'showing-floating-popover' : ''}`}
        inert={editReconciliationPending()}
      >
        <Show when={showModelPicker()}>
          <Loading>
            <ModelPicker
              excludedProviderID={excludedQuotaProvider()}
              onSelect={(sel) => {
                if (sel.providerID && sel.modelID) {
                  const rememberedVariant = getStoredVariantForModel(sel.providerID, sel.modelID);
                  const matchedVariant = sel.variant || rememberedVariant || undefined;
                  void handleSelectedModelChange({
                    providerID: sel.providerID,
                    modelID: sel.modelID,
                    variant: matchedVariant,
                  });
                }
              }}
              onClose={() => setShowModelPicker(false)}
              popoverRef={(el) => (modelPopoverRef = el)}
            />
          </Loading>
        </Show>

        <div
          ref={(el) => {
            inputFrameRef = el;
          }}
          class={`chat-input-container ${isFocused() ? 'focused' : ''} ${showModelPicker() ? 'showing-model-picker' : ''} ${showAgentPicker() || showVariantPicker() || showBusyMenu() || (isFocused() && showCompletionMenu()) ? 'showing-context-popup' : ''}`}
          data-dictation-requested={dictationRequested() ? 'true' : undefined}
          style={{
            'min-height': sendComposerMinHeight() ? `${sendComposerMinHeight()}px` : undefined,
          }}
          onDragEnter={(e) => {
            if (isInternalDrag(e)) return;
            e.preventDefault();
            e.stopPropagation();
            setAttachmentDropEffect(e.dataTransfer);
            setIsDraggingOver(true);
          }}
          onDragOver={(e) => {
            if (isInternalDrag(e)) return;
            e.preventDefault();
            e.stopPropagation();
            setAttachmentDropEffect(e.dataTransfer);
            setIsDraggingOver(true);
          }}
          onDragLeave={(e) => {
            if (isInternalDrag(e)) return;
            // SAFETY: The surrounding shape or discriminator check establishes the Node contract used below.
            if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
            setIsDraggingOver(false);
          }}
          onDrop={handleDropEvent}
        >
          <Show when={hasAttachmentStripItems()}>
            <AttachmentStrip
              extensionContexts={composerExtensionContexts()}
              activeContext={activeContext()}
              activeContextEnabled={activeContextEnabled(composerSessionId())}
              activeContextTitle={activeContextTitle()}
              issueCount={composerIssueCount()}
              problemDetails={composerProblemDetails()}
              issuesEnabled={state.issuesEnabled}
              onToggleIssues={toggleIssuesEnabled}
              terminalSelection={
                inputText().includes(TERMINAL_SELECTION_MARKER) ? null : visibleTerminalSelection()
              }
              diagnostics={
                state.autoAttachProblems && visibleDiagnostics() && !visibleDiagnostics()!.inline
                  ? {
                      count: visibleDiagnostics()!.diagnostics.length,
                      total: visibleDiagnostics()!.total,
                    }
                  : null
              }
              files={visibleFiles()}
              clipboardImages={visibleClipboardImages()}
              nativePdfs={visibleNativePdfs()}
              nativePdfsSupported={currentModelSupportsPdf()}
              clipboardImagesNeedVision={clipboardImagesNeedVision()}
              clipboardImagesExcludedReason={
                isSideQuestionDraft() ? SIDE_QUESTION_IMAGE_HINT : undefined
              }
              onToggleActiveContext={() => toggleCurrentDocumentEnabled(composerSessionId())}
              onPinActiveContext={canPinActiveContext() ? pinActiveContext : undefined}
              onClearTerminalSelection={() => postMessage({ type: 'terminal-selection/clear' })}
              onClearDiagnostics={() => setState(storePath('attachedDiagnostics', null))}
              onRemoveFile={(path) => {
                removeContextFile(path);
                postMessage({ type: 'files/remove', payload: { path } });
              }}
              onRemoveClipboardImage={removeClipboardImageWithCleanup}
              onRemoveNativePdf={removeNativePdfWithCleanup}
              onOpenFile={openContextFileInEditor}
              onPreviewImage={(image) => setPreviewImageId(image.id)}
              imageError={imageError}
              canPreviewImage={canPreviewImage}
              canCompressImage={canCompressImage}
              imageCompressionHint={imageCompressionHint}
              onCompressImage={openImageCompression}
            />
          </Show>

          <Show when={compressionMenu()} keyed>
            {(menu) => {
              const image = () => state.clipboardImages.find((item) => item.id === menu.id);
              return (
                <ImageCompressionMenu
                  x={menu.x}
                  y={menu.y}
                  size={image()?.size ?? 0}
                  mime={image()?.mime ?? ''}
                  analysis={
                    imageAnalyses().get(menu.id)?.url === image()?.url
                      ? (imageAnalyses().get(menu.id)?.analysis ?? null)
                      : null
                  }
                  canRestore={
                    !!originalImages().get(menu.id) &&
                    originalImages().get(menu.id)?.url !== image()?.url
                  }
                  busy={compressionBusy()}
                  error={compressionError()}
                  onClose={closeImageCompression}
                  onApply={applyImageCompression}
                  onRestore={() => {
                    const original = originalImages().get(menu.id);
                    if (original) replaceCompressedImage(menu.id, { ...original });
                  }}
                />
              );
            }}
          </Show>

          <Show when={dictationRequested()}>
            <div class="composer-dictation-status" role="status" aria-live="polite">
              <span class="sr-only">Dictation on. Click mic when done.</span>
              <span aria-hidden="true">Rec</span>
            </div>
          </Show>

          <RichComposerArea
            slashCommandNames={recognizedSlashCommandNames()}
            commandArgumentHint={commandArgumentHint()}
            editorRef={(el) => {
              richEditorRef = el;
            }}
            placeholder={
              sendAnimationActive()
                ? ''
                : dictationRequested()
                  ? 'Your words will appear here'
                  : composerEditingMessage()
                    ? 'Edit your message'
                    : composerHasActiveQuestion() || composerHasActivePermission()
                      ? 'Respond to the prompt above to continue...'
                      : workspaceSendPending() || isComposerDisplayBusy()
                        ? 'Queue a follow-up or steer'
                        : 'Describe what to build'
            }
            value={inputText()}
            promptSuggestion={promptCompletion.suggestion()}
            promptCompletionPending={promptCompletion.pending()}
            onCompositionChange={setPromptComposing}
            pendingPaste={pendingPasteInsertion()}
            cursorOffset={caretPosition()}
            chips={inlineChips()}
            onCompressImage={(id, event) => openImageCompression(id.slice(4), event)}
            isFocused={isFocused()}
            showCompletionMenu={showCompletionMenu()}
            completionItems={composerCompletions()}
            completionSelectedIndex={completionIndex()}
            completionHeader={completionHeader()}
            completionEmptyMessage={completionEmptyMessage()}
            onInput={(text, cursorOffset) => {
              (() => {
                setState(
                  storePath('inlineProblems', (references) =>
                    references.filter((reference) =>
                      text.includes(problemReferenceMarker(reference))
                    )
                  )
                );
                if (
                  state.attachedDiagnostics?.inline &&
                  inputText().includes(PROBLEMS_REFERENCE) &&
                  !text.includes(PROBLEMS_REFERENCE)
                ) {
                  setState(storePath('attachedDiagnostics', null));
                }
                closePopups();
                dismissComposerOverlays();
                setHistoryIndex(null);
                setHistoryDraft('');
                setInputText(text);
                setCaretPosition(cursorOffset);
                setComposerSelectionCollapsed(true);
                setCompletionIndex(0);
                setSuppressCompletion(false);
              })();
            }}
            onKeyDown={handleKeydown}
            onHistory={applyComposerHistoryAction}
            onPaste={handlePaste}
            onPasteInsertion={handlePasteInsertion}
            onFocus={() => {
              setIsFocused(true);
            }}
            onBlur={() => setIsFocused(false)}
            onClick={(cursorOffset, selectionEnd) => {
              setComposerSelectionCollapsed(cursorOffset === selectionEnd);
              if (cursorOffset === selectionEnd) setCaretPosition(cursorOffset);
              setShowAgentPicker(false);
              setShowModelPicker(false);
              setShowMcpPicker(false);
              setShowLspPicker(false);
              setShowVariantPicker(false);
              setShowPermissionModePicker(false);
              setShowBusyMenu(false);
            }}
            onKeyUp={(cursorOffset, selectionEnd) => {
              setComposerSelectionCollapsed(cursorOffset === selectionEnd);
              if (cursorOffset === selectionEnd) setCaretPosition(cursorOffset);
            }}
            onSelect={(cursorOffset, selectionEnd) => {
              setComposerSelectionCollapsed(cursorOffset === selectionEnd);
              if (cursorOffset === selectionEnd) setCaretPosition(cursorOffset);
            }}
            isChipExpandable={isChipExpandable}
            onExpandChip={(chipId) => void expandChip(chipId)}
            onRemoveChip={(chipId) => {
              if (chipId.startsWith('problem:')) {
                setState(
                  storePath('inlineProblems', (references) =>
                    references.filter(
                      (reference) =>
                        reference.id !== chipId.slice(8) ||
                        inputText().includes(problemReferenceMarker(reference))
                    )
                  )
                );
              }
              if (chipId === 'problems' && !inputText().includes(PROBLEMS_REFERENCE)) {
                setState(storePath('attachedDiagnostics', null));
              }
              if (
                chipId === 'terminal-selection' &&
                !inputText().includes(TERMINAL_SELECTION_MARKER)
              ) {
                setState(storePath('terminalSelection', null));
                postMessage({ type: 'terminal-selection/clear' });
              }
              if (chipId.startsWith('file:')) {
                const path = chipId.slice(5);
                removeContextFile(path);
                postMessage({ type: 'files/remove', payload: { path } });
              } else if (chipId.startsWith('img:')) {
                const id = chipId.slice(4);
                removeClipboardImageWithCleanup(id);
              }
            }}
            onChipClick={(chipId) => {
              if (chipId.startsWith('problem:')) {
                const reference = state.inlineProblems.find((item) => item.id === chipId.slice(8));
                if (reference?.group) {
                  postMessage({
                    type: 'vscode/open-text',
                    payload: {
                      content: problemReferenceDetails(
                        reference,
                        state.editorContext.workspacePath
                      ),
                      title: `Problems ${reference.group.length}`,
                      language: 'plaintext',
                    },
                  });
                  return;
                }
                if (reference)
                  postMessage({
                    type: 'vscode/open',
                    payload: {
                      path: reference.diagnostic.path,
                      line: reference.diagnostic.line,
                      kind: 'file',
                    },
                  });
                return;
              }
              if (chipId === 'problems') {
                const problems = explicitProblemAttachment();
                if (problems)
                  postMessage({
                    type: 'vscode/open-text',
                    payload: {
                      content: problems.text,
                      title: `Problems ${problems.count}`,
                      language: 'plaintext',
                    },
                  });
                return;
              }
              if (chipId.startsWith('file:')) {
                const path = chipId.slice(5);
                const file = composerFiles().find((f) => f.path === path);
                if (file) openContextFileInEditor(file);
              } else if (chipId.startsWith('img:')) {
                const id = chipId.slice(4);
                if (previewableImages().some((image) => image.id === id)) {
                  setPreviewImageId(id);
                }
              }
            }}
            onSelectCompletion={(item) => {
              const completion = activeCompletion();
              const completionSelection = getCompletionSelection(completion, item);
              if (!completionSelection) return;
              if (completionSelection.type === 'attach-problems') {
                attachPickedProblems(completionSelection.diagnostic);
                return;
              }

              if (completionSelection.type === 'run-slash') {
                void runSlashCommand(completionSelection.value);
                return;
              }

              if (completionSelection.type === 'set-slash') {
                if (completion?.type !== 'slash') return;
                applySlashCompletionValue(completion, completionSelection.value);
                setSuppressCompletion(
                  item.type !== 'slash' ||
                    (item.name !== SKILLS_COMMAND_NAME && item.name !== PROBLEMS_COMMAND_NAME)
                );
                return;
              }

              if (completionSelection.file) addContextFile(completionSelection.file);
              if (completionSelection.table) requestTableAttachment(completionSelection.table);
              if (completionSelection.session)
                rememberSessionReference(completionSelection.session);
              if (
                completion?.type !== 'mention' &&
                completion?.type !== 'session' &&
                completion?.type !== 'skill' &&
                completion?.type !== 'slash'
              )
                return;
              applyCompletionValue(completion, completionSelection.value);
            }}
          />

          <div class="chat-input-toolbar-divider" aria-hidden="true" />

          <ChatInputMainToolbar
            {...sharedToolbarHandlers}
            focusComposer={() => {
              closePopups();
              richEditorRef?.focus();
            }}
            remoteExtensionHost={isRemoteExtensionHost()}
            inactiveMicHidden={isToolbarInactiveMicHidden(toolbarCompactMode())}
            showMicControl={isToolbarControlVisible('mic')}
            onDictationVisibilityChange={(available) => {
              micAvailable = available;
              toolbarFitter.schedule({ contentChanged: true });
            }}
            onDictationActivationChange={setDictationRequested}
            toolbarRef={(el) => {
              toolbarRef = el;
            }}
            toolbarLeftRef={(el) => {
              toolbarLeftRef = el;
            }}
            toolbarRightRef={(el) => {
              toolbarRightRef = el;
            }}
            compactTight={toolbarCompactMode() === 'tight'}
            showLeftPopupState={showAgentPicker() || showVariantPicker()}
            showPermissionControl={true}
            permissionMode={activePermissionMode()}
            autoPermissionActivity={autoPermissionActivity()}
            autoApproveJudgeModel={autoApproveJudgeModel()}
            showPermissionPicker={showPermissionModePicker()}
            agents={state.agents}
            selectedAgent={composerSelectedAgent()}
            selectedAgentLabel={selectedAgentLabel() ?? ''}
            agentCompacted={isToolbarControlCompacted(toolbarCompactMode(), 'agent')}
            agentFocusIndex={agentFocusIndex()}
            showAgentPicker={showAgentPicker()}
            showAgentControl={isToolbarControlVisible('agent')}
            currentModel={currentModel()}
            providers={state.providers}
            modelCanEllipsize={canToolbarModelEllipsize(toolbarCompactMode())}
            providerIconHidden={isToolbarProviderIconHidden(toolbarCompactMode())}
            queueOnly={queueOnlySelection()}
            showModelPicker={showModelPicker()}
            providerLimitBadges={currentProviderLimitBadges()}
            providerLimitTitle={currentProviderLimitTitle()}
            providerLimit={showCurrentProviderLimit() ? currentCompactProviderLimit() : null}
            showProviderLimitPopup={showCurrentProviderLimit() && showProviderLimitPopup()}
            availableVariants={availableVariants()}
            selectedVariant={effectiveVariant() ?? null}
            selectedVariantLabel={selectedVariantLabel() ?? ''}
            showVariantPicker={showVariantPicker()}
            showReasoningControl={isToolbarControlVisible('reasoning')}
            selectionCostWarning={selectionCostWarning()}
            promptCompletionError={
              promptCompletion.error()
                ? `Prompt completion failed (${state.promptCompletionModel}): ${promptCompletion.error()}`
                : ''
            }
            contextUsage={contextUsage()}
            contextBreakdown={contextBreakdown()}
            nestedContextBreakdown={nestedContextBreakdown()}
            showContextControl={!!contextUsage()}
            showContextPopup={showContextPopup()}
            sessionTokens={sessionTokenBreakdown().session}
            sessionCost={sessionCost()}
            subagentTokens={sessionTokenBreakdown().subagents}
            subagentCount={sessionTokenBreakdown().subagentCount}
            sessionModels={sessionModels()}
            promptCache={promptCacheActivity()}
            contextCompactDisabled={isComposerBusy() || isSessionCompacting()}
            showAttachmentsControl={isToolbarControlVisible('attachments')}
            showStopButton={showStopButton()}
            showSendControl={showSendControl()}
            showBusySendControls={showBusySendControls()}
            showBusySendOptions={showBusySendOptions()}
            canSend={canSend()}
            showBusyMenu={showBusyMenu()}
            enterSteers={enterSteers()}
            onSideQuestion={canAskSideQuestion() ? askSideQuestionFromDraft : undefined}
            sideQuestionDisabledReason={sideQuestionSendUnavailableReason() ?? undefined}
          />
        </div>

        <ChatInputMetaToolbar
          {...sharedToolbarHandlers}
          compactTight={toolbarCompactMode() === 'tight'}
          inputFrameRef={inputFrameRef}
          allowRepositoryLink={!composerEditingMessage()}
          showWorkspaceControl={!composerEditingMessage()}
          workspaceFolders={state.editorContext.workspaceFolders ?? []}
          selectedWorkspacePath={selectedWorkspacePath()}
          canSelectWorkspace={canSelectWorkspace()}
          showWorkspacePicker={showWorkspacePicker()}
          workspaceButtonRef={(el) => {
            workspacePickerRef = el;
          }}
          workspacePopoverRef={(el) => {
            workspacePopoverRef = el;
          }}
          onToggleWorkspacePicker={() =>
            void togglePopup('workspace', showWorkspacePicker, setShowWorkspacePicker)
          }
          onSelectWorkspace={(path) => {
            if (!canSelectWorkspace()) return;
            detachBlankSessionForWorkspace(path);
            setManualWorkspaceSelection(true);
            requestWorkspaceSelection(path);
            setShowWorkspacePicker(false);
          }}
          onSelectWorkspaceScope={() => {
            if (!canSelectWorkspace()) return;
            detachBlankSessionForWorkspace(null);
            setManualWorkspaceSelection(false);
            requestWorkspaceSelection(null);
            setShowWorkspacePicker(false);
          }}
          showMcpControl={!composerEditingMessage() && showMcpControl()}
          showMcpPicker={showMcpPicker()}
          enabledMcpCount={enabledMcpCount()}
          availableMcpCount={availableMcpNames().length}
          activeLspNames={composerEditingMessage() ? [] : activeLspNames()}
          schedulesSummary={composerEditingMessage() ? null : state.schedulesSummary}
          activeTurnStartedAt={composerEditingMessage() ? null : activeTurnStartedAt()}
          activeTurnLastActivityAt={loadingLastActivityAt()}
          showLspPicker={showLspPicker()}
          lspButtonRef={(el) => {
            lspPickerRef = el;
          }}
          onToggleLsps={() => void togglePopup('lsp', showLspPicker, setShowLspPicker)}
          lspPicker={
            <LspPicker
              items={state.lspStatus}
              boundaryRef={inputFrameRef}
              onClose={() => setShowLspPicker(false)}
              popoverRef={(el) => (lspPopoverRef = el)}
            />
          }
          mcpButtonRef={(el) => {
            mcpPickerRef = el;
          }}
          onToggleMcps={() => {
            const next = !showMcpPicker();
            closePopups(next ? 'mcp' : undefined);
            setMcpPickerQuery('');
            setShowMcpPicker(next);
          }}
          mcpPicker={
            <McpPicker
              initialQuery={mcpPickerQuery()}
              authDialogRef={(element) => (mcpAuthDialogRef = element)}
              boundaryRef={inputFrameRef}
              sessionId={composerSessionId()}
              onChange={(names) => void applySessionMcps(names, composerSessionId())}
              onClose={() => setShowMcpPicker(false)}
              popoverRef={(el) => (mcpPopoverRef = el)}
            />
          }
          showPermissionControl={!composerEditingMessage()}
          permissionMode={activePermissionMode()}
          autoPermissionActivity={autoPermissionActivity()}
          autoApproveJudgeModel={autoApproveJudgeModel()}
          showPermissionPicker={showPermissionModePicker()}
          agents={state.agents}
          selectedAgent={composerSelectedAgent()}
          selectedAgentLabel={selectedAgentLabel() ?? ''}
          agentFocusIndex={agentFocusIndex()}
          showAgentPicker={showAgentPicker()}
          showAgentControl={isToolbarControlVisible('agent')}
          currentModel={currentModel()}
          providerLimitBadges={composerEditingMessage() ? [] : currentProviderLimitBadges()}
          providerLimitTitle={currentProviderLimitTitle()}
          providerLimit={showCurrentProviderLimit() ? currentCompactProviderLimit() : null}
          showProviderLimitPopup={showCurrentProviderLimit() && showProviderLimitPopup()}
          availableVariants={availableVariants()}
          selectedVariant={effectiveVariant() ?? null}
          selectedVariantLabel={selectedVariantLabel() ?? ''}
          showVariantPicker={showVariantPicker()}
          showReasoningControl={isToolbarControlVisible('reasoning')}
          contextUsage={contextUsage()}
          contextBreakdown={contextBreakdown()}
          nestedContextBreakdown={nestedContextBreakdown()}
          showContextControl={!!contextUsage() && !composerEditingMessage()}
          showContextPopup={showContextPopup()}
          sessionTokens={sessionTokenBreakdown().session}
          sessionCost={sessionCost()}
          subagentTokens={sessionTokenBreakdown().subagents}
          subagentCount={sessionTokenBreakdown().subagentCount}
          sessionModels={sessionModels()}
          promptCache={promptCacheActivity()}
          contextCompactDisabled={isComposerBusy() || isSessionCompacting()}
          showAttachmentsControl={isToolbarControlVisible('attachments')}
          showStopButton={showStopButton()}
          showSendControl={showSendControl()}
          showBusySendControls={showBusySendControls()}
          showBusySendOptions={showBusySendOptions()}
          canSend={canSend()}
          showBusyMenu={showBusyMenu()}
          onSideQuestion={canAskSideQuestion() ? askSideQuestionFromDraft : undefined}
          sideQuestionDisabledReason={sideQuestionSendUnavailableReason() ?? undefined}
        />
      </div>

      <Show when={previewImage()}>
        <ImagePreviewOverlay
          image={previewImage()}
          onClose={() => setPreviewImageId(null)}
          onPrevious={() => stepImagePreview(-1)}
          onNext={() => stepImagePreview(1)}
          showNavigation={previewableImages().length > 1}
          position={previewImageIndex() + 1}
          total={previewableImages().length}
        />
      </Show>
    </div>
  );
}

function getPastedImageFilename(index: number) {
  return `Image ${index}`;
}

/**
 * Removes the exact span the paste inserted, identified by its recorded offset
 * rather than by searching for its text - a composer that already contained the
 * same mention would otherwise lose the wrong copy. Any edit since the paste
 * (the value no longer matches the snapshot) leaves the text untouched.
 */
function withdrawPastedText(
  insertion: RichComposerPasteInsertion,
  setValue: (value: string) => void,
  setCaret: (caret: number) => void
) {
  if (!insertion.text || inputText() !== insertion.value) return;
  if (insertion.value.slice(insertion.start, insertion.end) !== insertion.text) return;
  setValue(insertion.value.slice(0, insertion.start) + insertion.value.slice(insertion.end));
  setCaret(insertion.start);
}

function clickedOutside(target: Node | null, trigger?: HTMLElement, popup?: HTMLElement) {
  if (!target) return true;
  if (trigger?.contains(target)) return false;
  if (popup?.contains(target)) return false;
  return true;
}

function createAttachmentID() {
  if (globalThis.crypto !== undefined && 'randomUUID' in globalThis.crypto) {
    return globalThis.crypto.randomUUID();
  }
  return `img-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
