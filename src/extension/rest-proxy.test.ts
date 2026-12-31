/* oxlint-disable anti-slop/no-unknown-parameters -- These proxy tests deliberately exercise malformed HTTP payloads and partial VS Code and service boundaries. */
import {
  deferred,
  settle,
  withSignal,
  createCallbacks,
  serverWith,
  callbackPart,
  createProxy,
  expectApiResponse,
  makePayload,
} from './rest-proxy.test-support';
import { describe, expect, it, vi } from 'vitest';
import {
  getOpenCodeDirectoryHeaders,
  resolveOpenCodeProjectConfigPaths,
  scopeOpenCodeRequest,
} from './rest-proxy';
import { OpenCodeV2Adapter } from './opencode/v2/adapter';
import type { UnknownRecord } from '../shared/type-utils';

describe('Stop across sidebar and editor', () => {
  it('checks the original send again after V2 server preflight, before native admission', async () => {
    const entered = deferred<void>();
    const proceed = deferred<void>();
    const calls: string[] = [];
    const adapter = new OpenCodeV2Adapter(async (method, path) => {
      if (method === 'POST') calls.push(path);
      return { data: { id: 'ses_current' } };
    });
    const server = callbackPart('server', {
      apiVersion: 2,
      request: async (method, path, body, options) => {
        if (path.includes('/prompt_async')) {
          entered.resolve();
          await proceed.promise;
        }
        return adapter.request(method, path, body, options);
      },
    });
    const sidebar = createProxy({ server });
    const editor = createProxy({ server, promptAdmissions: sidebar.proxy.promptAdmissions });
    try {
      const send = sidebar.proxy.handleRequest(
        makePayload(1, 'POST', '/session/ses_current/prompt_async', { messageID: 'msg_before' })
      );
      await entered.promise;
      await editor.proxy.handleRequest(makePayload(2, 'POST', '/session/ses_current/abort'));
      proceed.resolve();
      await send;
      expectApiResponse(sidebar.callbacks, { id: 1, error: 'Stopped before sending.' });
      expect(calls).toEqual(['/api/session/ses_current/interrupt?resume=false']);
    } finally {
      proceed.resolve();
      sidebar.proxy.dispose();
      editor.proxy.dispose();
    }
  });

  it('leaves prior sends valid when Stop fails workspace authorization', async () => {
    const server = callbackPart('server', { request: vi.fn(async () => true) });
    const sidebar = createProxy({ server });
    const editor = createProxy({
      server,
      promptAdmissions: sidebar.proxy.promptAdmissions,
      contextProvider: callbackPart('contextProvider', {
        getOpenWorkspaceRoot: vi.fn((directory) => (directory === '/repo' ? directory : null)),
      }),
    });
    try {
      sidebar.proxy.trackPrompt('msg_before', true);
      await editor.proxy.handleRequest(
        makePayload(1, 'POST', '/session/ses_current/abort?directory=%2Foutside')
      );
      expect(server.request).not.toHaveBeenCalled();
      await sidebar.proxy.handleRequest(
        makePayload(2, 'POST', '/session/ses_current/prompt_async', { messageID: 'msg_before' })
      );
      expect(server.request).toHaveBeenCalledOnce();
      expectApiResponse(sidebar.callbacks, { id: 2, data: true });
    } finally {
      sidebar.proxy.dispose();
      editor.proxy.dispose();
    }
  });

  it('releases a cancelled Stop waiting on a hung admission without a late interrupt', async () => {
    const gate = deferred<void>();
    const request = vi.fn(async (_method: string, path: string) => {
      if (path.endsWith('/prompt_async')) await gate.promise;
      return true;
    });
    const { proxy, callbacks } = createProxy({ server: callbackPart('server', { request }) });
    try {
      const send = proxy.handleRequest(makePayload(1, 'POST', '/session/ses_current/prompt_async'));
      await settle(() => expect(request).toHaveBeenCalledOnce());
      const stop = proxy.handleRequest({
        ...makePayload(2, 'POST', '/session/ses_current/abort'),
        cancelKey: 'stop-key',
      });
      await new Promise((resolve) => setImmediate(resolve));
      proxy.cancelRequest({ id: 2, cancelKey: 'stop-key' });
      await stop;
      expectApiResponse(callbacks, { id: 2, error: 'API call aborted' });
      gate.resolve();
      await send;
      await proxy.handleRequest(makePayload(3, 'POST', '/session/ses_current/prompt_async'));
      expect(request.mock.calls.map(([, path]) => path)).toEqual([
        '/session/ses_current/prompt_async',
        '/session/ses_current/prompt_async',
      ]);
    } finally {
      gate.resolve();
      proxy.dispose();
    }
  });
  it.for(['original', 'renewed'] as const)(
    'rejects a delayed webview prompt with its %s ID after Stop in another view',
    async (mode) => {
      const request = vi.fn(async () => true);
      const server = callbackPart('server', { request });
      const sidebar = createProxy({ server });
      const editor = createProxy({ server, promptAdmissions: sidebar.proxy.promptAdmissions });
      try {
        sidebar.proxy.trackPrompt('msg_1', true);
        await editor.proxy.handleRequest(makePayload(1, 'POST', '/session/ses_current/abort'));
        if (mode === 'renewed') {
          sidebar.proxy.trackPrompt('msg_2', true, 'msg_1');
          sidebar.proxy.trackPrompt('msg_1', false);
        }
        await sidebar.proxy.handleRequest(
          makePayload(2, 'POST', '/session/ses_current/prompt_async', {
            messageID: mode === 'renewed' ? 'msg_2' : 'msg_1',
          })
        );
        expectApiResponse(sidebar.callbacks, { id: 2, error: 'Stopped before sending.' });
        expect(request).toHaveBeenCalledOnce();
        expect(sidebar.callbacks.sessionState.markSessionBusy).not.toHaveBeenCalled();
      } finally {
        editor.proxy.dispose();
        sidebar.proxy.dispose();
      }
    }
  );
  it('orders an immediate later send after the other view interrupts an in-flight admission', async () => {
    const admission = deferred<void>();
    const interrupt = deferred<void>();
    const calls: string[] = [];
    const request = vi.fn(async (_method: string, path: string) => {
      if (path.includes('/prompt_async')) {
        calls.push('send');
        await admission.promise;
      }
      if (path.includes('/abort')) {
        calls.push('stop');
        await interrupt.promise;
      }
      return true;
    });
    const server = callbackPart('server', { request });
    const sidebar = createProxy({ server });
    const editor = createProxy({ server, promptAdmissions: sidebar.proxy.promptAdmissions });
    const send = (id: number) =>
      sidebar.proxy.handleRequest(
        makePayload(id, 'POST', '/session/ses_current/prompt_async', {
          messageID: `msg_${id}`,
          parts: [],
        })
      );
    try {
      const p = send(1);
      await settle(() => expect(calls).toEqual(['send']));
      const stop = editor.proxy.handleRequest(makePayload(2, 'POST', '/session/ses_current/abort'));
      const r = send(3);
      await new Promise((resolve) => setImmediate(resolve));
      expect(calls).toEqual(['send']);
      admission.resolve();
      await settle(() => expect(calls).toEqual(['send', 'stop']));
      interrupt.resolve();
      await Promise.all([p, stop, r]);
      expect(calls).toEqual(['send', 'stop', 'send']);
    } finally {
      admission.resolve();
      interrupt.resolve();
      sidebar.proxy.dispose();
      editor.proxy.dispose();
    }
  });
});

