/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- Parse native permission entries at the OpenCode config boundary before matching them. */
import type { PermissionRule } from '../shared/opencode-types';
import { isSamePermissionRule, mergeLatestPermissionRules } from '../shared/permission-rules';
import { asRecord } from '../shared/type-utils';

export type NativePermissionRule = {
  action: string;
  resource: string;
  effect: 'allow' | 'ask' | 'deny';
};

export function parseNativePermissionRule(value: unknown): NativePermissionRule | null {
  const rule = asRecord(value);
  if (
    typeof rule?.action !== 'string' ||
    typeof rule.resource !== 'string' ||
    (rule.effect !== 'allow' && rule.effect !== 'ask' && rule.effect !== 'deny')
  )
    return null;
  return { action: rule.action, resource: rule.resource, effect: rule.effect };
}

function matches(value: string, pattern: string): boolean {
  let source = pattern
    .replaceAll('\\', '/')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  if (source.endsWith(' .*')) source = source.slice(0, -3) + '( .*)?';
  return new RegExp(`^${source}$`, process.platform === 'win32' ? 'si' : 's').test(
    value.replaceAll('\\', '/')
  );
}

function normalizePattern(pattern: string): string {
  const normalized = pattern.replaceAll('\\', '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** Resolve a concrete request resource. Undefined leaves it to normal Auto review. */
export function resolveAutoPermissionEffect(
  rules: readonly unknown[],
  action: string,
  resource: string
): NativePermissionRule['effect'] | undefined {
  let last: NativePermissionRule | undefined;
  let matchedAllow = false;
  for (const value of rules) {
    const rule = parseNativePermissionRule(value);
    // An unfamiliar entry must not leave an earlier allowance authoritative.
    if (!rule) return undefined;
    if (matches(action, rule.action) && matches(resource, rule.resource)) {
      last = rule;
      if (rule.effect === 'allow') matchedAllow = true;
    }
  }
  if (!last) return undefined;
  if (last.effect === 'deny') return 'deny';
  // An ask overriding an allowance is a manual exception, unlike ask-by-default.
  if (last.effect === 'ask') return matchedAllow ? 'ask' : undefined;
  // MCP tools use "*" as the actual resource. Scope the grant by tool or server
  // name, not a catch-all like "*" or "*_*". Shell grants must scope the command.
  if (!/[\p{L}\p{N}]/u.test(last.action)) return undefined;
  if (action === 'shell' && !/[^*?\s]/.test(last.resource)) return undefined;
  return 'allow';
}

/**
 * OpenCode's own result for an agent's resolved rules, without Auto's scoped-grant limits:
 * any denied resource denies, any unmatched resource asks. Undefined for an unreadable entry.
 */
export function resolveAgentPermissionEffect(
  rules: readonly unknown[],
  action: string,
  resources: readonly string[]
): NativePermissionRule['effect'] | undefined {
  const parsed: NativePermissionRule[] = [];
  for (const value of rules) {
    const rule = parseNativePermissionRule(value);
    if (!rule) return undefined;
    parsed.push(rule);
  }
  const effects = resources.map(
    (resource) =>
      parsed.findLast((rule) => matches(action, rule.action) && matches(resource, rule.resource))
        ?.effect ?? 'ask'
  );
  if (effects.includes('deny')) return 'deny';
  return effects.every((effect) => effect === 'allow') ? 'allow' : 'ask';
}

export function coversPattern(existing: string, proposed: string): boolean {
  existing = normalizePattern(existing);
  proposed = normalizePattern(proposed);
  if (existing === proposed || existing === '*') return true;
  if (!/[*?]/.test(proposed)) return matches(proposed, existing);
  // Prove containment only for a literal prefix followed by a single wildcard.
  if (!existing.endsWith('*') || /[*?]/.test(existing.slice(0, -1))) return false;
  const prefix = existing.slice(0, -1);
  return proposed.startsWith(prefix);
}

export function patternsMayOverlap(left: string, right: string): boolean {
  left = normalizePattern(left);
  right = normalizePattern(right);
  if (!/[*?]/.test(left)) return matches(left, right);
  if (!/[*?]/.test(right)) return matches(right, left);
  const leftPrefix = left.split(/[*?]/, 1)[0]!;
  const rightPrefix = right.split(/[*?]/, 1)[0]!;
  return leftPrefix.startsWith(rightPrefix) || rightPrefix.startsWith(leftPrefix);
}

/** Skip proven redundant grants without moving rules across later exceptions. */
export function appendNativePermissionAllows(
  existing: readonly unknown[],
  action: string,
  patterns: readonly string[]
): unknown[] {
  const result = [...existing];
  for (const resource of new Set(patterns)) {
    const covered = result.some((value, index) => {
      const rule = parseNativePermissionRule(value);
      return (
        rule?.effect === 'allow' &&
        matches(action, rule.action) &&
        coversPattern(rule.resource, resource) &&
        result.slice(index + 1).every((laterValue) => {
          const later = parseNativePermissionRule(laterValue);
          return (
            later !== null &&
            (later.effect === 'allow' ||
              !matches(action, later.action) ||
              !patternsMayOverlap(resource, later.resource))
          );
        })
      );
    });
    if (!covered) result.push({ action, resource, effect: 'allow' });
  }
  return result;
}

/**
 * Patterns that a session approval still has to add. An earlier approval counts until a later `ask`
 * can override it, for example after a mode change. A later denial is an exception to keep, so it
 * does not cause another allowance.
 */
export function missingSessionAllowPatterns(
  sessionRules: readonly unknown[],
  permission: string,
  patterns: readonly string[]
): string[] {
  const rules = sessionRules.map(asRecord);
  return patterns.filter((pattern) => {
    const approved = rules.findLastIndex(
      (rule) =>
        rule?.permission === permission && rule.pattern === pattern && rule.action === 'allow'
    );
    return (
      approved < 0 ||
      rules
        .slice(approved + 1)
        .some(
          (rule) =>
            rule?.action === 'ask' &&
            matches(permission, String(rule.permission)) &&
            patternsMayOverlap(pattern, String(rule.pattern))
        )
    );
  });
}

function ruleCovers(rule: PermissionRule, other: PermissionRule): boolean {
  return (
    coversPattern(rule.permission, other.permission) && coversPattern(rule.pattern, other.pattern)
  );
}

function rulesMayOverlap(left: PermissionRule, right: PermissionRule): boolean {
  return (
    patternsMayOverlap(left.permission, right.permission) &&
    patternsMayOverlap(left.pattern, right.pattern)
  );
}

/** The selected denials, with each later rule that can change their result, in order. */
function withLaterExceptions(
  rules: readonly PermissionRule[],
  selectDenial: (rule: PermissionRule, index: number) => boolean
): PermissionRule[] {
  const kept: PermissionRule[] = [];
  for (const [index, rule] of rules.entries()) {
    if (
      (rule.action === 'deny' && selectDenial(rule, index)) ||
      kept.some((earlier) => rulesMayOverlap(earlier, rule))
    )
      kept.push(rule);
  }
  return kept;
}

/**
 * The user's session denials that stay in force when a mode change resets the other rules. A denial
 * that a later rule fully replaces is no longer in force.
 */
export function getSessionDenials(ownRules: readonly PermissionRule[]): PermissionRule[] {
  const rules = mergeLatestPermissionRules(ownRules);
  return withLaterExceptions(
    rules,
    (denial, index) =>
      !rules.slice(index + 1).some((rule) => rule.action !== 'deny' && ruleCovers(rule, denial))
  );
}

/** Whether an approval that OpenCode checks after the session rules would override a denial. */
export function overridesSessionDenial(
  denials: readonly PermissionRule[],
  permission: string,
  patterns: readonly string[]
): boolean {
  return denials.some(
    (rule) =>
      rule.action === 'deny' &&
      patterns.some((pattern) => rulesMayOverlap(rule, { permission, pattern, action: 'allow' }))
  );
}

/** Where the last complete copy of an agent's rules ends in a list, or 0. */
export function findAgentRulesEnd(
  rules: readonly PermissionRule[],
  agents: readonly (readonly PermissionRule[])[]
): number {
  let end = 0;
  for (const agent of agents) {
    if (agent.length === 0) continue;
    for (let start = rules.length - agent.length; start >= 0; start -= 1) {
      if (!agent.every((rule, index) => isSamePermissionRule(rule, rules[start + index]!)))
        continue;
      end = Math.max(end, start + agent.length);
      break;
    }
  }
  return end;
}

/**
 * The user's rules in a list that also has agent rules without a recorded end, as older Varro
 * versions left it. When no agent matches exactly, its rules changed since. Rules that an agent
 * still has are then not the user's.
 */
export function withoutAgentRules(
  rules: readonly PermissionRule[],
  agents: readonly (readonly PermissionRule[])[]
): PermissionRule[] {
  const end = findAgentRulesEnd(rules, agents);
  if (end > 0) return rules.slice(end);
  const known = agents.flat();
  return rules.filter((rule) => !known.some((other) => isSamePermissionRule(rule, other)));
}

/**
 * Rules to add for a session approval. OpenCode uses the last match, so the user's narrower denials
 * have to follow the approval again.
 */
export function getSessionApprovalRules(
  sessionRules: readonly PermissionRule[],
  ownRules: readonly PermissionRule[],
  permission: string,
  patterns: readonly string[]
): PermissionRule[] {
  const added: PermissionRule[] = [];
  for (const pattern of missingSessionAllowPatterns(sessionRules, permission, patterns)) {
    const approval: PermissionRule = { permission, pattern, action: 'allow' };
    const current = [...ownRules, ...added];
    const replaced = current.findLastIndex(
      (rule) => rule.action !== 'deny' && ruleCovers(rule, approval)
    );
    const exceptions = withLaterExceptions(
      current.slice(replaced + 1),
      // OpenCode asked, so a denial of the whole approved scope was not in force.
      (denial) => rulesMayOverlap(denial, approval) && !ruleCovers(denial, approval)
    );
    added.push(
      approval,
      ...exceptions.map((rule): PermissionRule =>
        rule.action === 'ask' && ruleCovers(approval, rule) ? { ...rule, action: 'allow' } : rule
      )
    );
  }
  return mergeLatestPermissionRules(added);
}
