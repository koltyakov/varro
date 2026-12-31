/* oxlint-disable anti-slop/no-unknown-parameters -- These parsers validate webview requests and untrusted model output at the I/O boundary. */
import { parseRequestChatModel } from './model-preferences';
import type { ChatModelSelection } from './protocol';
import { asRecord, isString } from './type-utils';

export const MAX_POLISH_TEXT_LENGTH = 20_000;
export const MAX_POLISH_CONTEXT_LENGTH = 2_000;
/** Long recordings are rewritten in full, which takes a small model a while. */
export const POLISH_GENERATION_TIMEOUT_MS = 90_000;
/** Leaves time for the server to start and for a helper session. */
export const POLISH_REQUEST_TIMEOUT_MS = POLISH_GENERATION_TIMEOUT_MS + 30_000;

export type DictationPolishInput = {
  /** Dictated words to clean up. */
  text: string;
  /** Draft around the dictation. It helps the model, but is never rewritten. */
  before: string;
  after: string;
};

export type DictationPolishRequest = DictationPolishInput & {
  /** Model of the chat the words were dictated in. It decides which small model polishes them. */
  chatModel: ChatModelSelection | null;
};

export function parseDictationPolishRequest(value: unknown): DictationPolishRequest {
  const record = asRecord(value);
  if (
    !isString(record?.text) ||
    !record.text.trim() ||
    record.text.length > MAX_POLISH_TEXT_LENGTH ||
    !isString(record.before) ||
    record.before.length > MAX_POLISH_CONTEXT_LENGTH ||
    !isString(record.after) ||
    record.after.length > MAX_POLISH_CONTEXT_LENGTH
  )
    throw new Error('Invalid dictation polish request');
  return {
    text: record.text,
    before: record.before,
    after: record.after,
    chatModel: parseRequestChatModel(record.chatModel),
  };
}

/** Null when the output cannot be a cleaned-up version of the dictation, for example an answer to it. */
export function normalizePolishedText(value: unknown, source: string): string | null {
  if (!isString(value)) return null;
  const text = value.replace(/\r\n?/g, '\n').trim();
  if (
    !text ||
    text.length > source.length * 1.5 + 200 ||
    // oxlint-disable-next-line no-control-regex -- Reject non-printing model output while allowing tabs and newlines.
    /[\u0000-\u0008\u000B-\u001F\u007F]/u.test(text)
  )
    return null;
  return text;
}
