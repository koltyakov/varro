import { mocks, createProxy, expectApiResponse, makePayload } from '../../rest-proxy.test-support';
import { describe, expect, it, vi } from 'vitest';

import { RemoteImages } from '../../remote-images';
import { LocalImages } from '../../local-images';
describe('RestProxy images', () => {
  it('loads local images independently of remote-image settings without contacting the server', async () => {
    const { proxy, callbacks } = createProxy();
    const data = {
      url: 'data:image/webp;base64,AAAA',
      path: '/repo/chart.png',
      mime: 'image/webp',
    };
    const load = vi.spyOn(LocalImages.prototype, 'load').mockResolvedValue(data);
    try {
      await proxy.handleRequest(
        makePayload(99100, 'POST', '/varro/local-image', {
          path: 'file:///repo/chart.png',
          directory: '/repo',
          original: true,
        })
      );
      expect(load).toHaveBeenCalledWith('/repo/chart.png', '/repo', expect.any(AbortSignal), true);
      expectApiResponse(callbacks, { id: 99100, data });
      expect(callbacks.server.request).not.toHaveBeenCalled();
    } finally {
      load.mockRestore();
      proxy.dispose();
    }
  });

  it.each([
    { path: 'https://images.test/chart.png' },
    { path: 'file://network-host/chart.png' },
    { path: 'chart.png', directory: 42 },
    { path: 'chart.png', sessionID: 42 },
  ])('rejects malformed local-image requests before reading files: %j', async (body) => {
    const { proxy, callbacks } = createProxy();
    const load = vi.spyOn(LocalImages.prototype, 'load');
    try {
      await proxy.handleRequest(makePayload(99101, 'POST', '/varro/local-image', body));
      expect(load).not.toHaveBeenCalled();
      expectApiResponse(callbacks, {
        id: 99101,
        error: expect.stringContaining('Invalid local image'),
      });
    } finally {
      load.mockRestore();
      proxy.dispose();
    }
  });

  it('refuses remote-image requests when disabled without network or server access', async () => {
    const { proxy, callbacks } = createProxy();
    mocks.vscode.workspace.getConfiguration.mockReturnValueOnce({
      get: vi.fn<() => string | undefined>(() => undefined),
      inspect: vi.fn(() => ({ globalValue: 'off' })),
    });
    const load = vi.spyOn(RemoteImages.prototype, 'load');
    await proxy.handleRequest(
      makePayload(99001, 'POST', '/varro/remote-image', { url: 'https://images.test/a.png' })
    );
    expectApiResponse(callbacks, {
      id: 99001,
      error: 'Remote image loading is disabled in Varro settings',
    });
    expect(load).not.toHaveBeenCalled();
    expect(callbacks.server.request).not.toHaveBeenCalled();
    load.mockRestore();
    proxy.dispose();
  });

  it('requires on mode before admitting automatic image requests', async () => {
    const { proxy, callbacks } = createProxy();
    const load = vi.spyOn(RemoteImages.prototype, 'load');
    await proxy.handleRequest(
      makePayload(99003, 'POST', '/varro/remote-image', {
        url: 'https://images.test/a.png',
        automatic: true,
      })
    );
    expectApiResponse(callbacks, {
      id: 99003,
      error: 'Automatic remote image loading is disabled',
    });
    expect(load).not.toHaveBeenCalled();
    load.mockRestore();
    proxy.dispose();
  });

  it('admits automatic image requests in explicit on mode', async () => {
    const { proxy, callbacks } = createProxy();
    const config = {
      get: vi.fn<() => string | undefined>(() => undefined),
      inspect: vi.fn(() => ({ globalValue: 'on' })),
    };
    mocks.vscode.workspace.getConfiguration
      .mockReturnValueOnce(config)
      .mockReturnValueOnce(config)
      .mockReturnValueOnce(config)
      .mockReturnValueOnce(config);
    const data = { url: 'data:image/webp;base64,AAAA', hostname: 'images.test' };
    const load = vi.spyOn(RemoteImages.prototype, 'load').mockResolvedValue(data);
    await proxy.handleRequest(
      makePayload(99004, 'POST', '/varro/remote-image', {
        url: 'https://images.test/a.png',
        automatic: true,
      })
    );
    expectApiResponse(callbacks, { id: 99004, data });
    load.mockRestore();
    proxy.dispose();
  });

  it('handles a manually admitted remote-image request locally', async () => {
    const { proxy, callbacks } = createProxy();
    const config = {
      get: vi.fn<() => string | undefined>(() => undefined),
      inspect: vi.fn(() => ({ globalValue: 'ask' })),
    };
    mocks.vscode.workspace.getConfiguration
      .mockReturnValueOnce(config)
      .mockReturnValueOnce(config)
      .mockReturnValueOnce(config)
      .mockReturnValueOnce(config);
    const data = { url: 'data:image/webp;base64,AAAA', hostname: 'images.test' };
    const load = vi.spyOn(RemoteImages.prototype, 'load').mockResolvedValue(data);
    await proxy.handleRequest(
      makePayload(99002, 'POST', '/varro/remote-image', { url: 'https://images.test/a.png' })
    );
    expectApiResponse(callbacks, { id: 99002, data });
    expect(load).toHaveBeenCalledWith('https://images.test/a.png', expect.any(AbortSignal));
    expect(callbacks.server.request).not.toHaveBeenCalled();
    load.mockRestore();
    proxy.dispose();
  });
});
