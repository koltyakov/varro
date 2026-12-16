/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type -- Z.ai API payloads are decoded before quota extraction. */
import type {
  ProviderLimitResetCredit,
  ProviderLimitResetCredits,
  ProviderLimitStatus,
  ProviderLimitWindow,
} from '../../../shared/protocol';
import { isBoolean } from '../../../shared/type-utils';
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
  unsupportedProviderStatus,
  providerErrorStatus,
  VARRO_USER_AGENT,
  OPENCODE_OAUTH_DUMMY_KEY,
} from '../adapter-utils';

const ZAI_QUOTA_ENDPOINT = 'https://api.z.ai/api/monitor/usage/quota/limit';
const ZAI_RESET_CARDS_ENDPOINT =
  'https://api.z.ai/api/biz/customer-package-reset/list?targetType=PERSONAL';
const ZAI_QUOTA_TIMEOUT_MS = 8_000;
// Reset cards are optional. Together with the quota request they must finish inside the service's
// 12-second deadline, or a slow card request would discard quotas that already loaded.
const ZAI_RESET_CARDS_TIMEOUT_MS = 2_000;
const ZAI_PROVIDER_IDS = new Set(['zai', 'zai-coding-plan']);
const ZAI_MCP_MODELS = new Set(['search-prime', 'web-reader', 'zread']);

type ZaiPayloadResult =
  | { kind: 'available'; windows: ProviderLimitWindow[] }
  | { kind: 'authentication'; note: string }
  | { kind: 'error'; note: string };

export function createZaiAdapter(): ProviderLimitAdapter {
  return {
    id: 'zai',
    matches(provider, authStore) {
      return ZAI_PROVIDER_IDS.has(provider.id) && resolveZaiAuthToken(provider, authStore) != null;
    },
    async fetch({ provider, authStore, modelID, checkedAt }: ProviderLimitAdapterContext) {
      const token = resolveZaiAuthToken(provider, authStore);
      if (!token) {
        return unsupportedProviderStatus(
          provider.id,
          modelID,
          checkedAt,
          'No Z.ai credentials available'
        );
      }

      try {
        const response = await fetch(ZAI_QUOTA_ENDPOINT, {
          headers: {
            Accept: 'application/json',
            Authorization: token,
            'User-Agent': VARRO_USER_AGENT,
          },
          signal: AbortSignal.timeout(ZAI_QUOTA_TIMEOUT_MS),
        });

        if (response.status === 401 || response.status === 403) {
          return {
            ...unsupportedProviderStatus(
              provider.id,
              modelID,
              checkedAt,
              `Z.ai quota endpoint rejected credentials (${response.status})`
            ),
            failureKind: 'authentication',
          };
        }

        if (!response.ok) {
          return providerErrorStatus(
            provider.id,
            modelID,
            checkedAt,
            `Z.ai quota endpoint returned ${response.status}`
          );
        }

        const payload = await readBoundedResponseJson(response);
        const result = extractZaiPayload(payload, checkedAt);
        if (result.kind === 'authentication') {
          return {
            ...unsupportedProviderStatus(provider.id, modelID, checkedAt, result.note),
            failureKind: 'authentication',
          };
        }
        if (result.kind === 'error') {
          return providerErrorStatus(provider.id, modelID, checkedAt, result.note);
        }

        const status: ProviderLimitStatus = {
          providerID: provider.id,
          modelID,
          status: 'available',
          source: 'provider',
          checkedAt,
          windows: result.windows,
          note: 'Polled Z.ai quota endpoint',
        };
        const resetResult = await fetchZaiResetCredits(token);
        if (resetResult.kind === 'error') {
          status.usageLimitResetsUnavailable = true;
        } else if (resetResult.kind === 'available' && resetResult.credits.availableCount > 0) {
          status.usageLimitResets = { ...resetResult.credits, checkedAt };
        }
        return status;
      } catch {
        return providerErrorStatus(
          provider.id,
          modelID,
          checkedAt,
          'Failed to poll the Z.ai quota endpoint'
        );
      }
    },
  };
}

type ZaiResetCreditsResult =
  | { kind: 'available'; credits: ProviderLimitResetCredits }
  | { kind: 'denied' }
  | { kind: 'error' };

