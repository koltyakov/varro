import { createEffect, Show, createSignal, onCleanup, onSettled } from 'solid-js';
import { Portal } from '@solidjs/web';
import { createChatAnnotation } from '../../../shared/chat-annotation';
import type { DroppedFile } from '../../../shared/protocol';
import { observePopupViewport } from '../../lib/popup-position';
import { selectionMarkdown } from '../../lib/selection-markdown';
import { writeClipboard } from '../../lib/write-clipboard';
import { markdownCitationSelection } from '../markdown-citation-selection';
import { selectionText } from '../markdown-path-truncation';

type AnnotationSelection = {
  sessionId: string;
  text: string;
  markdown: string | null;
  x: number;
  y: number;
  bounds?: { top: number; bottom: number };
};

const SELECTION_HIGHLIGHT = 'varro-chat-annotation-selection';

/**
 * A triple-click selection ends at offset 0 of the next selectable block, which can be outside
 * the message rows after the last response. Trim boundaries that add no text; reject selections
 * that include text outside message rows.
 */
function trimToMessages(range: Range, inMessage: (node: Node) => boolean): Range | null {
  const startInMessage = inMessage(range.startContainer);
  const endInMessage = inMessage(range.endContainer);
  if (startInMessage && endInMessage) return range;
  const walker = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
  let first: Text | null = null;
  let last: Text | null = null;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node instanceof Text)) continue;
    if (range.comparePoint(node, 0) > 0) break;
    if (!range.intersectsNode(node)) continue;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : node.length;
    if (!node.data.slice(start, end).trim()) continue;
    if (!inMessage(node)) return null;
    first ??= node;
    last = node;
  }
  if (!first || !last) return null;
  const trimmed = range.cloneRange();
  if (!startInMessage) trimmed.setStart(first, 0);
  if (!endInMessage) trimmed.setEnd(last, last.length);
  return trimmed;
}

