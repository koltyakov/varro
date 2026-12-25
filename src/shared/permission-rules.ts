/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- Session rules and metadata are an external OpenCode boundary; validate each field before using them. */
import type { PermissionMode } from './protocol';
import type { Agent, PermissionRule } from './opencode-types';
import { asRecord } from './type-utils';

export const KNOWN_PERMISSION_NAMES = [
  'read',
  'edit',
  'glob',
  'grep',
  'list',
  'bash',
  'shell',
  'task',
  'external_directory',
  'todowrite',
  'question',
  'webfetch',
  'websearch',
  'codesearch',
  'lsp',
  'doom_loop',
  'skill',
] as const;

const SCALAR_CONFIG_PERMISSION_NAMES = new Set([
  'todowrite',
  'question',
  'webfetch',
  'websearch',
  'doom_loop',
]);

export function isScalarConfigPermission(permission: string): boolean {
  return SCALAR_CONFIG_PERMISSION_NAMES.has(permission);
}

const FULL_ACCESS_PERMISSION_RULES: PermissionRule[] = [
  ...KNOWN_PERMISSION_NAMES.map<PermissionRule>((permission) => ({
    permission,
    pattern: '*',
    action: 'allow',
  })),
  // OpenCode uses the last matching rule, so this must override earlier agent restrictions.
  { permission: '*', pattern: '*', action: 'allow' },
];

const READ_ONLY_PERMISSIONS = new Set(['read', 'glob', 'grep', 'list', 'codesearch', 'lsp']);

const SHARED_DIRECT_PERMISSION_RULES: PermissionRule[] = [
  { permission: 'todowrite', pattern: '*', action: 'allow' },
  { permission: 'question', pattern: '*', action: 'allow' },
];

const SAFE_DEFAULT_PERMISSION_RULES: PermissionRule[] = [
  { permission: '*', pattern: '*', action: 'ask' },
  ...SHARED_DIRECT_PERMISSION_RULES,
];

export function isSharedDirectPermission(permission: string): boolean {
  const normalized = permission.toLowerCase();
  return normalized === 'todowrite' || normalized === 'question';
}

export function getSharedDirectPermissionRules(): PermissionRule[] {
  return SHARED_DIRECT_PERMISSION_RULES;
}

export function getSafeDefaultPermissionRules(): PermissionRule[] {
  return SAFE_DEFAULT_PERMISSION_RULES;
}

export function getResolvedAgentPermissionRules(
  agentPermission: Agent['permission']
): PermissionRule[] {
  if (Array.isArray(agentPermission)) {
    return agentPermission.map(({ permission, pattern, action }) => ({
      permission,
      pattern,
      action,
    }));
  }

  return Object.entries(agentPermission).flatMap(([name, value]): PermissionRule[] => {
    if (value === 'allow' || value === 'ask' || value === 'deny') {
      return [{ permission: name, pattern: '*', action: value }];
    }
    if (!value) return [];
    return Object.entries(value).map(([pattern, action]) => ({
      permission: name,
      pattern,
      action,
    }));
  });
}

export function isKnownReadOnlyPermission(permission: string): boolean {
  return READ_ONLY_PERMISSIONS.has(permission.toLowerCase());
}

function isAutoApprovedPermission(permission: string): boolean {
  const normalized = permission.toLowerCase();
  return (
    normalized === 'task' ||
    normalized === 'todowrite' ||
    normalized === 'question' ||
    isKnownReadOnlyPermission(normalized)
  );
}

const AUTO_APPROVE_PERMISSION_RULES: PermissionRule[] = [
  // Specific safe allowances must follow this catch-all under last-match semantics.
  { permission: '*', pattern: '*', action: 'ask' },
  ...KNOWN_PERMISSION_NAMES.map<PermissionRule>((permission) => ({
    permission,
    pattern: '*',
    action: isAutoApprovedPermission(permission) ? 'allow' : 'ask',
  })),
];

/** OpenCode V2 stores `bash` as `shell`, so a rule sent as either name is read back as `bash`. */
export function isSamePermissionRule(left: PermissionRule, right: PermissionRule): boolean {
  const name = ({ permission }: PermissionRule) => (permission === 'shell' ? 'bash' : permission);
  return (
    name(left) === name(right) && left.pattern === right.pattern && left.action === right.action
  );
}

