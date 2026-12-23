/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: VS Code URI values are established by the editor API before conversion. */
import * as vscode from 'vscode';
import { Buffer } from 'buffer';
import { randomUUID } from 'crypto';
import type {
  DroppedFile,
  ExtensionMessage,
  TerminalSelection,
  WebviewMessage,
} from '../shared/protocol';
import { areContextFilesEqual, mergeContextFile } from '../shared/context-files';
import { isSameWorkspacePath, normalizeWorkspaceIdentity } from '../shared/workspace-path';
import {
  MAX_NATIVE_PDF_TOTAL_BYTES,
  MAX_NATIVE_PDF_FILENAME_LENGTH,
  NATIVE_PDF_MIME,
  isPdfBytes,
  type NativePdfAttachment,
} from '../shared/native-pdf';
import type { DroppedFilesService } from './dropped-files-service';
import type { DroppedContentDirectory } from '../shared/dropped-content-policy';
import { getRelativePath } from './util/path';

type DraftContext = { files: DroppedFile[]; terminal: TerminalSelection | null };

export class SidebarProviderContextFiles {
  private readonly parked = new Map<string | null, DraftContext>();
  private active: DraftContext = { files: [], terminal: null };
  private owner: string | null = null;
  private onContextFilesChanged?: () => void;
  private clearGeneration = 0;
  private mutationSequence = 0;
  private readonly removedPaths = new Map<string, number>();

  constructor(private readonly droppedFilesService: DroppedFilesService) {}

  get draftKey() {
    return this.owner;
  }

  get draftTag() {
    return this.owner ? { draftKey: this.owner } : {};
  }

  selectDraft(key: string | null, adoptFrom?: string) {
    if (key === this.owner) return;
    if (adoptFrom === this.owner && !this.parked.has(key)) {
      this.owner = key;
      this.notifyContextFilesChanged();
      return;
    }
    // Pending file reads and picker results must not attach to the destination.
    this.clearGeneration++;
    this.removedPaths.clear();
    if (this.active.files.length || this.active.terminal) this.parked.set(this.owner, this.active);
    this.owner = key;
    this.active = this.parked.get(key) ?? { files: [], terminal: null };
    this.parked.delete(key);
    this.notifyContextFilesChanged();
  }

  commitDraft({
    key,
    sessionId,
    paths,
    terminal,
  }: Extract<WebviewMessage, { type: 'composer/draft-commit' }>['payload']) {
    const draft = key === this.owner ? this.active : this.parked.get(key);
    if (!draft) return;
    if (terminal) draft.terminal = null;
    const sent = new Set(paths.map(contextPathKey));
    const removed = draft.files.filter((file) => sent.has(contextPathKey(file.path)));
    draft.files = draft.files.filter((file) => !sent.has(contextPathKey(file.path)));
    for (const file of removed) this.droppedFilesService.retainOwnedFile(file.path, sessionId);
    void this.droppedFilesService.removeOwnedFiles(removed.map((file) => file.path));
    if (draft === this.active) this.notifyContextFilesChanged();
    else if (!draft.files.length && !draft.terminal) this.parked.delete(key);
  }

  clearAllDrafts() {
    this.clearContextFiles();
    const paths = [...this.parked.values()].flatMap((draft) =>
      draft.files.map((file) => file.path)
    );
    this.parked.clear();
    if (paths.length) void this.droppedFilesService.removeOwnedFiles(paths);
  }

  setOnContextFilesChanged(fn: () => void) {
    this.onContextFilesChanged = fn;
  }

  notifyContextFilesChanged() {
    this.onContextFilesChanged?.();
  }

  getContextFiles() {
    return this.active.files;
  }

  getTerminalSelection() {
    return this.active.terminal;
  }

  setTerminalSelection(selection: TerminalSelection | null) {
    this.active.terminal = selection;
  }

  clearContextFiles(sentSessionId?: string) {
    this.clearGeneration += 1;
    this.removedPaths.clear();
    const paths = this.active.files.map((file) => file.path);
    this.active.files = [];
    if (sentSessionId) {
      for (const path of paths) this.droppedFilesService.retainOwnedFile(path, sentSessionId);
    }
    void this.droppedFilesService.removeOwnedFiles(paths);
  }

  async handleDroppedContent(
    files: Array<{ name: string; content: string; size: number }>,
    post: (message: ExtensionMessage) => void,
    directory?: DroppedContentDirectory
  ) {
    const clearGeneration = this.clearGeneration;
    const startedAt = this.mutationSequence;
    const valid = await (directory
      ? this.droppedFilesService.fromContent(files, { directory })
      : this.droppedFilesService.fromContent(files));
    await this.applyPendingFiles(valid, clearGeneration, startedAt, post);
  }

  async handleDroppedPaths(paths: string[], post: (message: ExtensionMessage) => void) {
    const clearGeneration = this.clearGeneration;
    const startedAt = this.mutationSequence;
    const normalized = await this.droppedFilesService.fromPaths(paths);
    await this.applyPendingFiles(normalized, clearGeneration, startedAt, post);
  }

  removeContextFile(
    path: string,
    post: (message: ExtensionMessage) => void,
    sentSessionId?: string
  ) {
    const nextFiles = this.active.files.filter(
      (file) => file.path !== path && !isSameWorkspacePath(file.path, path)
    );
    if (nextFiles.length === this.active.files.length) return;
    this.removedPaths.set(contextPathKey(path), ++this.mutationSequence);
    this.active.files = nextFiles;
    if (sentSessionId) this.droppedFilesService.retainOwnedFile(path, sentSessionId);
    void this.droppedFilesService.removeOwnedFile(path);
    post({ type: 'files/removed', payload: { path }, ...this.draftTag });
    this.onContextFilesChanged?.();
  }

