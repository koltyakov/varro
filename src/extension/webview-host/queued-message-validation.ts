/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters -- This module is the webview I/O decoder and must inspect untrusted message representations. */
/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Webview assertions occur only after bounded structural validation. */
import { parseFollowupTitle } from '../../shared/followups';
import { isInlineProblemAttachment } from '../../shared/extension-message';
import {
  isSafePersistedSessionId,
  MAX_CLIPBOARD_IMAGES,
  MAX_CLIPBOARD_IMAGE_SIZE,
} from '../../shared/protocol';
import type { WebviewMessage } from '../../shared/protocol';
import { asRecord } from '../../shared/type-utils';
import type { UnknownRecord } from '../../shared/type-utils';
import { MAX_NATIVE_PDF_TOTAL_BYTES, isNativePdfAttachment } from '../../shared/native-pdf';
import {
  MAX_DROPPED_CONTENT_NAME_LENGTH,
  MAX_PATH_LENGTH,
  MAX_RALPH_ID_LENGTH,
  getBase64DecodedSize,
  getBoundedString,
  getSafeInteger,
} from './validation-utils';
import {
  MAX_API_BODY_SINGLE_STRING_BYTES,
  INVALID_JSON_VALUE,
  sanitizeApiRequestBody,
} from './api-body';

export function sanitizeQueuedMessages(
  value: unknown
): Extract<WebviewMessage, { type: 'queued-messages/update' }>['payload']['messages'] | null {
  if (!Array.isArray(value) || value.length > 1_000) return null;
  const withoutMedia: unknown[] = [];
  const imagesByIndex: NonNullable<ReturnType<typeof sanitizeClipboardImages>>[] = [];
  const pdfsByIndex: Array<
    Extract<
      WebviewMessage,
      { type: 'queued-messages/update' }
    >['payload']['messages'][number]['nativePdfs']
  > = [];
  let queuedPdfBytes = 0;
  for (const item of value) {
    const record = asRecord(item);
    if (!record) return null;
    const images = sanitizeClipboardImages(record.clipboardImages);
    if (!images) return null;
    const nativePdfs = record.nativePdfs === undefined ? [] : record.nativePdfs;
    if (!Array.isArray(nativePdfs)) return null;
    const validPdfs = nativePdfs.filter(isNativePdfAttachment);
    if (validPdfs.length !== nativePdfs.length) return null;
    queuedPdfBytes += validPdfs.reduce((total, pdf) => total + pdf.size, 0);
    if (queuedPdfBytes > MAX_NATIVE_PDF_TOTAL_BYTES) return null;
    const copy = { ...record };
    delete copy.nativePdfs;
    // Media has its own per-attachment limits, not the aggregate JSON text budget.
    copy.clipboardImages = [];
    withoutMedia.push(copy);
    pdfsByIndex.push(validPdfs);
    imagesByIndex.push(images);
  }
  const sanitized = sanitizeApiRequestBody(withoutMedia);
  if (sanitized === INVALID_JSON_VALUE || !Array.isArray(sanitized)) return null;
  const messages: Extract<
    WebviewMessage,
    { type: 'queued-messages/update' }
  >['payload']['messages'] = [];
  for (const [index, item] of sanitized.entries()) {
    const record = asRecord(item);
    if (!record || !isValidQueuedMessageRouting(record)) return null;
    messages.push({
      ...(record as unknown as (typeof messages)[number]),
      clipboardImages: imagesByIndex[index]!,
      nativePdfs: pdfsByIndex[index]!,
    });
  }
  return messages;
}

