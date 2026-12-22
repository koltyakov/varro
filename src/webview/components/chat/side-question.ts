import { createSignal, untrack } from 'solid-js';
import {
  MAX_SIDE_QUESTION_ANSWER_LENGTH,
  MAX_SIDE_QUESTION_LENGTH,
  SIDE_QUESTION_TIMEOUT_MS,
  formatSideQuestion,
  getSideQuestionLimitError,
  getSideQuestionText,
} from '../../../shared/side-question';
import type {
  SideQuestionAnswer,
  SideQuestionContextSource,
  SideQuestionPrompt,
  SideQuestionRequest,
  SideQuestionTurn,
} from '../../../shared/side-question';
import { asRecord, isString } from '../../../shared/type-utils';
import { readPastedTextDataUrl } from '../../../shared/pasted-text';
import { getSkillReferences } from '../../../shared/skill-reference';
import { EXTENSION_CONTEXT_MARKER } from '../../../shared/extension-context';
import { buildSessionSendBody } from '../../hooks/session/session-send';
import type { SessionSendBody } from '../../hooks/session/session-send';
import { showSessionActionFeedback } from './SessionActionFeedback';
import { getCurrentDocumentEnabled, inputText, state } from '../../lib/state';
import { PROBLEMS_REFERENCE, problemReferenceMarker } from '../../lib/editor-problems';
import { stripClipboardImagePlaceholders } from '../../lib/clipboard-images';
import { apiCall } from '../../lib/bridge';
import { createComposerHistory } from '../../lib/composer-history';
import type { ComposerHistoryAction, ComposerSnapshot } from '../../lib/composer-history';

export const SIDE_QUESTION_IMAGE_HINT =
  'Images are not included in side questions. Kept attached for your next regular message.';

type SideQuestionSource = {
  sessionID: string;
  directory: string;
  question: string;
  context?: string;
  largestContext?: SideQuestionContextSource;
};

type SideQuestionView = SideQuestionSource & {
  serverURL: string;
  thread: SideQuestionThread;
};

type TimedSideQuestionTurn = SideQuestionTurn & { durationMs: number };

/** The mounted dialog. A thread has none while its conversation is in the background. */
type SideQuestionThreadHost = {
  isFollowingLatest: () => boolean;
  revealLatest: () => void;
  focusInput: () => void;
};

export type SideQuestionThread = ReturnType<typeof createSideQuestionThread>;

// At most one per conversation, kept only in memory. The chat shell closes them on unmount.
const [sideQuestionViews, setSideQuestionViews] = createSignal<readonly SideQuestionView[]>([], {
  ownedWrite: true,
});

/** The active conversation's side question. Others stay open in the background. */
export function sideQuestionView(): SideQuestionView | null {
  return sideQuestionViews().find((view) => view.sessionID === state.activeSessionId) ?? null;
}

/** Threads that can no longer be continued, whether or not their conversation is active. */
export function staleSideQuestions(): SideQuestionView[] {
  const status = state.serverStatus;
  return sideQuestionViews().filter((view) => {
    if (status.state !== 'running' || status.apiVersion !== 2 || status.url !== view.serverURL) {
      return true;
    }
    // A missing record only means that the conversation is not loaded, not that it was deleted.
    const session = state.sessions.find((entry) => entry.id === view.sessionID);
    return !!session && session.directory !== view.directory;
  });
}

function serverUnavailableReason(): string | null {
  if (state.serverStatus.state !== 'running') return 'Connect to OpenCode';
  if (state.serverStatus.apiVersion !== 2) return 'Requires OpenCode V2';
  return null;
}

