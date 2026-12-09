import { describe, expect, it } from 'vitest';
import type { ProviderLimitStatus, ProviderLimitWindow } from '../../shared/protocol';
import {
  formatAgentInitial,
  formatAgentLabel,
  formatContextLimit,
  formatEditCount,
  formatLabelWithProvider,
  formatModelName,
  formatModelReleaseDate,
  formatProviderLimitCompact,
  formatProviderLimitCompactPrefix,
  formatProviderLimitTitle,
  formatProviderLimitWindowValue,
  formatVariantInitial,
  formatVariantLabel,
  getProviderLimitCompactBadges,
  hasProviderLimitWindowWithinThreshold,
  getProviderLimitTone,
  getOrderedProviderLimitWindows,
  getPrimaryProviderLimitWindow,
  resolveProviderLimitWindow,
} from './format';

function availableLimit(
  windows: Array<{
    id: string;
    label: string;
    unit: 'requests' | 'tokens' | 'messages' | 'credits' | 'usd' | 'unknown';
    remaining: number;
    limit: number | null;
    resetAt: number | null;
    percent?: number | null;
  }>
) {
  return {
    providerID: 'provider-1',
    modelID: 'model-1',
    status: 'available' as const,
    source: 'provider' as const,
    checkedAt: 0,
    windows,
  };
}

function win(
  id: string,
  label: string,
  unit: ProviderLimitWindow['unit'],
  remaining: number,
  limit: number | null,
  extra: { resetAt?: number; percent?: number } = {}
): ProviderLimitWindow {
  const window: ProviderLimitWindow = {
    id,
    label,
    unit,
    remaining,
    limit,
    resetAt: extra.resetAt ?? null,
  };
  if (extra.percent !== undefined) window.percent = extra.percent;
  return window;
}

