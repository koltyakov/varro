/** A fork names its copied messages after its own creation event and their position, without padding. */
const COPIED_MESSAGE_ID = /^(msg_[^_]+)_(\d+)$/;

/**
 * Whether a message is the boundary or comes after it in the same session. Message IDs sort by
 * creation, except that the copied messages of a fork sort by the number at the end.
 */
export function isMessageAtOrAfter(messageID: string, boundaryID: string): boolean {
  const message = COPIED_MESSAGE_ID.exec(messageID);
  const boundary = message && COPIED_MESSAGE_ID.exec(boundaryID);
  return message && boundary && message[1] === boundary[1]
    ? Number(message[2]) >= Number(boundary[2])
    : messageID >= boundaryID;
}
