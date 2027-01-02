/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type -- Copilot API and gh configuration payloads are decoded before use. */
/* oxlint-disable anti-slop/no-known-value-widening, anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Quota assertions follow numeric and record validation. */
import { readFile } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';
import type { ProviderLimitStatus, ProviderLimitWindow } from '../../../shared/protocol';
import { parseRateLimitResetAt } from '../provider-metadata';
import {
  type ProviderAuthRecord,
  type ProviderMetadata,
  type ProviderLimitAdapter,
  type ProviderLimitAdapterContext,
} from '../types';
import {
  asRecord,
  getString,
  parseFiniteNumber,
  clampPercent,
  readBoundedResponseJson,
  toLabel,
  unsupportedProviderStatus,
  providerErrorStatus,
  VARRO_USER_AGENT,
  OPENCODE_OAUTH_DUMMY_KEY,
} from '../adapter-utils';

const COPILOT_USER_ENDPOINT = 'https://api.github.com/copilot_internal/user';

// Mirrors gh's own config-dir resolution: GH_CONFIG_DIR, then XDG_CONFIG_HOME,
// then %AppData%\GitHub CLI on Windows, then ~/.config/gh.
export function getGhHostsFileCandidates(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
  platform = process.platform
): string[] {
  const candidates: string[] = [];
  const ghConfigDir = env.GH_CONFIG_DIR?.trim();
  if (ghConfigDir) candidates.push(join(ghConfigDir, 'hosts.yml'));
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome) candidates.push(join(xdgConfigHome, 'gh', 'hosts.yml'));
  if (platform === 'win32' && env.APPDATA) {
    candidates.push(join(env.APPDATA, 'GitHub CLI', 'hosts.yml'));
  }
  candidates.push(join(home, '.config', 'gh', 'hosts.yml'));
  return [...new Set(candidates)];
}

const COPILOT_QUOTA_LABELS: Record<string, string> = {
  premium_interactions: 'Premium Requests',
  chat: 'Chat',
  completions: 'Completions',
};

const COPILOT_MONTHLY_QUOTA_LABELS: Record<string, string> = {
  premium_interactions: 'Monthly Premium Requests',
  chat: 'Monthly Chat',
  completions: 'Monthly Completions',
};