/** The valid permission rules in a server response. */
export function readPermissionRules(value: unknown): PermissionRule[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): PermissionRule[] => {
    const rule = asRecord(item);
    const action = rule?.action;
    if (
      typeof rule?.permission !== 'string' ||
      typeof rule.pattern !== 'string' ||
      (action !== 'allow' && action !== 'ask' && action !== 'deny')
    )
      return [];
    return [{ permission: rule.permission, pattern: rule.pattern, action }];
  });
}

/** Keeps the last rule for each permission and pattern. The others can never apply. */
export function mergeLatestPermissionRules(rules: readonly PermissionRule[]): PermissionRule[] {
  const latest = new Map<string, PermissionRule>();
  for (const rule of rules) {
    const key = `${rule.permission}\0${rule.pattern}`;
    latest.delete(key);
    latest.set(key, rule);
  }
  return [...latest.values()];
}

export type SessionPermissionLayers = {
  /** Index of the first rule that Varro did not install. */
  start: number;
  /**
   * The mode whose rules end at `start`. `default` is Varro's ask-everything fallback. Null when
   * Varro installed nothing, or installed the selected agent's rules on V1.
   */
  mode: PermissionMode | null;
  /** Approvals and rules that the user added, in evaluation order. */
  own: PermissionRule[];
  /** False when `own` can include agent rules that an older Varro version installed. */
  exact: boolean;
};

const INSTALLED_RULES: ReadonlyArray<{ mode: PermissionMode; rules: PermissionRule[] }> = [
  { mode: 'auto', rules: AUTO_APPROVE_PERMISSION_RULES },
  { mode: 'full', rules: FULL_ACCESS_PERMISSION_RULES },
  { mode: 'default', rules: SAFE_DEFAULT_PERMISSION_RULES },
];

/**
 * Separates the rules that Varro installed for a mode from the user's own session rules, which
 * always follow them. Mode rules are recognized by content. Agent rules are not, so Varro records
 * where they end in the session metadata.
 */
export function splitSessionPermissionRules(session: {
  id?: unknown;
  permission?: unknown;
  metadata?: unknown;
}): SessionPermissionLayers {
  const rules = readPermissionRules(session.permission);
  const varro = asRecord(asRecord(session.metadata)?.varro);
  const boundary = asRecord(varro?.permissionRulesStart);
  // V1 copies the metadata of a session into its forks, but not the rules.
  const recorded =
    boundary?.sessionID === session.id &&
    typeof boundary?.index === 'number' &&
    boundary.index >= 0 &&
    boundary.index <= rules.length
      ? boundary.index
      : undefined;

  let installed: { mode: PermissionMode; end: number } | undefined;
  for (const { mode, rules: expected } of INSTALLED_RULES) {
    // A send can install mode rules without a record. The fallback is always recorded, so a later
    // match is a set of short rules that the user added.
    const last = mode === 'default' ? (recorded ?? rules.length) : rules.length;
    for (let end = last; end >= Math.max(expected.length, installed?.end ?? 0); end -= 1) {
      const offset = end - expected.length;
      if (!expected.every((rule, index) => isSamePermissionRule(rules[offset + index]!, rule)))
        continue;
      installed = { mode, end };
      break;
    }
  }

  const start = Math.max(installed?.end ?? 0, recorded ?? 0);
  const own = rules.slice(start);
  const mode = installed?.end === start ? installed.mode : null;
  return {
    start,
    mode,
    own,
    // Every agent's rules contain a catch-all. A user can add one too.
    exact:
      recorded !== undefined ||
      (mode !== null && mode === varro?.permissionMode) ||
      !own.some((rule) => rule.permission === '*' && rule.pattern === '*'),
  };
}

export function getSessionPermissionRulesForMode(
  mode: PermissionMode,
  _target: 'create' | 'update'
): PermissionRule[] {
  if (mode === 'full') return FULL_ACCESS_PERMISSION_RULES;
  if (mode === 'auto') return AUTO_APPROVE_PERMISSION_RULES;
  return [];
}
