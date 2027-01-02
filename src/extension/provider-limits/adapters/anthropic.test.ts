/* oxlint-disable anti-slop/no-module-mocking, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- These adapter tests model external credential and response dictionaries at the module boundary. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { readFileMock } = vi.hoisted(() => ({
  readFileMock: vi.fn(),
}));

const { execFileMock } = vi.hoisted(() => ({ execFileMock: vi.fn() }));
vi.mock('child_process', () => ({ execFile: execFileMock }));

const { statMock } = vi.hoisted(() => ({
  statMock: vi.fn(),
}));

const { mkdirMock, writeFileMock, renameMock, rmMock } = vi.hoisted(() => ({
  mkdirMock: vi.fn(),
  writeFileMock: vi.fn(),
  renameMock: vi.fn(),
  rmMock: vi.fn(),
}));

import { createAnthropicAdapter } from './anthropic';
import type { ProviderMetadata } from '../types';

vi.mock('fs/promises', () => ({
  mkdir: mkdirMock,
  readFile: readFileMock,
  rename: renameMock,
  rm: rmMock,
  stat: statMock,
  writeFile: writeFileMock,
  default: {
    mkdir: mkdirMock,
    readFile: readFileMock,
    rename: renameMock,
    rm: rmMock,
    stat: statMock,
    writeFile: writeFileMock,
  },
}));

import { mkdir, readFile, rename, rm, stat, writeFile } from 'fs/promises';
import { VARRO_USER_AGENT } from '../adapter-utils';

const adapter = createAnthropicAdapter();
const claudeAgentUsageUrl = 'https://api.anthropic.com/api/oauth/usage?cedar_ember=1';

const provider: ProviderMetadata = {
  id: 'anthropic',
  options: { apiKey: 'opencode-oauth-dummy-key' },
  models: {},
};

const fetchStatus = (overrides: Partial<Parameters<typeof adapter.fetch>[0]> = {}) =>
  adapter.fetch({ provider, authStore: {}, modelID: null, checkedAt: 1_000, ...overrides });

const localProxyProvider: ProviderMetadata = {
  id: 'anthropic',
  options: {
    apiKey: 'x',
    baseURL: 'http://127.0.0.1:3456',
  },
  models: {},
};

// Credential writes settle within a few event-loop turns; poll often instead of every 50 ms.
const settle = (assertion: () => void) => vi.waitFor(assertion, { interval: 5 });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('createAnthropicAdapter', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', '');
    execFileMock.mockReset();
    execFileMock.mockImplementation((_command, _args, _options, callback: (error: Error) => void) =>
      callback(new Error('No Keychain entry'))
    );
    vi.mocked(mkdir).mockReset();
    vi.mocked(mkdir).mockResolvedValue(undefined);
    vi.mocked(readFile).mockReset();
    vi.mocked(rename).mockReset();
    vi.mocked(rm).mockReset();
    vi.mocked(rm).mockResolvedValue(undefined);
    vi.mocked(stat).mockReset();
    vi.mocked(writeFile).mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('matches Anthropic providers so fetch can resolve file-backed OAuth', () => {
    expect(adapter.matches(provider, {})).toBe(true);
    expect(adapter.matches({ ...provider, id: 'claude-agent' }, {})).toBe(true);
    expect(adapter.matches({ ...provider, id: 'claude-agent-copy' }, {})).toBe(false);
  });

  it('loads Claude Agent quotas from Claude Code instead of the separate Anthropic account', async () => {
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({ claudeAiOauth: { accessToken: 'claude-code-token' } })
    );
    vi.mocked(fetch).mockResolvedValue(
      Response.json({ five_hour: { utilization: 20 }, seven_day: { utilization: 30 } })
    );
    const status = await adapter.fetch({
      provider: { id: 'claude-agent', models: {} },
      authStore: { anthropic: { type: 'oauth', access: 'other-account-token' } },
      modelID: 'opus',
      checkedAt: 1_000,
      coordinate: async (identity, poll, observation) => {
        expect(identity).toEqual([
          'claude-agent-usage-v3',
          claudeAgentUsageUrl,
          'claude-code-token',
        ]);
        const result = await poll();
        expect(await observation?.isIdentityCurrent?.({})).toBe(true);
        vi.mocked(readFile).mockResolvedValue(
          JSON.stringify({ claudeAiOauth: { accessToken: 'rotated-token' } })
        );
        expect(await observation?.isIdentityCurrent?.({})).toBe(false);
        return result;
      },
    });

    expect(fetch).toHaveBeenCalledWith(
      claudeAgentUsageUrl,
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer claude-code-token',
          'User-Agent': 'claude-cli/2.1.334 (external, cli)',
        }),
      })
    );
    expect(status).toMatchObject({
      providerID: 'claude-agent',
      modelID: 'opus',
      status: 'available',
      windows: [
        { id: 'five_hour', remaining: 80, limit: 100 },
        { id: 'seven_day', remaining: 70, limit: 100 },
      ],
    });
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('reports the remaining uses and expirations of active Claude Code reset grants', async () => {
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'claude-token');
    const checkedAt = Date.parse('2026-12-09T00:00:00Z');
    const grant = {
      id: 'fable',
      label: 'Fable reset',
      resets_total: 3,
      resets_left: 2,
      ends_at: '2026-12-31T00:00:00Z',
      usable_now: false,
      use_requires_limit: true,
    };
    vi.mocked(fetch).mockResolvedValue(
      Response.json({
        five_hour: { utilization: 20 },
        cedar_ember: {
          eligible: true,
          at_limit: false,
          grants: [
            grant,
            { id: 'weekly', label: 'Weekly reset', resets_left: 1, ends_at: null },
            { ...grant, resets_left: 0 },
            { ...grant, paused: true },
            { ...grant, starts_at: '2026-12-10T00:00:00Z' },
            { ...grant, ends_at: '2026-12-09T00:00:00Z' },
            { ...grant, ends_at: 'invalid date' },
            { ...grant, resets_left: 1.5 },
          ],
        },
      })
    );

    const status = await fetchStatus({ provider: { id: 'claude-agent', models: {} }, checkedAt });
    expect(status).toMatchObject({
      status: 'available',
      windows: [{ id: 'five_hour', remaining: 80 }],
      usageLimitResets: {
        availableCount: 3,
        credits: [
          { title: 'Fable reset', expiresAt: Date.parse(grant.ends_at) },
          { title: 'Fable reset', expiresAt: Date.parse(grant.ends_at) },
          { title: 'Weekly reset', expiresAt: null },
        ],
      },
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    undefined,
    { eligible: false, grants: [{ resets_left: 1 }] },
    { eligible: true, grants: [{ resets_left: 0 }] },
    { eligible: true, grants: {} },
  ])('keeps usage windows when there are no available Claude Code grants: %j', async (grants) => {
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'claude-token');
    vi.mocked(fetch).mockResolvedValue(
      Response.json({ five_hour: { utilization: 20 }, cedar_ember: grants })
    );
    const status = await fetchStatus({ provider: { id: 'claude-agent', models: {} } });
    expect(status).toMatchObject({ status: 'available', windows: [{ remaining: 80 }] });
    expect(status).not.toHaveProperty('usageLimitResets');
  });

  it('reads the weekly Fable limit from the usage endpoint limits list', async () => {
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({ claudeAiOauth: { accessToken: 'claude-code-token' } })
    );
    vi.mocked(fetch).mockResolvedValue(
      Response.json({
        five_hour: { utilization: 20 },
        seven_day: { utilization: 30 },
        seven_day_overage_included: { utilization: 99 },
        extra_usage: { is_enabled: true, utilization: 5, monthly_limit: 100, used_credits: 5 },
        limits: [
          { kind: 'session', group: 'session', percent: 20 },
          {
            kind: 'weekly_scoped',
            group: 'weekly',
            percent: 41.5,
            resets_at: '2026-11-30T00:00:00Z',
            scope: { model: { display_name: 'Fable' } },
          },
        ],
      })
    );

    const status = await fetchStatus({ provider: { id: 'claude-agent', models: {} } });

    expect(status).toMatchObject({
      status: 'available',
      windows: [
        { id: 'five_hour' },
        { id: 'seven_day' },
        {
          id: 'seven_day_fable',
          label: 'Weekly Fable',
          remaining: 58.5,
          limit: 100,
          percent: 41.5,
          resetAt: Date.parse('2026-11-30T00:00:00Z'),
        },
        { id: 'extra_usage' },
      ],
    });
  });

  it.each([
    ['max', 'default_claude_max_5x', 'Max 5x'],
    ['max', 'default_claude_max_20x', 'Max 20x'],
    ['max', undefined, 'Max'],
    ['pro', 'default_claude_pro', 'Pro'],
    ['constructor', undefined, undefined],
  ])(
    'reports the Claude Code %s subscription with tier %s as %s',
    async (subscriptionType, rateLimitTier, planName) => {
      vi.mocked(readFile).mockResolvedValue(
        JSON.stringify({
          claudeAiOauth: { accessToken: 'claude-code-token', subscriptionType, rateLimitTier },
        })
      );
      vi.mocked(fetch).mockResolvedValue(Response.json({ five_hour: { utilization: 20 } }));

      const status = await fetchStatus({ provider: { id: 'claude-agent', models: {} } });

      expect(status).toMatchObject({ status: 'available' });
      expect(status.status === 'available' ? status.planName : null).toBe(planName);
    }
  );

  it('falls back to the legacy Fable weekly key without a limits list', async () => {
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({ claudeAiOauth: { accessToken: 'claude-code-token' } })
    );
    vi.mocked(fetch).mockResolvedValue(
      Response.json({
        five_hour: { utilization: 20 },
        seven_day_overage_included: { utilization: 12 },
      })
    );

    const status = await fetchStatus({ provider: { id: 'claude-agent', models: {} } });

    expect(status).toMatchObject({
      status: 'available',
      windows: [
        { id: 'five_hour' },
        { id: 'seven_day_fable', label: 'Weekly Fable', remaining: 88 },
      ],
    });
  });

  it('does not substitute Anthropic credentials when Claude Agent has no Claude Code login', async () => {
    vi.mocked(readFile).mockRejectedValue(new Error('No credential file'));
    const status = await fetchStatus({
      provider: { id: 'claude-agent', models: {} },
      authStore: { anthropic: { type: 'oauth', access: 'other-account-token' } },
    });
    expect(status).toMatchObject({ providerID: 'claude-agent', status: 'unsupported' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('polls provider-wide Claude Agent quotas after its idle statusline becomes stale', async () => {
    const checkedAt = Date.now();
    vi.mocked(stat).mockResolvedValue({
      isFile: () => true,
      mtimeMs: checkedAt - 10 * 60_000,
    } as Awaited<ReturnType<typeof stat>>);
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({ claudeAiOauth: { accessToken: 'idle-claude-token' } })
    );
    vi.mocked(fetch).mockResolvedValue(
      Response.json({ five_hour: { utilization: 20 }, seven_day: { utilization: 30 } })
    );

    const status = await fetchStatus({ provider: { id: 'claude-agent', models: {} }, checkedAt });

    expect(status).toMatchObject({
      providerID: 'claude-agent',
      modelID: null,
      status: 'available',
      checkedAt,
      windows: [
        { id: 'five_hour', remaining: 80 },
        { id: 'seven_day', remaining: 70 },
      ],
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      claudeAgentUsageUrl,
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer idle-claude-token' }),
      })
    );
    expect(writeFile).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
  });

  it('uses an explicit Claude Code OAuth token before saved credentials', async () => {
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'explicit-token');
    vi.mocked(fetch).mockResolvedValue(Response.json({ five_hour: { utilization: 10 } }));
    const status = await fetchStatus({
      provider: { id: 'claude-agent', models: {} },
      modelID: 'sonnet',
    });
    expect(status).toMatchObject({ providerID: 'claude-agent', status: 'available' });
    expect(fetch).toHaveBeenCalledWith(
      claudeAgentUsageUrl,
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer explicit-token' }),
      })
    );
    expect(execFileMock).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('directs expired Claude Agent file credentials to claude auth login without rotating them', async () => {
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({
        claudeAiOauth: { accessToken: 'expired-token', refreshToken: 'claude-owned-refresh' },
      })
    );
    vi.mocked(fetch).mockResolvedValue(new Response('{}', { status: 401 }));
    const status = await fetchStatus({
      provider: { id: 'claude-agent', models: {} },
      modelID: 'opus',
      coordinate: async (_identity, poll) => poll(),
    });
    expect(status).toMatchObject({
      providerID: 'claude-agent',
      status: 'unsupported',
      note: 'Anthropic usage endpoint rejected credentials (401). Run claude auth login to sign in again.',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(writeFile).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
    expect(mkdir).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== 'darwin')(
    'prefers macOS Keychain and leaves its token rotation to Claude Code',
    async () => {
      execFileMock.mockImplementation(
        (_command, _args, _options, callback: (error: null, stdout: string) => void) =>
          callback(
            null,
            JSON.stringify({
              claudeAiOauth: { accessToken: 'keychain-token', refreshToken: 'keychain-refresh' },
            })
          )
      );
      vi.mocked(fetch).mockResolvedValue(new Response('{}', { status: 401 }));
      const status = await fetchStatus({
        provider: { id: 'claude-agent', models: {} },
        modelID: 'opus',
      });
      expect(execFileMock).toHaveBeenCalledWith(
        '/usr/bin/security',
        ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
        expect.objectContaining({ timeout: 2_000, maxBuffer: 256 * 1024 }),
        expect.any(Function)
      );
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith(
        claudeAgentUsageUrl,
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: 'Bearer keychain-token' }),
        })
      );
      expect(status).toMatchObject({ providerID: 'claude-agent', status: 'unsupported' });
      expect(readFile).not.toHaveBeenCalled();
      expect(writeFile).not.toHaveBeenCalled();
      expect(rename).not.toHaveBeenCalled();
    }
  );

  it('keeps fresh Claude Agent statusline limits when there is no login to poll', async () => {
    vi.mocked(stat).mockResolvedValue({
      isFile: () => true,
      mtimeMs: Date.now(),
    } as Awaited<ReturnType<typeof stat>>);
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({
        rate_limits: {
          five_hour: { used_percentage: 25 },
          seven_day: { used_percentage: 50 },
        },
      })
    );
    const status = await fetchStatus({
      provider: { id: 'claude-agent', models: {} },
      modelID: 'sonnet',
    });
    expect(status).toMatchObject({
      providerID: 'claude-agent',
      modelID: 'sonnet',
      status: 'available',
      windows: [
        { id: 'five_hour', remaining: 75 },
        { id: 'seven_day', remaining: 50 },
      ],
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('adds OAuth reset grants to fresh Claude Agent statusline windows', async () => {
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'claude-token');
    vi.mocked(stat).mockResolvedValue({
      isFile: () => true,
      mtimeMs: Date.now(),
    } as Awaited<ReturnType<typeof stat>>);
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({
        rate_limits: { five_hour: { used_percentage: 25 }, seven_day: { used_percentage: 50 } },
      })
    );
    vi.mocked(fetch).mockResolvedValue(
      Response.json({
        five_hour: { utilization: 10 },
        cedar_ember: { eligible: true, grants: [{ id: 'weekly', resets_left: 1, ends_at: null }] },
      })
    );
    const status = await fetchStatus({ provider: { id: 'claude-agent', models: {} } });
    expect(status).toMatchObject({
      windows: [
        { id: 'five_hour', remaining: 75 },
        { id: 'seven_day', remaining: 50 },
      ],
      usageLimitResets: { availableCount: 1 },
    });
  });

  it('marks statusline limits stale when they are completed from a retained snapshot', async () => {
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'claude-token');
    const checkedAt = Date.now();
    vi.mocked(stat).mockResolvedValue({
      isFile: () => true,
      mtimeMs: checkedAt,
    } as Awaited<ReturnType<typeof stat>>);
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({ rate_limits: { five_hour: { used_percentage: 25 } } })
    );
    const status = await fetchStatus({
      provider: { id: 'claude-agent', models: {} },
      checkedAt,
      coordinate: async (_identity, _poll, observation) => {
        // An explicit token may belong to another account than the signed-in one.
        expect(observation?.accountID).toBeUndefined();
        return {
          providerID: 'claude-agent',
          status: 'available',
          source: 'provider',
          checkedAt: checkedAt - 60_000,
          stale: true,
          retryAt: checkedAt + 60_000,
          windows: [
            {
              id: 'seven_day_fable',
              label: 'Weekly Fable',
              unit: 'unknown',
              remaining: 60,
              limit: 100,
              resetAt: null,
            },
          ],
        };
      },
    });
    expect(status).toMatchObject({
      stale: true,
      retryAt: checkedAt + 60_000,
      checkedAt: checkedAt - 60_000,
      windows: [{ id: 'seven_day_fable' }, { id: 'five_hour', remaining: 75 }],
    });
  });

  it('advertises local-file and OAuth-refresh capabilities', () => {
    expect(adapter.capabilities).toEqual({
      localFile: true,
      oauthRefresh: true,
    });
  });

  it('skips a file token rotated while waiting without refreshing the old token', async () => {
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({ claudeAiOauth: { accessToken: 'original', refreshToken: 'refresh-secret' } })
    );
    vi.mocked(fetch).mockResolvedValue(Response.json({ five_hour: { utilization: 20 } }));
    const identities: string[][] = [];
    const status = await adapter.fetch({
      provider,
      authStore: {},
      modelID: null,
      checkedAt: 1_000,
      coordinate: async (identity, poll) => {
        identities.push(identity);
        vi.mocked(readFile).mockResolvedValue(
          JSON.stringify({ claudeAiOauth: { accessToken: 'replacement' } })
        );
        return poll();
      },
    });
    expect(status.status).toBe('unsupported');
    expect(identities).toEqual([
      ['anthropic-usage-v2', 'https://api.anthropic.com/api/oauth/usage', 'original'],
    ]);
    expect(fetch).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(mkdir).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
  });

  it('prefers a fresh statusline bridge file before polling the API', async () => {
    const coordinate = vi.fn();
    vi.mocked(stat).mockResolvedValue({
      isFile: () => true,
      mtimeMs: Date.now(),
    } as Awaited<ReturnType<typeof stat>>);
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({
        rate_limits: {
          five_hour: { used_percentage: 42.5, resets_at: 1_766_000_000 },
          seven_day: { used_percentage: 15.2, resets_at: 1_766_400_000 },
        },
      })
    );

    const status = await fetchStatus({ modelID: 'claude-sonnet-4', coordinate });

    expect(fetch).not.toHaveBeenCalled();
    expect(coordinate).not.toHaveBeenCalled();
    expect(status).toEqual({
      providerID: 'anthropic',
      modelID: 'claude-sonnet-4',
      status: 'available',
      source: 'provider',
      checkedAt: 1_000,
      note: 'Read from Anthropic statusline bridge file',
      windows: [
        {
          id: 'five_hour',
          label: '5-Hour Limit',
          unit: 'unknown',
          remaining: 57.5,
          limit: 100,
          resetAt: 1_766_000_000_000,
          percent: 42.5,
        },
        {
          id: 'seven_day',
          label: 'Weekly All-Model',
          unit: 'unknown',
          remaining: 84.8,
          limit: 100,
          resetAt: 1_766_400_000_000,
          percent: 15.2,
        },
      ],
    });
  });

  it('merges fresh statusline windows with richer OAuth windows', async () => {
    vi.mocked(stat).mockResolvedValue({
      isFile: () => true,
      mtimeMs: Date.now(),
    } as Awaited<ReturnType<typeof stat>>);
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({
        rate_limits: {
          five_hour: { used_percentage: 42.5, resets_at: 1_766_000_000 },
        },
      })
    );
    vi.mocked(fetch).mockResolvedValue(
      Response.json({
        monthly_limit: {
          utilization: 70,
          monthly_limit: 100,
          used_credits: 70,
          resets_at: '2026-03-31T23:59:59Z',
          is_enabled: true,
        },
      })
    );

    const status = await fetchStatus({
      authStore: { anthropic: { type: 'oauth', access: 'anthropic-auth-store-token' } },
      modelID: 'claude-sonnet-4',
    });

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(status).toEqual({
      providerID: 'anthropic',
      modelID: 'claude-sonnet-4',
      status: 'available',
      source: 'provider',
      checkedAt: 1_000,
      note: 'Read from Anthropic statusline bridge file + Polled Anthropic OAuth usage endpoint',
      windows: [
        {
          id: 'monthly_limit',
          label: 'Monthly Limit',
          unit: 'credits',
          remaining: 30,
          limit: 100,
          resetAt: Date.parse('2026-03-31T23:59:59Z'),
          percent: 70,
        },
        {
          id: 'five_hour',
          label: '5-Hour Limit',
          unit: 'unknown',
          remaining: 57.5,
          limit: 100,
          resetAt: 1_766_000_000_000,
          percent: 42.5,
        },
      ],
    });
  });

  it('reads local windows outside coordination without refreshing a cached API timestamp', async () => {
    const checkedAt = Date.now();
    vi.mocked(stat).mockResolvedValue({
      isFile: () => true,
      mtimeMs: checkedAt - 1_000,
    } as Awaited<ReturnType<typeof stat>>);
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({
        rate_limits: { five_hour: { used_percentage: 42 } },
      })
    );
    const status = await adapter.fetch({
      provider,
      authStore: { anthropic: { type: 'oauth', access: 'token' } },
      modelID: null,
      checkedAt,
      coordinate: async () => ({
        providerID: 'anthropic',
        modelID: null,
        source: 'provider',
        status: 'available',
        checkedAt: checkedAt - 60_000,
        windows: [
          {
            id: 'seven_day',
            label: 'Weekly All-Model',
            unit: 'unknown',
            remaining: 80,
            limit: 100,
            resetAt: null,
          },
        ],
      }),
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(status).toMatchObject({
      checkedAt: checkedAt - 60_000,
      windows: [
        { id: 'seven_day', remaining: 80 },
        { id: 'five_hour', remaining: 58 },
      ],
    });
  });

  it('reads quota windows from a local Claude proxy when Anthropic uses a loopback base URL', async () => {
    const coordinate = vi.fn();
    vi.mocked(stat).mockRejectedValue(new Error('missing statusline file'));
    vi.mocked(fetch).mockResolvedValue(
      Response.json({
        buckets: [
          {
            type: 'five_hour',
            utilization: 0.42,
            resetsAt: 1_766_000_000_000,
          },
          {
            type: 'seven_day_sonnet',
            utilization: 0.15,
            resetsAt: 1_766_400_000_000,
          },
        ],
        extraUsage: {
          isEnabled: true,
          monthlyLimit: 50,
          usedCredits: 12.5,
          utilization: 0.25,
          currency: 'USD',
        },
      })
    );

    const status = await fetchStatus({
      provider: localProxyProvider,
      modelID: 'claude-sonnet-4',
      coordinate,
    });

    expect(coordinate).not.toHaveBeenCalled();
    const [url, init] = vi.mocked(fetch).mock.calls[0] ?? [];
    expect(String(url)).toBe('http://127.0.0.1:3456/v1/usage/quota');
    expect(init).toEqual(
      expect.objectContaining({
        headers: expect.objectContaining({
          Accept: 'application/json',
          'User-Agent': VARRO_USER_AGENT,
        }),
      })
    );
    expect(status).toEqual({
      providerID: 'anthropic',
      modelID: 'claude-sonnet-4',
      status: 'available',
      source: 'provider',
      checkedAt: 1_000,
      note: 'Read from local Claude proxy quota endpoint',
      windows: [
        {
          id: 'five_hour',
          label: '5-Hour Limit',
          unit: 'unknown',
          remaining: 58,
          limit: 100,
          resetAt: 1_766_000_000_000,
          percent: 42,
        },
        {
          id: 'seven_day_sonnet',
          label: 'Weekly Sonnet',
          unit: 'unknown',
          remaining: 85,
          limit: 100,
          resetAt: 1_766_400_000_000,
          percent: 15,
        },
        {
          id: 'extra_usage',
          label: 'Extra Usage',
          unit: 'credits',
          remaining: 37.5,
          limit: 50,
          resetAt: null,
          percent: 25,
        },
      ],
    });
  });

  it('returns a local proxy error when a loopback Anthropic proxy has no quota data and no OAuth credentials', async () => {
    vi.mocked(stat).mockRejectedValue(new Error('missing statusline file'));
    vi.mocked(fetch).mockResolvedValue(new Response('{}', { status: 404 }));

    const status = await fetchStatus({ provider: localProxyProvider });

    expect(status).toEqual({
      providerID: 'anthropic',
      modelID: null,
      status: 'error',
      source: 'provider',
      checkedAt: 1_000,
      note: 'Local Claude proxy quota endpoint returned 404',
    });
  });

  it.each([undefined, '', '  '])(
    'falls back to Claude credentials with absent or empty OpenCode access (%s)',
    async (access) => {
      vi.mocked(stat).mockRejectedValue(new Error('missing statusline file'));
      vi.mocked(readFile).mockResolvedValue(
        JSON.stringify({ claudeAiOauth: { accessToken: 'anthropic-file-token' } })
      );
      vi.mocked(fetch).mockResolvedValue(
        Response.json({
          five_hour: {
            utilization: 45.2,
            resets_at: '2026-03-04T10:00:00Z',
            is_enabled: true,
          },
          seven_day: {
            utilization: 12.8,
            resets_at: '2026-03-11T10:00:00Z',
            is_enabled: true,
          },
          extra_usage: {
            utilization: 8,
            is_enabled: false,
          },
          unknown_key: {
            utilization: 99,
            is_enabled: true,
          },
        })
      );

      const status = await fetchStatus({
        authStore: access === undefined ? {} : { anthropic: { type: 'oauth', access } },
      });

      expect(fetch).toHaveBeenCalledWith(
        'https://api.anthropic.com/api/oauth/usage',
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer anthropic-file-token',
            'anthropic-beta': 'oauth-2025-04-20',
            'User-Agent': 'claude-code/2.1.334',
          }),
        })
      );
      expect(status).toEqual({
        providerID: 'anthropic',
        modelID: null,
        status: 'available',
        source: 'provider',
        checkedAt: 1_000,
        note: 'Polled Anthropic OAuth usage endpoint',
        windows: [
          {
            id: 'five_hour',
            label: '5-Hour Limit',
            unit: 'unknown',
            remaining: 54.8,
            limit: 100,
            resetAt: Date.parse('2026-03-04T10:00:00Z'),
            percent: 45.2,
          },
          {
            id: 'seven_day',
            label: 'Weekly All-Model',
            unit: 'unknown',
            remaining: 87.2,
            limit: 100,
            resetAt: Date.parse('2026-03-11T10:00:00Z'),
            percent: 12.8,
          },
        ],
      });
    }
  );

  it('uses direct monthly credit bounds when Anthropic exposes them', async () => {
    vi.mocked(stat).mockRejectedValue(new Error('missing statusline file'));
    vi.mocked(fetch).mockResolvedValue(
      Response.json({
        monthly_limit: {
          utilization: 70,
          monthly_limit: 100,
          used_credits: 70,
          resets_at: '2026-03-31T23:59:59Z',
          is_enabled: true,
        },
      })
    );

    const status = await fetchStatus({
      authStore: { anthropic: { type: 'oauth', access: 'anthropic-auth-store-token' } },
      modelID: 'claude-sonnet-4',
    });

    expect(status).toEqual({
      providerID: 'anthropic',
      modelID: 'claude-sonnet-4',
      status: 'available',
      source: 'provider',
      checkedAt: 1_000,
      note: 'Polled Anthropic OAuth usage endpoint',
      windows: [
        {
          id: 'monthly_limit',
          label: 'Monthly Limit',
          unit: 'credits',
          remaining: 30,
          limit: 100,
          resetAt: Date.parse('2026-03-31T23:59:59Z'),
          percent: 70,
        },
      ],
    });
  });

  it('treats auth failures as unsupported', async () => {
    vi.mocked(stat).mockRejectedValue(new Error('missing statusline file'));
    vi.mocked(fetch).mockResolvedValue(new Response('{}', { status: 401 }));

    const status = await fetchStatus({
      authStore: { anthropic: { type: 'oauth', access: 'anthropic-auth-store-token' } },
    });

    expect(status).toEqual({
      providerID: 'anthropic',
      modelID: null,
      status: 'unsupported',
      source: 'provider',
      checkedAt: 1_000,
      note: 'Anthropic usage endpoint rejected credentials (401)',
    });
  });

  it('does not refresh or write credentials after a 429 response', async () => {
    vi.mocked(stat).mockRejectedValue(new Error('missing statusline file'));
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({
        claudeAiOauth: {
          accessToken: 'anthropic-file-token',
          refreshToken: 'anthropic-refresh-token',
          expiresAt: 1_900_000_000_000,
          scopes: ['openid'],
        },
      })
    );
    vi.mocked(fetch).mockResolvedValueOnce(new Response('{}', { status: 429 }));

    const status = await fetchStatus();

    expect(fetch).toHaveBeenCalledWith(
      'https://api.anthropic.com/api/oauth/usage',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer anthropic-file-token',
        }),
      })
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(writeFile).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
    expect(status).toEqual({
      providerID: 'anthropic',
      modelID: null,
      status: 'error',
      source: 'provider',
      checkedAt: 1_000,
      note: 'Anthropic usage endpoint returned 429',
    });
  });

  it('does not pair an OpenCode access token with Claude file refresh credentials', async () => {
    vi.mocked(stat).mockRejectedValue(new Error('missing statusline file'));
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({
        claudeAiOauth: {
          accessToken: 'anthropic-file-token',
          refreshToken: 'anthropic-file-refresh-token',
        },
      })
    );
    vi.mocked(fetch).mockResolvedValueOnce(new Response('{}', { status: 401 }));

    const status = await fetchStatus({
      authStore: { anthropic: { type: 'oauth', access: 'opencode-access-token' } },
    });

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(readFile).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith(
      'https://api.anthropic.com/api/oauth/usage',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer opencode-access-token' }),
      })
    );
    expect(writeFile).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
    expect(status.status).toBe('unsupported');
  });

  it.each([false, true])(
    'refreshes file-backed OAuth credentials and retries after a 401 response (coordinated: %s)',
    async (coordinated) => {
      vi.mocked(stat).mockRejectedValue(new Error('missing statusline file'));
      vi.mocked(readFile).mockResolvedValue(
        JSON.stringify({
          theme: 'dark',
          claudeAiOauth: {
            accessToken: 'anthropic-file-token',
            refreshToken: 'anthropic-refresh-token',
            scopes: ['openid'],
          },
        })
      );
      vi.mocked(fetch)
        .mockResolvedValueOnce(new Response('{}', { status: 401 }))
        .mockResolvedValueOnce(
          Response.json({
            access_token: 'anthropic-refreshed-access-token',
            refresh_token: 'anthropic-refreshed-refresh-token',
          })
        )
        .mockResolvedValueOnce(
          Response.json({
            five_hour: { utilization: 12, is_enabled: true },
          })
        );

      const status = await fetchStatus({
        coordinate: coordinated ? async (_identity, poll) => poll() : undefined,
      });

      expect(fetch).toHaveBeenCalledTimes(3);
      expect(writeFile).toHaveBeenCalledWith(
        expect.stringMatching(/\.claude[\\/]\.credentials\.json\..*\.tmp$/),
        expect.stringContaining('anthropic-refreshed-access-token'),
        { encoding: 'utf-8', mode: 0o600 }
      );
      const written = JSON.parse(String(vi.mocked(writeFile).mock.calls[0]?.[1])) as Record<
        string,
        unknown
      >;
      expect(written).toEqual({
        theme: 'dark',
        claudeAiOauth: {
          accessToken: 'anthropic-refreshed-access-token',
          refreshToken: 'anthropic-refreshed-refresh-token',
          scopes: ['openid'],
        },
      });
      expect(rm).toHaveBeenCalledWith(
        expect.stringMatching(/\.claude[\\/]\.credentials\.json\..*\.tmp$/),
        { force: true }
      );
      expect(status.status).toBe('available');
      expect(status.note).toBe(
        'Polled Anthropic OAuth usage endpoint after refreshing OAuth token'
      );
    }
  );

  it('does not overwrite a refresh token rotated on disk during refresh', async () => {
    vi.mocked(stat).mockRejectedValue(new Error('missing statusline file'));
    vi.mocked(readFile)
      .mockResolvedValueOnce(
        JSON.stringify({
          claudeAiOauth: {
            accessToken: 'old-access',
            refreshToken: 'old-refresh',
          },
        })
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          unrelated: true,
          claudeAiOauth: {
            accessToken: 'external-access',
            refreshToken: 'external-refresh',
          },
        })
      );
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response('{}', { status: 401 }))
      .mockResolvedValueOnce(
        Response.json({
          access_token: 'stale-refreshed-access',
          refresh_token: 'stale-refreshed-refresh',
        })
      )
      .mockResolvedValueOnce(Response.json({ five_hour: { utilization: 10, is_enabled: true } }));

    const status = await fetchStatus();

    expect(status.status).toBe('available');
    expect(writeFile).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
    expect(rm).not.toHaveBeenCalledWith(expect.stringMatching(/\.tmp$/), { force: true });
  });

  it('serializes concurrent credential writes and keeps the first rotated token', async () => {
    vi.mocked(stat).mockRejectedValue(new Error('missing statusline file'));
    let disk = JSON.stringify({
      unrelated: { keep: true },
      claudeAiOauth: {
        accessToken: 'old-access',
        refreshToken: 'old-refresh',
      },
    });
    const tempWrites = new Map<string, string>();
    const renameRelease = deferred<void>();
    const firstRefresh = deferred<Response>();
    const secondRefresh = deferred<Response>();
    let refreshRequests = 0;
    vi.mocked(readFile).mockImplementation(async () => disk);
    vi.mocked(writeFile).mockImplementation(async (path, data) => {
      tempWrites.set(String(path), String(data));
    });
    vi.mocked(rename).mockImplementation(async (from) => {
      await renameRelease.promise;
      disk = tempWrites.get(String(from)) ?? disk;
    });
    vi.mocked(fetch).mockImplementation((input, init) => {
      const url = String(input);
      if (url === 'https://console.anthropic.com/v1/oauth/token') {
        refreshRequests += 1;
        return refreshRequests === 1 ? firstRefresh.promise : secondRefresh.promise;
      }
      const authorization = (init?.headers as Record<string, string> | undefined)?.Authorization;
      if (authorization === 'Bearer old-access') {
        return Promise.resolve(new Response('{}', { status: 401 }));
      }
      return Promise.resolve(Response.json({ five_hour: { utilization: 10, is_enabled: true } }));
    });

    const first = adapter.fetch({ provider, authStore: {}, modelID: null, checkedAt: 1_000 });
    const second = adapter.fetch({ provider, authStore: {}, modelID: null, checkedAt: 1_000 });
    await settle(() => expect(refreshRequests).toBe(2));

    firstRefresh.resolve(Response.json({ access_token: 'access-a', refresh_token: 'refresh-a' }));
    await settle(() => expect(rename).toHaveBeenCalledOnce());
    secondRefresh.resolve(Response.json({ access_token: 'access-b', refresh_token: 'refresh-b' }));
    await Promise.resolve();
    expect(writeFile).toHaveBeenCalledTimes(1);

    renameRelease.resolve();
    await Promise.all([first, second]);

    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(rename).toHaveBeenCalledTimes(1);
    expect(JSON.parse(disk)).toEqual({
      unrelated: { keep: true },
      claudeAiOauth: {
        accessToken: 'access-a',
        refreshToken: 'refresh-a',
      },
    });
  });

  it('removes the temporary credential file when the atomic update fails', async () => {
    vi.mocked(stat).mockRejectedValue(new Error('missing statusline file'));
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({
        claudeAiOauth: {
          accessToken: 'old-access',
          refreshToken: 'old-refresh',
        },
      })
    );
    vi.mocked(rename).mockRejectedValue(new Error('rename failed'));
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response('{}', { status: 401 }))
      .mockResolvedValueOnce(
        Response.json({ access_token: 'new-access', refresh_token: 'new-refresh' })
      );

    const status = await fetchStatus();

    expect(status).toMatchObject({
      status: 'error',
      note: 'Anthropic usage endpoint returned 401 and refreshed credentials could not be saved',
    });
    expect(rm).toHaveBeenCalledWith(
      expect.stringMatching(/\.claude[\\/]\.credentials\.json\..*\.tmp$/),
      { force: true }
    );
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('retries against an external write and preserves its unrelated fields', async () => {
    vi.mocked(stat).mockRejectedValue(new Error('missing statusline file'));
    let disk = JSON.stringify({
      claudeAiOauth: { accessToken: 'old-access', refreshToken: 'old-refresh' },
      original: true,
    });
    const tempWrites = new Map<string, string>();
    let contentWrites = 0;
    vi.mocked(readFile).mockImplementation(async () => disk);
    vi.mocked(writeFile).mockImplementation(async (path, data) => {
      tempWrites.set(String(path), String(data));
      contentWrites += 1;
      if (contentWrites === 1) {
        disk = JSON.stringify({
          claudeAiOauth: { accessToken: 'external-access', refreshToken: 'old-refresh' },
          external: { keep: true },
        });
      }
    });
    vi.mocked(rename).mockImplementation(async (from) => {
      disk = tempWrites.get(String(from)) ?? disk;
    });
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response('{}', { status: 401 }))
      .mockResolvedValueOnce(
        Response.json({ access_token: 'new-access', refresh_token: 'new-refresh' })
      )
      .mockResolvedValueOnce(Response.json({ five_hour: { utilization: 10, is_enabled: true } }));

    const status = await fetchStatus();

    expect(status.status).toBe('available');
    expect(writeFile).toHaveBeenCalledTimes(2);
    expect(JSON.parse(disk)).toEqual({
      claudeAiOauth: { accessToken: 'new-access', refreshToken: 'new-refresh' },
      external: { keep: true },
    });
  });

  it('recovers a stale cross-process credential lock', async () => {
    type LockHolder = 'crashed process' | 'this process' | null;
    let lockHolder: LockHolder = 'crashed process';
    let attempts = 0;
    vi.mocked(mkdir).mockImplementation(async () => {
      // Without this limit, a lock that is never removed would retry forever.
      if (++attempts > 5) throw new Error('The stale lock was not removed');
      if (lockHolder) throw Object.assign(new Error('lock exists'), { code: 'EEXIST' });
      lockHolder = 'this process';
      return undefined;
    });
    vi.mocked(rm).mockImplementation(async (path) => {
      if (String(path).endsWith('.credentials.json.varro.lock')) lockHolder = null;
    });
    const writtenUnder: LockHolder[] = [];
    vi.mocked(writeFile).mockImplementation(async () => {
      writtenUnder.push(lockHolder);
    });
    vi.mocked(stat).mockImplementation(async (path) => {
      if (lockHolder && String(path).endsWith('.varro.lock')) {
        return { mtimeMs: Date.now() - 60_000 } as Awaited<ReturnType<typeof stat>>;
      }
      throw Object.assign(new Error('missing file'), { code: 'ENOENT' });
    });
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({
        claudeAiOauth: { accessToken: 'old-access', refreshToken: 'old-refresh' },
      })
    );
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response('{}', { status: 401 }))
      .mockResolvedValueOnce(
        Response.json({ access_token: 'new-access', refresh_token: 'new-refresh' })
      )
      .mockResolvedValueOnce(Response.json({ five_hour: { utilization: 10, is_enabled: true } }));

    const status = await fetchStatus();

    expect(status.status).toBe('available');
    expect(writtenUnder).toEqual(['this process']);
    expect(lockHolder).toBeNull();
  });

  it('treats an invalid_grant refresh response as unsupported', async () => {
    vi.mocked(stat).mockRejectedValue(new Error('missing statusline file'));
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({
        claudeAiOauth: {
          accessToken: 'anthropic-file-token',
          refreshToken: 'anthropic-refresh-token',
        },
      })
    );
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response('{}', { status: 401 }))
      .mockResolvedValueOnce(
        Response.json(
          {
            error: 'invalid_grant',
            error_description: 'refresh token expired',
          },
          { status: 400 }
        )
      );

    const status = await fetchStatus();

    expect(writeFile).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
    expect(status).toEqual({
      providerID: 'anthropic',
      modelID: null,
      status: 'unsupported',
      source: 'provider',
      checkedAt: 1_000,
      note: 'Anthropic OAuth refresh rejected credentials (invalid_grant)',
    });
  });

  it('falls back to the API when the statusline file is stale or invalid', async () => {
    vi.mocked(stat).mockResolvedValue({
      isFile: () => true,
      mtimeMs: Date.now() - 10 * 60_000,
    } as Awaited<ReturnType<typeof stat>>);
    vi.mocked(fetch).mockResolvedValue(
      Response.json({
        five_hour: {
          utilization: 45.2,
          resets_at: '2026-03-04T10:00:00Z',
          is_enabled: true,
        },
      })
    );

    const status = await fetchStatus({
      authStore: { anthropic: { type: 'oauth', access: 'anthropic-auth-store-token' } },
    });

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(status).toEqual({
      providerID: 'anthropic',
      modelID: null,
      status: 'available',
      source: 'provider',
      checkedAt: 1_000,
      note: 'Polled Anthropic OAuth usage endpoint',
      windows: [
        {
          id: 'five_hour',
          label: '5-Hour Limit',
          unit: 'unknown',
          remaining: 54.8,
          limit: 100,
          resetAt: Date.parse('2026-03-04T10:00:00Z'),
          percent: 45.2,
        },
      ],
    });
  });
});
