import { describe, expect, it } from 'vitest';
import type { PermissionRule } from './opencode-types';
import {
  getSafeDefaultPermissionRules,
  getSessionPermissionRulesForMode,
  mergeLatestPermissionRules,
  readPermissionRules,
  splitSessionPermissionRules,
} from './permission-rules';

const auto = getSessionPermissionRulesForMode('auto', 'update');
const full = getSessionPermissionRulesForMode('full', 'update');
const fallback = getSafeDefaultPermissionRules();
const allow: PermissionRule = { permission: 'bash', pattern: 'npm test *', action: 'allow' };
const deny: PermissionRule = { permission: 'bash', pattern: 'git push *', action: 'deny' };
const denyAll: PermissionRule = { permission: '*', pattern: '*', action: 'deny' };
const agentRules: PermissionRule[] = [
  { permission: '*', pattern: '*', action: 'allow' },
  { permission: 'edit', pattern: '*', action: 'deny' },
];

function split(
  permission: PermissionRule[] | undefined,
  varro?: { permissionMode?: string; permissionRulesStart?: { sessionID: string; index: number } }
) {
  return splitSessionPermissionRules({ id: 'session-1', permission, metadata: { varro } });
}

describe('splitSessionPermissionRules', () => {
  it("treats every rule as the user's own when Varro installed nothing", () => {
    expect(split(undefined)).toEqual({ start: 0, mode: null, own: [], exact: true });
    expect(split([allow, deny])).toEqual({ start: 0, mode: null, own: [allow, deny], exact: true });
  });

  it('uses the last mode rules, because V1 keeps those of earlier modes', () => {
    expect(split([...auto, allow, ...full, deny])).toMatchObject({ mode: 'full', own: [deny] });
    expect(split([...full, ...auto, allow])).toMatchObject({ mode: 'auto', own: [allow] });
    expect(split([...auto, ...fallback, deny])).toMatchObject({ mode: 'default', own: [deny] });
  });

  it('recognizes mode rules that V2 returns with bash in place of shell', () => {
    const stored = auto.map((rule) =>
      rule.permission === 'shell' ? { ...rule, permission: 'bash' } : rule
    );
    expect(split([...stored, allow])).toMatchObject({ mode: 'auto', own: [allow] });
  });

  it('does not take similar rules with another action for mode rules', () => {
    const rules = [{ ...auto[0]!, action: 'allow' as const }, ...auto.slice(1)];
    expect(split(rules)).toMatchObject({ start: 0, mode: null, own: rules });
  });

  it("separates agent rules from the user's own by the recorded boundary", () => {
    const permissionRulesStart = {
      sessionID: 'session-1',
      index: auto.length + agentRules.length,
    };
    expect(
      split([...auto, ...agentRules, deny], { permissionMode: 'default', permissionRulesStart })
    ).toMatchObject({ mode: null, own: [deny], exact: true });
  });

  it('ignores a boundary that belongs to another session or exceeds the rules', () => {
    for (const permissionRulesStart of [
      { sessionID: 'fork-source', index: 1 },
      { sessionID: 'session-1', index: 3 },
      { sessionID: 'session-1', index: -1 },
    ])
      expect(split([allow, deny], { permissionRulesStart })).toMatchObject({
        start: 0,
        own: [allow, deny],
      });
  });

  it('keeps a catch-all that the user added after the rules of the current mode', () => {
    expect(split([...auto, denyAll], { permissionMode: 'auto' })).toMatchObject({
      mode: 'auto',
      own: [denyAll],
      exact: true,
    });
  });

  it("does not claim agent rules without a recorded boundary as the user's own", () => {
    expect(split([...auto, ...agentRules], { permissionMode: 'default' }).exact).toBe(false);
    expect(split(agentRules).exact).toBe(false);
  });

  it('keeps user rules that look like the fallback when a boundary excludes them', () => {
    const permissionRulesStart = { sessionID: 'session-1', index: 0 };
    expect(split(fallback, { permissionRulesStart })).toMatchObject({ mode: null, own: fallback });
  });
});

describe('session rule helpers', () => {
  it('drops malformed rules from a server response', () => {
    expect(
      readPermissionRules([allow, null, { ...deny, action: 'maybe' }, { action: 'ask' }])
    ).toEqual([allow]);
    expect(readPermissionRules({ bash: 'allow' })).toEqual([]);
  });

  it('keeps the last rule for a scope at its latest position', () => {
    const ask: PermissionRule = { ...allow, action: 'ask' };
    // Another permission with the same pattern is another scope.
    const denyEdit: PermissionRule = { ...allow, permission: 'edit', action: 'deny' };
    expect(mergeLatestPermissionRules([allow, deny, denyEdit, ask])).toEqual([deny, denyEdit, ask]);
  });
});
