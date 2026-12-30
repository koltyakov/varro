import type { Accessor, Setter } from 'solid-js';
import { createMemo } from 'solid-js';
import { storePath } from '@solidjs/signals';
import type { SessionWorkspaceTarget } from '../../../shared/protocol';
import {
  state,
  inputText,
  currentDraftKey,
  clearDraftForSend,
  setState,
  setInputText,
  resetPastedImageIndex,
  setShowMcpSettings,
  setQueuedMessagePaused,
  getVisibleMcpNames,
  toggleThinking,
} from '../../lib/state';
import { postMessage } from '../../lib/bridge';
import { requestProviderConnection } from '../../lib/provider-connection-state';
import {
  abortSession,
  compactSession,
  initSession,
  redoSession,
  runSlashCommandByName,
  sendMessage,
  undoSession,
  reviewSession,
} from '../../hooks/useOpenCode';
import { type MessageEditRequest } from '../../lib/message-edit-state';
import { recordSessionPause } from '../../lib/session-pauses';
import { setError } from '../../lib/app-state';
import { beginFirstSend } from '../../lib/new-chat-draft';
import { showSessionActionFeedback } from '../chat/SessionActionFeedback';
import { showComposerNotice } from './ComposerNotice';
import { SKILLS_COMMAND_NAME, PROBLEMS_COMMAND_NAME, getLeadingSlashCommand } from './completion';
import { forkActiveSession, getSlashCommands, SESSION_COMMANDS } from './slash-commands';
import { openSideQuestion, sideQuestionUnavailableReason } from '../chat/side-question';
import { getSideQuestionText } from '../../../shared/side-question';
import { INIT_PROMPT } from '../../hooks/session/session-actions';
import { REVIEW_PROMPT } from '../../hooks/session/session-controls';
import {
  queuedMessageEdit,
  getSessionTreeIdsForSession,
  requestAbortSession,
} from './composer-context';
import type { PasteTransaction } from './composer-paste';