/** Owns the thread and its request, so both outlive the dialog while another chat is active. */
export function createSideQuestionThread(source: SideQuestionSource) {
  const [question, setQuestion] = createSignal(source.question);
  const [caret, setCaret] = createSignal(source.question.length);
  const [turns, setTurns] = createSignal<TimedSideQuestionTurn[]>([]);
  const [submittedQuestion, setSubmittedQuestion] = createSignal('');
  // Kept apart from the draft only when a newer draft exists; otherwise it returns to the composer.
  const [failedQuestion, setFailedQuestion] = createSignal('');
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal('');
  const [minimumHeight, setMinimumHeight] = createSignal(0);
  let submittedDraft = '';
  let contextSent = false;
  let initialQuestionPending = !!source.question.trim();
  let controller: AbortController | undefined;
  let host: SideQuestionThreadHost | undefined;

  const composerHistory = createComposerHistory();
  const snapshot = (text: string, offset: number): ComposerSnapshot => ({
    text,
    caret: offset,
    files: [],
    images: [],
  });
  composerHistory.reset(snapshot(source.question, source.question.length));

  function resetDraft(text: string) {
    setQuestion(text);
    setCaret(text.length);
    composerHistory.reset(snapshot(text, text.length));
  }

  function updateDraft(text: string, offset: number) {
    const nextText = setQuestion(text.slice(0, MAX_SIDE_QUESTION_LENGTH));
    const nextCaret = setCaret(Math.min(offset, MAX_SIDE_QUESTION_LENGTH));
    composerHistory.record(snapshot(nextText, nextCaret));
  }

  function rememberCaret(offset: number) {
    setCaret(offset);
    composerHistory.record(snapshot(question(), offset));
  }

  function restoreDraft(action: ComposerHistoryAction) {
    const value = action === 'undo' ? composerHistory.undo() : composerHistory.redo();
    if (!value) return;
    setQuestion(value.text);
    setCaret(value.caret);
  }

  function unavailableReason(): string | null {
    return serverUnavailableReason() ?? sideQuestionPromptUnavailableReason(question());
  }

  /** Sends the draft. Returns whether a request started. */
  function ask(): boolean {
    if (!submit(question().trim())) return false;
    resetDraft('');
    return true;
  }

  /** Repeats a failed question without touching the newer draft. */
  function retry(): boolean {
    return submit(failedQuestion());
  }

  function submit(draft: string): boolean {
    if (!draft || controller) return false;
    const reason = serverUnavailableReason() ?? sideQuestionPromptUnavailableReason(draft);
    if (reason) {
      setError(reason);
      return false;
    }
    const history = turns();
    const prompt: SideQuestionPrompt = { question: draft };
    if (source.context && !contextSent) prompt.context = source.context;
    const body: SideQuestionRequest = { ...prompt };
    if (history.length) {
      body.history = history.map(({ durationMs: _, ...turn }) => turn);
    }
    const limitError = getSideQuestionLimitError(body, source.largestContext);
    if (limitError) {
      // Context was captured on open, so removing an attachment needs a new dialog.
      setError(prompt.context ? `${limitError} Then reopen the side question.` : limitError);
      return false;
    }
    controller = new AbortController();
    setPending(true);
    setError('');
    setSubmittedQuestion(formatSideQuestion(prompt));
    setFailedQuestion('');
    submittedDraft = draft;
    void requestAnswer(controller, prompt, body, history);
    return true;
  }

  async function requestAnswer(
    request: AbortController,
    prompt: SideQuestionPrompt,
    body: SideQuestionRequest,
    history: TimedSideQuestionTurn[]
  ) {
    const startedAt = performance.now();
    try {
      const result = asRecord(
        await apiCall<SideQuestionAnswer>(
          'POST',
          `/session/${encodeURIComponent(source.sessionID)}/side-question?directory=${encodeURIComponent(source.directory)}`,
          body,
          {
            signal: request.signal,
            timeoutMs: SIDE_QUESTION_TIMEOUT_MS,
            retries: 0,
            // The dialog shows its own progress, and another chat may be active by now.
            reportSlow: false,
          }
        )
      );
      if (controller !== request || request.signal.aborted) return;
      if (
        !isString(result?.text) ||
        !result.text.trim() ||
        result.text.length > MAX_SIDE_QUESTION_ANSWER_LENGTH
      ) {
        throw new Error('OpenCode returned no usable answer. Try a narrower question.');
      }
      const followingLatest = host?.isFollowingLatest();
      setTurns([
        ...history,
        { ...prompt, answer: result.text, durationMs: performance.now() - startedAt },
      ]);
      contextSent = true;
      setSubmittedQuestion('');
      if (followingLatest) host?.revealLatest();
      host?.focusInput();
    } catch (cause) {
      if (controller !== request || request.signal.aborted) return;
      setError(cause instanceof Error ? cause.message : String(cause));
      if (question()) setFailedQuestion(submittedDraft);
      else resetDraft(submittedDraft);
      setSubmittedQuestion('');
      host?.focusInput();
    } finally {
      if (controller === request) {
        controller = undefined;
        setPending(false);
      }
    }
  }

  function abort() {
    controller?.abort();
    controller = undefined;
  }

  function stop() {
    abort();
    setPending(false);
    if (!question()) resetDraft(submittedDraft);
    setSubmittedQuestion('');
    host?.focusInput();
  }

  function attach(next: SideQuestionThreadHost): () => void {
    host = next;
    return () => {
      if (host === next) host = undefined;
    };
  }

  /** True once, so returning to a conversation never repeats the question it opened with. */
  function takeInitialQuestion(): boolean {
    const take = initialQuestionPending;
    initialQuestionPending = false;
    return take;
  }

  return {
    question,
    caret,
    turns,
    submittedQuestion,
    failedQuestion,
    pending,
    error,
    setError,
    minimumHeight,
    setMinimumHeight,
    updateDraft,
    rememberCaret,
    restoreDraft,
    unavailableReason,
    ask,
    retry,
    abort,
    stop,
    attach,
    takeInitialQuestion,
  };
}

