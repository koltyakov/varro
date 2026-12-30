import { MAX_PASTED_TEXT_BYTES, pastedTextBytes } from '../../shared/pasted-text';
import { parseFollowupTitle } from '../../shared/followups';
import type {
  QueuedMessage,
  SelectedModel,
  SessionSelectedMcps,
  SessionSelectedModels,
} from './app-state-types';
import type {
  DesktopSessionPaneSide,
  DraftScope,
  DroppedFile,
  InitialWebviewState,
  PermissionMode,
  WebviewInstanceContext,
} from '../../shared/protocol';
import { isDesktopSessionPaneSide, isPermissionMode } from '../../shared/protocol';
import { isEditorContext, isEditorDiagnostic } from '../../shared/extension-message';
import { isInlineProblem, uniqueProblems } from './editor-problems';
import { MAX_NATIVE_PDF_TOTAL_BYTES, isNativePdfAttachment } from '../../shared/native-pdf';
import { normalizeWorkspaceIdentity } from '../../shared/workspace-path';
import { STORAGE_KEYS, readStored, writeStored } from './state-storage';
import { isDatabaseAttachment } from '../../shared/database-context';
import {
  asRecord,
  isBoolean,
  isNumber,
  isString,
  type UnknownRecord,
  isObject,
} from './runtime-values';

function asStoredRecord<T>(value: T): UnknownRecord | null {
  // SAFETY: The surrounding shape or discriminator check establishes the UnknownRecord contract used below.
  return value && isObject(value) && !Array.isArray(value) ? (value as UnknownRecord) : null;
}

function normalizeStoredString<T>(value: T): string | null {
  return isString(value) && value.length > 0 ? value : null;
}

function normalizeStoredStringArray<T>(value: T): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((item): item is string => normalizeStoredString(item) !== null);
}

function normalizeStoredSelectedModel<T>(value: T): SelectedModel | null {
  const record = asStoredRecord(value);
  const providerID = normalizeStoredString(record?.providerID);
  const modelID = normalizeStoredString(record?.modelID);
  if (!providerID || !modelID) return null;

  const variant = normalizeStoredString(record?.variant);
  return variant ? { providerID, modelID, variant } : { providerID, modelID };
}

function normalizeStoredRecord<T, V>(
  value: V,
  normalizeValue: (entry: UnknownRecord[string]) => T | null
): Record<string, T> {
  const record = asStoredRecord(value);
  if (!record) return {};

  const entries: Array<[string, T]> = [];
  for (const [key, entry] of Object.entries(record)) {
    if (!normalizeStoredString(key)) continue;
    const normalized = normalizeValue(entry);
    if (normalized !== null) entries.push([key, normalized]);
  }
  return Object.fromEntries(entries);
}

export function readStoredString(key: string): string | null {
  return normalizeStoredString(readStored<unknown>(key));
}

export function readStoredStringArray(key: string): string[] {
  return normalizeStoredStringArray(readStored<unknown>(key)) ?? [];
}

export function readStoredStringRecord(key: string): Record<string, string> {
  return normalizeStoredRecord(readStored<unknown>(key), normalizeStoredString);
}

export function readStoredNullableStringRecord(key: string): Record<string, string | null> {
  const record = asStoredRecord(readStored<unknown>(key));
  if (!record) return {};

  const entries: Array<[string, string | null]> = [];
  for (const [entryKey, value] of Object.entries(record)) {
    if (!normalizeStoredString(entryKey)) continue;
    if (value === null) {
      entries.push([entryKey, null]);
      continue;
    }
    const normalized = normalizeStoredString(value);
    if (normalized) entries.push([entryKey, normalized]);
  }
  return Object.fromEntries(entries);
}

export function readStoredSelectedModel(key: string): SelectedModel | null {
  return normalizeStoredSelectedModel(readStored<unknown>(key));
}

function getSelectedModelStorageKey(workspacePath: string | null | undefined): string {
  const workspaceIdentity = normalizeWorkspaceIdentity(workspacePath);
  return workspaceIdentity
    ? `${STORAGE_KEYS.selectedModel}:${workspaceIdentity}`
    : STORAGE_KEYS.selectedModel;
}

