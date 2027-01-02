/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- These proxy tests deliberately exercise malformed HTTP payloads and partial VS Code and service boundaries. */
import {
  mocks,
  deferred,
  settle,
  withSignal,
  createCallbacks,
  serverWith,
  callbackPart,
  createProxy,
  expectApiResponse,
  expectLastApiResponse,
  makePayload,
  serveProjectConfig,
  pendingPermissionServer,
} from '../../rest-proxy.test-support';
import { describe, expect, it, vi } from 'vitest';

import { RestProxy } from '../../rest-proxy';
import type { RestProxyCallbacks } from '../types';
import { ServerMemoryPermissionStore } from '../../server-memory-permission-store';
import { fixture as testFixture } from '../../../webview/test-fixtures';
import type { OpenCodeServerMemoryPermission } from '../../../shared/opencode-types';
import { getSessionPermissionRulesForMode } from '../../../shared/permission-rules';
import type { Persistence } from '../../../shared/persistence';
describe('RestProxy permissions', () => {
  it('routes leased auto-approve judge requests after server startup', async () => {
    const judgeResult = { decision: 'allow' as const, reason: 'safe' };
    const startup = deferred<string>();
    const serverRequest = vi.fn((method: string, path: string) => {
      if (method === 'GET' && path === '/session/session-1?directory=%2Frepo') {
        return Promise.resolve({ id: 'session-1', directory: '/repo' });
      }
      return Promise.resolve(undefined);
    });
    const { proxy, callbacks } = createProxy({
      getStatus: vi.fn(() => ({ state: 'stopped' as const })),
      ensureServerStarted: vi.fn(() => startup.promise),
      server: serverWith(serverRequest),
      autoApproveJudge: {
        judge: vi.fn(() => Promise.resolve(judgeResult)),
        resolveModel: vi.fn(() => Promise.resolve(null)),
      },
    });

    const request = proxy.handleRequest({
      ...makePayload(81, 'POST', '/varro/permission/judge', {
        permission: { id: 'perm-1', type: 'bash', sessionID: 'session-1' },
        model: { providerID: 'openai', modelID: 'gpt-4.1' },
        approvedReferences: [{ type: 'bash', title: 'bash npm publish', response: 'reject' }],
      }),
      permissionAutomationLease: 0,
    });
    // Every mock answers at once, so a request that does not wait is done after this turn.
    await new Promise((resolve) => setImmediate(resolve));
    expect(callbacks.ensureServerStarted).toHaveBeenCalledOnce();
    expect(serverRequest).not.toHaveBeenCalled();
    expect(callbacks.autoApproveJudge.judge).not.toHaveBeenCalled();

    startup.resolve('http://127.0.0.1:4096');
    await request;
    expect(callbacks.autoApproveJudge.judge).toHaveBeenCalledWith(
      {
        permission: { id: 'perm-1', type: 'bash', sessionID: 'session-1' },
        model: { providerID: 'openai', modelID: 'gpt-4.1' },
        approvedReferences: [{ type: 'bash', title: 'bash npm publish', response: 'reject' }],
      },
      '/repo'
    );
    expectApiResponse(callbacks, { id: 81, data: judgeResult });
  });

  it('passes bounded feedback only on rejected references to the judge', async () => {
    const serverRequest = vi.fn((method: string, path: string) =>
      Promise.resolve(
        method === 'GET' && path === '/session/session-1?directory=%2Frepo'
          ? { id: 'session-1', directory: '/repo' }
          : undefined
      )
    );
    const { proxy, callbacks } = createProxy({
      getStatus: vi.fn(() => ({ state: 'stopped' as const })),
      server: serverWith(serverRequest),
      autoApproveJudge: {
        judge: vi.fn(() => Promise.resolve({ decision: 'ask' as const })),
        resolveModel: vi.fn(() => Promise.resolve(null)),
      },
    });

    await proxy.handleRequest({
      ...makePayload(83, 'POST', '/varro/permission/judge', {
        permission: { id: 'perm-1', type: 'bash', sessionID: 'session-1' },
        approvedReferences: [
          {
            type: 'bash',
            title: 'rm -rf dist',
            response: 'reject',
            feedback: `  ${'y'.repeat(900)}`,
          },
          { type: 'bash', title: 'npm test', response: 'once', feedback: 'forged approval' },
          {
            type: 'bash',
            title: 'git push',
            response: 'reject',
            feedback: 42,
            metadata: { feedback: 'tool text stays tool metadata' },
          },
        ],
      }),
      permissionAutomationLease: 0,
    });

    const references = vi.mocked(callbacks.autoApproveJudge.judge).mock.calls[0]?.[0]
      .approvedReferences;
    expect(references?.[0]?.feedback).toBe('y'.repeat(500));
    expect(references?.[1]).not.toHaveProperty('feedback');
    expect(references?.[2]).not.toHaveProperty('feedback');
    expect(references?.[2]?.metadata).toEqual({ feedback: 'tool text stays tool metadata' });
  });

  it('rejects auto-approve judge requests without an ownership lease', async () => {
    const { proxy, callbacks } = createProxy();

    await proxy.handleRequest(
      makePayload(82, 'POST', '/varro/permission/judge', {
        permission: { id: 'perm-1', type: 'bash', sessionID: 'session-1' },
      })
    );

    expect(callbacks.ensureServerStarted).not.toHaveBeenCalled();
    expect(callbacks.autoApproveJudge.judge).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 82, error: 'Permission automation lease is required' });
  });

  it('keeps manual permission replies lease-free', async () => {
    const serverRequest = vi.fn(() => Promise.resolve(true));
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(
      makePayload(83, 'POST', '/permission/perm-1/reply', { reply: 'once' })
    );

    expect(callbacks.isPermissionAutomationLeaseCurrent).not.toHaveBeenCalled();
    expect(serverRequest).toHaveBeenCalledWith(
      'POST',
      '/permission/perm-1/reply',
      { reply: 'once' },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
  });

  it('mirrors acknowledged legacy always replies in the server-memory list', async () => {
    const serverRequest = vi.fn((method: string, path: string) => {
      if (method === 'GET' && path === '/permission') {
        return Promise.resolve([
          {
            id: 'perm-1',
            sessionID: 'session-1',
            permission: 'bash',
            always: ['opencode *'],
          },
        ]);
      }
      if (method === 'GET' && path === '/session/session-1') {
        return Promise.resolve({ id: 'session-1', projectID: 'project-1', directory: '/repo' });
      }
      if (method === 'POST' && path === '/permission/perm-1/reply') return Promise.resolve(true);
      if (method === 'GET' && path === '/api/permission/saved?projectID=project-1') {
        return Promise.resolve({ data: [] });
      }
      return Promise.resolve(undefined);
    });
    const callbacks = createCallbacks({ server: serverWith(serverRequest) });
    const approvalProxy = new RestProxy(callbacks);
    const viewerProxy = new RestProxy(callbacks);

    await approvalProxy.handleRequest(
      makePayload(88, 'POST', '/permission/perm-1/reply', { reply: 'always' })
    );
    await viewerProxy.handleRequest(
      makePayload(
        89,
        'GET',
        '/varro/permission/server-memory?sessionId=session-1&directory=%2Frepo'
      )
    );

    expect(callbacks.postApiResponse).toHaveBeenNthCalledWith(1, 1, { id: 88, data: true });
    expect(callbacks.postApiResponse).toHaveBeenNthCalledWith(2, 1, {
      id: 89,
      data: {
        supported: true,
        rules: [
          {
            id: 'legacy:perm-1:0',
            projectID: 'project-1',
            permission: 'bash',
            pattern: 'opencode *',
            retractable: false,
          },
        ],
      },
    });
  });

  it('rejects automatic requests after their ownership lease changes', async () => {
    const { proxy, callbacks } = createProxy({
      isPermissionAutomationLeaseCurrent: vi.fn(() => false),
    });

    await proxy.handleRequest({
      ...makePayload(84, 'POST', '/varro/permission/judge', {
        permission: { id: 'perm-1', type: 'bash', sessionID: 'session-1' },
      }),
      permissionAutomationLease: 7,
    });

    expect(callbacks.autoApproveJudge.judge).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 84, error: 'Permission automation ownership changed' });
  });

  it('revalidates the automation lease after judge workspace resolution', async () => {
    const sessionLookup = deferred<unknown>();
    let leaseCurrent = true;
    const serverRequest = vi.fn((method: string, path: string) => {
      if (method === 'GET' && path === '/session/session-1?directory=%2Frepo') {
        return sessionLookup.promise;
      }
      return Promise.resolve(undefined);
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      isPermissionAutomationLeaseCurrent: vi.fn(() => leaseCurrent),
    });

    const request = proxy.handleRequest({
      ...makePayload(86, 'POST', '/varro/permission/judge', {
        permission: { id: 'perm-1', type: 'bash', sessionID: 'session-1' },
      }),
      permissionAutomationLease: 7,
    });
    await settle(() =>
      expect(serverRequest).toHaveBeenCalledWith('GET', '/session/session-1?directory=%2Frepo')
    );
    leaseCurrent = false;
    sessionLookup.resolve({ id: 'session-1', directory: '/repo' });
    await request;

    expect(callbacks.autoApproveJudge.judge).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 86, error: 'Permission automation ownership changed' });
  });

  it('revalidates the automation lease after reply preparation', async () => {
    const cleanup = deferred<void>();
    let leaseCurrent = true;
    const serverRequest = vi.fn(() => Promise.resolve(true));
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      cleanupExpiredRecycleBin: vi.fn(() => cleanup.promise),
      isPermissionAutomationLeaseCurrent: vi.fn(() => leaseCurrent),
    });

    const request = proxy.handleRequest({
      ...makePayload(87, 'POST', '/permission/perm-1/reply', { reply: 'once' }),
      permissionAutomationLease: 7,
    });
    await settle(() => expect(callbacks.cleanupExpiredRecycleBin).toHaveBeenCalledOnce());
    leaseCurrent = false;
    cleanup.resolve();
    await request;

    expect(serverRequest).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 87, error: 'Permission automation ownership changed' });
  });

  it('does not apply permission leases to unrelated API requests', async () => {
    const serverRequest = vi.fn((_method: string, path: string) =>
      Promise.resolve(
        path === '/session/status'
          ? { 'session-1': { type: 'idle' } }
          : [{ id: 'session-1', directory: '/repo' }]
      )
    );
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      isPermissionAutomationLeaseCurrent: vi.fn(() => false),
    });

    await proxy.handleRequest({
      ...makePayload(88, 'GET', '/session/status'),
      permissionAutomationLease: 7,
    });

    expect(serverRequest).toHaveBeenCalledWith('GET', '/session/status', undefined, {
      directory: '/repo',
    });
    expectApiResponse(callbacks, { id: 88, data: { 'session-1': { type: 'idle' } } });
  });

  it('routes permission mode updates through the host callback', async () => {
    const session = {
      id: 'session-1',
      permission: [{ permission: '*', pattern: '*', action: 'ask' }],
    };
    const { proxy, callbacks } = createProxy({
      updatePermissionMode: vi.fn(() => Promise.resolve(session)),
    });

    await proxy.handleRequest(
      makePayload(85, 'POST', '/varro/session/session-1/permission-mode', { mode: 'auto' })
    );

    expect(callbacks.updatePermissionMode).toHaveBeenCalledWith('session-1', 'auto', '/repo');
    expectApiResponse(callbacks, { id: 85, data: session });
  });

  it('forwards resolved agent rules when restoring default mode', async () => {
    const updatePermissionMode = vi.fn(() => Promise.resolve({ id: 'session-1' }));
    const { proxy } = createProxy({ updatePermissionMode });
    const defaultPermission = [
      { permission: '*', pattern: '*', action: 'allow' as const },
      { permission: 'bash', pattern: '*', action: 'ask' as const },
    ];

    await proxy.handleRequest(
      makePayload(850, 'POST', '/varro/session/session-1/permission-mode', {
        mode: 'default',
        defaultPermission,
      })
    );

    expect(updatePermissionMode).toHaveBeenCalledWith(
      'session-1',
      'default',
      '/repo',
      false,
      defaultPermission
    );
  });

  it.each([false, true])(
    'deduplicates native config approvals without rewriting covered rules, append new: %s',
    async (appendNew) => {
      const raw =
        '{\n  // Keep Git intent and formatting.\n  "permissions": [\n    { "action": "shell", "resource": "git *", "effect": "allow" },\n    { "action": "shell", "resource": "git push*", "effect": "deny" },\n    { "action": "shell", "resource": "git reset --hard*", "effect": "ask" }\n  ]\n}\n';
      serveProjectConfig('/repo/opencode.jsonc', raw);
      const patterns = appendNew ? ['git fetch *', 'head *'] : ['git fetch *'];
      const serverRequest = vi.fn(async (method: string, path: string) =>
        method === 'GET' && path === '/permission'
          ? [{ id: 'perm-native', sessionID: 'session-1', permission: 'bash', always: patterns }]
          : undefined
      );
      const { proxy, callbacks } = createProxy({
        server: callbackPart('server', { apiVersion: 2, request: serverRequest }),
      });
      await proxy.handleRequest(
        makePayload(8525, 'POST', '/varro/permission/project-allow?directory=%2Frepo', {
          sessionId: 'session-1',
          permissionId: 'perm-native',
        })
      );
      expectApiResponse(callbacks, { id: 8525, data: { permission: 'bash', patterns } });
      if (appendNew) {
        expect(mocks.vscode.workspace.fs.writeFile).toHaveBeenCalledOnce();
        const [uri, encoded] = mocks.vscode.workspace.fs.writeFile.mock.calls[0]!;
        const written = new TextDecoder().decode(encoded);
        expect(uri.fsPath).toBe('/repo/opencode.jsonc');
        expect(written).toContain('// Keep Git intent and formatting.');
        expect(written).toContain('"resource": "head *"');
        expect(written).not.toContain('"resource": "git fetch *"');
        expect(written).toContain(
          '{ "action": "shell", "resource": "git push*", "effect": "deny" }'
        );
      } else {
        expect(mocks.vscode.workspace.fs.writeFile).not.toHaveBeenCalled();
      }
    }
  );

  it('persists authoritative always patterns in project config', async () => {
    const existingConfig = JSON.stringify({
      permission: { bash: { '*': 'ask', 'git *': 'deny' } },
    });
    serveProjectConfig('/repo/opencode.json', existingConfig);
    const serverRequest = vi.fn((method: string, path: string) => {
      if (method === 'GET' && path === '/permission') {
        return Promise.resolve([
          {
            id: 'perm-1',
            sessionID: 'session-1',
            permission: 'bash',
            always: ['npm test *'],
          },
        ]);
      }
      return Promise.resolve(undefined);
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(
      makePayload(852, 'POST', '/varro/permission/project-allow?directory=%2Frepo', {
        sessionId: 'session-1',
        permissionId: 'perm-1',
      })
    );

    expect(serverRequest).not.toHaveBeenCalledWith('PATCH', '/config', expect.anything());
    expect(serverRequest).not.toHaveBeenCalledWith('POST', '/instance/dispose', expect.anything());
    expect(serverRequest).not.toHaveBeenCalledWith('POST', '/global/dispose', expect.anything());
    expect(mocks.vscode.workspace.fs.writeFile).toHaveBeenCalledOnce();
    const [uri, encoded] = mocks.vscode.workspace.fs.writeFile.mock.calls[0]!;
    expect(uri.fsPath).toBe('/repo/opencode.json');
    expect(JSON.parse(new TextDecoder().decode(encoded))).toMatchObject({
      permission: {
        bash: { '*': 'ask', 'git *': 'deny', 'npm test *': 'allow' },
      },
    });
    expectApiResponse(callbacks, {
      id: 852,
      data: { permission: 'bash', patterns: ['npm test *'] },
    });
    mocks.vscode.workspace.fs.writeFile.mockClear();
  });

  it.each([
    ['project', '/repo-b'],
    ['session', '/repo-b'],
    ['project', '/repo/packages/other'],
    ['session', '/repo/packages/other'],
  ])('allows %s approval in an authorized session directory %s', async (scope, directory) => {
    const existingConfig = JSON.stringify({ permission: { bash: { '*': 'ask' } } });
    serveProjectConfig(`${directory}/opencode.json`, existingConfig);
    const serverRequest = vi.fn(async (method: string, path: string) => {
      const url = new URL(path, 'http://localhost');
      if (method === 'GET' && url.pathname === '/project/current') {
        return { id: 'project-1', worktree: '/repo', vcs: 'git' };
      }
      if (method === 'GET' && url.pathname === '/session') {
        return [{ id: 'session-other', projectID: 'project-1', directory }];
      }
      if (method === 'GET' && url.pathname === '/session/session-other') {
        return { id: 'session-other', projectID: 'project-1', directory };
      }
      if (method === 'GET' && path === '/permission') {
        return [
          {
            id: 'perm-other',
            sessionID: 'session-other',
            permission: 'bash',
            always: ['npm test *'],
          },
        ];
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const callbacks = createCallbacks({
      server: serverWith(serverRequest),
      getWorkspacePath: () => '/repo',
      getSessionHistoryScope: () => 'project',
      sessionState: callbackPart('sessionState', { isSessionInWorkspace: vi.fn(() => false) }),
    });
    callbacks.contextProvider.context.workspaceFolders = [
      { name: 'repo', path: '/repo' },
      { name: 'repo-b', path: '/repo-b' },
    ];
    callbacks.contextProvider.getOpenWorkspaceRoot = vi.fn((path: string) =>
      path === '/repo' || path === '/repo-b' ? path : null
    );
    const { proxy } = createProxy(callbacks);
    if (directory === '/repo/packages/other') {
      await proxy.handleRequest(makePayload(8520, 'GET', '/session?limit=100&directory=%2Frepo'));
      expectApiResponse(callbacks, {
        id: 8520,
        data: expect.objectContaining({ items: expect.any(Array) }),
      });
    }

    await proxy.handleRequest(
      makePayload(
        8521,
        'POST',
        `/varro/permission/${scope}-allow?directory=${encodeURIComponent(directory)}`,
        { sessionId: 'session-other', permissionId: 'perm-other' }
      )
    );

    expect(serverRequest).toHaveBeenCalledWith(
      'GET',
      '/permission',
      undefined,
      withSignal({ directory })
    );
    if (scope === 'project') {
      expect(mocks.vscode.workspace.fs.writeFile).toHaveBeenCalledOnce();
      const [uri, encoded] = mocks.vscode.workspace.fs.writeFile.mock.calls[0]!;
      expect(uri.fsPath).toBe(`${directory}/opencode.json`);
      expect(JSON.parse(new TextDecoder().decode(encoded))).toMatchObject({
        permission: { bash: { '*': 'ask', 'npm test *': 'allow' } },
      });
      expect(callbacks.allowPermissionForSession).not.toHaveBeenCalled();
    } else {
      expect(callbacks.allowPermissionForSession).toHaveBeenCalledExactlyOnceWith(
        'session-other',
        'bash',
        ['npm test *'],
        directory
      );
      expect(mocks.vscode.workspace.fs.writeFile).not.toHaveBeenCalled();
    }
    expectApiResponse(callbacks, {
      id: 8521,
      data: scope === 'project' ? { permission: 'bash', patterns: ['npm test *'] } : undefined,
    });
    mocks.vscode.workspace.fs.writeFile.mockClear();
  });

  it.each(['project', 'session'])(
    'rejects %s approval for a session outside the requested open directory',
    async (scope) => {
      mocks.vscode.workspace.fs.writeFile.mockClear();
      const serverRequest = vi.fn(async () => ({ id: 'session-1', directory: '/repo' }));
      const { proxy, callbacks } = createProxy({
        server: serverWith(serverRequest),
        sessionState: callbackPart('sessionState', { isSessionInWorkspace: vi.fn(() => false) }),
      });

      await proxy.handleRequest(
        makePayload(8522, 'POST', `/varro/permission/${scope}-allow?directory=%2Frepo-b`, {
          sessionId: 'session-1',
          permissionId: 'perm-1',
        })
      );

      expect(serverRequest).toHaveBeenCalledExactlyOnceWith(
        'GET',
        '/session/session-1?directory=%2Frepo-b',
        undefined,
        { directory: '/repo-b' }
      );
      expectApiResponse(callbacks, { id: 8522, error: '404 Session not found' });
      expect(callbacks.allowPermissionForSession).not.toHaveBeenCalled();
      expect(mocks.vscode.workspace.fs.writeFile).not.toHaveBeenCalled();
    }
  );

  it.each(['project', 'session'])(
    'rejects %s approval when the pending permission belongs to another session',
    async (scope) => {
      mocks.vscode.workspace.fs.writeFile.mockClear();
      const serverRequest = vi.fn(async (method: string, path: string) => {
        if (method === 'GET' && path === '/session/session-1?directory=%2Frepo-b') {
          return { id: 'session-1', directory: '/repo-b' };
        }
        if (method === 'GET' && path === '/permission') {
          return [
            { id: 'perm-1', sessionID: 'another-session', permission: 'bash', always: ['*'] },
          ];
        }
        throw new Error(`Unexpected request: ${method} ${path}`);
      });
      const { proxy, callbacks } = createProxy({
        server: serverWith(serverRequest),
        sessionState: callbackPart('sessionState', { isSessionInWorkspace: vi.fn(() => false) }),
      });

      await proxy.handleRequest(
        makePayload(8523, 'POST', `/varro/permission/${scope}-allow?directory=%2Frepo-b`, {
          sessionId: 'session-1',
          permissionId: 'perm-1',
        })
      );

      expectApiResponse(callbacks, { id: 8523, error: '404 permission request not found' });
      expect(callbacks.allowPermissionForSession).not.toHaveBeenCalled();
      expect(mocks.vscode.workspace.fs.writeFile).not.toHaveBeenCalled();
    }
  );

  it('persists scalar-only project permissions as action strings', async () => {
    const existingConfig = JSON.stringify({
      permission: { webfetch: { '*': 'ask' } },
    });
    serveProjectConfig('/repo/opencode.json', existingConfig);
    const serverRequest = pendingPermissionServer([
      { id: 'perm-webfetch', sessionID: 'session-1', permission: 'webfetch', always: ['*'] },
    ]);
    const { proxy } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(
      makePayload(856, 'POST', '/varro/permission/project-allow?directory=%2Frepo', {
        sessionId: 'session-1',
        permissionId: 'perm-webfetch',
      })
    );

    const [, encoded] = mocks.vscode.workspace.fs.writeFile.mock.calls[0]!;
    expect(JSON.parse(new TextDecoder().decode(encoded))).toMatchObject({
      permission: { webfetch: 'allow' },
    });
    mocks.vscode.workspace.fs.writeFile.mockClear();
  });

  it('preserves a top-level scalar policy when adding a project permission', async () => {
    const existingConfig = JSON.stringify({ permission: 'deny' });
    serveProjectConfig('/repo/opencode.json', existingConfig);
    const serverRequest = pendingPermissionServer([
      { id: 'perm-bash', sessionID: 'session-1', permission: 'bash', always: ['npm test *'] },
    ]);
    const { proxy } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(
      makePayload(857, 'POST', '/varro/permission/project-allow?directory=%2Frepo', {
        sessionId: 'session-1',
        permissionId: 'perm-bash',
      })
    );

    const [, encoded] = mocks.vscode.workspace.fs.writeFile.mock.calls[0]!;
    expect(JSON.parse(new TextDecoder().decode(encoded))).toMatchObject({
      permission: {
        '*': 'deny',
        bash: { 'npm test *': 'allow' },
      },
    });
    mocks.vscode.workspace.fs.writeFile.mockClear();
  });

  it('passes authoritative always patterns to the session permission updater', async () => {
    const serverRequest = pendingPermissionServer([
      {
        id: 'perm-1',
        sessionID: 'session-1',
        permission: 'bash',
        always: ['npm test *', 'npm test *'],
      },
    ]);
    const allowPermissionForSession = vi.fn(() => Promise.resolve());
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      allowPermissionForSession,
    });

    await proxy.handleRequest(
      makePayload(854, 'POST', '/varro/permission/session-allow?directory=%2Frepo', {
        sessionId: 'session-1',
        permissionId: 'perm-1',
      })
    );

    expect(allowPermissionForSession).toHaveBeenCalledWith(
      'session-1',
      'bash',
      ['npm test *'],
      '/repo'
    );
    expectApiResponse(callbacks, { id: 854, data: undefined });
  });

  it('uses reviewed session patterns while retaining the server action and request ownership', async () => {
    const serverRequest = vi.fn(async (_method: string, path: string) =>
      path === '/permission'
        ? [
            {
              id: 'perm-1',
              sessionID: 'session-1',
              permission: 'bash',
              always: ['git diff --stat'],
            },
          ]
        : undefined
    );
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2, request: serverRequest }),
    });
    await proxy.handleRequest(
      makePayload(985, 'POST', '/varro/permission/session-allow?directory=%2Frepo', {
        sessionId: 'session-1',
        permissionId: 'perm-1',
        permission: '*',
        patterns: [' git diff * ', 'git diff *'],
      })
    );
    expect(callbacks.allowPermissionForSession).toHaveBeenCalledWith(
      'session-1',
      'bash',
      ['git diff *'],
      '/repo'
    );
    await proxy.handleRequest(
      makePayload(986, 'POST', '/varro/permission/session-allow?directory=%2Frepo', {
        sessionId: 'session-1',
        permissionId: 'not-pending',
        patterns: ['*'],
      })
    );
    expect(callbacks.allowPermissionForSession).toHaveBeenCalledTimes(1);
    expectApiResponse(callbacks, { id: 986, error: '404 permission request not found' });
  });

  it.each(
    [[], [''], ['x'.repeat(2001)], Array.from({ length: 51 }, () => '*'), [4]].map((patterns) => ({
      patterns,
    }))
  )('rejects invalid reviewed patterns %j before mutating permissions', async ({ patterns }) => {
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2 }),
    });
    await proxy.handleRequest(
      makePayload(987, 'POST', '/varro/permission/session-allow', {
        sessionId: 'session-1',
        permissionId: 'perm-1',
        patterns,
      })
    );
    expect(callbacks.allowPermissionForSession).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 987, error: expect.stringContaining('Approval patterns') });
  });

  it('updates current-session permission rules without changing project rules', async () => {
    const rules = [
      { permission: '*', pattern: '*', action: 'ask' as const },
      { permission: 'bash', pattern: 'npm test *', action: 'ask' as const },
      { permission: 'bash', pattern: 'npm test *', action: 'allow' as const },
    ];
    const updatePermissionRulesForSession = vi.fn(() => Promise.resolve(rules));
    const { proxy, callbacks } = createProxy({ updatePermissionRulesForSession });

    await proxy.handleRequest(
      makePayload(855, 'POST', '/varro/permission/session-rules?directory=%2Frepo', {
        sessionId: 'session-1',
        rules,
        defaultPermission: rules.slice(0, 1),
      })
    );

    expect(updatePermissionRulesForSession).toHaveBeenCalledWith(
      'session-1',
      rules,
      '/repo',
      rules.slice(0, 1)
    );
    expectApiResponse(callbacks, { id: 855, data: rules });
  });

  it("lists only the user's own current-session rules, #94", async () => {
    const own = { permission: 'bash', pattern: 'npm test *', action: 'allow' as const };
    const deny = { permission: 'bash', pattern: 'git push *', action: 'deny' as const };
    const { proxy, callbacks } = createProxy({
      server: serverWith((_method: string, path: string) =>
        Promise.resolve(
          path === '/session/session-1'
            ? {
                id: 'session-1',
                directory: '/repo',
                // V1 keeps the rules of earlier modes in the list.
                permission: [
                  ...getSessionPermissionRulesForMode('auto', 'update'),
                  deny,
                  ...getSessionPermissionRulesForMode('full', 'update'),
                  { ...own, action: 'ask' },
                  own,
                ],
              }
            : undefined
        )
      ),
    });

    await proxy.handleRequest(
      makePayload(
        856,
        'GET',
        '/varro/permission/session-rules?sessionId=session-1&directory=%2Frepo'
      )
    );

    expectApiResponse(callbacks, { id: 856, data: [own] });
  });

  it('lists and retracts server-memory permissions for the session project', async () => {
    let observed = [
      {
        id: 'legacy:perm-1:0',
        projectID: 'project-1',
        permission: 'bash',
        pattern: 'git status *',
        retractable: false,
      },
    ];
    let saved = [
      { id: 'saved-1', projectID: 'project-1', action: 'bash', resource: 'git status *' },
      { id: 'internal-1', projectID: 'project-1', action: 'bash', resource: 'git describe *' },
    ];
    const serverRequest = vi.fn((method: string, path: string) => {
      if (method === 'GET' && path === '/session/session-1') {
        return Promise.resolve({ id: 'session-1', projectID: 'project-1', directory: '/repo' });
      }
      if (method === 'GET' && path === '/api/permission/saved?projectID=project-1') {
        return Promise.resolve({ data: saved });
      }
      if (method === 'DELETE' && path === '/api/permission/saved/saved-1') {
        saved = [];
        return Promise.resolve(undefined);
      }
      return Promise.resolve(undefined);
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      forgetServerMemoryPermission: vi.fn(() => {
        observed = [];
      }),
      getServerMemoryPermissions: vi.fn(() => observed),
    });

    await proxy.handleRequest(
      makePayload(
        856,
        'GET',
        '/varro/permission/server-memory?sessionId=session-1&directory=%2Frepo'
      )
    );
    await proxy.handleRequest(
      makePayload(857, 'DELETE', '/varro/permission/server-memory?directory=%2Frepo', {
        sessionId: 'session-1',
        id: 'saved-1',
      })
    );

    expect(callbacks.postApiResponse).toHaveBeenNthCalledWith(1, 1, {
      id: 856,
      data: {
        supported: true,
        rules: [
          {
            id: 'saved-1',
            projectID: 'project-1',
            permission: 'bash',
            pattern: 'git status *',
          },
        ],
      },
    });
    expect(callbacks.postApiResponse).toHaveBeenNthCalledWith(2, 1, {
      id: 857,
      data: { supported: true, rules: [] },
    });
  });

  it('lists and retracts server-memory permissions for the current project without a session', async () => {
    let observed = [
      {
        id: 'legacy:perm-1:0',
        projectID: 'project-1',
        permission: 'bash',
        pattern: 'opencode *',
        retractable: false,
      },
    ];
    let saved = [{ id: 'saved-1', projectID: 'project-1', action: 'bash', resource: 'opencode *' }];
    const serverRequest = vi.fn((method: string, path: string) => {
      if (method === 'GET' && path === '/project/current') {
        return Promise.resolve({ id: 'project-1', worktree: '/repo' });
      }
      if (method === 'GET' && path === '/api/permission/saved?projectID=project-1') {
        return Promise.resolve({ data: saved });
      }
      if (method === 'DELETE' && path === '/api/permission/saved/saved-1') {
        saved = [];
        return Promise.resolve(undefined);
      }
      return Promise.resolve(undefined);
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      forgetServerMemoryPermission: vi.fn(() => {
        observed = [];
      }),
      getServerMemoryPermissions: vi.fn(() => observed),
    });

    await proxy.handleRequest(
      makePayload(858, 'GET', '/varro/permission/server-memory?directory=%2Frepo')
    );
    await proxy.handleRequest(
      makePayload(859, 'DELETE', '/varro/permission/server-memory?directory=%2Frepo', {
        id: 'saved-1',
      })
    );

    expect(callbacks.postApiResponse).toHaveBeenNthCalledWith(1, 1, {
      id: 858,
      data: {
        supported: true,
        rules: [
          {
            id: 'saved-1',
            projectID: 'project-1',
            permission: 'bash',
            pattern: 'opencode *',
          },
        ],
      },
    });
    expect(callbacks.postApiResponse).toHaveBeenNthCalledWith(2, 1, {
      id: 859,
      data: { supported: true, rules: [] },
    });
  });

  describe('saved-permission editing', () => {
    type SavedPermissionApiFixture = { paths: Record<string, unknown> };
    function fixture(overrides: Partial<RestProxyCallbacks> = {}) {
      const state = {
        pending: true,
        saved: [
          { id: 'saved-1', projectID: 'project-1', action: 'shell', resource: 'git status *' },
        ],
        spec: {
          paths: {
            '/api/permission/saved/{id}': {
              patch: {
                requestBody: {
                  content: {
                    'application/json': {
                      schema: {
                        properties: { action: { type: 'string' }, resource: { type: 'string' } },
                      },
                    },
                  },
                },
              },
            },
          },
        } as SavedPermissionApiFixture,
        failure: '',
      };
      const request = vi.fn<RestProxyCallbacks['server']['request']>(async (method, path, body) => {
        if (method === 'GET' && path === '/permission')
          return state.pending
            ? [
                {
                  id: 'perm-1',
                  sessionID: 'session-1',
                  permission: 'bash',
                  always: ['git status *'],
                },
              ]
            : [];
        if (method === 'POST' && path === '/permission/perm-1/reply') {
          state.pending = false;
          return true;
        }
        if (path === '/session/session-1')
          return { id: 'session-1', projectID: 'project-1', directory: '/repo' };
        if (path === '/project/current') return { id: 'project-1' };
        if (path === '/openapi.json') return state.spec;
        if (method === 'GET' && path === '/api/permission/saved?projectID=project-1')
          return { data: state.saved };
        if (method === 'PATCH' && path === '/api/permission/saved/saved-1') {
          if (state.failure) throw new Error(state.failure);
          const input = body as { action: string; resource: string };
          state.saved[0] = { ...state.saved[0]!, ...input };
          return { data: state.saved[0] };
        }
        if (method === 'DELETE' && path === '/api/permission/saved/saved-1') {
          state.saved = state.saved.filter((rule) => rule.id !== 'saved-1');
          return true;
        }
        throw new Error(`Unexpected ${method} ${path}`);
      });
      const result = createProxy({
        server: callbackPart('server', { apiVersion: 2, request }),
        updatePermissionRulesForSession: vi.fn().mockResolvedValue([]),
        ...overrides,
      });
      void result.callbacks.rememberServerMemoryPermissions([
        {
          id: 'legacy:perm-1:0',
          projectID: 'project-1',
          permission: 'bash',
          pattern: 'git status *',
          retractable: false,
        },
      ]);
      return { ...result, state, request };
    }

    it('keeps approved native rules editable and retractable after host recreation without opening settings first', async () => {
      let stored: unknown;
      const persistence = testFixture<Persistence>({
        get: () => structuredClone(stored),
        set: (_key: string, value: unknown) => {
          stored = structuredClone(value);
        },
        remove: vi.fn(),
      });
      let store = new ServerMemoryPermissionStore(persistence);
      const observers = {
        rememberServerMemoryPermissions: (rules: readonly OpenCodeServerMemoryPermission[]) =>
          store.remember('server', rules),
        forgetServerMemoryPermission: (rule: OpenCodeServerMemoryPermission) =>
          store.forget('server', rule),
        getServerMemoryPermissions: (projectID: string) => store.get('server', projectID),
      };
      const { proxy, callbacks, state, request } = fixture(observers);
      store = new ServerMemoryPermissionStore(persistence);
      expect(store.get('server', 'project-1')).toEqual([]);
      state.saved.push({
        id: 'internal-1',
        projectID: 'project-1',
        action: 'shell',
        resource: 'internal *',
      });
      await proxy.handleRequest(
        makePayload(870, 'POST', '/permission/perm-1/reply', { reply: 'always' })
      );
      expectLastApiResponse(callbacks, { id: 870, data: true });
      store = new ServerMemoryPermissionStore(persistence);
      expect(store.get('server', 'project-1')).toEqual([
        expect.objectContaining({ id: 'saved-1' }),
      ]);
      // A request remains pending while the saved layer is managed.
      state.pending = true;
      state.saved[0]!.resource = 'git status --short';
      const reloaded = createProxy({ server: callbacks.server, ...observers });
      const path = '/varro/permission/server-memory?directory=%2Frepo';
      await reloaded.proxy.handleRequest(makePayload(871, 'GET', path));
      const untrackedRules = [
        { id: 'internal-1', projectID: 'project-1', permission: 'bash', pattern: 'internal *' },
      ];
      expect(reloaded.callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 871,
        data: {
          supported: true,
          untrackedRules,
          rules: [
            expect.objectContaining({
              id: 'saved-1',
              pattern: 'git status --short',
              editable: true,
            }),
          ],
        },
      });
      await reloaded.proxy.handleRequest(
        makePayload(872, 'PATCH', path, { id: 'saved-1', permission: 'read', pattern: 'README.md' })
      );
      expect(reloaded.callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 872,
        data: {
          supported: true,
          untrackedRules,
          rules: [
            expect.objectContaining({
              id: 'saved-1',
              permission: 'read',
              pattern: 'README.md',
              editable: true,
            }),
          ],
        },
      });
      await reloaded.proxy.handleRequest(makePayload(873, 'DELETE', path, { id: 'saved-1' }));
      expect(reloaded.callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 873,
        data: { supported: true, rules: [], untrackedRules },
      });
      expect(new ServerMemoryPermissionStore(persistence).get('server', 'project-1')).toEqual([]);
      expect(state.pending).toBe(true);
      expect(request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(1);
      expect(state.saved.map((rule) => rule.id)).toEqual(['internal-1']);
    });

    it('shows a replacement as untracked without adopting its removed predecessor scope', async () => {
      const { proxy, callbacks, state } = fixture();
      const path = '/varro/permission/server-memory?directory=%2Frepo';
      await proxy.handleRequest(makePayload(870, 'GET', path));
      state.saved[0]!.id = 'internal-replacement';
      await proxy.handleRequest(makePayload(871, 'GET', path));
      expectLastApiResponse(callbacks, {
        id: 871,
        data: {
          supported: true,
          rules: [],
          untrackedRules: [
            {
              id: 'internal-replacement',
              projectID: 'project-1',
              permission: 'bash',
              pattern: 'git status *',
            },
          ],
        },
      });
      expect(callbacks.getServerMemoryPermissions('project-1')).toEqual([]);
    });

    it.each([undefined, 'session-1'])(
      'edits only the saved layer and retains visibility: session=%s',
      async (sessionId) => {
        const { proxy, callbacks, request } = fixture();
        await proxy.handleRequest(
          makePayload(860, 'PATCH', '/varro/permission/server-memory?directory=%2Frepo', {
            sessionId,
            id: 'saved-1',
            permission: 'bash',
            pattern: 'git diff *',
          })
        );
        expect(request).toHaveBeenCalledWith(
          'PATCH',
          '/api/permission/saved/saved-1',
          {
            action: 'shell',
            resource: 'git diff *',
          },
          expect.objectContaining({ directory: '/repo' })
        );
        expectLastApiResponse(callbacks, {
          id: 860,
          data: {
            supported: true,
            rules: [
              {
                id: 'saved-1',
                projectID: 'project-1',
                permission: 'bash',
                pattern: 'git diff *',
                editable: true,
              },
            ],
          },
        });
        expect(callbacks.getServerMemoryPermissions('project-1')).toEqual([
          expect.objectContaining({ id: 'saved-1', permission: 'bash', pattern: 'git diff *' }),
        ]);
        expect(callbacks.updatePermissionRulesForSession).not.toHaveBeenCalled();
        expect(request.mock.calls.filter(([method]) => method === 'PATCH')).toHaveLength(1);
      }
    );

    it('tracks external edits by native ID and drops externally removed native rules', async () => {
      const { proxy, callbacks, state } = fixture();
      const path = '/varro/permission/server-memory?directory=%2Frepo';
      await proxy.handleRequest(makePayload(860, 'GET', path));
      state.saved[0]!.resource = 'git diff *';
      await proxy.handleRequest(makePayload(861, 'GET', path));
      expectLastApiResponse(callbacks, {
        id: 861,
        data: {
          supported: true,
          rules: [expect.objectContaining({ id: 'saved-1', pattern: 'git diff *' })],
        },
      });
      state.saved = [];
      await proxy.handleRequest(makePayload(862, 'GET', path));
      expectLastApiResponse(callbacks, { id: 862, data: { supported: true, rules: [] } });
      expect(callbacks.getServerMemoryPermissions('project-1')).toEqual([]);
    });

    it('lists and revokes an untracked native approval without adopting it or changing other layers', async () => {
      const { proxy, callbacks, state, request } = fixture({
        getServerMemoryPermissions: vi.fn(() => []),
      });
      const path = '/varro/permission/server-memory?directory=%2Frepo';
      await proxy.handleRequest(makePayload(880, 'GET', path));
      expectLastApiResponse(callbacks, {
        id: 880,
        data: {
          supported: true,
          rules: [],
          untrackedRules: [
            { id: 'saved-1', projectID: 'project-1', permission: 'bash', pattern: 'git status *' },
          ],
        },
      });
      expect(callbacks.rememberServerMemoryPermissions).toHaveBeenCalledWith([]);
      await proxy.handleRequest(makePayload(881, 'DELETE', path, { id: 'saved-1' }));
      expectLastApiResponse(callbacks, { id: 881, data: { supported: true, rules: [] } });
      expect(request).toHaveBeenCalledWith(
        'DELETE',
        '/api/permission/saved/saved-1',
        undefined,
        expect.objectContaining({ directory: '/repo' })
      );
      expect(state.saved).toEqual([]);
      expect(state.pending).toBe(true);
      expect(callbacks.updatePermissionRulesForSession).not.toHaveBeenCalled();
      expect(request.mock.calls.some(([method]) => method === 'POST' || method === 'PATCH')).toBe(
        false
      );
    });

    it.each(['address change', 'failed capture'] as const)(
      'keeps durable approvals visible as untracked after %s and host recreation',
      async (scenario) => {
        let stored: unknown;
        const persistence = testFixture<Persistence>({
          get: () => structuredClone(stored),
          set: (_key: string, value: unknown) => {
            stored = structuredClone(value);
          },
          remove: vi.fn(),
        });
        let store = new ServerMemoryPermissionStore(persistence);
        let identity = 'server-a';
        const { proxy, callbacks, request } = fixture({
          rememberServerMemoryPermissions: (rules) => store.remember(identity, rules),
          forgetServerMemoryPermission: (rule) => store.forget(identity, rule),
          getServerMemoryPermissions: (projectID) => store.get(identity, projectID),
        });
        const original = request.getMockImplementation()!;
        if (scenario === 'failed capture')
          request.mockImplementation(async (method, path, body) => {
            if (path.startsWith('/api/permission/saved?')) throw new Error('capture failed');
            return original(method, path, body);
          });
        await proxy.handleRequest(
          makePayload(882, 'POST', '/permission/perm-1/reply', { reply: 'always' })
        );
        expectLastApiResponse(callbacks, { id: 882, data: true });
        request.mockImplementation(original);
        if (scenario === 'address change') identity = 'server-b';
        store = new ServerMemoryPermissionStore(persistence);
        await proxy.handleRequest(
          makePayload(883, 'GET', '/varro/permission/server-memory?directory=%2Frepo')
        );
        expectLastApiResponse(callbacks, {
          id: 883,
          data: {
            supported: true,
            rules: [],
            untrackedRules: [
              {
                id: 'saved-1',
                projectID: 'project-1',
                permission: 'bash',
                pattern: 'git status *',
              },
            ],
          },
        });
        expect(store.get(identity, 'project-1')).toEqual([]);
      }
    );

    it.each(['PATCH', 'DELETE'] as const)(
      'blocks %s on a stale cached snapshot',
      async (method) => {
        const { proxy, callbacks, request } = fixture();
        const path = '/varro/permission/server-memory?directory=%2Frepo';
        await proxy.handleRequest(makePayload(884, 'GET', path));
        const original = request.getMockImplementation()!;
        request.mockImplementation(async (verb, route, body) => {
          if (route.startsWith('/api/permission/saved?')) throw new Error('401 Unauthorized');
          return original(verb, route, body);
        });
        await proxy.handleRequest(makePayload(885, 'GET', path));
        expectLastApiResponse(callbacks, {
          id: 885,
          data: {
            supported: true,
            rules: [expect.objectContaining({ id: 'saved-1' })],
            stale: '401 Unauthorized',
          },
        });
        await proxy.handleRequest(
          makePayload(886, method, path, { id: 'saved-1', permission: 'bash', pattern: '*' })
        );
        expectLastApiResponse(callbacks, {
          id: 886,
          error: 'Could not refresh saved permissions. Retry before changing approvals.',
        });
        expect(request.mock.calls.some(([verb]) => verb === 'PATCH' || verb === 'DELETE')).toBe(
          false
        );
      }
    );

    it.each(['no-op', 'delete failure', 'verification failure'] as const)(
      'does not falsely confirm removal after %s',
      async (failure) => {
        const { proxy, callbacks, request } = fixture();
        const path = '/varro/permission/server-memory?directory=%2Frepo';
        await proxy.handleRequest(makePayload(887, 'GET', path));
        const original = request.getMockImplementation()!;
        let deleted = false;
        request.mockImplementation(async (method, route, body) => {
          if (method === 'DELETE') {
            if (failure === 'delete failure') throw new Error('delete failed');
            deleted = true;
            if (failure === 'no-op') return true;
          }
          if (
            deleted &&
            failure === 'verification failure' &&
            route.startsWith('/api/permission/saved?')
          )
            throw new Error('verification failed');
          return original(method, route, body);
        });
        await proxy.handleRequest(makePayload(888, 'DELETE', path, { id: 'saved-1' }));
        expectLastApiResponse(callbacks, {
          id: 888,
          error:
            failure === 'no-op'
              ? 'OpenCode still reports this saved approval. Refresh before retrying.'
              : failure === 'delete failure'
                ? 'delete failed'
                : 'Removal was sent, but could not be verified. Refresh saved approvals to check.',
        });
        expect(callbacks.getServerMemoryPermissions('project-1')).toEqual([
          expect.objectContaining({ id: 'saved-1' }),
        ]);
      }
    );

    it('rejects removal outside the current project even if the server returns a foreign saved ID', async () => {
      const { proxy, callbacks, state, request } = fixture();
      state.saved.push({ id: 'foreign', projectID: 'project-2', action: 'shell', resource: '*' });
      await proxy.handleRequest(
        makePayload(889, 'DELETE', '/varro/permission/server-memory?directory=%2Frepo', {
          id: 'foreign',
        })
      );
      expectLastApiResponse(callbacks, {
        id: 889,
        error: 'Saved permission not found for this project',
      });
      expect(request.mock.calls.some(([method]) => method === 'DELETE')).toBe(false);
    });

    it('does not treat malformed native records as proof that a deleted approval disappeared', async () => {
      const { proxy, callbacks, request } = fixture();
      const path = '/varro/permission/server-memory?directory=%2Frepo';
      await proxy.handleRequest(makePayload(891, 'GET', path));
      const original = request.getMockImplementation()!;
      let deleted = false;
      request.mockImplementation(async (method, route, body) => {
        if (method === 'DELETE') {
          deleted = true;
          return true;
        }
        if (deleted && route.startsWith('/api/permission/saved?'))
          return { data: [{ id: 'saved-1', projectID: 'project-1' }] };
        return original(method, route, body);
      });
      await proxy.handleRequest(makePayload(892, 'DELETE', path, { id: 'saved-1' }));
      expectLastApiResponse(callbacks, {
        id: 892,
        error: 'Removal was sent, but could not be verified. Refresh saved approvals to check.',
      });
      expect(callbacks.getServerMemoryPermissions('project-1')).toEqual([
        expect.objectContaining({ id: 'saved-1' }),
      ]);
    });

    it('rejects removal when the authenticated server changes during its fresh snapshot', async () => {
      const { proxy, callbacks, request } = fixture();
      const original = request.getMockImplementation()!;
      request.mockImplementation(async (method, route, body) => {
        const result = await original(method, route, body);
        if (route.startsWith('/api/permission/saved?'))
          Object.assign(callbacks.server, { url: 'http://other-server' });
        return result;
      });
      await proxy.handleRequest(
        makePayload(890, 'DELETE', '/varro/permission/server-memory?directory=%2Frepo', {
          id: 'saved-1',
        })
      );
      expectLastApiResponse(callbacks, {
        id: 890,
        error: 'OpenCode server changed. Refresh saved approvals before retrying.',
      });
      expect(request.mock.calls.some(([method]) => method === 'DELETE')).toBe(false);
    });

    it('keeps list/remove support but rejects edits when PATCH is absent', async () => {
      const { proxy, callbacks, state, request } = fixture();
      state.spec = { paths: {} };
      await proxy.handleRequest(
        makePayload(860, 'PATCH', '/varro/permission/server-memory?directory=%2Frepo', {
          id: 'saved-1',
          permission: 'bash',
          pattern: 'git diff *',
        })
      );
      expectLastApiResponse(callbacks, {
        id: 860,
        error: 'Saved-permission editing is unavailable on this OpenCode server',
      });
      expect(request.mock.calls.some(([method]) => method === 'PATCH')).toBe(false);
    });

    it('does not reuse a cached editable flag when the current saved snapshot is unavailable', async () => {
      const { proxy, callbacks, request } = fixture();
      const path = '/varro/permission/server-memory?directory=%2Frepo';
      await proxy.handleRequest(makePayload(860, 'GET', path));
      const original = request.getMockImplementation()!;
      request.mockImplementation(async (method, route, body) => {
        if (route === '/api/permission/saved?projectID=project-1')
          throw new Error('network failed');
        return original(method, route, body);
      });
      await proxy.handleRequest(
        makePayload(861, 'PATCH', path, { id: 'saved-1', permission: 'bash', pattern: '*' })
      );
      expectLastApiResponse(callbacks, {
        id: 861,
        error: 'Could not refresh saved permissions. Retry before changing approvals.',
      });
      expect(request.mock.calls.some(([method]) => method === 'PATCH')).toBe(false);
    });

    it.each(['internal-1', 'other-project', 'legacy:perm-1:0'])(
      'rejects edits to unmanaged or legacy rule %s',
      async (id) => {
        const { proxy, callbacks, state, request } = fixture();
        state.saved.push(
          { id: 'internal-1', projectID: 'project-1', action: 'shell', resource: 'internal *' },
          { id: 'other-project', projectID: 'project-2', action: 'shell', resource: 'git status *' }
        );
        await proxy.handleRequest(
          makePayload(860, 'PATCH', '/varro/permission/server-memory?directory=%2Frepo', {
            id,
            permission: 'bash',
            pattern: '*',
          })
        );
        expectLastApiResponse(callbacks, { id: 860, error: expect.any(String) });
        expect(request.mock.calls.some(([method]) => method === 'PATCH')).toBe(false);
      }
    );

    it.each([
      '409 duplicate saved allowance',
      '404 Saved permission not found',
      '401 Unauthorized',
      'network failed',
    ])('preserves the old scope after a failed edit: %s', async (failure) => {
      const { proxy, callbacks, state } = fixture();
      state.failure = failure;
      await proxy.handleRequest(
        makePayload(860, 'PATCH', '/varro/permission/server-memory?directory=%2Frepo', {
          id: 'saved-1',
          permission: 'bash',
          pattern: 'git diff *',
        })
      );
      expectLastApiResponse(callbacks, { id: 860, error: failure });
      expect(callbacks.getServerMemoryPermissions('project-1')).toEqual([
        expect.objectContaining({ permission: 'bash', pattern: 'git status *' }),
      ]);
    });

    it.each([
      { permission: '', pattern: '*' },
      { permission: 'bash', pattern: '   ' },
      { permission: 'x'.repeat(201), pattern: '*' },
    ])('rejects invalid saved-rule input: %j', async (rule) => {
      const { proxy, callbacks, request } = fixture();
      await proxy.handleRequest(
        makePayload(860, 'PATCH', '/varro/permission/server-memory?directory=%2Frepo', {
          id: 'saved-1',
          ...rule,
        })
      );
      expectLastApiResponse(callbacks, {
        id: 860,
        error: 'Every saved rule needs a permission name and pattern',
      });
      expect(request).not.toHaveBeenCalled();
    });
  });

  it('rejects project permission persistence without a matching pending request', async () => {
    const serverRequest = vi.fn((method: string, path: string) =>
      Promise.resolve(method === 'GET' && path === '/permission' ? [] : undefined)
    );
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(
      makePayload(853, 'POST', '/varro/permission/project-allow', {
        sessionId: 'session-1',
        permissionId: 'perm-missing',
      })
    );

    expect(serverRequest).not.toHaveBeenCalledWith('PATCH', '/config', expect.anything());
    expectApiResponse(callbacks, { id: 853, error: '404 permission request not found' });
  });

  it('correlates preconfigured permission mode persistence without requesting another rule patch', async () => {
    const updatePermissionMode = vi.fn(() => Promise.resolve(undefined));
    const { proxy, callbacks } = createProxy({ updatePermissionMode });

    await proxy.handleRequest(
      makePayload(851, 'POST', '/varro/session/session-1/permission-mode', {
        mode: 'full',
        preconfigured: true,
      })
    );

    expect(updatePermissionMode).toHaveBeenCalledWith('session-1', 'full', '/repo', true);
    expectApiResponse(callbacks, { id: 851, data: undefined });
  });

  it('does not judge a permission whose owning session belongs to another workspace', async () => {
    const serverRequest = vi.fn((method: string, path: string) => {
      if (method === 'GET' && path === '/session/session-foreign?directory=%2Frepo') {
        return Promise.resolve({ id: 'session-foreign', directory: '/other' });
      }
      return Promise.resolve(undefined);
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest({
      ...makePayload(83, 'POST', '/varro/permission/judge', {
        permission: { id: 'perm-foreign', type: 'edit', sessionID: 'session-foreign' },
      }),
      permissionAutomationLease: 0,
    });

    expect(callbacks.autoApproveJudge.judge).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 83, error: '404 Session not found' });
  });

  it('resolves the auto-approve judge model', async () => {
    const model = { providerID: 'openai', modelID: 'gpt-5.6', variant: 'low' };
    const { proxy, callbacks } = createProxy({
      autoApproveJudge: {
        judge: vi.fn(() => Promise.resolve({ decision: 'ask' as const })),
        resolveModel: vi.fn(() => Promise.resolve(model)),
      },
    });

    await proxy.handleRequest(
      makePayload(
        82,
        'GET',
        '/varro/permission/judge/model?providerID=openai&modelID=gpt-4.1&variant=low'
      )
    );

    expect(callbacks.autoApproveJudge.resolveModel).toHaveBeenCalledWith(
      {
        providerID: 'openai',
        modelID: 'gpt-4.1',
        variant: 'low',
      },
      '/repo'
    );
    expectApiResponse(callbacks, { id: 82, data: model });
  });
});