function isValidQueuedMessageRouting(record: UnknownRecord) {
  if (!isSafePersistedSessionId(record.id) || !isSafePersistedSessionId(record.sessionId)) {
    return false;
  }
  if (getBoundedString(record.text, MAX_API_BODY_SINGLE_STRING_BYTES, true) === null) return false;
  if (record.ownerViewId !== undefined && !isSafePersistedSessionId(record.ownerViewId))
    return false;
  if (record.messageId !== undefined && !isSafePersistedSessionId(record.messageId)) return false;
  if (record.agent !== undefined && !getBoundedString(record.agent, MAX_RALPH_ID_LENGTH))
    return false;
  if (record.paused !== undefined && typeof record.paused !== 'boolean') return false;
  if (record.heldAt !== undefined && !Number.isSafeInteger(record.heldAt)) return false;
  if (record.followupTitle !== undefined && !parseFollowupTitle(record.followupTitle)) return false;
  if (!Array.isArray(record.droppedFiles) || !Array.isArray(record.clipboardImages)) return false;
  if (record.attachedDiagnostics !== undefined && !asRecord(record.attachedDiagnostics))
    return false;
  if (
    record.inlineProblems !== undefined &&
    (!Array.isArray(record.inlineProblems) ||
      !record.inlineProblems.every(isInlineProblemAttachment))
  )
    return false;
  const queuedContext = asRecord(record.queuedContext);
  if (record.queuedContext !== undefined && !queuedContext) return false;
  if (
    queuedContext?.visionDelegationAvailable !== undefined &&
    typeof queuedContext.visionDelegationAvailable !== 'boolean'
  ) {
    return false;
  }
  if (record.terminalSelection === null) return true;
  const terminalSelection = asRecord(record.terminalSelection);
  return (
    !!terminalSelection &&
    getBoundedString(terminalSelection.text, MAX_API_BODY_SINGLE_STRING_BYTES, true) !== null &&
    !!getBoundedString(terminalSelection.terminalName, MAX_DROPPED_CONTENT_NAME_LENGTH)
  );
}

export function sanitizeClipboardImages(
  value: unknown
): Extract<WebviewMessage, { type: 'composer/images-update' }>['payload']['images'] | null {
  if (!Array.isArray(value) || value.length > MAX_CLIPBOARD_IMAGES) return null;
  const images: Extract<WebviewMessage, { type: 'composer/images-update' }>['payload']['images'] =
    [];
  for (const item of value) {
    const record = asRecord(item);
    const id = getBoundedString(record?.id, 512);
    const mime = getBoundedString(record?.mime, 256);
    const filename = getBoundedString(record?.filename, MAX_DROPPED_CONTENT_NAME_LENGTH);
    const size = getSafeInteger(record?.size);
    const url = getBoundedString(record?.url, MAX_API_BODY_SINGLE_STRING_BYTES);
    if (!id || !mime || !filename || size === null || !url || size > MAX_CLIPBOARD_IMAGE_SIZE)
      return null;
    const prefix = `data:${mime};base64,`;
    if (!url.startsWith(prefix) || getBase64DecodedSize(url.slice(prefix.length)) !== size)
      return null;
    const contentKey = getBoundedString(record?.contentKey, 512);
    const attachmentSequence = getSafeInteger(record?.attachmentSequence);
    const contextFile = parseClipboardImageContextFile(record?.contextFile);
    if (record?.contentKey !== undefined && !contentKey) return null;
    if (record?.attachmentSequence !== undefined && attachmentSequence === null) return null;
    if (record?.contextFile !== undefined && !contextFile) return null;
    const image: (typeof images)[number] = {
      id,
      url,
      mime,
      filename,
      size,
    };
    if (contentKey) image.contentKey = contentKey;
    if (attachmentSequence !== null) image.attachmentSequence = attachmentSequence;
    if (contextFile) image.contextFile = contextFile;
    images.push(image);
  }
  return images;
}

function parseClipboardImageContextFile(
  value: unknown
):
  | Extract<
      WebviewMessage,
      { type: 'composer/images-update' }
    >['payload']['images'][number]['contextFile']
  | null {
  const record = asRecord(value);
  const path = getBoundedString(record?.path, MAX_PATH_LENGTH);
  const relativePath = getBoundedString(record?.relativePath, MAX_PATH_LENGTH);
  return record?.type === 'file' &&
    path &&
    relativePath &&
    !path.includes('\0') &&
    !relativePath.includes('\0')
    ? { path, relativePath, type: 'file' }
    : null;
}
