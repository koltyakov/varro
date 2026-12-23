import { Show } from 'solid-js';
import { requestComposerFocus } from '../../lib/state';
import { chatBubbleQuestionIcon, undoIcon, xmarkIcon } from '../../lib/ui-icons';
import {
  closeSideQuestion,
  holdSideQuestionUndo,
  parkedSideQuestionView,
} from '../chat/side-question';
import type { SideQuestionThread } from '../chat/side-question';
import { UiIcon } from '../UiIcon';

/** The active conversation's minimized side question, or the one just closed with its Undo. */
export function SideQuestionRow() {
  return (
    <Show when={parkedSideQuestionView()} keyed>
      {(view) => (
        <Show
          when={view.thread.undoSeconds() !== null}
          fallback={
            <MinimizedRow
              thread={view.thread}
              onClose={() => {
                closeSideQuestion(view);
                requestComposerFocus();
              }}
            />
          }
        >
          <ClosedRow thread={view.thread} />
        </Show>
      )}
    </Show>
  );
}

function RowIcon() {
  return (
    <span class="chat-background-service-icon" aria-hidden="true">
      <UiIcon source={chatBubbleQuestionIcon} width={12} height={12} />
    </span>
  );
}

function MinimizedRow(props: { thread: SideQuestionThread; onClose: () => void }) {
  const status = () => {
    if (props.thread.pending()) return { text: 'Running', class: '' };
    const unseen = props.thread.unseen();
    if (unseen === 'answer') return { text: 'Answer ready', class: 'is-ready' };
    return unseen === 'error' ? { text: 'Failed', class: 'is-failed' } : null;
  };
  return (
    <div class="chat-queue-container chat-side-question">
      <div class="chat-queue-list">
        <div class="chat-queue-item">
          <button
            type="button"
            class="chat-queue-body"
            aria-label={`Open side question: ${props.thread.label()}`}
            title={props.thread.label()}
            onClick={() => props.thread.reopen()}
          >
            <RowIcon />
            <span class="chat-queue-label">{props.thread.label()}</span>
            <Show when={status()}>
              {(current) => (
                <span class={['chat-background-service-status', current().class]}>
                  {current().text}
                </span>
              )}
            </Show>
          </button>
          <span class="sr-only" role="status">
            {status()?.text}
          </span>
          <button
            type="button"
            class="chat-queue-control"
            aria-label="Close side question"
            title="Close"
            onClick={() => props.onClose()}
          >
            <UiIcon source={xmarkIcon} width={14} height={14} />
          </button>
        </div>
      </div>
    </div>
  );
}

function ClosedRow(props: { thread: SideQuestionThread }) {
  return (
    <div
      class="chat-queue-container chat-side-question is-closed"
      role="status"
      ref={holdSideQuestionUndo}
    >
      <div class="chat-queue-list">
        <div class="chat-queue-item">
          <span class="chat-queue-body">
            <RowIcon />
            <span class="chat-queue-label">Side question closed</span>
          </span>
          {/* The tab shows the countdown instead when there is one. */}
          <span class="side-question-countdown" aria-hidden="true">
            {props.thread.undoSeconds()}s
          </span>
          <button
            type="button"
            class="chat-queue-control side-question-undo"
            onClick={() => {
              props.thread.undoClose();
              if (props.thread.minimized()) requestComposerFocus();
            }}
          >
            <UiIcon source={undoIcon} width={13} height={13} />
            Undo
          </button>
        </div>
      </div>
    </div>
  );
}
