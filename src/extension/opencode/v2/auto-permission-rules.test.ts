import { describe, expect, it } from 'vitest';

import {
  getSessionPermissionRulesForMode,
  splitSessionPermissionRules,
} from '../../../shared/permission-rules';
import { ASK_AGENT } from '../../ask-agent';
import {
  type NativePermissionRule,
  resolveAgentPermissionEffect,
} from '../../native-permission-rules';
import {
  addCarriedRules,
  type AgentRules,
  getCarriedRules,
  hasConfiguredRules,
  removeCarriedRules,
  toNativeRules,
} from './auto-permission-rules';
import { v1Action } from './projection';

const rule =
  (effect: NativePermissionRule['effect']) =>
  (action: string, resource = '*'): NativePermissionRule => ({ action, resource, effect });
const allow = rule('allow');
const ask = rule('ask');
const deny = rule('deny');

const auto = toNativeRules(getSessionPermissionRulesForMode('auto', 'update'));
const askAgentRules = toNativeRules(
  Object.entries(ASK_AGENT.permission).map(([permission, action]) => ({
    permission,
    pattern: '*',
    action,
  }))
);

/**
 * Agents as OpenCode resolves them: defaults, then config rules, then rules of a config agent, then
 * rules that a built-in plugin gives every agent.
 */
function resolveAgents(
  config: NativePermissionRule[],
  own: Record<string, NativePermissionRule[]> = {}
): AgentRules[] {
  return [
    { id: 'build', rules: [allow('*'), allow('question'), ...config, ...(own.build ?? [])] },
    { id: 'general', rules: [allow('*'), deny('question'), ...config] },
    {
      id: 'explore',
      rules: [allow('*'), deny('*'), allow('read'), allow('grep'), deny('subagent'), ...config],
    },
    { id: 'title', rules: [allow('*'), deny('*'), ...config] },
    { id: 'ask', rules: [allow('*'), ...config, ...askAgentRules] },
    ...Object.entries(own)
      .filter(([id]) => id !== 'build')
      .map(([id, rules]) => ({ id, rules: [allow('*'), ...config, ...rules] })),
  ].map(({ id, rules }) => ({ id, rules: [...rules, deny('browser')] }));
}

/** What OpenCode decides for an agent in a session with Auto approve. */
function evaluate(agents: AgentRules[], id: string, action: string, resource = '*') {
  const agent = agents.find((candidate) => candidate.id === id)!;
  const session = addCarriedRules(auto, getCarriedRules(agents));
  return resolveAgentPermissionEffect([...agent.rules, ...session], action, [resource]);
}

describe('getCarriedRules', () => {
  it('keeps configured denials in force after the Auto rules, #97', () => {
    const agents = resolveAgents([
      deny('mymcp_*'),
      deny('skill', 'secret'),
      deny('websearch'),
      deny('subagent'),
      deny('read', '*.env'),
    ]);
    for (const id of ['build', 'ask']) {
      expect(evaluate(agents, id, 'mymcp_echo')).toBe('deny');
      expect(evaluate(agents, id, 'skill', 'secret')).toBe('deny');
      expect(evaluate(agents, id, 'websearch', 'weather')).toBe('deny');
      expect(evaluate(agents, id, 'subagent', 'general')).toBe('deny');
      expect(evaluate(agents, id, 'read', 'prod.env')).toBe('deny');
    }
    expect(evaluate(agents, 'build', 'skill', 'release')).toBe('ask');
    expect(evaluate(agents, 'build', 'other_echo')).toBe('ask');
    expect(evaluate(agents, 'build', 'read', 'src/a.ts')).toBe('allow');
  });

  it('carries only the denials that OpenCode itself gives every agent by default', () => {
    expect(getCarriedRules(resolveAgents([]))).toEqual([deny('browser')]);
    expect(getCarriedRules(resolveAgents([allow('mymcp_*'), ask('shell')]))).toEqual([
      deny('browser'),
    ]);
  });

  it('reviews later config exceptions and keeps denials that follow them', () => {
    const agents = resolveAgents([
      deny('mymcp_*'),
      allow('mymcp_read'),
      allow('mymcp_write*'),
      deny('mymcp_write_all'),
      deny('read', '*.env*'),
      allow('read', '*.env.example'),
    ]);
    expect(evaluate(agents, 'build', 'mymcp_echo')).toBe('deny');
    expect(evaluate(agents, 'build', 'mymcp_read')).toBe('ask');
    expect(evaluate(agents, 'build', 'mymcp_write_one')).toBe('ask');
    expect(evaluate(agents, 'build', 'mymcp_write_all')).toBe('deny');
    // Auto approve reads files without asking, so an allowed read does not start asking.
    expect(evaluate(agents, 'build', 'read', '.env.example')).toBe('allow');
  });

  it('drops a denial that a later config rule replaces', () => {
    expect(getCarriedRules(resolveAgents([deny('mymcp_*'), allow('mymcp_*')]))).toEqual([
      deny('browser'),
    ]);
    expect(getCarriedRules(resolveAgents([deny('mymcp_echo'), ask('*')]))).toEqual([
      deny('browser'),
    ]);
  });

  it('keeps an exception whose path is written in another form', () => {
    const agents = resolveAgents([deny('edit', 'docs/*'), allow('edit', '/repo/docs/a.md')]);
    expect(evaluate(agents, 'build', 'edit', '/repo/docs/a.md')).toBe('ask');
  });

  it('never carries a denial into an agent that allows the tool, #98', () => {
    const own = resolveAgents([], { parent: [deny('mytool_*')], child: [allow('mytool_*')] });
    const shared = resolveAgents([deny('mytool_*'), deny('other_*')], {
      child: [allow('mytool_*')],
    });
    // Asking leaves the decision to the reviewer, which knows the requesting agent.
    expect(evaluate(own, 'parent', 'mytool_list')).toBe('ask');
    for (const agents of [own, shared])
      expect(evaluate(agents, 'child', 'mytool_list')).toBe('ask');
    expect(evaluate(shared, 'child', 'other_list')).toBe('deny');
  });

  it('respects a custom Ask agent', () => {
    const agents = resolveAgents([deny('skill', 'secret')], { mine: [deny('*'), allow('skill')] });
    expect(evaluate(agents, 'mine', 'skill', 'secret')).toBe('ask');
  });

  it('asks for directly allowed actions that a custom agent denies', () => {
    const agents = resolveAgents([deny('read', '*.env')], {
      reviewer: [deny('subagent'), deny('read', 'secret/*')],
    });
    expect(evaluate(agents, 'reviewer', 'subagent', 'general')).toBe('ask');
    expect(evaluate(agents, 'reviewer', 'read', 'secret/key.pem')).toBe('ask');
    expect(evaluate(agents, 'reviewer', 'read', 'src/a.ts')).toBe('allow');
    expect(evaluate(agents, 'reviewer', 'read', 'secret/a.env')).toBe('deny');
  });

  it('does not ask for subagents because of the built-in agents', () => {
    expect(evaluate(resolveAgents([]), 'build', 'subagent', 'general')).toBe('allow');
  });
});

