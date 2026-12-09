/* oxlint-disable anti-slop/no-module-mocking, anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion -- These fallback tests verify imported logging and malformed message payload handling. */
import { describe, expect, it, vi } from 'vitest';

import type { PermissionRule } from '../shared/opencode-types';
import type { OpenCodeServer } from './server';
import * as extensionConfig from './extension-config';
import { configurePromptTrace } from './prompt-trace';

const mocks = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('./logger', () => ({ logger: mocks.logger }));

import { HiddenSessionManager } from './hidden-session-manager';
import { SessionTitleFallback } from './session-title-fallback';

type HiddenSessionActions = Pick<
  HiddenSessionManager,
  'registerPendingTitle' | 'forgetPendingTitle' | 'hide' | 'unhide' | 'retainUntilDeleted'
>;

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function createHiddenSessions() {
  const actions = {
    registerPendingTitle: vi.fn<HiddenSessionActions['registerPendingTitle']>(),
    forgetPendingTitle: vi.fn<HiddenSessionActions['forgetPendingTitle']>(),
    hide: vi.fn<HiddenSessionActions['hide']>(),
    unhide: vi.fn<HiddenSessionActions['unhide']>(),
    retainUntilDeleted: vi.fn<HiddenSessionActions['retainUntilDeleted']>(),
  } satisfies HiddenSessionActions;
  return Object.assign(new HiddenSessionManager(), actions);
}

/** A response body, a pending response, or `true`/`false` for a deletion. */
type Answer = (body: unknown) => object | boolean;

/**
 * OpenCode answering the title flow for the untitled `session-1` with one user prompt. It answers
 * only those two reads and the listed `METHOD path` requests; any other request fails.
 */
function serveTitleFlow(prompt: string, answers: Record<string, Answer>) {
  const routes = new Map<string, Answer>([
    ['GET /session/session-1', () => ({ id: 'session-1', title: 'New session' })],
    [
      'GET /session/session-1/message?limit=20',
      () => [{ info: { role: 'user' }, parts: [{ type: 'text', text: prompt }] }],
    ],
    ...Object.entries(answers),
  ]);
  return vi.fn(async (method: string, path: string, body?: unknown, _options?: unknown) => {
    const answer = routes.get(`${method} ${path}`);
    if (!answer) throw new Error(`Unexpected request ${method} ${path}`);
    return answer(body);
  });
}

function resolveToolAction(rules: PermissionRule[], tool: string) {
  return rules.findLast((rule) => rule.permission === '*' || rule.permission === tool)?.action;
}

