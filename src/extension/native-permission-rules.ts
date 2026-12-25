/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- Parse native permission entries at the OpenCode config boundary before matching them. */
import { asRecord } from '../shared/type-utils';

type NativePermissionRule = {
  action: string;
  resource: string;
  effect: 'allow' | 'ask' | 'deny';
};

function parseRule(value: unknown): NativePermissionRule | null {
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
    const rule = parseRule(value);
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
    const rule = parseRule(value);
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

function covers(existing: string, proposed: string): boolean {
  existing = normalizePattern(existing);
  proposed = normalizePattern(proposed);
  if (existing === proposed || existing === '*') return true;
  if (!/[*?]/.test(proposed)) return matches(proposed, existing);
  // Prove containment only for a literal prefix followed by a single wildcard.
  if (!existing.endsWith('*') || /[*?]/.test(existing.slice(0, -1))) return false;
  const prefix = existing.slice(0, -1);
  return proposed.startsWith(prefix);
}

function mayOverlap(left: string, right: string): boolean {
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
      const rule = parseRule(value);
      return (
        rule?.effect === 'allow' &&
        matches(action, rule.action) &&
        covers(rule.resource, resource) &&
        result.slice(index + 1).every((laterValue) => {
          const later = parseRule(laterValue);
          return (
            later !== null &&
            (later.effect === 'allow' ||
              !matches(action, later.action) ||
              !mayOverlap(resource, later.resource))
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
            mayOverlap(pattern, String(rule.pattern))
        )
    );
  });
}