export function ChatTextAnnotation(props: {
  chatRoot: () => HTMLElement | null;
  sessionId: string | null;
  /** Side questions support copying selections without attaching notes to the main chat. */
  onSave?: (file: DroppedFile) => void;
}) {
  const [selection, setSelection] = createSignal<AnnotationSelection | null>(null);
  const [editing, setEditing] = createSignal(false);
  const [note, setNote] = createSignal('');
  const [error, setError] = createSignal('');
  let popup: HTMLDivElement | undefined;
  let selectionHighlight: Highlight | undefined;

  const clearHighlight = () => {
    if (
      selectionHighlight &&
      globalThis.CSS?.highlights?.get(SELECTION_HIGHLIGHT) === selectionHighlight
    ) {
      CSS.highlights.delete(SELECTION_HIGHLIGHT);
      markdownCitationSelection.setAnnotationRange(undefined);
    }
    selectionHighlight = undefined;
  };
  onCleanup(clearHighlight);

  const close = () => {
    clearHighlight();
    if (popup?.contains(document.activeElement)) {
      const root = props.chatRoot();
      const target = root?.querySelector<HTMLElement>('.interactive-list') ?? root;
      target?.focus({ preventScroll: true });
    }
    setSelection(null);
  };

  function open(event: MouseEvent) {
    if (event.defaultPrevented || !props.sessionId || !(event.target instanceof Element)) return;
    const root = props.chatRoot();
    const log = event.target.closest(
      props.onSave ? '.interactive-list' : '.side-question-answer .chat-turn-content'
    );
    if (!root || !log || !root.contains(log)) return;
    if (event.target.closest('input, textarea, [contenteditable="true"], .chat-input-container'))
      return;
    const selected = window.getSelection();
    if (!selected || selected.isCollapsed || selected.rangeCount === 0) return;
    const inMessage = (node: Node) => {
      const element = node instanceof Element ? node : node.parentElement;
      return (
        log.contains(node) &&
        (!props.onSave || !!element?.closest('.interactive-item-container')) &&
        !element?.closest('input, textarea, [contenteditable="true"], .chat-input-container')
      );
    };
    const range = trimToMessages(selected.getRangeAt(0), inMessage);
    if (!range || !range.intersectsNode(event.target)) return;
    const text = selectionText(selected).trim();
    if (!text) return;
    event.preventDefault();
    event.stopPropagation();
    setNote('');
    setError('');
    setEditing(false);
    clearHighlight();
    if (globalThis.CSS?.highlights && globalThis.Highlight) {
      const annotationRange = range.cloneRange();
      selectionHighlight = new Highlight(annotationRange);
      CSS.highlights.set(SELECTION_HIGHLIGHT, selectionHighlight);
      markdownCitationSelection.setAnnotationRange(annotationRange);
    }
    const bounds = range.getBoundingClientRect?.();
    const markdown = selectionMarkdown(range);
    // Saved content is a text snapshot. The temporary highlight may collapse if virtual rows unmount.
    setSelection({
      sessionId: props.sessionId,
      text,
      markdown: markdown === text ? null : markdown,
      x: event.clientX,
      y: event.clientY,
      bounds: bounds ? { top: bounds.top, bottom: bounds.bottom } : undefined,
    });
  }

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    let root = props.chatRoot();
    let disposed = false;
    root?.addEventListener('contextmenu', open);
    // The composer Portal attaches to its host after child mount callbacks run.
    queueMicrotask(() => {
      if (disposed || root) return;
      root = props.chatRoot();
      root?.addEventListener('contextmenu', open);
    });
    cleanups.push(() => {
      disposed = true;
      root?.removeEventListener('contextmenu', open);
    });

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  createEffect(
    () => {
      const current = selection();
      return current && current.sessionId !== props.sessionId;
    },
    (switched) => {
      if (switched) close();
    }
  );

  createEffect(selection, (current) => {
    if (!current) return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && popup?.contains(event.target)) return;
      close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('contextmenu', outside, true);
    window.addEventListener('focusin', outside);
    window.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('contextmenu', outside, true);
      window.removeEventListener('focusin', outside);
      window.removeEventListener('keydown', escape, true);
    };
  });

  createEffect(
    () => [selection(), editing()] as const,
    ([current, isEditing]) => {
      if (!current) return;
      let disposed = false;
      let stopObserving: (() => void) | undefined;
      queueMicrotask(() => {
        if (disposed || !popup) return;
        stopObserving = observePopupViewport(popup, () => {
          if (!popup) return;
          const rect = popup.getBoundingClientRect();
          const bounds = current.bounds;
          const top =
            isEditing && bounds
              ? bounds.bottom + 8 + rect.height <= window.innerHeight - 8
                ? bounds.bottom + 8
                : bounds.top - rect.height - 8 >= 8
                  ? bounds.top - rect.height - 8
                  : current.y
              : current.y;
          popup.style.left = `${Math.max(8, Math.min(current.x, window.innerWidth - rect.width - 8))}px`;
          popup.style.top = `${Math.max(8, Math.min(top, window.innerHeight - rect.height - 8))}px`;
        });
        popup.querySelector<HTMLElement>(isEditing ? 'textarea' : '[role="menuitem"]')?.focus({
          preventScroll: true,
        });
      });
      return () => {
        disposed = true;
        stopObserving?.();
      };
    }
  );

  function save() {
    const current = selection();
    if (!props.onSave || !current || current.sessionId !== props.sessionId || !note().trim())
      return;
    try {
      props.onSave(createChatAnnotation(current.text, note(), current.sessionId));
      close();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save annotation.');
    }
  }

  return (
    <Show when={selection()}>
      {(current) => (
        <Portal>
          {/* The installed CSS optimizer does not recognize the Custom Highlight selector yet. */}
          <style data-chat-annotation-highlight>{`
            :is(.interactive-list, .side-question-body) ::highlight(${SELECTION_HIGHLIGHT}) {
              background-color: var(--vscode-editor-selectionBackground, color-mix(in srgb, var(--color-vscode-accent) 30%, transparent));
              color: var(--color-vscode-fg);
            }
            :is(.interactive-list, .side-question-body) .link-leading-content > img::highlight(${SELECTION_HIGHLIGHT}) {
              background-color: transparent;
            }
          `}</style>
          <div
            ref={(element) => {
              popup = element;
            }}
            class={`chat-annotation-popup ${editing() ? 'dropdown-menu chat-annotation-editor' : 'context-menu'}`}
            role={editing() ? 'dialog' : 'menu'}
            aria-label={editing() ? 'Annotate selected text' : 'Selected text actions'}
            data-popup-position-pending
            style={{ left: `${current().x}px`, top: `${current().y}px` }}
            onKeyDown={(event) => {
              if (editing() || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
              event.preventDefault();
              const items = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
              );
              const index = items.findIndex((item) => item === document.activeElement);
              const next =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? items.length - 1
                    : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
              items[next]?.focus({ preventScroll: true });
            }}
          >
            <Show
              when={editing()}
              fallback={
                <>
                  <Show when={props.onSave}>
                    <button
                      type="button"
                      class="dropdown-item"
                      role="menuitem"
                      onClick={() => setEditing(true)}
                    >
                      Annotate
                    </button>
                  </Show>
                  <button
                    type="button"
                    class="dropdown-item"
                    role="menuitem"
                    onClick={() => {
                      void writeClipboard(current().text);
                      close();
                    }}
                  >
                    Copy
                  </button>
                  <Show when={current().markdown}>
                    {(markdown) => (
                      <button
                        type="button"
                        class="dropdown-item"
                        role="menuitem"
                        onClick={() => {
                          void writeClipboard(markdown());
                          close();
                        }}
                      >
                        Copy markdown
                      </button>
                    )}
                  </Show>
                </>
              }
            >
              <textarea
                aria-label="Annotation"
                placeholder="Add a note..."
                value={note()}
                onInput={(event) => {
                  setNote(event.currentTarget.value);
                  setError('');
                }}
                onKeyDown={(event) => {
                  if (
                    event.key === 'Enter' &&
                    (event.ctrlKey || event.metaKey) &&
                    !event.isComposing
                  ) {
                    event.preventDefault();
                    save();
                  }
                }}
              />
              <Show when={error()}>
                <div class="chat-annotation-error" role="alert">
                  {error()}
                </div>
              </Show>
              <div class="chat-annotation-actions">
                <span class="chat-annotation-hint">
                  <kbd>Esc</kbd> to cancel
                </span>
                <button type="button" onClick={close}>
                  Cancel
                </button>
                <button
                  type="button"
                  class="chat-annotation-save"
                  disabled={!note().trim()}
                  onClick={save}
                >
                  Save
                </button>
              </div>
            </Show>
          </div>
        </Portal>
      )}
    </Show>
  );
}
