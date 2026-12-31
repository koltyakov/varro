const BASE62_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
// OpenCode stores timestamp * 0x1000 in six bytes, leaving 36 timestamp bits.
const OPEN_CODE_TIMESTAMP_RANGE_MS = 1n << 36n;

let lastMessageTimestamp = 0;
let messageTimestampEra: bigint | null = null;
let fallbackRandomSequence = 0;

export function createOpenCodeMessageID(): string {
  // Keep locally generated prompts after the preceding server message and in
  // lexical order when several sends happen within the same millisecond.
  const timestamp = Math.max(Date.now() + 1, lastMessageTimestamp + 1);
  lastMessageTimestamp = timestamp;
  const fullTimestamp = BigInt(timestamp);
  const timestampEra = fullTimestamp / OPEN_CODE_TIMESTAMP_RANGE_MS;
  messageTimestampEra ??= timestampEra;
  if (timestampEra !== messageTimestampEra) {
    throw new Error('OpenCode message ID uint48 timestamp era wrapped');
  }
  const encoded = (fullTimestamp % OPEN_CODE_TIMESTAMP_RANGE_MS) * 0x1000n + 1n;
  return `msg_${encoded.toString(16).padStart(12, '0')}${randomBase62(14)}`;
}

/** Replaces the end of the random part, so that every Varro app recognizes the prompt. */
const AUTOMATIC_SUFFIX = 'VrAuto';

/** The ID of a prompt that Varro sends by itself. Unlike one from a person, it never ends a Stop. */
export function toAutomaticMessageID(messageID: string): string {
  return `${messageID.slice(0, -AUTOMATIC_SUFFIX.length)}${AUTOMATIC_SUFFIX}`;
}

export function isAutomaticMessageID(messageID: string): boolean {
  return messageID.endsWith(AUTOMATIC_SUFFIX);
}

/** A newer ID for the same prompt. */
export function renewMessageID(messageID: string): string {
  const renewed = createOpenCodeMessageID();
  return isAutomaticMessageID(messageID) ? toAutomaticMessageID(renewed) : renewed;
}

function randomBase62(length: number): string {
  const bytes = new Uint8Array(length);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    fallbackRandomSequence += 1;
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = (fallbackRandomSequence + index * 31) % 256;
    }
  }
  return Array.from(bytes, (value) => BASE62_CHARS[value % BASE62_CHARS.length]).join('');
}
