import { describe, expect, it } from 'vitest';
import type { PermissionRule } from '../shared/opencode-types';
import {
  appendNativePermissionAllows,
  getSessionApprovalRules,
  getSessionDenials,
  missingSessionAllowPatterns,
  overridesSessionDenial,
  resolveAgentPermissionEffect,
  resolveAutoPermissionEffect,
  withoutAgentRules,
} from './native-permission-rules';

const gitRules = [
  { action: 'shell', resource: 'git *', effect: 'allow' },
  { action: 'shell', resource: 'git push*', effect: 'deny' },
  { action: 'shell', resource: 'git reset --hard*', effect: 'ask' },
];

describe('resolveAutoPermissionEffect', () => {
  it.each([
    ['git fetch origin', 'allow'],
    ['git', 'allow'],
    ['git push origin main', 'deny'],
    ['git reset --hard HEAD~1', 'ask'],
    ['npm test', undefined],
  ])('uses the last matching rule for %s', (resource, effect) => {
    expect(resolveAutoPermissionEffect(gitRules, 'shell', resource!)).toBe(effect);
  });

  it('matches whole values with simple wildcards and literal regex characters', () => {
    const rules = [{ action: 'sh?ll', resource: 'echo [a].?*', effect: 'allow' }];
    expect(resolveAutoPermissionEffect(rules, 'shell', 'echo [a].x')).toBe('allow');
    expect(resolveAutoPermissionEffect(rules, 'shell', 'echo a.x')).toBeUndefined();
    expect(resolveAutoPermissionEffect(rules, 'shell', 'prefix echo [a].x')).toBeUndefined();
    expect(resolveAutoPermissionEffect(rules, 'edit', 'echo [a].x')).toBeUndefined();
  });

  it('does not reuse an allowance from a malformed rule set', () => {
    expect(
      resolveAutoPermissionEffect([...gitRules, { action: 'shell' }], 'shell', 'git fetch')
    ).toBeUndefined();
  });

  it('normalizes backslashes like native permission matching', () => {
    const rules = [
      { action: 'shell', resource: 'git *', effect: 'allow' },
      { action: 'shell', resource: 'git show private\\*', effect: 'deny' },
    ];
    expect(resolveAutoPermissionEffect(rules, 'shell', 'git show private/secret')).toBe('deny');
    expect(appendNativePermissionAllows(rules, 'shell', ['git show private/*'])).toHaveLength(3);
  });

  it('does not resurrect an earlier grant when the last match is a catch-all', () => {
    const grant = { action: 'tinyticket_*', resource: '*', effect: 'allow' };
    const blanket = { action: '*', resource: '*', effect: 'allow' };
    expect(resolveAutoPermissionEffect([grant, blanket], 'tinyticket_update', '*')).toBeUndefined();
    expect(resolveAutoPermissionEffect([blanket, grant], 'tinyticket_update', '*')).toBe('allow');
  });
});

describe('resolveAgentPermissionEffect', () => {
  it.each([
    [['git fetch origin'], 'allow'],
    [['git fetch origin', 'git reset --hard HEAD'], 'ask'],
    [['git reset --hard HEAD', 'git push origin main'], 'deny'],
    // OpenCode asks when no rule matches.
    [['git fetch origin', 'npm test'], 'ask'],
  ])('combines the last match for %j as %s', (resources, effect) => {
    expect(resolveAgentPermissionEffect(gitRules, 'shell', resources)).toBe(effect);
    // The strictest result wins wherever its resource is listed.
    expect(resolveAgentPermissionEffect(gitRules, 'shell', resources.toReversed())).toBe(effect);
  });

  it('follows a later agent rule over an earlier configured grant', () => {
    const rules = [
      { action: 'tinyticket_*', resource: '*', effect: 'allow' },
      { action: '*', resource: '*', effect: 'deny' },
    ];
    expect(resolveAgentPermissionEffect(rules, 'tinyticket_update', ['*'])).toBe('deny');
    expect(resolveAgentPermissionEffect(rules.toReversed(), 'tinyticket_update', ['*'])).toBe(
      'allow'
    );
  });

  it('cannot resolve a rule set with an unreadable entry', () => {
    expect(
      resolveAgentPermissionEffect([...gitRules, { action: 'shell' }], 'shell', ['git push'])
    ).toBeUndefined();
  });
});