export function readStoredSelectedModelForWorkspace(
  workspacePath: string | null | undefined
): SelectedModel | null {
  return readStoredSelectedModel(getSelectedModelStorageKey(workspacePath));
}

export function writeStoredSelectedModelForWorkspace(
  workspacePath: string | null | undefined,
  model: SelectedModel | null
) {
  writeStored(getSelectedModelStorageKey(workspacePath), model);
}

export function readStoredSelectedModels(key: string): SessionSelectedModels {
  return normalizeStoredRecord(readStored<unknown>(key), normalizeStoredSelectedModel);
}

export function readStoredStringArrayRecord(key: string): SessionSelectedMcps {
  return normalizeStoredRecord(readStored<unknown>(key), normalizeStoredStringArray);
}

export function readStoredBooleanRecord(key: string): Record<string, boolean> {
  return normalizeStoredRecord(readStored<unknown>(key), (value) =>
    isBoolean(value) ? value : null
  );
}

export function readStoredPermissionModes(key: string): Record<string, PermissionMode> {
  return normalizeStoredRecord(readStored<unknown>(key), normalizeStoredPermissionMode);
}

function normalizeStoredPermissionMode<T>(value: T): PermissionMode | null {
  if (value === 'edits') return 'default';
  return isPermissionMode(value) ? value : null;
}

export function queuedEditKey(scope: DraftScope) {
  return scope === 'perSession'
    ? `${STORAGE_KEYS.inputDraft}:queuedEdit`
    : STORAGE_KEYS.queuedMessageEdit;
}

export function readStoredQueuedMessageEdit(
  scope: DraftScope = 'shared'
): { id: string; sessionId: string } | null {
  const record = asStoredRecord(readStored<unknown>(queuedEditKey(scope)));
  const id = normalizeStoredString(record?.id);
  const sessionId = normalizeStoredString(record?.sessionId);
  return id && sessionId ? { id, sessionId } : null;
}

