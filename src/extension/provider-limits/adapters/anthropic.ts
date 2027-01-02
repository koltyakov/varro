/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type -- Anthropic API and credential files are untrusted and validated field by field. */
/* oxlint-disable anti-slop/no-known-value-widening, anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Credential and API assertions follow required-field and token validation. */
import { randomUUID } from 'crypto';
import { execFile } from 'child_process';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';
import type {
  ProviderLimitResetCredit,
  ProviderLimitResetCredits,
  ProviderLimitStatus,
  ProviderLimitUnit,
  ProviderLimitWindow,
} from '../../../shared/protocol';
import { parseRateLimitResetAt } from '../provider-metadata';
import {
  type ProviderAuthRecord,
  type ProviderMetadata,
  type ProviderLimitAdapter,
  type ProviderLimitAdapterContext,
} from '../types';
import { ProviderQuotaIdentityChanged } from '../types';
import {
  asRecord,
  getString,
  parseFiniteNumber,
  clampPercent,
  readBoundedResponseJson,
  readBoundedResponseText,
  toLabel,
  unsupportedProviderStatus,
  providerErrorStatus,
  VARRO_USER_AGENT,
  clampFraction,
} from '../adapter-utils';
import { delay } from '../../server-utils';

const ANTHROPIC_USAGE_ENDPOINT = 'https://api.anthropic.com/api/oauth/usage';
// Claude Code opts into saved reset grants on the same usage read. Keep spend windows included.
const CLAUDE_AGENT_USAGE_ENDPOINT = `${ANTHROPIC_USAGE_ENDPOINT}?cedar_ember=1`;
const ANTHROPIC_OAUTH_TOKEN_ENDPOINT = 'https://console.anthropic.com/v1/oauth/token';
const ANTHROPIC_OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const ANTHROPIC_BETA_HEADER = 'oauth-2025-04-20';
const ANTHROPIC_USER_AGENT = 'claude-code/2.1.334';
// The usage API returns cedar_ember.ineligible_reason = "surface" for the generic usage agent.
const CLAUDE_AGENT_USAGE_USER_AGENT = 'claude-cli/2.1.334 (external, cli)';
const ANTHROPIC_STATUSLINE_STALENESS_MS = 5 * 60_000;
const MERIDIAN_QUOTA_ENDPOINT_PATH = '/v1/usage/quota';
const HIDDEN_MERIDIAN_WINDOW_IDS = new Set(['seven_day_omelette']);
const CREDENTIAL_LOCK_WAIT_MS = 2_000;
const CREDENTIAL_LOCK_RETRY_MS = 25;
const CREDENTIAL_LOCK_STALE_MS = 30_000;
const CREDENTIAL_COMPARE_RETRIES = 3;
const anthropicCredentialWriteQueues = new Map<string, Promise<void>>();

const ANTHROPIC_QUOTA_DEFS = [
  { id: 'five_hour', label: '5-Hour Limit' },
  { id: 'seven_day', label: 'Weekly All-Model' },
  { id: 'seven_day_sonnet', label: 'Weekly Sonnet' },
  { id: 'monthly_limit', label: 'Monthly Limit' },
  { id: 'extra_usage', label: 'Extra Usage' },
] as const;
const ANTHROPIC_FABLE_WINDOW = { id: 'seven_day_fable', label: 'Weekly Fable' } as const;
// Claude Code reports Fable's included weekly usage under this legacy key.
const ANTHROPIC_FABLE_LEGACY_KEY = 'seven_day_overage_included';

const MERIDIAN_WINDOW_LABELS: Record<string, string> = {
  five_hour: '5-Hour Limit',
  seven_day: 'Weekly All-Model',
  seven_day_opus: 'Weekly Opus',
  seven_day_sonnet: 'Weekly Sonnet',
  seven_day_oauth_apps: 'Weekly Apps',
  seven_day_cowork: 'Weekly Cowork',
  seven_day_omelette: 'Weekly Omelette',
};

type AnthropicCredentials = {
  accessToken: string;
  refreshToken: string | null;
  credentialsFilePath: string | null;
  origin: 'opencode-auth' | 'claude-credentials' | 'claude-keychain' | 'claude-env';
  planName?: string;
};

const ANTHROPIC_PLAN_NAMES = new Map([
  ['free', 'Free'],
  ['pro', 'Pro'],
  ['max', 'Max'],
  ['team', 'Team'],
  ['enterprise', 'Enterprise'],
]);

