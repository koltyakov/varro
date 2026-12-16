import { createSignal } from 'solid-js';
import { getSideQuestionLimitError, getSideQuestionText } from '../../../shared/side-question';
import type { SideQuestionContextSource } from '../../../shared/side-question';
import { readPastedTextDataUrl } from '../../../shared/pasted-text';
import { getSkillReferences } from '../../../shared/skill-reference';
import { EXTENSION_CONTEXT_MARKER } from '../../../shared/extension-context';
import { buildSessionSendBody } from '../../hooks/session/session-send';
import type { SessionSendBody } from '../../hooks/session/session-send';
import { showSessionActionFeedback } from './SessionActionFeedback';
import { getCurrentDocumentEnabled, inputText, state } from '../../lib/state';
import { PROBLEMS_REFERENCE, problemReferenceMarker } from '../../lib/editor-problems';
import { stripClipboardImagePlaceholders } from '../../lib/clipboard-images';

export const SIDE_QUESTION_IMAGE_HINT =
  'Images are not included in side questions. Kept attached for your next regular message.';

type SideQuestionView = {
  sessionID: string;
  directory: string;
  serverURL: string;
  question: string;
  context?: string;
  largestContext?: SideQuestionContextSource;
};

// The chat shell closes it from cleanup when it unmounts.
const [sideQuestionView, setSideQuestionView] = createSignal<SideQuestionView | null>(null, {
  ownedWrite: true,
});
export { sideQuestionView };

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

export function sideQuestionUnavailableReason(
  checkComposerDraft = true,
  draft = inputText()
): string | null {
  if (state.serverStatus.state !== 'running') return 'Connect to OpenCode';
  if (state.serverStatus.apiVersion !== 2) return 'Requires OpenCode V2';
  const session = state.sessions.find((entry) => entry.id === state.activeSessionId);
  if (!session) return 'Open a conversation';
  if (!checkComposerDraft) return null;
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
    sideQuestionUnavailableReason(true, draft) ?? sideQuestionPromptUnavailableReason(prompt);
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
  setSideQuestionView({
    sessionID: session.id,
    directory: session.directory,
    serverURL: state.serverStatus.url,
    question: prompt,
    ...captured,
  });
  return true;
}

export function closeSideQuestion() {
  setSideQuestionView(null);
}