describe('SessionTitleFallback', () => {
  it.each([false, true])(
    'traces the source conversation for title generation, stateless=%s',
    async (native) => {
      const trace = vi.spyOn(extensionConfig, 'readPromptTrace').mockReturnValue(true);
      configurePromptTrace(extensionConfig.readPromptTrace);
      const request = vi.fn<OpenCodeServer['request']>(async (method, path) => {
        if (path === '/session/session-1')
          return { id: 'session-1', title: method === 'PATCH' ? 'Fix Parser' : 'New session' };
        if (path.endsWith('/message?limit=20'))
          return [{ info: { role: 'user' }, parts: [{ type: 'text', text: 'Fix parser' }] }];
        if (path === '/config') return { small_model: 'test/small' };
        if (path === '/openapi.json')
          return { paths: { '/api/experimental/generate': { post: {} } } };
        if (path === '/api/experimental/generate')
          return { data: { text: '{"title":"Fix Parser"}' } };
        if (path === '/session' && method === 'POST') return { id: 'hidden-1' };
        if (path === '/session/hidden-1/message')
          return { info: { structured: { title: 'Fix Parser' } } };
        if (path === '/session/hidden-1' && method === 'DELETE') return true;
        throw new Error(`Unexpected request ${method} ${path}`);
      });
      try {
        const service = new SessionTitleFallback(
          { request, apiVersion: native ? 2 : 1 },
          createHiddenSessions(),
          () => true
        );
        expect(await service.renameIfUntitled('session-1', '/repo')).toMatchObject({
          title: 'Fix Parser',
        });
        expect(request).toHaveBeenCalledWith(
          'POST',
          native ? '/api/experimental/generate' : '/session/hidden-1/message',
          expect.objectContaining({
            [native ? 'prompt' : 'system']: expect.stringMatching(
              /^VARRO_TRACE_V1 \{"purpose":"session-title","sessionID":"session-1","rootSessionID":"session-1"/
            ),
          }),
          expect.any(Object)
        );
      } finally {
        trace.mockRestore();
        configurePromptTrace(() => false);
      }
    }
  );

  it('uses advertised v2 stateless generation without creating a title session', async () => {
    const hidden = createHiddenSessions();
    const request = vi.fn(async (method: string, path: string) => {
      if (path === '/session/session-1')
        return { id: 'session-1', title: method === 'PATCH' ? 'Fix Build Errors' : 'New session' };
      if (path.endsWith('/message?limit=20'))
        return [{ info: { role: 'user' }, parts: [{ type: 'text', text: 'Fix build errors' }] }];
      if (path === '/config') return { small_model: 'test/small' };
      if (path === '/openapi.json')
        return { paths: { '/api/experimental/generate': { post: {} } } };
      if (path === '/api/experimental/generate')
        return { data: { text: '{"title":"Fix Build Errors"}' } };
      throw new Error(`Unexpected request ${method} ${path}`);
    });
    const fallback = new SessionTitleFallback({ request, apiVersion: 2 }, hidden, () => true);
    expect(await fallback.renameIfUntitled('session-1')).toEqual({
      id: 'session-1',
      title: 'Fix Build Errors',
    });
    expect(hidden.registerPendingTitle).not.toHaveBeenCalled();
    expect(
      request.mock.calls
        .filter(([method]) => method === 'POST')
        .map(([method, path]) => [method, path])
    ).toEqual([['POST', '/api/experimental/generate']]);
  });
  it('scopes the rename and helper flow to the session workspace', async () => {
    const request = serveTitleFlow('Fix workspace title routing', {
      'GET /config': () => ({}),
      'GET /config/providers': () => ({ providers: [] }),
      'POST /session': () => ({ id: 'hidden-1' }),
      'POST /session/hidden-1/message': () => ({
        info: { structured: { title: 'Fix Workspace Title Routing' } },
      }),
      'PATCH /session/session-1': () => ({ id: 'session-1', title: 'Fix Workspace Title Routing' }),
      'DELETE /session/hidden-1': () => true,
    });
    const fallback = new SessionTitleFallback({ request }, createHiddenSessions(), () => true);

    await fallback.renameIfUntitled('session-1', '/session-workspace');

    for (const [method, path, _body, options] of request.mock.calls) {
      expect(options, `${method} ${path}`).toEqual({ directory: '/session-workspace' });
    }
  });

  it('renames placeholder sessions from a hidden generated title', async () => {
    const request = serveTitleFlow('Fix the failing build command', {
      'POST /session': (body) => {
        expect(body).toMatchObject({ title: 'Varro session title fallback: session-1' });
        return { id: 'hidden-1' };
      },
      'GET /config': () => ({ small_model: 'openai/gpt-4o-mini' }),
      'POST /session/hidden-1/message': (body) => {
        expect(body).toMatchObject({ model: { providerID: 'openai', modelID: 'gpt-4o-mini' } });
        return { info: { structured: { title: 'Fix Failing Build' } } };
      },
      'PATCH /session/session-1': (body) => {
        expect(body).toEqual({ title: 'Fix Failing Build' });
        return { id: 'session-1', title: 'Fix Failing Build' };
      },
      'DELETE /session/hidden-1': () => true,
    });

    const hiddenSessions = new HiddenSessionManager();
    const fallback = new SessionTitleFallback({ request }, hiddenSessions, () => true);

    await expect(fallback.renameIfUntitled('session-1')).resolves.toEqual({
      id: 'session-1',
      title: 'Fix Failing Build',
    });
    expect(hiddenSessions.isHidden('hidden-1')).toBe(true);
    hiddenSessions.observeEvent({
      type: 'session.updated',
      properties: { info: { id: 'hidden-1', title: 'Queued helper update' } },
    });
    expect(hiddenSessions.isHidden('hidden-1')).toBe(true);
    hiddenSessions.observeEvent({
      type: 'session.deleted',
      properties: { info: { id: 'hidden-1' } },
    });
    expect(hiddenSessions.isHidden('hidden-1')).toBe(false);
    expect(request).toHaveBeenCalledWith('DELETE', '/session/hidden-1');
  });

  it.each(['false response', 'rejected request'] as const)(
    'keeps a title helper session hidden after a %s deletion',
    async (failure) => {
      const request = serveTitleFlow('Keep failed cleanup hidden', {
        'POST /session': () => ({ id: 'hidden-failed-delete' }),
        'GET /config': () => ({}),
        'POST /session/hidden-failed-delete/message': () => ({
          info: { structured: { title: 'Keep Failed Cleanup Hidden' } },
        }),
        'DELETE /session/hidden-failed-delete': () => {
          if (failure === 'rejected request') throw new Error('delete failed');
          return false;
        },
        'PATCH /session/session-1': () => ({
          id: 'session-1',
          title: 'Keep Failed Cleanup Hidden',
        }),
      });
      const hiddenSessions = createHiddenSessions();
      const fallback = new SessionTitleFallback({ request }, hiddenSessions, () => true);

      await fallback.renameIfUntitled('session-1');

      expect(hiddenSessions.hide).toHaveBeenCalledWith('hidden-failed-delete');
      expect(hiddenSessions.unhide).not.toHaveBeenCalled();
      expect(hiddenSessions.retainUntilDeleted).not.toHaveBeenCalled();
    }
  );

  it('allows only the StructuredOutput synthetic tool in deny-all title sessions', async () => {
    let permissionRules: PermissionRule[] = [];
    const request = serveTitleFlow('Fix helper tool permissions', {
      'POST /session': (body) => {
        permissionRules = (body as { permission: PermissionRule[] }).permission;
        return { id: 'hidden-1' };
      },
      'GET /config': () => ({}),
      'POST /session/hidden-1/message': () => ({
        info: { structured: { title: 'Fix Helper Permissions' } },
      }),
      'PATCH /session/session-1': () => ({ id: 'session-1', title: 'Fix Helper Permissions' }),
      'DELETE /session/hidden-1': () => true,
    });
    const fallback = new SessionTitleFallback({ request }, createHiddenSessions(), () => true);

    await fallback.renameIfUntitled('session-1');

    expect([
      resolveToolAction(permissionRules, 'StructuredOutput'),
      resolveToolAction(permissionRules, 'unknown_custom_tool'),
      resolveToolAction(permissionRules, 'mcp_database_query'),
    ]).toEqual(['allow', 'deny', 'deny']);
    expect(permissionRules.slice(-2)).toEqual([
      { permission: '*', pattern: '*', action: 'deny' },
      { permission: 'StructuredOutput', pattern: '*', action: 'allow' },
    ]);
  });

  it('does not overwrite a session OpenCode renamed while the fallback was generating', async () => {
    let realSessionReads = 0;
    const request = serveTitleFlow('Add dark mode', {
      'GET /session/session-1': () => {
        realSessionReads += 1;
        return {
          id: 'session-1',
          title: realSessionReads === 1 ? 'New session' : 'OpenCode Title',
        };
      },
      'POST /session': () => ({ id: 'hidden-1' }),
      'GET /config': () => ({}),
      'POST /session/hidden-1/message': () => ({
        info: { structured: { title: 'Add Dark Mode' } },
      }),
      'DELETE /session/hidden-1': () => true,
    });

    const fallback = new SessionTitleFallback({ request }, createHiddenSessions(), () => true);

    await expect(fallback.renameIfUntitled('session-1')).resolves.toBeNull();
    expect(request).not.toHaveBeenCalledWith('PATCH', '/session/session-1', expect.anything());
  });

  it('uses the current session model without reasoning when no small model is configured', async () => {
    const request = serveTitleFlow('Fix current model routing', {
      'GET /session/session-1/message?limit=20': () => [
        {
          info: {
            role: 'user',
            model: { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'high' },
          },
          parts: [{ type: 'text', text: 'Fix current model routing' }],
        },
      ],
      'POST /session': () => ({ id: 'hidden-1' }),
      'GET /config': () => ({}),
      'GET /config/providers': () => ({
        providers: [
          {
            id: 'openai',
            models: {
              'gpt-5.6-sol': {
                variants: {
                  none: { reasoningEffort: 'none' },
                  low: { reasoningEffort: 'low' },
                  high: { reasoningEffort: 'high' },
                },
              },
            },
          },
        ],
      }),
      'POST /session/hidden-1/message': (body) => {
        expect(body).toMatchObject({
          model: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
          variant: 'none',
        });
        return { info: { structured: { title: 'Fix Current Model Routing' } } };
      },
      'PATCH /session/session-1': () => ({ id: 'session-1', title: 'Fix Current Model Routing' }),
      'DELETE /session/hidden-1': () => true,
    });

    const fallback = new SessionTitleFallback({ request }, createHiddenSessions(), () => true);

    await expect(fallback.renameIfUntitled('session-1')).resolves.toEqual({
      id: 'session-1',
      title: 'Fix Current Model Routing',
    });
  });

  it('does nothing when fallback renaming is disabled', async () => {
    const request = vi.fn();
    const hiddenSessions = createHiddenSessions();
    const fallback = new SessionTitleFallback({ request }, hiddenSessions, () => false);

    await expect(fallback.renameIfUntitled('session-1')).resolves.toBeNull();
    expect(request).not.toHaveBeenCalled();
    expect(hiddenSessions.registerPendingTitle).not.toHaveBeenCalled();
  });

  it('skips generation when OpenCode already supplied a title', async () => {
    const request = vi.fn().mockResolvedValue({ id: 'session-1', title: 'Fix parser errors' });
    const fallback = new SessionTitleFallback({ request }, createHiddenSessions(), () => true);

    await expect(fallback.renameIfUntitled('session-1')).resolves.toBeNull();
    expect(request.mock.calls).toEqual([['GET', '/session/session-1']]);
  });

  it('counts only generation attempts toward the two-attempt limit', async () => {
    let enabled = false;
    const request = vi.fn(async (method: string, path: string) => {
      if (path === '/session/session-1') return { id: 'session-1', title: 'New session' };
      if (path.endsWith('/message?limit=20'))
        return [{ info: { role: 'user' }, parts: [{ type: 'text', text: 'Fix parser errors' }] }];
      if (path === '/session' && method === 'POST') throw new Error('Generation unavailable');
      throw new Error(`Unexpected request ${method} ${path}`);
    });
    const fallback = new SessionTitleFallback({ request }, createHiddenSessions(), () => enabled);

    await fallback.renameIfUntitled('session-1');
    await fallback.renameIfUntitled('session-1');
    enabled = true;
    await fallback.renameIfUntitled('session-1');
    await fallback.renameIfUntitled('session-1');
    await fallback.renameIfUntitled('session-1');

    expect(request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(2);
  });

  it('does not let a timed-out title generation PATCH over a retry', async () => {
    vi.useFakeTimers();
    try {
      const firstTitle = deferred<unknown>();
      let hiddenSessionCount = 0;
      const request = serveTitleFlow('Fix timeout races', {
        'POST /session': () => {
          hiddenSessionCount += 1;
          return { id: `hidden-${hiddenSessionCount}` };
        },
        'GET /config': () => ({}),
        'POST /session/hidden-1/message': () => firstTitle.promise,
        'POST /session/hidden-2/message': () => ({
          info: { structured: { title: 'Retry Title' } },
        }),
        'DELETE /session/hidden-1': () => true,
        'DELETE /session/hidden-2': () => true,
        'PATCH /session/session-1': (body) => ({
          id: 'session-1',
          title: (body as { title: string }).title,
        }),
      });
      const fallback = new SessionTitleFallback({ request }, createHiddenSessions(), () => true);

      const timedOut = fallback.renameIfUntitled('session-1');
      for (let index = 0; index < 10; index += 1) await Promise.resolve();
      expect(request).toHaveBeenCalledWith('POST', '/session/hidden-1/message', expect.anything());
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(timedOut).resolves.toBeNull();

      await expect(fallback.renameIfUntitled('session-1')).resolves.toEqual({
        id: 'session-1',
        title: 'Retry Title',
      });
      firstTitle.resolve({ info: { structured: { title: 'Late Title' } } });
      for (let index = 0; index < 5; index += 1) await Promise.resolve();

      expect(request).toHaveBeenCalledWith('DELETE', '/session/hidden-1');
      expect(request).toHaveBeenCalledWith('DELETE', '/session/hidden-2');
      expect(request.mock.calls.filter(([method]) => method === 'PATCH')).toEqual([
        ['PATCH', '/session/session-1', { title: 'Retry Title' }],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('deletes a hidden title session created after the attempt times out', async () => {
    vi.useFakeTimers();
    try {
      const hiddenSession = deferred<unknown>();
      const hiddenSessions = createHiddenSessions();
      const request = serveTitleFlow('Clean up hidden sessions', {
        'POST /session': () => hiddenSession.promise,
        'DELETE /session/hidden-late': () => true,
      });
      const fallback = new SessionTitleFallback({ request }, hiddenSessions, () => true);

      const timedOut = fallback.renameIfUntitled('session-1');
      for (let index = 0; index < 5; index += 1) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(timedOut).resolves.toBeNull();
      expect(hiddenSessions.forgetPendingTitle).toHaveBeenCalledWith(
        'Varro session title fallback: session-1'
      );

      hiddenSession.resolve({ id: 'hidden-late' });
      for (let index = 0; index < 10; index += 1) await Promise.resolve();

      expect(hiddenSessions.hide).toHaveBeenCalledWith('hidden-late');
      expect(request).toHaveBeenCalledWith('DELETE', '/session/hidden-late');
      expect(request.mock.calls.some(([method]) => method === 'PATCH')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
