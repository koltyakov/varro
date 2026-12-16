import type { Accessor, Setter } from 'solid-js';
import { createMemo } from 'solid-js';
import { getFollowupActionTitle } from '../../../shared/followups';
import { state, inputText, connectionInitialized, getMessageLookup } from '../../lib/state';
import { client } from '../../lib/client';
import { loadOlderSessionPrompts } from '../../hooks/useOpenCode';
import { getPromptCompletionVariant } from '../../../shared/prompt-completion';
import { type MessageEditRequest } from '../../lib/message-edit-state';
import { getCachedSessionMessages, getSessionHistoryPrompts } from '../../lib/message-window';
import { getNewChatDraftGeneration } from '../../lib/new-chat-draft';
import { getUserMessageHistoryText } from './message-usage';
import { planMessageHistoryNavigation } from './message-history-navigation';
import { PromptCompletion } from './prompt-completion';
import { getFileSearchScopeKey } from './composer-context';
import type { createComposerCompletions } from './composer-completions';

interface NavigationOptions {
  completion: Pick<ReturnType<typeof createComposerCompletions>, 'activeCompletion'>;
  workspaceSendPending: Accessor<boolean>;
  composerSessionId: () => string | null;
  composerEditingMessage: () => MessageEditRequest | null;
  selectedWorkspacePath: Accessor<string | null>;
  anyComposerPopupOpen: () => boolean;
  isFocused: Accessor<boolean>;
  promptComposing: Accessor<boolean>;
  composerSelectionCollapsed: Accessor<boolean>;
  historyIndex: Accessor<number | null>;
  setHistoryIndex: Setter<number | null>;
  historyDraft: Accessor<string>;
  setHistoryDraft: Setter<string>;
  loadingOlderMessageHistory: Accessor<boolean>;
  setLoadingOlderMessageHistory: Setter<boolean>;
  caretPosition: Accessor<number>;
  sendAnimationActive: Accessor<boolean>;
  setComposerValue: (value: string) => void;
}
export function createPromptHistory(options: NavigationOptions) {
  const {
    workspaceSendPending,
    composerSessionId,
    composerEditingMessage,
    selectedWorkspacePath,
    anyComposerPopupOpen,
    isFocused,
    promptComposing,
    composerSelectionCollapsed,
    historyIndex,
    setHistoryIndex,
    historyDraft,
    setHistoryDraft,
    loadingOlderMessageHistory,
    setLoadingOlderMessageHistory,
    caretPosition,
    sendAnimationActive,
    setComposerValue,
  } = options;
  const { activeCompletion } = options.completion;

  const messageHistory = createMemo(() => {
    const sessionId = composerSessionId();
    if (!sessionId) return [];
    const entries = [
      ...getSessionHistoryPrompts(sessionId),
      ...(getMessageLookup().bySessionId.get(sessionId) ?? []),
    ];
    const seen = new Set<string>();
    return entries
      .map((entry) => {
        if (
          entry.info.sessionID !== sessionId ||
          entry.info.role !== 'user' ||
          getFollowupActionTitle(entry.info, entry.parts) !== null ||
          seen.has(entry.info.id)
        )
          return null;
        seen.add(entry.info.id);
        return getUserMessageHistoryText(entry.parts);
      })
      .filter((text): text is string => !!text);
  });

  const promptCompletion = new PromptCompletion({
    draft: inputText,
    model: () => state.promptCompletionModel,
    scope: () =>
      JSON.stringify([
        getFileSearchScopeKey(),
        selectedWorkspacePath(),
        composerSessionId(),
        getNewChatDraftGeneration(),
      ]),
    history: messageHistory,
    lastAssistantResponse: () => {
      const sessionId = composerSessionId();
      if (!sessionId) return undefined;
      const live = getMessageLookup().bySessionId.get(sessionId);
      const entries = live?.length ? live : getCachedSessionMessages(sessionId);
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index]!;
        if (
          entry.info.sessionID !== sessionId ||
          entry.info.role !== 'assistant' ||
          entry.info.summary
        )
          continue;
        const text = entry.parts
          .flatMap((part) =>
            part.type === 'text' &&
            !part.synthetic &&
            !part.ignored &&
            part.sessionID === sessionId &&
            part.messageID === entry.info.id
              ? [part.text]
              : []
          )
          .join('\n\n')
          .trim();
        if (text) return text;
      }
      return undefined;
    },
    eligible: () =>
      isFocused() &&
      connectionInitialized() &&
      !promptComposing() &&
      composerSelectionCollapsed() &&
      caretPosition() === inputText().length &&
      !activeCompletion() &&
      !anyComposerPopupOpen() &&
      !composerEditingMessage() &&
      !state.queuedMessageEdit &&
      !sendAnimationActive() &&
      !workspaceSendPending(),
    request: (input, signal) =>
      client.varro.completePrompt(
        {
          ...input,
          variant: getPromptCompletionVariant(state.promptCompletionModel, state.providers),
        },
        {
          signal,
          directory: selectedWorkspacePath() ?? state.editorContext?.workspacePath ?? undefined,
        }
      ),
  });

  async function navigateToOlderMessageHistory(
    sessionId: string,
    previousLength: number,
    previousIndex: number | null,
    previousText: string
  ) {
    if (loadingOlderMessageHistory()) return;
    setLoadingOlderMessageHistory(true);
    try {
      const loaded = await loadOlderSessionPrompts(sessionId);
      if (
        !loaded ||
        composerSessionId() !== sessionId ||
        historyIndex() !== previousIndex ||
        inputText() !== previousText
      ) {
        return;
      }

      const history = messageHistory();
      const added = history.length - previousLength;
      if (added <= 0) return;
      const nextIndex = previousIndex === null ? history.length - 1 : added - 1;
      setHistoryIndex(nextIndex);
      setComposerValue(history[nextIndex]!);
    } finally {
      setLoadingOlderMessageHistory(false);
    }
  }

  function navigateMessageHistory(direction: -1 | 1) {
    const history = messageHistory();
    const text = inputText();
    const plan = planMessageHistoryNavigation({
      history,
      currentIndex: historyIndex(),
      inputText: text,
      sessionId: composerSessionId(),
      direction,
    });

    if (plan.kind === 'ignore') return false;

    if (plan.kind === 'stash-draft') {
      setHistoryDraft(text);
      return false;
    }

    if (plan.kind === 'load-older') {
      if (plan.stashDraft) setHistoryDraft(text);
      void navigateToOlderMessageHistory(
        plan.sessionId,
        plan.previousLength,
        plan.previousIndex,
        text
      );
      return true;
    }

    if (plan.kind === 'restore-draft') {
      setHistoryIndex(null);
      setComposerValue(historyDraft());
      return true;
    }

    if (plan.stashDraft) setHistoryDraft(text);
    setHistoryIndex(plan.index);
    setComposerValue(history[plan.index]!);
    return true;
  }
  return { promptCompletion, navigateMessageHistory };
}