  async pickFiles(post: (message: ExtensionMessage) => void) {
    const clearGeneration = this.clearGeneration;
    const startedAt = this.mutationSequence;
    const result = await vscode.window.showOpenDialog({
      canSelectMany: true,
      canSelectFiles: true,
      canSelectFolders: true,
      title: 'Add files to context',
    });
    if (!result || result.length === 0) return;

    let pdfBytes = 0;
    let rejectedPdf = false;
    const files: Array<
      { type: 'pdf'; value: NativePdfAttachment } | { type: 'context'; value: DroppedFile }
    > = [];
    for (const uri of result) {
      try {
        const stat = await vscode.workspace.fs.stat(uri);
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
        const relativePath = getRelativePath(uri, workspaceFolder);
        if (!(stat.type & vscode.FileType.Directory) && uri.path.toLowerCase().endsWith('.pdf')) {
          const filename = uri.path.split('/').pop() || 'document.pdf';
          if (
            !Number.isSafeInteger(stat.size) ||
            stat.size <= 0 ||
            pdfBytes + stat.size > MAX_NATIVE_PDF_TOTAL_BYTES ||
            filename.length > MAX_NATIVE_PDF_FILENAME_LENGTH
          ) {
            rejectedPdf = true;
            continue;
          }
          const content = await vscode.workspace.fs.readFile(uri);
          if (!isPdfBytes(content) || content.byteLength !== stat.size) {
            rejectedPdf = true;
            continue;
          }
          pdfBytes += content.byteLength;
          files.push({
            type: 'pdf',
            value: {
              id: randomUUID(),
              url: `data:${NATIVE_PDF_MIME};base64,${Buffer.from(content).toString('base64')}`,
              mime: NATIVE_PDF_MIME,
              filename,
              size: content.byteLength,
              contextFile: {
                path: uri.fsPath,
                relativePath,
                type: 'file',
              },
            },
          });
          continue;
        }
        files.push({
          type: 'context',
          value: {
            path: uri.fsPath,
            relativePath,
            type: stat.type & vscode.FileType.Directory ? 'directory' : 'file',
          },
        });
      } catch {
        if (uri.path.toLowerCase().endsWith('.pdf')) rejectedPdf = true;
      }
    }

    // The webview assigns shared attachment sequences in arrival order.
    // Keep adjacent items batched so ordinary selections still use one message.
    const groups: Array<typeof files> = [];
    for (const file of files) {
      const previous = groups.at(-1);
      if (previous?.[0]?.type === file.type) previous.push(file);
      else groups.push([file]);
    }
    for (const group of groups) {
      if (group[0]?.type === 'pdf') {
        if (clearGeneration === this.clearGeneration)
          post({
            type: 'pdfs/picked',
            ...this.draftTag,
            payload: group.flatMap((file) => (file.type === 'pdf' ? [file.value] : [])),
          });
      } else {
        await this.applyPendingFiles(
          group.flatMap((file) => (file.type === 'context' ? [file.value] : [])),
          clearGeneration,
          startedAt,
          post
        );
      }
    }
    if (rejectedPdf && clearGeneration === this.clearGeneration) {
      void vscode.window.showWarningMessage(
        'Some PDFs could not be attached. PDFs need a PDF header, filenames of 512 characters or less, and a total size of 20 MiB or less.'
      );
    }
  }

  postContextFiles(post: (message: ExtensionMessage) => void) {
    if (this.active.files.length === 0) return;
    post({ type: 'files/dropped', payload: this.active.files, ...this.draftTag });
  }

  postDroppedFiles(
    files: Array<Pick<DroppedFile, 'path' | 'relativePath' | 'type'>>,
    post: (message: ExtensionMessage) => void
  ) {
    const updates: DroppedFile[] = [];
    for (const file of files) {
      const incoming = file as DroppedFile;
      const index = this.active.files.findIndex(
        (item) => item.path === incoming.path || isSameWorkspacePath(item.path, incoming.path)
      );
      if (index === -1) {
        this.active.files.push(incoming);
        updates.push(incoming);
        continue;
      }

      const merged = mergeContextFile(this.active.files[index], incoming);
      if (areContextFilesEqual(this.active.files[index]!, merged)) {
        continue;
      }
      this.active.files[index] = merged;
      updates.push(merged);
    }
    if (updates.length === 0) return;

    post({ type: 'files/dropped', payload: updates, ...this.draftTag });
    this.onContextFilesChanged?.();
  }

  private async applyPendingFiles(
    files: Array<Pick<DroppedFile, 'path' | 'relativePath' | 'type'>>,
    clearGeneration: number,
    startedAt: number,
    post: (message: ExtensionMessage) => void
  ) {
    if (clearGeneration !== this.clearGeneration) {
      await this.droppedFilesService.removeOwnedFiles(files.map((file) => file.path));
      return;
    }

    const accepted = files.filter(
      (file) => (this.removedPaths.get(contextPathKey(file.path)) ?? 0) <= startedAt
    );
    if (accepted.length !== files.length) {
      const acceptedPaths = new Set(accepted.map((file) => contextPathKey(file.path)));
      await this.droppedFilesService.removeOwnedFiles(
        files
          .filter((file) => !acceptedPaths.has(contextPathKey(file.path)))
          .map((file) => file.path)
      );
    }
    if (accepted.length > 0) this.postDroppedFiles(accepted, post);
  }
}

function contextPathKey(path: string): string {
  return normalizeWorkspaceIdentity(path) ?? path;
}
