/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- These proxy tests deliberately exercise malformed HTTP payloads and partial VS Code and service boundaries. */
import {
  withSignal,
  serverWith,
  callbackPart,
  createProxy,
  expectApiResponse,
  makePayload,
} from '../../rest-proxy.test-support';
import { describe, expect, it, vi } from 'vitest';

describe('RestProxy providers', () => {
  it('routes provider limit request', async () => {
    const limitStatus = { providerID: 'openai', modelID: 'gpt-4', status: 'available' };
    const { proxy, callbacks } = createProxy({
      providerLimitService: { get: vi.fn(() => Promise.resolve(limitStatus)) } as never,
    });
    await proxy.handleRequest(
      makePayload(8, 'GET', '/varro/provider-limit?providerID=openai&modelID=gpt-4')
    );
    expect(callbacks.providerLimitService.get).toHaveBeenCalledWith('openai', 'gpt-4', '/repo');
    expectApiResponse(callbacks, { id: 8, data: limitStatus });
  });

  it('reads bounded startup addon failures only from the selected workspace', async () => {
    const request = vi.fn(async (_method: string, route: string) => ({
      data:
        route === '/api/mcp'
          ? [{ name: 'atlassian', status: { status: 'failed', error: 'Request timed out' } }]
          : [],
    }));
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2, request }),
    });
    await proxy.handleRequest(makePayload(80, 'GET', '/varro/startup-diagnostics'));
    expect(request).toHaveBeenCalledWith('GET', '/api/mcp', undefined, {
      directory: '/repo',
      signal: expect.any(AbortSignal),
    });
    expectApiResponse(callbacks, {
      id: 80,
      data: [{ kind: 'mcp', name: 'atlassian', timedOut: true }],
    });
  });

  it('keeps request settings out of the provider catalog sent to the webview', async () => {
    const provider = { id: 'openai', name: 'OpenAI', models: {} };
    const { proxy, callbacks } = createProxy({
      server: serverWith(
        vi.fn(async () => ({
          providers: [{ ...provider, settings: { apiKey: 'not-for-webview' } }],
          default: {},
        }))
      ),
    });
    await proxy.handleRequest(makePayload(10, 'GET', '/config/providers'));
    expectApiResponse(callbacks, { id: 10, data: { providers: [provider], default: {} } });
  });

  it('simulates no providers when flag is set', async () => {
    const { proxy, callbacks } = createProxy({ simulateNoProviders: true });
    await proxy.handleRequest(makePayload(9, 'GET', '/config/providers'));
    expectApiResponse(callbacks, { id: 9, data: { providers: [], default: {} } });
  });

  it('uses the effective OpenCode config when the default model endpoint is unsupported', async () => {
    const serverRequest = vi.fn((_method: string, path: string) => {
      if (path === '/model/default') return Promise.resolve('<!doctype html>');
      if (path === '/config?directory=%2Frepo') {
        return Promise.resolve({
          model: 'openai/gpt-5.6-sol',
          provider: { secret: { options: { apiKey: 'not-for-webview' } } },
        });
      }
      return Promise.resolve(undefined);
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(901, 'GET', '/model/default'));

    expect(serverRequest).toHaveBeenNthCalledWith(
      1,
      'GET',
      '/model/default',
      undefined,
      withSignal()
    );
    expect(serverRequest).toHaveBeenNthCalledWith(
      2,
      'GET',
      '/config?directory=%2Frepo',
      undefined,
      withSignal()
    );
    expectApiResponse(callbacks, {
      id: 901,
      data: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
    });
  });

  it('keeps a supported exact default model response without loading config', async () => {
    const serverRequest = vi.fn(() =>
      Promise.resolve({ providerID: 'anthropic', id: 'claude-current' })
    );
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(902, 'GET', '/model/default'));

    expect(serverRequest).toHaveBeenCalledTimes(1);
    expectApiResponse(callbacks, {
      id: 902,
      data: { providerID: 'anthropic', modelID: 'claude-current' },
    });
  });

  it('serves model catalog pricing through the host without forwarding to OpenCode', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({
        openai: { models: { 'gpt-6-astra': { cost: { input: 10, output: 50 } } } },
      })
    );
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(
      makePayload(25, 'GET', '/varro/model-pricing?providerID=openai&modelID=gpt-6-astra')
    );
    expectApiResponse(callbacks, { id: 25, data: { input: 10, output: 50 } });
    expect(callbacks.server.request).not.toHaveBeenCalled();
  });
});