describe('client-hosted MCP routing', () => {
  it('prepares the verified session without forwarding a configured MCP operation', async () => {
    const status = { status: 'connected' as const, editorBridge: true };
    const request = vi.fn(async () => ({ docs: { status: 'connected' } }));
    const editorMcp = {
      inventory: vi.fn((_directory: string, servers: UnknownRecord) => {
        servers.vscode = status;
      }),
      prepare: vi.fn(async () => {}),
    };
    const { proxy, callbacks } = createProxy({
      editorMcp,
      server: callbackPart('server', { apiVersion: 2, request }),
    });
    try {
      await proxy.handleRequest(makePayload(1, 'GET', '/mcp'));
      expectApiResponse(callbacks, {
        id: 1,
        data: { docs: { status: 'connected' }, vscode: status },
      });
      await proxy.handleRequest(makePayload(2, 'POST', '/session/ses_current/editor-mcp'));
      expect(editorMcp.prepare).toHaveBeenCalledWith('/repo', 'ses_current');
      expectApiResponse(callbacks, { id: 2, data: true });
      expect(request).toHaveBeenCalledOnce();
    } finally {
      proxy.dispose();
    }
  });
});

describe('native-form proxy boundary', () => {
  it('loads pending session questions when OpenCode also has a global MCP form', async () => {
    const fields = [{ key: 'enabled', type: 'boolean' }];
    const wire = vi.fn(async (method: string, path: string) => {
      if (method === 'GET' && new URL(path, 'http://localhost').pathname === '/api/form') {
        return {
          data: [
            { id: 'frm_global', sessionID: 'global', title: 'MCP input', fields },
            { id: 'frm_child', sessionID: 'ses_child', title: 'Session input', fields },
          ],
        };
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const adapter = new OpenCodeV2Adapter(wire);
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2, request: adapter.request.bind(adapter) }),
      sessionState: callbackPart('sessionState', {
        getSessionWorkspaceMatch: vi.fn((id: string) => (id === 'ses_child' ? true : undefined)),
      }),
    });

    await proxy.handleRequest(makePayload(3, 'GET', '/question'));

    expectApiResponse(callbacks, {
      id: 3,
      data: [expect.objectContaining({ id: 'frm_child', sessionID: 'ses_child' })],
    });
    expect(callbacks.sessionState.reconcilePendingAttention).toHaveBeenCalledWith(
      'question',
      [expect.objectContaining({ id: 'frm_child', sessionID: 'ses_child' })],
      expect.anything(),
      new Set()
    );
    expect(wire).toHaveBeenCalledTimes(1);
    proxy.dispose();
  });

  it('does not forward a native reply to a V1 server', async () => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(
      makePayload(1, 'POST', '/question/frm_one/reply', {
        kind: 'native-form',
        sessionID: 'ses_child',
        answer: { enabled: false },
      })
    );
    expectApiResponse(callbacks, { id: 1, error: 'Native forms require OpenCode V2' });
    expect(callbacks.server.request).not.toHaveBeenCalled();
    proxy.dispose();
  });
  it('checks the owning session before forwarding a native reply', async () => {
    const request = vi.fn(async () => true);
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2, request }),
    });
    const body = {
      kind: 'native-form',
      sessionID: 'ses_child',
      answer: { enabled: false, count: 0 },
    };
    await proxy.handleRequest(makePayload(2, 'POST', '/question/frm_one/reply', body));
    expect(callbacks.sessionState.isSessionInWorkspace).toHaveBeenCalledWith('ses_child', '/repo');
    expect(request).toHaveBeenCalledWith(
      'POST',
      '/question/frm_one/reply',
      body,
      expect.anything()
    );
    proxy.dispose();
  });
});
describe('side-question proxy boundary', () => {
  it('authorizes a narrow V2 action without prompt admission or lifecycle writes', async () => {
    const request = vi.fn().mockResolvedValue({ text: 'Because.' });
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2, request }),
    });
    await proxy.handleRequest(
      makePayload(1, 'POST', '/session/ses_side/side-question', { question: 'Why?' })
    );
    expect(request).toHaveBeenCalledWith(
      'POST',
      '/session/ses_side/side-question',
      { question: 'Why?' },
      expect.objectContaining({ signal: expect.any(AbortSignal), maxResponseBytes: 512 * 1024 })
    );
    expectApiResponse(callbacks, { id: 1, data: { text: 'Because.' } });
    expect(callbacks.sessionState.markSessionBusy).not.toHaveBeenCalled();
    expect(callbacks.confirmPromptAdmission).not.toHaveBeenCalled();
    expect(callbacks.cleanupExpiredRecycleBin).not.toHaveBeenCalled();
    proxy.dispose();
  });

  it('rejects V1 without forwarding or creating a helper session', async () => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(
      makePayload(2, 'POST', '/session/ses_side/side-question', { question: 'Why?' })
    );
    expectApiResponse(callbacks, { id: 2, error: 'Side questions require OpenCode V2' });
    expect(callbacks.server.request).not.toHaveBeenCalled();
    proxy.dispose();
  });

  it('rejects a foreign directory before generation', async () => {
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2 }),
      contextProvider: callbackPart('contextProvider', { getOpenWorkspaceRoot: vi.fn(() => null) }),
    });
    await proxy.handleRequest(
      makePayload(3, 'POST', '/session/ses_side/side-question?directory=%2Fforeign', {
        question: 'Why?',
      })
    );
    expectApiResponse(callbacks, {
      id: 3,
      error: 'Workspace directory is not an open workspace folder',
    });
    expect(callbacks.server.request).not.toHaveBeenCalledWith(
      'POST',
      expect.anything(),
      expect.anything(),
      expect.anything()
    );
    proxy.dispose();
  });
});
describe('child task proxy boundary', () => {
  it('does not dispatch after connection generation changes during native authorization', async () => {
    let generation = 1;
    const request = vi.fn(async () => {
      generation = 2;
      return { parentID: 'ses_parent', directory: '/repo', stopChild: true };
    });
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2, request }),
      getRequestGeneration: () => generation,
    });
    await proxy.handleRequest(makePayload(6, 'POST', '/session/ses_child/interrupt-child'));
    expect(request).toHaveBeenCalledTimes(1);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ id: 6, error: expect.stringContaining('Connection changed') })
    );
    proxy.dispose();
  });
  it.each(['interrupt-child', 'background-parent'])(
    'revalidates native scope before %s',
    async (action) => {
      const request = vi.fn(async (_method: string, path: string) =>
        path.includes('/child-task-controls')
          ? {
              parentID: 'ses_parent',
              directory: '/repo',
              stopChild: true,
              backgroundEligible: true,
            }
          : { interrupted: true }
      );
      const { proxy, callbacks } = createProxy({
        server: callbackPart('server', { apiVersion: 2, request }),
      });
      await proxy.handleRequest(makePayload(1, 'POST', `/session/ses_child/${action}`));
      expect(request.mock.calls.map(([method]) => method)).toEqual(['GET', 'POST']);
      expectApiResponse(callbacks, { id: 1, data: { interrupted: true } });
      expect(callbacks.confirmPromptAdmission).not.toHaveBeenCalled();
      proxy.dispose();
    }
  );
  it('rejects canonical directory drift even with stale cached workspace membership', async () => {
    const request = vi.fn().mockResolvedValue({ parentID: 'ses_parent', directory: '/foreign' });
    const base = createCallbacks();
    const { proxy, callbacks } = createProxy({
      server: { ...base.server, apiVersion: 2, request },
      contextProvider: {
        ...base.contextProvider,
        getOpenWorkspaceRoot: vi.fn((directory) => (directory === '/repo' ? directory : null)),
      },
    });
    await proxy.handleRequest(makePayload(2, 'POST', '/session/ses_child/interrupt-child'));
    expect(request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ id: 2, error: expect.any(String) })
    );
    proxy.dispose();
  });
  it('rejects a supplied tree before dispatch', async () => {
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2 }),
    });
    await proxy.handleRequest(
      makePayload(3, 'POST', '/session/ses_child/interrupt-child', { tree: ['ses_parent'] })
    );
    expect(callbacks.server.request).not.toHaveBeenCalled();
    proxy.dispose();
  });
  it('hides unsupported V1 actions and refuses mutation', async () => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(makePayload(4, 'GET', '/session/ses_child/child-task-controls'));
    expectApiResponse(callbacks, {
      id: 4,
      data: { parentID: null, stopChild: false, backgroundEligible: false },
    });
    await proxy.handleRequest(makePayload(5, 'POST', '/session/ses_child/interrupt-child'));
    expect(callbacks.server.request).not.toHaveBeenCalled();
    proxy.dispose();
  });
});
describe('scopeOpenCodeRequest', () => {
  it('returns URL string when path is valid', () => {
    const result = scopeOpenCodeRequest('http://127.0.0.1:4096', '/session');
    expect(result.url).toBe('http://127.0.0.1:4096/session');
  });

  it('appends directory query param when directory is provided and not a global path', () => {
    const result = scopeOpenCodeRequest('http://127.0.0.1:4096', '/session', '/workspace');
    expect(result.url).toContain('directory=%2Fworkspace');
    expect(result.directory).toBe('/workspace');
  });

  it('adds current API location directory query params for /api paths', () => {
    const result = scopeOpenCodeRequest('http://127.0.0.1:4096', '/api/event', '/repo');

    expect(result.url).toBe(
      'http://127.0.0.1:4096/api/event?directory=%2Frepo&location%5Bdirectory%5D=%2Frepo'
    );
    expect(result.directory).toBe('/repo');
  });

  it('normalizes Windows directory scoping for session requests', () => {
    const result = scopeOpenCodeRequest(
      'http://127.0.0.1:4096',
      '/session',
      'C:\\Users\\Andrew\\Projects\\Varro\\'
    );

    expect(result.url).toBe(
      'http://127.0.0.1:4096/session?directory=C%3A%5CUsers%5CAndrew%5CProjects%5CVarro'
    );
    expect(result.directory).toBe('C:\\Users\\Andrew\\Projects\\Varro');
  });

  it('preserves Windows drive and UNC roots', () => {
    expect(scopeOpenCodeRequest('http://127.0.0.1:4096', '/session', 'C:\\').directory).toBe(
      'C:\\'
    );
    expect(
      scopeOpenCodeRequest('http://127.0.0.1:4096', '/session', '\\\\server\\share\\').directory
    ).toBe('\\\\server\\share\\');
  });

  it('prefers an explicit directory query over the fallback workspace directory', () => {
    const result = scopeOpenCodeRequest(
      'http://127.0.0.1:4096',
      '/session?directory=C%3A%5CUsers%5CAndrew%5CProjects%5CVarro',
      'D:\\Other'
    );

    expect(result.url).toBe(
      'http://127.0.0.1:4096/session?directory=C%3A%5CUsers%5CAndrew%5CProjects%5CVarro'
    );
    expect(result.directory).toBe('C:\\Users\\Andrew\\Projects\\Varro');
  });

  it('normalizes an explicit Windows directory query for session deletes', () => {
    const result = scopeOpenCodeRequest(
      'http://127.0.0.1:4096',
      '/session/some-id?directory=C%3A%5CUsers%5CAndrew%5CProjects%5CVarro%5C'
    );

    expect(result.url).toBe(
      'http://127.0.0.1:4096/session/some-id?directory=C%3A%5CUsers%5CAndrew%5CProjects%5CVarro'
    );
    expect(result.directory).toBe('C:\\Users\\Andrew\\Projects\\Varro');
  });

  it('skips directory param for global paths', () => {
    const result = scopeOpenCodeRequest('http://127.0.0.1:4096', '/global/health', '/workspace');
    expect(result.url).toBe('http://127.0.0.1:4096/global/health');
  });

  it.each([
    ['does not start with /', 'session'],
    ['starts with //', '//evil'],
    ['resolves to another origin', 'http://evil.com/session'],
  ])('throws when the path %s', (_, path) => {
    expect(() => scopeOpenCodeRequest('http://127.0.0.1:4096', path)).toThrow(
      'Unsupported OpenCode API path'
    );
  });
});
describe('resolveOpenCodeProjectConfigPaths', () => {
  it.each(['/repo/packages/app', 'C:\\repo\\packages\\app'])(
    'loads v2 ancestor configs through the filesystem root, then .opencode configs: %s',
    (directory) => {
      const windows = directory.startsWith('C:');
      const path = (value: string) => (windows ? `C:${value.replaceAll('/', '\\')}` : value);
      const expected = [
        '/opencode.json',
        '/repo/opencode.json',
        '/repo/packages/app/opencode.jsonc',
        '/.opencode/opencode.json',
        '/repo/.opencode/opencode.json',
        '/repo/.opencode/opencode.jsonc',
        '/repo/packages/app/.opencode/opencode.json',
      ].map(path);
      const existing = new Set([...expected, path('/repo/.git')]);
      expect(resolveOpenCodeProjectConfigPaths(directory, (file) => existing.has(file), 2)).toEqual(
        expected
      );
    }
  );

  it('loads ancestors first, lets JSONC win, and stops at the worktree', () => {
    const existing = new Set([
      '/repo/.git',
      '/repo/opencode.json',
      '/repo/opencode.jsonc',
      '/repo/packages/app/opencode.jsonc',
      '/opencode.json',
    ]);

    expect(
      resolveOpenCodeProjectConfigPaths('/repo/packages/app', (path) => existing.has(path))
    ).toEqual(['/repo/opencode.json', '/repo/opencode.jsonc', '/repo/packages/app/opencode.jsonc']);
  });

  it('resolves Windows workspace paths independently of the host platform', () => {
    const existing = new Set([
      'C:\\repo\\.git',
      'C:\\repo\\opencode.json',
      'C:\\repo\\packages\\app\\opencode.jsonc',
    ]);

    expect(
      resolveOpenCodeProjectConfigPaths('C:\\repo\\packages\\app', (path) => existing.has(path))
    ).toEqual(['C:\\repo\\opencode.json', 'C:\\repo\\packages\\app\\opencode.jsonc']);
  });
});
describe('getOpenCodeDirectoryHeaders', () => {
  it('returns empty object when no directory provided', () => {
    expect(getOpenCodeDirectoryHeaders()).toEqual({});
    expect(getOpenCodeDirectoryHeaders(undefined)).toEqual({});
  });

  it('returns an encoded directory header', () => {
    expect(getOpenCodeDirectoryHeaders('/some/path')).toEqual({
      'x-opencode-directory': '%2Fsome%2Fpath',
    });
  });

  it('encodes Windows directories without changing separators or casing', () => {
    expect(getOpenCodeDirectoryHeaders('C:\\Users\\Andrew\\Projects\\Varro')).toEqual({
      'x-opencode-directory': 'C%3A%5CUsers%5CAndrew%5CProjects%5CVarro',
    });
  });

  it.each(['/workspace/日本語/🚀', '/workspace/project\nname', '/workspace/%2Fproject'])(
    'round trips %j through Fetch headers and server URI decoding',
    (directory) => {
      const request = new Request('http://localhost/path', {
        headers: getOpenCodeDirectoryHeaders(directory),
      });
      expect(decodeURIComponent(request.headers.get('x-opencode-directory')!)).toBe(directory);
    }
  );
});
describe('RestProxy handleRequest', () => {
  it('aborts only the request matching an opaque cancellation key', async () => {
    let requestSignal: AbortSignal | undefined;
    const serverRequest = vi.fn(
      (_method: string, _path: string, _body: unknown, options?: { signal?: AbortSignal }) =>
        new Promise<unknown>((_resolve, reject) => {
          requestSignal = options?.signal;
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
            once: true,
          });
        })
    );
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    const operation = proxy.handleRequest({
      id: 41,
      cancelKey: 'request-token-1',
      method: 'GET',
      path: '/session',
    });
    await settle(() => expect(requestSignal).toBeDefined());

    proxy.cancelRequest({ id: 42, cancelKey: 'request-token-1' });
    expect(requestSignal?.aborted).toBe(false);
    proxy.cancelRequest({ id: 41, cancelKey: 'request-token-1' });
    await operation;

    expect(requestSignal?.aborted).toBe(true);
    expectApiResponse(callbacks, { id: 41, error: 'API call aborted' });
  });

  it('aborts only requests owned by earlier webview generations', async () => {
    const signals = new Map<string, AbortSignal>();
    const serverRequest = vi.fn(
      (_method: string, path: string, _body: unknown, options?: { signal?: AbortSignal }) =>
        new Promise<unknown>((_resolve, reject) => {
          if (options?.signal) signals.set(path, options.signal);
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
            once: true,
          });
        })
    );
    let generation = 1;
    const { proxy } = createProxy({
      server: serverWith(serverRequest),
      getRequestGeneration: () => generation,
    });

    const oldRequest = proxy.handleRequest({
      id: 41,
      cancelKey: 'old-request',
      method: 'GET',
      path: '/session/old',
    });
    generation = 2;
    const currentRequest = proxy.handleRequest({
      id: 42,
      cancelKey: 'current-request',
      method: 'GET',
      path: '/session/current',
    });
    await settle(() => expect(signals.size).toBe(2));

    proxy.cancelRequestsBeforeGeneration(2);

    expect(signals.get('/session/old')?.aborted).toBe(true);
    expect(signals.get('/session/current')?.aborted).toBe(false);
    proxy.dispose();
    await Promise.all([oldRequest, currentRequest]);
    expect(signals.get('/session/current')?.aborted).toBe(true);
  });

  it('rejects requests received after disposal without contacting the server', async () => {
    const { proxy, callbacks } = createProxy();

    proxy.dispose();
    proxy.dispose();
    await proxy.handleRequest({
      id: 43,
      cancelKey: 'disposed-request',
      method: 'GET',
      path: '/session',
    });

    expect(callbacks.server.request).not.toHaveBeenCalled();
    expect(callbacks.ensureServerStarted).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 43, error: 'REST proxy disposed' });
  });

  it('keeps the request-scoped workspace directory through asynchronous preparation', async () => {
    const cleanup = deferred<void>();
    const serverRequest = vi.fn(() => Promise.resolve([]));
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      cleanupExpiredRecycleBin: vi.fn(() => cleanup.promise),
    });

    const request = proxy.handleRequest(makePayload(44, 'GET', '/config/providers'), '/repo-a');
    await settle(() => expect(callbacks.cleanupExpiredRecycleBin).toHaveBeenCalled());
    cleanup.resolve();
    await request;

    expect(serverRequest).toHaveBeenCalledWith(
      'GET',
      '/config/providers',
      undefined,
      withSignal({ directory: '/repo-a' })
    );
  });

  it('returns error for disallowed API request', async () => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(makePayload(1, 'DELETE', '/global/health'));
    expectApiResponse(callbacks, { id: 1, error: 'Unsupported API request' });
  });

  it('returns an error for malformed prompt session encoding', async () => {
    const { proxy, callbacks } = createProxy();

    await proxy.handleRequest(makePayload(2, 'POST', '/session/%/prompt_async'));

    expect(callbacks.server.request).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 2, error: 'URI malformed' });
  });

  it('returns an error for malformed queued-history session encoding', async () => {
    const { proxy, callbacks } = createProxy();

    await proxy.handleRequest({
      ...makePayload(3, 'GET', '/session/%/message', { messageID: 'message-3' }),
      queuedMessageDispatch: { itemId: 'queue-3', lease: 1 },
    });

    expect(callbacks.server.request).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 3, error: 'URI malformed' });
  });

  it('forwards session unshare requests to OpenCode', async () => {
    const response = {
      id: 'session-1',
      projectID: 'project-1',
      directory: '/repo',
      title: 'Session one',
      version: '1',
      time: { created: 1, updated: 2 },
    };
    const serverRequest = vi.fn(() => Promise.resolve(response));
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { request: serverRequest }),
    });

    await proxy.handleRequest(
      makePayload(7, 'DELETE', '/session/session-1/share?directory=%2Frepo')
    );

    expect(serverRequest).toHaveBeenCalledWith(
      'DELETE',
      '/session/session-1/share?directory=%2Frepo',
      undefined,
      withSignal({ directory: '/repo' })
    );
    expect(callbacks.sessionTrash.moveToTrash).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 7, data: response });
  });

  it('ensures server is started when status is not running', async () => {
    const { proxy, callbacks } = createProxy({
      getStatus: vi.fn(() => ({ state: 'stopped' as const })),
    });
    await proxy.handleRequest(makePayload(13, 'GET', '/session'));
    expect(callbacks.ensureServerStarted).toHaveBeenCalled();
    expect(callbacks.cleanupExpiredRecycleBin).toHaveBeenCalled();
  });

  it('skips server start when already running', async () => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(makePayload(14, 'GET', '/session'));
    expect(callbacks.ensureServerStarted).not.toHaveBeenCalled();
  });

  it('uses current request generation in response', async () => {
    const { proxy, callbacks } = createProxy({
      getRequestGeneration: vi.fn(() => 42),
    });
    await proxy.handleRequest(makePayload(21, 'GET', '/varro/session-trash'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(42, expect.anything());
  });

  it('passes through non-session responses without filtering', async () => {
    const configData = { providers: [{ id: 'openai' }] };
    const serverRequest = vi.fn(() => Promise.resolve(configData));
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });
    await proxy.handleRequest(makePayload(24, 'GET', '/config/providers'));
    expectApiResponse(callbacks, { id: 24, data: configData });
  });
});
