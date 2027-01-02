/* oxlint-disable anti-slop/no-module-mocking -- The logger opens a VS Code output channel when it is imported. */
import { describe, expect, it, vi } from 'vitest';
import type { PermissionRule } from '../shared/opencode-types';
import {
  getSafeDefaultPermissionRules,
  getSessionPermissionRulesForMode,
  readPermissionRules,
  splitSessionPermissionRules,
} from '../shared/permission-rules';
import type { PermissionMode } from '../shared/protocol';
import { asRecord } from '../shared/type-utils';
import type { UnknownRecord } from '../shared/type-utils';
import {
  finishV1RuleReplacement,
  isV1RulePlaceholderMessage,
  leavesInheritedV1Rules,
  replaceV1SessionRules,
} from './v1-session-rules';

vi.mock('./logger', () => ({ logger: { warn: vi.fn() } }));

const denial: PermissionRule = { permission: 'bash', pattern: 'rm *', action: 'deny' };
const removed: PermissionRule = { permission: 'bash', pattern: 'git push *', action: 'deny' };
const initial = {
  id: 'session-1',
  agent: 'build',
  model: { id: 'model-1', providerID: 'provider-1', variant: 'high' },
  metadata: { varro: { permissionMode: 'auto' } },
  permission: [denial, removed],
};
const PATH = '/session/session-1';

/** `lost` requests are applied, but their reply does not arrive. */
type Fault = 'rejected' | 'lost';

/** Stores one session as V1 does: a message with `tools` replaces its rules and an update appends. */
function createServer(change: UnknownRecord = {}) {
  let session: UnknownRecord & { id: string } = { ...initial, ...change };
  const requests: string[] = [];
  const messages = new Map<string, UnknownRecord>();
  const faults: { [request: string]: (Fault | undefined)[] | undefined } = {};
  const state = {
    status: 'idle',
    /** Runs after a request was applied. */
    after: (_request: string): void => {},
  };
  const apply = (method: string, path: string, body: UnknownRecord = {}) => {
    if (path === '/session/status') return { 'session-1': { type: state.status } };
    if (path === `${PATH}/abort`) {
      state.status = 'idle';
      return true;
    }
    if (path === `${PATH}/message`) {
      messages.set(String(body.messageID), body);
      const permission = Object.keys(asRecord(body.tools) ?? {}).map((name) => ({
        permission: name,
        pattern: '*',
        action: 'allow',
      }));
      session = { ...session, permission };
      return true;
    }
    if (method === 'DELETE') return messages.delete(path.split('/').at(-1)!);
    if (method === 'PATCH') {
      session = {
        ...session,
        metadata: body.metadata ?? session.metadata,
        permission: [
          ...readPermissionRules(session.permission),
          ...readPermissionRules(body.permission),
        ],
      };
    }
    return session;
  };
  const request = vi.fn(async (method: string, path: string, body?: UnknownRecord) => {
    const kind = body?.permission ? 'rules' : body?.metadata ? 'metadata' : path.split('/').at(-1);
    const name = method === 'DELETE' ? method : `${method} ${kind}`;
    requests.push(name);
    const fault = faults[name]?.shift();
    if (fault === 'rejected') throw new Error(`${name} rejected`);
    const response = apply(method, path, body);
    state.after(name);
    if (fault === 'lost') throw new Error(`${name} timed out`);
    return structuredClone(response);
  });
  const onTurnStopped = vi.fn();
  const server = { request, onTurnStopped };
  return {
    server,
    state,
    faults,
    requests,
    messages,
    onTurnStopped,
    session: () => session,
    copy: () => asRecord(asRecord(session.metadata)?.varro)?.permissionRulesReplacement,
    own: () => splitSessionPermissionRules(session).own,
    denials: () => readPermissionRules(session.permission).filter((rule) => rule.action === 'deny'),
    replace: (mode: PermissionMode | null = null) =>
      replaceV1SessionRules(server, session, mode, [denial]),
  };
}

