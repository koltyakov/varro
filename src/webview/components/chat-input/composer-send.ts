import type { Accessor, Setter } from 'solid-js';
import { createEffect, createMemo, onCleanup } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { captureExtensionContexts } from '../../host/extensions';
import type { ExtensionContext } from '../../../shared/extension-context';
import { cloneExtensionContexts } from '../../../shared/extension-context';
import { cloneDatabaseContext } from '../../../shared/database-context';
import { traceQueue } from '../../lib/queue-trace';
import type { SessionWorkspaceTarget } from '../../../shared/protocol';
import {
  state,
  inputText,
  readLatestDraftText,
  currentDraftKey,
  defaultAppState,
  draftSessionId,
  clearDraftForSend,
  writeOwnedDraft,
  inputTextMutationVersion,
  setState,
  setInputText,
  resetPastedImageIndex,
  setSelectedAgent,
  setSelectedModel,
  clearClipboardImages,
  clearNativePdfs,
  clearContextFiles,
  enqueueMessage,
  replaceQueuedMessage,
  removeQueuedMessage,
  setQueuedMessageEdit,
  requestMessageListScrollToBottom,
  getSelectedModelForSession,
  setErrorRetry,
} from '../../lib/state';
import { postMessage } from '../../lib/bridge';
import { sendMessage, abortSession, editMessage } from '../../hooks/useOpenCode';
import {
  getMessageEditDraftBackup,
  resetMessageEditState,
  setMessageEditDraftBackup,
  startEditingMessage,
  type MessageEditRequest,
} from '../../lib/message-edit-state';
import {
  modelSupportsPdf,
  modelSupportsTools,
  modelSupportsVision,
} from '../../lib/model-capabilities';
import { isSamePath } from '../../lib/path-display';
import {
  getSelectionRangesFromEditorContext,
  mergeContextFile,
} from '../../../shared/context-files';
import { setError } from '../../lib/app-state';
import { beginFirstSend, firstSendPending } from '../../lib/new-chat-draft';
import { collapseExpandedDiffOverlays } from '../../lib/diff-overlay-state';
import { showSessionActionFeedback } from '../chat/SessionActionFeedback';
import { dismissComposerNotice, showComposerNotice } from './ComposerNotice';
import { getLeadingSlashCommand } from './completion';
import { getSideQuestionText } from '../../../shared/side-question';
import { logError } from '../../lib/log';
import { promptWasAdmitted, resendMessageId } from '../../lib/admitted-prompt';
import { readInputDraft } from '../../lib/input-draft-persistence';
import { keepSendingDraft } from '../../lib/sending-drafts';
import { setSessionTodo } from '../../lib/session-todo';
import {
  describeDraft,
  detachUnconfirmedSend,
  findUnconfirmedSend,
  forgetClearedDraft,
  forgetUnconfirmedSend,
  settleUnconfirmedSend,
  trackUnconfirmedSend,
  type UnconfirmedSend,
} from '../../lib/unconfirmed-send';
import type { createComposerModel } from './composer-model';
import type { createComposerAttachments } from './composer-attachments';
import {
  composerSelection,
  composerActiveFile,
  queuedMessageEdit,
  activeContextEnabled,
  clearUsageLimitsForSessionTree,
  isAbortSlashCommand,
  createAttachmentID,
} from './composer-context';
import { captureEditDraftBackup } from './edit-context';
import {
  createInterruptedSendRecovery,
  hasComposerAttachments,
  snapshotComposerAttachments,
} from './interrupted-sends';
import type { createComposerCommands } from './composer-commands';
import type { createModelSelection } from './model-selection';
import { postSessionModelSelection } from './model-selection';
import type { createSendAvailability } from './send-availability';
import type { createSendAnimation } from './send-animation';