async function fetchZaiResetCredits(token: string): Promise<ZaiResetCreditsResult> {
  try {
    const response = await fetch(ZAI_RESET_CARDS_ENDPOINT, {
      headers: {
        Accept: 'application/json',
        Authorization: token,
        'Content-Type': 'application/json',
        'User-Agent': VARRO_USER_AGENT,
      },
      signal: AbortSignal.timeout(ZAI_RESET_CARDS_TIMEOUT_MS),
    });
    // Access denial must not opt in to reuse of the previous balance.
    if (response.status === 401 || response.status === 403) return { kind: 'denied' };
    if (!response.ok) return { kind: 'error' };

    const payload = asRecord(await readBoundedResponseJson(response));
    const code = parseFiniteNumber(payload?.code);
    if (code === 401 || code === 403) return { kind: 'denied' };
    if (code !== 200 || payload?.success === false) {
      return { kind: 'error' };
    }

    const data = asRecord(payload?.data);
    if (!Array.isArray(data?.weekResets) || !Array.isArray(data?.fiveHourResets)) {
      return { kind: 'error' };
    }
    if (
      [...data.weekResets, ...data.fiveHourResets].some(
        (entry) => !isBoolean(asRecord(entry)?.available)
      )
    ) {
      return { kind: 'error' };
    }
    const credits = [
      ...extractZaiResetCredits(data?.weekResets, 'Weekly quota reset'),
      ...extractZaiResetCredits(data?.fiveHourResets, '5-hour quota reset'),
    ].toSorted((left, right) => left.expiresAt! - right.expiresAt!);
    const availableCount =
      countAvailableZaiResetCredits(data?.weekResets) +
      countAvailableZaiResetCredits(data?.fiveHourResets);
    return { kind: 'available', credits: { availableCount, credits } };
  } catch {
    return { kind: 'error' };
  }
}

function countAvailableZaiResetCredits(value: unknown) {
  if (!Array.isArray(value)) return 0;
  return value.filter((entry) => asRecord(entry)?.available === true).length;
}

function extractZaiResetCredits(value: unknown, title: string): ProviderLimitResetCredit[] {
  if (!Array.isArray(value)) return [];

  return value
    .map<ProviderLimitResetCredit | null>((entry) => {
      const record = asRecord(entry);
      if (record?.available !== true) return null;
      const expiresAt = parseZaiResetCreditExpiration(record.expireTime);
      return expiresAt == null ? null : { title, expiresAt };
    })
    .filter((credit): credit is ProviderLimitResetCredit => credit != null);
}

function parseZaiResetCreditExpiration(value: unknown) {
  const timestamp = getString(value);
  if (!timestamp) return null;
  const expiresAt = Date.parse(timestamp.replace(' ', 'T'));
  return Number.isFinite(expiresAt) ? expiresAt : null;
}

function extractZaiPayload(payload: unknown, checkedAt: number): ZaiPayloadResult {
  const record = asRecord(payload);
  if (!record) {
    return { kind: 'error', note: 'Z.ai quota endpoint returned an invalid response' };
  }

  const code = parseFiniteNumber(record.code);
  const success = record.success;
  const message = getString(record.msg);

  if (code === 401 || code === 403) {
    return {
      kind: 'authentication',
      note: `Z.ai quota endpoint rejected credentials (${String(code)})`,
    };
  }

  if (success === false || (code !== null && code !== 0 && code !== 200)) {
    return {
      kind: 'error',
      note: buildZaiApiErrorNote(code, message),
    };
  }

  const data = asRecord(record.data);
  if (!Array.isArray(data?.limits)) {
    return { kind: 'error', note: 'Z.ai quota endpoint returned invalid quota data' };
  }
  const limits = data.limits;
  const windows: ProviderLimitWindow[] = [];
  const seen = new Set<string>();

  for (const entry of limits) {
    const window = buildZaiWindow(asRecord(entry), checkedAt);
    if (!window || seen.has(window.id)) continue;
    seen.add(window.id);
    windows.push(window);
  }

  if (windows.length === 0) {
    return {
      kind: 'error',
      note: 'Z.ai quota endpoint did not expose any bounded quotas',
    };
  }

  return { kind: 'available', windows };
}