function attachCurrentDiagnostics() {
  if (!state.autoAttachProblems) {
    showComposerNotice('Problems context is off. Turn it on in settings to attach problems.');
    return;
  }
  if (state.editorContext.diagnostics.length === 0) {
    showSessionActionFeedback('No issues found');
    return;
  }
  setState(
    storePath('attachedDiagnostics', {
      diagnostics: state.editorContext.diagnostics.map((diagnostic) => ({ ...diagnostic })),
      total: state.editorContext.diagnosticsTotal ?? state.editorContext.diagnostics.length,
    })
  );
}
interface CommandsOptions {
  props: { newSession?: boolean; onBeforeSend?: () => void; onCommandAccepted?: () => void };
  getNewSessionWorkspace: () => SessionWorkspaceTarget;
  isPastedPath: (text: string) => boolean;
  ownsQueuedMessage: (item: (typeof state.queuedMessages)[number]) => boolean;
  setShowBusyMenu: Setter<boolean>;
  setShowMcpPicker: Setter<boolean>;
  setMcpPickerQuery: Setter<string>;
  setWorkspaceSendPending: Setter<boolean>;
  composerSessionId: () => string | null;
  invalidatePendingPdfAttachments: () => void;
  composerEditingMessage: () => MessageEditRequest | null;
  closePopups: (except?: 'mcp') => void;
  setHistoryIndex: Setter<number | null>;
  setHistoryDraft: Setter<string>;
  pendingPasteTransactions: readonly PasteTransaction[];
  pendingTableCount: Accessor<number>;
  pendingProblems: Accessor<boolean>;
  setCompletionIndex: Setter<number>;
  setComposerValue: (value: string) => void;
  readonly richEditorRef: HTMLDivElement | undefined;
}
export function createComposerCommands(deps: CommandsOptions) {
  const {
    props,
    ownsQueuedMessage,
    setShowBusyMenu,
    setShowMcpPicker,
    setMcpPickerQuery,
    setWorkspaceSendPending,
    composerSessionId,
    invalidatePendingPdfAttachments,
    composerEditingMessage,
    closePopups,
    setHistoryIndex,
    setHistoryDraft,
    pendingPasteTransactions,
    pendingTableCount,
    pendingProblems,
    setCompletionIndex,
    setComposerValue,
  } = deps;

  const slashCommands = createMemo(() =>
    getSlashCommands({
      hasCurrentSession: !!composerSessionId(),
      canInit: !composerSessionId() || state.messages.length === 0,
      onPauseSession: requestPauseSession,
      onSideQuestion: requestSideQuestion,
      onConnectProvider: () => requestProviderConnection(),
      onOpenMcps: (query) => {
        if (getVisibleMcpNames().length === 0) {
          closePopups();
          setShowMcpSettings(true);
          return;
        }
        closePopups('mcp');
        setMcpPickerQuery(query);
        setShowMcpPicker(true);
      },
      onOpenSettings: () =>
        postMessage({ type: 'vscode/open-settings', payload: { query: 'Varro >' } }),
      onExportSession: () => {
        const sessionId = composerSessionId();
        if (!sessionId) return;
        postMessage({
          type: 'session/export',
          payload: {
            sessionId,
            directory: state.sessions.find((session) => session.id === sessionId)?.directory,
          },
        });
      },
      onGenerateStats: (includeAllTime) => {
        postMessage({ type: 'usage/report', payload: { includeAllTime } });
      },
      customCommands: state.commands,
    })
  );

  const commandSpellings = createMemo(() => {
    const spellings = new Map<string, Set<string>>();
    function add(name: string) {
      const key = name.toLowerCase();
      const names = spellings.get(key) ?? new Set<string>();
      names.add(name);
      spellings.set(key, names);
    }
    for (const command of slashCommands()) {
      add(command.name);
      for (const alias of command.aliases) add(alias);
    }
    for (const command of state.commands) {
      if (command.source === 'skill') add(command.name);
    }
    return spellings;
  });

  // A missing name may still be a partial completion. A collision needs an explicit spelling.
  function resolveCommandName(spelling: string): string | null | undefined {
    const names = commandSpellings().get(spelling.toLowerCase());
    if (!names) return undefined;
    if (names.has(spelling)) return spelling;
    return names.size === 1 ? names.values().next().value : null;
  }

  function isPauseSlashCommand(text: string) {
    const command = getLeadingSlashCommand(text);
    return (
      !!composerSessionId() &&
      state.serverStatus.state === 'running' &&
      state.serverStatus.apiVersion === 2 &&
      command?.name === 'pause' &&
      !command.args
    );
  }

  async function requestPauseSession() {
    const sessionId = composerSessionId();
    if (!sessionId) return;
    const sessionIds = new Set(getSessionTreeIdsForSession(sessionId));
    // Park the queue before abort publishes idle and triggers automatic dispatch.
    for (const item of state.queuedMessages) {
      if (sessionIds.has(item.sessionId) && ownsQueuedMessage(item)) {
        setQueuedMessagePaused(item.id, true);
      }
    }
    try {
      await abortSession(undefined, { hold: true });
    } catch {
      // abortSession reports the failure; keep queued messages parked for an explicit retry.
      return;
    }
    if (composerSessionId() === sessionId && isPauseSlashCommand(inputText())) setInputText('');
    try {
      await recordSessionPause(sessionId);
    } catch (error) {
      setError(
        `The session stopped, but its pause marker could not be saved: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  function sideQuestionSendUnavailableReason(draft = inputText()) {
    if (pendingTableCount() > 0 || pendingProblems() || pendingPasteTransactions.length > 0) {
      return 'Wait for attachments to finish';
    }
    return sideQuestionUnavailableReason(draft);
  }

  function requestSideQuestion(question: string, draft = inputText()) {
    if (!composerSessionId() || props.newSession) {
      showComposerNotice('Open a conversation first');
      return;
    }
    if (composerEditingMessage() || queuedMessageEdit()) {
      showComposerNotice('Finish editing the message first');
      return;
    }
    const reason = sideQuestionSendUnavailableReason(draft);
    if (reason) {
      showComposerNotice(reason);
      return;
    }
    if (!openSideQuestion(question, draft)) return;
    setInputText('');
    setCompletionIndex(0);
  }

  function askSideQuestionFromDraft() {
    setShowBusyMenu(false);
    requestSideQuestion(getSideQuestionText(inputText()) ?? inputText().trim());
  }

  function needsConversation(name?: string) {
    return !!name && SESSION_COMMANDS.has(name) && !composerSessionId();
  }

  async function runSlashCommand(raw: string) {
    if (deps.isPastedPath(raw)) return false;
    const sideQuestion = getSideQuestionText(raw);
    if (sideQuestion !== null) {
      // Completion supplies the full command while the editor can still contain /bt.
      requestSideQuestion(sideQuestion, raw);
      return true;
    }
    const parsed = getLeadingSlashCommand(raw);
    if (!parsed) return false;
    const commandDraftKey = currentDraftKey();

    const { name, args } = parsed;
    if (needsConversation(name)) {
      showComposerNotice('Open a conversation first');
      return true;
    }
    if (isPauseSlashCommand(raw)) {
      await requestPauseSession();
      return true;
    }
    if ((name === PROBLEMS_COMMAND_NAME || name === 'promlems') && state.autoAttachProblems) {
      setComposerValue(`/${PROBLEMS_COMMAND_NAME} ${args}`);
      return true;
    }
    if (name === SKILLS_COMMAND_NAME) {
      setComposerValue(`/${SKILLS_COMMAND_NAME} `);
      return true;
    }
    if (name === 'mcp' || name === 'mcps') {
      setHistoryIndex(null);
      setHistoryDraft('');
      setInputText('');
      setCompletionIndex(0);
      await slashCommands()
        .find((item) => item.name === 'mcp')
        ?.action(args);
      return true;
    }
    if ((name === 'abort' || name === 'stop') && !args) {
      requestAbortSession();
      return true;
    }
    const runBuiltInSlashCommand = () => {
      if ((name === 'undo' || name === 'revert') && !args) {
        return undoSession();
      }
      if (name === 'redo' && !args) {
        return redoSession();
      }
      if (name === 'review' && !args) {
        return reviewSession();
      }
      if ((name === 'compact' || name === 'summarize') && !args) {
        return compactSession();
      }
      if (name === 'fork' && !args) {
        return forkActiveSession();
      }
      if (name === 'init' && !args) {
        return initSession();
      }
      if (name === 'diagnostics' && !args) {
        attachCurrentDiagnostics();
        return Promise.resolve();
      }
      if ((name === 'thinking' || name === 'reasoning') && !args) {
        toggleThinking();
        return Promise.resolve();
      }
      return null;
    };

    // The list covers a still-active conversation. Resolve the target here for both
    // submission and completion, before clearing the draft can change the folder.
    const target = props.newSession
      ? { targetSessionId: null, newSessionWorkspace: deps.getNewSessionWorkspace() }
      : undefined;
    const projectPrompt =
      target && (name === 'init' || name === 'review')
        ? name === 'init'
          ? INIT_PROMPT
          : REVIEW_PROMPT
        : undefined;
    const builtInCommand = projectPrompt ? null : runBuiltInSlashCommand();
    const registeredName =
      !projectPrompt && builtInCommand === null ? resolveCommandName(parsed.spelling) : undefined;
    if (registeredName === null) {
      showComposerNotice('Multiple commands match. Use the exact capitalization.');
      return true;
    }
    const fallbackCommand = registeredName
      ? slashCommands().find(
          (item) => item.name === registeredName || item.aliases.includes(registeredName)
        )
      : null;
    const skillCommand =
      registeredName && !fallbackCommand
        ? state.commands.find(
            (command) => command.source === 'skill' && command.name === registeredName
          )
        : undefined;
    const serverCommandName = fallbackCommand?.serverCommand ?? skillCommand?.name;
    if (!projectPrompt && builtInCommand === null && !fallbackCommand && !serverCommandName)
      return false;
    const finishFirstSend =
      serverCommandName || projectPrompt
        ? beginFirstSend(composerSessionId(), props.newSession)
        : undefined;
    setHistoryIndex(null);
    setHistoryDraft('');
    invalidatePendingPdfAttachments();
    const finishDraft = clearDraftForSend(commandDraftKey);
    resetPastedImageIndex();
    setCompletionIndex(0);
    if (builtInCommand) {
      let result: Awaited<typeof builtInCommand> = false;
      try {
        result = await builtInCommand;
      } finally {
        finishDraft((name === 'init' || name === 'review') && result === false ? raw : undefined);
      }
      return true;
    }
    if (serverCommandName || projectPrompt) {
      setWorkspaceSendPending(true);
      let sent = false;
      try {
        if (projectPrompt) {
          props.onBeforeSend?.();
          sent = await sendMessage(projectPrompt, { ...target, detachComposer: true });
        } else if (serverCommandName) {
          sent = target
            ? await runSlashCommandByName(serverCommandName, args, {
                ...target,
                onAccepted: props.onCommandAccepted,
              })
            : await runSlashCommandByName(serverCommandName, args);
        }
      } catch (error) {
        setError(error instanceof Error ? error.message : String(error));
      } finally {
        finishDraft(sent ? undefined : raw);
        finishFirstSend?.();
        setWorkspaceSendPending(false);
      }
      // A failed recognized command must not fall through to a normal prompt send.
      return true;
    }
    if (!fallbackCommand) {
      finishDraft();
      return false;
    }
    const result = await fallbackCommand.action(args);
    finishDraft(result === false ? raw : undefined);
    return true;
  }
  return {
    slashCommands,
    resolveCommandName,
    isPauseSlashCommand,
    needsConversation,
    sideQuestionSendUnavailableReason,
    requestSideQuestion,
    askSideQuestionFromDraft,
    runSlashCommand,
  };
}
