/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof -- Sessions, statuses, and messages are read from the OpenCode server; validate each field before using it. */
import type { PermissionRule } from '../shared/opencode-types';
import { createOpenCodeMessageID } from '../shared/opencode-id';
import {
  getSafeDefaultPermissionRules,
  getSessionPermissionRulesForMode,
  isSamePermissionRule,
  readPermissionRules,
} from '../shared/permission-rules';
import type { PermissionMode } from '../shared/protocol';
import { mergeVarroSessionMetadata } from '../shared/session-selection-metadata';
import type { V1RuleReplacement } from '../shared/session-selection-metadata';
import { asRecord } from '../shared/type-utils';
import type { UnknownRecord } from '../shared/type-utils';
import { logger } from './logger';

type V1Session = UnknownRecord & { id: string };

export interface V1RuleServer {
  request(method: string, path: string, body?: UnknownRecord): Promise<unknown>;
  /** A turn that started without the session's rules was stopped. */
  onTurnStopped(): void;
}

/**
 * Names no tool. A replaced list always starts with this rule, because V1 needs one entry. The
 * message ID that follows it tells which replacement cleared the list.
 */
const PLACEHOLDER_RULE = 'varro-rule-reset';
const placeholderRule = (messageID: string) => `${PLACEHOLDER_RULE}-${messageID}`;

/** The empty message that `replaceV1SessionRules` adds and deletes again. */
export function isV1RulePlaceholderMessage(info: unknown): boolean {
  return Object.keys(asRecord(asRecord(info)?.tools) ?? {}).some((name) =>
    name.startsWith(PLACEHOLDER_RULE)
  );
}

/**
 * Subagents get a copy of every denial and external-directory rule in the parent's list, whether or
 * not a later rule replaced it. Appending a rule therefore cannot undo one of these for them.
 */
export function leavesInheritedV1Rules(
  stored: readonly PermissionRule[],
  next: readonly PermissionRule[]
): boolean {
  return stored.some(
    (rule) =>
      (rule.action === 'deny' || rule.permission === 'external_directory') &&
      !next.some(
        (other) =>
          other.permission === rule.permission &&
          other.pattern === rule.pattern &&
          other.action === rule.action
      )
  );
}

const sessionPath = (sessionID: string) => `/session/${encodeURIComponent(sessionID)}`;

function readReplacement(session: UnknownRecord): V1RuleReplacement | null {
  const stored = asRecord(asRecord(asRecord(session.metadata)?.varro)?.permissionRulesReplacement);
  // V1 copies the metadata of a session into its forks.
  if (
    !stored ||
    stored.sessionID !== session.id ||
    typeof stored.sessionID !== 'string' ||
    typeof stored.messageID !== 'string' ||
    typeof stored.ownStart !== 'number'
  )
    return null;
  return {
    sessionID: stored.sessionID,
    messageID: stored.messageID,
    rules: readPermissionRules(stored.rules),
    ownStart: stored.ownStart,
  };
}

function wasCleared(session: UnknownRecord, { messageID }: V1RuleReplacement): boolean {
  return readPermissionRules(session.permission)[0]?.permission === placeholderRule(messageID);
}

/** Where the stored rules are in the session's list again, or -1. */
function findRestoredRules(session: UnknownRecord, replacement: V1RuleReplacement): number {
  // Paths in a response can be spelled differently than in the request, but alike within it.
  const { rules } = readReplacement(session) ?? replacement;
  const current = readPermissionRules(session.permission);
  for (let start = 1; start + rules.length <= current.length; start += 1)
    if (rules.every((rule, index) => isSamePermissionRule(current[start + index]!, rule)))
      return start;
  return -1;
}

async function readSession(server: V1RuleServer, sessionID: string): Promise<V1Session> {
  const session = asRecord(await server.request('GET', sessionPath(sessionID)));
  if (session?.id !== sessionID) throw new Error('404 Session not found');
  return { ...session, id: sessionID };
}

async function isIdle(server: V1RuleServer, sessionID: string): Promise<boolean> {
  const statuses = asRecord(await server.request('GET', '/session/status'));
  return statuses !== null && (asRecord(statuses[sessionID])?.type ?? 'idle') === 'idle';
}

/**
 * Replaces the rules of a V1 session. An update only appends to the list. A prompt with a `tools`
 * record replaces it, so this adds an empty message without running the model and then deletes it.
 *
 * The list is empty in between, so the new rules are first stored in the session metadata, which
 * the message does not change. If this fails after that, `finishV1RuleReplacement` continues.
 *
 * Returns false when the session cannot be changed now: a running turn would pick the message up,
 * and any prompt discards undone messages. Throws when the new rules are not confirmed.
 */