describe('replaceV1SessionRules', () => {
  it('replaces the list through a message that keeps the selection and is deleted', async () => {
    const v1 = createServer();
    let message: UnknownRecord | undefined;
    v1.state.after = (name) => {
      if (name === 'POST message') message = [...v1.messages.values()][0];
    };

    expect(await v1.replace('default')).toBe(true);

    expect(message).toMatchObject({
      noReply: true,
      agent: 'build',
      model: { providerID: 'provider-1', modelID: 'model-1' },
      variant: 'high',
      parts: [],
    });
    expect(isV1RulePlaceholderMessage(message)).toBe(true);
    const fallback = getSafeDefaultPermissionRules();
    expect(v1.session().permission).toEqual([expect.anything(), ...fallback, denial]);
    expect(v1.session().metadata).toEqual({
      varro: {
        schemaVersion: 1,
        permissionMode: 'auto',
        permissionRulesStart: { sessionID: 'session-1', index: 1 + fallback.length },
      },
    });
    expect(v1.messages.size).toBe(0);
    expect(v1.onTurnStopped).not.toHaveBeenCalled();
  });

  it('stores a copy of the rules before it clears the list', async () => {
    const v1 = createServer();
    let copy: unknown;
    v1.state.after = (name) => {
      if (name === 'POST message') copy = v1.copy();
    };
    await v1.replace('full');
    const modeRules = getSessionPermissionRulesForMode('full', 'update');
    expect(copy).toMatchObject({ rules: [...modeRules, denial], ownStart: modeRules.length });
  });

  it.each([
    ['is running', {}, 'busy'],
    ['has undone messages', { revert: { messageID: 'message-1' } }, 'idle'],
    ['never had a message', { agent: undefined }, 'idle'],
  ])('changes nothing while the session %s', async (_name, change, status) => {
    const v1 = createServer(change);
    v1.state.status = status;
    expect(await v1.replace()).toBe(false);
    expect(v1.requests.filter((name) => !name.startsWith('GET'))).toEqual([]);
  });

  it.each(['turn', 'undo'])('keeps the list when a %s starts before the message', async (event) => {
    const v1 = createServer();
    v1.state.after = (name) => {
      if (name === 'PATCH metadata' && event === 'turn') v1.state.status = 'busy';
      if (name === 'GET status' && event === 'undo')
        v1.session().revert = { messageID: 'message-1' };
    };
    expect(await v1.replace()).toBe(false);
    expect(v1.requests).not.toContain('POST message');
    expect(v1.requests).not.toContain('POST abort');
    expect(v1.denials()).toEqual([denial, removed]);
  });

  it.each(['PATCH metadata', 'POST message'])(
    'keeps the list when the server rejects %s',
    async (name) => {
      const v1 = createServer();
      v1.faults[name] = ['rejected'];
      expect(await v1.replace()).toBe(false);
      expect(v1.denials()).toEqual([denial, removed]);
    }
  );

  it.each(['POST message', 'PATCH rules'])(
    'reads the session again when the reply to %s is lost',
    async (name) => {
      const v1 = createServer();
      v1.faults[name] = ['lost'];
      expect(await v1.replace()).toBe(true);
      expect(v1.denials()).toEqual([denial]);
      expect(v1.own()).toEqual([denial]);
      expect(v1.copy()).toBeUndefined();
      expect(v1.requests.filter((request) => request === 'PATCH rules')).toHaveLength(1);
    }
  );

  it('retries a rejected update', async () => {
    const v1 = createServer();
    v1.faults['PATCH rules'] = ['rejected'];
    expect(await v1.replace()).toBe(true);
    expect(v1.own()).toEqual([denial]);
  });

  it.each<[string, { [request: string]: (Fault | undefined)[] }]>([
    ['the update keeps failing', { 'PATCH rules': ['rejected', 'rejected'] }],
    ['the server stops', { 'PATCH rules': ['rejected'], 'GET session-1': ['rejected'] }],
    ['no reply arrives', { 'POST message': ['lost'], 'GET session-1': ['rejected'] }],
    ['the copy cannot be removed', { 'PATCH metadata': [undefined, 'rejected'] }],
  ])('keeps the copy and finishes later when %s', async (_name, faults) => {
    const v1 = createServer();
    Object.assign(v1.faults, faults);
    await expect(v1.replace('full')).rejects.toThrow('did not confirm the rules');
    expect(v1.copy()).toBeDefined();

    // Only the stored session is known after a restart.
    const session = await finishV1RuleReplacement(v1.server, structuredClone(v1.session()));

    expect(session).toEqual(v1.session());
    expect(v1.denials()).toEqual([denial]);
    expect(v1.own()).toEqual([denial]);
    expect(splitSessionPermissionRules(session).mode).toBe('full');
    expect(v1.copy()).toBeUndefined();
    expect(v1.messages.size).toBe(0);
  });

  it.each(['POST message', 'PATCH rules'])('stops a turn that starts after %s', async (start) => {
    const v1 = createServer();
    v1.state.after = (name) => {
      if (name === start) v1.state.status = 'busy';
    };
    expect(await v1.replace()).toBe(true);
    expect(v1.state.status).toBe('idle');
    expect(v1.onTurnStopped).toHaveBeenCalledOnce();
    expect(v1.requests.indexOf('PATCH rules')).toBeLessThan(v1.requests.indexOf('POST abort'));
    // V1 refuses to delete a message during a turn.
    expect(v1.requests.indexOf('POST abort')).toBeLessThan(v1.requests.indexOf('DELETE'));
    expect(v1.denials()).toEqual([denial]);
  });

  it('does not finish while a turn without the rules cannot be stopped', async () => {
    const v1 = createServer();
    v1.state.after = (name) => {
      if (name === 'POST message') v1.state.status = 'busy';
    };
    v1.faults['POST abort'] = ['rejected'];
    await expect(v1.replace()).rejects.toThrow('did not confirm the rules');
    expect(v1.copy()).toBeDefined();

    await finishV1RuleReplacement(v1.server, v1.session());
    expect(v1.state.status).toBe('idle');
    expect(v1.onTurnStopped).toHaveBeenCalledOnce();
    expect(v1.denials()).toEqual([denial]);
  });
});

