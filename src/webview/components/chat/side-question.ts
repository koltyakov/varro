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
import { showComposerNotice } from '../chat-input/ComposerNotice';
import { getCurrentDocumentEnabled, inputText, requestComposerFocus, state } from '../../lib/state';
import { PROBLEMS_REFERENCE, problemReferenceMarker } from '../../lib/editor-problems';
import { stripClipboardImagePlaceholders } from '../../lib/clipboard-images';
import { apiCall } from '../../lib/bridge';
import { createComposerHistory } from '../../lib/composer-history';
import type { ComposerHistoryAction, ComposerSnapshot } from '../../lib/composer-history';

export const SIDE_QUESTION_IMAGE_HINT =
  'Images are not included in side questions. Kept attached for your next regular message.';

/** How long a closed side question can still be restored. */
export const SIDE_QUESTION_UNDO_SECONDS = 5;

type CapturedContext = {
  context?: string;
  largestContext?: SideQuestionContextSource;
};

type SideQuestionSource = CapturedContext & {
  sessionID: string;
  directory: string;
  question: string;
};

type SideQuestionView = SideQuestionSource & {
  serverURL: string;
  thread: SideQuestionThread;
};

type TimedSideQuestionTurn = SideQuestionTurn & { durationMs: number };

/** The mounted panel. A minimized, closed, or background thread has none. */
type SideQuestionThreadHost = {
  isFollowingLatest: () => boolean;
  revealLatest: () => void;
  focusInput: () => void;
  /** The panel decides whether an answer may take the keyboard. */
  answerArrived: () => void;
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

/** The active conversation's side question while its panel shows. */
export function openSideQuestionView(): SideQuestionView | null {
  const view = sideQuestionView();
  return view && !view.thread.parked() ? view : null;
}

/** The active conversation's side question while it is a row above the composer. */
export function parkedSideQuestionView(): SideQuestionView | null {
  const view = sideQuestionView();
  return view?.thread.parked() ? view : null;
}

/** Changes when the user minimizes or closes a side question, so its row can come into view. */
export const [sideQuestionParkedKey, setSideQuestionParkedKey] = createSignal(0, {
  ownedWrite: true,
});

// A managed OpenCode process can get a new port when it restarts.
const LOCAL_SERVER = /^http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/;

/** Check every thread, including minimized ones and those in background conversations. */
export function sideQuestionChanges() {
  const status = state.serverStatus;
  const reconnected: SideQuestionView[] = [];
  const stale = sideQuestionViews().filter((view) => {
    // A missing record only means that the conversation is not loaded, not that it was deleted.
    const session = state.sessions.find((entry) => entry.id === view.sessionID);
    if (session && session.directory !== view.directory) return true;
    if (status.state === 'starting' && state.serverReconnecting) return false;
    if (status.state !== 'running' || status.apiVersion !== 2) return true;
    if (status.url === view.serverURL) return false;
    const host = state.serverReconnecting && status.url.match(LOCAL_SERVER)?.[1];
    if (!host || view.serverURL.match(LOCAL_SERVER)?.[1] !== host) return true;
    reconnected.push(view);
    return false;
  });
  return { stale, reconnected, url: status.state === 'running' ? status.url : undefined };
}

/** Already sent, but its largest item still explains why a conversation is full. */
function withoutContext({ largestContext }: CapturedContext): CapturedContext {
  return { largestContext };
}

function serverUnavailableReason(): string | null {
  if (state.serverReconnecting || state.serverStatus.state !== 'running')
    return 'Connect to OpenCode';
  if (state.serverStatus.apiVersion !== 2) return 'Requires OpenCode V2';
  return null;
}

/** Owns the thread and its request, so both outlive the panel while it is not shown. */
export function createSideQuestionThread(source: SideQuestionSource) {
  const [question, setQuestion] = createSignal(source.question);
  const [caret, setCaret] = createSignal(source.question.length);
  const [turns, setTurns] = createSignal<TimedSideQuestionTurn[]>([]);
  const [submittedQuestion, setSubmittedQuestion] = createSignal('');
  // Kept apart from the draft only when a newer draft or context exists; otherwise it returns to
  // the composer.
  const [failedQuestion, setFailedQuestion] = createSignal('');
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal('');
  const [minimumHeight, setMinimumHeight] = createSignal(0);
  const [minimized, setMinimized] = createSignal(false);
  const [expanded, setExpanded] = createSignal(false);
  // What arrived while no panel was mounted to show it.
  const [unseen, setUnseen] = createSignal<'answer' | 'error' | null>(null);
  // Set while the closed thread can still be restored. The chat shell's cleanup clears it.
  const [undoSeconds, setUndoSeconds] = createSignal<number | null>(null, { ownedWrite: true });
  const [readDraftVersion, setDraftVersion] = createSignal(0);
  let currentDraftVersion = 0;
  let submittedDraft = '';
  // Sent with the next question only. Its turn then carries it in the history.
  let captured: CapturedContext = source;
  let latestContext = source.context;
  let failedContext: CapturedContext = {};
  let initialQuestionPending = !!source.question.trim();
  let focusPending = true;
  // Null follows the latest answer.
  let readingPosition: number | null = null;
  let undoTimer: ReturnType<typeof setInterval> | undefined;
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

  /** Counts every change to the draft, including ones Solid has not published yet. */
  function draftVersion(): number {
    readDraftVersion();
    return currentDraftVersion;
  }

  const markDraftChanged = () => setDraftVersion(++currentDraftVersion);

  function resetDraft(text: string) {
    markDraftChanged();
    setQuestion(text);
    setCaret(text.length);
    composerHistory.reset(snapshot(text, text.length));
  }

  function updateDraft(text: string, offset: number) {
    markDraftChanged();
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
    markDraftChanged();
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

  /** Repeats a failed question with its own context, without touching the newer draft. */
  function retry(): boolean {
    return submit(failedQuestion(), failedContext);
  }

  function limitError(draft: string, { context, largestContext }: CapturedContext) {
    return getSideQuestionLimitError(
      { question: draft, context, history: turns() },
      largestContext
    );
  }

  function submit(draft: string, sent = captured): boolean {
    if (!draft || controller) return false;
    const reason = serverUnavailableReason() ?? sideQuestionPromptUnavailableReason(draft);
    if (reason) {
      setError(reason);
      return false;
    }
    const history = turns();
    const prompt: SideQuestionPrompt = { question: draft };
    if (sent.context) prompt.context = sent.context;
    const body: SideQuestionRequest = { ...prompt };
    if (history.length) {
      body.history = history.map(({ durationMs: _, ...turn }) => turn);
    }
    const limitReason = limitError(draft, sent);
    if (limitReason) {
      // The context is a snapshot, so removing an attachment does not change it by itself.
      setError(
        prompt.context ? `${limitReason} Then enter /btw to refresh the context.` : limitReason
      );
      return false;
    }
    controller = new AbortController();
    setPending(true);
    setError('');
    setSubmittedQuestion(formatSideQuestion(prompt));
    setFailedQuestion('');
    submittedDraft = draft;
    readingPosition = null;
    void requestAnswer(controller, prompt, body, history, sent);
    return true;
  }

  async function requestAnswer(
    request: AbortController,
    prompt: SideQuestionPrompt,
    body: SideQuestionRequest,
    history: TimedSideQuestionTurn[],
    sent: CapturedContext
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
            // The panel shows its own progress, and another chat may be active by now.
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
      // A question asked meanwhile may have captured newer context for the next one.
      if (captured.context === sent.context) captured = withoutContext(captured);
      setSubmittedQuestion('');
      if (!host) setUnseen('answer');
      if (followingLatest) host?.revealLatest();
      host?.answerArrived();
    } catch (cause) {
      if (controller !== request || request.signal.aborted) return;
      setError(cause instanceof Error ? cause.message : String(cause));
      if (question() || captured.context !== sent.context) {
        setFailedQuestion(submittedDraft);
        failedContext = sent;
      } else resetDraft(submittedDraft);
      setSubmittedQuestion('');
      if (!host) setUnseen('error');
      host?.answerArrived();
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
    if (untrack(unseen) === 'answer') readingPosition = null;
    setUnseen(null);
    return () => {
      if (host === next) host = undefined;
    };
  }

  /** True once after the user opens the panel, but not when switching back to its conversation. */
  function takeFocusRequest(): boolean {
    const take = focusPending;
    focusPending = false;
    return take;
  }

  /** Where to scroll when the panel mounts or changes width. Null means the latest answer. */
  function getReadingPosition(): number | null {
    return readingPosition;
  }

  function rememberReadingPosition(position: number | null) {
    readingPosition = position;
  }

  /** The minimized or closed thread shows as a row above the composer. */
  const parked = () => minimized() || undoSeconds() !== null;

  /** Nothing would be lost by discarding it. */
  function isEmpty(): boolean {
    return !turns().length && !pending() && !question().trim() && !failedQuestion();
  }

  /** The question that identifies the thread in its row. */
  function label(): string {
    const latest = pending()
      ? submittedDraft
      : failedQuestion() || (error() && question()) || turns().at(-1)?.question || question();
    return latest.trim() || 'Side question';
  }

  function minimize() {
    setMinimized(true);
  }

  /** Shows the panel again. */
  function reopen() {
    focusPending = !host;
    setMinimized(false);
  }

  function stopUndoTimer() {
    clearInterval(undoTimer);
    undoTimer = undefined;
    setUndoSeconds(null);
  }

  /** Keeps the thread and its request until the countdown ends. */
  function startUndoCountdown(isHeld: () => boolean, onExpire: () => void) {
    stopUndoTimer();
    let left = SIDE_QUESTION_UNDO_SECONDS;
    setUndoSeconds(left);
    undoTimer = setInterval(() => {
      if (isHeld()) return;
      left -= 1;
      if (left > 0) setUndoSeconds(left);
      else onExpire();
    }, 1000);
  }

  /** Returns to the panel or the minimized row, whichever was closed. */
  function undoClose() {
    focusPending = true;
    stopUndoTimer();
  }

  function dispose() {
    stopUndoTimer();
    abort();
  }

  /**
   * Asks in the existing thread, with the context of the moment instead of the first question's.
   * Returns why the question cannot be taken, and changes nothing then.
   */
  function continueWith(text: string, context: CapturedContext): string | null {
    // The model has unchanged context already, or gets it with the question that still holds it.
    // A repeat would only use up the conversation's limit.
    const next = context.context === latestContext ? captured : context;
    const isRunning = !!controller;
    // Waits behind the running question.
    const draft = [question(), text].filter((part) => part.trim()).join('\n');
    if (text && isRunning && draft.length > MAX_SIDE_QUESTION_LENGTH) {
      return `The side question draft would get too long. Both together exceed ${MAX_SIDE_QUESTION_LENGTH.toLocaleString('en-US')} characters. Send or shorten that draft first.`;
    }
    const reason = text && !isRunning ? limitError(text, next) : null;
    if (reason) return reason;
    captured = next;
    latestContext = context.context;
    if (text && isRunning) updateDraft(draft, draft.length);
    else if (text) submit(text);
    reopen();
    host?.revealLatest();
    host?.focusInput();
    return null;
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
    draftVersion,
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
    stop,
    attach,
    takeInitialQuestion,
    takeFocusRequest,
    getReadingPosition,
    rememberReadingPosition,
    minimized,
    parked,
    expanded,
    setExpanded,
    unseen,
    undoSeconds,
    isEmpty,
    label,
    minimize,
    reopen,
    startUndoCountdown,
    undoClose,
    continueWith,
    dispose,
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

function captureSideQuestionContext(question: string, sessionID: string): CapturedContext {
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
  let captured: CapturedContext;
  try {
    captured = captureSideQuestionContext(prompt, session.id);
    const limitError = getSideQuestionLimitError(
      { question: prompt, context: captured.context },
      captured.largestContext
    );
    if (limitError) {
      showComposerNotice(`Side question is too large: ${limitError}`);
      return false;
    }
  } catch (cause) {
    showComposerNotice(cause instanceof Error ? cause.message : String(cause));
    return false;
  }
  const current = untrack(sideQuestionView);
  if (current && untrack(current.thread.undoSeconds) === null) {
    const refusal = untrack(() => current.thread.continueWith(prompt, captured));
    if (refusal) showComposerNotice(refusal);
    return !refusal;
  }
  const source: SideQuestionSource = {
    sessionID: session.id,
    directory: session.directory,
    question: prompt,
    ...captured,
  };
  // A conversation keeps one side question, so a new one ends the countdown of a closed one.
  discardSideQuestions((view) => view.sessionID === source.sessionID);
  const view: SideQuestionView = {
    ...source,
    serverURL: state.serverStatus.url,
    thread: createSideQuestionThread(source),
  };
  setSideQuestionViews((views) => [...views, view]);
  return true;
}

/** Discards matching threads and cancels their requests. Without a filter, discards them all. */
export function discardSideQuestions(matches: (view: SideQuestionView) => boolean = () => true) {
  for (const view of untrack(sideQuestionViews)) {
    if (matches(view)) view.thread.dispose();
  }
  setSideQuestionViews((views) => views.filter((view) => !matches(view)));
}

export function toggleSideQuestion(): boolean {
  const view = sideQuestionView();
  if (!view || view.thread.undoSeconds() !== null) return openSideQuestion();
  if (view.thread.minimized()) {
    view.thread.reopen();
  } else {
    if (view.thread.isEmpty()) closeSideQuestion(view);
    else minimizeSideQuestion(view);
    requestComposerFocus();
  }
  return true;
}

export function minimizeSideQuestion(view: SideQuestionView) {
  view.thread.minimize();
  setSideQuestionParkedKey((key) => key + 1);
}

/** Closes the thread, and discards it once its undo countdown ends. */
export function closeSideQuestion(view: SideQuestionView) {
  const discard = () => discardSideQuestions((entry) => entry === view);
  if (untrack(view.thread.isEmpty)) {
    discard();
    return;
  }
  view.thread.startUndoCountdown(
    () => view.sessionID === state.activeSessionId && isUndoHeld(),
    discard
  );
  setSideQuestionParkedKey((key) => key + 1);
}

// An element can be removed or hidden without a leave or blur event, so check it on use and do
// not keep it alive.
let pointerHolder: WeakRef<HTMLElement> | undefined;
let focusHolder: WeakRef<HTMLElement> | undefined;

function isUndoHeld(): boolean {
  return (
    !!pointerHolder?.deref()?.isConnected ||
    !!focusHolder?.deref()?.contains(document.activeElement)
  );
}

/** Pauses the countdown while the pointer or keyboard focus is on the element. */
export function holdSideQuestionUndo(element: HTMLElement) {
  const holder = new WeakRef(element);
  element.addEventListener('pointerenter', () => (pointerHolder = holder));
  element.addEventListener('pointerleave', () => (pointerHolder = undefined));
  element.addEventListener('focusin', () => (focusHolder = holder));
}