function normalizeStoredAttachmentSequence<T>(value: T): number | undefined {
  return isNumber(value) && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function normalizeStoredClipboardImage<T>(
  value: T
): NonNullable<QueuedMessage['clipboardImages']>[number] | null {
  const record = asStoredRecord(value);
  const id = normalizeStoredString(record?.id);
  const url = normalizeStoredString(record?.url);
  const mime = normalizeStoredString(record?.mime);
  const filename = normalizeStoredString(record?.filename);
  if (
    !id ||
    !url ||
    !mime ||
    !filename ||
    !isNumber(record?.size) ||
    !Number.isFinite(record.size) ||
    record.size < 0
  ) {
    return null;
  }

  const image: NonNullable<QueuedMessage['clipboardImages']>[number] = {
    id,
    url,
    mime,
    filename,
    size: record.size,
  };
  const contentKey = normalizeStoredString(record.contentKey);
  if (contentKey) image.contentKey = contentKey;
  const attachmentSequence = normalizeStoredAttachmentSequence(record.attachmentSequence);
  if (attachmentSequence !== undefined) image.attachmentSequence = attachmentSequence;
  return image;
}

function normalizeStoredDroppedFile<T>(value: T): DroppedFile | null {
  const record = asStoredRecord(value);
  const path = normalizeStoredString(record?.path);
  const relativePath = normalizeStoredString(record?.relativePath);
  if (!path || !relativePath || (record?.type !== 'file' && record?.type !== 'directory')) {
    return null;
  }

  const file: DroppedFile = { path, relativePath, type: record.type };
  if (record.pastedText !== undefined) {
    if (
      file.type !== 'file' ||
      !isString(record.pastedText) ||
      pastedTextBytes(record.pastedText) > MAX_PASTED_TEXT_BYTES
    )
      return null;
    file.pastedText = record.pastedText;
  }
  if (file.type === 'file' && isDatabaseAttachment(record.database))
    file.database = { ...record.database };
  if (Array.isArray(record.lineRanges)) {
    file.lineRanges = record.lineRanges.flatMap((item) => {
      const range = asStoredRecord(item);
      const startLine = range?.startLine;
      const endLine = range?.endLine;
      return isNumber(startLine) &&
        isNumber(endLine) &&
        Number.isSafeInteger(startLine) &&
        Number.isSafeInteger(endLine) &&
        startLine >= 1 &&
        endLine >= startLine
        ? [{ startLine, endLine }]
        : [];
    });
  }
  const attachmentSequence = normalizeStoredAttachmentSequence(record.attachmentSequence);
  if (attachmentSequence !== undefined) file.attachmentSequence = attachmentSequence;
  return file;
}

export function readStoredDroppedFiles(key: string): DroppedFile[] {
  const value = readStored<unknown>(key);
  const files: DroppedFile[] = [];
  for (const item of Array.isArray(value) ? value : []) {
    const file = normalizeStoredDroppedFile(item);
    if (!file || files.some((existingFile) => existingFile.path === file.path)) continue;
    files.push(file);
  }
  return files;
}

function normalizeStoredTerminalSelection<T>(value: T): QueuedMessage['terminalSelection'] {
  const record = asStoredRecord(value);
  if (!isString(record?.text) || !isString(record.terminalName)) return null;
  return { text: record.text, terminalName: record.terminalName };
}

function normalizeStoredDiagnostics<T>(value: T): QueuedMessage['attachedDiagnostics'] {
  const record = asStoredRecord(value);
  if (!record || !Array.isArray(record.diagnostics)) return null;
  const valid = record.diagnostics.filter(isEditorDiagnostic);
  const diagnostics = uniqueProblems(valid).map((diagnostic) => ({
    ...diagnostic,
    relatedInformation: diagnostic.relatedInformation?.map((related) => ({ ...related })),
  }));
  if (diagnostics.length === 0) return null;
  const total =
    isNumber(record.total) && Number.isInteger(record.total)
      ? Math.max(diagnostics.length, record.total - (valid.length - diagnostics.length))
      : diagnostics.length;
  return { diagnostics, total, inline: record.inline === true ? true : undefined };
}

function normalizeStoredQueuedMessage<T>(value: T): QueuedMessage | null {
  const record = asStoredRecord(value);
  const id = normalizeStoredString(record?.id);
  const ownerViewId = normalizeStoredString(record?.ownerViewId);
  const messageId = normalizeStoredString(record?.messageId);
  const sessionId = normalizeStoredString(record?.sessionId);
  if (!id || !sessionId || !isString(record?.text)) return null;
  const agent = normalizeStoredString(record.agent);
  const droppedFiles = Array.isArray(record.droppedFiles)
    ? record.droppedFiles
        .map(normalizeStoredDroppedFile)
        .filter((file): file is DroppedFile => file !== null)
    : [];
  const clipboardImages = Array.isArray(record.clipboardImages)
    ? record.clipboardImages
        .slice(0, 5)
        .map(normalizeStoredClipboardImage)
        .filter(
          (image): image is NonNullable<QueuedMessage['clipboardImages']>[number] => image !== null
        )
    : [];
  const nativePdfs = Array.isArray(record.nativePdfs)
    ? record.nativePdfs.filter(isNativePdfAttachment)
    : [];
  if (nativePdfs.reduce((total, pdf) => total + pdf.size, 0) > MAX_NATIVE_PDF_TOTAL_BYTES) {
    nativePdfs.length = 0;
  }
  const terminalSelection = normalizeStoredTerminalSelection(record.terminalSelection);
  const attachedDiagnostics = normalizeStoredDiagnostics(record.attachedDiagnostics);
  const inlineProblems = Array.isArray(record.inlineProblems)
    ? record.inlineProblems.filter(isInlineProblem)
    : [];
  const queuedContextRecord = asStoredRecord(record.queuedContext);
  const queuedContext =
    queuedContextRecord &&
    isEditorContext(queuedContextRecord.editorContext) &&
    isBoolean(queuedContextRecord.currentDocumentEnabled)
      ? {
          editorContext: queuedContextRecord.editorContext,
          currentDocumentEnabled: queuedContextRecord.currentDocumentEnabled,
          autoAttachedFilePath: isString(queuedContextRecord.autoAttachedFilePath)
            ? queuedContextRecord.autoAttachedFilePath
            : undefined,
          issuesEnabled: isBoolean(queuedContextRecord.issuesEnabled)
            ? queuedContextRecord.issuesEnabled
            : undefined,
        }
      : undefined;
  if (
    record.text.trim().length === 0 &&
    droppedFiles.length === 0 &&
    clipboardImages.length === 0 &&
    nativePdfs.length === 0 &&
    !terminalSelection &&
    !attachedDiagnostics
  ) {
    return null;
  }

  return {
    id,
    ownerViewId: ownerViewId || undefined,
    messageId: messageId || undefined,
    sessionId,
    text: record.text,
    followupTitle: parseFollowupTitle(record.followupTitle) ?? undefined,
    agent: agent || undefined,
    paused: record.paused === true ? true : undefined,
    heldAt: isNumber(record.heldAt) ? record.heldAt : undefined,
    droppedFiles,
    clipboardImages,
    nativePdfs: nativePdfs.length > 0 ? nativePdfs : undefined,
    terminalSelection,
    attachedDiagnostics: attachedDiagnostics || undefined,
    inlineProblems: inlineProblems.length > 0 ? inlineProblems : undefined,
    queuedContext,
  };
}

export function readStoredQueuedMessages<T>(hostValue?: T): QueuedMessage[] {
  const value = hostValue ?? readStored<unknown>(STORAGE_KEYS.queuedMessages);
  const ids = new Set<string>();
  const messages: QueuedMessage[] = [];
  for (const item of Array.isArray(value) ? value : []) {
    const message = normalizeStoredQueuedMessage(item);
    if (!message || ids.has(message.id)) continue;
    ids.add(message.id);
    messages.push(message);
  }
  // Media data URLs stay in host persistence; browser persistence is synchronous and size-sensitive.
  writeStored(
    STORAGE_KEYS.queuedMessages,
    messages.filter(
      (message) =>
        (message.clipboardImages?.length ?? 0) === 0 && (message.nativePdfs?.length ?? 0) === 0
    )
  );
  return messages;
}

export function readShowThinking(): boolean {
  const value = readStored<unknown>(STORAGE_KEYS.showThinking);
  return isBoolean(value) ? value : true;
}

export function readDesktopSessionPaneSide(
  initialWebviewState: Partial<InitialWebviewState> = readInitialWebviewState()
): DesktopSessionPaneSide {
  const side = initialWebviewState.desktopSessionPaneSide;
  return isDesktopSessionPaneSide(side) ? side : 'left';
}

export function resolveInitialDraftMode(
  permissionWorkspace: string | null,
  fallbackMode: PermissionMode
): PermissionMode {
  if (permissionWorkspace) {
    const modes = readStoredPermissionModes(STORAGE_KEYS.projectPermissionModes);
    const projectMode = modes[permissionWorkspace];
    if (Object.hasOwn(modes, permissionWorkspace) && isPermissionMode(projectMode)) {
      return projectMode;
    }
  }
  const storedMode = normalizeStoredPermissionMode(
    readStored<unknown>(STORAGE_KEYS.draftPermissionMode)
  );
  return storedMode ?? fallbackMode;
}

export function readInitialWebviewState(): Partial<InitialWebviewState> {
  const value = asRecord(window)?.__initialWebviewState;
  if (!isObject(value)) return {};
  // SAFETY: The host owns __initialWebviewState and supplies the InitialWebviewState protocol shape.
  const initialState = value as InitialWebviewState;
  return initialState;
}

export function readWebviewInstanceContext(): WebviewInstanceContext | null {
  return readInitialWebviewState().webviewContext ?? null;
}
