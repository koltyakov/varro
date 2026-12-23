import { For, Show } from 'solid-js';
import type { ExtensionContext } from '../../../shared/extension-context';
import { showAttachmentDetails } from '../../host/extensions';
import type { ClipboardImage, NativePdfAttachment } from '../../lib/app-state-types';
import type { DroppedFile } from '../../../shared/protocol';
import { formatContextLineRanges } from '../../../shared/context-files';
import { databaseAttachmentDetail } from '../../../shared/database-context';
import { getDroppedFileLabel } from '../../lib/path-display';
import { AttachmentChip } from './AttachmentChip';
import { ProblemsTooltip } from '../ProblemsTooltip';
import { getProblemsSeverity } from '../../lib/editor-problems';
import {
  getFollowupAttachmentLabel,
  readFollowupAttachment,
} from '../../../shared/followup-attachment';
import { getChatAnnotationLabel, readChatAnnotation } from '../../../shared/chat-annotation';
import { AnnotationTooltip } from './AnnotationTooltip';

type AttachmentStripItem =
  | { type: 'active-context'; value: ActiveContextAttachment }
  | { type: 'issues'; value: number }
  | { type: 'terminal-selection'; value: TerminalSelectionAttachment }
  | { type: 'diagnostics'; value: { count: number; total: number } }
  | { type: 'file'; value: DroppedFile }
  | { type: 'clipboard-image'; value: ClipboardImage }
  | { type: 'native-pdf'; value: NativePdfAttachment };

type ActiveContextAttachment = {
  icon?: 'table';
  filename: string;
  lineRange: string | null;
};

type TerminalSelectionAttachment = {
  terminalName: string;
};

