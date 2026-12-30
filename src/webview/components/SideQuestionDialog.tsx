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
import { formatSideQuestion } from '../../shared/side-question';
import { getComposerHistoryAction } from '../lib/composer-history';
import {
  composerFocusKey,
  requestComposerFocus,
  showMcpSettings,
  showModels,
  showPermissionSettings,
  showSkillSettings,
} from '../lib/state';
import { sideQuestionPromptUnavailableReason } from './chat/side-question';
import type { SideQuestionThread } from './chat/side-question';
import { formatTurnDuration } from '../lib/time-format';
import { writeClipboard } from '../lib/write-clipboard';
import {
  checkIcon,
  clockIcon,
  collapseIcon,
  copyIcon,
  expandIcon,
  minusIcon,
  xmarkIcon,
} from '../lib/ui-icons';
import { MarkdownRenderer } from './MarkdownRenderer';
import { showSessionActionFeedback } from './chat/SessionActionFeedback';
import { ChatTextAnnotation } from './chat-input/ChatTextAnnotation';
import { isRemoteExtensionHost } from './chat-input/composer-drop';
import { DictationButton } from './chat-input/DictationButton';
import type { DictationControls } from './chat-input/DictationButton';
import { InlineDictationControls } from './chat-input/DictationRow';
import { createDictationDraft, isInputReachable } from './chat-input/dictation-draft';
import { RichComposerArea } from './chat-input/RichComposerArea';
import { SendControls } from './chat-input/SendControls';
import { StopButton } from './chat-input/StopButton';
import { UserMessageContent } from './message/UserMessageContent';
import { StarterLogo } from './message-list/StarterLogo';
import { ThinkingIndicator } from './ThinkingIndicator';
import { UiIcon } from './UiIcon';

/**
 * `dialog` covers the chat of a narrow window, `column` sits beside it in a wide one, and
 * `expanded` covers it there. None of them covers the chat header or the session list.
 */
export type SideQuestionPlacement = 'dialog' | 'column' | 'expanded';