describe('carried rules in a stored session', () => {
  const own = [deny('shell', 'npm run db *'), allow('mymcp_read')];
  const carried = getCarriedRules(resolveAgents([deny('mymcp_*'), allow('mymcp_read')]));
  const stored = addCarriedRules([...auto, ...own], carried);

  it('are removed again without touching the rules of the user', () => {
    expect(stored).toHaveLength(auto.length + own.length + carried.length + 1);
    expect(removeCarriedRules(stored)).toEqual([...auto, ...own]);
    const { mode, own: listed } = splitSessionPermissionRules({
      permission: removeCarriedRules(stored).map(({ action, resource, effect }) => ({
        permission: v1Action(action),
        pattern: resource,
        action: effect,
      })),
    });
    expect(mode).toBe('auto');
    expect(listed).toHaveLength(own.length);
  });

  it('let a session approval override a configured denial', () => {
    expect(resolveAgentPermissionEffect(stored, 'mymcp_read', ['*'])).toBe('allow');
    expect(resolveAgentPermissionEffect(stored, 'mymcp_echo', ['*'])).toBe('deny');
  });

  it.each([
    ['its count is too high', [ask('varro_auto_v1_9'), ...auto, ...carried]],
    ['the Auto rules changed', [ask('varro_auto_v1_1'), ...auto.slice(1), deny('mymcp_*')]],
    ['it counts an allowance', [ask('varro_auto_v1_1'), ...auto, allow('mymcp_*')]],
  ])('stay when the marker is not ours because %s', (_name, rules) => {
    expect(removeCarriedRules(rules)).toEqual(rules);
  });

  it('are not added to other modes', () => {
    const full = toNativeRules(getSessionPermissionRulesForMode('full', 'update'));
    expect(addCarriedRules(full, carried)).toEqual(full);
  });
});

describe('hasConfiguredRules', () => {
  const plugin = (status: string) => ({ id: 'opencode.config.agent', state: { status } });
  const active = [plugin('active')];
  const agent = (id: string, ...rules: NativePermissionRule[]): AgentRules => ({ id, rules });
  type ConfigInfo = {
    permissions?: NativePermissionRule[];
    agents?: Record<string, { disabled?: boolean; permissions: NativePermissionRule[] }>;
  };
  const document = (info: ConfigInfo) => ({ type: 'document', info });
  const config = [
    { type: 'directory', path: '/repo/.opencode' },
    document({ permissions: [deny('mymcp_*')], agents: { build: { permissions: [ask('read')] } } }),
  ];

  it('needs the shared rules on every agent and the own rules on theirs', () => {
    const build = agent('build', allow('*'), deny('mymcp_*'), ask('read'));
    expect(hasConfiguredRules([build, agent('plan', deny('mymcp_*'))], active, config)).toBe(true);
    expect(hasConfiguredRules([build, agent('plan')], active, config)).toBe(false);
    expect(hasConfiguredRules([agent('build', deny('mymcp_*'))], active, config)).toBe(false);
    expect(hasConfiguredRules([], active, config)).toBe(false);
  });

  it('needs a loaded plugin list even when nothing is configured', () => {
    expect(hasConfiguredRules([agent('build')], [], [])).toBe(false);
    expect(hasConfiguredRules([agent('build')], active, [])).toBe(true);
  });

  it('does not wait for rules that OpenCode will not add', () => {
    const agents = [agent('build')];
    expect(hasConfiguredRules(agents, [plugin('failed')], config)).toBe(true);
    expect(hasConfiguredRules(agents, [{ id: 'other' }], config)).toBe(true);

    const reenabled = [
      document({ agents: { build: { disabled: true, permissions: [deny('shell')] } } }),
      document({ agents: { build: { disabled: false, permissions: [deny('edit')] } } }),
    ];
    expect(hasConfiguredRules([agent('build', deny('edit'))], active, reenabled)).toBe(true);
    expect(hasConfiguredRules(agents, active, reenabled)).toBe(false);
  });

  it.each(['~/private/*', '$HOME/private/*', '~'])('finds %s with its home folder', (resource) => {
    const home = [document({ permissions: [deny('read', resource)] })];
    const applied = agent('build', deny('read', '/home/me/private/*'));
    expect(hasConfiguredRules([applied], active, home)).toBe(true);
    expect(hasConfiguredRules([agent('build')], active, home)).toBe(false);
  });
});
