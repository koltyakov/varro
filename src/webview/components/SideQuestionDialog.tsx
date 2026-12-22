import { ariaBoolean } from '../lib/aria';
import {
  createEffect,
  For,
  Show,
  createMemo,
  createSignal,
  createUniqueId,
  onSettled,
  untrack,
} from 'solid-js';
import { Portal } from '@solidjs/web';
import { formatSideQuestion } from '../../shared/side-question';
import { getComposerHistoryAction } from '../lib/composer-history';
import { modalFocus } from '../lib/modal-focus';
import { sideQuestionPromptUnavailableReason } from './chat/side-question';
import type { SideQuestionThread } from './chat/side-question';
import { formatTurnDuration } from '../lib/time-format';
import { writeClipboard } from '../lib/write-clipboard';
import { checkIcon, clockIcon, copyIcon, xmarkIcon } from '../lib/ui-icons';
import { MarkdownRenderer } from './MarkdownRenderer';
import { showSessionActionFeedback } from './chat/SessionActionFeedback';
import { RichComposerArea } from './chat-input/RichComposerArea';
import { SendControls } from './chat-input/SendControls';
import { StopButton } from './chat-input/StopButton';
import { UserMessageContent } from './message/UserMessageContent';
import { StarterLogo } from './message-list/StarterLogo';
import { ThinkingIndicator } from './ThinkingIndicator';
import { UiIcon } from './UiIcon';