export function sideQuestionPromptUnavailableReason(text: string): string | null {
  const prompt = getSideQuestionText(text) ?? text;
  if (getSkillReferences(prompt).length) return 'Side questions cannot use skills';
  if (
    !state.autoAttachProblems &&
    (prompt.includes(PROBLEMS_REFERENCE) ||
      state.inlineProblems.some((reference) => prompt.includes(problemReferenceMarker(reference))))
  ) {
    return 'Enable problems context before asking a side question';
  }
  if (/^\s*\/[\w-]+(?:\s|$)/.test(prompt)) return 'Side questions cannot run commands';
  const mentions = Array.from(prompt.matchAll(/(?:^|\s)@([^\s]+)/g), (match) =>
    match[1]!.replace(/[,.!?;:]+$/, '')
  );
  if (state.allAgents.some((agent) => mentions.includes(agent.name))) {
    return 'Side questions cannot call subagents';
  }
  if (/\bsession:[\w-]+/.test(prompt)) return 'Side questions cannot load other conversations';
  return null;
}

export function sideQuestionUnavailableReason(draft = inputText()): string | null {
  const serverReason = serverUnavailableReason();
  if (serverReason) return serverReason;
  const session = state.sessions.find((entry) => entry.id === state.activeSessionId);
  if (!session) return 'Open a conversation';
  if (state.nativePdfs.length) {
    return 'Remove PDFs to ask a side question';
  }
  const promptReason = sideQuestionPromptUnavailableReason(draft);
  if (promptReason) return promptReason;
  return null;
}

function describeContextSource(
  text: string,
  filename?: string
): Omit<SideQuestionContextSource, 'length'> {
  if (filename) {
    return { label: filename, removal: 'Remove the attachment from the composer.' };
  }
  const editorText = state.editorContext.editorText;
  if (editorText && text.startsWith('[Unsaved ')) {
    return {
      label: `unsaved text from ${editorText.relativePath}`,
      removal: 'Save the file, or click its chip above the composer to exclude it.',
    };
  }
  if (state.terminalSelection && text.startsWith('[Selection from terminal ')) {
    return {
      label: `the ${state.terminalSelection.terminalName} terminal selection`,
      removal: 'Remove the attachment from the composer.',
    };
  }
  if (text.startsWith(EXTENSION_CONTEXT_MARKER) || text.startsWith('[Database context]')) {
    return {
      label: 'the current editor context',
      removal: 'Click its chip above the composer to exclude it.',
    };
  }
  return {
    label: text.split('\n', 1)[0]!.slice(0, 80),
    removal: 'Remove it from the composer.',
  };
}