interface SendOptions {
  animation: ReturnType<typeof createSendAnimation>;
  currentModel: ReturnType<typeof createComposerModel>;
  attachments: Pick<
    ReturnType<typeof createComposerAttachments>,
    | 'setSendingInlineAttachments'
    | 'hideSubmittedAttachments'
    | 'imageError'
    | 'composerExtensionContexts'
  >;
  commands: Pick<
    ReturnType<typeof createComposerCommands>,
    'isPauseSlashCommand' | 'needsConversation' | 'requestSideQuestion' | 'runSlashCommand'
  >;
  availability: Pick<
    ReturnType<typeof createSendAvailability>,
    | 'canDelegateCurrentImages'
    | 'hasSendableClipboardImages'
    | 'getSendableInputText'
    | 'hasPendingApproval'
    | 'isSideQuestionDraft'
    | 'getSendBlockedReason'
    | 'reportBlockedSend'
  >;
  routing: Pick<ReturnType<typeof createModelSelection>, 'effectiveVariant' | 'queueOnlySelection'>;
  props: { newSession?: boolean; onBeforeSend?: () => void };
  setShowBusyMenu: Setter<boolean>;
  pickedEditAgent: { messageId: string; originalAgent: string | null; agent: string } | null;
  setWorkspaceSendPending: Setter<boolean>;
  composerSessionId: () => string | null;
  invalidatePendingPdfAttachments: () => void;
  composerEditingMessage: () => MessageEditRequest | null;
  composerSelectedAgent: () => string | null;
  submittingEdit: Accessor<MessageEditRequest | null>;
  setSubmittingEdit: Setter<MessageEditRequest | null>;
  editReconciliationPending: () => boolean;
  getNewSessionWorkspace: () => SessionWorkspaceTarget;
  setHistoryIndex: Setter<number | null>;
  setHistoryDraft: Setter<string>;
  pendingTableCount: Accessor<number>;
  pendingProblems: Accessor<boolean>;
  setCompletionIndex: Setter<number>;
  isComposerBusy: Accessor<boolean>;
  problemsPickerScope: Accessor<string | null>;
}
// A list send unmounts its composer. Retry must use the live chat's model,
// attachments and session instead of running the list's new-chat action again.
let sendFromChat: (() => Promise<void>) | undefined;