export function createAnthropicAdapter(): ProviderLimitAdapter {
  return {
    id: 'anthropic',
    capabilities: {
      localFile: true,
      oauthRefresh: true,
    },
    matches(provider) {
      return provider.id === 'anthropic' || provider.id === 'claude-agent';
    },
    async fetch({
      provider,
      authStore,
      modelID,
      checkedAt,
      serverCredentialsOnly,
      coordinate,
    }: ProviderLimitAdapterContext) {
      const statuslineStatus = serverCredentialsOnly
        ? null
        : await readAnthropicStatuslineStatus(provider.id, modelID, checkedAt);

      // A loopback URL from another machine's server does not point at this host's proxy.
      const localProxyBaseUrl = serverCredentialsOnly
        ? null
        : getAnthropicLocalProxyBaseUrl(provider);
      const localProxyStatus = localProxyBaseUrl
        ? await readAnthropicLocalProxyStatus(provider.id, modelID, checkedAt, localProxyBaseUrl)
        : null;
      const combinedStatus = mergeAnthropicStatuses(
        statuslineStatus,
        localProxyStatus ? localProxyStatus.status : null
      );
      const claudeAgent = provider.id === 'claude-agent';
      if (!claudeAgent && combinedStatus && hasHiddenAnthropicWindows(combinedStatus))
        return combinedStatus;
      const usageEndpoint = claudeAgent ? CLAUDE_AGENT_USAGE_ENDPOINT : ANTHROPIC_USAGE_ENDPOINT;

      const resolveCredentials = (store: Record<string, ProviderAuthRecord>) =>
        resolveAnthropicCredentials(store, provider.id, serverCredentialsOnly);
      let credentials = await resolveCredentials(authStore);
      if (!credentials?.accessToken) {
        if (combinedStatus) return combinedStatus;

        if (localProxyBaseUrl) {
          return providerErrorStatus(
            provider.id,
            modelID,
            checkedAt,
            localProxyStatus?.fallbackNote || 'Failed to poll the local Claude proxy quota endpoint'
          );
        }

        return unsupportedProviderStatus(
          provider.id,
          modelID,
          checkedAt,
          provider.id === 'claude-agent'
            ? 'Claude Code OAuth credentials are unavailable. Run claude auth login to sign in.'
            : 'No Anthropic OAuth credentials available'
        );
      }

      const poll = async (): Promise<ProviderLimitStatus> => {
        try {
          if (!credentials) throw new Error('Anthropic credentials unavailable');
          if (coordinate && credentials.origin !== 'opencode-auth') {
            // Claude Code or a previous lock holder may have rotated credentials while we waited.
            const current = await resolveCredentials(authStore);
            if (!current?.accessToken) throw new ProviderQuotaIdentityChanged();
            const changed = current.accessToken !== credentials.accessToken;
            credentials = current;
            if (changed) throw new ProviderQuotaIdentityChanged();
          }
          let response = await fetchAnthropicUsage(usageEndpoint, credentials.accessToken);
          let note = 'Polled Anthropic OAuth usage endpoint';

          if (
            provider.id !== 'claude-agent' &&
            shouldRefreshAnthropicCredentials(response.status, credentials)
          ) {
            const refreshed = await refreshAnthropicAccessToken(credentials.refreshToken);
            if (refreshed.status === 'unsupported') {
              return unsupportedProviderStatus(provider.id, modelID, checkedAt, refreshed.note);
            }
            if (refreshed.status === 'error') {
              return providerErrorStatus(
                provider.id,
                modelID,
                checkedAt,
                `${refreshed.note} after Anthropic usage endpoint returned ${response.status}`
              );
            }

            try {
              await writeAnthropicCredentials(
                credentials.credentialsFilePath,
                credentials.refreshToken,
                refreshed.accessToken,
                refreshed.refreshToken,
                refreshed.expiresInSeconds
              );
            } catch {
              return providerErrorStatus(
                provider.id,
                modelID,
                checkedAt,
                `Anthropic usage endpoint returned ${response.status} and refreshed credentials could not be saved`
              );
            }

            response = await fetchAnthropicUsage(usageEndpoint, refreshed.accessToken);
            note = 'Polled Anthropic OAuth usage endpoint after refreshing OAuth token';
          }

          if (response.status === 401 || response.status === 403) {
            return unsupportedProviderStatus(
              provider.id,
              modelID,
              checkedAt,
              `Anthropic usage endpoint rejected credentials (${response.status})${
                provider.id === 'claude-agent' ? '. Run claude auth login to sign in again.' : ''
              }`
            );
          }

          if (!response.ok) {
            return providerErrorStatus(
              provider.id,
              modelID,
              checkedAt,
              `Anthropic usage endpoint returned ${response.status}`
            );
          }

          const payload = await readBoundedResponseJson(response);
          const windows = extractAnthropicWindows(payload, checkedAt);
          const resets = claudeAgent ? extractClaudeResetGrants(payload, checkedAt) : undefined;
          if (windows.length === 0 && !resets) {
            return unsupportedProviderStatus(
              provider.id,
              modelID,
              checkedAt,
              'Anthropic usage endpoint did not expose any known quotas'
            );
          }

          const apiStatus: ProviderLimitStatus = {
            providerID: provider.id,
            modelID,
            status: 'available',
            source: 'provider',
            checkedAt,
            windows,
            note,
          };
          if (resets) apiStatus.usageLimitResets = resets;
          return apiStatus;
        } catch (error) {
          if (error instanceof ProviderQuotaIdentityChanged) throw error;
          return providerErrorStatus(
            provider.id,
            modelID,
            checkedAt,
            'Failed to poll the Anthropic usage endpoint'
          );
        }
      };
      const accessToken = credentials.accessToken;
      // An explicit token can belong to any account, not the one Claude Code is signed in to.
      const readAccountID = async () =>
        claudeAgent && credentials?.origin !== 'claude-env' ? readClaudeAccountID() : undefined;
      const accountID = coordinate ? await readAccountID() : undefined;
      try {
        const apiStatus = coordinate
          ? await coordinate(
              // Older hosts drop the weekly Fable window when publishing shared snapshots.
              [
                claudeAgent ? 'claude-agent-usage-v3' : 'anthropic-usage-v2',
                usageEndpoint,
                accessToken,
              ],
              poll,
              {
                enabled: !combinedStatus && !localProxyBaseUrl,
                planName: credentials.planName,
                accountID,
                isIdentityCurrent: async (currentAuth) =>
                  (await resolveCredentials(currentAuth))?.accessToken === accessToken &&
                  (await readAccountID()) === accountID,
              }
            )
          : await poll();
        const status = mergeAnthropicStatuses(combinedStatus, apiStatus) ?? apiStatus;
        // The plan comes from the local login, so cached quota snapshots never need to carry it.
        const planName = credentials?.planName;
        return status.status === 'available' && planName ? { ...status, planName } : status;
      } catch (error) {
        if (!(error instanceof ProviderQuotaIdentityChanged)) throw error;
        return (
          combinedStatus ??
          unsupportedProviderStatus(provider.id, modelID, checkedAt, error.message)
        );
      }
    },
  };
}

