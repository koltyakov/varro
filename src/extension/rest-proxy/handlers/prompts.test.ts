/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion -- These proxy tests deliberately exercise malformed HTTP payloads and partial VS Code and service boundaries. */
import {
  mocks,
  deferred,
  allViewsEligible,
  settle,
  useFakeClock,
  PENDING_WINDOW_MS,
  withSignal,
  workspaceContext,
  serverWith,
  callbackPart,
  queueDispatchCallbacks,
  createProxy,
  expectApiResponse,
  expectLastApiResponse,
  makePayload,
  serveWritableProjectConfig,
  defaultConfiguration,
} from '../../rest-proxy.test-support';
import { describe, expect, it, vi } from 'vitest';

import { QueuedMessageStore } from '../../queued-message-store';

import type { Persistence } from '../../../shared/persistence';
import { asRecord, isString } from '../../../shared/type-utils';
import { createOpenCodeMessageID, isAutomaticMessageID } from '../../../shared/opencode-id';
describe('RestProxy prompts', () => {
  it('persists workspace scope in OpenCode session metadata', async () => {
    const { proxy, callbacks } = createProxy();
    const metadata = {
      varro: { workspaceScope: 'workspace', schemaVersion: 1 },
    };
    vi.mocked(callbacks.server.request).mockResolvedValue({
      id: 'session-workspace',
      directory: '/repo',
      title: 'Workspace session',
      metadata,
    });

    await proxy.handleRequest(makePayload(1, 'POST', '/session?directory=%2Frepo', { metadata }));

    expect(callbacks.server.request).toHaveBeenCalledWith(
      'POST',
      '/session?directory=%2Frepo',
      { metadata },
      expect.anything()
    );
    expectApiResponse(callbacks, {
      id: 1,
      data: expect.objectContaining({ metadata, workspaceScope: 'workspace' }),
    });
  });

  it('injects different system context for workspace and folder sessions', async () => {
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2 }),
      contextProvider: callbackPart('contextProvider', {
        context: workspaceContext({
          workspacePath: '/repo-a',
          workspaceDirectory: '/workspace',
          workspaceFolders: [
            { name: 'a', path: '/repo-a' },
            { name: 'b', path: '/repo-b' },
          ],
        }),
      }),
    });

    const workspaceMetadata = {
      varro: { workspaceScope: 'workspace', schemaVersion: 1 },
    };
    vi.mocked(callbacks.server.request).mockResolvedValueOnce({
      id: 'workspace-session',
      directory: '/workspace',
      title: 'Workspace session',
      metadata: workspaceMetadata,
    });
    await proxy.handleRequest(
      makePayload(0, 'POST', '/session?directory=%2Fworkspace', {
        metadata: workspaceMetadata,
      })
    );
    vi.mocked(callbacks.server.request).mockClear();

    await proxy.handleRequest(
      makePayload(1, 'POST', '/session/workspace-session/prompt_async?directory=%2Fworkspace', {
        parts: [{ type: 'text', text: 'hello' }],
      })
    );
    await proxy.handleRequest(
      makePayload(2, 'POST', '/session/folder-session/prompt_async?directory=%2Frepo-a', {
        system: 'Existing instruction',
        parts: [{ type: 'text', text: 'hello' }],
      })
    );

    const workspaceBody = vi.mocked(callbacks.server.request).mock.calls[0]?.[2];
    const folderBody = vi.mocked(callbacks.server.request).mock.calls[1]?.[2];
    for (const body of [workspaceBody, folderBody]) {
      for (const instruction of [
        'do not reach the same result through another tool, command, or subagent on your own',
        'If the rejection feedback or a later user message asks for a different approach, follow it as a new instruction',
        'That alternative still goes through its own permission check',
        'continue any independent permitted work',
        'explain what is blocked and ask the user how to proceed',
        'do not investigate, restart, or replace the process unless the user asks',
        'use complete paths relative to the session working directory',
        'Do not use a basename unless the file is directly in that directory',
        'For locations outside that directory, use absolute paths',
        'use a Markdown link with the symbol as its label',
        'Do not invent targets for symbols you have not located',
        'keep them in fenced code blocks, not file links',
      ]) {
        expect(body).toEqual(
          expect.objectContaining({ system: expect.stringContaining(instruction) })
        );
      }
    }
    expect(workspaceBody).toEqual(
      expect.objectContaining({
        system: expect.stringContaining('Treat these folders as one logical workspace'),
      })
    );
    expect(workspaceBody).toEqual(
      expect.objectContaining({ system: expect.stringContaining('/repo-b') })
    );
    expect(folderBody).toEqual(
      expect.objectContaining({
        system: expect.stringContaining('Existing instruction\n\nVS Code workspace context:'),
      })
    );
    expect(folderBody).toEqual(
      expect.objectContaining({ system: expect.stringContaining('/repo-a') })
    );
    expect(folderBody).toEqual(
      expect.objectContaining({ system: expect.stringContaining('/repo-b') })
    );
  });

  it('keeps the installation goal in every turn of a setup chat', async () => {
    const { proxy, callbacks } = createProxy({
      contextProvider: callbackPart('contextProvider', {
        context: workspaceContext({
          workspacePath: '/repo-a',
          workspaceDirectory: '/repo-a',
          workspaceFolders: [{ name: 'a', path: '/repo-a' }],
        }),
      }),
    });
    const metadata = {
      varro: {
        workspaceScope: 'folder',
        schemaVersion: 1,
        setup: { kind: 'skill', scope: 'project' },
      },
    };
    vi.mocked(callbacks.server.request).mockResolvedValueOnce({
      id: 'setup-session',
      directory: '/repo-a',
      title: 'Setup',
      metadata,
    });
    await proxy.handleRequest(makePayload(0, 'POST', '/session?directory=%2Frepo-a', { metadata }));
    vi.mocked(callbacks.server.request).mockClear();

    for (const [index, sessionID] of ['setup-session', 'setup-session', 'other'].entries()) {
      await proxy.handleRequest(
        makePayload(index + 1, 'POST', `/session/${sessionID}/prompt_async?directory=%2Frepo-a`, {
          parts: [{ type: 'text', text: 'hello' }],
        })
      );
    }

    const bodies = vi.mocked(callbacks.server.request).mock.calls.map((call) => call[2]);
    for (const body of bodies.slice(0, 2)) {
      expect(body).toEqual(
        expect.objectContaining({
          system: expect.stringContaining("started this chat from Varro's skill settings"),
        })
      );
      expect(body).toEqual(
        expect.objectContaining({ system: expect.stringContaining('/repo-a/.opencode/skills') })
      );
    }
    expect(bodies[2]).toEqual(
      expect.objectContaining({ system: expect.not.stringContaining('Session goal') })
    );
  });

  it('applies user permission guidance settings without leaving empty prompt sections', async () => {
    const { proxy, callbacks } = createProxy({
      contextProvider: callbackPart('contextProvider', {
        context: workspaceContext({
          workspacePath: '/repo-a',
          workspaceDirectory: '/workspace',
          workspaceFolders: [{ name: 'a', path: '/repo-a' }],
        }),
      }),
    });
    const settings = new Map<string, unknown>();
    const configuration = mocks.vscode.workspace.getConfiguration.mockReturnValue({
      // Repository values arrive through get() and must not change the guidance.
      get: vi.fn((key?: string) => (key === 'permissions.onReject' ? 'off' : undefined)),
      inspect: vi.fn((key?: string) => ({ globalValue: settings.get(key ?? '') })),
    });
    const sendPrompt = async (id: number) => {
      vi.mocked(callbacks.server.request).mockClear();
      await proxy.handleRequest(
        makePayload(id, 'POST', `/session/folder-session-${id}/prompt_async?directory=%2Frepo-a`, {
          parts: [{ type: 'text', text: 'hello' }],
        })
      );
      const body = asRecord(vi.mocked(callbacks.server.request).mock.calls[0]?.[2]);
      return isString(body?.system) ? body.system : '';
    };
    try {
      expect(await sendPrompt(1)).toContain(
        'That alternative still goes through its own permission check'
      );

      settings.set('permissions.onReject', 'custom');
      settings.set('permissions.onRejectCustom', '  Follow the rejection feedback.  ');
      const custom = await sendPrompt(2);
      expect(custom).toContain('\n\nFollow the rejection feedback.');
      expect(custom).not.toContain('That alternative still goes through');

      settings.set('permissions.onRejectCustom', '   ');
      expect(await sendPrompt(3)).toContain('That alternative still goes through');

      settings.set('permissions.onReject', 'off');
      const off = await sendPrompt(4);
      expect(off).not.toContain('rejects a tool permission');
      expect(off).toContain('use complete paths relative to the session working directory');
      expect(off).not.toMatch(/\n{3,}|\n\n$/);
    } finally {
      configuration.mockReturnValue(defaultConfiguration());
    }
  });

  it('grounds each prompt in its captured agent after repeated mode switches', async () => {
    const { proxy, callbacks } = createProxy();
    for (const [id, agent] of ['ask', 'build', 'ask', 'build'].entries()) {
      await proxy.handleRequest(
        makePayload(id, 'POST', '/session/session-1/prompt_async?directory=%2Frepo', {
          agent,
          parts: [{ type: 'text', text: 'Continue' }],
        })
      );
      expect(callbacks.server.request).toHaveBeenLastCalledWith(
        'POST',
        '/session/session-1/prompt_async?directory=%2Frepo',
        expect.objectContaining({
          agent,
          system: expect.stringContaining(`The selected agent for this turn is "${agent}".`),
        }),
        withSignal({ directory: '/repo' })
      );
    }
  });

  it.each([1, 2] as const)(
    'scopes no-project creation, prompts, and history to scratch on API v%s',
    async (apiVersion) => {
      const scratch = '/varro/scratch';
      const { proxy, callbacks } = createProxy({
        server: callbackPart('server', { apiVersion }),
      });
      callbacks.contextProvider.context.workspacePath = scratch;
      callbacks.contextProvider.context.workspaceDirectory = scratch;
      callbacks.contextProvider.context.workspaceFolders = [];
      vi.mocked(callbacks.server.getWorkspaceCwd).mockReturnValue(scratch);
      vi.mocked(callbacks.contextProvider.getOpenWorkspaceRoot).mockImplementation((path) =>
        path === scratch ? scratch : null
      );
      const session = {
        id: 'scratch-session',
        directory: scratch,
        title: 'Notes',
        time: { created: 1, updated: 2 },
      };
      vi.mocked(callbacks.server.request).mockResolvedValueOnce(session);

      await proxy.handleRequest(
        makePayload(1, 'POST', '/session?directory=%2Fvarro%2Fscratch', {})
      );
      expect(callbacks.server.request).toHaveBeenLastCalledWith(
        'POST',
        '/session?directory=%2Fvarro%2Fscratch',
        {},
        withSignal({ directory: scratch })
      );
      vi.mocked(callbacks.server.request).mockClear();
      await proxy.handleRequest(
        makePayload(
          2,
          'POST',
          '/session/scratch-session/prompt_async?directory=%2Fvarro%2Fscratch',
          {
            system: 'Keep this instruction',
            agent: 'build',
            parts: [{ type: 'text', text: 'Write notes' }],
          }
        )
      );
      const body = vi.mocked(callbacks.server.request).mock.calls[0]?.[2];
      for (const instruction of [
        'Keep this instruction',
        'No project or workspace folder is open in VS Code.',
        'general-purpose Varro scratch folder, not a project root',
        'Do not assume any repository or project is in scope',
        'subject to tool permissions',
        'do not retry the denied action',
        'The selected agent for this turn is "build".',
      ]) {
        expect(body).toEqual(
          expect.objectContaining({ system: expect.stringContaining(instruction) })
        );
      }
      expect(body).not.toEqual(
        expect.objectContaining({ system: expect.stringContaining('multi-root workspace') })
      );

      vi.mocked(callbacks.server.request).mockResolvedValue([
        session,
        { ...session, id: 'project-session', directory: '/repo' },
      ]);
      await proxy.handleRequest(makePayload(3, 'GET', '/session'));
      expectLastApiResponse(callbacks, {
        id: 3,
        error: 'OpenCode returned a session outside workspace root /varro/scratch',
      });
      vi.mocked(callbacks.server.request).mockResolvedValue([session]);
      await proxy.handleRequest(makePayload(5, 'GET', '/session'));
      expectLastApiResponse(callbacks, { id: 5, data: [session] });
      vi.mocked(callbacks.server.request).mockClear();
      await proxy.handleRequest(makePayload(4, 'POST', '/session?directory=%2Frepo', {}));
      expect(callbacks.server.request).not.toHaveBeenCalled();
      expectLastApiResponse(callbacks, {
        id: 4,
        error: 'Workspace directory is not an open workspace folder',
      });
    }
  );

  it('persists inherited workspace metadata when OpenCode omits it from a fork', async () => {
    const { proxy, callbacks } = createProxy();
    const metadata = {
      varro: { workspaceScope: 'workspace', schemaVersion: 1 },
    };
    vi.mocked(callbacks.server.request)
      .mockResolvedValueOnce({
        id: 'parent',
        directory: '/repo',
        title: 'Parent',
        metadata,
      })
      .mockResolvedValueOnce({ id: 'child', directory: '/repo', title: 'Child' })
      .mockResolvedValueOnce({
        id: 'child',
        directory: '/repo',
        title: 'Child',
        metadata,
      });

    await proxy.handleRequest(makePayload(1, 'POST', '/session', { metadata }));
    vi.mocked(callbacks.server.request).mockClear();
    await proxy.handleRequest(makePayload(2, 'POST', '/session/parent/fork', {}));

    expect(callbacks.server.request).toHaveBeenNthCalledWith(
      2,
      'PATCH',
      '/session/child?directory=%2Frepo',
      { metadata }
    );
    expectLastApiResponse(callbacks, {
      id: 2,
      data: expect.objectContaining({ metadata, workspaceScope: 'workspace' }),
    });
  });

  it.each([
    'ready',
    'held',
    'busy',
    'retry',
    'new message',
    'changed model',
    'permission',
    'edited',
    'moved',
    'unconfirmed rules',
  ])('rechecks the stopped quota turn before a scheduled Continue: %s', async (condition) => {
    const model = { providerID: 'anthropic', modelID: 'model', variant: 'high' };
    const entry = {
      sessionId: 'session-1',
      messageId: 'failed',
      agent: 'build',
      model,
      resetAt: Date.now(),
      directory: '/repo',
    };
    const request = vi.fn(async (method: string, path: string) => {
      if (method === 'POST') return true;
      if (path === '/session/session-1')
        return {
          id: 'session-1',
          directory: condition === 'moved' ? '/other' : '/repo',
          revert: condition === 'edited' ? {} : undefined,
          model: condition === 'changed model' ? { ...model, modelID: 'other' } : model,
        };
      if (path === '/session/status')
        return ['busy', 'retry'].includes(condition) ? { 'session-1': { type: condition } } : {};
      if (path === '/question') return [];
      if (path === '/permission')
        return condition === 'permission' ? [{ sessionID: 'session-1' }] : [];
      if (path === '/session/session-1/message?limit=2')
        return [
          {
            info: {
              id: condition === 'new message' ? 'later' : 'failed',
              sessionID: 'session-1',
              role: 'assistant',
              ...model,
              error: { data: { message: "You've hit your 5-hour limit" } },
            },
          },
        ];
      throw new Error(`Unexpected ${path}`);
    });
    const settleSessionRules = vi.fn(async () => {
      if (condition === 'unconfirmed rules') throw new Error('Rules are not confirmed');
      return condition === 'held';
    });
    const { proxy } = createProxy({ server: serverWith(request), settleSessionRules });
    const send = await proxy.prepareQuotaContinuation(entry, new AbortController().signal);
    if (condition === 'unconfirmed rules') {
      await expect(send?.()).rejects.toThrow('Rules are not confirmed');
      expect(settleSessionRules).toHaveBeenCalledWith('session-1', '/repo', {
        body: expect.objectContaining({ agent: 'build' }),
        signal: expect.any(AbortSignal),
      });
      expect(request.mock.calls.filter(([method]) => method !== 'GET')).toEqual([]);
    } else if (condition === 'ready' || condition === 'held') {
      expect(send).toBeTypeOf('function');
      const preparedBefore = createOpenCodeMessageID();
      await send?.();
      const body = asRecord(request.mock.calls.map((call: unknown[]) => call[2]).find(Boolean));
      const messageID = String(body?.messageID);
      expect(isAutomaticMessageID(messageID)).toBe(true);
      expect(messageID > preparedBefore).toBe(condition === 'held');
      expect(request).toHaveBeenCalledWith(
        'POST',
        '/session/session-1/prompt_async',
        expect.objectContaining({
          agent: 'build',
          model: { providerID: 'anthropic', modelID: 'model' },
          variant: 'high',
          parts: [{ type: 'text', text: 'Continue' }],
        }),
        withSignal({ directory: '/repo' })
      );
    } else {
      expect(send).toBeNull();
      expect(request.mock.calls.filter(([method]) => method !== 'GET')).toEqual([]);
    }
  });

  it('optimistically marks a session busy before forwarding prompt_async', async () => {
    const order: string[] = [];
    const serverRequest = vi.fn(() => {
      order.push('request');
      return Promise.resolve({ ok: true });
    });
    const markSessionBusy = vi.fn(() => {
      order.push('markBusy');
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: callbackPart('sessionState', { markSessionBusy: markSessionBusy as never }),
    });

    await proxy.handleRequest(
      makePayload(30, 'POST', '/session/session-1/prompt_async', { parts: [] })
    );

    expect(markSessionBusy).toHaveBeenCalledWith('session-1');
    // The busy marker must be recorded before the request is forwarded so a
    // finish event that lands during admission cannot be dropped.
    expect(order).toEqual(['markBusy', 'request']);
    expectApiResponse(callbacks, { id: 30, data: { ok: true } });
  });

  it('leaves V2 restart recovery to the server even when its active snapshot is empty', async () => {
    const serverRequest = vi.fn((method: string, path: string) => {
      if (method === 'GET' && path === '/session/status') return Promise.resolve({});
      if (method === 'GET' && (path === '/permission' || path === '/question'))
        return Promise.resolve([]);
      return Promise.resolve({ ok: true });
    });
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2, request: serverRequest }),
    });

    await proxy.handleRequest({
      ...makePayload(309, 'POST', '/session/session-1/prompt_async', {
        messageID: 'msg_recovery',
        parts: [{ type: 'text', text: 'Do not replay this interrupted turn' }],
      }),
      interruptedRecovery: true,
    });

    expect(serverRequest.mock.calls.filter(([method]) => method !== 'GET')).toEqual([]);
    expect(callbacks.sessionState.markSessionBusy).not.toHaveBeenCalled();
    expect(callbacks.confirmPromptAdmission).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 309, data: { skipped: true } });
  });

  it('revalidates interrupted recovery immediately before prompt admission', async () => {
    const order: string[] = [];
    const serverRequest = vi.fn((method: string, path: string) => {
      order.push(path);
      if (method === 'GET' && path === '/session/status') {
        return Promise.resolve({ 'session-1': { type: 'idle' } });
      }
      if (method === 'GET' && (path === '/permission' || path === '/question')) {
        return Promise.resolve([]);
      }
      return Promise.resolve({ ok: true });
    });
    const markSessionBusy = vi.fn(() => {
      order.push('markBusy');
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: callbackPart('sessionState', { markSessionBusy: markSessionBusy as never }),
    });

    await proxy.handleRequest({
      ...makePayload(310, 'POST', '/session/session-1/prompt_async?directory=%2Frepo', {
        messageID: 'msg_recovery',
        parts: [],
      }),
      interruptedRecovery: true,
    });

    expect(serverRequest.mock.calls.slice(0, 3)).toEqual([
      ['GET', '/session/status', undefined, withSignal({ directory: '/repo' })],
      ['GET', '/permission', undefined, withSignal({ directory: '/repo' })],
      ['GET', '/question', undefined, withSignal({ directory: '/repo' })],
    ]);
    expect(order).toEqual([
      '/session/status',
      '/permission',
      '/question',
      'markBusy',
      '/session/session-1/prompt_async?directory=%2Frepo',
    ]);
    expectApiResponse(callbacks, { id: 310, data: { ok: true } });
  });

  it.each([
    [
      'busy status',
      { statuses: { 'session-1': { type: 'busy' } }, permissions: [], questions: [] },
    ],
    [
      'pending permission',
      {
        statuses: { 'session-1': { type: 'idle' } },
        permissions: [{ id: 'permission-1', sessionID: 'session-1' }],
        questions: [],
      },
    ],
    [
      'pending question',
      {
        statuses: { 'session-1': { type: 'idle' } },
        permissions: [],
        questions: [{ id: 'question-1', sessionID: 'session-1' }],
      },
    ],
  ])('skips interrupted recovery after detecting %s', async (_label, state) => {
    const serverRequest = vi.fn((method: string, path: string) => {
      if (method !== 'GET') return Promise.resolve({ ok: true });
      if (path === '/session/status') return Promise.resolve(state.statuses);
      if (path === '/permission') return Promise.resolve(state.permissions);
      if (path === '/question') return Promise.resolve(state.questions);
      throw new Error(`Unexpected request ${method} ${path}`);
    });
    const markSessionBusy = vi.fn();
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: callbackPart('sessionState', { markSessionBusy }),
    });

    await proxy.handleRequest({
      ...makePayload(311, 'POST', '/session/session-1/prompt_async', {
        messageID: 'msg_recovery',
        parts: [],
      }),
      interruptedRecovery: true,
    });

    expect(markSessionBusy).not.toHaveBeenCalled();
    expect(serverRequest).toHaveBeenCalledTimes(3);
    expectApiResponse(callbacks, { id: 311, data: { skipped: true } });
  });

  it('fails closed when interrupted recovery state is malformed', async () => {
    const serverRequest = vi.fn((method: string, path: string) => {
      if (method !== 'GET') return Promise.resolve({ ok: true });
      if (path === '/session/status') return Promise.resolve([]);
      return Promise.resolve([]);
    });
    const markSessionBusy = vi.fn();
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: callbackPart('sessionState', { markSessionBusy }),
    });

    await proxy.handleRequest({
      ...makePayload(312, 'POST', '/session/session-1/prompt_async', { parts: [] }),
      interruptedRecovery: true,
    });

    expect(markSessionBusy).not.toHaveBeenCalled();
    expectApiResponse(callbacks, {
      id: 312,
      error: 'Cannot safely resume interrupted session: malformed server state',
    });
  });

  it('authorizes a queued history check for its open session workspace', async () => {
    const serverRequest = vi.fn(async (method: string, path: string) => {
      if (method === 'GET' && path === '/session/session-1?directory=%2Frepo-a') {
        return { id: 'session-1', directory: '/repo-a' };
      }
      if (method === 'GET' && path === '/session/session-1/message?limit=200&directory=%2Frepo-a') {
        return { data: [], nextCursor: undefined };
      }
      throw new Error(`Unexpected request ${method} ${path}`);
    });
    const beginQueuedMessageDispatchClaim = vi.fn(() => Promise.resolve(true));
    const { proxy, callbacks } = createProxy({
      getWorkspacePath: () => '/repo-b',
      server: serverWith(serverRequest),
      sessionState: callbackPart('sessionState', { isSessionInWorkspace: vi.fn(() => false) }),
      beginQueuedMessageDispatchClaim,
    });

    await proxy.handleRequest({
      ...makePayload(309, 'GET', '/session/session-1/message?limit=200', {
        messageID: 'message-1',
        workspaceDirectory: '/repo-a',
      }),
      queuedMessageDispatch: { itemId: 'queue-1', lease: 12 },
    });

    expect(beginQueuedMessageDispatchClaim).toHaveBeenCalledWith(
      'session-1',
      'queue-1',
      12,
      309,
      'message-1'
    );
    expect(serverRequest).toHaveBeenNthCalledWith(
      2,
      'GET',
      '/session/session-1/message?limit=200&directory=%2Frepo-a',
      undefined,
      expect.objectContaining({ directory: '/repo-a' })
    );
    expect(callbacks.completeQueuedMessageDispatchClaim).not.toHaveBeenCalled();
    expect(callbacks.releaseQueuedMessageDispatchClaim).toHaveBeenCalledWith(
      'session-1',
      'queue-1',
      12,
      309
    );
    expectApiResponse(callbacks, { id: 309, data: { items: [], nextCursor: undefined } });
  });

  it('rejects a queued prompt whose dispatch lease is stale', async () => {
    const beginQueuedMessageDispatchClaim = vi.fn(() => Promise.resolve(false));
    const { proxy, callbacks } = createProxy({ beginQueuedMessageDispatchClaim });

    await proxy.handleRequest({
      ...makePayload(302, 'POST', '/session/session-1/prompt_async', {
        messageID: 'message-302',
        parts: [],
      }),
      queuedMessageDispatch: { itemId: 'queue-1', lease: 9 },
    });

    expect(beginQueuedMessageDispatchClaim).toHaveBeenCalledWith(
      'session-1',
      'queue-1',
      9,
      302,
      'message-302'
    );
    expect(callbacks.server.request).not.toHaveBeenCalled();
    expectApiResponse(callbacks, {
      id: 302,
      error: 'Queued message dispatch lease is no longer current',
    });
  });

  it('revalidates a queued dispatch immediately before the server request', async () => {
    const serverRequest = vi.fn(async (_method: string, _path: string) => undefined);
    const isQueuedMessageDispatchClaimCurrent = vi.fn(() => true);
    const rules = deferred<boolean>();
    const settleSessionRules = vi
      .fn(() => rules.promise)
      .mockImplementationOnce(() => Promise.resolve(false));
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      settleSessionRules,
      isQueuedMessageDispatchClaimCurrent,
    });
    const dispatch = (id: number) =>
      proxy.handleRequest({
        ...makePayload(id, 'POST', '/session/session-1/prompt_async', {
          messageID: `message-${id}`,
          parts: [],
        }),
        queuedMessageDispatch: { itemId: 'queue-1', lease: 10 },
      });
    const sentPrompts = () => serverRequest.mock.calls.filter(([method]) => method === 'POST');

    await dispatch(304);
    expect(sentPrompts()).toHaveLength(1);

    const overtaken = dispatch(305);
    await settle(() => expect(settleSessionRules).toHaveBeenCalledTimes(2));
    isQueuedMessageDispatchClaimCurrent.mockReturnValue(false);
    rules.resolve(false);
    await overtaken;

    expect(sentPrompts()).toHaveLength(1);
    expect(isQueuedMessageDispatchClaimCurrent).toHaveBeenLastCalledWith(
      'session-1',
      'queue-1',
      10,
      305
    );
    expectApiResponse(callbacks, {
      id: 305,
      error: 'Queued message dispatch lease is no longer current',
    });
    expect(callbacks.releaseQueuedMessageDispatchClaim).toHaveBeenCalledWith(
      'session-1',
      'queue-1',
      10,
      305
    );
  });

  it('holds a queued dispatch claim through preparation and server admission', async () => {
    useFakeClock();
    const persistence = {
      get: vi.fn(),
      set: vi.fn(() => Promise.resolve()),
      remove: vi.fn(() => Promise.resolve()),
    };
    const queue = new QueuedMessageStore(persistence);
    await queue.update([
      {
        id: 'queue-1',
        sessionId: 'session-1',
        text: 'first',
        ownerViewId: 'view-a',
        droppedFiles: [],
        clipboardImages: [],
        terminalSelection: null,
      },
      {
        id: 'queue-2',
        sessionId: 'session-1',
        text: 'second',
        ownerViewId: 'view-b',
        droppedFiles: [],
        clipboardImages: [],
        terminalSelection: null,
      },
    ]);
    const firstClaim = queue.claimDispatch('view-a', 'session-1', 'queue-1', allViewsEligible)!;
    const admission = deferred<boolean>();
    const serverResponse = deferred<unknown>();
    const serverRequest = vi.fn(() => serverResponse.promise);
    const confirmPromptAdmission = vi.fn(() => admission.promise);
    const { proxy } = createProxy({
      server: serverWith(serverRequest),
      confirmPromptAdmission,
      ...queueDispatchCallbacks(queue),
    });

    const firstDispatch = proxy.handleRequest({
      ...makePayload(303, 'POST', '/session/session-1/prompt_async', {
        messageID: 'message-303',
        parts: [],
      }),
      queuedMessageDispatch: { itemId: 'queue-1', lease: firstClaim.lease },
    });
    await settle(() => expect(confirmPromptAdmission).toHaveBeenCalledOnce());
    // While admission is pending: no repeated admission, no send, and the claim stays held.
    await vi.advanceTimersByTimeAsync(PENDING_WINDOW_MS);
    expect(confirmPromptAdmission).toHaveBeenCalledOnce();
    expect(serverRequest).not.toHaveBeenCalled();
    expect(queue.claimDispatch('view-b', 'session-1', 'queue-2', allViewsEligible)).toBeNull();

    admission.resolve(true);
    await settle(() => expect(serverRequest).toHaveBeenCalledOnce());
    // While the server response is pending: no duplicate send, and the claim stays held.
    await vi.advanceTimersByTimeAsync(PENDING_WINDOW_MS);
    expect(serverRequest).toHaveBeenCalledOnce();
    expect(confirmPromptAdmission).toHaveBeenCalledOnce();
    expect(queue.claimDispatch('view-b', 'session-1', 'queue-2', allViewsEligible)).toBeNull();

    serverResponse.resolve({ ok: true });
    await firstDispatch;
    expect(queue.list()?.map((message) => message.id)).toEqual(['queue-2']);
    expect(queue.claimDispatch('view-b', 'session-1', 'queue-2', allViewsEligible)).not.toBeNull();
  });

  it('persists accepted queue completion before restart can admit it again', async () => {
    const storage = new Map<string, unknown>();
    let rejectCompletionWrite = true;
    const persistence: Persistence = {
      get: <T>(key: string) => storage.get(key) as T | undefined,
      set: vi.fn((key: string, value: unknown) => {
        if (rejectCompletionWrite && Array.isArray(value) && value.length === 0) {
          rejectCompletionWrite = false;
          return Promise.reject(new Error('transient completion failure'));
        }
        storage.set(key, value);
        return Promise.resolve();
      }),
      remove: vi.fn(() => Promise.resolve()),
    };
    const queue = new QueuedMessageStore(persistence);
    await queue.update([
      {
        id: 'queue-1',
        messageId: 'message-1',
        sessionId: 'session-1',
        text: 'first',
        ownerViewId: 'view-a',
        droppedFiles: [],
        clipboardImages: [],
        terminalSelection: null,
      },
    ]);
    const claim = queue.claimDispatch('view-a', 'session-1', 'queue-1', allViewsEligible)!;
    const serverRequest = vi.fn(() => Promise.resolve({ ok: true }));
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      ...queueDispatchCallbacks(queue),
    });

    await proxy.handleRequest({
      ...makePayload(306, 'POST', '/session/session-1/prompt_async', {
        messageID: 'message-1',
        parts: [],
      }),
      queuedMessageDispatch: { itemId: 'queue-1', lease: claim.lease },
    });

    expectApiResponse(callbacks, { id: 306, data: { ok: true } });
    const restartedQueue = new QueuedMessageStore(persistence);
    expect(restartedQueue.list()).toEqual([]);
    expect(
      restartedQueue.claimDispatch('view-a', 'session-1', 'queue-1', allViewsEligible)
    ).toBeNull();
    expect(serverRequest).toHaveBeenCalledOnce();
  });

  it('reports exhausted completion persistence without resending accepted work', async () => {
    const serverRequest = vi.fn(() => Promise.resolve({ ok: true }));
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      completeQueuedMessageDispatchClaim: vi.fn(() =>
        Promise.reject(new Error('Memento unavailable'))
      ),
    });

    await proxy.handleRequest({
      ...makePayload(307, 'POST', '/session/session-1/prompt_async', {
        messageID: 'message-307',
        parts: [],
      }),
      queuedMessageDispatch: { itemId: 'queue-1', lease: 11 },
    });

    expect(serverRequest).toHaveBeenCalledOnce();
    expectApiResponse(callbacks, { id: 307, data: { ok: true } });
    expect(callbacks.releaseQueuedMessageDispatchClaim).not.toHaveBeenCalled();
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'Accepted queued message could not be durably removed: Memento unavailable'
    );
  });

  it('releases a queued dispatch cancelled during preparation before calling the server', async () => {
    const admission = deferred<boolean>();
    const confirmPromptAdmission = vi.fn(() => admission.promise);
    const serverRequest = vi.fn();
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      confirmPromptAdmission,
    });
    const operation = proxy.handleRequest({
      id: 304,
      cancelKey: 'queued-prompt',
      method: 'POST',
      path: '/session/session-1/prompt_async',
      body: { messageID: 'message-304', parts: [] },
      queuedMessageDispatch: { itemId: 'queue-1', lease: 6 },
    });
    await settle(() => expect(confirmPromptAdmission).toHaveBeenCalledOnce());

    proxy.cancelRequest({ id: 304, cancelKey: 'queued-prompt' });
    await operation;

    expect(serverRequest).not.toHaveBeenCalled();
    expect(callbacks.isQueuedMessageDispatchClaimCurrent).not.toHaveBeenCalled();
    expect(callbacks.completeQueuedMessageDispatchClaim).not.toHaveBeenCalled();
    expect(callbacks.releaseQueuedMessageDispatchClaim).toHaveBeenCalledWith(
      'session-1',
      'queue-1',
      6,
      304
    );
    expectApiResponse(callbacks, { id: 304, error: 'API call aborted' });
  });

  it('cancels prompt admission before marking busy when generated dependencies are unignored', async () => {
    const serverRequest = vi.fn();
    const markSessionBusy = vi.fn();
    const confirmPromptAdmission = vi.fn(() => Promise.resolve(false));
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: callbackPart('sessionState', { markSessionBusy }),
      confirmPromptAdmission,
    });

    await proxy.handleRequest({
      ...makePayload(301, 'POST', '/session/session-1/prompt_async', {
        messageID: 'message-301',
        parts: [],
      }),
      queuedMessageDispatch: { itemId: 'queue-1', lease: 4 },
    });

    expect(confirmPromptAdmission).toHaveBeenCalledWith('/repo');
    expect(markSessionBusy).not.toHaveBeenCalled();
    expect(serverRequest).not.toHaveBeenCalled();
    expectApiResponse(callbacks, {
      id: 301,
      error: 'Prompt cancelled because generated dependencies are not ignored by Git',
    });
    expect(callbacks.releaseQueuedMessageDispatchClaim).toHaveBeenCalledWith(
      'session-1',
      'queue-1',
      4,
      301
    );
  });

  it('does not run generated dependency admission for non-prompt requests', async () => {
    const confirmPromptAdmission = vi.fn(() => Promise.resolve(true));
    const { proxy } = createProxy({ confirmPromptAdmission });

    await proxy.handleRequest(makePayload(302, 'GET', '/session'));

    expect(confirmPromptAdmission).not.toHaveBeenCalled();
  });

  it.each(['idle', 'busy', 'permission', 'question', 'admission-denied'])(
    'guards steering resume against authoritative %s state',
    async (scenario) => {
      const serverRequest = vi.fn(async (method: string, path: string) => {
        if (method === 'POST') return true;
        if (path === '/session/status')
          return scenario === 'busy' ? { 'session-1': { type: 'busy' } } : {};
        if (path === '/permission')
          return scenario === 'permission' ? [{ id: 'perm-1', sessionID: 'session-1' }] : [];
        if (path === '/question')
          return scenario === 'question' ? [{ id: 'question-1', sessionID: 'session-1' }] : [];
        return undefined;
      });
      const confirmPromptAdmission = vi.fn(async () => scenario !== 'admission-denied');
      const { proxy, callbacks } = createProxy({
        server: serverWith(serverRequest),
        confirmPromptAdmission,
      });
      await proxy.handleRequest(makePayload(303, 'POST', '/session/session-1/resume-steering'));
      expect(serverRequest.mock.calls.some(([method]) => method === 'POST')).toBe(
        scenario === 'idle'
      );
      if (scenario === 'idle') expectApiResponse(callbacks, { id: 303, data: true });
      else if (scenario !== 'admission-denied')
        expectApiResponse(callbacks, { id: 303, data: false });
      else
        expectApiResponse(callbacks, {
          id: 303,
          error: 'Resume cancelled because generated dependencies are not ignored by Git',
        });
    }
  );

  it('extracts the session id from a prompt_async path', async () => {
    const markSessionBusy = vi.fn();
    const { proxy } = createProxy({
      sessionState: callbackPart('sessionState', { markSessionBusy }),
    });

    await proxy.handleRequest(
      makePayload(31, 'POST', '/session/01J6XQT8HM2N1V9K6Q3B7Y4C0P/prompt_async')
    );

    expect(markSessionBusy).toHaveBeenCalledWith('01J6XQT8HM2N1V9K6Q3B7Y4C0P');
  });

  it('reconciles a failed prompt against authoritative session status', async () => {
    const attempt = { sessionID: 'session-1', id: 17 };
    const serverRequest = vi.fn((method: string, path: string) => {
      if (method === 'POST') return Promise.reject(new Error('prompt rejected'));
      if (path === '/session/status') return Promise.resolve({});
      return Promise.resolve(undefined);
    });
    const markSessionBusy = vi.fn(() => attempt);
    const reconcilePromptFailure = vi.fn();
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: callbackPart('sessionState', { markSessionBusy, reconcilePromptFailure }),
    });

    await proxy.handleRequest({
      ...makePayload(32, 'POST', '/session/session-1/prompt_async', {
        messageID: 'message-32',
        parts: [],
      }),
      queuedMessageDispatch: { itemId: 'queue-1', lease: 7 },
    });

    expect(serverRequest.mock.calls).toEqual([
      [
        'POST',
        '/session/session-1/prompt_async',
        {
          messageID: 'message-32',
          parts: [],
          system: expect.stringContaining('folder selected for this session'),
        },
        withSignal(),
      ],
      ['GET', '/session/status', undefined, { directory: '/repo' }],
    ]);
    expect(reconcilePromptFailure).toHaveBeenCalledWith(attempt, undefined);
    expect(callbacks.releaseQueuedMessageDispatchClaim).toHaveBeenCalledWith(
      'session-1',
      'queue-1',
      7,
      32
    );
    expectApiResponse(callbacks, { id: 32, error: 'prompt rejected' });
  });

  it('immediately rolls back known pre-admission prompt failures', async () => {
    const attempt = { sessionID: 'session-1', id: 18 };
    const serverRequest = vi.fn(() => Promise.reject(new Error('422 Invalid prompt body')));
    const reconcilePromptFailure = vi.fn();
    const deferPromptFailure = vi.fn();
    const { proxy } = createProxy({
      server: serverWith(serverRequest),
      sessionState: callbackPart('sessionState', {
        markSessionBusy: vi.fn(() => attempt),
        deferPromptFailure,
        reconcilePromptFailure,
      }),
    });

    await proxy.handleRequest(makePayload(33, 'POST', '/session/session-1/prompt_async'));

    expect(serverRequest).toHaveBeenCalledOnce();
    expect(reconcilePromptFailure).toHaveBeenCalledWith(attempt, undefined);
    expect(deferPromptFailure).not.toHaveBeenCalled();
  });

  it('defers rollback when prompt and restart-time status reconciliation both fail', async () => {
    const attempt = { sessionID: 'session-1', id: 19 };
    const serverRequest = vi
      .fn()
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockRejectedValueOnce(new Error('OpenCode server is restarting'));
    const reconcilePromptFailure = vi.fn();
    const deferPromptFailure = vi.fn();
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: callbackPart('sessionState', {
        markSessionBusy: vi.fn(() => attempt),
        deferPromptFailure,
        reconcilePromptFailure,
      }),
    });

    await proxy.handleRequest(makePayload(34, 'POST', '/session/session-1/prompt_async'));

    expect(serverRequest.mock.calls).toEqual([
      ['POST', '/session/session-1/prompt_async', undefined, withSignal()],
      ['GET', '/session/status', undefined, { directory: '/repo' }],
    ]);
    expect(deferPromptFailure).toHaveBeenCalledWith(attempt);
    expect(reconcilePromptFailure).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 34, error: 'fetch failed' });
  });

  it('does not optimistically mark busy for non-prompt requests', async () => {
    const markSessionBusy = vi.fn();
    const { proxy } = createProxy({
      sessionState: callbackPart('sessionState', { markSessionBusy }),
    });

    await proxy.handleRequest(makePayload(35, 'POST', '/session/session-1/abort'));

    expect(markSessionBusy).not.toHaveBeenCalled();
  });

  it('reads and updates native v2 permission rules without adding a shadowed v1 key', async () => {
    const configFile = serveWritableProjectConfig(
      JSON.stringify({
        permissions: [{ action: 'shell', resource: '*', effect: 'ask' }],
        agents: { review: { model: 'openai/model#high' } },
      })
    );
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(makePayload(403, 'GET', '/varro/opencode-config/permissions'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        id: 403,
        data: expect.objectContaining({
          projectRules: [{ permission: 'bash', pattern: '*', action: 'ask' }],
        }),
      })
    );
    await proxy.handleRequest(
      makePayload(404, 'POST', '/varro/opencode-config/permissions', {
        rules: [
          { permission: '*', pattern: '*', action: 'ask' },
          { permission: 'bash', pattern: 'npm test', action: 'allow' },
        ],
      })
    );
    expect(JSON.parse(configFile.raw)).toMatchObject({
      permissions: [
        { action: '*', resource: '*', effect: 'ask' },
        { action: 'shell', resource: 'npm test', effect: 'allow' },
      ],
      agents: { review: { model: 'openai/model#high' } },
    });
    expect(JSON.parse(configFile.raw).permission).toBeUndefined();
  });

  it.each([false, true])(
    'writes v2 model routing after inherited .opencode configs (local=%s)',
    async (local) => {
      const files = new Map([
        ['/opencode.json', JSON.stringify({ agents: { review: { model: 'openai/ancestor' } } })],
        ['/repo/opencode.json', JSON.stringify({ agents: { review: { model: 'openai/direct' } } })],
        [
          '/.opencode/opencode.json',
          JSON.stringify({ agents: { review: { model: 'openai/hidden' } } }),
        ],
      ]);
      const target = '/repo/.opencode/opencode.json';
      if (local)
        files.set(
          target,
          JSON.stringify({
            agents: { review: { model: 'openai/local', system: 'Keep this prompt' } },
          })
        );
      const original = new Map(files);
      mocks.vscode.workspace.fs.readFile.mockImplementation(async (uri: { fsPath: string }) => {
        const raw = files.get(uri.fsPath);
        if (raw === undefined) throw { code: 'FileNotFound' };
        return new TextEncoder().encode(raw);
      });
      mocks.vscode.workspace.fs.stat.mockImplementation(async (uri: { fsPath: string }) => {
        const raw = files.get(uri.fsPath);
        if (raw === undefined) throw { code: 'FileNotFound' };
        return { mtime: 1, size: raw.length, type: 0, ctime: 1 };
      });
      mocks.vscode.workspace.fs.writeFile.mockImplementation(
        async (uri: { fsPath: string }, encoded: Uint8Array) => {
          files.set(uri.fsPath, new TextDecoder().decode(encoded));
        }
      );
      const { proxy, callbacks } = createProxy({
        server: callbackPart('server', { apiVersion: 2 }),
      });
      await proxy.handleRequest(makePayload(403, 'GET', '/varro/opencode-config'));
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(
        1,
        expect.objectContaining({
          id: 403,
          data: expect.objectContaining({
            agentModels: { review: { providerID: 'openai', modelID: local ? 'local' : 'hidden' } },
          }),
        })
      );
      await proxy.handleRequest(
        makePayload(404, 'POST', '/varro/opencode-config/model-routing', {
          target: 'agent',
          agentName: 'review',
          providerID: 'openai',
          modelID: 'new',
        })
      );
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(
        1,
        expect.objectContaining({
          id: 404,
          data: expect.objectContaining({
            agentModels: { review: { providerID: 'openai', modelID: 'new' } },
          }),
        })
      );
      const written = JSON.parse(files.get(target)!);
      expect(written.agents.review.model).toBe('openai/new');
      if (local) expect(written.agents.review.system).toBe('Keep this prompt');
      for (const [path, raw] of original) if (path !== target) expect(files.get(path)).toBe(raw);
      if (!local)
        expect(mocks.vscode.workspace.fs.createDirectory).toHaveBeenCalledWith(
          expect.objectContaining({ fsPath: '/repo/.opencode' })
        );
    }
  );

  it('updates model routing in the existing native v2 agent map', async () => {
    const configFile = serveWritableProjectConfig(
      JSON.stringify({
        agents: {
          review: { model: { providerID: 'openai', model: 'old' }, system: 'Keep this prompt' },
        },
      })
    );
    const { proxy } = createProxy({ server: callbackPart('server', { apiVersion: 2 }) });
    await proxy.handleRequest(
      makePayload(405, 'POST', '/varro/opencode-config/model-routing', {
        target: 'agent',
        agentName: 'review',
        providerID: 'openai',
        modelID: 'new',
      })
    );
    await proxy.handleRequest(
      makePayload(406, 'POST', '/varro/opencode-config/model-routing', {
        target: 'small_model',
        providerID: 'openai',
        modelID: 'small',
      })
    );
    expect(JSON.parse(configFile.raw)).toMatchObject({
      agents: {
        review: { model: 'openai/new', system: 'Keep this prompt' },
        title: { model: 'openai/small' },
      },
    });
    expect(JSON.parse(configFile.raw).agent).toBeUndefined();
    expect(JSON.parse(configFile.raw).small_model).toBeUndefined();
  });

  it.each([
    {
      version: 1,
      config: { small_model: 'p/small', agents: { title: { model: 'p/title' } } },
      old: 'small',
      assigned: { small_model: 'p/new', agents: { title: { model: 'p/title' } } },
      cleared: { agents: { title: { model: 'p/title' } } },
    },
    {
      version: 2,
      config: { small_model: 'p/small', agents: { title: { model: 'p/title' } } },
      old: 'title',
      assigned: { small_model: 'p/small', agents: { title: { model: 'p/new' } } },
      cleared: { small_model: 'p/small', agents: { title: {} } },
    },
    {
      version: 2,
      config: { small_model: 'p/small' },
      old: 'small',
      assigned: { small_model: 'p/new' },
      cleared: {},
    },
    {
      version: 2,
      config: { agent: { title: { model: 'p/title', prompt: 'Keep' } } },
      old: 'title',
      assigned: { agent: { title: { model: 'p/new', prompt: 'Keep' } } },
      cleared: { agent: { title: { prompt: 'Keep' } } },
    },
    {
      version: 2,
      config: {},
      old: null,
      assigned: { agents: { title: { model: 'p/new' } } },
      cleared: {},
    },
  ] as const)(
    'reads, assigns, and clears the model on V$version with $config',
    async ({ version, config, old, assigned, cleared }) => {
      const schema = { $schema: 'https://opencode.ai/config.json' };
      const configFile = serveWritableProjectConfig(JSON.stringify({ ...schema, ...config }));
      const { proxy, callbacks } = createProxy({
        server: callbackPart('server', { apiVersion: version }),
      });
      await proxy.handleRequest(makePayload(405, 'GET', '/varro/opencode-config'));
      expectLastApiResponse(callbacks, {
        id: 405,
        data: expect.objectContaining({ smallModel: old && { providerID: 'p', modelID: old } }),
      });
      const body = { target: 'small_model', providerID: 'p', modelID: 'new' };
      await proxy.handleRequest(
        makePayload(406, 'POST', '/varro/opencode-config/model-routing', body)
      );
      expect(JSON.parse(configFile.raw)).toEqual({ ...schema, ...assigned });
      await proxy.handleRequest(
        makePayload(407, 'POST', '/varro/opencode-config/model-routing', { ...body, unset: true })
      );
      expect(JSON.parse(configFile.raw)).toEqual({ ...schema, ...cleared });
      expectLastApiResponse(callbacks, {
        id: 407,
        data: expect.objectContaining({ smallModel: null, agentModels: {} }),
      });
    }
  );

  it.each([
    {
      target: 'small_model',
      config: { small_model: 'openai/small', agents: { build: { system: 'Keep this prompt' } } },
      expected: { agents: { build: { system: 'Keep this prompt' } } },
    },
    {
      target: 'agent',
      config: {
        agent: { review: { model: 'openai/small', prompt: 'Keep review' } },
        agents: { build: { system: 'Keep this prompt' } },
      },
      expected: {
        agent: { review: { prompt: 'Keep review' } },
        agents: { build: { system: 'Keep this prompt' } },
      },
    },
    {
      target: 'small_model',
      config: {
        agents: { title: { model: 'openai/small' } },
        agent: { build: { prompt: 'Keep' } },
      },
      expected: { agent: { build: { prompt: 'Keep' } } },
    },
  ])(
    'unsets $target from its original property in mixed-format model routing',
    async ({ target, config, expected }) => {
      const configFile = serveWritableProjectConfig(JSON.stringify(config));
      const { proxy, callbacks } = createProxy({
        server: callbackPart('server', { apiVersion: 2 }),
      });
      await proxy.handleRequest(
        makePayload(407, 'POST', '/varro/opencode-config/model-routing', {
          target,
          agentName: 'review',
          providerID: 'openai',
          modelID: 'small',
          unset: true,
        })
      );
      expectLastApiResponse(callbacks, {
        id: 407,
        data: expect.objectContaining({ smallModel: null, agentModels: {} }),
      });
      expect(JSON.parse(configFile.raw)).toEqual(expected);
    }
  );

  it('serializes concurrent project model routing updates across proxy instances', async () => {
    let raw = '{}\n';
    let synchronizedReads = 0;
    const initialReads = deferred<void>();
    mocks.vscode.workspace.fs.readFile.mockImplementation(async (uri: { fsPath: string }) => {
      if (uri.fsPath !== '/repo/opencode.json') throw { code: 'FileNotFound' };
      const snapshot = raw;
      if (synchronizedReads < 2) {
        synchronizedReads += 1;
        if (synchronizedReads === 2) initialReads.resolve();
        await initialReads.promise;
      }
      return new TextEncoder().encode(snapshot);
    });
    mocks.vscode.workspace.fs.stat.mockResolvedValue({
      mtime: 1,
      size: 3,
      type: 0,
      ctime: 1,
    });
    mocks.vscode.workspace.fs.writeFile.mockImplementation(
      async (_uri: { fsPath: string }, encoded: Uint8Array) => {
        raw = new TextDecoder().decode(encoded);
      }
    );
    const first = createProxy();
    const second = createProxy();

    await Promise.all([
      first.proxy.handleRequest(
        makePayload(401, 'POST', '/varro/opencode-config/model-routing', {
          target: 'small_model',
          providerID: 'openai',
          modelID: 'gpt-5-mini',
        })
      ),
      second.proxy.handleRequest(
        makePayload(402, 'POST', '/varro/opencode-config/model-routing', {
          target: 'agent',
          agentName: 'review',
          providerID: 'anthropic',
          modelID: 'claude-sonnet-4',
        })
      ),
    ]);

    expect(JSON.parse(raw)).toEqual({
      $schema: 'https://opencode.ai/config.json',
      small_model: 'openai/gpt-5-mini',
      agent: { review: { model: 'anthropic/claude-sonnet-4' } },
    });
    expect(mocks.vscode.workspace.fs.writeFile).toHaveBeenCalledTimes(2);
    expect(first.callbacks.postApiResponse).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ id: 401, data: expect.any(Object) })
    );
    expect(second.callbacks.postApiResponse).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ id: 402, data: expect.any(Object) })
    );
  });
});