function captureSideQuestionContext(
  question: string,
  sessionID: string
): Pick<SideQuestionView, 'context' | 'largestContext'> {
  const sourcePrompt = question || (getSideQuestionText(inputText()) ?? inputText());
  // Reuse attachment formatting, not model/agent routing or main-send side effects.
  const payload = buildSessionSendBody(
    {
      selectedAgent: null,
      selectedModel: null,
      providers: [],
      providerDefaults: {},
      modelVariantSelections: {},
      editorContext: state.editorContext,
      terminalSelection: state.terminalSelection,
      droppedFiles: state.droppedFiles,
      clipboardImages: [],
      nativePdfs: [],
      attachedDiagnostics: state.attachedDiagnostics,
      inlineProblems: state.inlineProblems,
      issuesEnabled: state.issuesEnabled,
      autoAttachProblems: state.autoAttachProblems,
      autoAttachActiveFile: state.autoAttachActiveFile,
    },
    sessionID,
    sourcePrompt,
    getCurrentDocumentEnabled
  );
  // The question remains editable; opening from the title menu must not copy the main draft.
  const parts = payload?.body.parts.slice(sourcePrompt.trim() ? 1 : 0) ?? [];
  let largestContext: SideQuestionContextSource | undefined;
  const blocks = parts.map((part) => {
    const text = formatContextPart(part);
    if (text.length > (largestContext?.length ?? 0)) {
      largestContext = {
        ...describeContextSource(text, part.type === 'file' ? part.filename : undefined),
        length: text.length,
      };
    }
    return text;
  });
  return blocks.length ? { context: blocks.join('\n\n'), largestContext } : {};
}

function formatContextPart(part: SessionSendBody['parts'][number]): string {
  if (part.type === 'text' && part.text !== undefined) return part.text;
  const text =
    part.type === 'file' && part.mime === 'text/plain' && part.url
      ? readPastedTextDataUrl(part.url)
      : null;
  if (text === null) throw new Error('This attachment cannot be used in a side question');
  const fence = '`'.repeat(
    Math.max(3, ...Array.from(text.matchAll(/`{3,}/g), (match) => match[0].length + 1))
  );
  return `[Unsaved buffer from ${part.filename ?? 'pasted-text.txt'} lines 1-${text.split(/\r?\n/).length}]\n${fence}text\n${text}\n${fence}`;
}

export function openSideQuestion(question = '', draft = inputText()): boolean {
  const prompt = stripClipboardImagePlaceholders(question, state.clipboardImages).trim();
  const reason =
    sideQuestionUnavailableReason(draft) ?? sideQuestionPromptUnavailableReason(prompt);
  if (reason || state.serverStatus.state !== 'running') return false;
  const session = state.sessions.find((entry) => entry.id === state.activeSessionId);
  if (!session) return false;
  let captured: ReturnType<typeof captureSideQuestionContext>;
  try {
    captured = captureSideQuestionContext(prompt, session.id);
    const limitError = getSideQuestionLimitError(
      { question: prompt, context: captured.context },
      captured.largestContext
    );
    if (limitError) {
      showSessionActionFeedback(limitError, 'warning', undefined, true);
      return false;
    }
  } catch (cause) {
    showSessionActionFeedback(cause instanceof Error ? cause.message : String(cause), 'warning');
    return false;
  }
  const source: SideQuestionSource = {
    sessionID: session.id,
    directory: session.directory,
    question: prompt,
    ...captured,
  };
  closeSideQuestions((view) => view.sessionID === source.sessionID);
  const view: SideQuestionView = {
    ...source,
    serverURL: state.serverStatus.url,
    thread: createSideQuestionThread(source),
  };
  setSideQuestionViews((views) => [...views, view]);
  return true;
}

/** Discards matching threads and cancels their requests. Without a filter, discards them all. */
export function closeSideQuestions(matches: (view: SideQuestionView) => boolean = () => true) {
  for (const view of untrack(sideQuestionViews)) {
    if (matches(view)) view.thread.abort();
  }
  setSideQuestionViews((views) => views.filter((view) => !matches(view)));
}