describe('appendNativePermissionAllows', () => {
  it('skips narrower scopes covered by an allowance with unrelated exceptions', () => {
    expect(
      appendNativePermissionAllows(gitRules, 'shell', ['git fetch *', 'git fetch origin'])
    ).toEqual(gitRules);
  });

  it('does not skip grants overridden by a later ask or deny', () => {
    expect(
      appendNativePermissionAllows(gitRules, 'shell', ['git *', 'git push*', 'git reset --hard*'])
    ).toEqual([...gitRules, { action: 'shell', resource: 'git *', effect: 'allow' }]);
    expect(
      appendNativePermissionAllows(gitRules, 'shell', ['git push*', 'git reset --hard*'])
    ).toEqual([
      ...gitRules,
      { action: 'shell', resource: 'git push*', effect: 'allow' },
      { action: 'shell', resource: 'git reset --hard*', effect: 'allow' },
    ]);
  });

  it('deduplicates composed requests and newly appended scopes', () => {
    expect(
      appendNativePermissionAllows([], 'shell', [
        'git fetch *',
        'git fetch *',
        'git fetch origin',
        'head *',
      ])
    ).toEqual([
      { action: 'shell', resource: 'git fetch *', effect: 'allow' },
      { action: 'shell', resource: 'head *', effect: 'allow' },
    ]);
  });

  it('retains rule order, effects, unknown fields, and other actions', () => {
    const rules = [{ action: 'edit', resource: '*', effect: 'allow', note: 'keep' }, ...gitRules];
    expect(appendNativePermissionAllows(rules, 'shell', ['head *'])).toEqual([
      ...rules,
      { action: 'shell', resource: 'head *', effect: 'allow' },
    ]);
    expect(rules).toHaveLength(4);
  });

  it('conservatively preserves potentially overlapping exceptions', () => {
    const rules = [
      { action: '*', resource: '*', effect: 'allow' },
      { action: 'shell', resource: 'git * --force', effect: 'ask' },
    ];
    expect(appendNativePermissionAllows(rules, 'shell', ['git fetch *'])).toHaveLength(3);
    expect(appendNativePermissionAllows(rules, 'shell', ['head *'])).toEqual(rules);
  });

  it('handles no-argument shell commands and does not broaden wildcard syntax', () => {
    const rules = [{ action: 'shell', resource: 'git fetch *', effect: 'allow' }];
    expect(appendNativePermissionAllows(rules, 'shell', ['git fetch'])).toEqual(rules);
    expect(appendNativePermissionAllows(rules, 'shell', ['git fetch*'])).toHaveLength(2);
    expect(appendNativePermissionAllows(rules, 'shell', ['git ?etch *'])).toHaveLength(2);
  });

  it('does not deduplicate across malformed rules', () => {
    const rules = [...gitRules, { action: 'shell', effect: 'unknown' }];
    expect(appendNativePermissionAllows(rules, 'shell', ['git fetch *'])).toHaveLength(5);
  });
});

describe('missing session approvals', () => {
  const allow = { permission: 'bash', pattern: 'npm test *', action: 'allow' };
  const missing = (rules: readonly unknown[]) =>
    missingSessionAllowPatterns(rules, 'bash', ['npm test *']);

  it('skips approvals that no later ask overrides', () => {
    for (const later of [
      [],
      [{ permission: 'edit', pattern: '*', action: 'ask' }],
      [{ permission: 'bash', pattern: 'git push *', action: 'ask' }],
      [{ permission: '*', pattern: '*', action: 'allow' }],
    ])
      expect(missing([allow, ...later])).toEqual([]);
  });

  it('restores approvals that a later ask overrides', () => {
    for (const later of [
      { permission: '*', pattern: '*', action: 'ask' },
      { permission: 'bash', pattern: '*', action: 'ask' },
      { permission: 'bash', pattern: 'npm test *', action: 'ask' },
      { permission: 'bash', pattern: 'npm test --watch *', action: 'ask' },
    ]) {
      expect(missing([allow, later])).toEqual(['npm test *']);
      expect(missing([allow, later, allow])).toEqual([]);
    }
  });

  it('keeps a later denial ahead of an approval that is still in force', () => {
    const deny = { permission: 'bash', pattern: 'npm test --publish *', action: 'deny' };
    expect(missing([allow, deny])).toEqual([]);
  });

  it('adds approvals for other patterns and permissions', () => {
    expect(missingSessionAllowPatterns([allow], 'bash', ['npm test *', 'git status *'])).toEqual([
      'git status *',
    ]);
    expect(missingSessionAllowPatterns([allow], 'edit', ['npm test *'])).toEqual(['npm test *']);
  });
});

function bash(action: PermissionRule['action'], pattern: string): PermissionRule {
  return { permission: 'bash', pattern, action };
}

