import { ariaBoolean } from '../../lib/aria';
import { createEffect, Show, createSignal, onCleanup, untrack } from 'solid-js';
import { Portal } from '@solidjs/web';
import { gymIcon, messageTextIcon, pinIcon, playIcon, xmarkIcon } from '../../lib/ui-icons';
import { AttachmentLabel } from '../AttachmentLabel';
import { FileTypeIcon } from '../FileTypeIcon';
import { FolderIcon } from '../FolderIcon';
import { MaterialChipIcon } from '../MaterialChipIcon';
import { ProblemsIcon } from '../ProblemsIcon';
import { UiIcon } from '../UiIcon';
import { registerComposerOverlayDismiss } from './composer-overlay-dismiss';
import type { EditorDiagnostic } from '../../../shared/protocol';

export function AttachmentChip(props: {
  label: string;
  preserveExtension?: boolean;
  path?: string;
  detail?: string | null;
  disabled?: boolean;
  icon?:
    | 'file'
    | 'folder'
    | 'image'
    | 'terminal'
    | 'warning'
    | 'table'
    | 'message-text'
    | 'followup';
  severity?: EditorDiagnostic['severity'];
  toggle?: boolean;
  onClick?: () => void;
  onRemove?: () => void;
  onPin?: () => void;
  previewImage?: { url: string; alt: string };
  title?: string;
  onCompress?: (event: MouseEvent) => void;
  compressionHint?: string;
}) {
  const [previewStyle, setPreviewStyle] = createSignal<Record<string, string> | null>(null);
  // Initial state only: the effect below keeps it in sync with title and truncation changes.
  const [showTitle, setShowTitle] = createSignal(untrack(() => props.title !== props.label));
  const hasFormatIcon = () =>
    props.icon === 'file' ||
    props.icon === undefined ||
    (props.icon === 'image' && /\.[^./]+$/.test(props.path || props.label));
  let labelElement: HTMLSpanElement | undefined;
  let unregisterComposerDismiss: (() => void) | undefined;

  const updateTitleVisibility = (distinctTitle = props.title !== props.label) => {
    if (distinctTitle) return;
    const stem = labelElement?.querySelector<HTMLElement>('.chip-label-stem');
    const isTruncated = stem
      ? stem.scrollWidth > stem.clientWidth
      : Boolean(labelElement && labelElement.scrollWidth > labelElement.clientWidth);
    setShowTitle(isTruncated);
  };

  const releaseComposerDismiss = () => {
    unregisterComposerDismiss?.();
    unregisterComposerDismiss = undefined;
  };

  const hidePreview = () => {
    releaseComposerDismiss();
    setPreviewStyle(null);
  };

  createEffect(
    () => props.title !== props.label,
    (distinctTitle) => {
      if (distinctTitle) setShowTitle(true);
      else updateTitleVisibility(distinctTitle);
    }
  );

  createEffect(
    () => props.previewImage,
    (image) => {
      if (!image) hidePreview();
    }
  );
  onCleanup(releaseComposerDismiss);

  const showPreview = (element: HTMLElement) => {
    updateTitleVisibility();
    if (!props.previewImage) return;
    unregisterComposerDismiss ??= registerComposerOverlayDismiss(hidePreview);

    const rect = element.getBoundingClientRect();
    const chatRect = element.closest<HTMLElement>('.chat-input-shell')?.getBoundingClientRect();
    const edgeGap = 10;
    const anchorGap = 22;
    const chatLeft = Math.max(chatRect?.left ?? 0, edgeGap);
    const chatRight = Math.min(chatRect?.right ?? window.innerWidth, window.innerWidth - edgeGap);
    const maxWidth = Math.max(120, (chatRect?.width ?? window.innerWidth) * 0.8);
    const constrainedWidth = Math.min(maxWidth, chatRight - chatLeft);
    const chipCenter = rect.left + rect.width / 2;
    const center = Math.min(
      Math.max(chipCenter, chatLeft + constrainedWidth / 2),
      chatRight - constrainedWidth / 2
    );

    setPreviewStyle({
      left: `${center}px`,
      bottom: `${window.innerHeight - rect.top + anchorGap}px`,
      '--attachment-preview-max-width': `${constrainedWidth}px`,
      '--attachment-preview-max-height': `${Math.max(80, Math.min(300, rect.top - anchorGap - edgeGap))}px`,
      '--attachment-preview-tail-offset': `${chipCenter - center}px`,
    });
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget) return;
    if (!props.onClick) return;
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    props.onClick();
  };

  return (
    <span
      class={`chat-attachment-chip${props.disabled ? ' disabled' : ''}${props.onClick ? ' clickable' : ''}${props.compressionHint ? ' image-size-warning' : ''}`}
      title={props.compressionHint ?? (showTitle() ? props.title : undefined)}
      aria-disabled={ariaBoolean(
        props.disabled && !(props.toggle && props.onClick) ? 'true' : undefined
      )}
      aria-pressed={ariaBoolean(
        props.onClick && props.toggle ? (!props.disabled ? 'true' : 'false') : undefined
      )}
      role={props.onClick ? 'button' : undefined}
      tabindex={props.onClick ? 0 : undefined}
      onClick={() => props.onClick?.()}
      onKeyDown={handleKeyDown}
      onMouseEnter={(event) => showPreview(event.currentTarget)}
      onMouseLeave={hidePreview}
      onFocus={(event) => showPreview(event.currentTarget)}
      onBlur={hidePreview}
      onContextMenu={(event) => {
        if (!props.onCompress) return;
        event.preventDefault();
        hidePreview();
        props.onCompress(event);
      }}
    >
      <Show when={props.onRemove}>
        <button
          class="chip-remove"
          onClick={(e) => {
            e.stopPropagation();
            props.onRemove?.();
          }}
        >
          <UiIcon source={xmarkIcon} width={10} height={10} />
        </button>
      </Show>
      <Show when={props.icon === 'image' && !hasFormatIcon()}>
        <MaterialChipIcon kind="image" class="chip-icon" />
      </Show>
      <Show when={props.icon === 'folder'}>
        <FolderIcon class="chip-icon" data-chip-icon="folder" width="12" height="12" />
      </Show>
      <Show when={props.icon === 'terminal'}>
        <MaterialChipIcon kind="terminal" class="chip-icon" />
      </Show>
      <Show when={props.icon === 'table'}>
        <MaterialChipIcon kind="table" class="chip-icon" />
      </Show>
      <Show when={props.icon === 'message-text'}>
        <UiIcon
          source={messageTextIcon}
          class="chip-icon"
          data-chip-icon="message-text"
          width={12}
          height={12}
        />
      </Show>
      <Show when={props.icon === 'followup'}>
        <UiIcon
          source={playIcon}
          class="chip-icon"
          data-chip-icon="followup"
          width={12}
          height={12}
        />
      </Show>
      <Show when={props.icon === 'warning'}>
        <ProblemsIcon severity={props.severity} />
      </Show>
      <Show when={hasFormatIcon()}>
        <FileTypeIcon path={props.path || props.label} class="chip-icon" />
      </Show>
      <AttachmentLabel
        ref={(element) => (labelElement = element)}
        label={props.label}
        preserveExtension={
          props.preserveExtension ?? (props.icon !== 'folder' && props.icon !== 'terminal')
        }
      />
      <Show when={props.detail}>
        <span class="chip-detail">{props.detail}</span>
      </Show>
      <Show when={props.onPin}>
        <button
          class="chip-pin"
          title={`Keep ${props.label} attached`}
          aria-label={`Keep ${props.label} attached`}
          onClick={(e) => {
            e.stopPropagation();
            props.onPin?.();
          }}
        >
          <UiIcon source={pinIcon} width={10} height={10} />
        </button>
      </Show>
      <Show when={props.compressionHint}>
        <span
          class="chip-image-size"
          role="img"
          title={props.compressionHint}
          aria-label={props.compressionHint}
        >
          <UiIcon source={gymIcon} width={12} height={12} />
        </span>
      </Show>
      <Portal>
        <Show when={props.previewImage && previewStyle()}>
          <div class="chat-attachment-image-preview" style={previewStyle() ?? undefined}>
            <img src={props.previewImage!.url} alt={props.previewImage!.alt} />
          </div>
        </Show>
      </Portal>
    </span>
  );
}