describe('format helpers', () => {
  it.each(['zai', 'zai-coding-plan'])(
    'hides %s failure badges while preserving diagnostic details',
    (providerID) => {
      const limit: ProviderLimitStatus = {
        providerID,
        status: 'unsupported',
        source: 'provider',
        checkedAt: Date.now(),
        failureKind: 'authentication',
        retryAt: Date.parse('2026-11-17T10:05:00Z'),
        note: 'Z.ai quota endpoint rejected credentials (401)',
      };
      expect(getProviderLimitCompactBadges(limit)).toEqual([]);
      expect(getProviderLimitCompactBadges({ ...limit, status: 'error' })).toEqual([]);
      expect(
        getProviderLimitCompactBadges({
          ...limit,
          failureKind: undefined,
          note: 'Provider quota checks are not supported in attach-only mode without a server-owned limits endpoint.',
        })
      ).toEqual([]);
      const title = formatProviderLimitTitle(limit);
      expect(title).toContain('Limits unavailable');
      expect(title).toContain('Authentication failed');
      expect(title).toContain('rejected credentials (401)');
      expect(title).toContain('Retry available at');
      expect(title).toContain(
        new Intl.DateTimeFormat(undefined, {
          dateStyle: 'short',
          timeStyle: 'medium',
        }).format(limit.retryAt!)
      );
      expect(getProviderLimitCompactBadges({ ...limit, providerID: 'unrelated-provider' })).toEqual(
        []
      );
    }
  );

  it('labels retained quotas stale and removes expired quota values', () => {
    const limit: ProviderLimitStatus = {
      ...availableLimit([win('five_hour', '5-Hour Limit', 'unknown', 75, 100)]),
      providerID: 'zai',
      checkedAt: Date.now(),
      stale: true,
      note: 'Invalid quota data',
    };
    expect(getProviderLimitCompactBadges(limit)).toEqual([{ label: '75%', tone: 'default' }]);
    expect(formatProviderLimitTitle(limit)).toContain('Quota data is stale');
    const expired = { ...limit, checkedAt: Date.now() - 24 * 60 * 60_000 };
    expect(getProviderLimitCompactBadges(expired)).toEqual([]);
    expect(getOrderedProviderLimitWindows(expired)).toEqual([]);
    expect(formatProviderLimitTitle(expired)).toContain('Cached quota snapshot expired');
  });

  it('formats variant labels across separators', () => {
    expect(formatVariantLabel('high_reasoning-mode')).toBe('High Reasoning Mode');
    expect(formatVariantLabel('double__dash--value')).toBe('Double  Dash  Value');
    expect(formatVariantLabel('alreadyCaps')).toBe('AlreadyCaps');
  });

  it('derives initials from formatted values', () => {
    expect(formatVariantInitial('fast_mode')).toBe('F');
    expect(formatVariantInitial('')).toBe('');
    expect(formatAgentInitial('coder')).toBe('C');
    expect(formatAgentInitial(undefined)).toBe('');
  });

  it('formats agent labels safely', () => {
    expect(formatAgentLabel('planner')).toBe('Planner');
    expect(formatAgentLabel('')).toBe('');
    expect(formatAgentLabel(null)).toBe('');
    expect(formatAgentLabel(' agent')).toBe(' agent');
    expect(formatAgentLabel('team/code-reviewer')).toBe('Team/Code Reviewer');
  });

  it('formats context limits at each threshold', () => {
    expect(formatContextLimit(999)).toBe('999');
    expect(formatContextLimit(1_499)).toBe('1k');
    expect(formatContextLimit(1_500)).toBe('2k');
    expect(formatContextLimit(1_000_000)).toBe('1.0M');
    expect(formatContextLimit(12_000_000)).toBe('12M');
  });

  it('replaces Fast in GPT and Claude model display names with a lightning symbol', () => {
    expect(formatModelName('GPT-5.6 Fast')).toBe('GPT-5.6 ⚡');
    expect(formatModelName('GPT-6 Astra Ultrafast')).toBe('GPT-6 Astra ⚡⚡⚡');
    expect(formatModelName('GPT-6 Astra ULTRAFAST')).toBe('GPT-6 Astra ⚡⚡⚡');
    expect(formatModelName('Claude Opus 5 Ultrafast')).toBe('Claude Opus 5 ⚡⚡⚡');
    expect(formatModelName('GPT-6 Ultrafaster')).toBe('GPT-6 Ultrafaster');
    expect(formatModelName('GPT-5 Fast Reasoning')).toBe('GPT-5 ⚡ Reasoning');
    expect(formatModelName('Claude Opus 5 Fast')).toBe('Claude Opus 5 ⚡');
    expect(formatModelName('GPT-5 Faster')).toBe('GPT-5 Faster');
    expect(formatModelName('Grok Code Fast')).toBe('Grok Code Fast');
  });

  it('formats model release dates in UTC and ignores invalid values', () => {
    expect(formatModelReleaseDate('2026-01-01')).toBe('2026/01/01');
    expect(formatModelReleaseDate('2026-07-09T23:00:00-05:00')).toBe('2026/07/10');
    expect(formatModelReleaseDate('not-a-date')).toBe('');
    expect(formatModelReleaseDate(undefined)).toBe('');
  });

  it('compacts large edit counts', () => {
    expect(formatEditCount(9_999)).toBe('9999');
    expect(formatEditCount(10_000)).toBe('10K');
    expect(formatEditCount(30_098)).toBe('30K');
    expect(formatEditCount(10_000_000)).toBe('10M');
  });

  it('appends provider names in parentheses', () => {
    expect(formatLabelWithProvider('GPT-5.4', 'OpenAI')).toBe('GPT-5.4 (OpenAI)');
    expect(formatLabelWithProvider('GPT-5.4 · High', 'Anthropic')).toBe(
      'GPT-5.4 · High (Anthropic)'
    );
    expect(formatLabelWithProvider('Thinking', '')).toBe('Thinking');
    expect(formatLabelWithProvider('  Thinking  ', '  OpenAI  ')).toBe('Thinking (OpenAI)');
    expect(formatLabelWithProvider('   ', 'OpenAI')).toBe('');
  });

  it('keeps refresh failures without snapshot ages in available limit tooltips', () => {
    const limit = {
      ...availableLimit([]),
      checkedAt: 1_000,
      note: 'Refresh failed; showing last known limits.',
    };
    expect(formatProviderLimitTitle(limit, 121_000)).toBe(`\n${limit.note}`);
    expect(formatProviderLimitTitle(limit, 0)).not.toContain('Snapshot age:');
    expect(limit.checkedAt).toBe(1_000);
  });

  it('omits routine polling metadata from available limit tooltips', () => {
    const limit = availableLimit([win('requests', 'Requests', 'requests', 70, 100)]);
    expect(formatProviderLimitTitle({ ...limit, note: 'Polled provider quota endpoint' })).toBe(
      'Requests: 30% used'
    );
  });

  it('selects the most constrained provider limit window', () => {
    const limit = availableLimit([
      win('requests', 'Requests', 'requests', 40, 100, { resetAt: 60_000 }),
      win('tokens', 'Tokens', 'tokens', 12_000, 20_000, { resetAt: 90_000 }),
    ]);

    expect(getPrimaryProviderLimitWindow(limit)).toEqual(limit.windows[0]);
  });

  it('falls back safely when there is no available primary provider window', () => {
    expect(getPrimaryProviderLimitWindow(null)).toBeNull();
    expect(
      getPrimaryProviderLimitWindow({
        providerID: 'provider-1',
        status: 'unsupported',
        source: 'provider',
        checkedAt: 0,
        note: 'Unavailable',
      })
    ).toBeNull();
    expect(getPrimaryProviderLimitWindow(availableLimit([]))).toBeNull();
  });

  it('breaks tied provider windows by priority', () => {
    const limit = availableLimit([
      { id: 'tokens', label: 'Tokens', unit: 'tokens', remaining: 10, limit: 20, resetAt: null },
      win('messages', 'Messages', 'messages', 5, 10),
      { id: 'credits', label: 'Credits', unit: 'credits', remaining: 3, limit: 6, resetAt: null },
    ]);

    expect(getPrimaryProviderLimitWindow(limit)).toEqual(limit.windows[1]);
  });

  it('ranks unknown provider limit units after known ones when ratios tie', () => {
    const limit = availableLimit([
      { id: 'unknown', label: 'Unknown', unit: 'unknown', remaining: 5, limit: 10, resetAt: null },
      { id: 'tokens', label: 'Tokens', unit: 'tokens', remaining: 5, limit: 10, resetAt: null },
    ]);

    expect(getPrimaryProviderLimitWindow(limit)).toEqual(limit.windows[1]);
  });

  it('formats compact provider limit badges and tooltips', () => {
    const limit = availableLimit([
      win('requests', 'Requests', 'requests', 12, 50, { resetAt: 120_000 }),
    ]);

    expect(formatProviderLimitCompactPrefix(limit)).toBe('D');
    expect(formatProviderLimitCompact(limit)).toBe('24%');
    expect(formatProviderLimitTitle(limit, 60_000)).toBe('Requests: 76% used, resets 1m');
  });

  it('keeps provider request counts precise when compact rounding would be misleading', () => {
    const window = {
      id: 'monthly',
      label: 'Monthly Premium Requests',
      unit: 'requests' as const,
      remaining: 1_431,
      limit: 1_500,
      resetAt: null,
      percent: 4.6,
    };
    const limit = availableLimit([window]);

    expect(formatProviderLimitWindowValue(window, window.remaining)).toBe('1,431');
    expect(formatProviderLimitWindowValue(window, window.limit)).toBe('1,500');
    expect(formatProviderLimitTitle(limit)).toBe('Monthly Premium Requests: 4.6% used');
  });

  it('formats provider limits as precise USD values', () => {
    const window = {
      id: 'spend',
      label: 'Spend',
      unit: 'usd' as const,
      remaining: 0.9,
      limit: 1,
      resetAt: null,
    };
    const limit = availableLimit([window]);

    expect(formatProviderLimitWindowValue(window, window.remaining)).toBe('$0.90');
    expect(formatProviderLimitWindowValue(window, window.limit)).toBe('$1.00');
    expect(formatProviderLimitTitle(limit)).toBe('Spend: 10% used');
  });

  it('keeps a compact badge for a single unprefixed window', () => {
    const limit = availableLimit([
      win('messages', 'Messages', 'messages', 0, 40, { resetAt: 120_000 }),
    ]);

    expect(formatProviderLimitCompactPrefix(limit)).toBe('');
    expect(getProviderLimitCompactBadges(limit)).toEqual([{ label: '0%', tone: 'error' }]);
    expect(formatProviderLimitTitle(limit, 60_000)).toBe('Messages: 100% used, resets 1m');
  });

  it('omits 5h, W, and M prefixes in compact provider limit badge groups', () => {
    const limit = availableLimit([
      win('month', 'Monthly', 'requests', 40, 100, { percent: 60 }),
      win('five_hour', '5-hour', 'requests', 0, 100, { percent: 100 }),
      win('week', 'Weekly', 'requests', 12, 100, { percent: 88 }),
      win('day', 'Daily', 'requests', 8, 100, { percent: 92 }),
    ]);

    expect(getProviderLimitCompactBadges(limit)).toEqual([
      { label: '0%', tone: 'error' },
      { label: '12%', tone: 'warning' },
      { label: '40%', tone: 'default' },
    ]);
  });

  it('keeps a non-period MCP quota out of compact period badges', () => {
    const limit = availableLimit([
      win('five_hour', '5 Hours Quota', 'unknown', 87, null, { percent: 13 }),
      win('weekly', 'Weekly Quota', 'unknown', 98, null, { percent: 2 }),
      win('mcp', 'MCP Quota', 'unknown', 1_000, 1_000, { percent: 0 }),
    ]);

    expect(getProviderLimitCompactBadges(limit)).toEqual([
      { label: '87%', tone: 'default' },
      { label: '98%', tone: 'default' },
    ]);
  });

  it('keeps the weekly Fable limit out of compact badges', () => {
    const window = (id: string, percent: number): ProviderLimitWindow => ({
      id,
      label: id,
      unit: 'unknown',
      remaining: 100 - percent,
      limit: 100,
      resetAt: null,
      percent,
    });
    const limit = availableLimit([
      window('five_hour', 22),
      window('seven_day', 76),
      window('seven_day_fable', 54),
    ]);

    expect(getProviderLimitCompactBadges(limit)).toEqual([
      { label: '78%', tone: 'default' },
      { label: '24%', tone: 'warning' },
    ]);
    expect(getOrderedProviderLimitWindows(limit).map((item) => item.id)).toContain(
      'seven_day_fable'
    );
  });

  it.each([
    { allModel: 16, sonnet: 10, fable: 24 },
    { allModel: 76, sonnet: 60, fable: 54 },
  ])('orders scoped weekly limits after the all-model limit at any usage: %o', (used) => {
    const window = (id: string, percent: number): ProviderLimitWindow => ({
      id,
      label: id,
      unit: 'unknown',
      remaining: 100 - percent,
      limit: 100,
      resetAt: null,
      percent,
    });
    const limit = availableLimit([
      window('seven_day_sonnet', used.sonnet),
      window('seven_day_fable', used.fable),
      window('seven_day', used.allModel),
      window('five_hour', 40),
    ]);

    expect(getOrderedProviderLimitWindows(limit).map((item) => item.id)).toEqual([
      'five_hour',
      'seven_day',
      'seven_day_sonnet',
      'seven_day_fable',
    ]);
  });

  it('orders Ollama Cloud session before weekly and includes both compact badges', () => {
    const limit = availableLimit([
      win('weekly', 'Weekly (7d)', 'unknown', 97, 100, { percent: 3 }),
      win('five_hour', 'Session (5h)', 'unknown', 95, 100, { percent: 5 }),
    ]);

    expect(getOrderedProviderLimitWindows(limit).map((window) => window.id)).toEqual([
      'five_hour',
      'weekly',
    ]);
    expect(getProviderLimitCompactBadges(limit)).toEqual([
      { label: '95%', tone: 'default' },
      { label: '97%', tone: 'default' },
    ]);
  });

  it('treats the Claude Code current session as the first 5h window', () => {
    const limit = availableLimit([
      win('current-week-all-models', 'Current week (all models)', 'unknown', 98, 100, {
        percent: 2,
      }),
      win('current-session', 'Current session', 'unknown', 100, 100, { percent: 0 }),
    ]);

    expect(getOrderedProviderLimitWindows(limit).map((window) => window.id)).toEqual([
      'current-session',
      'current-week-all-models',
    ]);
    expect(getProviderLimitCompactBadges(limit)).toEqual([
      { label: '100%', tone: 'default' },
      { label: '98%', tone: 'default' },
    ]);
  });

  it('derives period prefixes for weekly and monthly windows', () => {
    expect(
      formatProviderLimitCompactPrefix(
        availableLimit([win('seven_day', 'Weekly All-Model', 'requests', 68, 100)])
      )
    ).toBe('W');

    expect(
      formatProviderLimitCompactPrefix(
        availableLimit([win('monthly_limit', 'Monthly Limit', 'credits', 40, 100)])
      )
    ).toBe('M');

    expect(
      formatProviderLimitCompactPrefix(
        availableLimit([win('five_hour', '5-Hour Limit', 'requests', 60, 100)])
      )
    ).toBe('5h');
  });

  it('resolves the selected window and overrides when another has lower remaining', () => {
    const limit = availableLimit([
      win('five_hour', '5-Hour Limit', 'requests', 80, 100),
      win('seven_day', 'Weekly All-Model', 'requests', 60, 100),
      win('monthly_limit', 'Monthly Limit', 'requests', 90, 100),
    ]);

    // Selection respected when no smaller-remaining window exists.
    expect(resolveProviderLimitWindow(limit, 'seven_day')?.id).toBe('seven_day');

    // Manual selection is remembered even when another window is more constrained.
    expect(resolveProviderLimitWindow(limit, 'monthly_limit')?.id).toBe('monthly_limit');

    // No selection falls back to the narrowest period window.
    expect(resolveProviderLimitWindow(limit, null)?.id).toBe('five_hour');

    // Unknown selection falls back to the narrowest period window.
    expect(resolveProviderLimitWindow(limit, 'does_not_exist')?.id).toBe('five_hour');
  });

  it('orders provider limit windows by narrowest period first', () => {
    const limit = availableLimit([
      win('monthly_limit', 'Monthly Limit', 'requests', 1, 100),
      win('seven_day', 'Weekly All-Model', 'requests', 1, 100),
      win('five_hour', '5-Hour Limit', 'requests', 80, 100),
    ]);

    expect(getOrderedProviderLimitWindows(limit).map((window) => window.id)).toEqual([
      'five_hour',
      'seven_day',
      'monthly_limit',
    ]);
  });

  it('orders Spark provider limit windows after matching general windows', () => {
    const limit = availableLimit([
      win('spark_five_hour', '5-Hour Limit (Spark)', 'requests', 5, 100),
      win('five_hour', '5-Hour Limit', 'requests', 98, 100),
      win('spark_seven_day', 'Weekly Limit (Spark)', 'requests', 2, 100),
      win('seven_day', 'Weekly All-Model', 'requests', 92, 100),
    ]);

    expect(getOrderedProviderLimitWindows(limit).map((window) => window.id)).toEqual([
      'five_hour',
      'seven_day',
      'spark_five_hour',
      'spark_seven_day',
    ]);
  });

  it('formats compact provider badges as remaining percent across units', () => {
    expect(
      formatProviderLimitCompact(availableLimit([win('tokens', 'Tokens', 'tokens', 1_200, 2_000)]))
    ).toBe('60%');

    expect(
      formatProviderLimitCompact(availableLimit([win('messages', 'Messages', 'messages', 9.4, 10)]))
    ).toBe('94%');

    expect(formatProviderLimitCompact(availableLimit([win('usd', 'USD', 'usd', 12.5, 40)]))).toBe(
      '31%'
    );
  });

  it('falls back to remaining count when no ratio is computable', () => {
    expect(
      formatProviderLimitCompact(
        availableLimit([win('credits', 'Credits', 'credits', 12_000_000, null)])
      )
    ).toBe('12M cr');

    expect(
      formatProviderLimitCompact(availableLimit([win('custom', 'Custom', 'unknown', 0.5, null)]))
    ).toBe('0.5 left');

    expect(formatProviderLimitCompact(null)).toBe('');
  });

  it('uses warning and error tones as remaining ratios shrink', () => {
    expect(
      getProviderLimitTone({
        providerID: 'openai',
        status: 'available',
        source: 'provider',
        checkedAt: 0,
        windows: [win('requests', 'Requests', 'requests', 20, 100)],
      })
    ).toBe('warning');

    expect(
      getProviderLimitTone({
        providerID: 'openai',
        status: 'available',
        source: 'provider',
        checkedAt: 0,
        windows: [win('requests', 'Requests', 'requests', 5, 100)],
      })
    ).toBe('error');

    expect(
      getProviderLimitTone({
        providerID: 'openai',
        status: 'available',
        source: 'provider',
        checkedAt: 0,
        windows: [win('messages', 'Messages', 'messages', 0, null)],
      })
    ).toBe('error');

    expect(
      getProviderLimitTone({
        providerID: 'openrouter',
        status: 'available',
        source: 'provider',
        checkedAt: 0,
        windows: [win('monthly-spend', 'Monthly Spend', 'usd', 8, null, { percent: 92 })],
      })
    ).toBe('error');
  });

  it('uses a default tone when there is no meaningful limit ratio', () => {
    expect(getProviderLimitTone(null)).toBe('default');
    expect(
      getProviderLimitTone(availableLimit([win('requests', 'Requests', 'requests', 80, 100)]))
    ).toBe('default');
    expect(
      getProviderLimitTone(availableLimit([win('requests', 'Requests', 'requests', 80, null)]))
    ).toBe('default');
    expect(
      getProviderLimitTone(availableLimit([win('requests', 'Requests', 'requests', 80, 0)]))
    ).toBe('default');
  });

  it('formats provider limit titles for notes, multiple windows, and reset thresholds', () => {
    expect(formatProviderLimitTitle(null)).toBe('');
    expect(
      formatProviderLimitTitle({
        providerID: 'provider-1',
        status: 'error',
        source: 'provider',
        checkedAt: 0,
        note: 'Rate limits unavailable',
      })
    ).toBe('Rate limits unavailable');

    const limit = availableLimit([
      win('subsec', 'Subsec Quota', 'requests', 1, 10, { resetAt: 500 }),
      win('seconds', 'Seconds', 'requests', 2, null, { resetAt: 20_000 }),
      win('hours', 'Hours', 'requests', 3, 3_000, { resetAt: 3_600_000 }),
      win('days', 'Days', 'requests', 4, 40, { resetAt: 72 * 3_600_000 }),
    ]);

    expect(formatProviderLimitTitle(limit, 0)).toBe(
      'Subsec: 90% used, resets <1s\nSeconds: 2 left, resets 20s\nHours: 99.9% used, resets 1h\nDays: 90% used, resets 3d'
    );
  });

  it('uses explicit percent metadata when ranking and formatting provider limits', () => {
    const limit = availableLimit([
      win('requests', 'Requests', 'requests', 80, null, { percent: 20 }),
      win('monthly-spend', 'Monthly Spend', 'usd', 12.5, 40, { resetAt: 60_000, percent: 68.75 }),
    ]);

    expect(getPrimaryProviderLimitWindow(limit)).toEqual(limit.windows[1]);
    expect(formatProviderLimitTitle(limit, 0)).toBe(
      'Requests: 20% used\nMonthly Spend: 68.8% used, resets 1m'
    );
  });

  it('detects when any provider-limit window crosses the remaining threshold', () => {
    const limit = availableLimit([
      win('five_hour', '5-Hour Limit', 'requests', 45, 100),
      win('month', 'Monthly Limit', 'requests', 20, 100),
    ]);

    expect(hasProviderLimitWindowWithinThreshold(limit, 40)).toBe(true);
    expect(hasProviderLimitWindowWithinThreshold(limit, 10)).toBe(false);
    expect(hasProviderLimitWindowWithinThreshold(null, 40)).toBe(false);
  });

  it('detects exhausted provider-limit windows without percentage metadata', () => {
    const limit = availableLimit([win('requests', 'Requests', 'requests', 0, null)]);

    expect(hasProviderLimitWindowWithinThreshold(limit, 40)).toBe(true);
  });

  it('treats a 100 percent threshold as show any available limit', () => {
    const limit = availableLimit([win('requests', 'Requests', 'requests', 7, null)]);

    expect(hasProviderLimitWindowWithinThreshold(limit, 100)).toBe(true);
  });
});
