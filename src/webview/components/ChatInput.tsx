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
import { getAgentConfiguredModel } from '../lib/agent-model-selection';
import { ariaBoolean } from '../lib/aria';
import {
  consumePlanImplementationDraft,
  isPlanImplementationDraftRequestCurrent,
  planImplementationDraftRequest,
} from '../lib/plan-implementation-draft';
import { getBuildAgentName } from '../hooks/routing-state';
import { getPastedTextLanguage } from '../../shared/pasted-text';
import { hostMetadata } from '../host/extensions';
import { isSameWorkspacePath } from '../../shared/workspace-path';
import { requestWorkspaceSelection } from '../lib/workspace-selection';
import { toggleIssuesEnabled } from '../lib/state-attachments';
import { attachmentDraftKey } from '../lib/input-draft-persistence';
import type {
  DroppedFile,
  DatabaseTableReference,
  ExtensionMessage,
  SessionWorkspaceTarget,
} from '../../shared/protocol';
import {
  PROBLEMS_REFERENCE,
  problemReferenceMarker,
  problemReferenceDetails,
} from '../lib/editor-problems';
import {
  state,
  inputText,
  inputTextMutationVersion,
  isFailedDraft,
  currentDraftKey,
  defaultAppState,
  draftSessionId,
  onBeforeDraftSwitch,
  writeOwnedDraft,
  setState,
  setInputText,
  setManualWorkspaceSelection,
  resetPastedImageIndex,
  hasActiveQuestion,
  hasActivePermission,
  requestComposerFocus,
  addNativePdf,
  showModelPicker,
  setShowModelPicker,
  setShowPermissionSettings,
  composerFocusKey,
  addContextFile,
  removeContextFile,
  reorderQueuedMessage,
  setQueuedMessagePaused,
  removeQueuedMessage,
  setQueuedMessageEdit,
  getPermissionModeForSession,
  getModelDisplayName,
  toggleCurrentDocumentEnabled,
  getSessionTreeRootId,
  getOpeningAgentForSession,
  getStoredVariantForModel,
  isSessionCompacting,
  setNativePdfContextFile,
  setClipboardImageContextFile,
  loadingLastActivityAt,
  getReviewerModelNames,
  getMessageLookup,
} from '../lib/state';
import { setError } from '../lib/app-state';
import { setSessionTodo } from '../lib/session-todo';
import { onMessage, postMessage } from '../lib/bridge';
import { readWebviewInstanceContext } from '../lib/state-stored-values';
import { client } from '../lib/client';
import {
  applySessionMcps,
  compactSession,
  refreshProviderLimit,
  updatePermissionModeForSession,
} from '../hooks/useOpenCode';
import {
  editingMessage,
  getMessageEditDraftBackup,
  resetMessageEditState,
  setMessageEditDraftBackup,
  type MessageEditRequest,
} from '../lib/message-edit-state';
import type { RalphSelectedModel } from '../../shared/ralph';
import type { SessionGoal } from '../../shared/session-goal';
import {
  formatAgentInitial,
  formatAgentLabel,
  formatVariantInitial,
  formatVariantLabel,
  isProviderLimitStale,
} from '../lib/format';
import { reserveAttachmentSequence } from '../lib/attachment-order';
import { editPencilIcon } from '../lib/ui-icons';
import { formatContextLineRanges, TERMINAL_SELECTION_MARKER } from '../../shared/context-files';
import { isSafeguardRefusal } from '../../shared/error-classification';
import {
  detachDiscardableActiveBlankSession,
  getComposerWorkspacePath,
  getDiscardableActiveBlankSessionId,
  getNewChatDraftGeneration,
  startNewChatDraft,
} from '../lib/new-chat-draft';
import { hasExpandedDiffOverlay } from '../lib/diff-overlay-state';
import { isResolvedTodoStatus, TodoList } from './TodoList';
import { ChangedFilesList, type ChangedFilesSummary } from './ChangedFilesList';
import { ImagePreviewOverlay } from './ImagePreview';
import { UiIcon } from './UiIcon';
import { AttachmentStrip } from './chat-input/AttachmentStrip';
import type { DictationControls } from './chat-input/DictationButton';
import { createDictationDraft, isInputReachable } from './chat-input/dictation-draft';
import { createDictationPolish } from './chat-input/dictation-polish';
import { DictationPolishRow, DictationRow } from './chat-input/DictationRow';
import {
  ComposerNotice,
  dismissOtherDraftNotice,
  showComposerNotice,
} from './chat-input/ComposerNotice';
import { ImageCompressionMenu } from './chat-input/ImageCompressionMenu';
import { ChatInputMainToolbar, ChatInputMetaToolbar } from './chat-input/ChatInputToolbar';
import type { ToolbarSharedProps } from './chat-input/ChatInputToolbar';
import { dismissComposerOverlays } from './chat-input/composer-overlay-dismiss';
import { RichComposerArea } from './chat-input/RichComposerArea';
import { DropOverlay } from './chat-input/DropOverlay';
import { PendingSteers, QueuedMessages } from './chat-input/QueuedMessages';
import { BackgroundServices } from './chat-input/BackgroundServices';
import { SideQuestionRow } from './chat-input/SideQuestionRow';
import { SessionGoalRow } from './chat-input/SessionGoalRow';
import { ComposerBlockGroup, type ComposerBlock } from './chat-input/ComposerBlockGroup';
import { SessionRewindRow } from './chat-input/SessionRewindRow';
import { formatResetClock, UsageLimitBanner } from './chat-input/UsageLimitBanner';
import { ProviderQuotaWarning } from './chat-input/ProviderQuotaWarning';
import { SafeguardNotice } from './chat-input/SafeguardNotice';
import {
  MAX_NATIVE_PDF_TOTAL_BYTES,
  MAX_NATIVE_PDF_FILENAME_LENGTH,
  NATIVE_PDF_MIME,
  isPdfBytes,
} from '../../shared/native-pdf';
import {
  canToolbarModelEllipsize,
  isToolbarControlCompacted,
  isToolbarControlHidden,
  isToolbarInactiveMicHidden,
  isToolbarProviderIconHidden,
  type ToolbarCompactMode,
  type ToolbarControl,
} from './chat-input/toolbar-compact';
import { createToolbarFitter } from './chat-input/toolbar-fit';
import {
  SKILLS_COMMAND_NAME,
  PROBLEMS_COMMAND_NAME,
  createMentionCompletionSource,
  getAgentBadgeLine,
  getCompletionSelection,
} from './chat-input/completion';
import {
  holdSideQuestionUndo,
  parkedSideQuestionView,
  sideQuestionParkedKey,
  SIDE_QUESTION_IMAGE_HINT,
} from './chat/side-question';
import { readFileAsDataUrl } from './chat-input/drop-paths';
import { logError } from '../lib/log';
import {
  failedSteerQueuedMessageIds,
  sendQueuedAsSteer,
  canSteerQueuedMessage,
  steeringQueuedMessageIds,
} from './chat-input/queued-steer';
import { LspPicker } from './LspPicker';
import { registerFollowupPromptTarget } from '../lib/followup-prompt-target';
import { ChatTextAnnotation } from './chat-input/ChatTextAnnotation';
import { McpPicker } from './McpPicker';
import { ModelPicker } from './ModelPicker';
import { createComposerActivity } from './chat-input/composer-activity';
import { createContextUsage } from './chat-input/context-usage';
import { createQueueDispatch } from './chat-input/queue-dispatch';
import { createComposerModel } from './chat-input/composer-model';
import { createComposerAttachments } from './chat-input/composer-attachments';
import {
  isRemoteExtensionHost,
  setAttachmentDropEffect,
  createComposerDrop,
} from './chat-input/composer-drop';
import {
  composerFiles,
  removeClipboardImageWithCleanup,
  removeNativePdfWithCleanup,
  queuedMessageEdit,
  dispatchingQueuedMessageId,
  failedQueuedMessageIds,
  canEditQueuedMessage,
  activeContextEnabled,
  getSessionTreeIdsForSession,
  requestAbortSession,
  pendingWorkspacePath,
  setPendingWorkspacePath,
  getFileSearchScopeKey,
  clickedOutside,
  createAttachmentID,
} from './chat-input/composer-context';
import { captureEditDraftBackup, normalizeEditFiles } from './chat-input/edit-context';
import { pendingDraftTarget, pendingStop, preparingPrompt } from '../lib/prompt-admission';
import type { PasteTransaction } from './chat-input/composer-paste';
import { createComposerPaste } from './chat-input/composer-paste';
import { createComposerCommands } from './chat-input/composer-commands';
import { createModelSelection } from './chat-input/model-selection';
import { createDraftHistory } from './chat-input/draft-history';
import { createComposerCompletions } from './chat-input/composer-completions';
import { createComposerKeyboard } from './chat-input/composer-keyboard';
import { createComposerSend } from './chat-input/composer-send';
import { createQueuedEdit } from './chat-input/queued-edit';
import { createPromptHistory } from './chat-input/prompt-history';
import { createSendAvailability } from './chat-input/send-availability';
import { createComposerLimits } from './chat-input/composer-limits';
import { createQueuedSteering } from './chat-input/queued-steering';
import { createSendAnimation } from './chat-input/send-animation';
export { sendDroppedContent } from './chat-input/composer-drop';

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