describe('session approvals next to denials', () => {
  const approve = (own: PermissionRule[], pattern: string) =>
    getSessionApprovalRules(own, own, 'bash', [pattern]);

  it('keeps a narrower denial after a broader approval, #94', () => {
    const secret = bash('deny', 'npm run multi secret *');
    expect(approve([secret], 'npm run multi *')).toEqual([
      bash('allow', 'npm run multi *'),
      secret,
    ]);
    // A leading wildcard can match any command.
    expect(approve([bash('deny', '* secret *')], 'npm run *')).toEqual([
      bash('allow', 'npm run *'),
      bash('deny', '* secret *'),
    ]);
  });

  it('leaves denials alone when the approval cannot reach them', () => {
    const approval = [bash('allow', 'npm run *')];
    expect(approve([bash('deny', 'git push *')], 'npm run *')).toEqual(approval);
    expect(approve([{ permission: 'edit', pattern: '*', action: 'deny' }], 'npm run *')).toEqual(
      approval
    );
  });

  it('does not bring back a denial that a later rule already replaced', () => {
    // OpenCode asked about these commands, so the denial was not in force for them.
    expect(approve([bash('deny', 'npm *'), bash('ask', 'npm run *')], 'npm run test *')).toEqual([
      bash('allow', 'npm run test *'),
    ]);
    expect(
      approve([bash('deny', 'npm run *'), bash('ask', 'npm run t?st *')], 'npm run test *')
    ).toEqual([bash('allow', 'npm run test *')]);
  });

  it('keeps the exceptions to a denial and approves the questions it covers', () => {
    const rules = [
      bash('deny', 'npm run db *'),
      bash('allow', 'npm run db status *'),
      bash('ask', 'npm run db seed *'),
    ];
    expect(approve(rules, 'npm run *')).toEqual([
      bash('allow', 'npm run *'),
      bash('deny', 'npm run db *'),
      bash('allow', 'npm run db status *'),
      bash('allow', 'npm run db seed *'),
    ]);
  });
});

describe('session denials across mode changes', () => {
  it('keeps denials and drops approvals and questions', () => {
    expect(
      getSessionDenials([
        bash('allow', 'npm *'),
        bash('deny', 'git push *'),
        bash('ask', 'curl *'),
        { permission: '*', pattern: '*', action: 'deny' },
      ])
    ).toEqual([bash('deny', 'git push *'), { permission: '*', pattern: '*', action: 'deny' }]);
  });

  it('drops denials that a later rule fully replaced', () => {
    expect(getSessionDenials([bash('deny', 'npm run a *'), bash('allow', 'npm run *')])).toEqual(
      []
    );
    expect(getSessionDenials([bash('deny', 'npm run *'), bash('ask', 'npm run *')])).toEqual([]);
  });

  it('keeps a later exception to a denial', () => {
    const rules = [bash('deny', 'npm run *'), bash('allow', 'npm run test *')];
    expect(getSessionDenials(rules)).toEqual(rules);
  });
});

describe('approvals that OpenCode checks after the session rules', () => {
  it('finds a denial that any approved pattern reaches', () => {
    const denials = [bash('deny', 'git push *'), bash('allow', 'git push origin *')];
    expect(overridesSessionDenial(denials, 'bash', ['npm *', 'git *'])).toBe(true);
    expect(overridesSessionDenial(denials, 'bash', ['git push origin *'])).toBe(true);
    expect(overridesSessionDenial(denials, 'bash', ['git status *'])).toBe(false);
    expect(overridesSessionDenial(denials, 'edit', ['*'])).toBe(false);
  });
});

describe('session rules that follow unrecorded agent rules', () => {
  const build = [
    { permission: '*', pattern: '*', action: 'allow' as const },
    { permission: 'edit', pattern: '*', action: 'deny' as const },
  ];
  const plan = [...build, { permission: 'bash', pattern: '*', action: 'deny' as const }];

  it('starts after the last complete set of agent rules', () => {
    const own = [{ permission: 'edit', pattern: '*', action: 'deny' as const }];
    expect(withoutAgentRules([...build, ...own], [build, plan])).toEqual(own);
    expect(withoutAgentRules([...plan, ...own], [build, plan])).toEqual(own);
    expect(withoutAgentRules([...plan, ...build, ...own], [plan, build])).toEqual(own);
  });

  it('drops only the known rules when the agent has changed', () => {
    const own = [bash('deny', 'git push *')];
    const changed = [...build, bash('ask', 'curl *')];
    expect(withoutAgentRules([...build, ...own], [changed])).toEqual(own);
  });

  it('keeps every rule when no agent is known', () => {
    expect(withoutAgentRules(build, [])).toEqual(build);
    expect(withoutAgentRules(build, [[]])).toEqual(build);
  });
});
