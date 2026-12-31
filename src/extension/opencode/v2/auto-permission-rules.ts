/* oxlint-disable anti-slop/no-unknown-parameters -- Agent and session rules are external OpenCode records; validate them before use. */
import { getSessionPermissionRulesForMode } from '../../../shared/permission-rules';
import { asRecord, isString } from '../../../shared/type-utils';
import { ASK_AGENT } from '../../ask-agent';
import {
  coversPattern,
  type NativePermissionRule,
  parseNativePermissionRule,
  patternsMayOverlap,
} from '../../native-permission-rules';
import { v2Action, v2Rules } from './projection';

/*
 * Auto approve starts its session rules with `* -> ask`. OpenCode applies session rules after the
 * agent's, so that rule also lifts every configured denial: denied tools and skills are offered
 * again, and directly allowed actions run. Denials that hold for every agent therefore follow the
 * Auto rules on the server.
 *
 * Only the V2 adapter knows about them. It adds them when it writes the Auto rules and removes them
 * when it reads a session, so they never count as the user's own session rules. A leading marker
 * tells how many rules belong to the block. The Auto catch-all directly after it replaces it.
 */
const MARKER = /^varro_auto_v1_(\d+)$/;

export const toNativeRules = (rules: unknown): NativePermissionRule[] =>
  v2Rules(rules).flatMap((rule) => parseNativePermissionRule(rule) ?? []);

const AUTO_RULES = toNativeRules(getSessionPermissionRulesForMode('auto', 'update'));

/** Actions that Auto approve lets OpenCode run without asking. */
const DIRECT_ACTIONS = new Set(
  AUTO_RULES.filter((rule) => rule.effect === 'allow').map((rule) => rule.action)
);

/** Varro answers these at once without a review, so asking for them cannot enforce anything. */
const UNREVIEWED_ACTIONS = new Set(['todowrite', 'question']);

const MANAGED_ASK_RULES = toNativeRules(
  Object.entries(ASK_AGENT.permission).map(([permission, action]) => ({
    permission,
    pattern: '*',
    action,
  }))
);

const BUILT_IN_AGENTS = new Set([
  'build',
  'plan',
  'general',
  'explore',
  'title',
  'summary',
  'compaction',
]);

const PATH_ACTIONS = ['read', 'edit', 'external_directory'];

const isSameRule = (left: NativePermissionRule, right: NativePermissionRule) =>
  v2Action(left.action) === v2Action(right.action) &&
  left.resource === right.resource &&
  left.effect === right.effect;

const startsWithRules = (
  rules: readonly NativePermissionRule[],
  start: number,
  expected: readonly NativePermissionRule[]
) =>
  start >= 0 &&
  start + expected.length <= rules.length &&
  expected.every((rule, index) => isSameRule(rules[start + index]!, rule));

function findLastRules(
  rules: readonly NativePermissionRule[],
  expected: readonly NativePermissionRule[]
): number {
  for (let start = rules.length - expected.length; start >= 0; start -= 1)
    if (startsWithRules(rules, start, expected)) return start;
  return -1;
}

export const hasSameRules = (
  left: readonly NativePermissionRule[],
  right: readonly NativePermissionRule[] | undefined
) => left.length === right?.length && startsWithRules(right, 0, left);

function covers(rule: NativePermissionRule, other: NativePermissionRule): boolean {
  return coversPattern(rule.action, other.action) && coversPattern(rule.resource, other.resource);
}

/** Errs towards an overlap: OpenCode can ignore case and match a path in more than one form. */
function mayOverlap(left: NativePermissionRule, right: NativePermissionRule): boolean {
  const overlap = (a: string, b: string) => patternsMayOverlap(a.toLowerCase(), b.toLowerCase());
  if (!overlap(left.action, right.action)) return false;
  if (overlap(left.resource, right.resource)) return true;
  const isRooted = (resource: string) => /^(?:[\\/~]|\w+:)/.test(resource);
  return (
    isRooted(left.resource) !== isRooted(right.resource) &&
    PATH_ACTIONS.some((action) => overlap(action, left.action) && overlap(action, right.action))
  );
}