export type QuotaResetSection = { messageId(): string | undefined; render(): JSX.Element };
export function ChatInput(
  props: {
    newSession?: boolean;
    onBeforeSend?: () => void;
    onCommandAccepted?: () => void;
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
  // A chat in another folder takes over the view before its folder is active. Show its agent
  // without selecting it, so a failed switch leaves the previous chat's choice alone.
  const toolbarAgent = () =>
    (!props.newSession && !composerEditingMessage() && state.pendingSessionSelectionId
      ? getOpeningAgentForSession(state.pendingSessionSelectionId)
      : null) ?? composerSelectedAgent();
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
  function getNewSessionWorkspace(): SessionWorkspaceTarget {
    const selectedPath = selectedWorkspacePath();
    const { workspaceFolders = [], workspacePath, workspaceDirectory } = state.editorContext;
    return selectedPath || workspaceFolders.length <= 1
      ? { scope: 'folder', directory: selectedPath ?? workspacePath }
      : { scope: 'workspace', directory: workspaceDirectory ?? workspaceFolders[0]?.path ?? null };
  }

  const previousDraftNonempty = untrack(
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
      showComposerNotice(
        "Couldn't attach the PDF. Check that it opens, its name has 512 characters or fewer, and all PDFs total 20 MiB or less."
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
  const [dictation, setDictation] = createSignal<DictationControls | undefined>(undefined, {
    ownedWrite: true,
  });
  const [dictationMinHeight, setDictationMinHeight] = createSignal(0, { ownedWrite: true });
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
  const pendingImageLoads = new Map<string, { url: string }>();
  const pendingImageAnalyses = new Map<
    string,
    { id: string; url: string; controller: AbortController }
  >();
  const cancelImageAnalyses = () => {
    for (const pending of pendingImageAnalyses.values()) pending.controller.abort();
    pendingImageAnalyses.clear();
  };
  onCleanup(cancelImageAnalyses);
  const draftOwner = () =>
    JSON.stringify([
      composerSessionId(),
      state.draftScope,
      getFileSearchScopeKey(),
      getNewChatDraftGeneration(),
      composerEditingMessage()?.messageId,
    ]);
  const compressionOwner = createMemo(draftOwner);
  createEffect(compressionOwner, dismissOtherDraftNotice);

  let dictationStart = { text: '', caret: 0 };
  const dictationPolish = createDictationPolish({
    text: inputText,
    owner: () => `${draftOwner()}:${queuedMessageEdit()?.id ?? ''}`,
    version: inputTextMutationVersion,
    blocked: () => composerDisposed || promptComposing() || sendAnimationActive(),
    markers: () => inlineChips().flatMap((chip) => chip.textMarker ?? []),
    request: (input, signal) => {
      const { providerID, modelID } = currentModel();
      return client.varro.polishDictation(
        { ...input, chatModel: providerID && modelID ? { providerID, modelID } : null },
        {
          signal,
          directory: selectedWorkspacePath() ?? state.editorContext?.workspacePath ?? undefined,
        }
      );
    },
    replace: (text, caret) => {
      // One undo must bring back the dictated words.
      composerHistory.breakCoalescing();
      writeDictatedText(text, caret);
    },
    onEnd: () => setDictationMinHeight(0),
  });

  function writeDictatedText(text: string, caret: number) {
    setInputText(text);
    setCaretPosition(caret);
    setComposerSelectionCollapsed(true);
    setHistoryIndex(null);
    setHistoryDraft('');
  }

  function updateDictation(controls: DictationControls | undefined) {
    if (controls) {
      dictationPolish.cancel();
      // The recording row can be shorter than the attachments it replaces. Hold the
      // height so that the chat above does not move when they swap.
      setDictationMinHeight(
        hasAttachmentStripItems() ? (inputFrameRef?.getBoundingClientRect().height ?? 0) : 0
      );
    } else if (dictationPolish.active()) dictationPolish.recordingEnded();
    else setDictationMinHeight(0);
    setDictation(controls);
  }

  function polishDictation(controls: DictationControls) {
    dictationPolish.begin(
      controls.streams ? dictationStart : { text: inputText(), caret: caretPosition() },
      controls.streams
    );
    controls.finish();
  }

  function canStartDictation() {
    return (
      isInputReachable(richEditorRef) &&
      // Beside the chat, a side question takes the shortcut while it has focus.
      !document.activeElement?.closest('.side-question-dialog')
    );
  }

  function beginDictation() {
    const owner = draftOwner();
    const queuedId = queuedMessageEdit()?.id;
    const text = inputText();
    const caret = Math.min(caretPosition(), text.length);
    dictationStart = { text, caret };
    return createDictationDraft({
      text,
      caret,
      version: inputTextMutationVersion,
      isCurrent: () =>
        !composerDisposed &&
        owner === draftOwner() &&
        queuedId === queuedMessageEdit()?.id &&
        !promptComposing() &&
        !sendAnimationActive(),
      write: writeDictatedText,
    });
  }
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
  onCleanup(() => {
    composerDisposed = true;
    invalidatePendingPdfAttachments();
    pendingPasteTransactions.length = 0;
    pasteTransactionsByEvent.clear();
    pendingImageStores.clear();
    pendingImageLoads.clear();
    cancelPendingTableAttachments();
    clipboard.resetPendingBytes();
  });
  const [completionIndex, setCompletionIndex] = createSignal(0);
  const [fileSearchResults, setFileSearchResults] = createSignal<DroppedFile[]>([]);
  const [tableSearchResults, setTableSearchResults] = createSignal<DatabaseTableReference[]>([]);
  const [suppressCompletion, setSuppressCompletion] = createSignal(false);
  const [toolbarCompactMode, setToolbarCompactMode] = createSignal<ToolbarCompactMode>('full');
  let micAvailable = false;
  const toolbarFitter = createToolbarFitter({
    getToolbar: () => toolbarRef,
    getLeftGroup: () => toolbarLeftRef,
    getRightGroup: () => toolbarRightRef,
    isMicAvailable: () => micAvailable,
    setMode: setToolbarCompactMode,
  });

  const animation = createSendAnimation({
    get richEditorRef() {
      return richEditorRef;
    },
    get inputFrameRef() {
      return inputFrameRef;
    },
    composerSessionId,
  });
  const { sendComposerMinHeight, sendAnimationActive } = animation;

  const history = createDraftHistory({
    get richEditorRef() {
      return richEditorRef;
    },
    composerSessionId,
    setHistoryIndex,
    setHistoryDraft,
    caretPosition,
    setCaretPosition,
    setCompletionIndex,
    setSuppressCompletion,
  });
  const {
    pastedFileChipText,
    pendingPasteInsertion,
    attachPlanText,
    captureComposerSnapshot,
    attachChatAnnotation,
    attachFollowup,
    composerHistory,
    applyComposerHistoryAction,
  } = history;
  onCleanup(
    registerFollowupPromptTarget(({ sessionId, action, inline }) => {
      if (props.newSession || composerSessionId() !== sessionId || composerEditingMessage())
        return false;
      attachFollowup(action, inline);
      return true;
    })
  );

  const currentModel = createComposerModel({ editSelectedModel, composerEditingMessage });

  const attachments = createComposerAttachments({
    get richEditorRef() {
      return richEditorRef;
    },
    get composerDisposed() {
      return composerDisposed;
    },
    workspaceSendPending,
    composerSessionId,
    composerEditingMessage,
    setCaretPosition,
    pendingImageStores,
    pendingImageLoads,
    pendingImageAnalyses,
    cancelImageAnalyses,
    compressionOwner,
    pastedFileChipText,
  });
  const {
    imageAnalyses,
    originalImages,
    compressionMenu,
    compressionBusy,
    compressionError,
    rememberSessionReference,
    explicitProblemAttachment,
    inlineChips,
    visibleTerminalSelection,
    visibleDiagnostics,
    canCompressImage,
    imageCompressionHint,
    openImageCompression,
    closeImageCompression,
    imageError,
    canPreviewImage,
    replaceCompressedImage,
    applyImageCompression,
    visibleFiles,
    visibleClipboardImages,
    visibleNativePdfs,
    setPreviewImageId,
    previewableImages,
    previewImageIndex,
    previewImage,
    stepImagePreview,
    activeContext,
    activeContextTitle,
    canPinActiveContext,
    pinActiveContext,
    hasAttachmentStripItems,
    composerIssueCount,
    composerExtensionContexts,
    composerProblemDetails,
    isChipExpandable,
    expandChip,
  } = attachments;

  /** Attachments that the next message includes, without the ones switched off. */
  const includedAttachmentCount = () =>
    (activeContextEnabled(composerSessionId())
      ? (composerExtensionContexts()?.length ?? 0) + (activeContext() ? 1 : 0)
      : 0) +
    (composerIssueCount() > 0 && state.issuesEnabled !== false ? 1 : 0) +
    (visibleTerminalSelection() && !inputText().includes(TERMINAL_SELECTION_MARKER) ? 1 : 0) +
    (state.autoAttachProblems && visibleDiagnostics() && !visibleDiagnostics()!.inline ? 1 : 0) +
    visibleFiles().length +
    visibleClipboardImages().length +
    visibleNativePdfs().length;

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

  const busy = createComposerActivity({ props, composerSessionId });
  const {
    composerBackgroundServices,
    composerBackgroundServiceDirectory,
    composerBackgroundServiceRows,
    isComposerBusy,
    workingSubagentIds,
    workingSubagentTitles,
    showSubagentWaitingStatus,
    isComposerDisplayBusy,
  } = busy;

  const commands = createComposerCommands({
    props,
    getNewSessionWorkspace,
    isPastedPath: history.isPastedPath,
    ownsQueuedMessage,
    setShowBusyMenu,
    setShowMcpPicker,
    setMcpPickerQuery,
    setWorkspaceSendPending,
    composerSessionId,
    invalidatePendingPdfAttachments,
    composerEditingMessage,
    closePopups,
    setHistoryIndex,
    setHistoryDraft,
    pendingPasteTransactions,
    pendingTableCount,
    pendingProblems,
    setCompletionIndex,
    setComposerValue,
    get richEditorRef() {
      return richEditorRef;
    },
  });
  const { sideQuestionSendUnavailableReason, askSideQuestionFromDraft, runSlashCommand } = commands;

  const completions = createComposerCompletions({
    attachments,
    commands,
    isPastedPath: history.isPastedPath,
    get richEditorRef() {
      return richEditorRef;
    },
    composerSessionId,
    isFocused,
    caretPosition,
    setCaretPosition,
    pendingTableAttachments,
    setPendingTableCount,
    pendingProblems,
    setPendingProblems,
    get problemsRequest() {
      return problemsRequest;
    },
    set problemsRequest(value) {
      problemsRequest = value;
    },
    completionIndex,
    setCompletionIndex,
    setFileSearchResults,
    setTableSearchResults,
    suppressCompletion,
    setSuppressCompletion,
    mentionCompletionSource,
    skillCommands,
  });
  const {
    recognizedSlashCommandNames,
    commandArgumentHint,
    activeCompletion,
    problemsPickerScope,
    composerCompletions,
    completionHeader,
    completionEmptyMessage,
    showCompletionMenu,
    showMentionCompletionMenu,
    applySlashCompletionValue,
    requestTableAttachment,
    attachPickedProblems,
    attachProblemsFromEditor,
    applyCompletionValue,
  } = completions;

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

  const { dispatchQueuedMessage, observeQueuedSessionStatus, dispatchAfterAuthoritativeIdle } =
    createQueueDispatch({ ownsQueuedMessage });
  onCleanup(completions.cancelFileSearch);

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

  const {
    applyComposerEditState,
    cancelQueuedMessageEdit,
    editQueuedMessage,
    leaveQueuedMessageEdit,
  } = createQueuedEdit({
    ownsQueuedMessage,
    composerSessionId,
    invalidatePendingPdfAttachments,
    get restoreQueuedEditCurrentDocument() {
      return restoreQueuedEditCurrentDocument;
    },
    set restoreQueuedEditCurrentDocument(value) {
      restoreQueuedEditCurrentDocument = value;
    },
    setHistoryIndex,
    setHistoryDraft,
    setCompletionIndex,
    setSuppressCompletion,
    setComposerValue,
  });

  const navigation = createPromptHistory({
    completion: completions,
    workspaceSendPending,
    composerSessionId,
    composerEditingMessage,
    selectedWorkspacePath,
    anyComposerPopupOpen,
    isFocused,
    promptComposing,
    composerSelectionCollapsed,
    historyIndex,
    setHistoryIndex,
    historyDraft,
    setHistoryDraft,
    loadingOlderMessageHistory,
    setLoadingOlderMessageHistory,
    caretPosition,
    sendAnimationActive,
    setComposerValue,
  });
  const { promptCompletion } = navigation;

  const { isInternalDrag, handleDropEvent } = createComposerDrop({
    setIsDraggingOver,
    attachNativePdfFiles,
  });

  const clipboard = createComposerPaste({
    get composerDisposed() {
      return composerDisposed;
    },
    composerSessionId,
    attachNativePdfFiles,
    caretPosition,
    setCaretPosition,
    pendingPasteTransactions,
    pasteTransactionsByEvent,
    currentPromptCanHandleImages: () => currentPromptCanHandleImages(),
    history,
  });
  const { handlePaste, handlePasteInsertion } = clipboard;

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
        if ((msg.draftKey ?? null) !== attachmentDraftKey(currentDraftKey())) return;
        const rejected = msg.payload.filter((pdf) => !addNativePdf(pdf));
        if (rejected.length > 0) {
          showComposerNotice("Couldn't attach the PDF. All PDFs in a prompt can total 20 MiB.");
        }
        return;
      }
      if (msg.type === 'images/stored' || msg.type === 'pdfs/stored') {
        const { id, contextFile } = msg.payload;
        const image = msg.type === 'images/stored';
        const storedUrl = image ? pendingImageStores.get(id) : undefined;
        if (image) pendingImageStores.delete(id);
        let applied = false;
        if ((msg.draftKey ?? null) === attachmentDraftKey(currentDraftKey())) {
          const current = state.clipboardImages.find((item) => item.id === id);
          applied = image
            ? (storedUrl === undefined || current?.url === storedUrl) &&
              setClipboardImageContextFile(id, contextFile)
            : setNativePdfContextFile(id, contextFile);
        } else {
          const tray = defaultAppState.parkedDraft(msg.draftKey ?? null);
          const items = image ? tray?.clipboardImages : tray?.nativePdfs;
          const index = items?.findIndex((item) => item.id === id) ?? -1;
          const item = items?.[index];
          if (items && item && (storedUrl === undefined || storedUrl === item.url)) {
            items[index] = { ...item, contextFile: { ...contextFile, type: 'file' } };
            applied = true;
          }
        }
        if (!applied) {
          postMessage({
            type: 'images/release',
            payload: { paths: [contextFile.path], deferred: false },
          });
        }
        if (image) setImageStoreRevision((revision) => revision + 1);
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
        else showComposerNotice(msg.payload.error);
        return;
      }
      if (msg.type !== 'files/search-results') return;
      completions.receiveFileSearchResults(msg.payload);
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

  createEffect(
    () => [composerSessionId(), state.draftScope, state.editorContext.workspacePath],
    () => {
      pastedFileChipText.clear();
      history.setPastedPath(undefined);
      setHistoryIndex(null);
      setHistoryDraft('');
      setCompletionIndex(0);
      composerHistory.reset(untrack(captureComposerSnapshot));
    }
  );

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
      if (history.applyingComposerHistory) return;
      if (!snapshot.pastedPath) history.setPastedPath(undefined);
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

    const focus = () => {
      // An open side question covers this composer and answers the request itself.
      if (richEditorRef && !richEditorRef.closest('.chat-main-column-shell[inert]')) {
        richEditorRef.focus();
        setCaretPosition(inputText().length);
        setIsFocused(true);
      }
    };
    // A newly opened editor can receive focus-input while its first layout is still hidden.
    const html = document.documentElement;
    const pending = () => html.classList.contains('varro-editor-layout-pending');
    if (!pending()) return queueMicrotask(focus);
    const observer = new MutationObserver(() => {
      if (pending()) return;
      observer.disconnect();
      if (document.hasFocus() && document.activeElement === document.body) focus();
    });
    observer.observe(html, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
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
      invalidatePendingPdfAttachments();
      clearPendingTableAttachments();
      if (queuedMessageEdit()?.sessionId === composerSessionId()) leaveQueuedMessageEdit();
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

  const availability = createSendAvailability({
    attachments,
    currentModel,
    busy,
    commands,
    props,
    setShowBusyMenu,
    workspaceSendPending,
    composerSessionId,
    composerEditingMessage,
    composerHasActiveQuestion,
    composerHasActivePermission,
    canSelectWorkspace,
    initialDraftNonempty: previousDraftNonempty,
    pendingImageStores,
    imageStoreRevision,
    pendingTableCount,
    pendingProblems,
  });
  const {
    currentModelSupportsPdf,
    currentPromptCanHandleImages,
    hasPendingApproval,
    isSideQuestionDraft,
    canAskSideQuestion,
    canSend,
    isDisplayBusyWithoutInterruption,
    showBusySendControls,
    showBusySendOptions,
    clipboardImagesNeedVision,
  } = availability;

  const usage = createContextUsage({
    currentModel,
    busy,
    props,
    showContextPopup,
    setShowContextPopup,
    composerSessionId,
    togglePopup,
  });
  const {
    messagesBySession,
    activeTurnStartedAt,
    contextUsage,
    contextBreakdown,
    nestedContextBreakdown,
    sessionTokenBreakdown,
    sessionCost,
    promptCacheActivity,
    toggleContextPopup,
    sessionModels,
    openSessionUsageReport,
  } = usage;

  const quota = createComposerLimits({
    currentModel,
    usage,
    showProviderLimitPopup,
    setShowProviderLimitPopup,
    composerSessionId,
    composerEditingMessage,
    composerSelectedAgent,
    composerHasActiveQuestion,
    composerHasActivePermission,
    isComposerBusy,
  });
  const {
    currentProviderLimit,
    currentCompactProviderLimit,
    currentProviderLimitBadges,
    showCurrentProviderLimit,
    currentProviderLimitTitle,
    availableMcpNames,
    enabledMcpCount,
    showMcpControl,
    activeLspNames,
    visibleUsageLimit,
    activeUsageLimitPresentation,
    activeUsageLimitAction,
    activeUsageLimitModelLabel,
    stoppedQuota,
    activeUsageLimitResetAt,
    scheduledContinuation,
    quotaResetTurn,
  } = quota;

  /** The refusal that ended this chat's last turn, until the chat goes on. */
  const safeguardRefusal = createMemo(() => {
    if (props.newSession || isComposerBusy()) return null;
    const info = usage.currentSessionMessageEntries().at(-1)?.info;
    return info?.role === 'assistant' && isSafeguardRefusal(info.error) ? info.error : null;
  });

  createEffect(showMcpControl, (available) => {
    if (!available) setShowMcpPicker(false);
  });

  const routing = createModelSelection({
    currentModel,
    quota,
    setEditSelectedModel,
    setEditSelectedAgent,
    get pickedEditAgent() {
      return pickedEditAgent;
    },
    set pickedEditAgent(value) {
      pickedEditAgent = value;
    },
    composerSessionId,
    composerEditingMessage,
    composerSelectedAgent,
    closePopups,
    isComposerBusy,
    messagesBySession,
  });
  const {
    availableVariants,
    effectiveVariant,
    selectionCostWarning,
    queueOnlySelection,
    selectComposerAgent,
    handleSelectedModelChange,
    handleUsageLimitContinue,
  } = routing;

  const send = createComposerSend({
    animation,
    currentModel,
    attachments,
    commands,
    availability,
    routing,
    props,
    setShowBusyMenu,
    get pickedEditAgent() {
      return pickedEditAgent;
    },
    set pickedEditAgent(value) {
      pickedEditAgent = value;
    },
    setWorkspaceSendPending,
    composerSessionId,
    invalidatePendingPdfAttachments,
    composerEditingMessage,
    composerSelectedAgent,
    submittingEdit,
    setSubmittingEdit,
    editReconciliationPending,
    getNewSessionWorkspace,
    setHistoryIndex,
    setHistoryDraft,
    pendingTableCount,
    pendingProblems,
    setCompletionIndex,
    isComposerBusy,
    problemsPickerScope,
  });
  const { sendFromUi, sendWithBusyDefault, shouldSteerFromComposer, handleStopAndSend } = send;

  const { handleKeydown, handlePopupEscape } = createComposerKeyboard({
    completion: completions,
    send,
    navigation,
    availability,
    get mcpAuthDialogRef() {
      return mcpAuthDialogRef;
    },
    showAgentPicker,
    setShowAgentPicker,
    setShowWorkspacePicker,
    agentFocusIndex,
    setAgentFocusIndex,
    composerEditingMessage,
    closePopups,
    anyComposerPopupOpen,
    isFocused,
    setCompletionIndex,
    suppressCompletion,
    setSuppressCompletion,
    applyComposerHistoryAction,
    setComposerValue,
    cancelMessageEdit,
    selectComposerAgent,
  });

  const enterSteers = createMemo(() => shouldSteerFromComposer() && !queueOnlySelection());

  const toolbarFitDependencies = createMemo(() => ({
    agents: state.agents.length,
    selectedAgent: toolbarAgent(),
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
    failedDraft: isFailedDraft(),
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

  const { queuedForSession, pendingSteersForSession, canResumeSteering, resumePendingSteering } =
    createQueuedSteering({
      usage,
      ownsQueuedMessage,
      composerSessionId,
      isComposerBusy,
      hasPendingApproval,
    });

  const selectedAgentLabel = () => {
    const name = toolbarAgent();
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
  const stopping = () => !props.newSession && !!pendingStop(composerSessionId());
  const busyOrSending = () =>
    stopping() ||
    isDisplayBusyWithoutInterruption() ||
    (props.newSession ? pendingDraftTarget() !== undefined : preparingPrompt(composerSessionId()));
  // Send replaces Stop while typing a follow-up. A failed prompt that returned to the composer is
  // not a follow-up, so a turn that is still running keeps its Stop button.
  const showStopButton = createMemo(
    () =>
      busyOrSending() &&
      isToolbarControlVisible('stop') &&
      (!canSend() || (isFailedDraft() && showBusySendOptions())) &&
      !isSideQuestionDraft()
  );
  const showSendControl = createMemo(
    () =>
      isToolbarControlVisible('send') && (!busyOrSending() || canSend() || isSideQuestionDraft())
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
        services={composerBackgroundServiceRows()}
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
  /** Deleting a session's last saved prompt also removes the ToDo mark that saving it set. */
  async function deleteQueuedMessage(id: string) {
    const message = state.queuedMessages.find((item) => item.id === id);
    if (!message || !ownsQueuedMessage(message)) return;
    const { sessionId, paused } = message;
    // Other views can hold saved prompts for the same session.
    const wasLastSaved =
      paused &&
      !state.queuedMessages.some(
        (item) => item.id !== id && item.sessionId === sessionId && item.paused
      );
    removeQueuedMessage(id);
    if (!wasLastSaved) return;
    try {
      await setSessionTodo(sessionId, false);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      setError(`Prompt deleted, but the ToDo mark could not be removed: ${reason}`);
    }
  }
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
        onRemove={(id) => void deleteQueuedMessage(id)}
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
  const parkedSideQuestion = createMemo(() =>
    showComposerSessionRows() ? (parkedSideQuestionView()?.thread ?? null) : null
  );
  const sideQuestionStatus = () => {
    const thread = parkedSideQuestion();
    if (!thread || thread.undoSeconds() !== null) return null;
    if (thread.pending()) return 'running';
    const unseen = thread.unseen();
    return unseen === 'answer' ? 'ready' : unseen === 'error' ? 'failed' : null;
  };
  const composerBlocks: ComposerBlock[] = [
    {
      kind: 'side',
      count: () => (parkedSideQuestion() ? 1 : null),
      // Only a closed side question counts anything: the seconds left to restore it.
      countLabel: () => {
        const seconds = parkedSideQuestion()?.undoSeconds() ?? null;
        return seconds === null ? null : `${seconds}s`;
      },
      status: sideQuestionStatus,
      tabLabel: () => {
        const status = sideQuestionStatus();
        const detail =
          (parkedSideQuestion()?.undoSeconds() ?? null) !== null
            ? 'closed'
            : status === 'ready'
              ? 'answer ready'
              : status;
        return detail ? `Side question, ${detail}` : 'Side question';
      },
      selectKey: sideQuestionParkedKey,
      tabRef: holdSideQuestionUndo,
      render: () => (
        <Show when={parkedSideQuestion()}>
          <SideQuestionRow />
        </Show>
      ),
    },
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
        const rows = composerBackgroundServiceRows();
        const services =
          !showComposerSessionRows() || rows === undefined
            ? 0
            : (rows?.length ?? composerBackgroundServices());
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
      message={visibleUsageLimit()!.message}
      actionMessage={visibleUsageLimit()!.action?.message.trim()}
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
      {/* An edited message can be scrolled up to the header. */}
      <ComposerNotice atTop={!!composerEditingMessage()} />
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

      <Show when={!hasExpandedDiffOverlay() && !composerEditingMessage() && safeguardRefusal()}>
        {(error) => (
          <SafeguardNotice
            message={error().data?.message ?? ''}
            onNewChat={() => startNewChatDraft()}
          />
        )}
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
          data-dictation-requested={dictation() || dictationPolish.phase() ? 'true' : undefined}
          style={{
            'min-height':
              sendComposerMinHeight() || dictationMinHeight()
                ? `${sendComposerMinHeight() || dictationMinHeight()}px`
                : undefined,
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

          <Show when={!dictationPolish.phase() && dictation()} keyed>
            {(controls) => (
              <DictationRow
                controls={controls}
                attachmentCount={includedAttachmentCount()}
                onPolish={() => polishDictation(controls)}
              />
            )}
          </Show>
          <Show when={dictationPolish.phase()}>
            {(phase) => <DictationPolishRow phase={phase()} onCancel={dictationPolish.cancel} />}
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
                : dictation()
                  ? dictation()!.streams
                    ? 'Your words will appear here'
                    : 'Speak, then click Done to insert your text'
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
            onPaste={(event) => {
              if (!dictationPolish.claimPaste(event)) handlePaste(event);
            }}
            onPasteInsertion={(event, insertion) => {
              if (dictationPolish.claimPaste(event)) return undefined;
              if (insertion && !insertion.value.slice(0, insertion.start).trim()) {
                const path = insertion.text.trimStart().match(/^\/[^\s/]+\/\S*/)?.[0];
                if (path) history.setPastedPath(path);
              }
              return handlePasteInsertion(event, insertion);
            }}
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
            beginDictation={beginDictation}
            canStartDictation={canStartDictation}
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
            onDictationActivationChange={updateDictation}
            onDictationFailure={dictationPolish.cancel}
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
            selectedAgent={toolbarAgent()}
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
            stopping={stopping()}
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
          selectedAgent={toolbarAgent()}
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
          contextSessionId={composerSessionId()}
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
          stopping={stopping()}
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