export function SideQuestionDialog(props: {
  sessionID: string;
  directory: string;
  thread: SideQuestionThread;
  onClose: () => void;
}) {
  const titleID = createUniqueId();
  // The dialog is keyed by its thread, which never changes while it is mounted.
  const thread = untrack(() => props.thread);
  const { question, turns, submittedQuestion, failedQuestion, pending, error, minimumHeight } =
    thread;
  const [focused, setFocused] = createSignal(false);
  const [copied, setCopied] = createSignal<number | null>(null);
  const canSend = createMemo(() => !!question().trim() && !thread.unavailableReason());
  const showWelcome = () => turns().length === 0 && !submittedQuestion() && !error();
  let dialogRef: HTMLElement | undefined;
  let inputRef: HTMLDivElement | undefined;
  let closeRef: HTMLButtonElement | undefined;
  let bodyRef: HTMLDivElement | undefined;

  function handlePaste(event: ClipboardEvent) {
    const clipboard = event.clipboardData;
    const hasImage =
      Array.from(clipboard?.items ?? []).some(
        (item) => item.kind === 'file' && item.type.startsWith('image/')
      ) || Array.from(clipboard?.files ?? []).some((file) => file.type.startsWith('image/'));
    if (!hasImage) return;
    event.stopPropagation();
    if (!clipboard?.getData('text/plain')) event.preventDefault();
    showSessionActionFeedback(
      'Side questions support text only',
      'warning',
      inputRef?.closest<HTMLElement>('.chat-input-container') ?? undefined
    );
  }

  const focusInput = () =>
    queueMicrotask(() => {
      const target = inputRef?.isConnected ? inputRef : closeRef;
      if (target?.isConnected) target.focus({ preventScroll: true });
    });
  const revealLatest = () =>
    queueMicrotask(() => {
      if (bodyRef?.isConnected) bodyRef.scrollTop = bodyRef.scrollHeight;
    });
  const isFollowingLatest = () =>
    !bodyRef || bodyRef.scrollHeight - bodyRef.clientHeight - bodyRef.scrollTop <= 24;

  function rememberWelcomeHeight() {
    if (!showWelcome() || !dialogRef?.isConnected) return;
    const height = Math.ceil(dialogRef.getBoundingClientRect().height);
    thread.setMinimumHeight((previous) => Math.max(previous, height));
  }

  createEffect(showWelcome, (welcome) => {
    if (!welcome || !dialogRef) return;
    untrack(rememberWelcomeHeight);
    const observer = new ResizeObserver(rememberWelcomeHeight);
    observer.observe(dialogRef);
    return () => observer.disconnect();
  });

  function ask() {
    if (pending()) return;
    const promptReason = sideQuestionPromptUnavailableReason(question());
    if (promptReason) {
      showSessionActionFeedback(
        promptReason,
        'warning',
        inputRef?.closest<HTMLElement>('.chat-input-container') ?? undefined
      );
      return;
    }
    rememberWelcomeHeight();
    if (!thread.ask()) return;
    revealLatest();
    if (!turns().length) {
      setFocused(false);
      focusInput();
    }
  }

  function retry() {
    if (!thread.retry()) return;
    revealLatest();
    focusInput();
  }

  const focus = modalFocus({ preventScrollOnRestore: true });
  onSettled(() => {
    const detach = thread.attach({ isFollowingLatest, revealLatest, focusInput });
    focusInput();
    if (thread.takeInitialQuestion()) ask();
    else revealLatest();
    return detach;
  });

  async function copyAnswer(index: number) {
    const turn = turns()[index];
    if (!turn) return;
    if (await writeClipboard(turn.answer)) setCopied(index);
    else thread.setError('Could not copy the answer');
  }

  return (
    <Portal>
      <div class="side-question-overlay">
        <section
          class="interactive-session side-question-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleID}
          style={{
            '--side-question-min-height': minimumHeight() ? `${minimumHeight()}px` : undefined,
          }}
          ref={(element) => {
            dialogRef = element;
            focus(element);
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            props.onClose();
          }}
        >
          <header class="side-question-header">
            <h2 id={titleID}>Side question</h2>
            <button
              type="button"
              class="provider-connect-close side-question-close"
              aria-label="Close side question"
              ref={(element) => {
                closeRef = element;
              }}
              onClick={props.onClose}
            >
              <UiIcon source={xmarkIcon} width={16} height={16} />
            </button>
          </header>
          <div
            class={['side-question-body', { 'is-empty': showWelcome() }]}
            ref={(element) => {
              bodyRef = element;
            }}
            aria-busy={ariaBoolean(pending())}
          >
            <Show when={showWelcome()}>
              <div class="side-question-empty-state">
                <StarterLogo contained />
                <p class="side-question-empty-copy">Ask anything about this session.</p>
              </div>
            </Show>
            <For each={turns()}>
              {(turn, index) => (
                <article class="side-question-turn">
                  <SideQuestionBubble text={formatSideQuestion(turn)} />
                  <div
                    class="chat-turn chat-turn-assistant side-question-answer"
                    aria-label="Assistant response"
                  >
                    <div class="chat-turn-content">
                      <MarkdownRenderer
                        content={turn.answer}
                        sessionID={props.sessionID}
                        directory={props.directory}
                        escapeHtml
                      />
                    </div>
                    <div class="model-change-indicator assistant-dialog-summary side-question-answer-actions">
                      <div class="assistant-dialog-summary-content">
                        <span class="model-change-label">
                          <span
                            class="assistant-dialog-summary-metric side-question-response-time"
                            aria-label={`Response time: ${formatTurnDuration(turn.durationMs)}`}
                            title="Elapsed time from sending the question to receiving the answer"
                          >
                            <UiIcon source={clockIcon} width={12} height={12} aria-hidden="true" />
                            {formatTurnDuration(turn.durationMs)}
                          </span>
                        </span>
                        <div class="assistant-dialog-summary-turn-actions">
                          <button
                            type="button"

                            class={[
                              'assistant-dialog-summary-turn-action assistant-dialog-summary-copy side-question-copy',
                              { 'is-copied': copied() === index() },
                            ]}
                            aria-label={copied() === index() ? 'Answer copied' : 'Copy answer'}
                            title={copied() === index() ? 'Copied' : 'Copy answer'}
                            onClick={() => void copyAnswer(index())}
                          >
                            <UiIcon
                              source={copied() === index() ? checkIcon : copyIcon}
                              width={16}
                              height={16}
                            />
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                </article>
              )}
            </For>
            <Show when={submittedQuestion()}>
              <SideQuestionBubble text={submittedQuestion()} />
            </Show>
            <Show when={failedQuestion()}>
              <SideQuestionBubble text={failedQuestion()} />
            </Show>
            <Show when={pending()}>
              <div
                class="interactive-item-container interactive-response"
                role="status"
                aria-label="Thinking"
              >
                <div class="loading-indicator">
                  <ThinkingIndicator />
                </div>
              </div>
            </Show>
            <Show when={error()}>
              <p class="side-question-error" role="alert">
                {error()}
              </p>
            </Show>
            <Show when={failedQuestion()}>
              <button type="button" class="question-btn side-question-retry" onClick={retry}>
                Retry
              </button>
            </Show>
          </div>
          <Show when={!pending() || turns().length > 0}>
            <div class="side-question-composer">
              <div class={['chat-input-container', { focused: focused() }]}>
                <RichComposerArea
                  editorRef={(element) => {
                    inputRef = element;
                  }}
                  ariaLabel={turns().length ? 'Follow-up question' : 'Question'}
                  modalAutofocus
                  centerCaret
                  placeholder={turns().length ? 'Ask a follow-up…' : 'Ask about this conversation…'}
                  value={question()}
                  cursorOffset={thread.caret()}
                  chips={[]}
                  isFocused={focused()}
                  showCompletionMenu={false}
                  completionItems={[]}
                  completionSelectedIndex={0}
                  onInput={thread.updateDraft}
                  onKeyDown={(event) => {
                    const historyAction = getComposerHistoryAction(event);
                    if (historyAction) {
                      event.preventDefault();
                      thread.restoreDraft(historyAction);
                    } else if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
                      event.preventDefault();
                      ask();
                    }
                  }}
                  onPaste={handlePaste}
                  onFocus={() => setFocused(true)}
                  onBlur={() => setFocused(false)}
                  onClick={thread.rememberCaret}
                  onKeyUp={thread.rememberCaret}
                  onSelect={thread.rememberCaret}
                  onSelectCompletion={() => {}}
                  onHistory={thread.restoreDraft}
                />
                <div class="side-question-composer-actions">
                  <Show
                    when={pending()}
                    fallback={
                      <Show
                        when={error() && !failedQuestion()}
                        fallback={
                          <SendControls
                            showBusyControls={false}
                            showBusyOptions={false}
                            busyMenuOpen={false}
                            canSend={canSend()}
                            onSend={ask}
                            onToggleBusyMenu={() => {}}
                          />
                        }
                      >
                        <button
                          type="button"
                          class="question-btn"
                          disabled={!canSend()}
                          onClick={ask}
                        >
                          Retry
                        </button>
                      </Show>
                    }
                  >
                    <StopButton onStop={thread.stop} />
                  </Show>
                </div>
              </div>
            </div>
          </Show>
        </section>
      </div>
    </Portal>
  );
}

function SideQuestionBubble(props: { text: string }) {
  const id = createUniqueId();
  return (
    <div
      class="interactive-item-container interactive-request side-question-question"
      aria-label="Your message"
    >
      <div class="chat-turn chat-turn-user">
        <div class="value chat-turn-content chat-turn-card user-message-card">
          <UserMessageContent
            parts={[{ id, sessionID: '', messageID: id, type: 'text', text: props.text }]}
          />
        </div>
      </div>
    </div>
  );
}
