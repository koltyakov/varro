/** Typed question only. Captured context counts toward MAX_SIDE_QUESTION_CONTEXT_LENGTH. */
export const MAX_SIDE_QUESTION_LENGTH = 8_000;
export const MAX_SIDE_QUESTION_ANSWER_LENGTH = 64_000;
/** Outlasts the transport's 180s session-generate limit so its timeout message wins. */
export const SIDE_QUESTION_TIMEOUT_MS = 185_000;
export const MAX_SIDE_QUESTION_TURNS = 12;
/** The question, its captured context, and all earlier side questions and answers. */
export const MAX_SIDE_QUESTION_CONTEXT_LENGTH = 128_000;

export type SideQuestionAnswer = { text: string };
export type SideQuestionPrompt = { question: string; context?: string };
export type SideQuestionTurn = SideQuestionPrompt & { answer: string };
export type SideQuestionRequest = SideQuestionPrompt & { history?: SideQuestionTurn[] };
/** The largest captured item, so an overflow error can say what to remove and how. */
export type SideQuestionContextSource = { label: string; length: number; removal: string };

export function formatSideQuestion(prompt: SideQuestionPrompt): string {
  return [prompt.question, prompt.context].filter(Boolean).join('\n\n');
}

/** Shared by the composer, dialog, and adapter so a request accepted by one is accepted by all. */
export function getSideQuestionLimitError(
  request: SideQuestionRequest,
  largest?: SideQuestionContextSource
): string | null {
  const count = (value: number) => value.toLocaleString('en-US');
  if (request.question.length > MAX_SIDE_QUESTION_LENGTH) {
    return `The question is ${count(request.question.length)} characters; the limit is ${count(MAX_SIDE_QUESTION_LENGTH)}. Shorten it.`;
  }
  const history = request.history ?? [];
  if (history.length >= MAX_SIDE_QUESTION_TURNS) {
    return `This side conversation is full at ${MAX_SIDE_QUESTION_TURNS} answers. Close it and start another.`;
  }
  const total = history.reduce(
    (length, turn) => length + formatSideQuestion(turn).length + turn.answer.length,
    formatSideQuestion(request).length
  );
  if (total <= MAX_SIDE_QUESTION_CONTEXT_LENGTH) return null;
  const source = largest && `${largest.label} (${count(largest.length)} characters)`;
  if (history.length) {
    const full = `This side conversation is full at ${count(MAX_SIDE_QUESTION_CONTEXT_LENGTH)} characters. Close it and start another.`;
    return largest && largest.length > total / 2
      ? `${full} Most of it is ${source}. ${largest.removal}`
      : full;
  }
  const overflow = `The question and its context are ${count(total)} characters; the limit is ${count(MAX_SIDE_QUESTION_CONTEXT_LENGTH)}.`;
  return largest
    ? `${overflow} The largest item is ${source}. ${largest.removal}`
    : `${overflow} Remove large attachments or turn off the current file in the composer.`;
}

export function getSideQuestionText(text: string): string | null {
  const match = text.trim().match(/^\/btw(?:\s+([\s\S]*))?$/i);
  return match ? (match[1]?.trim() ?? '') : null;
}
