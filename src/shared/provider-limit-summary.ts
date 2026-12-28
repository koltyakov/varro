import type { ProviderLimitStatus, ProviderLimitWindow } from './protocol';
import {
  CLAUDE_AGENT_LIMIT_STALE_RETENTION_MS,
  PROVIDER_LIMIT_STALE_RETENTION_MS,
  ZAI_LIMIT_STALE_RETENTION_MS,
} from './provider-limit-config';

/** Starts the note on a quota snapshot kept after a failed refresh. */
export const LAST_SUCCESSFUL_QUOTA_SNAPSHOT_NOTE = 'Showing the last successful quota snapshot';

type AvailableProviderLimit = Extract<ProviderLimitStatus, { status: 'available' }>;

export function isZaiProvider(providerID: string) {
  return providerID === 'zai' || providerID === 'zai-coding-plan';
}

export function isClaudeAgentProvider(providerID: string) {
  return providerID === 'claude-agent';
}

/** Whether the last quotas stay, marked stale, for the account instead of briefly per model. */
export function retainsAccountQuota(providerID: string) {
  return isZaiProvider(providerID) || isClaudeAgentProvider(providerID);
}

export function getProviderLimitRetentionMs(providerID: string) {
  if (isZaiProvider(providerID)) return ZAI_LIMIT_STALE_RETENTION_MS;
  if (isClaudeAgentProvider(providerID)) return CLAUDE_AGENT_LIMIT_STALE_RETENTION_MS;
  return PROVIDER_LIMIT_STALE_RETENTION_MS;
}

/** The part of a quota snapshot that still applies: a window's usage means nothing once it resets. */
export function getRetainedProviderLimit(
  limit: AvailableProviderLimit,
  now: number
): AvailableProviderLimit | null {
  if (now >= limit.checkedAt + getProviderLimitRetentionMs(limit.providerID)) return null;
  const windows = limit.windows.filter((window) => window.resetAt === null || window.resetAt > now);
  if (windows.length === limit.windows.length) return limit;
  return windows.length > 0 ? { ...limit, windows } : null;
}

// Model-scoped windows stay in the limits popover but out of inline summaries.
const POPOVER_ONLY_WINDOW_IDS = new Set(['seven_day_fable']);

/** Whether a window belongs in inline limit summaries such as the footer and status bar. */
export function isProviderLimitWindowInline(window: ProviderLimitWindow) {
  return !POPOVER_ONLY_WINDOW_IDS.has(window.id);
}

export function getProviderLimitWindowPeriodLabel(window: ProviderLimitWindow) {
  const id = window.id.toLowerCase();
  const label = window.label.toLowerCase();
  if (id.includes('month') || label.includes('month')) return 'M';
  if (id.includes('week') || id.includes('seven_day') || label.includes('week')) return 'W';
  if (
    id.includes('five_hour') ||
    id === 'current-session' ||
    label.includes('5-hour') ||
    label.includes('5 hour') ||
    label === 'current session'
  )
    return '5h';
  if (
    id.includes('day') ||
    id.includes('daily') ||
    label.includes('day') ||
    label.includes('daily') ||
    id === 'requests'
  )
    return 'D';
  return '';
}

export function getProviderLimitWindowUsedPercent(window: ProviderLimitWindow): number | null {
  if (window.percent != null && Number.isFinite(window.percent)) return window.percent;
  if (window.limit == null || window.limit <= 0) return null;
  return (1 - window.remaining / window.limit) * 100;
}

export function formatProviderLimitStatusBar(status: ProviderLimitStatus): string {
  if (status.status !== 'available') return '';
  const periods = ['5h', 'D', 'W', 'M'];
  const windows = status.windows.filter(isProviderLimitWindowInline).toSorted((a, b) => {
    const aIndex = periods.indexOf(getProviderLimitWindowPeriodLabel(a));
    const bIndex = periods.indexOf(getProviderLimitWindowPeriodLabel(b));
    return (aIndex < 0 ? periods.length : aIndex) - (bIndex < 0 ? periods.length : bIndex);
  });
  return windows
    .map((window) => {
      const label = getProviderLimitWindowPeriodLabel(window).toLowerCase() || window.label;
      const used = getProviderLimitWindowUsedPercent(window);
      const value =
        used === null
          ? `${window.remaining.toLocaleString()} ${window.unit === 'unknown' ? 'left' : window.unit}`
          : `${Math.round(Math.max(0, Math.min(100, 100 - used)))}%`;
      return `${label} ${value}`;
    })
    .join(', ');
}
