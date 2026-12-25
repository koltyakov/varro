/* oxlint-disable anti-slop/no-module-mocking -- The logger opens a VS Code output channel when it is imported. */
import { describe, expect, it, vi } from 'vitest';
import type { PermissionRule } from '../shared/opencode-types';
import { getSafeDefaultPermissionRules } from '../shared/permission-rules';
import type { UnknownRecord } from '../shared/type-utils';
import {
  isV1RulePlaceholderMessage,
  leavesInheritedV1Rules,
  replaceV1SessionRules,
} from './v1-session-rules';

vi.mock('./logger', () => ({ logger: { warn: vi.fn() } }));

const denial: PermissionRule = { permission: 'bash', pattern: 'rm *', action: 'deny' };
const session = {
  id: 'session-1',
  agent: 'build',
  model: { id: 'model-1', providerID: 'provider-1', variant: 'high' },
  metadata: { varro: { permissionMode: 'auto' } },
};

function createRequest(fail: (method: string, attempt: number) => boolean = () => false) {
  const calls: { method: string; path: string; body?: UnknownRecord }[] = [];
  const request = vi.fn(async (method: string, path: string, body?: UnknownRecord) => {
    calls.push({ method, path, body });
    if (fail(method, calls.filter((call) => call.method === method).length))
      throw new Error(`${method} failed`);
    if (path === '/session/status') return {};
    return true;
  });
  return { calls, request };
}

describe('replaceV1SessionRules', () => {
  it('replaces the list through a message that keeps the selection and is deleted', async () => {
    const { calls, request } = createRequest();

    expect(await replaceV1SessionRules(request, session, 'default', [denial])).toBe(true);

    const [, message, update, removal] = calls;
    expect(message).toMatchObject({
      method: 'POST',
      path: '/session/session-1/message',
      body: {
        noReply: true,
        agent: 'build',
        model: { providerID: 'provider-1', modelID: 'model-1' },
        variant: 'high',
        parts: [],
      },
    });
    expect(isV1RulePlaceholderMessage(message?.body)).toBe(true);
    const fallback = getSafeDefaultPermissionRules();
    expect(update?.body).toMatchObject({
      permission: [...fallback, denial],
      metadata: {
        varro: {
          permissionMode: 'auto',
          permissionRulesStart: { sessionID: 'session-1', index: 1 + fallback.length },
        },
      },
    });
    expect(removal).toMatchObject({
      method: 'DELETE',
      path: `/session/session-1/message/${String(message?.body?.messageID)}`,
    });
  });

  it.each([
    ['is running', {}, { 'session-1': { type: 'busy' } }],
    ['has undone messages', { revert: { messageID: 'message-1' } }, {}],
    ['never had a message', { agent: undefined }, {}],
    ['has an unknown status', {}, undefined],
  ])('sends no message while the session %s', async (_name, change, statuses) => {
    const request = vi.fn(async () => statuses);
    expect(await replaceV1SessionRules(request, { ...session, ...change }, null, [])).toBe(false);
    expect(request).not.toHaveBeenCalledWith('POST', expect.anything(), expect.anything());
  });

  it('stops before the update when the server rejects the message', async () => {
    const { calls, request } = createRequest((method) => method === 'POST');
    expect(await replaceV1SessionRules(request, session, null, [denial])).toBe(false);
    expect(calls.map((call) => call.method)).toEqual(['GET', 'POST', 'DELETE']);
  });

  it('retries the update once, and reports a second failure', async () => {
    const once = createRequest((method, attempt) => method === 'PATCH' && attempt === 1);
    expect(await replaceV1SessionRules(once.request, session, null, [denial])).toBe(true);

    const twice = createRequest((method) => method === 'PATCH');
    await expect(replaceV1SessionRules(twice.request, session, null, [denial])).rejects.toThrow(
      'Add your deny rules again'
    );
    expect(twice.calls.map((call) => call.method)).toEqual([
      'GET',
      'POST',
      'PATCH',
      'PATCH',
      'DELETE',
    ]);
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
