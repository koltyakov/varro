import { storePath } from '@solidjs/signals';
import { applyQueuedModelCapabilities } from '../../lib/queued-model-capabilities';

import { captureExtensionContexts } from '../../host/extensions';
import { cloneExtensionContexts, formatExtensionContext } from '../../../shared/extension-context';
import type { ExtensionContext } from '../../../shared/extension-context';
import { pastedTextDataUrl } from '../../../shared/pasted-text';
import { getPdfInputError } from '../../../shared/native-pdf';
import {
  cloneDatabaseContext,
  formatDatabaseAttachmentReference,
} from '../../../shared/database-context';
import { formatDatabaseContext } from '../../lib/database-context';
import {
  formatAttachedDiagnostics,
  formatEditorProblems,
  PROBLEMS_REFERENCE,
  cloneInlineProblems,
  formatInlineProblem,
  problemReferenceMarker,
  uniqueProblems,
  deduplicateInlineProblems,
  hasInlineProblemsForFile,
} from '../../lib/editor-problems';
import type { IssueAttachment } from '../../lib/editor-problems';
import type { SessionPromptBody } from '../../lib/client';
import type {
  DroppedFile,
  EditorContext,
  InlineProblemAttachment,
  PermissionMode,
  QueuedContextSnapshot,
  SessionWorkspaceTarget,
} from '../../../shared/protocol';
import { isProviderAuthFailure } from '../../../shared/error-classification';
import {
  formatSelectionReference,
  getSelectionRangesFromEditorContext,
  hasExplicitContextForPath,
  subtractContextLineRanges,
} from '../../../shared/context-files';
import { parseSelectedModel } from '../../../shared/model-preferences';
import { normalizeModelVariant } from '../../../shared/model-variant';
import { createOpenCodeMessageID } from '../../../shared/opencode-id';
import { splitSessionPermissionRules } from '../../../shared/permission-rules';
import { STOPPED_BEFORE_ADMISSION } from '../../../shared/opencode-endpoints';
import {
  beginPrompt,
  markPromptStopped,
  pendingStop,
  promptStopped,
  sendRenewing,
} from '../../lib/prompt-admission';
import { promptWasAdmitted, resendMessageId } from '../../lib/admitted-prompt';
import {
  findUnconfirmedSend,
  forgetUnconfirmedSend,
  trackUnconfirmedSend,
} from '../../lib/unconfirmed-send';
import { appStore } from '../../lib/stores/app-store';
import { composerStore } from '../../lib/stores/composer-store';
import { permissionsStore } from '../../lib/stores/permissions-store';
import { routingStore } from '../../lib/stores/routing-store';
import { sessionStore } from '../../lib/stores/session-store';
import { uiStore } from '../../lib/stores/ui-store';
import type {
  AttachedDiagnostics,
  ClipboardImage,
  NativePdfAttachment,
  ModelVariantSelections,
  QueuedMessage,
  SelectedModel,
} from '../../lib/app-state-types';
import { postMessage } from '../../lib/bridge';
import type { DraftAttachments } from '../../lib/app-state';
import {
  attachmentDraftKey,
  draftFilesKey,
  draftProblemsKey,
} from '../../lib/input-draft-persistence';
import { writeStored } from '../../lib/state-storage';
import { getPromptTextForClipboardImages } from '../../lib/clipboard-images';
import {
  getClipboardImageAttachmentSequence,
  getContextFileAttachmentSequence,
  getNativePdfAttachmentSequence,
} from '../../lib/attachment-order';
import {
  modelPdfInputSupport,
  modelSupportsTools,
  modelSupportsVision,
} from '../../lib/model-capabilities';
import { getVariantsForModel } from '../../lib/model-variants';
import { getNewChatDraftGeneration } from '../../lib/new-chat-draft';
import { getWorkspaceRelativePath, isSamePath } from '../../lib/path-display';
import { isSameWorkspacePath } from '../../../shared/workspace-path';
import { getModelVariantSelectionKey } from '../../lib/state-model-selection';
import {
  clearPendingOptimisticUserMessage,
  trackPendingOptimisticUserMessage,
} from '../../lib/state-messages';
import type {
  MessageEntry,
  Agent,
  Part,
  PermissionRule,
  Provider,
  Session,
  SessionStatus,
} from '../../types';
import { canDelegateVision } from '../../lib/vision-delegation';
import { isString } from '../../lib/runtime-values';
import { formatSkillAttachment, getSkillReferences } from '../../lib/skill-reference';

type ComposerState = {
  selectedAgent: string | null;
  selectedModel: SelectedModel | null;
  providers: Provider[];
  providerDefaults: Record<string, string>;
  modelVariantSelections: ModelVariantSelections;
  editorContext: EditorContext;
  terminalSelection: { text: string; terminalName: string } | null;
  droppedFiles: DroppedFile[];
  clipboardImages: ClipboardImage[];
  nativePdfs?: NativePdfAttachment[];
  attachedDiagnostics?: AttachedDiagnostics | null;
  issuesEnabled?: boolean;
  autoAttachProblems?: boolean;
  autoAttachActiveFile?: boolean;
  issuesAttachment?: IssueAttachment | null;
  extensionContexts?: ExtensionContext[];
  inlineProblems?: InlineProblemAttachment[];
  allAgents?: Agent[];
  visionDelegationAvailable?: boolean;
};

export type SessionSendBody = SessionPromptBody & { followupTitle?: string };

type SendFlowOptions = {
  noReply?: boolean;
  delivery?: 'steer' | 'queue';
  omitContext?: boolean;
  followupTitle?: string;
};

export type QueuedAttachmentSnapshot = Pick<
  QueuedMessage,
  | 'droppedFiles'
  | 'clipboardImages'
  | 'nativePdfs'
  | 'terminalSelection'
  | 'attachedDiagnostics'
  | 'inlineProblems'
> & { issuesAttachment?: IssueAttachment | null; extensionContexts?: ExtensionContext[] };

/**
 * Called when the request is about to leave. If it fails, OpenCode may still have received the
 * prompt. A returned function is called once OpenCode confirms it.
 */
export type UnconfirmedPromptHandler = (prompt: {
  sessionId: string;
  messageId: string;
}) => void | (() => void);

type SessionSendOptions = SendFlowOptions & {
  messageId?: string;
  agent?: string;
  selectedModel?: SelectedModel;
  optimisticModel?: SelectedModel;
  preserveModelSelection?: boolean;
  preserveScrollPosition?: boolean;
  queuedAttachments?: QueuedAttachmentSnapshot;
  queuedContext?: QueuedContextSnapshot;
  preserveComposer?: boolean;
  // Explicit null keeps a captured new-chat draft from falling through to a
  // different active session after an async composer transition.
  targetSessionId?: string | null;
  workspaceDirectory?: string;
  newSessionWorkspace?: SessionWorkspaceTarget;
  queuedMessageDispatch?: { itemId: string; lease: number };
  /** Saves the new ID of a held prompt in its queue entry, and claims that entry again. */
  renewQueuedDispatch?: (messageId: string) => Promise<{ itemId: string; lease: number }>;
  onOptimisticPublish?: () => void;
  // The sending composer closes before its session exists. Take its attachments now, so the
  // composer replacing it can't show or resend them, and return them if the send fails.
  detachComposer?: boolean;
  onBlockedByEarlierSend?: (unsent: readonly string[]) => void;
  onStopped?: () => void;
  onUnconfirmed?: UnconfirmedPromptHandler;
  // For sending such a prompt again: resolves true if it did arrive, and nothing is sent.
  wasAdmitted?: () => Promise<boolean>;
  validateBeforeSend?: () => Promise<boolean>;
};

type CapturedComposerAttachments = {
  snapshot: {
    droppedFiles: DroppedFile[];
    clipboardImages: ClipboardImage[];
    nativePdfs: NativePdfAttachment[];
    terminalSelection: { text: string; terminalName: string } | null;
    attachedDiagnostics?: AttachedDiagnostics | null;
    issuesAttachment?: IssueAttachment | null;
    extensionContexts?: ExtensionContext[];
    inlineProblems: InlineProblemAttachment[];
  };
  droppedFileIdentities: Map<string, DroppedFile>;
  clipboardImageIdentities: Map<string, ClipboardImage>;
  nativePdfIdentities: Map<string, NativePdfAttachment>;
  terminalSelectionIdentity: { text: string; terminalName: string } | null;
  attachedDiagnosticsIdentity: AttachedDiagnostics | null;
  inlineProblemIdentities: Map<string, InlineProblemAttachment>;
};

type ClearedComposerAttachments = DraftAttachments;

type StateBoundSendDependencies = {
  getWorkspaceGeneration?(): number;
  createSession(
    initialPermissionMode: PermissionMode,
    workspaceTarget?: SessionWorkspaceTarget,
    selectedModel?: SelectedModel | null
  ): Promise<string | null>;
  ensureSessionPermission?(sessionId: string, options?: { directory?: string }): Promise<boolean>;
  clearPendingAbort(sessionId: string): void;
  resetTodoSync(): void;
  syncSessionMcps(sessionId: string): Promise<void | boolean | object>;
  sendAsync(
    sessionId: string,
    body: SessionSendBody,
    options?: { directory?: string }
  ): Promise<void | boolean | object>;
  syncSession(sessionId: string): Promise<void | boolean | object>;
  syncSessionMessages(sessionId: string): Promise<void | boolean | object>;
  recheckSessionStatus(sessionId: string): Promise<void | boolean | object>;
  isSessionRunning(sessionId: string): Promise<boolean>;
  setSessionStatusEntry(sessionId: string, status: SessionStatus): void;
  getMessageCount(sessionId: string): number;
  continueInterruptedSession(sessionId: string): Promise<void | boolean | object>;
  logError?(context: string, cause: unknown): void;
};