export function AttachmentStrip(props: {
  extensionContexts?: ExtensionContext[];
  activeContext: ActiveContextAttachment | null;
  activeContextEnabled: boolean;
  activeContextTitle: string | null;
  issueCount?: number;
  problemDetails?: string | null;
  issuesEnabled?: boolean;
  onToggleIssues?: () => void;
  terminalSelection: TerminalSelectionAttachment | null;
  diagnostics: { count: number; total: number } | null;
  files: DroppedFile[];
  clipboardImages: ClipboardImage[];
  nativePdfs: NativePdfAttachment[];
  nativePdfsSupported: boolean;
  clipboardImagesNeedVision: boolean;
  clipboardImagesExcludedReason?: string;
  onToggleActiveContext: () => void;
  onPinActiveContext?: () => void;
  onClearTerminalSelection: () => void;
  onClearDiagnostics: () => void;
  onRemoveFile: (path: string) => void;
  onRemoveClipboardImage: (id: string) => void;
  onRemoveNativePdf: (id: string) => void;
  onOpenFile?: (file: DroppedFile) => void;
  onPreviewImage?: (image: ClipboardImage) => void;
  imageError?: (id: string) => string | undefined;
  canPreviewImage?: (id: string) => boolean;
  canCompressImage?: (id: string) => boolean;
  imageCompressionHint?: (id: string) => string | undefined;
  onCompressImage?: (id: string, event: MouseEvent) => void;
}) {
  const orderedAttachments = (): AttachmentStripItem[] =>
    [
      ...(props.activeContext
        ? [{ type: 'active-context' as const, value: props.activeContext }]
        : []),
      ...(props.issueCount ? [{ type: 'issues' as const, value: props.issueCount }] : []),
      ...(props.terminalSelection
        ? [{ type: 'terminal-selection' as const, value: props.terminalSelection }]
        : []),
      ...(props.diagnostics ? [{ type: 'diagnostics' as const, value: props.diagnostics }] : []),
      ...props.files.map((file) => ({ type: 'file' as const, value: file })),
      ...props.clipboardImages.map((image) => ({ type: 'clipboard-image' as const, value: image })),
      ...props.nativePdfs.map((pdf) => ({ type: 'native-pdf' as const, value: pdf })),
    ].toSorted((a, b) => getAttachmentSequence(a) - getAttachmentSequence(b));

  return (
    <div
      class="chat-attachments-container"
      role="group"
      aria-label="Attachments"
      tabindex={0}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          event.currentTarget.focus({ preventScroll: true });
        }
      }}
    >
      <For each={props.extensionContexts}>
        {(context) => (
          <AttachmentChip
            label={context.label}
            icon={context.captured?.icon ?? 'file'}
            detail={showAttachmentDetails() ? context.captured?.detail : undefined}
            title={`${context.label}${context.captured?.detail ? ` · ${context.captured.detail}` : ''} · Click to ${props.activeContextEnabled ? 'disable' : 'enable'} current context`}
            disabled={!props.activeContextEnabled}
            toggle
            onClick={props.onToggleActiveContext}
          />
        )}
      </For>
      <For each={orderedAttachments()}>
        {(item) => {
          if (item.type === 'active-context') {
            return (
              <AttachmentChip
                label={item.value.filename}
                icon={item.value.icon}
                path={item.value.filename}
                detail={item.value.lineRange}
                disabled={!props.activeContextEnabled}
                title={props.activeContextTitle || item.value.filename}
                toggle
                onClick={props.onToggleActiveContext}
                onPin={item.value.icon === 'table' ? undefined : props.onPinActiveContext}
              />
            );
          }

          if (item.type === 'terminal-selection') {
            return (
              <AttachmentChip
                label={item.value.terminalName}
                detail="terminal"
                icon="terminal"
                title={`Terminal: ${item.value.terminalName}`}
                onRemove={props.onClearTerminalSelection}
              />
            );
          }

          if (item.type === 'issues') {
            return (
              <ProblemsTooltip
                text={props.problemDetails ?? null}
                action={
                  props.issuesEnabled === false
                    ? 'Not included in context. Click to enable.'
                    : 'Included in context. Click to disable.'
                }
              >
                <AttachmentChip
                  label="Problems"
                  detail={String(item.value)}
                  icon="warning"
                  severity={
                    props.problemDetails ? getProblemsSeverity(props.problemDetails) : undefined
                  }
                  disabled={props.issuesEnabled === false}
                  toggle
                  onClick={props.onToggleIssues}
                />
              </ProblemsTooltip>
            );
          }

          if (item.type === 'diagnostics') {
            return (
              <ProblemsTooltip
                text={props.problemDetails ?? null}
                action="Attached problem snapshot"
              >
                <AttachmentChip
                  label="Problems"
                  detail={`${item.value.count}${item.value.total > item.value.count ? ` of ${item.value.total}` : ''}`}
                  icon="warning"
                  severity={
                    props.problemDetails ? getProblemsSeverity(props.problemDetails) : undefined
                  }
                  onRemove={props.onClearDiagnostics}
                />
              </ProblemsTooltip>
            );
          }

          if (item.type === 'file') {
            const database = () => item.value.database;
            const annotation = () => readChatAnnotation(item.value);
            const followup = () => readFollowupAttachment(item.value);
            const lineRange = () => {
              const source = database();
              return source
                ? databaseAttachmentDetail(source)
                : formatContextLineRanges(item.value.lineRanges);
            };
            const chip = () => (
              <AttachmentChip
                label={
                  annotation()
                    ? getChatAnnotationLabel(annotation()!.note)
                    : followup()
                      ? getFollowupAttachmentLabel(followup()!.title)
                      : getDroppedFileLabel(item.value)
                }
                preserveExtension={annotation() || followup() ? false : undefined}
                path={item.value.relativePath || item.value.path}
                detail={lineRange()}
                icon={
                  annotation()
                    ? 'message-text'
                    : followup()
                      ? 'followup'
                      : database()
                        ? 'table'
                        : item.value.type === 'directory'
                          ? 'folder'
                          : 'file'
                }
                title={(() => {
                  if (annotation()) return undefined;
                  if (followup()) return followup()!.prompt;
                  const source = database();
                  if (source)
                    return `${source.name}${source.dataSource ? ` · ${source.dataSource}` : ''} · ${lineRange()}`;
                  return lineRange()
                    ? `${item.value.relativePath || item.value.path} ${lineRange()}`
                    : item.value.relativePath || item.value.path;
                })()}
                onClick={props.onOpenFile ? () => props.onOpenFile?.(item.value) : undefined}
                onRemove={() => props.onRemoveFile(item.value.path)}
              />
            );
            return (
              <Show when={annotation()} fallback={chip()}>
                {(current) => (
                  <AnnotationTooltip annotation={current()}>{chip()}</AnnotationTooltip>
                )}
              </Show>
            );
          }

          if (item.type === 'clipboard-image')
            return (
              <AttachmentChip
                label={item.value.filename}
                path={item.value.filename}
                disabled={!!props.clipboardImagesExcludedReason || props.clipboardImagesNeedVision}
                icon="image"
                title={
                  props.clipboardImagesExcludedReason ??
                  props.imageError?.(item.value.id) ??
                  (props.clipboardImagesNeedVision
                    ? `${item.value.filename} · Use a vision-capable model or vision subagent to send this image`
                    : item.value.filename)
                }
                onClick={
                  !props.imageError?.(item.value.id) &&
                  props.canPreviewImage?.(item.value.id) !== false &&
                  props.onPreviewImage
                    ? () => props.onPreviewImage?.(item.value)
                    : undefined
                }
                onRemove={() => props.onRemoveClipboardImage(item.value.id)}
                previewImage={
                  props.imageError?.(item.value.id) ||
                  props.canPreviewImage?.(item.value.id) === false
                    ? undefined
                    : { url: item.value.url, alt: item.value.filename }
                }
                compressionHint={
                  props.clipboardImagesExcludedReason
                    ? undefined
                    : props.imageCompressionHint?.(item.value.id)
                }
                onCompress={
                  props.canCompressImage?.(item.value.id)
                    ? (event) => props.onCompressImage?.(item.value.id, event)
                    : undefined
                }
              />
            );
          return (
            <AttachmentChip
              label={item.value.filename}
              path={
                item.value.contextFile?.relativePath ||
                item.value.contextFile?.path ||
                item.value.filename
              }
              detail="PDF"
              title={
                props.nativePdfsSupported
                  ? item.value.filename
                  : `${item.value.filename}: PDF input is not advertised by the selected model`
              }
              onClick={
                !props.nativePdfsSupported && item.value.contextFile && props.onOpenFile
                  ? () => props.onOpenFile?.(item.value.contextFile!)
                  : undefined
              }
              onRemove={() => props.onRemoveNativePdf(item.value.id)}
            />
          );
        }}
      </For>
    </div>
  );
}

function getAttachmentSequence(item: AttachmentStripItem) {
  switch (item.type) {
    case 'active-context':
      return -2;
    case 'issues':
      return -1.5;
    case 'terminal-selection':
      return -1;
    case 'diagnostics':
      return 0;
    case 'file':
      return item.value.attachmentSequence ?? Number.MAX_SAFE_INTEGER;
    case 'clipboard-image':
      return item.value.attachmentSequence ?? Number.MAX_SAFE_INTEGER;
    case 'native-pdf':
      return item.value.attachmentSequence ?? Number.MAX_SAFE_INTEGER;
  }
}