export function createComposerSend(options: SendOptions) {
  const {
    props,
    setShowBusyMenu,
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
  } = options;
  const {
    animateSubmittedContent,
    holdComposerHeightUntilMessageAppend,
    releaseHeldComposerHeight,
  } = options.animation;
  const { currentModel } = options;
  const {
    setSendingInlineAttachments,
    hideSubmittedAttachments,
    imageError,
    composerExtensionContexts,
  } = options.attachments;
  const { isPauseSlashCommand, needsConversation, requestSideQuestion, runSlashCommand } =
    options.commands;
  const {
    canDelegateCurrentImages,
    hasSendableClipboardImages,
    getSendableInputText,
    hasPendingApproval,
    isSideQuestionDraft,
    getSendBlockedReason,
    reportBlockedSend,
  } = options.availability;
  const { effectiveVariant, queueOnlySelection } = options.routing;

  if (!props.newSession) {
    sendFromChat = handleSend;
    onCleanup(() => {
      if (sendFromChat === handleSend) sendFromChat = undefined;
    });
  }

  createEffect(
    () => (inputText() ? null : currentDraftKey()),
    (clearedDraftKey) => {
      if (clearedDraftKey) forgetClearedDraft(clearedDraftKey);
      else detachUnconfirmedSend(currentDraftKey());
    }
  );
  // Sent attachments can stay in the tray for a moment, so only react when new ones appear.
  const hasAttachments = createMemo(hasComposerAttachments);
  createEffect(hasAttachments, (attached) => {
    if (attached) detachUnconfirmedSend(currentDraftKey());
  });
  createInterruptedSendRecovery(() => !!composerEditingMessage());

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

  /** Checks for the original message before sending a draft again, and reports each request. */
  function captureConfirmation(
    resend: UnconfirmedSend | undefined,
    sessionId: string | null,
    editedMessageId: string | undefined,
    onUnconfirmed: (send: UnconfirmedSend) => () => void
  ) {
    // An edit deletes the edited message and everything after it.
    const edited = state.messages.findIndex((entry) => entry.info.id === editedMessageId);
    const kept = edited < 0 ? state.messages : state.messages.slice(0, edited);
    const earlierMessageId =
      resend?.earlierMessageId ??
      kept.findLast(
        (entry) => entry.info.role === 'assistant' && entry.info.sessionID === sessionId
      )?.info.id;
    const confirmation: Pick<
      NonNullable<Parameters<typeof sendMessage>[1]>,
      'messageId' | 'wasAdmitted' | 'onUnconfirmed'
    > = { onUnconfirmed: (prompt) => onUnconfirmed({ ...prompt, earlierMessageId }) };
    if (resend) {
      confirmation.messageId = resendMessageId(resend.messageId);
      confirmation.wasAdmitted = () =>
        promptWasAdmitted(resend.sessionId, resend.messageId, resend.earlierMessageId);
    }
    return confirmation;
  }

  function sendFromUi(mode?: 'queue' | 'queue-paused' | 'steer') {
    void handleSend(mode).catch((err) => logError('Failed to send message', err));
  }

  /** Enter and the send button default to queue for edits. Cmd/Ctrl+Enter inverts the default. */
  function sendWithBusyDefault(invert = false) {
    // An unsteered busy send queues; handleSend also queues steers for a queue-only selection.
    sendFromUi(shouldSteerFromComposer(invert) ? 'steer' : undefined);
  }

  function shouldSteerFromComposer(invert = false) {
    const steerByDefault = state.busySendMode === 'steer' && !queuedMessageEdit();
    return (
      steerByDefault !== invert &&
      isComposerBusy() &&
      !isSideQuestionDraft() &&
      !hasPendingApproval() &&
      !composerEditingMessage()
    );
  }

  /** The prompt is already saved, so a failure here only reports the missing mark. */
  async function markSavedSessionTodo(sessionId: string) {
    try {
      // Marking again renews the time, so a prompt sent just before this save cannot clear it.
      await setSessionTodo(sessionId, true);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      setError(`Prompt saved, but the session could not be marked as ToDo: ${reason}`);
    }
  }

  async function handleSend(mode?: 'queue' | 'queue-paused' | 'steer' | 'after-stop') {
    if (editReconciliationPending()) return;
    dismissComposerNotice();
    const sendDraftKey = currentDraftKey();
    const owner = defaultAppState.currentDraftOwner();
    const savePaused = mode === 'queue-paused';
    if (savePaused) {
      if (!composerSessionId()) return;
      if (getSendBlockedReason(true)) {
        reportBlockedSend(true);
        return;
      }
      if (composerEditingMessage()) {
        showComposerNotice('Finish editing the message first');
        return;
      }
    }
    const text = readLatestDraftText();
    const command = getLeadingSlashCommand(text);
    if (
      !savePaused &&
      (needsConversation(command?.name) ||
        isAbortSlashCommand(text) ||
        isPauseSlashCommand(text) ||
        (!composerEditingMessage() && (command?.name === 'mcp' || command?.name === 'mcps')))
    ) {
      if (await runSlashCommand(text)) return;
    }
    const sideQuestion = getSideQuestionText(text);
    if (!savePaused && sideQuestion !== null) {
      requestSideQuestion(sideQuestion);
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
      showComposerNotice('Still attaching tables. Try again in a moment.');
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

    const queuedAttachments = snapshotComposerAttachments();
    const newSessionWorkspace = !sendSessionId ? getNewSessionWorkspace() : undefined;

    const hasQueuedAttachments =
      queuedAttachments.droppedFiles?.length ||
      queuedAttachments.clipboardImages?.length ||
      queuedAttachments.nativePdfs?.length ||
      queuedAttachments.terminalSelection ||
      queuedAttachments.attachedDiagnostics ||
      queuedAttachments.inlineProblems?.length;

    const editing = composerEditingMessage();
    const draftContent = describeDraft(text, queuedAttachments, editing?.messageId);
    const resend = findUnconfirmedSend(sendDraftKey, sendSessionId, () => draftContent);
    const resendArrived =
      !!resend && state.messages.some((entry) => entry.info.id === resend.messageId);
    let unconfirmed: UnconfirmedSend | undefined;
    let sending: ReturnType<typeof keepSendingDraft> | undefined;
    const keepDraft = () => {
      sending = keepSendingDraft({
        key: owner.key,
        text,
        droppedFiles: queuedAttachments.droppedFiles,
        inlineProblems: queuedAttachments.inlineProblems,
        content: draftContent,
        queuedEditId: queuedEdit?.id,
        request: resend,
      });
    };
    // Lazy creation moves the draft to the new session before its request leaves.
    const track = (send: UnconfirmedSend) => {
      unconfirmed = send;
      trackUnconfirmedSend(owner.key, send, draftContent);
      // Newer text can already be there when the request leaves, also if another chat is open now.
      if (sending && readInputDraft(owner.key)) detachUnconfirmedSend(owner.key);
      sending?.dispatched(send);
      return () => {
        if (unconfirmed === send) detachUnconfirmedSend(owner.key);
        sending?.release();
      };
    };
    const settle = (keep: boolean) => {
      if (unconfirmed) settleUnconfirmedSend(owner.key, unconfirmed.messageId, keep);
    };
    const confirmation = captureConfirmation(resend, sendSessionId, editing?.messageId, track);
    if (editing) {
      const selectedAgent = composerSelectedAgent() ?? undefined;
      const submittedAgentPick =
        options.pickedEditAgent?.messageId === editing.messageId &&
        options.pickedEditAgent.agent === selectedAgent
          ? options.pickedEditAgent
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
      if (resend) track(resend);
      keepDraft();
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
            onUnconfirmed: confirmation.onUnconfirmed,
            onOptimisticPublish: () => {
              optimisticPublished = true;
              setSubmittingEdit(null);
              resetMessageEditState();
            },
          });
        } else {
          clearUsageLimitsForSessionTree(composerSessionId());
          sent = await sendMessage(text, {
            ...confirmation,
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
          options.pickedEditAgent = submittedAgentPick;
          if (previousDraft) setMessageEditDraftBackup(previousDraft);
        }
        setInputText(text);
      }
      settle(!sent && (readInputDraft(owner.key) ?? '') === text);
      sending?.release();
      if (!sent) options.animation.cancelSendAnimation();
      setSendingInlineAttachments(null);
      return;
    }

    if (!shouldQueue && !hasQueuedAttachments) {
      const ranSlashCommand = await runSlashCommand(text);
      if (ranSlashCommand) {
        if (queuedEdit) removeQueuedMessage(queuedEdit.id);
        if (currentDraftKey() === sendDraftKey) setQueuedMessageEdit(null);
        return;
      }
    }

    if (mode === 'steer' && queueOnlySelection()) mode = 'queue';

    if (
      !resendArrived &&
      mode !== 'steer' &&
      mode !== 'after-stop' &&
      (shouldQueue || sendSessionWasBusy || queuedEdit?.sessionId === sendSessionId) &&
      sendSessionId &&
      (sendableText.trim() || hasQueuedAttachments)
    ) {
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
        // Queue dispatch checks the chat for a message ID it already has before sending.
        ...(resend && { messageId: resend.messageId }),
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
      // Saving a paused draft leaves the reader where they are until the message is sent.
      if (!message.paused) requestMessageListScrollToBottom();
      const replaced =
        queuedEdit?.sessionId === sessionId && replaceQueuedMessage(queuedEdit.id, message);
      holdComposerHeightUntilMessageAppend(sessionId);
      if (!replaced) enqueueMessage(message);
      if (savePaused) void markSavedSessionTodo(sessionId);
      forgetUnconfirmedSend(sendDraftKey);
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
    const followingFirstSend = !props.newSession && firstSendPending();
    const finishFirstSend = beginFirstSend(sendSessionId, props.newSession);
    if (resend) track(resend);
    keepDraft();
    const finishDraft = clearDraftForSend(sendDraftKey);
    resetPastedImageIndex();
    clearUsageLimitsForSessionTree(sendSessionId);
    let sent = false;
    let recoveryText: string | undefined;
    let stopped = false;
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
              detachComposer: props.newSession ? true : undefined,
            };
      if (capturedTarget !== undefined) sendOptions.targetSessionId = capturedTarget;
      Object.assign(sendOptions, confirmation);
      sendOptions.onStopped = () => {
        stopped = true;
      };
      if (followingFirstSend) {
        if (!sendSessionId) showSessionActionFeedback('Follow-up waiting for the first prompt');
        sendOptions.onBlockedByEarlierSend = (unsent) => {
          // Only the last clear still owns rollback. Recover all unsent prompts
          // in order for review, without offering to retry them as one request.
          recoveryText = [...unsent, text].filter(Boolean).join('\n\n');
        };
      }
      if (hasImagePreviewErrors || currentDraftKey() !== sendDraftKey)
        sendOptions.queuedAttachments = queuedAttachments;
      if (currentDraftKey() !== sendDraftKey) sendOptions.preserveComposer = true;
      if (queuedEdit)
        sendOptions.queuedAttachments = {
          ...queuedAttachments,
          extensionContexts: activeContextEnabled(sendSessionId)
            ? captureExtensionContexts(composerExtensionContexts())
            : [],
        };
      traceQueue('send.direct', sendSessionId, { mode: mode ?? 'default' });
      // This can unmount the list composer. Everything the send needs is captured above.
      if (props.newSession) props.onBeforeSend?.();
      const pendingSend = sendMessage(sendableText, sendOptions);
      sent = await pendingSend;
    } catch {
      sent = false;
    } finally {
      finishFirstSend?.();
    }
    if (sent) {
      if (queuedEdit) removeQueuedMessage(queuedEdit.id);
      if (currentDraftKey() === sendDraftKey) setQueuedMessageEdit(null);
    }
    releaseHeldComposerHeight(sent);
    const shouldRestoreFailedInput = finishDraft(
      sent ? undefined : (recoveryText ?? text),
      stopped
    );
    settle(!sent && !stopped && (readInputDraft(owner.key) ?? '') === text);
    sending?.release();
    (() => {
      if (!sent) options.animation.cancelSendAnimation();
      setSendingInlineAttachments(null);
      setWorkspaceSendPending(false);
    })();
    if (shouldRestoreFailedInput && draftSessionId() === owner.sessionId) {
      if (recoveryText !== undefined || (stopped && readLatestDraftText() !== text)) {
        const notice = 'Unsent prompts restored together. Review before sending.';
        setError((reason) => (reason ? `${notice}\n\n${reason}` : notice));
        return;
      }
      if (stopped) return;
      setErrorRetry(() => {
        setErrorRetry(null);
        if (
          currentDraftKey() !== owner.key ||
          draftSessionId() !== owner.sessionId ||
          readLatestDraftText() !== text
        )
          return;
        if (props.newSession) void sendFromChat?.();
        else void handleSend();
      });
    }
  }

  async function handleStopAndSend() {
    const owner = currentDraftKey();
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
    if (currentDraftKey() === owner) await handleSend('after-stop');
    setShowBusyMenu(false);
  }
  return { sendFromUi, sendWithBusyDefault, shouldSteerFromComposer, handleStopAndSend };
}
