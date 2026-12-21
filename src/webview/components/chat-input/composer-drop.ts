import type { Setter } from 'solid-js';
import type { InitialWebviewState } from '../../../shared/protocol';
import { postMessage } from '../../lib/bridge';
import { currentDraftKey } from '../../lib/app-state';
import { showSessionActionFeedback } from '../chat/SessionActionFeedback';
import { QUEUED_MESSAGE_DRAG_TYPE } from './QueuedMessages';
import {
  MAX_DROPPED_CONTENT_FILES,
  MAX_DROPPED_CONTENT_FILE_BYTES,
  MAX_DROPPED_CONTENT_TOTAL_BYTES,
} from '../../../shared/dropped-content-policy';
import { NATIVE_PDF_MIME } from '../../../shared/native-pdf';
import {
  collectDroppedPaths,
  parseDroppedText,
  readFileAsBase64,
  readItemByType,
} from './drop-paths';
import { readDroppedDirectory } from './drop-directories';
import { logError } from '../../lib/log';

export function isRemoteExtensionHost() {
  return (
    // SAFETY: The surrounding shape or discriminator check establishes the typeof contract used below.
    (window as typeof window & { __initialWebviewState?: Partial<InitialWebviewState> })
      .__initialWebviewState?.remoteExtensionHost === true
  );
}

export function setAttachmentDropEffect(transfer: DataTransfer | null) {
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

export async function sendDroppedContent(droppedFiles: File[]) {
  if (droppedFiles.length === 0) return;
  const owner = currentDraftKey();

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
      if (owner !== currentDraftKey()) return;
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

export function isPdfFile(file: File) {
  return file.type === NATIVE_PDF_MIME || file.name.toLowerCase().endsWith('.pdf');
}
interface DropOptions {
  setIsDraggingOver: Setter<boolean>;
  attachNativePdfFiles: (files: File[], sequences?: ReadonlyMap<File, number>) => Promise<void>;
}
export function createComposerDrop(options: DropOptions) {
  const { setIsDraggingOver, attachNativePdfFiles } = options;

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
    const owner = currentDraftKey();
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
    if (owner !== currentDraftKey()) return;
    if (paths.length > 0) {
      postMessage({ type: 'files/drop', payload: { paths } });
      return;
    }
    for (const directory of directoryEntries) {
      try {
        const payload = await readDroppedDirectory(directory);
        if (owner !== currentDraftKey()) return;
        postMessage({ type: 'files/drop-content', payload });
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
    if (owner !== currentDraftKey()) return;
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
        if (owner !== currentDraftKey()) return;
        const uris = parseDroppedText(data);
        if (uris.length > 0) {
          postMessage({ type: 'files/drop', payload: { paths: uris } });
          return;
        }
      }
    }

    const plainText = await readItemByType(dataTransfer, 'text/plain');
    if (owner !== currentDraftKey()) return;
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
  return { isInternalDrag, handleDropEvent };
}
