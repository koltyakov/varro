import { createEffect, createSignal, onCleanup } from 'solid-js';
import { prepareForComposerCollapse } from '../../lib/message-list-layout';
import { state } from '../../lib/state';

interface AnimationOptions {
  readonly richEditorRef: HTMLDivElement | undefined;
  readonly inputFrameRef: HTMLDivElement | undefined;
  composerSessionId: () => string | null;
}
export function createSendAnimation(options: AnimationOptions) {
  const { composerSessionId } = options;

  const [sendComposerMinHeight, publishSendComposerMinHeight] = createSignal(0);
  // Queueing holds and releases in one tick, before the signal publishes the held height.
  let heldSendComposerMinHeight = 0;
  const setSendComposerMinHeight = (height: number) => {
    heldSendComposerMinHeight = height;
    publishSendComposerMinHeight(height);
  };
  let heldComposerSessionId: string | null = null;
  let heldComposerMessageCount = 0;
  let composerCollapseFrame = 0;
  const [sendAnimationActive, setSendAnimationActive] = createSignal(false);
  let clearSendAnimation: (() => void) | undefined;

  function animateSubmittedContent() {
    clearSendAnimation?.();
    const frame = options.inputFrameRef;
    if (!frame || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const bounds = frame.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const overlay = document.createElement('div');
    overlay.className = 'composer-send-exit';
    overlay.inert = true;
    overlay.setAttribute('aria-hidden', 'true');
    frame.append(overlay);
    setSendAnimationActive(true);
    for (const source of frame.querySelectorAll<HTMLElement>(
      ':scope > .chat-attachments-container, :scope > .chat-editor-container'
    )) {
      const sourceBounds = source.getBoundingClientRect();
      const clone = source.cloneNode(true);
      if (!(clone instanceof HTMLElement)) continue;
      // Context toggles remain available for the next draft; only submitted chips exit.
      for (const toggle of clone.querySelectorAll<HTMLElement>(
        '.chat-attachment-chip[aria-pressed]'
      )) {
        toggle.style.visibility = 'hidden';
      }
      for (const element of [clone, ...clone.querySelectorAll<HTMLElement>('*')]) {
        element.removeAttribute('id');
        element.removeAttribute('role');
        element.removeAttribute('contenteditable');
        element.removeAttribute('tabindex');
      }
      Object.assign(clone.style, {
        position: 'absolute',
        margin: '0',
        left: `${sourceBounds.left - bounds.left - frame.clientLeft}px`,
        top: `${sourceBounds.top - bounds.top - frame.clientTop}px`,
        width: `${sourceBounds.width}px`,
        height: `${sourceBounds.height}px`,
        overflow: 'hidden',
      });
      overlay.append(clone);
      const clonedEditor = clone.querySelector('.rich-composer');
      if (clonedEditor && options.richEditorRef)
        clonedEditor.scrollTop = options.richEditorRef.scrollTop;
    }
    const clear = () => {
      clearTimeout(timeout);
      overlay.remove();
      if (clearSendAnimation === clear) {
        clearSendAnimation = undefined;
        setSendAnimationActive(false);
      }
    };
    const timeout = setTimeout(clear, 220);
    overlay.addEventListener('animationend', (event) => {
      if (event.target === overlay) clear();
    });
    clearSendAnimation = clear;
  }

  createEffect(
    composerSessionId,
    (sessionId, previousSessionId) => {
      if (previousSessionId || !sessionId) clearSendAnimation?.();
    },
    { defer: true }
  );
  onCleanup(() => {
    // Detach first so teardown removes the overlay without writing the disposed animation state.
    const clear = clearSendAnimation;
    clearSendAnimation = undefined;
    clear?.();
  });

  function holdComposerHeightUntilMessageAppend(sessionId: string | null) {
    if (!options.inputFrameRef) return;
    const height = options.inputFrameRef.getBoundingClientRect().height;
    releaseHeldComposerHeight();
    heldComposerSessionId = sessionId;
    heldComposerMessageCount = state.messages.length;
    setSendComposerMinHeight(height);
  }

  function releaseHeldComposerHeight(animate = false) {
    heldComposerSessionId = null;
    heldComposerMessageCount = 0;
    if (animate && heldSendComposerMinHeight > 0) {
      if (composerCollapseFrame) return;
      // Wait for both the text and attachment clears to reach the DOM before measuring.
      composerCollapseFrame = requestAnimationFrame((startedAt) => {
        composerCollapseFrame = 0;
        const frame = options.inputFrameRef;
        const divider = frame?.querySelector('.chat-input-toolbar-divider');
        if (
          !frame?.isConnected ||
          !divider ||
          window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        ) {
          setSendComposerMinHeight(0);
          return;
        }
        const bounds = frame.getBoundingClientRect();
        // The divider's auto margin keeps the toolbar at the bottom. Subtract that
        // free space to measure natural height without briefly releasing the hold.
        const toHeight = bounds.height - parseFloat(getComputedStyle(divider).marginTop);
        if (bounds.height <= toHeight + 1) {
          setSendComposerMinHeight(0);
          return;
        }
        const step = (now: number) => {
          const progress = Math.min(1, (now - startedAt) / 220);
          const eased = progress * progress * (3 - 2 * progress);
          const nextHeight = bounds.height + (toHeight - bounds.height) * eased;
          const currentBounds = frame.getBoundingClientRect();
          const naturalHeight =
            currentBounds.height - parseFloat(getComputedStyle(divider).marginTop);
          // Reserve each disappearing slice before layout can clamp the transcript.
          prepareForComposerCollapse(
            frame,
            currentBounds.height - Math.max(naturalHeight, nextHeight)
          );
          // A minimum height lets a newly typed draft grow freely during the collapse.
          setSendComposerMinHeight(progress < 1 ? nextHeight : 0);
          composerCollapseFrame = progress < 1 ? requestAnimationFrame(step) : 0;
        };
        composerCollapseFrame = requestAnimationFrame(step);
      });
      return;
    }
    if (animate) return;
    cancelAnimationFrame(composerCollapseFrame);
    composerCollapseFrame = 0;
    setSendComposerMinHeight(0);
  }

  createEffect(
    composerSessionId,
    (sessionId, previousSessionId) => {
      // Creating the first session keeps this composer mounted through the send.
      releaseHeldComposerHeight(!previousSessionId && !!sessionId);
    },
    { defer: true }
  );
  // The held height is disposed with the composer; only its collapse frame outlives it.
  onCleanup(() => {
    cancelAnimationFrame(composerCollapseFrame);
    composerCollapseFrame = 0;
  });

  createEffect(
    () => {
      if (sendComposerMinHeight() <= 0) return;
      const heldSessionId = heldComposerSessionId;
      if (!heldSessionId) return;
      const activeSessionId = state.activeSessionId;
      const messageCount = state.messages.length;
      if (activeSessionId !== heldSessionId || messageCount > heldComposerMessageCount) {
        return activeSessionId === heldSessionId;
      }
      return undefined;
    },
    (animate) => {
      if (animate !== undefined) releaseHeldComposerHeight(animate);
    }
  );
  return {
    sendComposerMinHeight,
    sendAnimationActive,
    animateSubmittedContent,
    holdComposerHeightUntilMessageAppend,
    releaseHeldComposerHeight,
    cancelSendAnimation() {
      clearSendAnimation?.();
    },
  };
}
