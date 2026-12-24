import type { Accessor, Setter } from 'solid-js';
import { createEffect, createMemo } from 'solid-js';
import { isSameWorkspacePath } from '../../../shared/workspace-path';
import { requestWorkspaceSelection } from '../../lib/workspace-selection';
import {
  state,
  inputText,
  manualWorkspaceSelection,
  setManualWorkspaceSelection,
  connectionInitialized,
} from '../../lib/state';
import { postMessage } from '../../lib/bridge';
import { type MessageEditRequest } from '../../lib/message-edit-state';
import { getPromptTextForClipboardImages } from '../../lib/clipboard-images';
import {
  modelSupportsPdf,
  modelPdfInputSupport,
  modelSupportsTools,
  modelSupportsVision,
} from '../../lib/model-capabilities';
import { canDelegateVision } from '../../lib/vision-delegation';
import { showSessionActionFeedback } from '../chat/SessionActionFeedback';
import { getPdfInputError } from '../../../shared/native-pdf';
import { getSideQuestionText } from '../../../shared/side-question';
import type { createComposerActivity } from './composer-activity';
import type { createComposerModel } from './composer-model';
import type { createComposerAttachments } from './composer-attachments';
import {
  composerClipboardImages,
  queuedMessageEdit,
  isAbortSlashCommand,
  pendingWorkspacePath,
} from './composer-context';
import type { createComposerCommands } from './composer-commands';

interface AvailabilityOptions {
  attachments: Pick<ReturnType<typeof createComposerAttachments>, 'imageLoadResults'>;
  currentModel: ReturnType<typeof createComposerModel>;
  busy: Pick<ReturnType<typeof createComposerActivity>, 'isComposerBusy' | 'isComposerDisplayBusy'>;
  commands: Pick<
    ReturnType<typeof createComposerCommands>,
    'isPauseSlashCommand' | 'sideQuestionSendUnavailableReason'
  >;
  props: { newSession?: boolean };
  setShowBusyMenu: Setter<boolean>;
  workspaceSendPending: Accessor<boolean>;
  composerSessionId: () => string | null;
  composerEditingMessage: () => MessageEditRequest | null;
  composerHasActiveQuestion: () => boolean;
  composerHasActivePermission: () => boolean;
  canSelectWorkspace: Accessor<boolean>;
  initialDraftNonempty: boolean;
  pendingImageStores: Map<string, string>;
  imageStoreRevision: Accessor<number>;
  pendingTableCount: Accessor<number>;
  pendingProblems: Accessor<boolean>;
}
export function createSendAvailability(options: AvailabilityOptions) {
  const {
    props,
    setShowBusyMenu,
    workspaceSendPending,
    composerSessionId,
    composerEditingMessage,
    composerHasActiveQuestion,
    composerHasActivePermission,
    canSelectWorkspace,
    pendingImageStores,
    imageStoreRevision,
    pendingTableCount,
    pendingProblems,
  } = options;
  const { imageLoadResults } = options.attachments;
  const { currentModel } = options;
  const { isComposerBusy, isComposerDisplayBusy } = options.busy;
  const { isPauseSlashCommand, sideQuestionSendUnavailableReason } = options.commands;
  let previousDraftNonempty = options.initialDraftNonempty;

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
      ? !composerSessionId() || !sideQuestionSendUnavailableReason(draft)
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
  // Saving a paused message keeps /btw as text, so only a send needs an answerable question.
  const getSendBlockedReason = (savePaused = false) => {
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
    if (!savePaused && isSideQuestionDraft()) {
      return composerSessionId() ? sideQuestionSendUnavailableReason() : null;
    }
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
  const reportBlockedSend = (savePaused = false) => {
    const blockedReason = getSendBlockedReason(savePaused);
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
  return {
    currentModelSupportsPdf,
    canDelegateCurrentImages,
    currentPromptCanHandleImages,
    hasSendableClipboardImages,
    getSendableInputText,
    hasPendingApproval,
    isSideQuestionDraft,
    canAskSideQuestion,
    canSend,
    getSendBlockedReason,
    reportBlockedSend,
    isDisplayBusyWithoutInterruption,
    showBusySendControls,
    showBusySendOptions,
    clipboardImagesNeedVision,
  };
}