function mergeAnthropicStatuses(
  primary: ProviderLimitStatus | null,
  secondary: ProviderLimitStatus | null
): ProviderLimitStatus | null {
  if (!primary) return secondary;
  if (!secondary) return primary;
  if (primary.status !== 'available') return secondary;
  if (secondary.status !== 'available') return primary;

  const windows = mergeAnthropicWindows(primary.windows, secondary.windows);
  const note = [primary.note, secondary.note].filter(Boolean).join(' + ') || undefined;
  const merged: ProviderLimitStatus = {
    ...primary,
    checkedAt: Math.min(primary.checkedAt, secondary.checkedAt),
    windows,
  };
  if (secondary.usageLimitResets) merged.usageLimitResets = secondary.usageLimitResets;
  if (secondary.stale) {
    // Some windows may come only from the retained snapshot, so the merged result is not current.
    merged.stale = true;
    if (secondary.retryAt !== undefined) merged.retryAt = secondary.retryAt;
  }
  if (note) merged.note = note;
  return merged;
}

function mergeAnthropicWindows(
  primary: ProviderLimitWindow[],
  secondary: ProviderLimitWindow[]
): ProviderLimitWindow[] {
  const merged = new Map<string, ProviderLimitWindow>();
  for (const window of secondary) {
    merged.set(window.id, window);
  }
  for (const window of primary) {
    merged.set(window.id, {
      ...merged.get(window.id),
      ...window,
    });
  }
  return [...merged.values()];
}

function hasHiddenAnthropicWindows(status: ProviderLimitStatus | null) {
  return (
    status?.status === 'available' && status.windows.some((window) => window.id !== 'five_hour')
  );
}