type OptimisticMessageEntry = MessageEntry;

type OptimisticImage = Pick<ClipboardImage, 'url' | 'mime' | 'filename'>;

type SessionSendPayload = {
  body: SessionSendBody;
  effectiveModel: SelectedModel | null;
  optimisticImages?: OptimisticImage[];
};

export function getAttachmentReference(
  file: { path: string; type: 'file' | 'directory' },
  workspacePath: string | null
) {
  const relativePath = getWorkspaceRelativePath(file.path, workspacePath) ?? file.path;
  const normalizedPath = relativePath.replace(/\\/g, '/').replace(/\/+$/, '');
  if (file.type === 'directory') {
    return normalizedPath === '.' ? './' : `${normalizedPath}/`;
  }
  return normalizedPath;
}

function fenceAttachmentText(text: string, language: string): string {
  let fenceLength = 3;
  for (const match of text.matchAll(/`{3,}/g)) {
    fenceLength = Math.max(fenceLength, match[0].length + 1);
  }
  const fence = '`'.repeat(fenceLength);
  return `${fence}${language}\n${text}\n${fence}`;
}

function resolveComposerSendModel(
  composerState: Pick<
    ComposerState,
    'selectedModel' | 'providers' | 'providerDefaults' | 'modelVariantSelections'
  >
): SelectedModel | null {
  const model = routingStore.resolveSelectedModel(
    composerState.selectedModel,
    composerState.providers,
    composerState.providerDefaults,
    { allowHidden: true }
  );
  if (composerState.selectedModel && !model) {
    const { providerID, modelID } = composerState.selectedModel;
    throw new Error(
      `Selected model ${providerID}/${modelID} is unavailable. Reconnect the provider or select another model.`
    );
  }
  if (!model || model.variant) return model;

  const rememberedVariant =
    composerState.modelVariantSelections[
      getModelVariantSelectionKey(model.providerID, model.modelID)
    ];
  if (
    rememberedVariant &&
    getVariantsForModel(model.providerID, model.modelID, composerState.providers).includes(
      rememberedVariant
    )
  ) {
    return { ...model, variant: rememberedVariant };
  }
  return model;
}

export function buildSessionSendBody(
  composerState: ComposerState,
  sessionId: string,
  text: string,
  isCurrentDocumentEnabled: (sessionId: string) => boolean,
  options?: SendFlowOptions
): SessionSendPayload | null {
  const effectiveModel = resolveComposerSendModel(composerState);
  if (options?.omitContext) {
    if (!text.trim()) return null;
    return {
      body: buildRoutedSendBody(
        [{ type: 'text', text }],
        composerState.selectedAgent,
        effectiveModel,
        options
      ),
      effectiveModel,
    };
  }
  const includeNativeClipboardImages = effectiveModel
    ? modelSupportsVision(
        effectiveModel.providerID,
        effectiveModel.modelID,
        composerState.providers
      )
    : true;
  const delegateClipboardImages =
    !includeNativeClipboardImages &&
    !!effectiveModel &&
    modelSupportsTools(
      effectiveModel.providerID,
      effectiveModel.modelID,
      composerState.providers
    ) &&
    (composerState.visionDelegationAvailable ??
      canDelegateVision(composerState.allAgents ?? [], composerState.providers)) &&
    composerState.clipboardImages.every((image) => image.contextFile);
  const includeClipboardImages = includeNativeClipboardImages || delegateClipboardImages;
  const hasProblemReference = text.includes(PROBLEMS_REFERENCE);
  const sourceAttached =
    composerState.attachedDiagnostics?.inline && !hasProblemReference
      ? null
      : composerState.attachedDiagnostics;
  const attachedDiagnostics = uniqueProblems(sourceAttached?.diagnostics ?? []);
  const attachedProblems = sourceAttached
    ? {
        ...sourceAttached,
        diagnostics: attachedDiagnostics,
        total: Math.max(
          attachedDiagnostics.length,
          sourceAttached.total - (sourceAttached.diagnostics.length - attachedDiagnostics.length)
        ),
      }
    : sourceAttached;
  const normalized = deduplicateInlineProblems(
    text,
    composerState.inlineProblems ?? [],
    attachedDiagnostics
  );
  const inlineProblems = normalized.references;
  const problemText =
    composerState.autoAttachProblems !== true
      ? inlineProblems.reduce(
          (value, reference) => value.replaceAll(problemReferenceMarker(reference), ''),
          normalized.text
        )
      : normalized.text;
  const capturedProblems =
    composerState.issuesAttachment?.inline && !hasProblemReference
      ? null
      : composerState.issuesAttachment;
  const includeProblemReference =
    composerState.autoAttachProblems === true &&
    (!!attachedProblems ||
      (!!capturedProblems && (capturedProblems.inline || composerState.issuesEnabled !== false)));
  const promptText = getPromptTextForClipboardImages(
    !includeProblemReference &&
      (composerState.attachedDiagnostics?.inline || composerState.issuesAttachment?.inline)
      ? problemText.replaceAll(PROBLEMS_REFERENCE, '')
      : problemText,
    composerState.clipboardImages,
    includeClipboardImages
  );
  if (composerState.nativePdfs?.length) {
    const error = getPdfInputError(
      modelPdfInputSupport(
        effectiveModel?.providerID ?? null,
        effectiveModel?.modelID ?? null,
        composerState.providers
      )
    );
    if (error) throw new Error(error);
  }
  const parts: SessionSendBody['parts'] = [];
  if (promptText.trim()) parts.push({ type: 'text', text: promptText });
  for (const name of getSkillReferences(promptText)) {
    parts.push({ type: 'text', text: formatSkillAttachment(name) });
  }

  const workspacePath = composerState.editorContext.workspacePath;

  const selection = composerState.editorContext.selection;
  const activeFile = composerState.editorContext.activeFile;
  const currentDocumentEnabled = isCurrentDocumentEnabled(sessionId);
  const activeFileEnabled = currentDocumentEnabled && composerState.autoAttachActiveFile !== false;
  const editorText = composerState.editorContext.editorText;
  const databaseContext = composerState.editorContext.databaseContext;
  const extensionContexts = captureExtensionContexts(
    composerState.extensionContexts ??
      (currentDocumentEnabled ? composerState.editorContext.extensionContexts : undefined)
  );
  for (const context of extensionContexts ?? [])
    parts.push({ type: 'text', text: formatExtensionContext(context) });
  const replacesDocument = extensionContexts?.some(
    (context) => context.placement === 'replace-document'
  );
  if (replacesDocument) {
    // The provider owns active context. Supplemental providers retain ordinary file context.
  } else if (databaseContext && currentDocumentEnabled) {
    parts.push({ type: 'text', text: formatDatabaseContext(databaseContext) });
  } else if (editorText && activeFileEnabled) {
    const range = `lines ${editorText.range.startLine}-${editorText.range.endLine}`;
    const source = editorText.kind === 'selection' ? 'Unsaved selection' : 'Unsaved buffer';
    const truncation = editorText.truncated ? '; truncated' : '';
    const editorTextPath = editorText.path
      ? getAttachmentReference({ path: editorText.path, type: 'file' }, workspacePath)
      : editorText.relativePath;
    parts.push({
      type: 'text',
      text: `[${source} from ${editorTextPath} ${range}${truncation}]\n${fenceAttachmentText(editorText.text, editorText.language || 'text')}`,
    });
  } else if (activeFile && activeFileEnabled) {
    const activeFilePath = getAttachmentReference(
      { path: activeFile.path, type: 'file' },
      workspacePath
    );
    const explicitContext = hasExplicitContextForPath(composerState.droppedFiles, activeFile.path);
    const activeSelectionRanges = getSelectionRangesFromEditorContext(selection);
    const explicitSelectionRanges =
      explicitContext?.type === 'file' ? explicitContext.lineRanges : undefined;
    const uniqueActiveSelectionRanges = subtractContextLineRanges(
      activeSelectionRanges,
      explicitSelectionRanges
    );

    if (explicitContext) {
      if (uniqueActiveSelectionRanges.length > 0) {
        parts.push({
          type: 'text',
          text: formatSelectionReference(activeFilePath, uniqueActiveSelectionRanges),
        });
      }
      parts.push({
        type: 'text',
        text:
          explicitSelectionRanges && explicitSelectionRanges.length > 0
            ? formatSelectionReference(activeFilePath, explicitSelectionRanges)
            : `[Attached file: ${activeFilePath}]`,
      });
    } else {
      parts.push({
        type: 'text',
        text:
          uniqueActiveSelectionRanges.length > 0
            ? formatSelectionReference(activeFilePath, uniqueActiveSelectionRanges)
            : `[Active file: ${activeFilePath}]`,
      });
    }
  }

  const terminalSelection = composerState.terminalSelection;
  if (
    composerState.autoAttachProblems === true &&
    (capturedProblems?.inline || composerState.issuesEnabled !== false) &&
    !attachedProblems &&
    !(
      capturedProblems === undefined &&
      hasInlineProblemsForFile(problemText, inlineProblems, activeFile?.path)
    )
  ) {
    const problems =
      capturedProblems !== undefined
        ? capturedProblems?.text
        : formatEditorProblems(composerState.editorContext);
    if (problems) parts.push({ type: 'text', text: problems });
  }
  if (terminalSelection) {
    parts.push({
      type: 'text',
      text: `[Selection from terminal ${terminalSelection.terminalName}]\n${fenceAttachmentText(terminalSelection.text, 'text')}`,
    });
  }

  if (composerState.autoAttachProblems === true && attachedProblems) {
    const attached = attachedProblems;
    parts.push({
      type: 'text',
      text: formatAttachedDiagnostics(attached.diagnostics, attached.total, workspacePath),
    });
  }

  if (composerState.autoAttachProblems === true) {
    for (const reference of inlineProblems)
      parts.push({ type: 'text', text: formatInlineProblem(reference) });
  }

  const orderedAttachments = [
    ...composerState.droppedFiles.map((file) => ({
      kind: 'file' as const,
      sequence: file.attachmentSequence ?? Number.MAX_SAFE_INTEGER,
      file,
    })),
    ...composerState.clipboardImages.map((image) => ({
      kind: 'image' as const,
      sequence: image.attachmentSequence ?? Number.MAX_SAFE_INTEGER,
      image,
    })),
    ...(composerState.nativePdfs ?? []).map((pdf) => ({
      kind: 'pdf' as const,
      sequence: pdf.attachmentSequence ?? Number.MAX_SAFE_INTEGER,
      pdf,
    })),
  ].toSorted((a, b) => a.sequence - b.sequence);

  for (const attachment of orderedAttachments) {
    if (attachment.kind === 'file') {
      if (attachment.file.pastedText !== undefined) {
        parts.push({
          type: 'file',
          mime: 'text/plain',
          filename: attachment.file.relativePath,
          url: pastedTextDataUrl(attachment.file.pastedText),
        });
        continue;
      }
      if (attachment.file.database) {
        parts.push({
          type: 'text',
          text: formatDatabaseAttachmentReference(attachment.file.path, attachment.file.database),
        });
        continue;
      }
      if (activeFileEnabled && isSamePath(attachment.file.path, activeFile?.path)) continue;
      const fileReference = getAttachmentReference(attachment.file, workspacePath);
      parts.push({
        type: 'text',
        text: attachment.file.lineRanges?.length
          ? formatSelectionReference(fileReference, attachment.file.lineRanges)
          : `[Attached file: ${fileReference}]`,
      });
      continue;
    }

    if (attachment.kind === 'pdf') {
      parts.push({
        type: 'file',
        mime: 'application/pdf',
        filename: attachment.pdf.filename,
        url: attachment.pdf.url,
      });
      continue;
    }
    if (includeNativeClipboardImages) {
      parts.push({
        type: 'file',
        mime: attachment.image.mime,
        filename: attachment.image.filename,
        url: attachment.image.url,
      });
      continue;
    }
    if (!delegateClipboardImages || !attachment.image.contextFile) continue;
    const imagePath = attachment.image.contextFile.path.replace(/\\/g, '/');
    parts.push({
      type: 'text',
      text: `[Image for @vision: ${imagePath}]\nCall the vision subagent to inspect this image before responding. Include {file:${imagePath}} in its task prompt.`,
    });
  }

  if (parts.length === 0) return null;

  const body = buildRoutedSendBody(parts, composerState.selectedAgent, effectiveModel, options);

  if (delegateClipboardImages) {
    return {
      body,
      effectiveModel,
      optimisticImages: composerState.clipboardImages.map(({ url, mime, filename }) => ({
        url,
        mime,
        filename,
      })),
    };
  }
  return { body, effectiveModel };
}

function buildRoutedSendBody(
  parts: SessionSendBody['parts'],
  agent: string | null,
  model: SelectedModel | null,
  options?: SendFlowOptions
): SessionSendBody {
  const body: SessionSendBody = { parts };
  if (options?.followupTitle) body.followupTitle = options.followupTitle;
  if (agent) body.agent = agent;
  if (model) body.model = { providerID: model.providerID, modelID: model.modelID };
  if (model?.variant)
    body.variant = normalizeModelVariant(model.modelID, model.variant) || undefined;
  if (options?.noReply) body.noReply = true;
  if (options?.delivery) body.delivery = options.delivery;
  return body;
}

export function getQueuedAttachmentSnapshot(composerState: {
  extensionContexts?: ExtensionContext[];
  droppedFiles: DroppedFile[];
  clipboardImages: ClipboardImage[];
  nativePdfs?: NativePdfAttachment[];
  terminalSelection: { text: string; terminalName: string } | null;
  attachedDiagnostics?: AttachedDiagnostics | null;
  issuesAttachment?: IssueAttachment | null;
  inlineProblems?: InlineProblemAttachment[];
}): QueuedAttachmentSnapshot {
  return {
    extensionContexts: cloneExtensionContexts(composerState.extensionContexts),
    inlineProblems: composerState.inlineProblems?.length
      ? cloneInlineProblems(composerState.inlineProblems)
      : undefined,
    droppedFiles: composerState.droppedFiles.map((file) => ({
      path: file.path,
      relativePath: file.relativePath,
      type: file.type,
      database: file.database ? { ...file.database } : undefined,
      pastedText: file.pastedText,
      attachmentSequence: file.attachmentSequence ?? getContextFileAttachmentSequence(file.path),
      lineRanges: file.lineRanges?.map((range) => ({
        startLine: range.startLine,
        endLine: range.endLine,
      })),
    })),
    clipboardImages: composerState.clipboardImages.map((image) => ({
      id: image.id,
      url: image.url,
      mime: image.mime,
      filename: image.filename,
      size: image.size,
      contentKey: image.contentKey ? image.contentKey : undefined,
      contextFile: image.contextFile ? { ...image.contextFile } : undefined,
      attachmentSequence: image.attachmentSequence ?? getClipboardImageAttachmentSequence(image.id),
    })),
    nativePdfs: (composerState.nativePdfs ?? []).map((pdf) => ({
      ...pdf,
      attachmentSequence: pdf.attachmentSequence ?? getNativePdfAttachmentSequence(pdf.id),
    })),
    terminalSelection: composerState.terminalSelection
      ? {
          text: composerState.terminalSelection.text,
          terminalName: composerState.terminalSelection.terminalName,
        }
      : null,
    attachedDiagnostics: composerState.attachedDiagnostics
      ? {
          diagnostics: composerState.attachedDiagnostics.diagnostics.map((diagnostic) => ({
            ...diagnostic,
          })),
          total: composerState.attachedDiagnostics.total,
          inline: composerState.attachedDiagnostics.inline,
        }
      : undefined,
    issuesAttachment: composerState.issuesAttachment
      ? { ...composerState.issuesAttachment }
      : composerState.issuesAttachment,
  };
}

function captureComposerAttachments(
  queuedAttachments: QueuedAttachmentSnapshot | undefined
): CapturedComposerAttachments {
  const liveDroppedFiles = [...appStore.state.droppedFiles];
  const liveClipboardImages = [...appStore.state.clipboardImages];
  const liveNativePdfs = [...appStore.state.nativePdfs];
  const liveTerminalSelection = appStore.state.terminalSelection;
  const liveAttachedDiagnostics = appStore.state.attachedDiagnostics;
  const liveInlineProblems = [...appStore.state.inlineProblems];
  const source = queuedAttachments
    ? {
        droppedFiles: queuedAttachments.droppedFiles ?? [],
        clipboardImages: queuedAttachments.clipboardImages ?? [],
        nativePdfs: queuedAttachments.nativePdfs ?? [],
        terminalSelection: queuedAttachments.terminalSelection ?? null,
        attachedDiagnostics: queuedAttachments.attachedDiagnostics ?? null,
        issuesAttachment: queuedAttachments.issuesAttachment,
        extensionContexts: queuedAttachments.extensionContexts,
        inlineProblems: queuedAttachments.inlineProblems ?? [],
      }
    : {
        droppedFiles: liveDroppedFiles,
        clipboardImages: liveClipboardImages,
        nativePdfs: liveNativePdfs,
        terminalSelection: liveTerminalSelection,
        attachedDiagnostics: liveAttachedDiagnostics,
        inlineProblems: liveInlineProblems,
      };
  const queuedSnapshot = getQueuedAttachmentSnapshot(source);
  const snapshot = {
    inlineProblems: queuedSnapshot.inlineProblems ?? [],
    droppedFiles: queuedSnapshot.droppedFiles ?? [],
    clipboardImages: queuedSnapshot.clipboardImages ?? [],
    nativePdfs: queuedSnapshot.nativePdfs ?? [],
    terminalSelection: queuedSnapshot.terminalSelection ?? null,
    issuesAttachment: queuedSnapshot.issuesAttachment,
    extensionContexts: queuedSnapshot.extensionContexts,
    attachedDiagnostics: queuedSnapshot.attachedDiagnostics
      ? queuedSnapshot.attachedDiagnostics
      : undefined,
  };
  const droppedFileIdentities = new Map<string, DroppedFile>();
  for (const sent of snapshot.droppedFiles) {
    const live = liveDroppedFiles.find(
      (file) => file.path === sent.path && areDroppedFilesEqual(file, sent)
    );
    if (live) droppedFileIdentities.set(sent.path, live);
  }
  const clipboardImageIdentities = new Map<string, ClipboardImage>();
  for (const sent of snapshot.clipboardImages) {
    const live = liveClipboardImages.find(
      (image) => image.id === sent.id && areClipboardImagesEqual(image, sent)
    );
    if (live) clipboardImageIdentities.set(sent.id, live);
  }
  const nativePdfIdentities = new Map<string, NativePdfAttachment>();
  for (const sent of snapshot.nativePdfs) {
    const live = liveNativePdfs.find((pdf) => pdf.id === sent.id && areNativePdfsEqual(pdf, sent));
    if (live) nativePdfIdentities.set(sent.id, live);
  }

  return {
    snapshot,
    inlineProblemIdentities: new Map(
      liveInlineProblems.map((reference) => [reference.id, reference])
    ),
    droppedFileIdentities,
    clipboardImageIdentities,
    nativePdfIdentities,
    terminalSelectionIdentity:
      snapshot.terminalSelection &&
      liveTerminalSelection &&
      areTerminalSelectionsEqual(snapshot.terminalSelection, liveTerminalSelection)
        ? liveTerminalSelection
        : null,
    attachedDiagnosticsIdentity:
      snapshot.attachedDiagnostics &&
      liveAttachedDiagnostics &&
      areAttachedDiagnosticsEqual(snapshot.attachedDiagnostics, liveAttachedDiagnostics)
        ? liveAttachedDiagnostics
        : null,
  };
}

function persistParkedAttachments(key: string, tray: DraftAttachments, changed: DraftAttachments) {
  if (changed.droppedFiles.length)
    writeStored(draftFilesKey(key), tray.droppedFiles.length ? tray.droppedFiles : null);
  if (changed.inlineProblems.length)
    writeStored(draftProblemsKey(key), tray.inlineProblems.length ? tray.inlineProblems : null);
  if (changed.clipboardImages.length)
    postMessage({
      type: 'composer/images-update',
      payload: { key: attachmentDraftKey(key), images: tray.clipboardImages },
    });
}

function clearCapturedComposerAttachments(
  captured: CapturedComposerAttachments,
  key: string
): ClearedComposerAttachments {
  const parked = appStore.defaultAppState.parkedDraft(key);
  const tray = parked ?? appStore.state;
  const cleared: ClearedComposerAttachments = {
    droppedFiles: [],
    clipboardImages: [],
    nativePdfs: [],
    terminalSelection: null,
    attachedDiagnostics: null,
    inlineProblems: [],
  };
  for (const sent of captured.snapshot.droppedFiles) {
    const current = tray.droppedFiles.find((file) => file.path === sent.path);
    if (
      !current ||
      current !== captured.droppedFileIdentities.get(sent.path) ||
      !areDroppedFilesEqual(current, sent)
    ) {
      continue;
    }
    cleared.droppedFiles.push(sent);
    if (parked) parked.droppedFiles = parked.droppedFiles.filter((file) => file !== current);
    else composerStore.removeContextFile(current.path);
  }

  for (const sent of captured.snapshot.clipboardImages) {
    const current = tray.clipboardImages.find((image) => image.id === sent.id);
    // Storage can finish after capture without changing the attached image.
    const storedSnapshot = { ...sent, contextFile: sent.contextFile ?? current?.contextFile };
    if (
      !current ||
      current !== captured.clipboardImageIdentities.get(sent.id) ||
      !areClipboardImagesEqual(current, storedSnapshot)
    ) {
      continue;
    }
    cleared.clipboardImages.push(storedSnapshot);
    if (parked)
      parked.clipboardImages = parked.clipboardImages.filter((image) => image !== current);
    else composerStore.removeSentClipboardImage(current.id);
  }

  for (const sent of captured.snapshot.nativePdfs) {
    const current = tray.nativePdfs.find((pdf) => pdf.id === sent.id);
    if (
      !current ||
      current !== captured.nativePdfIdentities.get(sent.id) ||
      !areNativePdfsEqual(current, sent)
    ) {
      continue;
    }
    cleared.nativePdfs.push(sent);
    if (parked) parked.nativePdfs = parked.nativePdfs.filter((pdf) => pdf !== current);
    else composerStore.removeNativePdf(current.id);
  }

  const removedProblemIds = new Set<string>();
  for (const sent of captured.snapshot.inlineProblems) {
    const current = tray.inlineProblems.find((reference) => reference.id === sent.id);
    if (
      current &&
      current === captured.inlineProblemIdentities.get(sent.id) &&
      JSON.stringify(current) === JSON.stringify(sent)
    ) {
      cleared.inlineProblems.push(sent);
      removedProblemIds.add(sent.id);
    }
  }
  if (parked)
    parked.inlineProblems = parked.inlineProblems.filter((ref) => !removedProblemIds.has(ref.id));
  else if (removedProblemIds.size > 0)
    appStore.setState(
      storePath('inlineProblems', (references) =>
        references.filter((reference) => !removedProblemIds.has(reference.id))
      )
    );

  const currentTerminalSelection = tray.terminalSelection;
  const terminalSelectionCleared =
    !!captured.snapshot.terminalSelection &&
    currentTerminalSelection === captured.terminalSelectionIdentity &&
    areTerminalSelectionsEqual(currentTerminalSelection, captured.snapshot.terminalSelection);
  if (terminalSelectionCleared) {
    cleared.terminalSelection = captured.snapshot.terminalSelection;
    if (parked) parked.terminalSelection = null;
    else composerStore.clearTerminalSelection();
  }
  const currentAttachedDiagnostics = tray.attachedDiagnostics;
  if (
    captured.snapshot.attachedDiagnostics &&
    currentAttachedDiagnostics === captured.attachedDiagnosticsIdentity &&
    areAttachedDiagnosticsEqual(currentAttachedDiagnostics, captured.snapshot.attachedDiagnostics)
  ) {
    cleared.attachedDiagnostics = captured.snapshot.attachedDiagnostics;
    if (parked) parked.attachedDiagnostics = null;
    else composerStore.clearAttachedDiagnostics();
  }

  if (parked) persistParkedAttachments(key, parked, cleared);
  return cleared;
}

function commitClearedComposerAttachments(
  cleared: ClearedComposerAttachments,
  sentSessionId: string,
  key: string
) {
  const parked = appStore.defaultAppState.parkedDraft(key);
  const tray = parked ?? appStore.state;
  const removedFilePaths = cleared.droppedFiles
    .map((file) => file.path)
    .filter((path) => !tray.droppedFiles.some((file) => file.path === path));
  if (parked) {
    const terminal = !!cleared.terminalSelection && !parked.terminalSelection;
    if (removedFilePaths.length || terminal)
      postMessage({
        type: 'composer/draft-commit',
        payload: {
          key: attachmentDraftKey(key),
          sessionId: sentSessionId,
          paths: removedFilePaths,
          terminal,
        },
      });
    return;
  }

  if (removedFilePaths.length > 0) {
    if (appStore.state.droppedFiles.length === 0) {
      postMessage({ type: 'files/clear', payload: { sentSessionId } });
    } else {
      for (const path of removedFilePaths) {
        postMessage({ type: 'files/remove', payload: { path, sentSessionId } });
      }
    }
  }
  if (cleared.terminalSelection && !appStore.state.terminalSelection) {
    postMessage({ type: 'terminal-selection/clear' });
  }
}

export function restoreClearedComposerAttachments(
  cleared: ClearedComposerAttachments,
  key: string
) {
  const parked = appStore.defaultAppState.parkedDraft(key);
  if (parked) {
    for (const file of cleared.droppedFiles) {
      if (!parked.droppedFiles.some((current) => current.path === file.path))
        parked.droppedFiles.push(file);
    }
    for (const image of cleared.clipboardImages) {
      if (!parked.clipboardImages.some((current) => current.id === image.id))
        parked.clipboardImages.push(image);
    }
    for (const pdf of cleared.nativePdfs) {
      if (!parked.nativePdfs.some((current) => current.id === pdf.id)) parked.nativePdfs.push(pdf);
    }
    for (const problem of cleared.inlineProblems) {
      if (!parked.inlineProblems.some((current) => current.id === problem.id))
        parked.inlineProblems.push(problem);
    }
    parked.terminalSelection ??= cleared.terminalSelection;
    parked.attachedDiagnostics ??= cleared.attachedDiagnostics;
    persistParkedAttachments(key, parked, cleared);
    return;
  }
  const restored = cleared.inlineProblems.filter(
    (reference) => !appStore.state.inlineProblems.some((current) => current.id === reference.id)
  );
  if (restored.length > 0)
    appStore.setState(
      storePath('inlineProblems', [
        ...appStore.state.inlineProblems,
        ...cloneInlineProblems(restored),
      ])
    );
  for (const file of cleared.droppedFiles) {
    if (!appStore.state.droppedFiles.some((current) => current.path === file.path)) {
      composerStore.addContextFile({
        ...file,
        lineRanges: file.lineRanges?.map((range) => ({ ...range })),
      });
    }
  }
  for (const image of cleared.clipboardImages) {
    if (!appStore.state.clipboardImages.some((current) => current.id === image.id)) {
      composerStore.addClipboardImage({ ...image });
    }
  }
  for (const pdf of cleared.nativePdfs) {
    if (!appStore.state.nativePdfs.some((current) => current.id === pdf.id)) {
      composerStore.addNativePdf({ ...pdf });
    }
  }
  if (cleared.terminalSelection && !appStore.state.terminalSelection) {
    composerStore.setTerminalSelection({ ...cleared.terminalSelection });
  }
  if (cleared.attachedDiagnostics && !appStore.state.attachedDiagnostics) {
    appStore.setState(
      storePath('attachedDiagnostics', {
        diagnostics: cleared.attachedDiagnostics.diagnostics.map((diagnostic) => ({
          ...diagnostic,
        })),
        total: cleared.attachedDiagnostics.total,
        inline: cleared.attachedDiagnostics.inline,
      })
    );
  }
}

function areDroppedFilesEqual(left: DroppedFile, right: DroppedFile) {
  if (
    left.path !== right.path ||
    left.relativePath !== right.relativePath ||
    left.type !== right.type ||
    (left.attachmentSequence ?? getContextFileAttachmentSequence(left.path)) !==
      (right.attachmentSequence ?? getContextFileAttachmentSequence(right.path))
  ) {
    return false;
  }
  const leftRanges = left.lineRanges ?? [];
  const rightRanges = right.lineRanges ?? [];
  return (
    leftRanges.length === rightRanges.length &&
    leftRanges.every(
      (range, index) =>
        range.startLine === rightRanges[index]?.startLine &&
        range.endLine === rightRanges[index]?.endLine
    )
  );
}

function areClipboardImagesEqual(left: ClipboardImage, right: ClipboardImage) {
  return (
    left.id === right.id &&
    left.url === right.url &&
    left.mime === right.mime &&
    left.filename === right.filename &&
    left.size === right.size &&
    left.contentKey === right.contentKey &&
    left.contextFile?.path === right.contextFile?.path &&
    left.contextFile?.relativePath === right.contextFile?.relativePath &&
    (left.attachmentSequence ?? getClipboardImageAttachmentSequence(left.id)) ===
      (right.attachmentSequence ?? getClipboardImageAttachmentSequence(right.id))
  );
}

function areNativePdfsEqual(left: NativePdfAttachment, right: NativePdfAttachment) {
  return (
    left.id === right.id &&
    left.url === right.url &&
    left.mime === right.mime &&
    left.filename === right.filename &&
    left.size === right.size &&
    left.contextFile?.path === right.contextFile?.path &&
    left.contextFile?.relativePath === right.contextFile?.relativePath &&
    (left.attachmentSequence ?? getNativePdfAttachmentSequence(left.id)) ===
      (right.attachmentSequence ?? getNativePdfAttachmentSequence(right.id))
  );
}

function areTerminalSelectionsEqual(
  left: { text: string; terminalName: string } | null,
  right: { text: string; terminalName: string } | null
) {
  return !!left && !!right && left.text === right.text && left.terminalName === right.terminalName;
}

function areAttachedDiagnosticsEqual(
  left: AttachedDiagnostics | null,
  right: AttachedDiagnostics | null
) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function areWorkspaceTargetsEqual(
  left: SessionWorkspaceTarget | undefined,
  right: SessionWorkspaceTarget | undefined
) {
  if (!left || !right) return left === right;
  return (
    left.scope === right.scope &&
    ((left.directory === null && right.directory === null) ||
      isSameWorkspacePath(left.directory, right.directory))
  );
}

type OpeningSession = {
  draftGeneration: number;
  workspaceGeneration: number;
  workspaceTarget?: SessionWorkspaceTarget;
  sessionId?: string;
  owner?: Readonly<{ sessionId: string | null }>;
  // null means admitted. On failure carry the unsent texts to the last draft owner.
  admission?: Promise<readonly string[] | null>;
  waitingMessageId?: string;
};

export class SessionSendOperations {
  private readonly openingSessions = new Set<OpeningSession>();
  constructor(private readonly deps: StateBoundSendDependencies) {}

  private openingSessionForSend(
    targetSessionId: string | null,
    draftGeneration: number,
    workspaceGeneration: number,
    workspaceTarget?: SessionWorkspaceTarget
  ): OpeningSession | undefined {
    for (const opening of this.openingSessions) {
      if (opening.workspaceGeneration !== workspaceGeneration) continue;
      if (targetSessionId) {
        // Activation can publish the new ID before createSession returns.
        if (opening.sessionId === targetSessionId) return opening;
        if (
          !opening.sessionId &&
          opening.draftGeneration === draftGeneration &&
          opening.owner?.sessionId === targetSessionId
        ) {
          return opening;
        }
      } else if (
        !opening.sessionId &&
        opening.draftGeneration === draftGeneration &&
        areWorkspaceTargetsEqual(opening.workspaceTarget, workspaceTarget)
      ) {
        return opening;
      }
    }
    if (targetSessionId) return;
    const owner = appStore.defaultAppState.currentDraftOwner();
    const opening: OpeningSession = {
      draftGeneration,
      workspaceGeneration,
      workspaceTarget,
      owner: owner.sessionId === null ? owner : undefined,
    };
    this.openingSessions.add(opening);
    return opening;
  }

  readonly prepareSendMessage = (text: string, options?: SessionSendOptions) => {
    const activeSessionId = appStore.state.activeSessionId;
    const targetSessionId =
      options?.targetSessionId !== undefined ? options.targetSessionId : activeSessionId;
    const defaultPermissionMode = permissionsStore.getPermissionModeForSession(null);
    const selectedAgent =
      options?.agent ??
      (targetSessionId === activeSessionId
        ? appStore.state.selectedAgent
        : (routingStore.getSelectedAgentForSession(targetSessionId) ??
          appStore.state.selectedAgent));
    const sessionSelectedModel = routingStore.getSelectedModelForSession(targetSessionId);
    const selectedModel =
      options?.selectedModel ?? sessionSelectedModel ?? appStore.state.selectedModel;
    const modelVariantSelections = { ...appStore.state.modelVariantSelections };
    const explicitDefaultModel = options?.selectedModel ?? sessionSelectedModel;
    if (explicitDefaultModel && !explicitDefaultModel.variant) {
      modelVariantSelections[
        getModelVariantSelectionKey(explicitDefaultModel.providerID, explicitDefaultModel.modelID)
      ] = null;
    }
    // Capture the displayed reasoning choice before session creation can turn
    // an absent variant into an explicit session default.
    // Preparation must fail before an edit deletes the original history.
    const queuedContext = options?.queuedContext;
    const queuedModel = queuedContext?.editorContext.queuedModel;
    const providers = queuedModel
      ? applyQueuedModelCapabilities([...appStore.state.providers], queuedModel)
      : [...appStore.state.providers];
    const capturedSelectedModel = resolveComposerSendModel({
      selectedModel,
      providers,
      providerDefaults: appStore.state.providerDefaults,
      modelVariantSelections,
    });
    const draftOwner = appStore.defaultAppState.currentDraftOwner();
    const capturedAttachments = captureComposerAttachments(options?.queuedAttachments);
    if (!appStore.state.autoAttachActiveFile && queuedContext?.currentDocumentEnabled) {
      const activePath = queuedContext.editorContext.activeFile?.path;
      const autoAttachedPath = queuedContext.autoAttachedFilePath;
      const ranges = getSelectionRangesFromEditorContext(queuedContext.editorContext.selection);
      capturedAttachments.snapshot.droppedFiles = capturedAttachments.snapshot.droppedFiles.filter(
        (file) =>
          !isSamePath(file.path, autoAttachedPath ?? activePath) ||
          (!autoAttachedPath &&
            (file.attachmentSequence !== undefined ||
              JSON.stringify(file.lineRanges ?? []) !== JSON.stringify(ranges)))
      );
    }
    const sourceEditorContext =
      options?.queuedContext?.editorContext ?? appStore.state.editorContext;
    const capturedComposerState: ComposerState = {
      selectedAgent,
      selectedModel: capturedSelectedModel ? { ...capturedSelectedModel } : null,
      providers,
      providerDefaults: { ...appStore.state.providerDefaults },
      modelVariantSelections,
      editorContext: {
        ...sourceEditorContext,
        databaseContext: cloneDatabaseContext(sourceEditorContext.databaseContext),
        extensionContexts: cloneExtensionContexts(sourceEditorContext.extensionContexts),
        workspaceFolders: sourceEditorContext.workspaceFolders?.map((folder) => ({ ...folder })),
        activeFile: sourceEditorContext.activeFile ? { ...sourceEditorContext.activeFile } : null,
        selection: sourceEditorContext.selection ? { ...sourceEditorContext.selection } : null,
        editorText: sourceEditorContext.editorText
          ? {
              ...sourceEditorContext.editorText,
              range: { ...sourceEditorContext.editorText.range },
            }
          : sourceEditorContext.editorText,
        diagnostics: sourceEditorContext.diagnostics.map((diagnostic) => ({
          ...diagnostic,
        })),
      },
      ...capturedAttachments.snapshot,
      issuesEnabled: options?.queuedContext?.issuesEnabled ?? appStore.state.issuesEnabled,
      autoAttachProblems: appStore.state.autoAttachProblems,
      autoAttachActiveFile: appStore.state.autoAttachActiveFile,
      allAgents: appStore.state.allAgents.map((agent) => ({
        ...agent,
        model: agent.model ? { ...agent.model } : undefined,
      })),
      visionDelegationAvailable: options?.queuedContext?.visionDelegationAvailable,
    };
    const currentDocumentEnabled =
      options?.queuedContext?.currentDocumentEnabled ??
      composerStore.getCurrentDocumentEnabled(targetSessionId);
    const ensureSessionPermission = this.deps.ensureSessionPermission;
    const draftGeneration = getNewChatDraftGeneration();
    const workspaceGeneration = this.deps.getWorkspaceGeneration?.() ?? 0;
    const newSessionWorkspace = options?.newSessionWorkspace
      ? { ...options.newSessionWorkspace }
      : undefined;
    let clearedAttachments: ClearedComposerAttachments | null = null;
    const clearAttachments = () => {
      clearedAttachments ??= clearCapturedComposerAttachments(capturedAttachments, draftOwner.key);
    };
    const restoreAttachments = () => {
      if (!clearedAttachments) return;
      restoreClearedComposerAttachments(clearedAttachments, draftOwner.key);
      clearedAttachments = null;
    };
    const messageId = options?.messageId ?? createOpenCodeMessageID();
    const send = (
      beforeOptimisticPublish?: () => void,
      opening?: OpeningSession,
      onAdmitted?: () => void
    ) =>
      sendMessageWithDependencies(
        {
          getActiveSessionId: () => appStore.state.activeSessionId,
          getDefaultPermissionMode: () => defaultPermissionMode,
          getSelectedAgent: () => selectedAgent,
          applySelectedAgentForSession: (agent, sessionId) =>
            routingStore.setSelectedAgent(agent, { sessionId, persistGlobal: false }),
          createSession: async (initialPermissionMode) => {
            if (!opening) throw new Error('Missing session creation for new chat');
            if (opening.sessionId) return opening.sessionId;
            const id = await this.deps.createSession(
              initialPermissionMode,
              newSessionWorkspace,
              capturedComposerState.selectedModel
            );
            if (id) opening.sessionId = id;
            return id;
          },
          onAdmitted,
          ensureSessionPermission,
          clearPendingAbort: this.deps.clearPendingAbort,
          syncSessionMcps: this.deps.syncSessionMcps,
          buildSendPayload: (sessionId, nextText, nextOptions) =>
            buildSessionSendBody(
              capturedComposerState,
              sessionId,
              nextText,
              () => currentDocumentEnabled,
              nextOptions
            ),
          requestMessageListScrollToBottom: uiStore.requestMessageListScrollToBottom,
          startLoading: uiStore.startLoading,
          setError: uiStore.setError,
          applyEffectiveModel: options?.preserveModelSelection
            ? () => {}
            : (model, sessionId) =>
                routingStore.setSelectedModel(model, {
                  sessionId,
                  persistGlobal: false,
                  protectDuringTurn: true,
                }),
          resetTodoSync: this.deps.resetTodoSync,
          clearTodos: composerStore.clearTodos,
          clearSessionUsageLimit: clearSessionUsageLimitForSessionTree,
          setSessionFailed: sessionStore.setSessionFailed,
          beforeOptimisticPublish,
          appendOptimisticMessage: appendOptimisticMessageToActiveSession,
          removeOptimisticMessage: removeOptimisticMessageFromActiveSession,
          sendAsync: this.deps.sendAsync,
          getMessageCount: this.deps.getMessageCount,
          clearDroppedFiles: composerStore.clearDroppedFiles,
          clearTerminalSelection: composerStore.clearTerminalSelection,
          clearClipboardImages: composerStore.clearClipboardImages,
          postFilesClear: () => postMessage({ type: 'files/clear' }),
          postTerminalSelectionClear: () => postMessage({ type: 'terminal-selection/clear' }),
          clearSentComposerAttachments: clearAttachments,
          commitSentComposerAttachments: (sentSessionId) => {
            if (!clearedAttachments) return;
            const imagePaths = [
              ...clearedAttachments.clipboardImages,
              ...clearedAttachments.nativePdfs,
            ].flatMap((attachment) =>
              attachment.contextFile ? [attachment.contextFile.path] : []
            );
            if (imagePaths.length > 0) {
              postMessage({
                type: 'images/release',
                payload: { paths: imagePaths, deferred: true, sessionId: sentSessionId },
              });
            }
            commitClearedComposerAttachments(clearedAttachments, sentSessionId, draftOwner.key);
            clearedAttachments = null;
          },
          restoreSentComposerAttachments: restoreAttachments,
          syncSession: this.deps.syncSession,
          syncSessionMessages: this.deps.syncSessionMessages,
          recheckSessionStatus: this.deps.recheckSessionStatus,
          isSessionRunning: this.deps.isSessionRunning,
          setSessionStatusEntry: this.deps.setSessionStatusEntry,
          stopLoading: uiStore.stopLoading,
          shouldClearComposerAfterSend: () => !options?.preserveComposer,
        },
        text,
        { ...options, targetSessionId, messageId }
      );
    const submit = async (beforeOptimisticPublish?: () => void) => {
      const opening = this.openingSessionForSend(
        targetSessionId,
        draftGeneration,
        workspaceGeneration,
        newSessionWorkspace
      );
      if (!opening) return send(beforeOptimisticPublish);
      const previous = opening.admission;
      // A fresh send after Stop still shares creation, but it does not inherit
      // a cancelled predecessor's draft rollback.
      const afterStop = opening.waitingMessageId && promptStopped(opening.waitingMessageId);
      opening.waitingMessageId = messageId;

      // Reserve a position before awaiting creation or permission/MCP checks. The
      // next prompt may start once the server accepts this one, before history sync.
      let release!: (failed: readonly string[] | null) => void;
      const admission = new Promise<readonly string[] | null>((resolve) => {
        release = resolve;
      });
      opening.admission = admission;
      let settled = false;
      const finish = (failed: readonly string[] | null) => {
        settled = true;
        if (opening.admission === admission) this.openingSessions.delete(opening);
        release(failed);
      };
      let blocked: readonly string[] | null = null;
      try {
        if ((options?.detachComposer || previous) && !options?.preserveComposer) clearAttachments();
        if (previous) {
          blocked = await previous;
          if (afterStop) blocked = null;
          if (blocked) {
            options?.onBlockedByEarlierSend?.(blocked);
            return false;
          }
          if ((this.deps.getWorkspaceGeneration?.() ?? 0) !== workspaceGeneration) return false;
        }
        return await send(beforeOptimisticPublish, opening, () => finish(null));
      } finally {
        if (!settled) {
          finish([...(blocked ?? []), text]);
          restoreAttachments();
        }
      }
    };
    return async (beforeOptimisticPublish?: () => void) => {
      const finish = beginPrompt(messageId, targetSessionId);
      try {
        const sent = await submit(beforeOptimisticPublish);
        if (!sent && promptStopped(messageId)) options?.onStopped?.();
        return sent;
      } finally {
        finish();
      }
    };
  };

  readonly sendMessage = async (text: string, options?: SessionSendOptions) => {
    let send: ReturnType<SessionSendOperations['prepareSendMessage']>;
    try {
      send = this.prepareSendMessage(text, options);
    } catch (error) {
      uiStore.setError(error instanceof Error ? error.message : String(error));
      return false;
    }
    return await send(options?.onOptimisticPublish);
  };

  readonly retryMessage = async (messageId: string, sessionId = appStore.state.activeSessionId) => {
    await retryMessageWithDependencies(
      {
        getActiveSessionId: () => appStore.state.activeSessionId,
        hasAssistantMessage: (targetMessageId) =>
          appStore.state.messages.some(
            (entry) => entry.info.role === 'assistant' && entry.info.id === targetMessageId
          ),
        startLoading: uiStore.startLoading,
        setError: uiStore.setError,
        clearPendingAbort: this.deps.clearPendingAbort,
        clearSessionUsageLimit: clearSessionUsageLimitForSessionTree,
        setSessionFailed: sessionStore.setSessionFailed,
        resendMessage: async (targetSessionId, targetMessageId) => {
          const assistant = appStore.state.messages.find(
            (entry) => entry.info.id === targetMessageId && entry.info.sessionID === targetSessionId
          )?.info;
          const original =
            assistant?.role === 'assistant'
              ? appStore.state.messages.find(
                  (entry) =>
                    entry.info.id === assistant.parentID && entry.info.sessionID === targetSessionId
                )
              : undefined;
          if (!original || original.info.role !== 'user') {
            throw new Error('The original request is not loaded. Reopen the session and retry.');
          }
          const originalInfo = original.info;
          const parts = original.parts
            .filter(
              (part) =>
                part.type === 'text' ||
                part.type === 'file' ||
                part.type === 'agent' ||
                part.type === 'subtask'
            )
            .map(({ id: _id, sessionID: _sessionID, messageID: _messageID, ...part }) => part);
          // V2 prompts have no model of their own, so a loaded one can be blank. The failed
          // answer usually names it. Failures without an answer leave only the composer's choice.
          const model =
            parseSelectedModel(original.info.model) ??
            parseSelectedModel(
              assistant?.role === 'assistant'
                ? {
                    providerID: assistant.providerID,
                    modelID: assistant.modelID,
                    variant: assistant.variant,
                  }
                : null
            ) ??
            resolveComposerSendModel(appStore.state);
          // An answer has no draft, so its unconfirmed retry is kept under the answer's ID.
          const retryKey = `retry:${targetMessageId}`;
          const earlierRetry = findUnconfirmedSend(retryKey, targetSessionId);
          const messageID = earlierRetry
            ? resendMessageId(earlierRetry.messageId)
            : createOpenCodeMessageID();
          const finish = beginPrompt(messageID, targetSessionId);
          try {
            if (
              earlierRetry &&
              (await promptWasAdmitted(targetSessionId, earlierRetry.messageId, targetMessageId))
            ) {
              forgetUnconfirmedSend(retryKey);
              await Promise.allSettled([
                this.deps.syncSession(targetSessionId),
                this.deps.syncSessionMessages(targetSessionId),
                this.deps.recheckSessionStatus(targetSessionId),
              ]);
              return;
            }
            await this.deps.syncSessionMcps(targetSessionId);
            const stop = pendingStop(targetSessionId);
            if (stop) await stop.catch(() => {});
            if (promptStopped(messageID)) return;
            await sendRenewing(messageID, (sentID) => {
              trackUnconfirmedSend(retryKey, { sessionId: targetSessionId, messageId: sentID });
              return this.deps.sendAsync(targetSessionId, {
                messageID: sentID,
                parts,
                agent: originalInfo.agent,
                model: model ?? undefined,
                variant: model?.variant,
                followupTitle: originalInfo.followupTitle,
              });
            });
            forgetUnconfirmedSend(retryKey);
            if (promptStopped(messageID)) return;
          } finally {
            finish();
          }
          await Promise.all([
            this.deps.syncSession(targetSessionId),
            this.deps.recheckSessionStatus(targetSessionId),
          ]).catch(() => {});
        },
        stopLoading: uiStore.stopLoading,
      },
      messageId,
      sessionId
    );
  };

  readonly revalidateProviderAuth = () => {
    return revalidateProviderAuthWithDependencies({
      getActiveSessionId: () => appStore.state.activeSessionId,
      getMessages: () => appStore.state.messages,
      isSessionWorking: (sessionId) =>
        uiStore.isLoading() ||
        appStore.state.sessionStatus[sessionId]?.type === 'busy' ||
        appStore.state.sessionStatus[sessionId]?.type === 'retry',
      retryMessage: this.retryMessage,
    });
  };
}

export async function sendMessageWithDependencies(
  deps: {
    getActiveSessionId(): string | null;
    getDefaultPermissionMode(): PermissionMode;
    getSelectedAgent?(): string | null;
    applySelectedAgentForSession?(agent: string, sessionId: string): void;
    createSession(initialPermissionMode: PermissionMode): Promise<string | null>;
    ensureSessionPermission?(sessionId: string, options?: { directory?: string }): Promise<boolean>;
    clearPendingAbort(sessionId: string): void;
    syncSessionMcps(sessionId: string): Promise<void | boolean | object>;
    buildSendPayload(
      sessionId: string,
      text: string,
      options?: SessionSendOptions
    ): SessionSendPayload | null;
    requestMessageListScrollToBottom(targetMessageId?: string): void;
    startLoading(): void;
    setError(message: string | null): void;
    applyEffectiveModel(model: SelectedModel, sessionId: string): void;
    resetTodoSync(): void;
    clearTodos(): void;
    clearSessionUsageLimit(sessionId: string): void;
    setSessionFailed(sessionId: string, failed: boolean): void;
    beforeOptimisticPublish?(): void;
    onAdmitted?(): void;
    appendOptimisticMessage?(entry: OptimisticMessageEntry): void;
    removeOptimisticMessage?(messageId: string): void;
    sendAsync(
      sessionId: string,
      body: SessionSendBody,
      options?: { directory?: string }
    ): Promise<void | boolean | object>;
    getMessageCount(sessionId: string): number;
    clearDroppedFiles(): void;
    clearTerminalSelection(): void;
    clearClipboardImages(): void;
    postFilesClear(): void;
    postTerminalSelectionClear(): void;
    clearSentComposerAttachments?(): void;
    commitSentComposerAttachments?(sessionId: string): void;
    restoreSentComposerAttachments?(): void;
    syncSession(sessionId: string): Promise<void | boolean | object>;
    syncSessionMessages(sessionId: string): Promise<void | boolean | object>;
    recheckSessionStatus(sessionId: string): Promise<void | boolean | object>;
    isSessionRunning?(sessionId: string): Promise<boolean>;
    setSessionStatusEntry?(sessionId: string, status: SessionStatus): void;
    stopLoading(): void;
    shouldClearComposerAfterSend(): boolean;
    logError?(context: string, cause: unknown): void;
  },
  text: string,
  options?: SessionSendOptions
): Promise<boolean> {
  let sessionId =
    options?.targetSessionId !== undefined ? options.targetSessionId : deps.getActiveSessionId();
  const messageId = options?.messageId ?? createOpenCodeMessageID();
  if (promptStopped(messageId)) return false;
  if (!sessionId) {
    // Creating a session resets the active agent to the session default (e.g. build),
    // so capture the agent the user selected in the composer and re-apply it to the new
    // session - otherwise the first message in a fresh chat ignores the chosen agent.
    const intendedAgent = deps.getSelectedAgent?.() ?? null;
    const createdId = await deps.createSession(deps.getDefaultPermissionMode());
    if (!createdId || promptStopped(messageId)) return false;
    sessionId = createdId;
    if (intendedAgent && deps.getActiveSessionId() === sessionId) {
      deps.applySelectedAgentForSession?.(intendedAgent, sessionId);
    }
  }

  if (options?.wasAdmitted) {
    let admitted: boolean;
    try {
      admitted = await options.wasAdmitted();
    } catch (err) {
      if (deps.getActiveSessionId() === sessionId) {
        deps.setError(err instanceof Error ? err.message : 'Could not check the previous send');
      }
      return false;
    }
    if (admitted) {
      await finishAdmittedPrompt(deps, sessionId);
      return true;
    }
    if (promptStopped(messageId)) return false;
  }

  const isQueuedDispatch = !!options?.queuedMessageDispatch;
  const currentWorkspaceDirectory = appStore.state.editorContext.workspacePath;
  const isForeignQueuedDispatch =
    isQueuedDispatch &&
    !!options?.workspaceDirectory &&
    (!currentWorkspaceDirectory ||
      !isSameWorkspacePath(options.workspaceDirectory, currentWorkspaceDirectory));

  if (deps.ensureSessionPermission && !isQueuedDispatch) {
    const permitted = options?.workspaceDirectory
      ? await deps.ensureSessionPermission(sessionId, { directory: options.workspaceDirectory })
      : await deps.ensureSessionPermission(sessionId);
    if (!permitted || promptStopped(messageId)) return false;
  }

  if (!isQueuedDispatch) {
    await deps.syncSessionMcps(sessionId);
    if (promptStopped(messageId)) return false;
  }

  let sendPayload: SessionSendPayload | null;
  try {
    sendPayload = deps.buildSendPayload(sessionId, text, options);
  } catch (error) {
    deps.setError(error instanceof Error ? error.message : 'Could not capture message context');
    return false;
  }
  if (!sendPayload) return false;
  if (options?.validateBeforeSend && !(await options.validateBeforeSend())) return false;
  const stop = pendingStop(sessionId);
  if (stop) await stop.catch(() => {});
  if (promptStopped(messageId)) return false;
  deps.clearPendingAbort(sessionId);
  const { body, effectiveModel, optimisticImages } = sendPayload;
  const sendBody = { ...body, messageID: messageId };
  if (options?.queuedMessageDispatch) {
    sendBody.queuedMessageDispatch = options.queuedMessageDispatch;
  }
  if (sendBody.variant === undefined) delete sendBody.variant;

  const expectsAssistantReply = !sendBody.noReply && sendBody.delivery !== 'steer';
  const isSteerDelivery = sendBody.delivery === 'steer';
  const buildOptimisticMessage = (id: string) =>
    createOptimisticUserMessage(
      sessionId,
      id,
      sendBody,
      sendBody.agent ?? deps.getSelectedAgent?.() ?? 'build',
      effectiveModel,
      options?.optimisticModel,
      optimisticImages
    );
  let optimisticMessage = buildOptimisticMessage(messageId);
  if (optimisticMessage) deps.beforeOptimisticPublish?.();
  if (expectsAssistantReply) {
    deps.setSessionFailed(sessionId, false);
    deps.setSessionStatusEntry?.(sessionId, { type: 'busy' });
  }
  if (expectsAssistantReply && deps.getActiveSessionId() === sessionId) {
    deps.startLoading();
  }
  if (deps.getActiveSessionId() === sessionId) deps.setError(null);
  if (effectiveModel && deps.getActiveSessionId() === sessionId) {
    deps.applyEffectiveModel(effectiveModel, sessionId);
  }

  deps.clearSessionUsageLimit(sessionId);
  // Steering continues the current turn and must not reattach a detached reader,
  // including when admission arrives after they scroll away from the pending steer.
  if (
    !isSteerDelivery &&
    deps.getActiveSessionId() === sessionId &&
    !options?.preserveScrollPosition
  ) {
    deps.requestMessageListScrollToBottom(
      expectsAssistantReply && optimisticMessage ? messageId : undefined
    );
  }
  if (optimisticMessage) {
    deps.appendOptimisticMessage?.(optimisticMessage);
  }

  const shouldClearComposer = deps.shouldClearComposerAfterSend();
  const canClearComposerBeforeSend =
    shouldClearComposer &&
    !!deps.clearSentComposerAttachments &&
    !!deps.commitSentComposerAttachments &&
    !!deps.restoreSentComposerAttachments;
  if (canClearComposerBeforeSend) deps.clearSentComposerAttachments?.();
  let onConfirmed = options?.onUnconfirmed?.({ sessionId, messageId });

  try {
    await sendRenewing(
      messageId,
      (messageID) => {
        const sent = { ...sendBody, messageID };
        return options?.workspaceDirectory
          ? deps.sendAsync(sessionId, sent, { directory: options.workspaceDirectory })
          : deps.sendAsync(sessionId, sent);
      },
      async (renewedId, previousId) => {
        if (options?.renewQueuedDispatch)
          sendBody.queuedMessageDispatch = await options.renewQueuedDispatch(renewedId);
        if (optimisticMessage) {
          deps.removeOptimisticMessage?.(previousId);
          optimisticMessage = buildOptimisticMessage(renewedId);
          if (optimisticMessage) deps.appendOptimisticMessage?.(optimisticMessage);
        }
        onConfirmed = options?.onUnconfirmed?.({ sessionId, messageId: renewedId });
      }
    );
    onConfirmed?.();
    deps.onAdmitted?.();
    if (shouldClearComposer) {
      if (canClearComposerBeforeSend) {
        deps.commitSentComposerAttachments?.(sessionId);
      } else if (deps.clearSentComposerAttachments) {
        deps.clearSentComposerAttachments();
      } else if (deps.getActiveSessionId() === sessionId) {
        deps.clearDroppedFiles();
        deps.clearTerminalSelection();
        deps.clearClipboardImages();
        deps.postFilesClear();
        deps.postTerminalSelectionClear();
      }
    }
    if (isForeignQueuedDispatch || promptStopped(messageId)) return true;
    const syncResults = await Promise.allSettled([
      deps.syncSession(sessionId),
      ...(isSteerDelivery ? [] : [deps.syncSessionMessages(sessionId)]),
      deps.recheckSessionStatus(sessionId),
    ]);
    if (isSteerDelivery) await retryPostSendMessageSync(deps, sessionId, true);
    if (deps.getMessageCount(sessionId) === 0) {
      if (optimisticMessage) deps.appendOptimisticMessage?.(optimisticMessage);
      await retryPostSendMessageSync(deps, sessionId);
    }
    const failures = syncResults.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    if (failures.length > 0) {
      for (const failure of failures) {
        deps.logError?.('postSendSync', failure.reason);
      }
      if (
        expectsAssistantReply &&
        failures.length === syncResults.length &&
        deps.getActiveSessionId() === sessionId
      ) {
        deps.stopLoading();
      }
    }
    return true;
  } catch (err) {
    if (canClearComposerBeforeSend) deps.restoreSentComposerAttachments?.();
    if (optimisticMessage) deps.removeOptimisticMessage?.(optimisticMessage.info.id);
    if (
      promptStopped(messageId) ||
      (err instanceof Error && err.message === STOPPED_BEFORE_ADMISSION)
    ) {
      const local = promptStopped(messageId);
      markPromptStopped(messageId);
      if (expectsAssistantReply && !local) {
        await deps
          .recheckSessionStatus(sessionId)
          .catch((error) => deps.logError?.('recheck stopped send', error));
      }
      return false;
    }
    // Another client's turn can still be running. Going idle would hide its Stop button.
    if (expectsAssistantReply && !(await deps.isSessionRunning?.(sessionId))) {
      deps.setSessionFailed(sessionId, true);
      deps.setSessionStatusEntry?.(sessionId, { type: 'idle' });
      if (deps.getActiveSessionId() === sessionId) deps.stopLoading();
    }
    const baseMessage = err instanceof Error ? err.message : 'Failed to send message';
    if (deps.getActiveSessionId() !== sessionId) return false;
    if (sendBody.model) {
      deps.setError(
        `Failed to send with ${sendBody.model.providerID}/${sendBody.model.modelID}: ${baseMessage}`
      );
      return false;
    }
    deps.setError(baseMessage);
    return false;
  }
}

async function finishAdmittedPrompt(
  deps: Pick<
    Parameters<typeof sendMessageWithDependencies>[0],
    | 'getActiveSessionId'
    | 'setError'
    | 'setSessionFailed'
    | 'shouldClearComposerAfterSend'
    | 'clearSentComposerAttachments'
    | 'commitSentComposerAttachments'
    | 'syncSession'
    | 'syncSessionMessages'
    | 'recheckSessionStatus'
    | 'logError'
  >,
  sessionId: string
) {
  deps.setSessionFailed(sessionId, false);
  if (deps.getActiveSessionId() === sessionId) deps.setError(null);
  if (deps.shouldClearComposerAfterSend()) {
    deps.clearSentComposerAttachments?.();
    deps.commitSentComposerAttachments?.(sessionId);
  }
  const results = await Promise.allSettled([
    deps.syncSession(sessionId),
    deps.syncSessionMessages(sessionId),
    deps.recheckSessionStatus(sessionId),
  ]);
  for (const result of results) {
    if (result.status === 'rejected') deps.logError?.('admittedPromptSync', result.reason);
  }
}

function clearSessionUsageLimitForSessionTree(sessionId: string) {
  const rootId = sessionStore.getSessionTreeRootId(sessionId) || sessionId;
  const sessionIds = sessionStore.getSessionTreeIds(rootId);
  for (const id of sessionIds.length > 0 ? sessionIds : [sessionId]) {
    sessionStore.setSessionUsageLimit(id, null);
  }
}

function appendOptimisticMessageToActiveSession(entry: OptimisticMessageEntry) {
  if (appStore.state.activeSessionId !== entry.info.sessionID) return;
  trackPendingOptimisticUserMessage(entry.info.sessionID, entry.info.id);
  appStore.setState(storePath('messages', (messages) => [...messages, entry]));
  appStore.defaultAppState.messageIndex.invalidate();
}

function removeOptimisticMessageFromActiveSession(messageId: string) {
  const optimisticEntry = appStore.state.messages.find((message) => message.info.id === messageId);
  if (optimisticEntry) {
    clearPendingOptimisticUserMessage(optimisticEntry.info.sessionID, messageId);
  }
  const nextMessages = appStore.state.messages.filter((entry) => entry.info.id !== messageId);
  if (nextMessages.length === appStore.state.messages.length) return;
  appStore.setState(storePath('messages', nextMessages));
  appStore.defaultAppState.messageIndex.invalidate();
}

function createOptimisticUserMessage(
  sessionId: string,
  messageId: string,
  body: SessionSendBody,
  agent: string,
  effectiveModel: SelectedModel | null,
  optimisticModelFallback?: SelectedModel,
  optimisticImages: OptimisticImage[] = []
): OptimisticMessageEntry | null {
  const model = body.model ?? effectiveModel ?? optimisticModelFallback;
  if (!model) return null;

  const created = Date.now();
  const parts = body.parts.flatMap((part, index): Part[] => {
    const id = `${messageId}-part-${index}`;
    if (part.type === 'text') {
      return [
        {
          id,
          sessionID: sessionId,
          messageID: messageId,
          type: 'text',
          text: part.text ?? '',
        },
      ];
    }
    if (part.type === 'file' && part.mime && part.url) {
      return [
        {
          id,
          sessionID: sessionId,
          messageID: messageId,
          type: 'file',
          mime: part.mime,
          filename: part.filename,
          url: part.url,
        },
      ];
    }
    return [];
  });
  parts.push(
    ...optimisticImages.map((image, index): Part => ({
      id: `${messageId}-optimistic-file-${index}`,
      sessionID: sessionId,
      messageID: messageId,
      type: 'file',
      mime: image.mime,
      filename: image.filename,
      url: image.url,
    }))
  );
  if (parts.length === 0) return null;

  const modelVariant = 'variant' in model && isString(model.variant) ? model.variant : undefined;
  const variant = body.variant ?? modelVariant;
  const optimisticModel = {
    providerID: model.providerID,
    modelID: model.modelID,
    variant: variant || undefined,
  };

  return {
    info: {
      id: messageId,
      sessionID: sessionId,
      role: 'user',
      pendingDelivery: body.delivery === 'steer' ? 'steer' : undefined,
      delivery: body.delivery,
      followupTitle: body.followupTitle,
      time: { created },
      agent,
      model: optimisticModel,
    },
    parts,
  };
}

export async function ensureSessionPermissionWithDependencies(
  deps: {
    loadSession(sessionId: string): Promise<Pick<Session, 'id' | 'metadata' | 'permission'>>;
    buildPermissionRules(mode: PermissionMode): PermissionRule[];
    getPermissionMode(sessionId: string): PermissionMode;
    updateSessionPermission(
      sessionId: string,
      input: { permission: PermissionRule[] }
    ): Promise<Session>;
    upsertSession(session: Session): void;
    setError(message: string): void;
  },
  sessionId: string
): Promise<boolean> {
  // Default mode has no rules of its own. Its resets belong to explicit mode changes.
  if (deps.getPermissionMode(sessionId) === 'default') return true;

  try {
    // V2 replaces the rules, so a needless update erases session-scoped Always approvals.
    // Listed sessions can omit their rules, and V2 does not report rule changes to this view.
    const installed = splitSessionPermissionRules(await deps.loadSession(sessionId));
    // The mode can change during the read. Never restore the rules of the previous one.
    const mode = deps.getPermissionMode(sessionId);
    if (mode === 'default' || (installed.mode === mode && installed.exact)) return true;
    const updated = await deps.updateSessionPermission(sessionId, {
      // Both APIs would otherwise drop or override the user's own rules.
      permission: [...deps.buildPermissionRules(mode), ...(installed.exact ? installed.own : [])],
    });
    deps.upsertSession(updated);
    return true;
  } catch (err) {
    deps.setError(err instanceof Error ? err.message : 'Failed to update permissions');
    return false;
  }
}

async function retryPostSendMessageSync(
  deps: {
    getMessageCount(sessionId: string): number;
    syncSessionMessages(sessionId: string): Promise<void | boolean | object>;
    logError?(context: string, cause: unknown): void;
  },
  sessionId: string,
  force = false
) {
  for (const delayMs of [250, 750]) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (!force && deps.getMessageCount(sessionId) > 0) return;
    try {
      await deps.syncSessionMessages(sessionId);
    } catch (err) {
      deps.logError?.('postSendMessageSyncRetry', err);
    }
  }
}

export async function retryMessageWithDependencies(
  deps: {
    getActiveSessionId(): string | null;
    hasAssistantMessage(messageId: string): boolean;
    startLoading(): void;
    setError(message: string | null): void;
    clearPendingAbort(sessionId: string): void;
    clearSessionUsageLimit(sessionId: string): void;
    setSessionFailed(sessionId: string, failed: boolean): void;
    resendMessage(sessionId: string, messageId: string): Promise<void | boolean | object>;
    stopLoading(): void;
  },
  messageId: string,
  sessionId: string | null
) {
  if (!sessionId || sessionId !== deps.getActiveSessionId()) return;
  if (!deps.hasAssistantMessage(messageId)) return;

  deps.startLoading();
  deps.setError(null);
  deps.clearPendingAbort(sessionId);
  deps.clearSessionUsageLimit(sessionId);
  deps.setSessionFailed(sessionId, false);

  try {
    await deps.resendMessage(sessionId, messageId);
  } catch (err) {
    deps.stopLoading();
    deps.setSessionFailed(sessionId, true);
    deps.setError(err instanceof Error ? err.message : 'Failed to retry message');
  }
}

export function revalidateProviderAuthWithDependencies(deps: {
  getActiveSessionId(): string | null;
  getMessages(): MessageEntry[];
  isSessionWorking(sessionId: string): boolean;
  retryMessage(messageId: string, sessionId: string): Promise<void | boolean | object>;
}) {
  const sessionId = deps.getActiveSessionId();
  if (!sessionId || deps.isSessionWorking(sessionId)) return false;

  const messages = deps.getMessages();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.info.sessionID !== sessionId) continue;
    if (message.info.role !== 'assistant' || !isProviderAuthFailure(message.info.error))
      return false;
    void deps.retryMessage(message.info.id, sessionId);
    return true;
  }

  return false;
}
