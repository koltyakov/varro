import { ariaBoolean } from '../../lib/aria';
import { createEffect, For, Show, createSignal, onCleanup, untrack } from 'solid-js';
import {
  getFollowupAttachmentLabel,
  readFollowupAttachment,
} from '../../../shared/followup-attachment';
import { getChatAnnotationLabel, readChatAnnotation } from '../../../shared/chat-annotation';
import { setHostDragImage } from '../../host/extensions';
import type { QueuedMessage } from '../../lib/app-state-types';
import { QUEUE_ONLY_SELECTION_TOOLTIP } from './active-turn-selection';
import {
  arrowUpIcon,
  attachmentIcon,
  editPencilIcon,
  fastArrowUpIcon,
  mediaImageIcon,
  pauseIcon,
  playIcon,
  trashIcon,
  undoIcon,
} from '../../lib/ui-icons';
import { observeSettledResize } from '../../lib/settled-resize-observer';
import { UiIcon } from '../UiIcon';
import { SessionSender } from '../message/SessionSender';
import { RefreshIcon } from '../ControlIcons';
import { isSamePath } from '../../lib/path-display';
import {
  problemReferenceMarker,
  problemReferenceLocation,
  problemReferenceLabel,
} from '../../lib/editor-problems';

export const QUEUED_MESSAGE_DRAG_TYPE = 'application/x-varro-queued-message';

export type QueuedMessageItem = Pick<
  QueuedMessage,
  | 'id'
  | 'ownerViewId'
  | 'sessionId'
  | 'text'
  | 'agent'
  | 'paused'
  | 'droppedFiles'
  | 'clipboardImages'
  | 'nativePdfs'
  | 'terminalSelection'
  | 'inlineProblems'
  | 'attachedDiagnostics'
  | 'queuedContext'
> & {
  /** Display labels from canonical pending-message file parts, not composer attachments. */
  attachmentLabels?: Record<string, string>;
};

function bindQueueOverflowFade(trackItemCount: () => number) {
  let element: HTMLElement | undefined;
  let stopObservingResize: (() => void) | undefined;
  const update = () => {
    if (!element) return;
    const maxScrollTop = element.scrollHeight - element.clientHeight;
    element.classList.toggle('has-more-above', element.scrollTop > 1);
    element.classList.toggle('has-more-below', element.scrollTop < maxScrollTop - 1);
  };

  createEffect(trackItemCount, () => {
    queueMicrotask(update);
  });
  onCleanup(() => {
    element?.removeEventListener('scroll', update);
    stopObservingResize?.();
  });
  return (target: HTMLElement) => {
    element = target;
    element.addEventListener('scroll', update, { passive: true });
    stopObservingResize = observeSettledResize(element, update);
  };
}

export function PendingSteers(props: {
  items: (QueuedMessageItem & {
    imageCount?: number;
    attachmentCount?: number;
    originSessionID?: string;
    pendingDelivery?: 'steer' | 'queue';
  })[];
  onResume?: () => void;
}) {
  return (
    <div class="chat-queue-container chat-steer-container">
      <Show when={props.onResume}>
        <button
          type="button"
          class="chat-queue-control chat-steer-resume"
          title="Resume the existing steering prompt without sending another message"
          onClick={() => props.onResume?.()}
        >
          <UiIcon source={playIcon} width={12} height={12} />
          Resume steering
        </button>
      </Show>
      <div
        class="chat-queue-list"
        role="list"
        aria-label={
          props.items.some((item) => item.originSessionID) ? 'Pending messages' : 'Steered messages'
        }
        ref={bindQueueOverflowFade(() => props.items.length)}
      >
        <For each={props.items}>
          {(item) => {
            const label = () => getAttachmentPreviewText(item) || 'Attached context';
            return (
              <div
                class="chat-queue-item"
                role="listitem"
                data-steered-message-id={item.pendingDelivery === 'queue' ? undefined : item.id}
                data-origin-session={item.originSessionID}
              >
                <div class="chat-queue-body">
                  <Show
                    when={item.originSessionID}
                    fallback={
                      <span class="chat-steer-icon" aria-hidden="true">
                        <UiIcon source={fastArrowUpIcon} width={14} height={14} />
                      </span>
                    }
                  >
                    {(id) => <SessionSender id={id()} compact />}
                  </Show>
                  <span class="chat-queue-label" title={label()}>
                    {label()}
                  </span>
                </div>
                <QueueAttachmentIcons
                  imageCount={item.imageCount ?? item.clipboardImages?.length ?? 0}
                  attachmentCount={
                    item.attachmentCount ??
                    getQueueFileCount(item) +
                      (item.nativePdfs?.length ?? 0) +
                      (item.terminalSelection ? 1 : 0) +
                      (item.inlineProblems?.length ?? 0) +
                      (item.attachedDiagnostics ? 1 : 0)
                  }
                />
                <Show when={item.originSessionID}>
                  <span class="chat-queue-delivery-label">
                    {item.pendingDelivery === 'queue' ? 'Queued' : 'Steering'}
                  </span>
                </Show>
              </div>
            );
          }}
        </For>
      </div>
    </div>
  );
}