async function readAnthropicLocalProxyStatus(
  providerID: string,
  modelID: string | null,
  checkedAt: number,
  baseUrl: string
): Promise<{ status: ProviderLimitStatus | null; fallbackNote: string | null }> {
  try {
    const response = await fetch(new URL(MERIDIAN_QUOTA_ENDPOINT_PATH, baseUrl), {
      headers: {
        Accept: 'application/json',
        'User-Agent': VARRO_USER_AGENT,
      },
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) {
      return {
        status: null,
        fallbackNote: `Local Claude proxy quota endpoint returned ${response.status}`,
      };
    }

    const payload = await readBoundedResponseJson(response);
    const windows = extractMeridianWindows(payload, checkedAt);
    if (windows.length === 0) {
      return {
        status: null,
        fallbackNote: 'Local Claude proxy quota endpoint did not expose any known quotas',
      };
    }

    return {
      status: {
        providerID,
        modelID,
        status: 'available',
        source: 'provider',
        checkedAt,
        windows,
        note: 'Read from local Claude proxy quota endpoint',
      },
      fallbackNote: null,
    };
  } catch {
    return {
      status: null,
      fallbackNote: 'Failed to poll the local Claude proxy quota endpoint',
    };
  }
}

function shouldRefreshAnthropicCredentials(
  responseStatus: number,
  credentials: AnthropicCredentials
): credentials is AnthropicCredentials & { refreshToken: string; credentialsFilePath: string } {
  return (
    responseStatus === 401 &&
    credentials.origin === 'claude-credentials' &&
    Boolean(credentials.refreshToken) &&
    Boolean(credentials.credentialsFilePath)
  );
}

function extractClaudeResetGrants(
  payload: unknown,
  checkedAt: number
): ProviderLimitResetCredits | undefined {
  const program = asRecord(asRecord(payload)?.cedar_ember);
  if (program?.eligible !== true || !Array.isArray(program.grants)) return undefined;

  let availableCount = 0;
  const credits: ProviderLimitResetCredit[] = [];
  for (const value of program.grants) {
    const grant = asRecord(value);
    if (!grant || grant.paused === true) continue;
    // A subscriber may hold a reset before reaching the limit required to redeem it.
    const remaining = grant.resets_left;
    if (typeof remaining !== 'number' || !Number.isSafeInteger(remaining) || remaining <= 0)
      continue;
    if (grant.starts_at != null && !(Date.parse(getString(grant.starts_at)) <= checkedAt)) continue;
    const expiresAt = grant.ends_at == null ? null : Date.parse(getString(grant.ends_at));
    if (expiresAt !== null && !(expiresAt > checkedAt)) continue;

    availableCount += remaining;
    if (!Number.isSafeInteger(availableCount)) return undefined;
    // Shared snapshots keep 32 expiration details. Retain the count even when details are absent.
    if (grant.ends_at === undefined) continue;
    const title = claudeResetTitle(grant);
    const detailCount = Math.min(remaining, 32 - credits.length);
    for (let i = 0; i < detailCount; i++) credits.push({ title, expiresAt });
  }
  return availableCount > 0 ? { availableCount, credits } : undefined;
}

function claudeResetTitle(grant: Record<string, unknown>) {
  // Fable grants also have type "full", but only give back Fable's share of weekly usage.
  if (grant.gives_back_weekly === true) return 'Fable reset';
  switch (grant.type) {
    case 'full':
      return 'Full reset';
    case 'weekly':
      return 'Weekly reset';
    case 'session':
      return '5-hour reset';
    default:
      return getString(grant.label) || 'Usage limit reset';
  }
}

function extractAnthropicWindows(payload: unknown, checkedAt: number): ProviderLimitWindow[] {
  const record = asRecord(payload);
  if (!record) return [];

  const windows: ProviderLimitWindow[] = [];
  for (const def of ANTHROPIC_QUOTA_DEFS) {
    const window = buildAnthropicWindow(def.id, def.label, asRecord(record[def.id]), checkedAt);
    if (window) windows.push(window);
  }

  const fable =
    buildAnthropicFableLimitWindow(record.limits, checkedAt) ??
    buildAnthropicWindow(
      ANTHROPIC_FABLE_WINDOW.id,
      ANTHROPIC_FABLE_WINDOW.label,
      asRecord(record[ANTHROPIC_FABLE_LEGACY_KEY]),
      checkedAt
    );
  if (fable) {
    // Keep weekly windows together, ahead of monthly and extra-usage spend.
    const spendIndex = windows.findIndex(
      (window) => window.id === 'monthly_limit' || window.id === 'extra_usage'
    );
    windows.splice(spendIndex < 0 ? windows.length : spendIndex, 0, fable);
  }

  return windows;
}

/** Reads Fable's weekly row from the usage endpoint's server-defined limits[] list. */
function buildAnthropicFableLimitWindow(
  limits: unknown,
  checkedAt: number
): ProviderLimitWindow | null {
  if (!Array.isArray(limits)) return null;
  for (const item of limits) {
    const row = asRecord(item);
    if (!row || row.kind !== 'weekly_scoped') continue;
    const displayName = getString(asRecord(asRecord(row.scope)?.model)?.display_name);
    if (!/^fable\b/i.test(displayName)) continue;

    const percent = clampPercent(parseFiniteNumber(row.percent));
    if (percent == null) return null;
    return {
      id: ANTHROPIC_FABLE_WINDOW.id,
      label: ANTHROPIC_FABLE_WINDOW.label,
      unit: 'unknown',
      remaining: Math.max(100 - percent, 0),
      limit: 100,
      resetAt: parseRateLimitResetAt(row.resets_at ?? row.resetsAt, checkedAt),
      percent,
    } satisfies ProviderLimitWindow;
  }
  return null;
}

function extractMeridianWindows(payload: unknown, checkedAt: number): ProviderLimitWindow[] {
  const record = asRecord(payload);
  if (!record) return [];

  const windows: ProviderLimitWindow[] = [];
  const buckets = Array.isArray(record.buckets) ? record.buckets : [];
  for (const bucket of buckets) {
    const window = buildMeridianBucketWindow(asRecord(bucket), checkedAt);
    if (window) windows.push(window);
  }

  const extraUsageWindow = buildMeridianExtraUsageWindow(asRecord(record.extraUsage), checkedAt);
  if (extraUsageWindow) windows.push(extraUsageWindow);
  return windows;
}

function buildMeridianBucketWindow(
  bucket: Record<string, unknown> | null,
  checkedAt: number
): ProviderLimitWindow | null {
  if (!bucket) return null;

  const id = getString(bucket.type);
  if (!id || HIDDEN_MERIDIAN_WINDOW_IDS.has(id)) return null;
  const utilization = clampFraction(parseFiniteNumber(bucket.utilization));
  if (utilization == null) return null;

  const percent = clampPercent(utilization * 100);
  if (percent == null) return null;

  const window: ProviderLimitWindow = {
    id,
    label: MERIDIAN_WINDOW_LABELS[id] || toLabel(id),
    unit: 'unknown',
    remaining: Math.max(100 - percent, 0),
    limit: 100,
    resetAt: parseRateLimitResetAt(bucket.resetsAt, checkedAt),
    percent,
  };
  return window;
}

function buildMeridianExtraUsageWindow(
  extraUsage: Record<string, unknown> | null,
  checkedAt: number
): ProviderLimitWindow | null {
  if (!extraUsage) return null;
  if (extraUsage.isEnabled === false) return null;

  const limit = parseFiniteNumber(extraUsage.monthlyLimit);
  const used = parseFiniteNumber(extraUsage.usedCredits);
  if (limit == null || limit <= 0 || used == null) return null;

  const utilization = clampFraction(parseFiniteNumber(extraUsage.utilization));
  const percent = clampPercent((utilization ?? used / limit) * 100);

  const window: ProviderLimitWindow = {
    id: 'extra_usage',
    label: 'Extra Usage',
    unit: 'credits',
    remaining: Math.max(limit - used, 0),
    limit,
    resetAt: parseRateLimitResetAt(extraUsage.resetsAt, checkedAt),
  };
  if (percent != null) window.percent = percent;
  return window;
}

function buildAnthropicWindow(
  id: string,
  label: string,
  quota: Record<string, unknown> | null,
  checkedAt: number
): ProviderLimitWindow | null {
  if (!quota || quota.is_enabled === false || quota.isEnabled === false) return null;

  const percent = clampPercent(parseFiniteNumber(quota.utilization));
  if (percent == null) return null;

  const creditLimit = parseFiniteNumber(quota.monthly_limit ?? quota.monthlyLimit);
  const usedCredits = parseFiniteNumber(quota.used_credits ?? quota.usedCredits);
  const hasCreditBounds = creditLimit != null && creditLimit > 0 && usedCredits != null;
  const remaining = hasCreditBounds
    ? Math.max(creditLimit - usedCredits, 0)
    : Math.max(100 - percent, 0);
  const limit = hasCreditBounds ? creditLimit : 100;
  const unit: ProviderLimitUnit = hasCreditBounds ? 'credits' : 'unknown';

  return {
    id,
    label,
    unit,
    remaining,
    limit,
    resetAt: parseRateLimitResetAt(quota.resets_at ?? quota.resetsAt, checkedAt),
    percent,
  } satisfies ProviderLimitWindow;
}

async function readAnthropicStatuslineStatus(
  providerID: string,
  modelID: string | null,
  checkedAt: number
): Promise<ProviderLimitStatus | null> {
  try {
    const path = getAnthropicStatuslineFilePath();
    const info = await stat(path);
    if (!info.isFile() || !isAnthropicStatuslineFresh(info.mtimeMs)) return null;

    const raw = await readFile(path, 'utf-8');
    const windows = extractAnthropicStatuslineWindows(JSON.parse(raw) as unknown, checkedAt);
    if (windows.length === 0) return null;

    return {
      providerID,
      modelID,
      status: 'available',
      source: 'provider',
      checkedAt: Math.min(checkedAt, info.mtimeMs),
      windows,
      note: 'Read from Anthropic statusline bridge file',
    };
  } catch {
    return null;
  }
}

function getAnthropicLocalProxyBaseUrl(provider: ProviderMetadata) {
  const optionBaseUrl = asRecord(provider.options)?.baseURL ?? asRecord(provider.options)?.baseUrl;
  const candidates = [getString(optionBaseUrl)];
  for (const model of Object.values(provider.models)) {
    candidates.push(model.api?.url?.trim() || '');
  }

  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const url = new URL(candidate);
      if (isLoopbackHost(url.hostname)) return url.origin;
    } catch {}
  }

  return null;
}