function buildZaiWindow(
  limitRecord: Record<string, unknown> | null,
  checkedAt: number
): ProviderLimitWindow | null {
  if (!limitRecord) return null;

  const type = getString(limitRecord.type).toUpperCase();
  if (!type) return null;

  const percent = clampPercent(parseFiniteNumber(limitRecord.percentage));
  const currentValue = parseFiniteNumber(limitRecord.currentValue);
  const explicitRemaining = parseFiniteNumber(limitRecord.remaining);
  const usage = parseFiniteNumber(limitRecord.usage);
  const explicitLimit =
    usage ??
    (currentValue != null && explicitRemaining != null ? currentValue + explicitRemaining : null);
  const remaining = explicitRemaining ?? (percent != null ? Math.max(0, 100 - percent) : null);
  if (remaining == null) return null;
  const limit = explicitLimit ?? (percent != null ? 100 : null);

  const descriptor = getZaiWindowDescriptor(type, limitRecord);

  const window: ProviderLimitWindow = {
    id: descriptor.id,
    label: descriptor.label,
    unit: descriptor.unit,
    remaining,
    limit: limit != null && limit > 0 ? limit : null,
    resetAt: parseRateLimitResetAt(limitRecord.nextResetTime, checkedAt),
  };
  if (percent != null) window.percent = percent;
  return window;
}

export function resolveZaiAuthToken(
  provider: ProviderMetadata,
  authStore: Record<string, ProviderAuthRecord>
) {
  const auth = authStore[provider.id] ?? findAliasedZaiAuthRecord(provider.id, authStore);
  if (auth?.type === 'oauth') return auth.access;
  if (auth && 'key' in auth) return auth.key;

  const apiKey = getString(asRecord(provider.options)?.apiKey);
  if (!apiKey || apiKey === OPENCODE_OAUTH_DUMMY_KEY) return null;
  return apiKey;
}

function findAliasedZaiAuthRecord(
  providerID: string,
  authStore: Record<string, ProviderAuthRecord>
) {
  for (const candidateID of ZAI_PROVIDER_IDS) {
    if (candidateID === providerID) continue;
    const auth = authStore[candidateID];
    if (auth) return auth;
  }
  return null;
}

function getZaiWindowDescriptor(type: string, limitRecord: Record<string, unknown>) {
  if (type === 'TOKENS_LIMIT' || type === 'CREDIT_LIMIT') {
    const unit = parseFiniteNumber(limitRecord.unit);
    const number = parseFiniteNumber(limitRecord.number);
    if (unit === 3 && number === 5) {
      return {
        id: 'five_hour',
        label: '5 Hours Quota',
        unit: 'unknown' as const,
      };
    }
    if (unit === 6) {
      return {
        id: 'weekly',
        label: 'Weekly Quota',
        unit: 'unknown' as const,
      };
    }

    return {
      id: buildZaiQuotaId(type === 'CREDIT_LIMIT' ? 'credits' : 'tokens', unit, number),
      label: type === 'CREDIT_LIMIT' ? 'Credits Quota' : 'Tokens Quota',
      unit: 'unknown' as const,
    };
  }

  if (type === 'TIME_LIMIT' && isZaiMcpQuota(limitRecord)) {
    return {
      id: 'mcp',
      label: 'MCP Quota',
      unit: 'unknown' as const,
    };
  }

  if (type === 'TIME_LIMIT') {
    return {
      id: buildZaiQuotaId(
        'time',
        parseFiniteNumber(limitRecord.unit),
        parseFiniteNumber(limitRecord.number)
      ),
      label: 'Time Quota',
      unit: 'unknown' as const,
    };
  }

  return {
    id:
      type
        .toLowerCase()
        .replace(/_limit$/i, '')
        .replace(/[^a-z0-9]+/g, '-') || 'limit',
    label:
      type
        .toLowerCase()
        .replace(/_+/g, ' ')
        .trim()
        .replace(/\b\w/g, (match) => match.toUpperCase()) || 'Limit',
    unit: 'unknown' as const,
  };
}

function buildZaiApiErrorNote(code: number | null, message: string) {
  const parts = ['Z.ai quota endpoint returned an API error'];
  if (code != null) parts.push(String(code));
  if (message) parts.push(`(${message})`);
  return parts.join(' ');
}

function buildZaiQuotaId(prefix: string, unit: number | null, number: number | null) {
  return `${prefix}_${unit ?? 'unknown'}_${number ?? 'unknown'}`;
}

function isZaiMcpQuota(limitRecord: Record<string, unknown>) {
  const usageDetails = Array.isArray(limitRecord.usageDetails) ? limitRecord.usageDetails : [];
  if (usageDetails.length === 0) return false;

  return usageDetails.some((detail) => {
    const modelCode = getString(asRecord(detail)?.modelCode).toLowerCase();
    return ZAI_MCP_MODELS.has(modelCode);
  });
}
