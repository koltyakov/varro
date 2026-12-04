/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters -- Database and API records are untrusted and normalized before use. */
import type { SessionMessageInfo, SessionMessagesResponse } from '@opencode/client';
import { asRecord } from '../shared/type-utils';

const MOVES_LIMIT = 100;

/** A session's folder, as recorded by the session itself or by one of its moves. */
export type SessionPlacement = { projectID?: string; directory: string; subpath?: string };

/** Reads `{ location, projectID, subpath }`, which older records can contain only in part. */
export function parsePlacement(value: unknown): SessionPlacement | undefined {
  const record = asRecord(value);
  const directory = asRecord(record?.location)?.directory;
  if (typeof directory !== 'string' || !directory) return undefined;
  const placement: SessionPlacement = { directory };
  if (typeof record?.projectID === 'string') placement.projectID = record.projectID;
  if (typeof record?.subpath === 'string') placement.subpath = record.subpath;
  return placement;
}

/**
 * Finds where a session was before its first move after `startedAt`. Returns null when it did not
 * move later, and undefined when that is unknown. `readMoves` returns moves newest first.
 */
export async function readPlacementBeforeNextMove(
  readMoves: (query: string) => Promise<SessionMessagesResponse>,
  startedAt: number
): Promise<SessionPlacement | null | undefined> {
  const { data } = await readMoves(`type=location-switched&limit=${MOVES_LIMIT}&order=desc`);
  if (!Array.isArray(data)) throw new Error('Invalid OpenCode v2 message page');
  const next = data.findLast(
    (message) => message.type === 'location-switched' && message.time.created >= startedAt
  );
  // The first later move can be behind a full page. Servers without the filter return any message.
  if (data.length >= MOVES_LIMIT && data.at(-1)!.time.created >= startedAt) return undefined;
  return next ? parsePlacement(asRecord(next)?.previous) : null;
}

/** A fork names its copied messages after its own creation event and their original position. */
export function isCopiedMessage({ id }: Pick<SessionMessageInfo, 'id'>): boolean {
  return /^msg_[^_]+_\d+$/.test(id);
}

/**
 * Returns the folder in which each message of a page ran. `messages` are newest first, and
 * `directory` applies to the newest of them unless a move in the page says otherwise.
 * `copiedDirectory` is where the newest copied step of a fork ran.
 */
export function resolveMessageDirectories(
  messages: readonly SessionMessageInfo[],
  directory: string,
  copiedDirectory?: string
): Map<string, string> {
  const directories = new Map<string, string>();
  const moves = messages.filter((message) => message.type === 'location-switched');
  // A fork starts in its own folder, whatever moves it copied from its source.
  const newest = moves[0] && !isCopiedMessage(moves[0]) ? moves[0] : undefined;
  let current = parsePlacement(newest)?.directory ?? directory;
  let move = 0;
  let copied = false;
  for (const message of messages) {
    if (!copied && isCopiedMessage(message)) {
      copied = true;
      current = copiedDirectory ?? parsePlacement(moves[move])?.directory ?? current;
    }
    directories.set(message.id, current);
    if (message.type !== 'location-switched') continue;
    move += 1;
    // An empty folder is unknown. The session's present folder would be wrong here.
    const older = moves[move];
    const sameHistory = older && isCopiedMessage(older) === isCopiedMessage(message);
    current =
      parsePlacement(message.previous)?.directory ??
      (sameHistory ? parsePlacement(older)?.directory : undefined) ??
      '';
  }
  return directories;
}