function isLoopbackHost(hostname: string) {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '0.0.0.0' ||
    hostname === '::1' ||
    hostname === '::'
  );
}

function extractAnthropicStatuslineWindows(
  payload: unknown,
  checkedAt: number
): ProviderLimitWindow[] {
  const rateLimits = asRecord(asRecord(payload)?.rate_limits ?? asRecord(payload)?.rateLimits);
  if (!rateLimits) return [];

  const windows: ProviderLimitWindow[] = [];
  const fiveHour = buildAnthropicStatuslineWindow(
    'five_hour',
    '5-Hour Limit',
    asRecord(rateLimits.five_hour ?? rateLimits.fiveHour),
    checkedAt
  );
  if (fiveHour) windows.push(fiveHour);

  const sevenDay = buildAnthropicStatuslineWindow(
    'seven_day',
    'Weekly All-Model',
    asRecord(rateLimits.seven_day ?? rateLimits.sevenDay),
    checkedAt
  );
  if (sevenDay) windows.push(sevenDay);

  return windows;
}

function buildAnthropicStatuslineWindow(
  id: string,
  label: string,
  window: Record<string, unknown> | null,
  checkedAt: number
): ProviderLimitWindow | null {
  if (!window) return null;

  const percent = parseStatuslinePercent(window.used_percentage ?? window.usedPercentage);
  if (percent == null) return null;

  return {
    id,
    label,
    unit: 'unknown',
    remaining: Math.max(100 - percent, 0),
    limit: 100,
    resetAt: parseStatuslineResetAt(window.resets_at ?? window.resetsAt, checkedAt),
    percent,
  } satisfies ProviderLimitWindow;
}

