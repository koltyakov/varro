/* oxlint-disable anti-slop/no-module-mocking -- Real adapters must find decoy logins in a private home directory. */
import * as fs from 'fs/promises';
import type * as OsModule from 'os';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v2AuthStore from './auth-store';
import { ProviderQuotaCoordinator } from './coordinator';
import { ProviderLimitService } from './service';

const local = vi.hoisted(() => ({ home: '' }));
vi.mock('os', async () => {
  const actual = await vi.importActual<typeof OsModule>('os');
  const homedir = () => local.home;
  return { ...actual, homedir, default: { ...actual, homedir } };
});

type Credential = {
  id: string;
  integrationID: string;
  active: boolean;
  value: { type: 'key'; key: string } | { type: 'oauth'; access: string };
};

const oauth = (access: string) => ({ type: 'oauth' as const, access });
const key = (value: string) => ({ type: 'key' as const, key: value });

const PAYLOADS = new Map<string, object>([
  ['api.anthropic.com', { five_hour: { utilization: 20 } }],
  [
    'api.github.com',
    { quota_snapshots: { chat: { entitlement: 100, remaining: 40, unlimited: false } } },
  ],
  [
    'cloudcode-pa.googleapis.com',
    { buckets: [{ remainingFraction: 0.75, modelId: 'gemini-2.5-pro' }] },
  ],
  ['openrouter.ai', { data: { limit: 10, usage: 4 } }],
  [
    'api.z.ai',
    {
      success: true,
      data: { limits: [{ type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 30 }] },
    },
  ],
  [
    'api.minimax.io',
    { model_remains: [{ current_interval_total_count: 100, current_interval_usage_count: 55 }] },
  ],
  ['api.kimi.com', { usage: { limit: 100, remaining: 35 } }],
  ['ollama.com', { limits: { session: { usage: 0.1 } } }],
  ['cli-chat-proxy.grok.com', { config: { creditUsagePercent: 15 } }],
]);