/** Varro's own Ask agent allows all skills and reads. That is not a user's exception to a denial. */
function withoutManagedAskRules(rules: readonly NativePermissionRule[]) {
  // OpenCode's own plugins can add rules after them.
  const start = findLastRules(rules, MANAGED_ASK_RULES);
  return start < 0
    ? rules
    : [...rules.slice(0, start), ...rules.slice(start + MANAGED_ASK_RULES.length)];
}

export type AgentRules = { id: string; rules: readonly NativePermissionRule[] };

export function readAgentRules(agents: readonly unknown[]): AgentRules[] {
  return agents.map((value) => {
    const agent = asRecord(value);
    if (!isString(agent?.id) || !Array.isArray(agent.permissions))
      throw new Error('OpenCode returned an invalid agent');
    const rules = agent.permissions.map((item) => {
      const rule = parseNativePermissionRule(item);
      if (!rule) throw new Error(`OpenCode returned an invalid rule for the ${agent.id} agent`);
      return rule;
    });
    return { id: agent.id, rules };
  });
}

/** The OpenCode plugin that adds the configured rules to the agents. */
const CONFIG_PLUGIN = 'opencode.config.agent';

/** OpenCode replaces a leading home folder, so only the rest of such a rule can be compared. */
const isAppliedRule = (rule: NativePermissionRule, applied: NativePermissionRule) =>
  isSameRule(
    /^(?:~|\$HOME)(?:$|[\\/])/.test(rule.resource) ? { ...rule, resource: applied.resource } : rule,
    applied
  );

/**
 * Whether OpenCode has added the configured rules to its agents. It lists agents without them while
 * it loads a folder, and again while it reloads plugins.
 *
 * The plugin list stays empty during the first load. A reload keeps the old list, so the rules
 * themselves have to be compared too.
 */
export function hasConfiguredRules(
  agents: readonly AgentRules[],
  plugins: readonly unknown[],
  config: readonly unknown[]
): boolean {
  if (agents.length === 0 || plugins.length === 0) return false;
  const isConfigApplied = plugins.some((value) => {
    const plugin = asRecord(value);
    return plugin?.id === CONFIG_PLUGIN && asRecord(plugin.state)?.status === 'active';
  });
  // A user can turn this plugin off. Default has no configured rules then either.
  if (!isConfigApplied) return true;

  const shared: NativePermissionRule[] = [];
  const own = new Map<string, NativePermissionRule[]>();
  for (const entry of config) {
    const info = asRecord(asRecord(entry)?.info);
    shared.push(...readConfigRules(info?.permissions));
    for (const [id, value] of Object.entries(asRecord(info?.agents) ?? {})) {
      const agent = asRecord(value);
      // Some versions drop the earlier rules of an agent that a later file enables again.
      const rules =
        agent?.disabled === true
          ? []
          : [...(own.get(id) ?? []), ...readConfigRules(agent?.permissions)];
      own.set(id, rules);
    }
  }
  return agents.every(({ id, rules }) =>
    [...shared, ...(own.get(id) ?? [])].every((rule) =>
      rules.some((applied) => isAppliedRule(rule, applied))
    )
  );
}

const readConfigRules = (rules: unknown): NativePermissionRule[] =>
  Array.isArray(rules) ? rules.flatMap((rule) => parseNativePermissionRule(rule) ?? []) : [];

/**
 * The rules that keep denials in force after the Auto rules.
 *
 * Child sessions copy the rules of their parent and can run another agent. A denial is therefore
 * only kept when every agent has it and no agent makes an exception of its own, #98. Exceptions
 * that all agents share, such as later config rules, follow the denial and still need a review.
 */