async function resolveAnthropicCredentials(
  authStore: Record<string, ProviderAuthRecord>,
  providerID: string,
  serverCredentialsOnly = false
): Promise<AnthropicCredentials | null> {
  // The official provider uses Claude Code's login, not OpenCode's Anthropic account.
  if (providerID === 'claude-agent') {
    if (serverCredentialsOnly) return null;
    const token = getString(process.env.CLAUDE_CODE_OAUTH_TOKEN);
    if (token) {
      return {
        accessToken: token,
        refreshToken: null,
        credentialsFilePath: null,
        origin: 'claude-env',
      };
    }
    const keychain = await readClaudeKeychainCredentials();
    return keychain ?? readAnthropicCredentialsFromClaudeCredentials();
  }
  const auth = authStore.anthropic;
  if (auth?.type === 'oauth' && getString(auth.access)) {
    return {
      accessToken: auth.access,
      refreshToken: null,
      credentialsFilePath: null,
      origin: 'opencode-auth',
    };
  }
  return serverCredentialsOnly ? null : readAnthropicCredentialsFromClaudeCredentials();
}

async function readClaudeKeychainCredentials(): Promise<AnthropicCredentials | null> {
  if (process.platform !== 'darwin') return null;
  return new Promise((resolve) => {
    execFile(
      '/usr/bin/security',
      ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
      { encoding: 'utf8', timeout: 2_000, maxBuffer: 256 * 1024 },
      (error, stdout) => {
        // Missing or inaccessible Keychain entries fall back to Claude Code's credential file.
        const credentials = error ? null : parseAnthropicCredentials(stdout, null);
        resolve(credentials ? { ...credentials, origin: 'claude-keychain' } : null);
      }
    );
  });
}