describe('ProviderLimitService on an attached V2 server', () => {
  let root: string;
  let service: ProviderLimitService;
  let sentTokens: string[];

  beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), 'varro-attached-limits-'));
    local.home = join(root, 'home');
    // Logins on this machine that can belong to a different account than the server's.
    await fs.mkdir(join(local.home, '.claude'), { recursive: true });
    await fs.writeFile(
      join(local.home, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'local-anthropic' } })
    );
    vi.stubEnv('GH_CONFIG_DIR', join(root, 'gh'));
    await fs.mkdir(join(root, 'gh'));
    await fs.writeFile(
      join(root, 'gh', 'hosts.yml'),
      'github.com:\n    oauth_token: local-github-copilot\n'
    );
    vi.stubEnv('GEMINI_HOME', join(root, 'no-gemini'));
    vi.stubEnv('GEMINI_ACCESS_TOKEN', 'local-gemini');
    vi.spyOn(v2AuthStore, 'readOpenCodeV2AuthStore').mockResolvedValue({});
    sentTokens = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: { headers?: Record<string, string> }) => {
        sentTokens.push((init?.headers?.Authorization ?? '').replace('Bearer ', ''));
        const payload = PAYLOADS.get(new URL(input).hostname);
        return payload ? Response.json(payload) : new Response(null, { status: 404 });
      })
    );
  });

  afterEach(async () => {
    service.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  function connect(
    provider: { id: string; integrationID?: string },
    credentials: Credential[],
    isAttachOnly = true
  ) {
    const request = vi.fn(async (_method: string, path: string) => {
      if (path === '/config/providers') return { providers: [{ models: {}, ...provider }] };
      if (path === '/api/credential') return { data: credentials };
      throw new Error('404 Not found');
    });
    service = new ProviderLimitService(
      { apiVersion: 2, url: 'http://127.0.0.1:4096', isAttachOnly, request },
      new ProviderQuotaCoordinator(join(root, 'quota'))
    );
    return () => request.mock.calls.map(([, path]) => path);
  }

  it.each([
    { id: 'anthropic', value: oauth('server-token'), remaining: 80 },
    { id: 'github-copilot', value: oauth('server-token'), remaining: 40 },
    { id: 'google', value: oauth('server-token'), remaining: 75 },
    { id: 'openrouter', value: key('server-token'), remaining: 6 },
    { id: 'zai', value: key('server-token'), remaining: 70 },
    { id: 'zai-coding-plan', from: 'zai', value: key('server-token'), remaining: 70 },
    { id: 'minimax', value: key('server-token'), remaining: 55 },
    { id: 'kimi-for-coding', value: key('server-token'), remaining: 35 },
    { id: 'ollama-cloud', value: key('server-token'), remaining: 90 },
    { id: 'xai', value: oauth('server-token'), remaining: 85 },
  ])(
    'reads $id limits with only the active account on the server',
    async ({ id, from = id, value, remaining }) => {
      connect({ id }, [
        { id: 'cred_1', integrationID: from, active: false, value: key('inactive-token') },
        { id: 'cred_2', integrationID: 'mistral', active: true, value: key('unrelated-token') },
        { id: 'cred_3', integrationID: from, active: true, value },
        { id: 'cred_4', integrationID: from, active: false, value: key('inactive-token') },
      ]);

      expect(await service.get(id, null)).toMatchObject({
        providerID: id,
        status: 'available',
        windows: [{ remaining }],
      });
      expect(new Set(sentTokens)).toEqual(new Set(['server-token']));
      expect(v2AuthStore.readOpenCodeV2AuthStore).not.toHaveBeenCalled();
    }
  );

  it.each([
    { id: 'anthropic', localToken: 'local-anthropic' },
    { id: 'github-copilot', localToken: 'local-github-copilot' },
    { id: 'gemini', localToken: 'local-gemini' },
  ])('uses a local $id login only when the server is not attached', async ({ id, localToken }) => {
    connect({ id }, []);
    expect(await service.get(id, null)).toMatchObject({ status: 'unsupported' });
    expect(sentTokens).toEqual([]);
    service.dispose();

    connect({ id }, [], false);
    expect(await service.get(id, null)).toMatchObject({ status: 'available' });
    expect(sentTokens).toEqual([localToken]);
  });

  it('ignores local Anthropic status files and proxies, which can show another account', async () => {
    const data = join(local.home, '.onwatch', 'data');
    await fs.mkdir(data, { recursive: true });
    await fs.writeFile(
      join(data, 'anthropic-statusline.json'),
      JSON.stringify({ rate_limits: { five_hour: { used_percentage: 99 } } })
    );
    const provider = { id: 'anthropic', options: { baseURL: 'http://127.0.0.1:3456' } };
    const credentials = [
      { id: 'cred_1', integrationID: 'anthropic', active: true, value: oauth('server-token') },
    ];
    connect(provider, credentials);
    expect(await service.get('anthropic', null)).toMatchObject({
      status: 'available',
      windows: [{ id: 'five_hour', remaining: 80 }],
    });
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([
      'https://api.anthropic.com/api/oauth/usage',
    ]);
    service.dispose();

    connect(provider, credentials, false);
    expect(await service.get('anthropic', null)).toMatchObject({
      windows: [{ id: 'five_hour', remaining: 1 }],
    });
  });

  it.each([
    { id: 'claude-agent' },
    { id: 'varro-claude' },
    { id: 'antigravity' },
    { id: 'opencode-go' },
    // Console pays for this provider, so its own stored key has unrelated limits.
    { id: 'openrouter', integrationID: 'opencode' },
  ])('does not request credentials for unsupported provider %o', async (provider) => {
    const requestedPaths = connect(provider, [
      { id: 'cred_1', integrationID: provider.id, active: true, value: key('server-token') },
    ]);
    expect(await service.get(provider.id, null)).toMatchObject({
      status: 'unsupported',
      note: expect.stringContaining('attach-only mode'),
    });
    expect(requestedPaths()).toContain('/config/providers');
    expect(requestedPaths()).not.toContain('/api/credential');
    expect(sentTokens).toEqual([]);
  });

  it('retries after the server briefly fails to return credentials', async () => {
    let available = false;
    service = new ProviderLimitService(
      {
        apiVersion: 2,
        isAttachOnly: true,
        request: async (_method: string, path: string) => {
          if (path === '/config/providers')
            return { providers: [{ id: 'kimi-for-coding', models: {} }] };
          if (!available) throw new Error('503 unavailable');
          return {
            data: [
              {
                id: 'c',
                integrationID: 'kimi-for-coding',
                active: true,
                value: key('server-token'),
              },
            ],
          };
        },
      },
      new ProviderQuotaCoordinator(join(root, 'quota'))
    );
    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now + (available ? 16_000 : 0));
    expect(await service.get('kimi-for-coding', null)).toMatchObject({ status: 'error' });
    available = true;
    expect(await service.get('kimi-for-coding', null)).toMatchObject({ status: 'available' });
  });
});