export function getCarriedRules(agents: readonly AgentRules[]): NativePermissionRule[] {
  const effective = agents.map(({ id, rules }) => ({ id, rules: withoutManagedAskRules(rules) }));
  const reference = effective[0]?.rules ?? [];
  const kept = new Set<number>();
  const lastIndex = (rules: readonly NativePermissionRule[], rule: NativePermissionRule) =>
    rules.findLastIndex((other) => isSameRule(other, rule));

  for (const [index, denial] of reference.entries()) {
    if (denial.effect !== 'deny' || lastIndex(reference, denial) !== index) continue;
    const exceptions = effective.map(({ rules }) => {
      const position = lastIndex(rules, denial);
      if (position < 0) return null;
      return rules
        .slice(position + 1)
        .filter((rule) => rule.effect !== 'deny' && mayOverlap(rule, denial));
    });
    const isInForce = exceptions.every(
      (own) =>
        own !== null &&
        own.every(
          (rule) =>
            !covers(rule, denial) &&
            exceptions.every((other) => other?.some((item) => isSameRule(item, rule)))
        )
    );
    if (!isInForce) continue;
    kept.add(index);
    for (const exception of exceptions[0]!) kept.add(lastIndex(reference, exception));
  }

  const carried = [...kept].toSorted((a, b) => a - b).map((index) => reference[index]!);
  const disputed = getDisputedRules(effective, carried);
  return [
    // Before the denials, which these must not lift.
    ...disputed,
    ...carried.map((rule): NativePermissionRule =>
      rule.effect === 'allow' &&
      !(DIRECT_ACTIONS.has(rule.action) && !disputed.some(({ action }) => action === rule.action))
        ? { ...rule, effect: 'ask' }
        : rule
    ),
  ];
}

/**
 * Directly allowed actions that only some agents deny. Asking lets the reviewer check the rules of
 * the agent that made the request. The standard limits of built-in agents do not count, or every
 * subagent launch would have to wait for a review.
 */
function getDisputedRules(
  agents: readonly AgentRules[],
  carried: readonly NativePermissionRule[]
): NativePermissionRule[] {
  const disputed: NativePermissionRule[] = [];
  for (const { id, rules } of agents) {
    for (const [index, denial] of rules.entries()) {
      if (denial.effect !== 'deny' || carried.some((rule) => isSameRule(rule, denial))) continue;
      if (
        BUILT_IN_AGENTS.has(id) &&
        denial.resource === '*' &&
        (denial.action === '*' || denial.action === 'subagent')
      )
        continue;
      for (const action of DIRECT_ACTIONS) {
        if (UNREVIEWED_ACTIONS.has(action) || !coversPattern(denial.action, action)) continue;
        const ask: NativePermissionRule = { action, resource: denial.resource, effect: 'ask' };
        const isLifted = rules
          .slice(index + 1)
          .some((rule) => rule.effect !== 'deny' && covers(rule, ask));
        if (!isLifted && !disputed.some((rule) => isSameRule(rule, ask))) disputed.push(ask);
      }
    }
  }
  return disputed;
}

/** Where the last complete set of Auto rules starts, or -1. */
export const findAutoRules = (rules: readonly NativePermissionRule[]) =>
  findLastRules(rules, AUTO_RULES);

export function addCarriedRules(
  rules: readonly NativePermissionRule[],
  carried: readonly NativePermissionRule[]
): NativePermissionRule[] {
  const start = findAutoRules(rules);
  if (start < 0 || carried.length === 0) return [...rules];
  const end = start + AUTO_RULES.length;
  return [
    ...rules.slice(0, start),
    { action: `varro_auto_v1_${carried.length}`, resource: '*', effect: 'ask' },
    ...rules.slice(start, end),
    ...carried,
    ...rules.slice(end),
  ];
}

/** The stored session rules without the marker and the rules that it counts. */
export function removeCarriedRules<T extends NativePermissionRule>(rules: readonly T[]): T[] {
  const result = [...rules];
  for (let index = result.length - 1; index >= 0; index -= 1) {
    const count = Number(MARKER.exec(result[index]!.action)?.[1] ?? 0);
    const start = index + 1 + AUTO_RULES.length;
    const carried = result.slice(start, start + count);
    if (
      count === 0 ||
      carried.length !== count ||
      !startsWithRules(result, index + 1, AUTO_RULES) ||
      // Varro never carries another allowance, so these rules would be someone else's.
      carried.some((rule) => rule.effect === 'allow' && !DIRECT_ACTIONS.has(rule.action))
    )
      continue;
    result.splice(start, count);
    result.splice(index, 1);
  }
  return result;
}