async function readAnthropicCredentialsFromClaudeCredentials(): Promise<AnthropicCredentials | null> {
  const credentialsFilePath = getClaudeCredentialsFilePath();
  try {
    const raw = await readFile(credentialsFilePath, 'utf-8');
    return parseAnthropicCredentials(raw, credentialsFilePath);
  } catch {
    return null;
  }
}

/** Reads the signed-in account, which stays the same when Claude Code renews its token. */
async function readClaudeAccountID(home = homedir()): Promise<string | undefined> {
  try {
    const config = asRecord(JSON.parse(await readFile(join(home, '.claude.json'), 'utf-8')));
    const account = asRecord(config?.oauthAccount);
    const accountUuid = getString(account?.accountUuid);
    return accountUuid
      ? JSON.stringify([accountUuid, getString(account?.organizationUuid)])
      : undefined;
  } catch {
    // Without a known account, quotas stay with the token that read them.
    return undefined;
  }
}

function getClaudeCredentialsFilePath(home = homedir()) {
  return join(home, '.claude', '.credentials.json');
}

function getAnthropicStatuslineFilePath(home = homedir()) {
  return join(home, '.onwatch', 'data', 'anthropic-statusline.json');
}

function parseAnthropicCredentials(
  raw: string,
  credentialsFilePath: string | null
): AnthropicCredentials | null {
  try {
    const oauth = asRecord(asRecord(JSON.parse(raw) as unknown)?.claudeAiOauth);
    if (!oauth) return null;

    const accessToken = getString(oauth.accessToken);
    const refreshToken = getString(oauth.refreshToken) || null;
    if (!accessToken && !refreshToken) return null;

    const credentials: AnthropicCredentials = {
      accessToken,
      refreshToken,
      credentialsFilePath,
      origin: 'claude-credentials',
    };
    const planName = getAnthropicPlanName(oauth.subscriptionType, oauth.rateLimitTier);
    if (planName) credentials.planName = planName;
    return credentials;
  } catch {
    return null;
  }
}

/** Maps Claude Code's subscription and rate-limit tier to a known plan label. */
function getAnthropicPlanName(subscriptionType: unknown, rateLimitTier: unknown) {
  const plan = ANTHROPIC_PLAN_NAMES.get(getString(subscriptionType).toLowerCase());
  if (plan !== 'Max') return plan;
  const multiplier = /max_(5|20)x\b/i.exec(getString(rateLimitTier))?.[1];
  return multiplier ? `Max ${multiplier}x` : plan;
}

async function fetchAnthropicUsage(endpoint: string, token: string) {
  return fetch(endpoint, {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'anthropic-beta': ANTHROPIC_BETA_HEADER,
      'User-Agent':
        endpoint === CLAUDE_AGENT_USAGE_ENDPOINT
          ? CLAUDE_AGENT_USAGE_USER_AGENT
          : ANTHROPIC_USER_AGENT,
    },
    signal: AbortSignal.timeout(10_000),
  });
}

async function refreshAnthropicAccessToken(refreshToken: string) {
  try {
    const response = await fetch(ANTHROPIC_OAUTH_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': ANTHROPIC_USER_AGENT,
      },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: ANTHROPIC_OAUTH_CLIENT_ID,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    const payload = parseJsonRecord(await readBoundedResponseText(response));
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      if (getString(payload?.error) === 'invalid_grant') {
        return {
          status: 'unsupported' as const,
          note: 'Anthropic OAuth refresh rejected credentials (invalid_grant)',
        };
      }
    }

    if (!response.ok) {
      return {
        status: 'error' as const,
        note: `Anthropic OAuth refresh endpoint returned ${response.status}`,
      };
    }

    const accessToken = getString(payload?.access_token);
    if (!accessToken) {
      return {
        status: 'error' as const,
        note: 'Anthropic OAuth refresh endpoint returned an empty access token',
      };
    }

    return {
      status: 'success' as const,
      accessToken,
      refreshToken: getString(payload?.refresh_token) || refreshToken,
      expiresInSeconds: parsePositiveInteger(payload?.expires_in),
    };
  } catch {
    return {
      status: 'error' as const,
      note: 'Failed to refresh Anthropic OAuth credentials',
    };
  }
}