/** Changing the placement keeps the panel mounted, so its input and scroll position survive. */
export function SideQuestionDialog(props: {
  sessionID: string;
  directory: string;
  thread: SideQuestionThread;
  placement: SideQuestionPlacement;
  onMinimize: () => void;
  onClose: () => void;
}) {
  const titleID = createUniqueId();
  // The panel is keyed by its thread, which never changes while it is mounted.
  const thread = untrack(() => props.thread);
  const { question, turns, submittedQuestion, failedQuestion, pending, error, minimumHeight } =
    thread;
  const [focused, setFocused] = createSignal(false);
  const [composing, setComposing] = createSignal(false);
  // The dictation button reports deactivation from cleanup when it unmounts.
  const [dictation, setDictation] = createSignal<DictationControls | undefined>(undefined, {
    ownedWrite: true,
  });
  const [copied, setCopied] = createSignal<number | null>(null);
  const canSend = createMemo(() => !!question().trim() && !thread.unavailableReason());
  const coversChat = () => props.placement !== 'column';
  const showWelcome = () => turns().length === 0 && !submittedQuestion() && !error();
  let dialogRef: HTMLElement | undefined;
  let inputRef: HTMLDivElement | undefined;
  let opener: HTMLElement | undefined;
  let bodyRef: HTMLDivElement | undefined;

  function showInputWarning(message: string) {
    showSessionActionFeedback(
      message,
      'warning',
      inputRef?.closest<HTMLElement>('.chat-input-container') ?? undefined
    );
  }

  /** Beside the chat, the shortcut goes to the input that the user is in. */
  function canStartDictation() {
    return (
      isInputReachable(inputRef) && (coversChat() || !!dialogRef?.contains(document.activeElement))
    );
  }

  function beginDictation() {
    return createDictationDraft({
      text: question(),
      caret: thread.caret(),
      version: thread.draftVersion,
      isCurrent: () => !composing(),
      write: thread.updateDraft,
    });
  }

  function handlePaste(event: ClipboardEvent) {
    const clipboard = event.clipboardData;
    const hasImage =
      Array.from(clipboard?.items ?? []).some(
        (item) => item.kind === 'file' && item.type.startsWith('image/')
      ) || Array.from(clipboard?.files ?? []).some((file) => file.type.startsWith('image/'));
    if (!hasImage) return;
    event.stopPropagation();
    if (!clipboard?.getData('text/plain')) event.preventDefault();
    showInputWarning('Text-only side questions');
  }

  const focusInput = () =>
    queueMicrotask(() => {
      // The first question hides the input until its answer arrives.
      const target = inputRef?.isConnected ? inputRef : dialogRef;
      if (target?.isConnected) target.focus({ preventScroll: true });
    });
  const revealLatest = () =>
    queueMicrotask(() => {
      if (bodyRef?.isConnected) bodyRef.scrollTop = bodyRef.scrollHeight;
    });
  const isFollowingLatest = () =>
    !bodyRef || bodyRef.scrollHeight - bodyRef.clientHeight - bodyRef.scrollTop <= 24;
  const restoreReadingPosition = () => {
    const position = thread.getReadingPosition();
    if (position === null) {
      revealLatest();
      return;
    }
    queueMicrotask(() => {
      if (bodyRef?.isConnected) bodyRef.scrollTop = position;
    });
  };
  /** Focus elsewhere means that the user is typing to the agent or using another control. */
  const answerArrived = () => {
    const active = document.activeElement;
    const isUnclaimed = props.placement === 'dialog' && active === document.body;
    // The panel holds the focus while the first question hides the input.
    const isStandIn = active === dialogRef && !inputRef?.isConnected;
    // Stop goes away together with the request.
    const isInComposer = !!inputRef?.closest('.side-question-composer')?.contains(active);
    if (isUnclaimed || isStandIn || isInComposer) focusInput();
  };

  function rememberWelcomeHeight() {
    // Only the dialog sizes itself; the other placements fill the space they are given.
    if (props.placement !== 'dialog' || !showWelcome() || !dialogRef?.isConnected) return;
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
      showInputWarning(promptReason);
      return;
    }
    rememberWelcomeHeight();
    if (!thread.ask()) return;
    revealLatest();
    if (!turns().length) setFocused(false);
    // The first question hides the input, and Send gives way to Stop.
    focusInput();
  }

  function retry() {
    if (!thread.retry()) return;
    revealLatest();
    focusInput();
  }

  /** Returns the keyboard to what opened the panel, or to the chat's composer. */
  function leave(action: () => void) {
    action();
    if (!opener?.isConnected) requestComposerFocus();
    else queueMicrotask(() => opener?.focus({ preventScroll: true }));
  }

  onSettled(() => {
    const wasOpenedByUser = thread.takeFocusRequest();
    const active = document.activeElement;
    if (
      wasOpenedByUser &&
      active instanceof HTMLElement &&
      active !== document.body &&
      !active.closest('.chat-main-column-shell')
    ) {
      opener = active;
    }
    const detach = thread.attach({ isFollowingLatest, revealLatest, focusInput, answerArrived });
    // Beside the chat, returning to this conversation leaves the keyboard to its composer.
    if (wasOpenedByUser || untrack(coversChat)) focusInput();
    if (thread.takeInitialQuestion()) ask();
    else restoreReadingPosition();
    return detach;
  });

  // Wrapping changes with the width, and a taller input takes space from the answers, so the
  // latest one can move out of view.
  onSettled(() => {
    const body = bodyRef;
    if (!body) return;
    const observer = new ResizeObserver(() => {
      if (thread.getReadingPosition() === null) revealLatest();
    });
    observer.observe(body);
    return () => observer.disconnect();
  });

  // The covered composer cannot take a focus request, so this input answers it.
  createEffect(
    () => ({ key: composerFocusKey(), covered: coversChat() }),
    ({ key, covered }, previous) => {
      if (previous && key !== previous.key && covered) focusInput();
    }
  );

  // Clicking the dimmed chat leaves nothing focused, and Esc must still close the dialog. Settings
  // cover it and close first.
  createEffect(
    () =>
      props.placement === 'dialog' &&
      !showModels() &&
      !showPermissionSettings() &&
      !showSkillSettings() &&
      !showMcpSettings(),
    (isTopmost) => {
      if (!isTopmost) return;
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        if (document.activeElement !== document.body) return;
        event.preventDefault();
        leave(props.onClose);
      };
      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    }
  );

  async function copyAnswer(index: number) {
    const turn = turns()[index];
    if (!turn) return;
    if (await writeClipboard(turn.answer)) setCopied(index);
    else thread.setError('Could not copy the answer');
  }

  return (
    <div class="side-question-overlay" data-placement={props.placement}>
      <section
        class="interactive-session side-question-dialog"
        role={props.placement === 'dialog' ? 'dialog' : 'complementary'}
        aria-labelledby={titleID}
        tabindex="-1"
        style={{
          '--side-question-min-height': minimumHeight() ? `${minimumHeight()}px` : undefined,
        }}
        ref={(element) => {
          dialogRef = element;
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          leave(props.onClose);
        }}
      >
        <ChatTextAnnotation chatRoot={() => dialogRef ?? null} sessionId={props.sessionID} />
        <header class="side-question-header">
          <h2 id={titleID}>Side question</h2>
          <div class="side-question-header-actions">
            <Show when={props.placement !== 'dialog'}>
              <HeaderButton
                label={thread.expanded() ? 'Collapse' : 'Expand'}
                icon={thread.expanded() ? collapseIcon : expandIcon}
                onClick={() => {
                  thread.setExpanded((expanded) => !expanded);
                  focusInput();
                }}
              />
            </Show>
            <HeaderButton
              label="Minimize"
              icon={minusIcon}
              onClick={() => leave(props.onMinimize)}
            />
            <HeaderButton
              label="Close side question"
              icon={xmarkIcon}
              onClick={() => leave(props.onClose)}
            />
          </div>
        </header>
        <div
          class={['side-question-body', { 'is-empty': showWelcome() }]}
          ref={(element) => {
            bodyRef = element;
          }}
          aria-busy={ariaBoolean(pending())}
          onScroll={(event) =>
            thread.rememberReadingPosition(
              isFollowingLatest() ? null : event.currentTarget.scrollTop
            )
          }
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
                          title={copied() === index() ? 'Copied' : 'Copy answer as Markdown'}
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
            <div
              class={['chat-input-container', { focused: focused() }]}
              data-dictation-requested={dictation() ? 'true' : undefined}
            >
              <RichComposerArea
                editorRef={(element) => {
                  inputRef = element;
                }}
                ariaLabel={turns().length ? 'Follow-up question' : 'Question'}
                centerCaret
                placeholder={
                  dictation()
                    ? 'Listening…'
                    : turns().length
                      ? 'Ask a follow-up…'
                      : 'Ask about this conversation…'
                }
                value={question()}
                cursorOffset={thread.caret()}
                chips={[]}
                isFocused={focused()}
                showCompletionMenu={false}
                completionItems={[]}
                completionSelectedIndex={0}
                onInput={thread.updateDraft}
                onCompositionChange={setComposing}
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
                <DictationButton
                  focusComposer={() => inputRef?.focus({ preventScroll: true })}
                  beginDictation={beginDictation}
                  canStart={canStartDictation}
                  remote={isRemoteExtensionHost()}
                  hideInactive
                  onActivationChange={setDictation}
                  notify={showInputWarning}
                  cancelOnUnmount
                />
                <Show
                  when={dictation()}
                  keyed
                  fallback={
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
                  }
                >
                  {(controls) => <InlineDictationControls controls={controls} />}
                </Show>
              </div>
            </div>
          </div>
        </Show>
      </section>
    </div>
  );
}

function HeaderButton(props: { label: string; icon: string; onClick: () => void }) {
  return (
    <button
      type="button"
      class="provider-connect-close"
      aria-label={props.label}
      title={props.label}
      onClick={() => props.onClick()}
    >
      <UiIcon source={props.icon} width={16} height={16} />
    </button>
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
