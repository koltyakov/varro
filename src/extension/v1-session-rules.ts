/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof -- Sessions, statuses, and messages are read from the OpenCode server; validate each field before using it. */
import type { PermissionRule } from '../shared/opencode-types';
import { createOpenCodeMessageID } from '../shared/opencode-id';
import {
  getSafeDefaultPermissionRules,
  getSessionPermissionRulesForMode,
} from '../shared/permission-rules';
import type { PermissionMode } from '../shared/protocol';
import { mergeVarroSessionMetadata } from '../shared/session-selection-metadata';
import { asRecord } from '../shared/type-utils';
import type { UnknownRecord } from '../shared/type-utils';
import { logger } from './logger';

/** Names no tool. A replaced list always starts with this rule, because V1 needs one entry. */
const PLACEHOLDER_RULE = 'varro-rule-reset';

/** The empty message that `replaceV1SessionRules` adds and deletes again. */
export function isV1RulePlaceholderMessage(info: unknown): boolean {
  return asRecord(asRecord(info)?.tools)?.[PLACEHOLDER_RULE] === true;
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

/**
 * Replaces the rules of a V1 session. An update only appends to the list. A prompt with a `tools`
 * record replaces it, so this adds an empty message without running the model and then deletes it.
 *
 * Returns false when the session cannot be changed now: a running turn would pick the message up,
 * and any prompt discards undone messages.
 */
export async function replaceV1SessionRules(
  request: (method: string, path: string, body?: UnknownRecord) => Promise<unknown>,
  session: UnknownRecord & { id: string },
  mode: PermissionMode | null,
  ownRules: readonly PermissionRule[]
): Promise<boolean> {
  const model = asRecord(session.model);
  if (typeof session.agent !== 'string' || !model || session.revert) return false;
  const statuses = asRecord(await request('GET', '/session/status'));
  if (!statuses || (asRecord(statuses[session.id])?.type ?? 'idle') !== 'idle') return false;

  const path = `/session/${encodeURIComponent(session.id)}`;
  const messageID = createOpenCodeMessageID();
  const modeRules =
    mode === 'default'
      ? getSafeDefaultPermissionRules()
      : mode
        ? getSessionPermissionRulesForMode(mode, 'update')
        : [];
  const update: UnknownRecord = {
    permission: [...modeRules, ...ownRules],
    metadata: mergeVarroSessionMetadata(session.metadata, {
      permissionRulesStart: { sessionID: session.id, index: 1 + modeRules.length },
    }),
  };
  const placeholder: UnknownRecord = {
    messageID,
    noReply: true,
    // The session's current selection, so the message does not change it.
    agent: session.agent,
    model: { providerID: model.providerID, modelID: model.id },
    tools: { [PLACEHOLDER_RULE]: true },
    parts: [],
  };
  if (typeof model.variant === 'string' && model.variant !== 'default')
    placeholder.variant = model.variant;
  try {
    try {
      await request('POST', `${path}/message`, placeholder);
    } catch (err) {
      logger.warn(
        `Could not replace session rules: ${err instanceof Error ? err.message : String(err)}`
      );
      return false;
    }
    // The list has no denials until this succeeds. Repeating it is harmless, so retry once.
    try {
      await request('PATCH', path, update).catch(() => request('PATCH', path, update));
    } catch (cause) {
      throw new Error(
        'OpenCode did not save the session rules. Add your deny rules again before you continue.',
        { cause }
      );
    }
    return true;
  } finally {
    await request('DELETE', `${path}/message/${messageID}`).catch((err: unknown) => {
      logger.warn(
        `Could not remove the rule placeholder message: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  }
}