async function writeAnthropicCredentials(
  credentialsFilePath: string,
  expectedRefreshToken: string,
  accessToken: string,
  refreshToken: string,
  expiresInSeconds: number | null
) {
  const previous = anthropicCredentialWriteQueues.get(credentialsFilePath) ?? Promise.resolve();
  const update = () =>
    writeAnthropicCredentialsNow(
      credentialsFilePath,
      expectedRefreshToken,
      accessToken,
      refreshToken,
      expiresInSeconds
    );
  const operation = previous.then(update, update);
  anthropicCredentialWriteQueues.set(credentialsFilePath, operation);
  void operation
    .finally(() => {
      if (anthropicCredentialWriteQueues.get(credentialsFilePath) === operation) {
        anthropicCredentialWriteQueues.delete(credentialsFilePath);
      }
    })
    .catch(() => undefined);
  return operation;
}

async function writeAnthropicCredentialsNow(
  credentialsFilePath: string,
  expectedRefreshToken: string,
  accessToken: string,
  refreshToken: string,
  expiresInSeconds: number | null
) {
  const releaseLock = await acquireCredentialLock(credentialsFilePath);
  try {
    for (let attempt = 0; attempt < CREDENTIAL_COMPARE_RETRIES; attempt += 1) {
      const raw = await readFile(credentialsFilePath, 'utf-8');
      const root = asRecord(JSON.parse(raw) as unknown) ?? {};
      const oauth = asRecord(root.claudeAiOauth) ?? {};
      if (getString(oauth.refreshToken) !== expectedRefreshToken) return;

      const updatedOauth: Record<string, unknown> = {
        ...oauth,
        accessToken,
        refreshToken,
      };
      if (expiresInSeconds != null) {
        updatedOauth.expiresAt = Date.now() + expiresInSeconds * 1000;
      }

      const tempPath = `${credentialsFilePath}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
      const fileMode = await stat(credentialsFilePath)
        .then((file) => file.mode & 0o777)
        .catch(() => 0o600);
      try {
        await writeFile(
          tempPath,
          JSON.stringify({
            ...root,
            claudeAiOauth: updatedOauth,
          }),
          { encoding: 'utf-8', mode: fileMode }
        );
        if ((await readFile(credentialsFilePath, 'utf-8')) !== raw) continue;
        await rename(tempPath, credentialsFilePath);
        return;
      } finally {
        await rm(tempPath, { force: true }).catch(() => undefined);
      }
    }
    throw new Error('Anthropic credentials changed repeatedly during refresh');
  } finally {
    await releaseLock();
  }
}

async function acquireCredentialLock(credentialsFilePath: string): Promise<() => Promise<void>> {
  const lockPath = `${credentialsFilePath}.varro.lock`;
  const deadline = Date.now() + CREDENTIAL_LOCK_WAIT_MS;
  while (true) {
    try {
      await mkdir(lockPath, { mode: 0o700 });
      return () => rm(lockPath, { recursive: true, force: true }).catch(() => undefined);
    } catch (err) {
      if (!isFileSystemError(err, 'EEXIST')) throw err;
      if (await isStaleCredentialLock(lockPath)) {
        await rm(lockPath, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting to update Anthropic credentials', { cause: err });
      }
      await delay(CREDENTIAL_LOCK_RETRY_MS);
    }
  }
}

async function isStaleCredentialLock(lockPath: string) {
  try {
    const lockStat = await stat(lockPath);
    return (
      Number.isFinite(lockStat.mtimeMs) && Date.now() - lockStat.mtimeMs >= CREDENTIAL_LOCK_STALE_MS
    );
  } catch (err) {
    return isFileSystemError(err, 'ENOENT');
  }
}

function isFileSystemError(value: unknown, code: string) {
  return !!value && typeof value === 'object' && 'code' in value && value.code === code;
}

function parsePositiveInteger(value: unknown) {
  const parsed = parseFiniteNumber(value);
  if (parsed == null || parsed <= 0) return null;
  return Math.round(parsed);
}

function parseJsonRecord(raw: string) {
  if (!raw.trim()) return null;
  try {
    return asRecord(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

function parseStatuslinePercent(value: unknown) {
  const percent = parseFiniteNumber(value);
  if (percent == null || percent < 0 || percent > 100) return null;
  return Math.round(percent * 1000) / 1000;
}

function parseStatuslineResetAt(value: unknown, checkedAt: number) {
  const numeric = parseFiniteNumber(value);
  if (numeric == null) return null;
  if (numeric === 0) return null;
  if (numeric < 1_000_000_000) return null;
  return parseRateLimitResetAt(numeric, checkedAt);
}

function isAnthropicStatuslineFresh(mtimeMs: number) {
  return Number.isFinite(mtimeMs) && Date.now() - mtimeMs <= ANTHROPIC_STATUSLINE_STALENESS_MS;
}