export async function replaceV1SessionRules(
  server: V1RuleServer,
  session: V1Session,
  mode: PermissionMode | null,
  ownRules: readonly PermissionRule[]
): Promise<boolean> {
  const model = asRecord(session.model);
  if (typeof session.agent !== 'string' || !model || session.revert) return false;
  if (!(await isIdle(server, session.id))) return false;

  const path = sessionPath(session.id);
  const messageID = createOpenCodeMessageID();
  const modeRules =
    mode === 'default'
      ? getSafeDefaultPermissionRules()
      : mode
        ? getSessionPermissionRulesForMode(mode, 'update')
        : [];
  const replacement: V1RuleReplacement = {
    sessionID: session.id,
    messageID,
    rules: [...modeRules, ...ownRules],
    ownStart: modeRules.length,
  };
  const saved = asRecord(
    await server
      .request('PATCH', path, {
        metadata: mergeVarroSessionMetadata(session.metadata, {
          permissionRulesReplacement: replacement,
        }),
      })
      .catch((err: unknown) => {
        logger.warn(
          `Could not store session rules: ${err instanceof Error ? err.message : String(err)}`
        );
      })
  );
  if (!saved || readReplacement(saved)?.messageID !== messageID) return false;
  // An undo or a turn can have started meanwhile.
  if (saved.revert || !(await isIdle(server, session.id))) return false;

  const placeholder: UnknownRecord = {
    messageID,
    noReply: true,
    // The session's current selection, so the message does not change it.
    agent: session.agent,
    model: { providerID: model.providerID, modelID: model.id },
    tools: { [placeholderRule(messageID)]: true },
    parts: [],
  };
  if (typeof model.variant === 'string' && model.variant !== 'default')
    placeholder.variant = model.variant;
  let cleared: V1Session = {
    ...saved,
    id: session.id,
    permission: [{ permission: placeholderRule(messageID), pattern: '*', action: 'allow' }],
  };
  try {
    await server.request('POST', `${path}/message`, placeholder);
  } catch (err) {
    logger.warn(
      `Could not replace session rules: ${err instanceof Error ? err.message : String(err)}`
    );
    // Only the reply can be missing. The list tells whether the server applied the message.
    cleared = await readSession(server, session.id).catch((cause: unknown) => {
      throw unconfirmedRules(cause);
    });
    if (!wasCleared(cleared, replacement)) return false;
  }
  await finishV1RuleReplacement(server, cleared);
  return true;
}

function unconfirmedRules(cause: unknown): Error {
  return new Error(
    'OpenCode did not confirm the rules of this session. Varro keeps a copy and does not send messages here until the rules are back. Try again.',
    { cause }
  );
}

/**
 * Writes the rules of a replacement that cleared the list and did not finish, also after a restart.
 * Returns the current session. Throws when the rules are not confirmed. No message may be sent then.
 */
export async function finishV1RuleReplacement(
  server: V1RuleServer,
  session: V1Session
): Promise<V1Session> {
  const replacement = readReplacement(session);
  if (!replacement || !wasCleared(session, replacement)) return session;
  const path = sessionPath(session.id);
  try {
    const restored = await restoreRules(server, session, replacement);
    await stopTurnWithoutRules(server, session.id);
    await server
      .request('DELETE', `${path}/message/${replacement.messageID}`)
      .catch((err: unknown) => {
        logger.warn(
          `Could not remove the rule placeholder message: ${err instanceof Error ? err.message : String(err)}`
        );
      });
    // V1 writes metadata before rules, so removing the copy in the same request could lose both.
    const finished = asRecord(
      await server.request('PATCH', path, {
        metadata: mergeVarroSessionMetadata(restored.session.metadata, {
          permissionRulesStart: {
            sessionID: session.id,
            index: restored.start + replacement.ownStart,
          },
          permissionRulesReplacement: null,
        }),
      })
    );
    if (finished?.id !== session.id) throw new Error('404 Session not found');
    return { ...finished, id: session.id };
  } catch (cause) {
    throw unconfirmedRules(cause);
  }
}

async function restoreRules(
  server: V1RuleServer,
  session: V1Session,
  replacement: V1RuleReplacement
): Promise<{ session: V1Session; start: number }> {
  let current = session;
  for (let attempt = 0; ; attempt += 1) {
    const start = findRestoredRules(current, replacement);
    if (start >= 0) return { session: current, start };
    if (attempt === 2) throw new Error('The session list does not contain the rules');
    try {
      const updated = asRecord(
        await server.request('PATCH', sessionPath(session.id), { permission: replacement.rules })
      );
      current = { ...updated, id: session.id };
    } catch (err) {
      logger.warn(
        `Could not write session rules: ${err instanceof Error ? err.message : String(err)}`
      );
      current = await readSession(server, session.id);
    }
  }
}

/** V1 reads the rules when a turn starts. A turn that started too early never sees the new ones. */
async function stopTurnWithoutRules(server: V1RuleServer, sessionID: string): Promise<void> {
  if (await isIdle(server, sessionID)) return;
  await server.request('POST', `${sessionPath(sessionID)}/abort`);
  if (!(await isIdle(server, sessionID))) throw new Error('A turn without the rules still runs');
  server.onTurnStopped();
}
