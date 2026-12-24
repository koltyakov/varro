import { createOpenCodeMessageID } from '../../shared/opencode-id';
import { client } from './client';
import { state } from './state';

const HISTORY_PAGE_SIZE = 50;

/**
 * The ID for sending a prompt again that did not arrive. OpenCode v2 accepts each ID once, so an
 * earlier request that still arrives changes nothing. OpenCode v1 before 1.19 does not answer an ID
 * older than the last reply, so a prompt needs a new one there.
 */
export function resendMessageId(messageId: string) {
  const { serverStatus } = state;
  return serverStatus.state === 'running' && serverStatus.apiVersion === 1
    ? createOpenCodeMessageID()
    : messageId;
}

/**
 * Reports whether OpenCode already has a prompt whose send was never confirmed. Reads back from the
 * newest message, and stops at `earlierMessageId`, a message known to precede the prompt.
 */
export async function promptWasAdmitted(
  sessionId: string,
  messageId: string,
  earlierMessageId?: string
) {
  if (state.messages.some((entry) => entry.info.id === messageId)) return true;
  const directory = state.sessions.find((session) => session.id === sessionId)?.directory;
  const readCursors = new Set<string>();
  let before: string | undefined;
  do {
    const page = await client.session.messages(sessionId, {
      limit: HISTORY_PAGE_SIZE,
      before,
      directory,
    });
    if (page.some((entry) => entry.info.id === messageId)) return true;
    if (page.some((entry) => entry.info.id === earlierMessageId)) return false;
    before = page.nextCursor;
    if (before && readCursors.has(before)) throw new Error('Message history did not advance');
    if (before) readCursors.add(before);
  } while (before);
  return false;
}
