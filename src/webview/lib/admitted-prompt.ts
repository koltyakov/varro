import { renewMessageID } from '../../shared/opencode-id';
import { client } from './client';
import { state } from './state';

const HISTORY_PAGE_SIZE = 50;

/**
 * The ID for sending a prompt again that did not arrive. OpenCode v2 accepts each ID once, so an
 * earlier request that still arrives changes nothing. Before 1.18.15 V1 can ignore an ID older
 * than the last reply. The webview only knows the API family, so renew on all V1 servers.
 */
export function resendMessageId(messageId: string) {
  const { serverStatus } = state;
  return serverStatus.state === 'running' && serverStatus.apiVersion === 1
    ? renewMessageID(messageId)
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
