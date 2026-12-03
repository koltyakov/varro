/* oxlint-disable anti-slop/no-module-mocking, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type -- These tests verify provider adapter imports and deliberately pass malformed external response payloads. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FsPromisesModule from 'fs/promises';
import type * as ProviderLimitsModule from './provider-limits';
import type * as ProviderLimitModule from './util/provider-limit';
import type { ProviderLimitStatus } from '../shared/protocol';

const mocks = vi.hoisted(() => ({
  readFileMock: vi.fn(),
  readV2AuthStoreMock: vi.fn(),
  extractOpenCodeConsoleLimitMock: vi.fn(),
  extractOpenCodeProviderLimitMock: vi.fn(),
  fetchProviderLimitFromAdapterMock: vi.fn(),
  getOpenCodeAuthFilePathMock: vi.fn(() => '/home/test/.local/share/opencode/auth.json'),
  parseProviderAuthStoreMock: vi.fn((_raw: string) => ({})),
}));

vi.mock('./provider-v2-auth-store', () => ({
  readOpenCodeV2AuthStore: mocks.readV2AuthStoreMock,
}));

vi.mock('fs/promises', async () => {
  const actual = await vi.importActual<typeof FsPromisesModule>('fs/promises');
  return {
    ...actual,
    readFile: mocks.readFileMock,
  };
});

vi.mock('./util/provider-limit', async () => {
  const actual = await vi.importActual<typeof ProviderLimitModule>('./util/provider-limit');
  return {
    ...actual,
    extractOpenCodeConsoleLimit: mocks.extractOpenCodeConsoleLimitMock,
    extractOpenCodeProviderLimit: mocks.extractOpenCodeProviderLimitMock,
    getOpenCodeAuthFilePath: mocks.getOpenCodeAuthFilePathMock,
    parseProviderAuthStore: mocks.parseProviderAuthStoreMock,
  };
});

vi.mock('./provider-limits', async () => {
  const actual = await vi.importActual<typeof ProviderLimitsModule>('./provider-limits');
  return {
    ...actual,
    fetchProviderLimitFromAdapter: mocks.fetchProviderLimitFromAdapterMock,
  };
});

import { ProviderLimitService } from './provider-limit-service';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createServer() {
  return {
    request: vi.fn<(method: string, path: string, body?: unknown) => Promise<unknown>>(
      async (_method: string, path: string, _body?: unknown) => {
        if (path === '/config/providers') {
          return { providers: [{ id: 'openai', models: { 'gpt-5.4': {} } }] };
        }
        if (path === '/experimental/console') {
          throw new Error('console unavailable');
        }
        throw new Error(`Unexpected path: ${path}`);
      }
    ),
  };
}

function createProviderServer(providers: Array<{ id: string; models: Record<string, unknown> }>) {
  return {
    request: vi.fn<(method: string, path: string, body?: unknown) => Promise<unknown>>(
      async (_method: string, path: string, _body?: unknown) => {
        if (path === '/config/providers') {
          return { providers };
        }
        if (path === '/experimental/console') {
          throw new Error('console unavailable');
        }
        throw new Error(`Unexpected path: ${path}`);
      }
    ),
  };
}

function createStatus(status: ProviderLimitStatus['status']): ProviderLimitStatus {
  if (status === 'available') {
    return {
      providerID: 'openai',
      modelID: 'gpt-5.4',
      status,
      source: 'opencode',
      checkedAt: Date.now(),
      note: 'cached status',
      windows: [
        {
          id: 'requests',
          label: 'Requests',
          unit: 'requests',
          remaining: 5,
          limit: 10,
          resetAt: null,
        },
      ],
    };
  }

  return {
    providerID: 'openai',
    modelID: 'gpt-5.4',
    status,
    source: 'provider',
    checkedAt: Date.now(),
    note:
      status === 'unsupported'
        ? 'No zero-cost provider quota endpoint is known for this provider'
        : 'Failed to poll the provider metadata endpoint',
  };
}

describe('ProviderLimitService', () => {
  it.each([1, 2] as const)(
    'does not read local credentials for a v%s Docker port',
    async (apiVersion) => {
      const server = {
        ...createServer(),
        apiVersion,
        url: 'http://127.0.0.1:4096',
        isAttachOnly: true,
      };
      const service = new ProviderLimitService(server);
      await expect(service.get('anthropic', 'claude-sonnet-4')).resolves.toMatchObject({
        status: 'unsupported',
        note: expect.stringContaining('attach-only mode'),
      });
      expect(mocks.readFileMock).not.toHaveBeenCalled();
      expect(mocks.readV2AuthStoreMock).not.toHaveBeenCalled();
      expect(mocks.fetchProviderLimitFromAdapterMock).not.toHaveBeenCalled();
      if (apiVersion === 1) expect(server.request).not.toHaveBeenCalled();
      else
        expect(server.request).toHaveBeenCalledWith(
          'GET',
          '/config/providers',
          undefined,
          expect.anything()
        );
      service.dispose();
    }
  );

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-30T00:00:00.000Z'));
    mocks.readFileMock.mockResolvedValue('{}');
    mocks.readV2AuthStoreMock.mockResolvedValue({});
    mocks.extractOpenCodeProviderLimitMock.mockReturnValue(null);
    mocks.extractOpenCodeConsoleLimitMock.mockReturnValue(null);
    mocks.fetchProviderLimitFromAdapterMock.mockResolvedValue(null);
    mocks.parseProviderAuthStoreMock.mockReturnValue({});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([false, true])(
    'uses native Console limits without local credentials, attach-only=%s',
    async (isAttachOnly) => {
      const server = { ...createServer(), apiVersion: 2 as const, isAttachOnly };
      server.request.mockImplementation(async (_method, path) => {
        if (path === '/config/providers') return { providers: [{ id: 'opencode-go', models: {} }] };
        if (path === '/api/experimental/usage/limits')
          return {
            data: {
              workspace: { id: 'org_test', name: 'Team' },
              budgets: [],
              go: Object.fromEntries(
                ['rolling', 'weekly', 'monthly'].map((key) => [
                  key,
                  { percent: 25, limited: false, resetsAt: 2000 },
                ])
              ),
            },
          };
        throw new Error(`Unexpected path: ${path}`);
      });
      const service = new ProviderLimitService(server);
      expect(await service.get('opencode-go', 'chat', '/workspace')).toMatchObject({
        status: 'available',
        source: 'opencode',
        planName: 'Go',
        windows: [
          { id: 'five_hour', remaining: 75 },
          { id: 'weekly', remaining: 75 },
          { id: 'monthly', remaining: 75 },
        ],
      });
      expect(mocks.readV2AuthStoreMock).not.toHaveBeenCalled();
      expect(mocks.readFileMock).not.toHaveBeenCalled();
      expect(mocks.fetchProviderLimitFromAdapterMock).not.toHaveBeenCalled();
      expect(server.request).toHaveBeenCalledWith(
        'GET',
        '/api/experimental/usage/limits',
        undefined,
        expect.objectContaining({ directory: '/workspace' })
      );
      service.dispose();
    }
  );

  it.each([
    '401 Unauthorized',
    '503 unavailable',
    '404 Location not found: /missing',
    'malformed',
    'signed-out',
  ])('does not switch accounts after native limits return %s', async (failure) => {
    const server = { ...createServer(), apiVersion: 2 as const };
    server.request.mockImplementation(async (_method, path) => {
      if (path === '/config/providers') return { providers: [{ id: 'opencode', models: {} }] };
      if (path === '/api/experimental/usage/limits') {
        if (failure === 'malformed') return { data: {} };
        if (failure === 'signed-out') return { data: null };
        throw new Error(failure);
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    const service = new ProviderLimitService(server);
    expect(await service.get('opencode', null)).toMatchObject({
      status: failure === 'signed-out' ? 'unsupported' : 'error',
    });
    expect(mocks.readV2AuthStoreMock).not.toHaveBeenCalled();
    expect(mocks.fetchProviderLimitFromAdapterMock).not.toHaveBeenCalled();
    service.dispose();
  });

  it('retains local adapters only when the native route is absent', async () => {
    const server = {
      ...createProviderServer([{ id: 'opencode-go', models: {} }]),
      apiVersion: 2 as const,
      url: 'http://127.0.0.1:4096',
    };
    server.request.mockImplementation(async (_method, path) => {
      if (path === '/config/providers') return { providers: [{ id: 'opencode-go', models: {} }] };
      throw new Error('404 Not found');
    });
    mocks.fetchProviderLimitFromAdapterMock.mockResolvedValue({
      ...createStatus('available'),
      providerID: 'opencode-go',
    });
    const service = new ProviderLimitService(server);
    expect(await service.get('opencode-go', null)).toMatchObject({ status: 'available' });
    expect(mocks.readV2AuthStoreMock).toHaveBeenCalled();
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalled();
    service.dispose();
  });

  it('restores OpenAI limits on a credential-only V2 reconnection using only the active server account', async () => {
    const server = {
      ...createServer(),
      apiVersion: 2 as const,
      url: 'http://127.0.0.1:60632',
      isAttachOnly: true,
    };
    const credentials = [
      {
        id: 'inactive',
        integrationID: 'openai',
        active: false,
        value: { type: 'oauth', access: 'inactive-token' },
      },
      {
        id: 'active',
        integrationID: 'openai',
        active: true,
        value: {
          type: 'oauth',
          methodID: 'chatgpt-browser',
          access: 'active-server-token',
          metadata: { accountID: 'active-server-account' },
        },
      },
    ];
    server.request.mockImplementation(async (_method, path) => {
      if (path === '/config/providers') return { providers: [{ id: 'openai', models: {} }] };
      if (path === '/api/credential') return { data: credentials };
      throw new Error(`Unexpected path: ${path}`);
    });
    const { parseProviderAuthStore } =
      await vi.importActual<typeof ProviderLimitModule>('./util/provider-limit');
    mocks.parseProviderAuthStoreMock.mockImplementation(parseProviderAuthStore);
    const available = createStatus('available');
    mocks.fetchProviderLimitFromAdapterMock.mockResolvedValue(available);
    const service = new ProviderLimitService(server);

    await expect(service.get('openai', 'gpt-5.4')).resolves.toEqual(available);
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledWith(
      expect.objectContaining({
        authStore: {
          openai: {
            type: 'oauth',
            methodID: 'chatgpt-browser',
            access: 'active-server-token',
            accountId: 'active-server-account',
            credentialID: 'active',
          },
        },
        setProviderAuth: undefined,
      })
    );
    expect(mocks.readFileMock).not.toHaveBeenCalled();
    expect(mocks.readV2AuthStoreMock).not.toHaveBeenCalled();
    expect(server.isAttachOnly).toBe(true);
    service.dispose();
  });

  it('publishes a stable opaque warning identity across polls and server reconnections', async () => {
    const warning = {
      providerID: 'openai',
      status: 'unsupported',
      source: 'provider',
      checkedAt: Date.now(),
      note: 'Token sharing cannot read quotas',
      codexLoginRequired: { connectionID: 'credential-a' },
    };
    mocks.fetchProviderLimitFromAdapterMock.mockResolvedValue(warning);
    const readWarning = async (url: string) => {
      const service = new ProviderLimitService({ ...createServer(), url });
      const result = await service.get('openai', null);
      service.dispose();
      if (result.status !== 'unsupported') throw new Error('Expected token-sharing notice');
      return result.codexLoginRequired?.connectionID;
    };
    const first = await readWarning('http://127.0.0.1:4000');
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(first).not.toBe('credential-a');
    expect(await readWarning('http://127.0.0.1:5000')).toBe(first);
    mocks.fetchProviderLimitFromAdapterMock.mockResolvedValue({
      ...warning,
      codexLoginRequired: { connectionID: 'credential-b' },
    });
    expect(await readWarning('http://127.0.0.1:5000')).not.toBe(first);
  });

  it.each(['inactive', 'api-key', 'malformed', 'unavailable'])(
    'does not substitute local credentials when attached V2 credentials are %s',
    async (failure) => {
      const server = {
        ...createServer(),
        apiVersion: 2 as const,
        url: 'http://127.0.0.1:4096',
        isAttachOnly: true,
      };
      server.request.mockImplementation(async (_method, path) => {
        if (path === '/config/providers') return { providers: [{ id: 'openai', models: {} }] };
        if (path === '/api/credential') {
          if (failure === 'unavailable') throw new Error('Credential API unavailable');
          if (failure === 'malformed') return {};
          return {
            data: [
              {
                integrationID: 'openai',
                active: failure !== 'inactive',
                value:
                  failure === 'api-key'
                    ? { type: 'key', key: 'server-key' }
                    : { type: 'oauth', access: 'inactive-token' },
              },
            ],
          };
        }
        throw new Error(`Unexpected path: ${path}`);
      });
      const service = new ProviderLimitService(server);
      await expect(service.get('openai', 'gpt-5.4')).resolves.toMatchObject({
        status: ['malformed', 'unavailable'].includes(failure) ? 'error' : 'unsupported',
      });
      expect(mocks.fetchProviderLimitFromAdapterMock).not.toHaveBeenCalled();
      expect(mocks.readFileMock).not.toHaveBeenCalled();
      expect(mocks.readV2AuthStoreMock).not.toHaveBeenCalled();
      service.dispose();
    }
  );

  it('uses active V2 credentials instead of stale V1 auth and leaves rotation to V2', async () => {
    const server = {
      ...createProviderServer([{ id: 'xai', models: { grok: {} } }]),
      apiVersion: 2 as const,
      url: 'http://127.0.0.1:4096',
    };
    const auth = { xai: { type: 'oauth', access: 'active-v2-token', refresh: 'v2-refresh' } };
    mocks.readV2AuthStoreMock.mockResolvedValue(auth);
    mocks.fetchProviderLimitFromAdapterMock.mockResolvedValue({
      status: 'available',
      providerID: 'xai',
      source: 'provider',
      checkedAt: Date.now(),
      windows: [{ id: 'credits', remaining: 93, limit: 100 }],
    });

    const service = new ProviderLimitService(server);
    await expect(service.get('xai', 'grok')).resolves.toMatchObject({ status: 'available' });
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledWith(
      expect.objectContaining({ authStore: auth, setProviderAuth: undefined })
    );
    expect(mocks.readFileMock).not.toHaveBeenCalled();
    service.dispose();
  });

  it.each(['missing database', 'remote server'])(
    'does not fall back to V1 credentials for V2 with a %s',
    async (failure) => {
      const server = {
        ...createProviderServer([{ id: 'xai', models: { grok: {} } }]),
        apiVersion: 2 as const,
        url: failure === 'remote server' ? 'https://remote.example' : 'http://localhost:4096',
      };
      mocks.readV2AuthStoreMock.mockRejectedValue(new Error('Database unavailable'));
      const service = new ProviderLimitService(server);
      await expect(service.get('xai', 'grok')).resolves.toMatchObject({ status: 'error' });
      expect(mocks.readFileMock).not.toHaveBeenCalled();
      expect(mocks.fetchProviderLimitFromAdapterMock).not.toHaveBeenCalled();
      if (failure === 'remote server') expect(mocks.readV2AuthStoreMock).not.toHaveBeenCalled();
      service.dispose();
    }
  );

  it('deduplicates in-flight requests per provider/model key', async () => {
    const server = createServer();
    const configRequest = deferred<{
      providers: Array<{ id: string; models: Record<string, unknown> }>;
    }>();
    server.request.mockImplementation(async (_method: string, path: string, _body?: unknown) => {
      if (path === '/config/providers') return configRequest.promise;
      throw new Error(`Unexpected path: ${path}`);
    });
    const service = new ProviderLimitService(server);
    const available = createStatus('available');
    mocks.extractOpenCodeProviderLimitMock.mockReturnValue(available);

    const first = service.get('openai', 'gpt-5.4');
    const second = service.get('openai', 'gpt-5.4');

    expect(first).toBe(second);
    await Promise.resolve();
    expect(server.request).toHaveBeenCalledTimes(1);

    configRequest.resolve({ providers: [{ id: 'openai', models: { 'gpt-5.4': {} } }] });

    await expect(first).resolves.toEqual(available);
    expect(mocks.extractOpenCodeProviderLimitMock).toHaveBeenCalledTimes(1);
  });

  it('bounds the whole optional quota load and cancels stalled provider metadata', async () => {
    const metadata = deferred<unknown>();
    const request = vi.fn(
      (_method: string, _path: string, _body?: unknown, _options?: { signal?: AbortSignal }) =>
        metadata.promise
    );
    const service = new ProviderLimitService({ request });
    let result: ProviderLimitStatus | undefined;
    const load = service.get('openai', 'gpt-5.4').then((value) => {
      result = value;
    });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(result).toMatchObject({ status: 'error', note: expect.stringContaining('timed out') });
    expect(request.mock.calls[0]?.[3]?.signal?.aborted).toBe(true);
    await load;
    metadata.resolve({ providers: [{ id: 'openai', models: {} }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.fetchProviderLimitFromAdapterMock).not.toHaveBeenCalled();
    service.dispose();
  });

  it('does not replace a timed-out quota result with a late adapter success', async () => {
    const adapter = deferred<ProviderLimitStatus | null>();
    mocks.fetchProviderLimitFromAdapterMock.mockReturnValue(adapter.promise);
    const service = new ProviderLimitService(createServer());
    let result: ProviderLimitStatus | undefined;
    const load = service.get('openai', 'gpt-5.4').then((value) => {
      result = value;
    });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(result).toMatchObject({ status: 'error', note: expect.stringContaining('timed out') });
    await load;
    adapter.resolve(createStatus('available'));
    await vi.advanceTimersByTimeAsync(0);
    await expect(service.get('openai', 'gpt-5.4')).resolves.toEqual(result);
    service.dispose();
  });

  it('retries metadata after its timeout even when the abandoned request never settles', async () => {
    const request = vi
      .fn()
      .mockReturnValueOnce(new Promise<unknown>(() => {}))
      .mockResolvedValue({ providers: [{ id: 'custom', models: {} }] });
    const service = new ProviderLimitService({ request });
    const first = service.get('custom', null);
    await vi.advanceTimersByTimeAsync(12_000);
    await expect(first).resolves.toMatchObject({ status: 'error' });
    await vi.advanceTimersByTimeAsync(15_001);
    await service.get('custom', null);
    expect(request.mock.calls.filter(([, path]) => path === '/config/providers')).toHaveLength(2);
    service.dispose();
  });

  it('invalidates metadata snapshots without letting an older failure clear the replacement', async () => {
    const firstConfig = deferred<unknown>();
    let configRequests = 0;
    const server = {
      request: vi.fn(async (_method: string, path: string) => {
        if (path === '/config/providers') {
          configRequests += 1;
          if (configRequests === 1) return firstConfig.promise;
          return { providers: [{ id: 'new-provider', models: {} }] };
        }
        if (path === '/experimental/console') throw new Error('console unavailable');
        throw new Error(`Unexpected path: ${path}`);
      }),
    };
    const service = new ProviderLimitService(server);

    const stale = service.get('old-provider', null);
    await Promise.resolve();
    service.clearCache();
    await expect(service.get('new-provider', null)).resolves.not.toMatchObject({
      note: 'Provider not found in OpenCode config',
    });

    firstConfig.reject(new Error('stale metadata request failed'));
    await expect(stale).resolves.toMatchObject({
      status: 'error',
      note: 'Failed to load provider metadata: stale metadata request failed',
    });

    await service.get('new-provider', 'another-model');
    expect(configRequests).toBe(2);
  });

  it('invalidates an in-flight auth snapshot and retains the newer replacement', async () => {
    const firstAuth = deferred<string>();
    const secondAuth = deferred<string>();
    mocks.readFileMock.mockReset();
    mocks.readFileMock
      .mockReturnValueOnce(firstAuth.promise)
      .mockReturnValueOnce(secondAuth.promise);
    mocks.parseProviderAuthStoreMock.mockImplementation((raw: string) => ({
      local: { type: 'oauth', access: raw },
    }));
    const server = createProviderServer([{ id: 'local', models: {} }]);
    const service = new ProviderLimitService(server);

    const stale = service.get('local', null);
    await vi.waitFor(() => expect(mocks.readFileMock).toHaveBeenCalledTimes(1));
    service.clearCache();
    const fresh = service.get('local', null);
    await vi.waitFor(() => expect(mocks.readFileMock).toHaveBeenCalledTimes(2));

    secondAuth.resolve('new-token');
    await fresh;
    firstAuth.resolve('old-token');
    await stale;

    await service.get('local', 'another-model');
    expect(mocks.readFileMock).toHaveBeenCalledTimes(2);
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        authStore: { local: { type: 'oauth', access: 'new-token' } },
      })
    );
  });

  it.each(['zai', 'zai-coding-plan'])(
    'does not restore a %s auth-failure cache entry from a stale load',
    async (providerID) => {
      const staleAdapter = deferred<ProviderLimitStatus | null>();
      mocks.parseProviderAuthStoreMock.mockReturnValue({
        [providerID]: { type: 'api', key: 'same-token' },
      });
      mocks.fetchProviderLimitFromAdapterMock
        .mockReturnValueOnce(staleAdapter.promise)
        .mockResolvedValue(null);
      const service = new ProviderLimitService(
        createProviderServer([{ id: providerID, models: {} }])
      );

      const stale = service.get(providerID, 'model-1');
      await vi.waitFor(() =>
        expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(1)
      );
      service.clearCache();
      await service.get(providerID, 'model-1');

      staleAdapter.resolve({
        providerID,
        modelID: 'model-1',
        status: 'unsupported',
        source: 'provider',
        checkedAt: Date.now(),
        note: 'Z.ai quota endpoint rejected credentials (401)',
      });
      await stale;
      await service.get(providerID, 'model-2');

      expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(3);
      service.dispose();
    }
  );

  it('caches available statuses for thirty seconds', async () => {
    const server = createServer();
    const service = new ProviderLimitService(server);
    const available = createStatus('available');
    mocks.extractOpenCodeProviderLimitMock.mockReturnValue(available);

    await expect(service.get('openai', 'gpt-5.4')).resolves.toEqual(available);
    await service.get('openai', 'gpt-5.4');
    expect(mocks.extractOpenCodeProviderLimitMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(30_000 - 1);
    await service.get('openai', 'gpt-5.4');
    expect(mocks.extractOpenCodeProviderLimitMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await service.get('openai', 'gpt-5.4');
    expect(mocks.extractOpenCodeProviderLimitMock).toHaveBeenCalledTimes(2);
  });

  it('caches unsupported statuses for one minute', async () => {
    const server = createServer();
    const service = new ProviderLimitService(server);
    const unsupported = createStatus('unsupported');
    mocks.fetchProviderLimitFromAdapterMock.mockResolvedValue(unsupported);

    await expect(service.get('openai', 'gpt-5.4')).resolves.toEqual(unsupported);
    await service.get('openai', 'gpt-5.4');
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000 - 1);
    await service.get('openai', 'gpt-5.4');
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await service.get('openai', 'gpt-5.4');
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(2);
  });

  it('caches error statuses for fifteen seconds', async () => {
    const server = createServer();
    const service = new ProviderLimitService(server);
    mocks.fetchProviderLimitFromAdapterMock.mockResolvedValue(createStatus('error'));

    await expect(service.get('openai', 'gpt-5.4')).resolves.toEqual(createStatus('error'));
    await service.get('openai', 'gpt-5.4');
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(15_000 - 1);
    await service.get('openai', 'gpt-5.4');
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await service.get('openai', 'gpt-5.4');
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(2);
  });

  it('backs off rate-limited errors exponentially up to one hour', async () => {
    const server = createServer();
    const service = new ProviderLimitService(server);
    mocks.fetchProviderLimitFromAdapterMock.mockResolvedValue({
      providerID: 'openai',
      modelID: 'gpt-5.4',
      status: 'error',
      source: 'provider',
      checkedAt: Date.now(),
      note: 'Codex usage endpoint returned 429',
    });

    await service.get('openai', 'gpt-5.4');
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000 - 1);
    await service.get('openai', 'gpt-5.4');
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await service.get('openai', 'gpt-5.4');
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(2 * 60_000 - 1);
    await service.get('openai', 'gpt-5.4');
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1);
    await service.get('openai', 'gpt-5.4');
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(3);

    for (let attempt = 0; attempt < 6; attempt += 1) {
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      await service.get('openai', 'gpt-5.4');
    }

    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(9);

    await vi.advanceTimersByTimeAsync(60 * 60_000 - 1);
    await service.get('openai', 'gpt-5.4');
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(9);

    await vi.advanceTimersByTimeAsync(1);
    await service.get('openai', 'gpt-5.4');
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(10);
  });

  it('resets rate-limit backoff after a non-error result', async () => {
    const server = createServer();
    const service = new ProviderLimitService(server);
    mocks.fetchProviderLimitFromAdapterMock
      .mockResolvedValueOnce({
        providerID: 'openai',
        modelID: 'gpt-5.4',
        status: 'error',
        source: 'provider',
        checkedAt: Date.now(),
        note: 'Codex usage endpoint returned 429',
      })
      .mockResolvedValueOnce(createStatus('available'))
      .mockResolvedValue({
        providerID: 'openai',
        modelID: 'gpt-5.4',
        status: 'error',
        source: 'provider',
        checkedAt: Date.now(),
        note: 'Codex usage endpoint returned 429',
      });

    await service.get('openai', 'gpt-5.4');
    await vi.advanceTimersByTimeAsync(60_000);
    await service.get('openai', 'gpt-5.4');
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await service.get('openai', 'gpt-5.4');
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(60_000 - 1);
    await service.get('openai', 'gpt-5.4');
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(1);
    await service.get('openai', 'gpt-5.4');
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(4);
  });

  it('falls back to the last successful provider snapshot on transient provider errors', async () => {
    const server = createProviderServer([{ id: 'openrouter', models: { 'qwen3-coder-30b': {} } }]);
    const service = new ProviderLimitService(server);
    mocks.fetchProviderLimitFromAdapterMock
      .mockResolvedValueOnce({
        providerID: 'openrouter',
        modelID: 'qwen3-coder-30b',
        status: 'available',
        source: 'provider',
        checkedAt: Date.now(),
        note: 'Polled OpenRouter usage endpoint',
        windows: [
          {
            id: 'monthly_spend',
            label: 'Monthly Spend',
            unit: 'usd',
            remaining: 12,
            limit: 20,
            resetAt: null,
          },
        ],
      })
      .mockResolvedValueOnce({
        providerID: 'openrouter',
        modelID: 'qwen3-coder-30b',
        status: 'error',
        source: 'provider',
        checkedAt: Date.now(),
        note: 'OpenRouter usage endpoint returned 502',
      });

    await expect(service.get('openrouter', 'qwen3-coder-30b')).resolves.toEqual({
      providerID: 'openrouter',
      modelID: 'qwen3-coder-30b',
      status: 'available',
      source: 'provider',
      checkedAt: Date.now(),
      note: 'Polled OpenRouter usage endpoint',
      windows: [
        {
          id: 'monthly_spend',
          label: 'Monthly Spend',
          unit: 'usd',
          remaining: 12,
          limit: 20,
          resetAt: null,
        },
      ],
    });

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await expect(service.get('openrouter', 'qwen3-coder-30b')).resolves.toEqual({
      providerID: 'openrouter',
      modelID: 'qwen3-coder-30b',
      status: 'available',
      source: 'provider',
      checkedAt: Date.now() - 5 * 60_000,
      note: 'Polled OpenRouter usage endpoint. Showing the last successful quota snapshot because the latest provider poll failed: OpenRouter usage endpoint returned 502',
      windows: [
        {
          id: 'monthly_spend',
          label: 'Monthly Spend',
          unit: 'usd',
          remaining: 12,
          limit: 20,
          resetAt: null,
        },
      ],
    });
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(2);

    await service.get('openrouter', 'qwen3-coder-30b');
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(15_000);
    await service.get('openrouter', 'qwen3-coder-30b');
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(3);
  });

  it('does not reuse the last successful provider snapshot for unsupported results', async () => {
    const server = createProviderServer([{ id: 'openrouter', models: { 'qwen3-coder-30b': {} } }]);
    const service = new ProviderLimitService(server);
    mocks.fetchProviderLimitFromAdapterMock
      .mockResolvedValueOnce({
        providerID: 'openrouter',
        modelID: 'qwen3-coder-30b',
        status: 'available',
        source: 'provider',
        checkedAt: Date.now(),
        note: 'Polled OpenRouter usage endpoint',
        windows: [
          {
            id: 'monthly_spend',
            label: 'Monthly Spend',
            unit: 'usd',
            remaining: 12,
            limit: 20,
            resetAt: null,
          },
        ],
      })
      .mockResolvedValueOnce({
        providerID: 'openrouter',
        modelID: 'qwen3-coder-30b',
        status: 'unsupported',
        source: 'provider',
        checkedAt: Date.now(),
        note: 'OpenRouter usage endpoint rejected credentials (401)',
      });

    await service.get('openrouter', 'qwen3-coder-30b');

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await expect(service.get('openrouter', 'qwen3-coder-30b')).resolves.toEqual({
      providerID: 'openrouter',
      modelID: 'qwen3-coder-30b',
      status: 'unsupported',
      source: 'provider',
      checkedAt: Date.now(),
      note: 'OpenRouter usage endpoint rejected credentials (401)',
    });
  });

  it('preserves the source timestamp of a successful adapter snapshot', async () => {
    const service = new ProviderLimitService(createServer());
    const status = { ...createStatus('available'), checkedAt: Date.now() - 60_000 };
    mocks.fetchProviderLimitFromAdapterMock.mockResolvedValueOnce(status);
    await expect(service.get('openai', 'gpt-5.4')).resolves.toEqual(status);
  });

  it('does not let a cached fallback outlive the stale retention bound', async () => {
    const service = new ProviderLimitService(createServer());
    mocks.fetchProviderLimitFromAdapterMock.mockResolvedValueOnce(createStatus('available'));
    await service.get('openai', 'gpt-5.4');
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1_000);
    mocks.fetchProviderLimitFromAdapterMock.mockResolvedValue(createStatus('error'));
    await expect(service.get('openai', 'gpt-5.4')).resolves.toMatchObject({ status: 'available' });
    await vi.advanceTimersByTimeAsync(1_001);
    await expect(service.get('openai', 'gpt-5.4')).resolves.toMatchObject({ status: 'error' });
  });

  describe.each(['zai', 'zai-coding-plan'])('%s quota failure handling', (providerID) => {
    const modelID = 'glm-4.5';
    let service: ProviderLimitService;
    let server: ReturnType<typeof createProviderServer>;
    const available = (): Extract<ProviderLimitStatus, { status: 'available' }> => ({
      providerID,
      modelID,
      status: 'available',
      source: 'provider',
      checkedAt: Date.now(),
      windows: [
        {
          id: 'five_hour',
          label: '5-Hour Limit',
          unit: 'unknown',
          remaining: 75,
          limit: 100,
          percent: 25,
          resetAt: null,
        },
      ],
    });
    const error = (): ProviderLimitStatus => ({
      providerID,
      modelID,
      status: 'error',
      source: 'provider',
      checkedAt: Date.now(),
      note: 'Z.ai quota endpoint returned invalid quota data',
    });
    const seed = async () => {
      const snapshot = available();
      mocks.fetchProviderLimitFromAdapterMock.mockResolvedValueOnce(snapshot);
      await service.get(providerID, modelID);
      await vi.advanceTimersByTimeAsync(30_000);
      return snapshot;
    };

    beforeEach(() => {
      server = createProviderServer([{ id: providerID, models: {} }]);
      service = new ProviderLimitService(server);
      mocks.parseProviderAuthStoreMock.mockReturnValue({
        [providerID]: { type: 'api', key: 'original-token' },
      });
      mocks.fetchProviderLimitFromAdapterMock.mockImplementation(async () => error());
    });

    afterEach(() => service.dispose());

    it('marks same-identity retained quotas stale and reports the next retry', async () => {
      const snapshot = await seed();
      const failedAt = Date.now();
      const stale = await service.get(providerID, modelID);
      expect(stale).toMatchObject({
        status: 'available',
        checkedAt: snapshot.checkedAt,
        windows: snapshot.windows,
        stale: true,
        retryAt: failedAt + 15_000,
        note: expect.stringContaining('invalid quota data'),
      });
      expect(JSON.stringify(stale)).not.toContain('original-token');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await service.get(providerID, modelID)).toEqual(stale);
      await vi.advanceTimersByTimeAsync(14_000);
      const fresh = available();
      mocks.fetchProviderLimitFromAdapterMock.mockResolvedValueOnce(fresh);
      expect(await service.get(providerID, modelID)).toEqual(fresh);
    });

    it('reports a refresh error and retry time without a previous snapshot', async () => {
      await expect(service.get(providerID, modelID)).resolves.toEqual({
        ...error(),
        retryAt: Date.now() + 15_000,
      });
    });

    it('never extends the original quota retention deadline', async () => {
      const snapshot = await seed();
      await service.get(providerID, modelID);
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000 - 31_000);
      await expect(service.get(providerID, modelID)).resolves.toMatchObject({
        status: 'available',
        checkedAt: snapshot.checkedAt,
        stale: true,
      });
      await vi.advanceTimersByTimeAsync(1_000);
      const expired = await service.get(providerID, modelID);
      expect(expired).toMatchObject({ status: 'error', retryAt: Date.now() + 15_000 });
      expect(expired).not.toHaveProperty('windows');
      expect(expired).not.toHaveProperty('stale');
    });

    it('drops each retained window when it resets', async () => {
      const snapshot = available();
      const [fiveHour] = snapshot.windows;
      const weekly = { ...fiveHour!, id: 'weekly', resetAt: Date.now() + 3 * 60 * 60_000 };
      mocks.fetchProviderLimitFromAdapterMock.mockResolvedValueOnce({
        ...snapshot,
        windows: [{ ...fiveHour!, resetAt: Date.now() + 60 * 60_000 }, weekly],
      });
      await service.get(providerID, modelID);
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      await expect(service.get(providerID, modelID)).resolves.toMatchObject({
        stale: true,
        windows: [weekly],
      });
      await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
      await expect(service.get(providerID, modelID)).resolves.toMatchObject({ status: 'error' });
    });

    it.each([401, 403])(
      'keeps the last known quotas through a %s and recovers without a restart',
      async (code) => {
        const snapshot = await seed();
        mocks.fetchProviderLimitFromAdapterMock.mockResolvedValueOnce({
          providerID,
          modelID,
          status: 'unsupported',
          source: 'provider',
          checkedAt: Date.now(),
          note: `Z.ai quota endpoint rejected credentials (${code})`,
        });
        const rejectedAt = Date.now();
        const retained = {
          status: 'available',
          stale: true,
          checkedAt: snapshot.checkedAt,
          windows: snapshot.windows,
          retryAt: rejectedAt + 60_000,
          note: expect.stringContaining(`rejected credentials (${code})`),
        };
        await expect(service.get(providerID, modelID)).resolves.toMatchObject(retained);
        // The cooldown belongs to the credential, so another model waits for the same retry.
        await vi.advanceTimersByTimeAsync(30_000);
        await expect(service.get(providerID, 'glm-4.7')).resolves.toMatchObject({
          ...retained,
          modelID: 'glm-4.7',
        });
        expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(30_000);
        const fresh = available();
        mocks.fetchProviderLimitFromAdapterMock.mockResolvedValueOnce(fresh);
        expect(await service.get(providerID, modelID)).toEqual(fresh);
      }
    );

    it('keeps the last known quotas through rate limiting and retries within five minutes', async () => {
      const snapshot = await seed();
      mocks.fetchProviderLimitFromAdapterMock.mockImplementation(async () => ({
        ...error(),
        note: 'Z.ai quota endpoint returned 429',
      }));
      for (const minutes of [1, 2, 4, 5, 5, 5]) {
        await expect(service.get(providerID, modelID)).resolves.toMatchObject({
          stale: true,
          windows: snapshot.windows,
          retryAt: Date.now() + minutes * 60_000,
        });
        await vi.advanceTimersByTimeAsync(minutes * 60_000);
      }
      const fresh = available();
      mocks.fetchProviderLimitFromAdapterMock.mockResolvedValueOnce(fresh);
      expect(await service.get(providerID, modelID)).toEqual(fresh);
    });

    it('retains quotas when another provider rotates its token', async () => {
      const snapshot = await seed();
      mocks.parseProviderAuthStoreMock.mockReturnValue({
        [providerID]: { type: 'api', key: 'original-token' },
        openai: { type: 'oauth', access: 'rotated' },
      });
      await expect(service.get(providerID, modelID)).resolves.toMatchObject({
        stale: true,
        windows: snapshot.windows,
      });
    });

    it('does not retain quotas after credentials change within the old auth cache TTL', async () => {
      await seed();
      mocks.parseProviderAuthStoreMock.mockReturnValue({
        [providerID]: { type: 'api', key: 'different-token' },
      });
      const status = await service.get(providerID, modelID);
      expect(status).toMatchObject({ status: 'error' });
      expect(status).not.toHaveProperty('windows');
      expect(JSON.stringify(status)).not.toContain('token');
    });

    it('does not retain quotas after configured provider credentials change', async () => {
      mocks.parseProviderAuthStoreMock.mockReturnValue({});
      server.request.mockResolvedValueOnce({
        providers: [{ id: providerID, models: {}, options: { apiKey: 'original-token' } }],
      });
      await seed();
      server.request.mockResolvedValueOnce({
        providers: [{ id: providerID, models: {}, options: { apiKey: 'different-token' } }],
      });
      expect(await service.get(providerID, modelID)).toMatchObject({ status: 'error' });
    });

    it('keeps polling with the known provider while the OpenCode catalog is unavailable', async () => {
      await seed();
      server.request.mockRejectedValueOnce(new Error('catalog unavailable'));
      const afterFailure = available();
      mocks.fetchProviderLimitFromAdapterMock.mockResolvedValueOnce(afterFailure);
      expect(await service.get(providerID, modelID)).toEqual(afterFailure);

      await vi.advanceTimersByTimeAsync(30_000);
      server.request.mockReturnValueOnce(deferred<unknown>().promise);
      mocks.fetchProviderLimitFromAdapterMock.mockImplementationOnce(async () => available());
      const stalled = service.get(providerID, modelID);
      await vi.advanceTimersByTimeAsync(1_500);
      const status = await stalled;
      expect(status).toMatchObject({ status: 'available' });
      expect(status).not.toHaveProperty('stale');
    });

    it('does not use another credential while the catalog is unavailable', async () => {
      await seed();
      server.request.mockRejectedValueOnce(new Error('catalog unavailable'));
      mocks.parseProviderAuthStoreMock.mockReturnValue({
        [providerID]: { type: 'api', key: 'different-token' },
      });
      expect(await service.get(providerID, modelID)).toMatchObject({ status: 'error' });
    });

    it('shows the last known quotas when the credential store cannot be read', async () => {
      const v2Service = new ProviderLimitService({
        ...server,
        apiVersion: 2,
        url: 'http://127.0.0.1:4096',
      });
      mocks.readV2AuthStoreMock.mockResolvedValueOnce({
        [providerID]: { type: 'api', key: 'original-token' },
      });
      const snapshot = available();
      mocks.fetchProviderLimitFromAdapterMock.mockResolvedValueOnce(snapshot);
      await v2Service.get(providerID, modelID);
      await vi.advanceTimersByTimeAsync(30_000);
      mocks.readV2AuthStoreMock.mockRejectedValueOnce(new Error('database is locked'));
      await expect(v2Service.get(providerID, modelID)).resolves.toMatchObject({
        stale: true,
        windows: snapshot.windows,
        retryAt: Date.now() + 15_000,
      });
      v2Service.dispose();
    });

    it('bounds a stalled poll and shows the last known quotas', async () => {
      const snapshot = await seed();
      mocks.fetchProviderLimitFromAdapterMock.mockReturnValueOnce(deferred<unknown>().promise);
      const loading = service.get(providerID, modelID);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(await loading).toMatchObject({
        status: 'available',
        checkedAt: snapshot.checkedAt,
        stale: true,
        retryAt: Date.now() + 15_000,
      });
    });

    it('shares the account snapshot across models, workspaces, and cache clears', async () => {
      const snapshot = await seed();
      const retained = { stale: true, windows: snapshot.windows };
      expect(await service.get(providerID, 'glm-4.7')).toMatchObject(retained);
      expect(await service.get(providerID, modelID, '/different-workspace')).toMatchObject(
        retained
      );
      service.clearCache();
      expect(await service.get(providerID, modelID)).toMatchObject(retained);
      expect(await service.get(providerID, modelID, '/different-workspace')).toMatchObject(
        retained
      );
    });
  });

  describe.each(['zai', 'zai-coding-plan'])('%s reset-credit retention', (providerID) => {
    let service: ProviderLimitService;
    let resetCheckedAt: number;
    const modelID = 'glm-4.5';
    const resetCredits = () => ({
      availableCount: 2,
      credits: [{ title: 'Weekly quota reset', expiresAt: resetCheckedAt + 86400_000 }],
      checkedAt: resetCheckedAt,
    });
    const available = (): Extract<ProviderLimitStatus, { status: 'available' }> => ({
      providerID,
      modelID,
      status: 'available',
      source: 'provider',
      checkedAt: Date.now(),
      windows: [],
    });

    beforeEach(async () => {
      service = new ProviderLimitService(createProviderServer([{ id: providerID, models: {} }]));
      resetCheckedAt = Date.now();
      mocks.parseProviderAuthStoreMock.mockReturnValue({
        [providerID]: { type: 'api', key: 'original-token' },
      });
      mocks.fetchProviderLimitFromAdapterMock.mockResolvedValueOnce({
        ...available(),
        usageLimitResets: resetCredits(),
      });
      await service.get(providerID, modelID);
      await vi.advanceTimersByTimeAsync(30_000);
      mocks.fetchProviderLimitFromAdapterMock.mockImplementation(async () => ({
        ...available(),
        usageLimitResetsUnavailable: true,
      }));
    });

    afterEach(() => service.dispose());

    it('retains stale reset credits without making fresh quotas stale', async () => {
      await expect(service.get(providerID, modelID)).resolves.toMatchObject({
        checkedAt: Date.now(),
        usageLimitResetsUnavailable: true,
        usageLimitResets: { ...resetCredits(), stale: true },
      });
    });

    it('clears retained reset credits on a confirmed zero-credit result', async () => {
      await service.get(providerID, modelID);
      await vi.advanceTimersByTimeAsync(30_000);
      mocks.fetchProviderLimitFromAdapterMock.mockResolvedValueOnce(available());
      const empty = await service.get(providerID, modelID);
      expect(empty).not.toHaveProperty('usageLimitResets');
      expect(empty).not.toHaveProperty('usageLimitResetsUnavailable');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await service.get(providerID, modelID)).not.toHaveProperty('usageLimitResets');
    });

    it('replaces retained credits and removes the stale marker after recovery', async () => {
      await service.get(providerID, modelID);
      await vi.advanceTimersByTimeAsync(30_000);
      const refreshed = { ...resetCredits(), availableCount: 1, checkedAt: Date.now() };
      mocks.fetchProviderLimitFromAdapterMock.mockResolvedValueOnce({
        ...available(),
        usageLimitResets: refreshed,
      });
      const status = await service.get(providerID, modelID);
      expect(status).toMatchObject({ usageLimitResets: refreshed });
      if (status.status !== 'available') throw new Error('Expected available quotas');
      expect(status.usageLimitResets).not.toHaveProperty('stale');
    });

    it('does not extend retention across repeated failures or cached reads', async () => {
      await service.get(providerID, modelID);
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(service.get(providerID, modelID)).resolves.toMatchObject({
        usageLimitResets: { checkedAt: resetCheckedAt, stale: true },
      });
      await vi.advanceTimersByTimeAsync(15 * 60_000 - 61_000);
      await expect(service.get(providerID, modelID)).resolves.toMatchObject({
        usageLimitResets: { checkedAt: resetCheckedAt, stale: true },
      });
      await vi.advanceTimersByTimeAsync(999);
      await expect(service.get(providerID, modelID)).resolves.toMatchObject({
        usageLimitResets: { stale: true },
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(await service.get(providerID, modelID)).not.toHaveProperty('usageLimitResets');
      // A later failure of the main quota request must not restore expired reset data.
      await vi.advanceTimersByTimeAsync(30_000);
      mocks.fetchProviderLimitFromAdapterMock.mockResolvedValueOnce({
        providerID,
        modelID,
        status: 'error',
        source: 'provider',
        checkedAt: Date.now(),
        note: 'Quota unavailable',
      });
      expect(await service.get(providerID, modelID)).not.toHaveProperty('usageLimitResets');
    });

    it('does not retain credits after credentials change', async () => {
      await vi.advanceTimersByTimeAsync(30_000);
      mocks.parseProviderAuthStoreMock.mockReturnValue({
        [providerID]: { type: 'api', key: 'different-token' },
      });
      expect(await service.get(providerID, modelID)).not.toHaveProperty('usageLimitResets');
    });

    it('does not restore expired credits when the main quota request also fails', async () => {
      await vi.advanceTimersByTimeAsync(15 * 60_000 - 31_000);
      await expect(service.get(providerID, modelID)).resolves.toMatchObject({
        usageLimitResets: { checkedAt: resetCheckedAt, stale: true },
      });
      await vi.advanceTimersByTimeAsync(1_000);
      mocks.fetchProviderLimitFromAdapterMock.mockResolvedValueOnce({
        providerID,
        modelID,
        status: 'error',
        source: 'provider',
        checkedAt: Date.now(),
        note: 'Quota unavailable',
      });
      const status = await service.get(providerID, modelID);
      expect(status).toMatchObject({ status: 'available' });
      expect(status).not.toHaveProperty('usageLimitResets');
    });

    it('retains account credits across a cache reset and a different model key', async () => {
      const retained = { usageLimitResets: { ...resetCredits(), stale: true } };
      expect(await service.get(providerID, 'glm-4.7')).toMatchObject(retained);
      service.clearCache();
      expect(await service.get(providerID, modelID)).toMatchObject(retained);
    });
  });

  it('prefers provider adapter snapshots over OpenCode metadata when available', async () => {
    const server = createProviderServer([{ id: 'zai', models: { 'glm-4.5': {} } }]);
    const service = new ProviderLimitService(server);
    mocks.extractOpenCodeProviderLimitMock.mockReturnValue({
      providerID: 'zai',
      modelID: 'glm-4.5',
      status: 'available',
      source: 'opencode',
      checkedAt: Date.now(),
      note: 'Read from OpenCode metadata',
      windows: [
        {
          id: 'messages',
          label: 'Messages',
          unit: 'messages',
          remaining: 0,
          limit: 1000,
          resetAt: null,
        },
      ],
    });
    mocks.fetchProviderLimitFromAdapterMock.mockResolvedValue({
      providerID: 'zai',
      modelID: 'glm-4.5',
      status: 'available',
      source: 'provider',
      checkedAt: Date.now(),
      note: 'Polled Z.ai quota endpoint',
      windows: [
        {
          id: 'five_hour',
          label: '5-Hour Limit',
          unit: 'unknown',
          remaining: 981,
          limit: 1000,
          resetAt: null,
          percent: 1,
        },
      ],
    });

    await expect(service.get('zai', 'glm-4.5')).resolves.toMatchObject({
      providerID: 'zai',
      modelID: 'glm-4.5',
      status: 'available',
      source: 'provider',
      note: 'Polled Z.ai quota endpoint',
      windows: [
        {
          id: 'five_hour',
          label: '5-Hour Limit',
          remaining: 981,
          limit: 1000,
        },
      ],
    });

    expect(mocks.extractOpenCodeProviderLimitMock).not.toHaveBeenCalled();
  });

  describe.each(['zai', 'zai-coding-plan'])('%s credential-rejection backoff', (providerID) => {
    let service: ProviderLimitService;

    beforeEach(() => {
      service = new ProviderLimitService(createProviderServer([{ id: providerID, models: {} }]));
      mocks.parseProviderAuthStoreMock.mockReturnValue({
        [providerID]: { type: 'api', key: 'same-token' },
      });
    });

    afterEach(() => {
      service.dispose();
    });

    function rejection(code: number): ProviderLimitStatus {
      return {
        providerID,
        modelID: 'glm-4.5',
        status: 'unsupported',
        source: 'provider',
        checkedAt: Date.now(),
        note: `Z.ai quota endpoint rejected credentials (${code})`,
      };
    }

    function available(): ProviderLimitStatus {
      return {
        ...createStatus('available'),
        providerID,
        modelID: 'glm-4.5',
        source: 'provider',
      };
    }

    it.each([401, 403])(
      'recovers from %s after one minute without extending cooldown on cache hits or model switches',
      async (code) => {
        mocks.fetchProviderLimitFromAdapterMock
          .mockResolvedValueOnce(rejection(code))
          .mockImplementation(async () => available());

        await service.get(providerID, 'glm-4.5');
        await expect(service.get(providerID, 'glm-4.5')).resolves.toMatchObject({
          status: 'unsupported',
          note: rejection(code).note,
        });
        await vi.advanceTimersByTimeAsync(30_000);
        await expect(service.get(providerID, 'glm-4.7')).resolves.toMatchObject({
          modelID: 'glm-4.7',
          status: 'unsupported',
          note: rejection(code).note,
        });
        await vi.advanceTimersByTimeAsync(30_000 - 1);
        await service.get(providerID, 'glm-4.5');
        expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1);
        await expect(service.get(providerID, 'glm-4.5')).resolves.toMatchObject({
          status: 'available',
        });
        expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(2);
      }
    );

    it.each([401, 403])(
      'doubles the cooldown from the completion of another actual %s rejection',
      async (code) => {
        const retriedAdapter = deferred<ProviderLimitStatus | null>();
        mocks.fetchProviderLimitFromAdapterMock
          .mockResolvedValueOnce(rejection(code))
          .mockReturnValueOnce(retriedAdapter.promise)
          .mockImplementation(async () => available());

        await service.get(providerID, 'glm-4.5');
        await vi.advanceTimersByTimeAsync(60_000);
        const retry = service.get(providerID, 'glm-4.5');
        await vi.waitFor(() =>
          expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(2)
        );
        await vi.advanceTimersByTimeAsync(1_000);
        retriedAdapter.resolve(rejection(code));
        await expect(retry).resolves.toMatchObject({ status: 'unsupported' });

        await vi.advanceTimersByTimeAsync(2 * 60_000 - 1);
        await service.get(providerID, 'glm-4.5');
        expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(1);
        await expect(service.get(providerID, 'glm-4.5')).resolves.toMatchObject({
          status: 'available',
        });
        expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(3);
      }
    );

    it.each([401, 403])(
      'backs off %s rejections through 1, 2, 4, and capped 5 minute intervals',
      async (code) => {
        mocks.fetchProviderLimitFromAdapterMock.mockImplementation(async () => rejection(code));
        await service.get(providerID, 'glm-4.5');
        let polls = 1;

        for (const minutes of [1, 2, 4, 5, 5]) {
          const halfIntervalMs = (minutes * 60_000) / 2;
          await vi.advanceTimersByTimeAsync(halfIntervalMs);
          await service.get(providerID, 'glm-4.5');
          await service.get(providerID, 'glm-4.7');
          await vi.advanceTimersByTimeAsync(halfIntervalMs - 1);
          await service.get(providerID, 'glm-4.5');
          expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(polls);

          await vi.advanceTimersByTimeAsync(1);
          await service.get(providerID, 'glm-4.5');
          polls += 1;
          expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(polls);
        }
      }
    );

    it.each([401, 403])('resets an increased %s backoff after success', async (code) => {
      mocks.fetchProviderLimitFromAdapterMock
        .mockResolvedValueOnce(rejection(code))
        .mockResolvedValueOnce(rejection(code))
        .mockResolvedValueOnce(available())
        .mockResolvedValueOnce(rejection(code))
        .mockImplementation(async () => available());

      await service.get(providerID, 'glm-4.5');
      await vi.advanceTimersByTimeAsync(60_000);
      await service.get(providerID, 'glm-4.5');
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      await expect(service.get(providerID, 'glm-4.5')).resolves.toMatchObject({
        status: 'available',
      });

      await vi.advanceTimersByTimeAsync(30_000);
      await service.get(providerID, 'glm-4.5');
      expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(60_000 - 1);
      await service.get(providerID, 'glm-4.5');
      expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(4);

      await vi.advanceTimersByTimeAsync(1);
      await expect(service.get(providerID, 'glm-4.5')).resolves.toMatchObject({
        status: 'available',
      });
      expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(5);
    });

    it.each([401, 403])('resets an increased %s backoff when credentials change', async (code) => {
      mocks.fetchProviderLimitFromAdapterMock.mockImplementation(async () => rejection(code));
      await service.get(providerID, 'glm-4.5');
      await vi.advanceTimersByTimeAsync(60_000);
      await service.get(providerID, 'glm-4.5');

      mocks.parseProviderAuthStoreMock.mockReturnValue({
        [providerID]: { type: 'api', key: 'new-token' },
      });
      await service.get(providerID, 'glm-4.5');
      expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(3);
      expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          authStore: { [providerID]: { type: 'api', key: 'new-token' } },
        })
      );

      await vi.advanceTimersByTimeAsync(60_000 - 1);
      await service.get(providerID, 'glm-4.5');
      expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      await service.get(providerID, 'glm-4.5');
      expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(4);
    });

    it.each([401, 403])(
      'does not advance or reset %s backoff on a non-auth error',
      async (code) => {
        mocks.fetchProviderLimitFromAdapterMock
          .mockResolvedValueOnce(rejection(code))
          .mockResolvedValueOnce({
            ...createStatus('error'),
            providerID,
            modelID: 'glm-4.5',
            note: 'Z.ai quota endpoint returned 500',
          })
          .mockResolvedValueOnce(rejection(code))
          .mockImplementation(async () => available());

        await service.get(providerID, 'glm-4.5');
        await vi.advanceTimersByTimeAsync(60_000);
        await expect(service.get(providerID, 'glm-4.5')).resolves.toMatchObject({
          status: 'error',
        });
        await vi.advanceTimersByTimeAsync(15_000);
        await service.get(providerID, 'glm-4.5');
        expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(3);

        await vi.advanceTimersByTimeAsync(2 * 60_000 - 1);
        await service.get(providerID, 'glm-4.5');
        expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(1);
        await expect(service.get(providerID, 'glm-4.5')).resolves.toMatchObject({
          status: 'available',
        });
        expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(4);
      }
    );

    it('does not let a stale success clear a newer rejection from another model', async () => {
      const staleAdapter = deferred<ProviderLimitStatus | null>();
      mocks.fetchProviderLimitFromAdapterMock
        .mockResolvedValueOnce(rejection(401))
        .mockReturnValueOnce(staleAdapter.promise)
        .mockResolvedValueOnce(rejection(403));

      await service.get(providerID, 'glm-4.5');
      await vi.advanceTimersByTimeAsync(60_000);
      const stale = service.get(providerID, 'glm-4.5');
      await vi.waitFor(() =>
        expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(2)
      );
      await service.get(providerID, 'glm-4.7');
      staleAdapter.resolve(available());
      await expect(stale).resolves.toMatchObject({
        status: 'unsupported',
        failureKind: 'authentication',
      });

      await expect(service.get(providerID, 'glm-5')).resolves.toMatchObject({
        status: 'unsupported',
        note: rejection(403).note,
      });
      expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(3);
    });

    it.each([401, 403])(
      'retries changed credentials before a %s cooldown expires',
      async (code) => {
        mocks.fetchProviderLimitFromAdapterMock
          .mockResolvedValueOnce(rejection(code))
          .mockImplementation(async () => available());

        await service.get(providerID, 'glm-4.5');
        mocks.parseProviderAuthStoreMock.mockReturnValue({
          [providerID]: { type: 'api', key: 'new-token' },
        });
        await expect(service.get(providerID, 'glm-4.5')).resolves.toMatchObject({
          status: 'available',
        });
        expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(2);
        expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            authStore: { [providerID]: { type: 'api', key: 'new-token' } },
          })
        );

        // Returning to the old credential must not restore its superseded cooldown.
        await vi.advanceTimersByTimeAsync(60_000);
        mocks.parseProviderAuthStoreMock.mockReturnValue({
          [providerID]: { type: 'api', key: 'same-token' },
        });
        await expect(service.get(providerID, 'glm-4.5')).resolves.toMatchObject({
          status: 'available',
        });
        expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(3);
      }
    );

    it.each([401, 403])('clears an unexpired %s cooldown with clearCache', async (code) => {
      mocks.fetchProviderLimitFromAdapterMock
        .mockResolvedValueOnce(rejection(code))
        .mockImplementation(async () => available());

      await service.get(providerID, 'glm-4.5');
      await service.get(providerID, 'glm-4.5');
      expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(1);

      service.clearCache();
      await expect(service.get(providerID, 'glm-4.5')).resolves.toMatchObject({
        status: 'available',
      });
      expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(2);
    });
  });

  it.each(['anthropic', 'claude-agent'])(
    'rechecks %s credentials instead of suppressing file-backed rotation for the session',
    async (providerID) => {
      const server = createProviderServer([{ id: providerID, models: {} }]);
      const service = new ProviderLimitService(server);
      mocks.parseProviderAuthStoreMock.mockReturnValue({
        anthropic: { type: 'oauth', access: 'token-1' },
      });
      mocks.fetchProviderLimitFromAdapterMock.mockResolvedValue({
        providerID,
        modelID: null,
        status: 'unsupported',
        source: 'provider',
        checkedAt: Date.now(),
        note: 'Anthropic usage endpoint rejected credentials (401)',
      });

      await expect(service.get(providerID, null)).resolves.toMatchObject({
        providerID,
        modelID: null,
        status: 'unsupported',
        note: 'Anthropic usage endpoint rejected credentials (401)',
      });
      expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(60_000);
      await expect(service.get(providerID, null)).resolves.toEqual({
        providerID,
        modelID: null,
        status: 'unsupported',
        source: 'provider',
        checkedAt: Date.now(),
        note: 'Anthropic usage endpoint rejected credentials (401)',
      });
      expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(2);
    }
  );

  it('retries a cached auth failure after the auth store snapshot changes', async () => {
    const sourceCheckedAt = Date.now();
    const server = createProviderServer([{ id: 'anthropic', models: {} }]);
    const service = new ProviderLimitService(server);
    mocks.parseProviderAuthStoreMock
      .mockReturnValueOnce({ anthropic: { type: 'oauth', access: 'token-1' } })
      .mockReturnValueOnce({ anthropic: { type: 'oauth', access: 'token-2' } });
    mocks.fetchProviderLimitFromAdapterMock
      .mockResolvedValueOnce({
        providerID: 'anthropic',
        modelID: null,
        status: 'unsupported',
        source: 'provider',
        checkedAt: Date.now(),
        note: 'Anthropic usage endpoint rejected credentials (401)',
      })
      .mockResolvedValueOnce({
        providerID: 'anthropic',
        modelID: null,
        status: 'available',
        source: 'provider',
        checkedAt: Date.now(),
        note: 'Polled Anthropic OAuth usage endpoint',
        windows: [
          {
            id: 'five_hour',
            label: '5-Hour Limit',
            unit: 'unknown',
            remaining: 80,
            limit: 100,
            resetAt: null,
            percent: 20,
          },
        ],
      });

    await service.get('anthropic', null);
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    await expect(service.get('anthropic', null)).resolves.toEqual({
      providerID: 'anthropic',
      modelID: null,
      status: 'available',
      source: 'provider',
      checkedAt: sourceCheckedAt,
      note: 'Polled Anthropic OAuth usage endpoint',
      windows: [
        {
          id: 'five_hour',
          label: '5-Hour Limit',
          unit: 'unknown',
          remaining: 80,
          limit: 100,
          resetAt: null,
          percent: 20,
        },
      ],
    });
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(2);
  });

  it('contains adapter exceptions into an error status instead of rejecting', async () => {
    mocks.fetchProviderLimitFromAdapterMock.mockRejectedValueOnce(
      new Error('adapter blew up on a provider deploy')
    );
    const service = new ProviderLimitService(createServer());

    await expect(service.get('openai', 'gpt-5.4')).resolves.toMatchObject({
      providerID: 'openai',
      modelID: 'gpt-5.4',
      status: 'error',
      source: 'provider',
      note: 'Provider limit adapter failed: adapter blew up on a provider deploy',
    });
  });

  it('times out a non-settling adapter and retries after the error cache expires', async () => {
    mocks.fetchProviderLimitFromAdapterMock.mockReturnValueOnce(deferred().promise);
    const service = new ProviderLimitService(createServer());

    const first = service.get('openai', 'gpt-5.4');
    const duplicate = service.get('openai', 'gpt-5.4');
    expect(duplicate).toBe(first);
    await vi.waitFor(() =>
      expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(1)
    );

    await vi.advanceTimersByTimeAsync(12_000);
    await expect(first).resolves.toMatchObject({
      providerID: 'openai',
      modelID: 'gpt-5.4',
      status: 'error',
      source: 'provider',
      note: 'Provider quota lookup failed: Provider quota lookup timed out after 12000ms',
    });

    mocks.fetchProviderLimitFromAdapterMock.mockResolvedValue(null);
    await vi.advanceTimersByTimeAsync(15_000);
    await service.get('openai', 'gpt-5.4');
    expect(mocks.fetchProviderLimitFromAdapterMock).toHaveBeenCalledTimes(2);
  });

  it('serves the last successful snapshot when the adapter later throws', async () => {
    vi.useFakeTimers();
    try {
      const available = createStatus('available');
      mocks.fetchProviderLimitFromAdapterMock.mockResolvedValueOnce(available);
      const service = new ProviderLimitService(createServer());

      await expect(service.get('openai', 'gpt-5.4')).resolves.toMatchObject({
        status: 'available',
      });

      vi.advanceTimersByTime(6 * 60_000);
      mocks.fetchProviderLimitFromAdapterMock.mockRejectedValueOnce(new Error('boom'));
      await expect(service.get('openai', 'gpt-5.4')).resolves.toMatchObject({
        status: 'available',
        note: expect.stringContaining('Showing the last successful quota snapshot'),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('contains provider metadata failures into an error status instead of rejecting', async () => {
    const server = {
      request: vi.fn(async () => {
        throw new Error('OpenCode server unreachable');
      }),
    };
    const service = new ProviderLimitService(server);

    await expect(service.get('openai', 'gpt-5.4')).resolves.toMatchObject({
      providerID: 'openai',
      modelID: 'gpt-5.4',
      status: 'error',
      source: 'opencode',
      note: 'Failed to load provider metadata: OpenCode server unreachable',
    });
  });
});