export function createCopilotAdapter(): ProviderLimitAdapter {
  return {
    id: 'github-copilot',
    matches(provider) {
      return provider.id === 'github-copilot';
    },
    async fetch({
      provider,
      authStore,
      modelID,
      checkedAt,
      serverCredentialsOnly,
    }: ProviderLimitAdapterContext) {
      const token = await resolveCopilotAuthToken(provider, authStore, serverCredentialsOnly);
      if (!token) {
        return unsupportedProviderStatus(
          provider.id,
          modelID,
          checkedAt,
          'No GitHub Copilot credentials available'
        );
      }

      try {
        const response = await fetch(COPILOT_USER_ENDPOINT, {
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${token}`,
            'User-Agent': VARRO_USER_AGENT,
            'Editor-Version': 'vscode/1.91.0',
            'Editor-Plugin-Version': 'varro/0.1.0',
          },
          signal: AbortSignal.timeout(10_000),
        });

        if (response.status === 401 || response.status === 403) {
          return unsupportedProviderStatus(
            provider.id,
            modelID,
            checkedAt,
            `GitHub Copilot quota endpoint rejected credentials (${response.status})`
          );
        }

        if (!response.ok) {
          return providerErrorStatus(
            provider.id,
            modelID,
            checkedAt,
            `GitHub Copilot quota endpoint returned ${response.status}`
          );
        }

        const payload = await readBoundedResponseJson(response);
        const windows = extractCopilotWindows(payload, checkedAt);
        const planName = extractCopilotPlanName(payload);
        if (windows.length === 0) {
          return unsupportedProviderStatus(
            provider.id,
            modelID,
            checkedAt,
            'GitHub Copilot quota endpoint did not expose any bounded quotas'
          );
        }

        const status: ProviderLimitStatus = {
          providerID: provider.id,
          modelID,
          status: 'available',
          source: 'provider',
          checkedAt,
          windows,
          note: 'Polled GitHub Copilot internal quota endpoint',
        };
        if (planName) status.planName = planName;
        return status;
      } catch {
        return providerErrorStatus(
          provider.id,
          modelID,
          checkedAt,
          'Failed to poll the GitHub Copilot quota endpoint'
        );
      }
    },
  };
}

function extractCopilotPlanName(payload: unknown) {
  const record = asRecord(payload);
  if (!record) return null;
  if (getString(record.access_type_sku) === 'free_limited_copilot') return 'Free';

  const plan = getString(record.copilot_plan);
  return plan ? toLabel(plan) : null;
}

function extractCopilotWindows(payload: unknown, checkedAt: number): ProviderLimitWindow[] {
  const record = asRecord(payload);
  if (!record) return [];

  const resetAt = getCopilotResetAt(record, checkedAt);
  const snapshots = normalizeCopilotQuotaSnapshots(record);
  const windows: ProviderLimitWindow[] = [];

  for (const [id, snapshot] of Object.entries(snapshots)) {
    const window = buildCopilotWindow(id, snapshot, resetAt);
    if (window) windows.push(window);
  }

  return windows.toSorted((a, b) => a.label.localeCompare(b.label));
}

function buildCopilotWindow(
  id: string,
  snapshot: Record<string, unknown>,
  resetAt: number | null
): ProviderLimitWindow | null {
  if (snapshot.unlimited === true) return null;

  const remaining = parseFiniteNumber(snapshot.remaining);
  if (remaining == null) return null;

  const limit = parseFiniteNumber(snapshot.entitlement);
  const percentRemaining = parseFiniteNumber(snapshot.percent_remaining);
  const percent =
    percentRemaining != null
      ? clampPercent(100 - percentRemaining)
      : limit != null && limit > 0
        ? clampPercent((1 - remaining / limit) * 100)
        : null;

  if ((limit == null || limit <= 0) && percent == null) {
    return null;
  }

  const window: ProviderLimitWindow = {
    id,
    label: COPILOT_MONTHLY_QUOTA_LABELS[id] ?? COPILOT_QUOTA_LABELS[id] ?? `Monthly ${toLabel(id)}`,
    unit: id === 'chat' ? 'messages' : 'requests',
    remaining,
    limit: limit != null && limit > 0 ? limit : null,
    resetAt,
  };
  if (percent != null) window.percent = percent;
  return window;
}

function normalizeCopilotQuotaSnapshots(record: Record<string, unknown>) {
  const legacySnapshots = asNestedRecordMap(record.quota_snapshots);
  if (Object.keys(legacySnapshots).length > 0) return legacySnapshots;

  const usedQuotas = asUnknownMap(record.limited_user_quotas);
  const monthlyQuotas = asUnknownMap(record.monthly_quotas);
  if (Object.keys(usedQuotas).length === 0) return {};

  const normalized: Record<string, Record<string, unknown>> = {};
  for (const [id, usedValue] of Object.entries(usedQuotas)) {
    const used = parseFiniteNumber(usedValue);
    const monthly = parseFiniteNumber(monthlyQuotas[id]);
    if (used == null || monthly == null || monthly <= 0) continue;

    const remaining = Math.max(monthly - used, 0);
    normalized[id] = {
      entitlement: monthly,
      remaining,
      percent_remaining: monthly > 0 ? (remaining / monthly) * 100 : null,
      unlimited: false,
    };
  }

  return normalized;
}

function getCopilotResetAt(record: Record<string, unknown>, checkedAt: number) {
  const resetValue =
    getString(record.quota_reset_date_utc) ||
    toUtcMidnightDate(getString(record.limited_user_reset_date)) ||
    null;
  return parseRateLimitResetAt(resetValue, checkedAt);
}

async function resolveCopilotAuthToken(
  provider: ProviderMetadata,
  authStore: Record<string, ProviderAuthRecord>,
  serverCredentialsOnly = false
) {
  const auth = authStore[provider.id];
  if (auth?.type === 'oauth') return auth.access;
  if (auth && 'key' in auth) return auth.key;

  const apiKey = getString(asRecord(provider.options)?.apiKey);
  if (apiKey && apiKey !== OPENCODE_OAUTH_DUMMY_KEY) return apiKey;

  return serverCredentialsOnly ? null : readCopilotTokenFromGhHosts();
}

async function readCopilotTokenFromGhHosts() {
  for (const hostsPath of getGhHostsFileCandidates()) {
    try {
      const token = parseGhHostsOauthToken(await readFile(hostsPath, 'utf-8'));
      if (token) return token;
    } catch {}
  }
  return null;
}

function parseGhHostsOauthToken(raw: string) {
  let inGithubDotComBlock = false;
  let githubDotComIndent = -1;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const indent = line.match(/^\s*/)?.[0].length ?? 0;
    if (inGithubDotComBlock) {
      if (indent <= githubDotComIndent) {
        inGithubDotComBlock = false;
        githubDotComIndent = -1;
      } else {
        const tokenMatch = line.match(/^\s*oauth_token:\s*(.+?)\s*$/);
        if (tokenMatch) return stripOptionalYamlQuotes(tokenMatch[1]!);
        continue;
      }
    }

    const sectionMatch = line.match(/^(\s*)(['"]?)([^'"]+)\2:\s*$/);
    if (!sectionMatch) continue;

    inGithubDotComBlock = sectionMatch[3]!.trim() === 'github.com';
    githubDotComIndent = inGithubDotComBlock ? indent : -1;
  }

  return null;
}

function stripOptionalYamlQuotes(value: string) {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed.at(-1);
    if ((first === '"' || first === "'") && first === last) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

function asUnknownMap(value: unknown) {
  return asRecord(value) ?? {};
}

function asNestedRecordMap(value: unknown) {
  const record = asRecord(value);
  if (!record) return {};

  return Object.fromEntries(
    Object.entries(record).filter(([, entry]) => asRecord(entry) != null)
  ) as Record<string, Record<string, unknown>>;
}

function toUtcMidnightDate(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00.000Z` : '';
}