export function QueuedMessages(props: {
  items: QueuedMessageItem[];
  dispatchingItemId?: string | null;
  failedDispatchItemIds?: ReadonlySet<string>;
  steeringItemIds?: ReadonlySet<string>;
  failedSteerItemIds?: ReadonlySet<string>;
  editingItemId?: string | null;
  canEdit: boolean;
  canSendImmediately: boolean;
  canSteerItem?: (item: QueuedMessageItem) => boolean;
  onRetryDispatch: (item: QueuedMessageItem) => void;
  onSendAsSteer: (item: QueuedMessageItem) => void;
  onSetPaused: (item: QueuedMessageItem, paused: boolean, allRows: boolean) => void;
  onReorder: (id: string, targetId: string) => void;
  onEdit: (item: QueuedMessageItem) => void;
  onCancelEdit: () => void;
  onRemove: (id: string) => void;
}) {
  const [draggedItemId, setDraggedItemId] = createSignal<string | null>(null);
  const [dragOverItemId, setDragOverItemId] = createSignal<string | null>(null);
  const [isAltPressed, setIsAltPressed] = createSignal(false);

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Alt') setIsAltPressed(true);
  };
  const handleKeyUp = (event: KeyboardEvent) => {
    if (event.key === 'Alt') setIsAltPressed(false);
  };
  const handleBlur = () => setIsAltPressed(false);
  window.addEventListener('keydown', handleKeyDown);
  window.addEventListener('keyup', handleKeyUp);
  window.addEventListener('blur', handleBlur);
  onCleanup(() => {
    window.removeEventListener('keydown', handleKeyDown);
    window.removeEventListener('keyup', handleKeyUp);
    window.removeEventListener('blur', handleBlur);
  });

  return (
    <div class={`chat-queue-container${draggedItemId() ? ' is-reordering' : ''}`}>
      <div
        class="chat-queue-list"
        role="list"
        aria-label="Queued messages"
        ref={bindQueueOverflowFade(() => props.items.length)}
      >
        {/* Host echoes replace the message objects. Keep each row's controls mounted. */}
        <For each={props.items} keyed={(item) => item.id}>
          {(item, index) => {
            const id = untrack(() => item().id);
            const isDispatching = () => props.dispatchingItemId === id;
            const isSteering = () => props.steeringItemIds?.has(id) ?? false;
            const isInFlight = () => isDispatching() || isSteering();
            const isEditing = () => props.editingItemId === id;
            const isLocked = () => isInFlight() || isEditing();
            const didDispatchFail = () => props.failedDispatchItemIds?.has(id) ?? false;
            const didSteerFail = () => props.failedSteerItemIds?.has(id) ?? false;
            const [labelTruncated, setLabelTruncated] = createSignal(false);
            let labelRef: HTMLSpanElement | undefined;
            const imageCount = () => item().clipboardImages?.length || 0;
            const attachmentCount = () => {
              const message = item();
              return (
                (message.queuedContext?.currentDocumentEnabled
                  ? (message.queuedContext.editorContext.extensionContexts?.length ?? 0)
                  : 0) +
                getQueueFileCount(message) +
                (message.nativePdfs?.length ?? 0) +
                (message.terminalSelection ? 1 : 0) +
                (message.inlineProblems?.length ?? 0) +
                (message.attachedDiagnostics ? 1 : 0)
              );
            };
            const label = () =>
              (item().inlineProblems ?? []).reduce(
                (text, reference) =>
                  text.replaceAll(
                    problemReferenceMarker(reference),
                    `${problemReferenceLabel(reference)} ${problemReferenceLocation(reference)}`
                  ),
                getAttachmentPreviewText(item())
              ) ||
              [
                imageCount() > 0
                  ? `${imageCount()} ${imageCount() === 1 ? 'image' : 'images'}`
                  : '',
                attachmentCount() > 0
                  ? `${attachmentCount()} ${attachmentCount() === 1 ? 'attachment' : 'attachments'}`
                  : '',
              ]
                .filter(Boolean)
                .join(', ');
            const startDragging = (event: DragEvent) => {
              if (isLocked() || !event.dataTransfer) {
                event.preventDefault();
                return;
              }
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData(QUEUED_MESSAGE_DRAG_TYPE, id);
              // SAFETY: The surrounding shape or discriminator check establishes the HTMLElement contract used below.
              const row = (event.currentTarget as HTMLElement).closest<HTMLElement>(
                '.chat-queue-item'
              );
              if (row) setHostDragImage(event.dataTransfer, row, 12, row.offsetHeight / 2);
              setDraggedItemId(id);
            };
            const dragOverItem = (event: DragEvent) => {
              const sourceId =
                draggedItemId() || event.dataTransfer?.getData(QUEUED_MESSAGE_DRAG_TYPE);
              if (!sourceId || sourceId === id) return;
              event.preventDefault();
              event.stopPropagation();
              if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
              setDragOverItemId(id);
            };
            const dropOnItem = (event: DragEvent) => {
              const sourceId =
                draggedItemId() || event.dataTransfer?.getData(QUEUED_MESSAGE_DRAG_TYPE);
              if (!sourceId) return;
              event.preventDefault();
              event.stopPropagation();
              if (sourceId !== id) props.onReorder(sourceId, id);
              setDraggedItemId(null);
              setDragOverItemId(null);
            };
            const reorderWithKeyboard = (
              event: KeyboardEvent & { currentTarget: HTMLButtonElement }
            ) => {
              if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
              const targetIndex = index() + (event.key === 'ArrowUp' ? -1 : 1);
              const targetId = props.items[targetIndex]?.id;
              if (!targetId) return;
              event.preventDefault();
              const handle = event.currentTarget;
              const hadFocus = document.activeElement === handle;
              props.onReorder(id, targetId);
              // Moving a focused node can leave focus on body. Only repair that loss.
              if (hadFocus)
                queueMicrotask(() => {
                  if (
                    handle.isConnected &&
                    document.hasFocus() &&
                    document.activeElement === document.body
                  ) {
                    handle.focus();
                  }
                });
            };
            return (
              <div
                data-queued-message-id={id}
                data-queued-message-owner={item().ownerViewId ?? 'sidebar'}
                data-queued-message-session-id={item().sessionId}
                class={`chat-queue-item${item().paused ? ' is-paused' : ''}${draggedItemId() === id ? ' is-dragging' : ''}${dragOverItemId() === id ? ' is-drag-over' : ''}${isEditing() ? ' is-editing' : ''}`}
                role="listitem"
                onDragEnter={dragOverItem}
                onDragOver={dragOverItem}
                onDragLeave={(event) => {
                  // SAFETY: The surrounding shape or discriminator check establishes the Node contract used below.
                  if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                  if (dragOverItemId() === id) setDragOverItemId(null);
                }}
                onDrop={dropOnItem}
              >
                <div class="chat-queue-body">
                  <button
                    type="button"
                    class="chat-queue-control chat-queue-drag-handle"
                    draggable={ariaBoolean(!isLocked())}
                    disabled={isLocked()}
                    onDragStart={startDragging}
                    onDragEnd={() => {
                      setDraggedItemId(null);
                      setDragOverItemId(null);
                    }}
                    onKeyDown={reorderWithKeyboard}
                    title="Drag to reorder queued message"
                    aria-label={`Reorder queued message: ${label()}`}
                  >
                    <Show
                      when={draggedItemId() || isAltPressed()}
                      fallback={
                        <svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor">
                          <circle cx="5" cy="3" r="1" />
                          <circle cx="11" cy="3" r="1" />
                          <circle cx="5" cy="8" r="1" />
                          <circle cx="11" cy="8" r="1" />
                          <circle cx="5" cy="13" r="1" />
                          <circle cx="11" cy="13" r="1" />
                        </svg>
                      }
                    >
                      <span class="chat-queue-position" aria-hidden="true">
                        {index() + 1}
                      </span>
                    </Show>
                  </button>
                  <span
                    class="chat-queue-label"
                    title={labelTruncated() ? label() : undefined}
                    ref={(element) => {
                      labelRef = element;
                    }}
                    onMouseEnter={() => {
                      setLabelTruncated(!!labelRef && labelRef.scrollWidth > labelRef.clientWidth);
                    }}
                  >
                    {label()}
                  </span>
                </div>
                <QueueAttachmentIcons
                  imageCount={imageCount()}
                  attachmentCount={attachmentCount()}
                />
                <Show when={item().paused}>
                  <span class="chat-queue-paused-label">Paused</span>
                </Show>
                <div class="chat-queue-actions">
                  <Show when={isEditing()}>
                    <span class="chat-queue-editing-label">Editing</span>
                  </Show>
                  <button
                    class={`chat-queue-control chat-queue-icon-action${item().paused ? ' is-active' : ''}`}
                    onClick={(event) => props.onSetPaused(item(), !item().paused, event.altKey)}
                    disabled={isLocked()}
                    hidden={isLocked()}
                    title={`${item().paused ? 'Play' : 'Pause'} queued message (Option/Alt-click for all)`}
                    aria-label={`${item().paused ? 'Play' : 'Pause'} queued message`}
                    aria-pressed={ariaBoolean(item().paused === true)}
                  >
                    <Show
                      when={item().paused}
                      fallback={<UiIcon source={pauseIcon} width={16} height={16} />}
                    >
                      <UiIcon source={playIcon} width={16} height={16} />
                    </Show>
                  </button>
                  <button
                    class={`chat-queue-control chat-queue-action${isInFlight() ? ' is-pending' : ''}${didDispatchFail() || didSteerFail() ? ' is-error' : ''}`}
                    onClick={() =>
                      didDispatchFail()
                        ? props.onRetryDispatch(item())
                        : props.onSendAsSteer(item())
                    }
                    disabled={
                      isLocked() ||
                      !props.canSendImmediately ||
                      props.canSteerItem?.(item()) === false
                    }
                    hidden={isLocked()}
                    title={
                      isDispatching()
                        ? 'Sending queued message'
                        : isEditing()
                          ? 'Cancel editing before sending as Steer'
                          : didDispatchFail()
                            ? 'Retry queued message'
                            : isSteering()
                              ? 'Sending as Steer'
                              : didSteerFail()
                                ? 'Retry send as Steer'
                                : !props.canSendImmediately
                                  ? 'Resolve the pending request before sending immediately'
                                  : props.canSteerItem?.(item()) === false
                                    ? QUEUE_ONLY_SELECTION_TOOLTIP
                                    : 'Send now as Steer'
                    }
                    aria-label={
                      didDispatchFail()
                        ? 'Retry queued message'
                        : didSteerFail()
                          ? 'Retry send as Steer'
                          : 'Send as Steer'
                    }
                    aria-busy={ariaBoolean(isInFlight())}
                  >
                    <Show
                      when={didDispatchFail() || didSteerFail()}
                      fallback={<UiIcon source={arrowUpIcon} width={14} height={14} />}
                    >
                      <RefreshIcon />
                    </Show>
                  </button>
                  <button
                    class={`chat-queue-control chat-queue-icon-action${isEditing() ? ' is-active' : ''}`}
                    onClick={() => (isEditing() ? props.onCancelEdit() : props.onEdit(item()))}
                    disabled={isInFlight() || (!isEditing() && !props.canEdit)}
                    hidden={isInFlight() || (!isEditing() && !props.canEdit)}
                    title={
                      isEditing()
                        ? 'Cancel queued message edit'
                        : props.canEdit
                          ? 'Edit queued message'
                          : 'Clear the current prompt before editing a queued message'
                    }
                    aria-label={isEditing() ? 'Cancel queued message edit' : 'Edit queued message'}
                  >
                    <Show
                      when={isEditing()}
                      fallback={<UiIcon source={editPencilIcon} width={14} height={14} />}
                    >
                      <UiIcon source={undoIcon} width={14} height={14} />
                    </Show>
                  </button>
                  <button
                    class="chat-queue-control chat-queue-remove"
                    onClick={() => props.onRemove(id)}
                    disabled={isLocked()}
                    hidden={isLocked()}
                    title="Remove from queue"
                    aria-label="Remove from queue"
                  >
                    <UiIcon source={trashIcon} width={14} height={14} />
                  </button>
                </div>
              </div>
            );
          }}
        </For>
      </div>
    </div>
  );
}

