/* oxlint-disable anti-slop/no-unknown-parameters -- These parsers validate webview requests and untrusted model output at the I/O boundary. */
import { parseRequestChatModel } from './model-preferences';
import type { ChatModelSelection } from './protocol';
import { asRecord, isString } from './type-utils';

/** Commands that finish sooner keep their own text. */
export const SHELL_TITLE_DELAY_MS = 3_000;
/** The start of a long script says enough about what it does. */
export const MAX_SHELL_TITLE_COMMAND_LENGTH = 4_000;
export const SHELL_TITLE_GENERATION_TIMEOUT_MS = 15_000;
export const SHELL_TITLE_REQUEST_TIMEOUT_MS = SHELL_TITLE_GENERATION_TIMEOUT_MS + 5_000;
/** Titles kept in memory. High enough that a service keeps its title while other commands run. */
export const MAX_SHELL_TITLES = 500;
const MAX_SHELL_TITLE_LENGTH = 80;

export type ShellTitleRequest = {
  command: string;
  sessionID: string;
  /** Model of the chat that ran the command. It decides which small model names it. */
  chatModel: ChatModelSelection | null;
};
/** Null when titles are off, unsupported by the server, or the model gave no usable title. */
export type ShellTitleResult = { title: string | null };

export function parseShellTitleRequest(value: unknown): ShellTitleRequest {
  const record = asRecord(value);
  if (
    !isString(record?.command) ||
    !record.command.trim() ||
    record.command.length > MAX_SHELL_TITLE_COMMAND_LENGTH ||
    !isString(record.sessionID) ||
    !/^[\w-]{1,200}$/.test(record.sessionID)
  )
    throw new Error('Invalid shell title request');
  return {
    command: record.command,
    sessionID: record.sessionID,
    chatModel: parseRequestChatModel(record.chatModel),
  };
}

export function normalizeShellTitle(value: unknown): string | null {
  if (!isString(value)) return null;
  const title = value
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim()
    .replace(/^["'`]+|["'`.…]+$/g, '')
    .trim();
  return title && title.length <= MAX_SHELL_TITLE_LENGTH ? title : null;
}