describe('finishV1RuleReplacement', () => {
  it('ignores a copy that did not clear this list', async () => {
    const v1 = createServer();
    v1.faults['POST message'] = ['rejected'];
    await v1.replace();
    expect(v1.copy()).toBeDefined();
    v1.requests.length = 0;

    expect(await finishV1RuleReplacement(v1.server, v1.session())).toBe(v1.session());
    expect(v1.requests).toEqual([]);
  });

  it('restores an unfinished replacement only in its own session, not in a fork', async () => {
    const v1 = createServer();
    v1.faults['PATCH rules'] = ['rejected', 'rejected'];
    await expect(v1.replace()).rejects.toThrow('did not confirm the rules');
    v1.requests.length = 0;

    const fork = { ...v1.session(), id: 'fork' };
    await expect(finishV1RuleReplacement(v1.server, fork)).resolves.toBe(fork);
    expect(v1.requests).toEqual([]);

    await finishV1RuleReplacement(v1.server, v1.session());
    expect(v1.own()).toEqual([denial]);
    expect(v1.copy()).toBeUndefined();
  });

  it('writes the rules after others that were added to the cleared list', async () => {
    const v1 = createServer();
    v1.faults['PATCH rules'] = ['rejected', 'rejected'];
    await expect(v1.replace()).rejects.toThrow();
    const added: PermissionRule = { permission: 'edit', pattern: '*', action: 'ask' };
    await v1.server.request('PATCH', PATH, { permission: [added] });

    await finishV1RuleReplacement(v1.server, v1.session());
    expect(v1.session().permission).toEqual([expect.anything(), added, denial]);
    expect(v1.own()).toEqual([denial]);
  });
});

describe('leavesInheritedV1Rules', () => {
  const directory: PermissionRule = {
    permission: 'external_directory',
    pattern: '/tmp/*',
    action: 'allow',
  };

  it('finds replaced denials and external directory rules', () => {
    expect(leavesInheritedV1Rules([denial], [])).toBe(true);
    expect(leavesInheritedV1Rules([denial], [{ ...denial, action: 'allow' }])).toBe(true);
    expect(leavesInheritedV1Rules([directory], [])).toBe(true);
  });

  it('ignores rules that stay and rules that subagents do not get', () => {
    expect(leavesInheritedV1Rules([denial, directory], [directory, denial])).toBe(false);
    expect(leavesInheritedV1Rules([{ ...denial, action: 'allow' }], [])).toBe(false);
  });
});