function getAttachmentPreviewText(
  item: Pick<QueuedMessageItem, 'text' | 'droppedFiles' | 'attachmentLabels'>
): string {
  let text = item.text;
  const labels = new Map(Object.entries(item.attachmentLabels ?? {}));
  for (const file of item.droppedFiles ?? []) {
    const marker = `@${file.relativePath || file.path}`;
    const annotation = readChatAnnotation(file);
    const followup = readFollowupAttachment(file);
    if (annotation) labels.set(marker, getChatAnnotationLabel(annotation.note));
    else if (followup) labels.set(marker, getFollowupAttachmentLabel(followup.title));
  }
  for (const [marker, label] of labels) text = text.replaceAll(marker, () => `[${label}]`);
  return text;
}

function getQueueFileCount(item: QueuedMessageItem): number {
  const files = item.droppedFiles ?? [];
  return files.filter(
    (file, index) => files.findIndex((candidate) => isSamePath(candidate.path, file.path)) === index
  ).length;
}

function QueueAttachmentIcons(props: { imageCount: number; attachmentCount: number }) {
  return (
    <Show when={props.attachmentCount > 0 || props.imageCount > 0}>
      <span class="chat-queue-meta">
        <Show when={props.imageCount > 0}>
          <span
            class="chat-queue-meta-item"
            title={`${props.imageCount} ${props.imageCount === 1 ? 'image' : 'images'}`}
            aria-label={`${props.imageCount} ${props.imageCount === 1 ? 'image' : 'images'}`}
          >
            <span class="chat-queue-image-icon" aria-hidden="true">
              <UiIcon source={mediaImageIcon} width={12} height={12} />
            </span>
            <span>{props.imageCount}</span>
          </span>
        </Show>
        <Show when={props.attachmentCount > 0}>
          <span
            class="chat-queue-meta-item"
            title={`${props.attachmentCount} ${props.attachmentCount === 1 ? 'attachment' : 'attachments'}`}
            aria-label={`${props.attachmentCount} ${props.attachmentCount === 1 ? 'attachment' : 'attachments'}`}
          >
            <span class="chat-queue-attachment-icon" aria-hidden="true">
              <UiIcon source={attachmentIcon} width={12} height={12} />
            </span>
            <span>{props.attachmentCount}</span>
          </span>
        </Show>
      </span>
    </Show>
  );
}
