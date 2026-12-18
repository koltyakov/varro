import { describe, expect, it, vi } from 'vitest';
import { tryGenerateOneShot } from './one-shot-generation';

const specification = { paths: { '/api/experimental/generate': { post: {} } } };
const input = () => ({
  prompt: 'Return JSON',
  model: { providerID: 'test', modelID: 'small', variant: 'none' },
  directory: '/fixture',
  signal: new AbortController().signal,
});

describe('one-shot generation dispatch', () => {
  it.each([false, true])(
    'prefers the text route when the legacy alias exists: %s',
    async (legacy) => {
      const paths = {
        '/api/experimental/generate/text': { post: {} },
      };
      if (legacy) Object.assign(paths, specification.paths);
      const request = vi
        .fn()
        .mockResolvedValueOnce({
          paths,
        })
        .mockResolvedValueOnce({ data: { text: 'Done' } });
      expect(await tryGenerateOneShot({ apiVersion: 2, request }, input())).toEqual({
        text: 'Done',
      });
      expect(request.mock.calls[1]?.[1]).toBe('/api/experimental/generate/text');
    }
  );
  it('does not retry through the legacy alias after a canonical-route failure', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        paths: {
          ...specification.paths,
          '/api/experimental/generate/text': { post: {} },
        },
      })
      .mockRejectedValueOnce(new Error('503 Provider failed'));
    await expect(tryGenerateOneShot({ apiVersion: 2, request }, input())).rejects.toThrow('503');
    expect(request).toHaveBeenCalledTimes(2);
  });
  it.each(['400 Model unavailable: test/small', '404 Model not found: test/small'])(
    'falls back only for the exact selected model admission error %s',
    async (message) => {
      const request = vi
        .fn()
        .mockResolvedValueOnce(specification)
        .mockRejectedValueOnce(new Error(message));
      expect(await tryGenerateOneShot({ apiVersion: 2, request }, input())).toBeNull();
      expect(request).toHaveBeenCalledTimes(2);
    }
  );
  it('cancels a cold-model lookup before it can resubmit the prompt', async () => {
    const controller = new AbortController();
    const request = vi
      .fn()
      .mockResolvedValueOnce(specification)
      .mockRejectedValueOnce(new Error('400 Model unavailable: test/small'))
      .mockImplementationOnce(async () => {
        controller.abort();
        return { data: [{ providerID: 'test', id: 'small' }] };
      });
    await expect(
      tryGenerateOneShot(
        { apiVersion: 2, request },
        {
          ...input(),
          signal: controller.signal,
          retryModelAdmission: { baseDirectory: '/base', isCurrent: async () => true },
        }
      )
    ).rejects.toThrow();
    expect(request.mock.calls.map(([method]) => method)).toEqual(['GET', 'POST', 'GET']);
  });
  it('marks discovery, admission retry and generation requests as quiet failures', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(specification)
      .mockRejectedValueOnce(new Error('404 Model not found: test/small'))
      .mockResolvedValueOnce({ data: [{ providerID: 'test', id: 'small' }] })
      .mockResolvedValueOnce({ data: { text: 'Done' } });
    expect(
      await tryGenerateOneShot(
        { apiVersion: 2, request },
        {
          ...input(),
          quietFailures: true,
          retryModelAdmission: { baseDirectory: '/base', isCurrent: async () => true },
        }
      )
    ).toEqual({ text: 'Done' });
    expect(request.mock.calls.map(([method, path]) => `${method} ${path}`)).toEqual([
      'GET /openapi.json',
      'POST /api/experimental/generate',
      'GET /api/model?types=chat',
      'POST /api/experimental/generate',
    ]);
    for (const call of request.mock.calls)
      expect(call[3]).toEqual(expect.objectContaining({ quietFailures: true }));
  });
  it('rejects malformed output without offering another generation', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(specification)
      .mockResolvedValueOnce({ data: { text: 42 } });
    await expect(tryGenerateOneShot({ apiVersion: 2, request }, input())).rejects.toThrow(
      'invalid one-shot'
    );
    expect(request).toHaveBeenCalledTimes(2);
  });
  it('does no request on v1 and no generation without the advertised operation', async () => {
    const request = vi.fn(async () => ({ paths: {} }));
    expect(await tryGenerateOneShot({ apiVersion: 1, request }, input())).toBeNull();
    expect(request).not.toHaveBeenCalled();
    expect(await tryGenerateOneShot({ apiVersion: 2, request }, input())).toBeNull();
    expect(request).toHaveBeenCalledOnce();
  });
  it('preserves model, variant, directory and cancellation, without creating sessions', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(specification)
      .mockResolvedValueOnce({ data: { text: '{"title":"Test"}' } });
    const options = input();
    expect(await tryGenerateOneShot({ apiVersion: 2, request }, options)).toEqual({
      text: '{"title":"Test"}',
    });
    expect(request).toHaveBeenLastCalledWith(
      'POST',
      '/api/experimental/generate',
      { prompt: options.prompt, model: { providerID: 'test', id: 'small', variant: 'none' } },
      { directory: '/fixture', signal: options.signal }
    );
    expect(request).toHaveBeenCalledTimes(2);
  });
  it.each([
    '401 Unauthorized',
    '503 Unavailable',
    'Request timed out',
    '404 Model not found',
    '404 Model not found: test/other',
    '502 Model not found: test/small',
  ])('does not offer a fallback after generation rejects with %s', async (message) => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(specification)
      .mockRejectedValueOnce(new Error(message));
    await expect(
      tryGenerateOneShot(
        { apiVersion: 2, request },
        {
          ...input(),
          retryModelAdmission: { baseDirectory: '/base', isCurrent: async () => true },
        }
      )
    ).rejects.toThrow(message);
    expect(request).toHaveBeenCalledTimes(2);
  });
  it.each(['400 Model unavailable: test/small', '404 Model not found: test/small'])(
    'does not fall back for a model admission error without an explicit model: %s',
    async (message) => {
      const request = vi
        .fn()
        .mockResolvedValueOnce(specification)
        .mockRejectedValueOnce(new Error(message));
      await expect(
        tryGenerateOneShot({ apiVersion: 2, request }, { ...input(), model: null })
      ).rejects.toThrow(message);
      expect(request).toHaveBeenCalledTimes(2);
    }
  );
  it('does not admit generation after cancellation during capability discovery', async () => {
    const controller = new AbortController();
    const request = vi.fn(async () => {
      controller.abort();
      return specification;
    });
    await expect(
      tryGenerateOneShot({ apiVersion: 2, request }, { ...input(), signal: controller.signal })
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledOnce();
  });
});
