/* oxlint-disable anti-slop/no-module-mocking, anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion -- These fallback tests verify imported logging and malformed message payload handling. */
import { describe, expect, it, vi } from 'vitest';

import type { PermissionRule } from '../shared/opencode-types';
import { MAX_CLIPBOARD_IMAGES, MAX_CLIPBOARD_IMAGE_SIZE } from '../shared/protocol';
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
  return vi.fn<OpenCodeServer['request']>(async (method, path, body) => {
    const answer = routes.get(`${method} ${path}`);
    if (!answer) throw new Error(`Unexpected request ${method} ${path}`);
    return answer(body);
  });
}

function resolveToolAction(rules: PermissionRule[], tool: string) {
  return rules.findLast((rule) => rule.permission === '*' || rule.permission === tool)?.action;
}

describe('SessionTitleFallback', () => {
  const screenshot = {
    type: 'file',
    filename: 'Image 1',
    mime: 'image/png',
    url: 'data:image/png;base64,iVBORw0KGgo=',
  };

  it.each([
    ['Empty message', ''],
    ['New session', ''],
    ['Check this', 'Check this [Image 1] [Image 2]'],
    ['Screenshot review', 'Could you check these?'],
  ])(
    'names a v2 image chat titled "%s" using the original session context',
    async (title, caption) => {
      const named = { id: 'session-1', title: 'Staging and production server usage' };
      const request = serveTitleFlow('', {
        'GET /session/session-1': () => ({ id: 'session-1', title }),
        'GET /session/session-1/message?limit=20': () => [
          {
            info: { role: 'user' },
            parts: [
              { type: 'text', text: caption },
              screenshot,
              { ...screenshot, filename: 'Image 2' },
            ],
          },
          { info: { role: 'assistant' }, parts: [{ type: 'text', text: 'What should I check?' }] },
        ],
        'POST /api/session/session-1/generate': () => ({
          data: { text: JSON.stringify({ title: named.title }) },
        }),
        'PATCH /session/session-1': () => named,
      });
      const fallback = new SessionTitleFallback(
        { request, apiVersion: 2 },
        createHiddenSessions(),
        () => true
      );
      fallback.trackUntitledCreation('session-1');
      await expect(fallback.renameIfUntitled('session-1', '/repo')).resolves.toEqual(named);
      expect(request.mock.calls.filter(([method]) => method === 'POST')).toEqual([
        [
          'POST',
          '/api/session/session-1/generate',
          { prompt: expect.stringContaining('visible in the opening images') },
          expect.objectContaining({ directory: '/repo', signal: expect.any(AbortSignal) }),
        ],
      ]);
      expect(request).toHaveBeenCalledWith(
        'PATCH',
        '/session/session-1',
        { title: named.title },
        { directory: '/repo' }
      );
    }
  );

  it('considers a full set of images and the caption together in one v1 request', async () => {
    const images = Array.from({ length: MAX_CLIPBOARD_IMAGES }, (_, index) => ({
      ...screenshot,
      filename: `Image ${index + 1}`,
    }));
    const text = `Check this ${images.map(({ filename }) => `[${filename}]`).join(' ')}`;
    const request = serveTitleFlow('', {
      'GET /session/session-1': () => ({ id: 'session-1', title: 'Check this' }),
      'GET /session/session-1/message?limit=20': () => [
        {
          info: { role: 'user', model: { providerID: 'test', modelID: 'vision' } },
          parts: [{ type: 'text', text }, ...images],
        },
      ],
      'POST /session': () => ({ id: 'hidden-1' }),
      'POST /session/hidden-1/message': () => ({
        info: { structured: { title: 'Compare staging and production logs' } },
      }),
      'DELETE /session/hidden-1': () => true,
      'PATCH /session/session-1': () => ({
        id: 'session-1',
        title: 'Compare staging and production logs',
      }),
    });
    const fallback = new SessionTitleFallback(
      { request, apiVersion: 1 },
      createHiddenSessions(),
      () => true
    );
    fallback.trackUntitledCreation('session-1');
    await expect(fallback.renameIfUntitled('session-1')).resolves.toMatchObject({
      title: 'Compare staging and production logs',
    });
    const history = request.mock.calls.find(([, path]) => path.endsWith('/message?limit=20'));
    expect(history?.[3]?.maxResponseBytes).toBeGreaterThan(
      MAX_CLIPBOARD_IMAGES * Math.ceil(MAX_CLIPBOARD_IMAGE_SIZE / 3) * 4
    );
    expect(request.mock.calls.filter(([, path]) => path.endsWith('/message'))).toEqual([
      [
        'POST',
        '/session/hidden-1/message',
        expect.objectContaining({
          parts: [
            { type: 'text', text: expect.stringContaining('Caption: "Check this"') },
            ...images,
          ],
        }),
      ],
    ]);
  });

  it('sends only opening inline images to the original v1 model even without a text transcript', async () => {
    const model = { providerID: 'test', modelID: 'vision' };
    const second = { ...screenshot, filename: 'Image 2' };
    const request = serveTitleFlow('', {
      'GET /session/session-1': () => ({ id: 'session-1', title: 'Empty message' }),
      'GET /session/session-1/message?limit=20': () => [
        {
          info: { role: 'user', model },
          parts: [
            { type: 'text', text: '[Image 1] [Image 2]' },
            { type: 'text', text: 'Read file', synthetic: true },
            screenshot,
            { ...screenshot, url: 'file:///private/other.png' },
            second,
          ],
        },
        { info: { role: 'assistant' }, parts: [{ ...screenshot, filename: 'Output' }] },
      ],
      'GET /config': () => ({ small_model: 'test/text-only' }),
      'POST /session': () => ({ id: 'hidden-1' }),
      'POST /session/hidden-1/message': () => ({
        info: { structured: { title: 'Compare server usage' } },
      }),
      'DELETE /session/hidden-1': () => true,
      'PATCH /session/session-1': () => ({ id: 'session-1', title: 'Compare server usage' }),
    });
    const fallback = new SessionTitleFallback(
      { request, apiVersion: 1 },
      createHiddenSessions(),
      () => true
    );
    fallback.trackUntitledCreation('session-1');
    await expect(fallback.renameIfUntitled('session-1')).resolves.toMatchObject({
      title: 'Compare server usage',
    });
    expect(request).toHaveBeenCalledWith(
      'POST',
      '/session/hidden-1/message',
      expect.objectContaining({
        model,
        parts: [
          { type: 'text', text: expect.stringContaining('opening images') },
          screenshot,
          second,
        ],
      })
    );
    expect(request).toHaveBeenCalledWith('DELETE', '/session/hidden-1');
  });

  it('preserves "Empty message" when it describes a text prompt, even with a later image', async () => {
    const request = serveTitleFlow('', {
      'GET /session/session-1': () => ({ id: 'session-1', title: 'Empty message' }),
      'GET /session/session-1/message?limit=20': () => [
        { info: { role: 'user' }, parts: [{ type: 'text', text: 'Debug empty messages' }] },
        { info: { role: 'user' }, parts: [screenshot] },
      ],
    });
    const fallback = new SessionTitleFallback(
      { request, apiVersion: 2 },
      createHiddenSessions(),
      () => true
    );
    fallback.trackUntitledCreation('session-1');
    await expect(fallback.renameIfUntitled('session-1')).resolves.toBeNull();
    expect(request.mock.calls.filter(([method]) => method !== 'GET')).toEqual([]);
  });

  it.each(['existing', 'renamed'])('preserves a generic title for %s image chats', async (kind) => {
    const request = serveTitleFlow('', {
      'GET /session/session-1': () => ({ id: 'session-1', title: 'Screenshots' }),
      'GET /session/session-1/message?limit=20': () => [
        { info: { role: 'user' }, parts: [screenshot] },
      ],
      'POST /api/session/session-1/generate': () => ({
        data: { text: '{"title":"Server usage"}' },
      }),
    });
    const fallback = new SessionTitleFallback(
      { request, apiVersion: 2 },
      createHiddenSessions(),
      () => true
    );
    if (kind === 'renamed') {
      fallback.trackUntitledCreation('session-1');
      fallback.onExplicitRename('session-1');
    }
    await fallback.renameIfUntitled('session-1');
    expect(request.mock.calls.map(([method, path]) => `${method} ${path}`)).toEqual([
      'GET /session/session-1',
    ]);
  });

  it('does not repeatedly fetch text history for a generic title on idle', async () => {
    const request = serveTitleFlow('Check this', {
      'GET /session/session-1': () => ({ id: 'session-1', title: 'Check this' }),
    });
    const fallback = new SessionTitleFallback({ request }, createHiddenSessions(), () => true);
    fallback.trackUntitledCreation('session-1');
    await fallback.renameIfUntitled('session-1');
    await fallback.renameIfUntitled('session-1');
    expect(request.mock.calls.filter(([, path]) => path.includes('/message'))).toHaveLength(1);
  });

  it.each([
    ['Empty message', 'My custom title'],
    ['New session', 'Check this'],
  ])('keeps a rename from "%s" to "%s" during image title generation', async (original, chosen) => {
    let title = original;
    const request = serveTitleFlow('', {
      'GET /session/session-1': () => ({ id: 'session-1', title }),
      'GET /session/session-1/message?limit=20': () => [
        { info: { role: 'user' }, parts: [screenshot] },
      ],
      'POST /api/session/session-1/generate': () => {
        title = chosen;
        return { data: { text: '{"title":"Server usage"}' } };
      },
    });
    const fallback = new SessionTitleFallback(
      { request, apiVersion: 2 },
      createHiddenSessions(),
      () => true
    );
    fallback.trackUntitledCreation('session-1');
    await expect(fallback.renameIfUntitled('session-1')).resolves.toBeNull();
    expect(title).toBe(chosen);
    expect(request.mock.calls.some(([method]) => method === 'PATCH')).toBe(false);
  });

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
      expect(options, `${method} ${path}`).toMatchObject({ directory: '/session-workspace' });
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

  it("names a Claude chat with its subscription's Haiku", async () => {
    const generate = '/api/experimental/generate/text';
    const request = serveTitleFlow('Fix the parser', {
      'GET /session/session-1/message?limit=20': () => [
        {
          info: { role: 'user', model: { providerID: 'claude-agent', modelID: 'opus' } },
          parts: [{ type: 'text', text: 'Fix the parser' }],
        },
      ],
      'GET /config': () => ({}),
      'GET /config/providers': () => ({
        providers: [
          { id: 'openai', models: { 'gpt-6-luna': { name: 'GPT-6 Luna' } } },
          { id: 'claude-agent', models: { opus: {}, haiku: { name: 'Claude Haiku 5.5' } } },
        ],
      }),
      'GET /openapi.json': () => ({ paths: { [generate]: { post: {} } } }),
      [`POST ${generate}`]: () => ({ data: { text: '{"title":"Fix the Parser"}' } }),
      'PATCH /session/session-1': () => ({ id: 'session-1', title: 'Fix the Parser' }),
    });
    const fallback = new SessionTitleFallback(
      { request, apiVersion: 2 },
      createHiddenSessions(),
      () => true
    );

    await expect(fallback.renameIfUntitled('session-1')).resolves.toMatchObject({
      title: 'Fix the Parser',
    });
    expect(request).toHaveBeenCalledWith(
      'POST',
      generate,
      expect.objectContaining({
        model: { providerID: 'claude-agent', id: 'haiku', variant: undefined },
      }),
      expect.anything()
    );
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
      await vi.advanceTimersByTimeAsync(0);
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
