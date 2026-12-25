/* oxlint-disable anti-slop/no-unknown-parameters -- Session metadata is an external OpenCode boundary; validate selections before restoring them. */
import type { PermissionRule } from './opencode-types';
import { VARRO_SESSION_METADATA_VERSION } from './protocol';
import type { ChatModelSelection, PermissionMode } from './protocol';
import { asRecord, isString } from './type-utils';
import type { UnknownRecord } from './type-utils';

export type SessionSelectionMetadata = {
  model?: ChatModelSelection;
  agent?: string;
};

type VarroModelMetadata = {
  provider: string;
  model: string;
  variant?: string;
};

/** Session rules that must be written again after a V1 rule replacement. See `replaceV1SessionRules`. */
export type V1RuleReplacement = {
  sessionID: string;
  /** The message that clears the list. The rule it leaves there contains this ID. */
  messageID: string;
  rules: PermissionRule[];
  /** Where the user's own rules start in `rules`. */
  ownStart: number;
};

export function mergeVarroSessionMetadata(
  metadata: unknown,
  update: SessionSelectionMetadata & {
    permissionMode?: PermissionMode;
    /** Where the user's own session permission rules start. See `splitSessionPermissionRules`. */
    permissionRulesStart?: { sessionID: string; index: number };
    /** `null` removes it. */
    permissionRulesReplacement?: V1RuleReplacement | null;
  }
) {
  const existing = asRecord(metadata);
  const varro: UnknownRecord = {
    ...asRecord(existing?.varro),
    schemaVersion: VARRO_SESSION_METADATA_VERSION,
  };
  if (update.permissionMode !== undefined) varro.permissionMode = update.permissionMode;
  if (update.permissionRulesStart) varro.permissionRulesStart = update.permissionRulesStart;
  if (update.permissionRulesReplacement)
    varro.permissionRulesReplacement = update.permissionRulesReplacement;
  else if (update.permissionRulesReplacement === null) delete varro.permissionRulesReplacement;
  if (update.agent !== undefined) varro.agent = update.agent;
  if (update.model) {
    const model: VarroModelMetadata = {
      provider: update.model.providerID,
      model: update.model.modelID,
    };
    if (update.model.variant) model.variant = update.model.variant;
    varro.model = model;
  }
  return { ...existing, varro };
}

export function readSessionModelMetadata(metadata: unknown): ChatModelSelection | undefined {
  const model = asRecord(asRecord(asRecord(metadata)?.varro)?.model);
  if (
    !isString(model?.provider) ||
    !model.provider.trim() ||
    !isString(model.model) ||
    !model.model.trim() ||
    (model.variant !== undefined && !isString(model.variant))
  )
    return undefined;
  const selection: ChatModelSelection = { providerID: model.provider, modelID: model.model };
  if (model.variant) selection.variant = model.variant;
  return selection;
}

export function readSessionAgentMetadata(metadata: unknown): string | undefined {
  const agent = asRecord(asRecord(metadata)?.varro)?.agent;
  return isString(agent) && agent.trim() ? agent : undefined;
}
