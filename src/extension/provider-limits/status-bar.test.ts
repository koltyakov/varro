/* oxlint-disable anti-slop/no-module-mocking -- VS Code status-bar items require a host API fake in unit tests. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseModelPreferences } from '../../shared/model-preferences';
import type { ProviderLimitStatus, ServerStatus } from '../../shared/protocol';
import { ProviderLimitStatusBar } from './status-bar';

type TestConfiguration = { displayMode?: string };

const mocks = vi.hoisted(() => {
  const item = { name: '', text: '', tooltip: '', show: vi.fn(), hide: vi.fn(), dispose: vi.fn() };
  const configuration: TestConfiguration = {};
  return {
    item,
    createStatusBarItem: vi.fn(() => item),
    configuration,
  };
});

vi.mock('vscode', () => ({
  window: { createStatusBarItem: mocks.createStatusBarItem },
  StatusBarAlignment: { Right: 2 },
  workspace: {
    getConfiguration: () => ({
      // Only the current key is read; the removed `providerLimits.statusBarDisplay` is not.
      get: (key: string) =>
        key === 'providerLimits.statusBar' ? mocks.configuration.displayMode : undefined,
    }),
  },
}));

function limit(
  providerID: string,
  percent = 50
): Extract<ProviderLimitStatus, { status: 'available' }> {
  return {
    providerID,
    modelID: null,
    status: 'available',
    source: 'provider',
    checkedAt: 1,
    windows: [
      {
        id: 'five_hour',
        label: '5-hour',
        unit: 'messages',
        remaining: 50,
        limit: 100,
        resetAt: null,
        percent,
      },
      {
        id: 'weekly',
        label: 'Weekly',
        unit: 'messages',
        remaining: 78,
        limit: 100,
        resetAt: null,
        percent: 22,
      },
    ],
  };
}

const bars: ProviderLimitStatusBar[] = [];

// The bar settles within a few microtask turns; poll often instead of at the 50 ms default.
const settle = (assertion: () => void) => vi.waitFor(assertion, { interval: 5 });
// Each default-interval poll used to advance the fake clock by 50 ms. Tests asserting that
// nothing appears advance this window explicitly instead.
const PENDING_WINDOW_MS = 50;

function setup(providerLimitPins: Record<string, string> = { anthropic: '', openai: 'Work' }) {
  const preferences = parseModelPreferences({ providerLimitPins });
  let status: ServerStatus = { state: 'running', url: 'http://localhost:4096' };
  const request = vi.fn(async () => ({
    providers: [
      { id: 'openai', name: 'OpenAI', models: { gpt: {} } },
      { id: 'anthropic', name: 'Anthropic', models: { claude: {} } },
      { id: 'google', name: 'Google', models: { gemini: {} } },
      { id: 'claude-agent', name: 'Claude Agent', models: { claude: {} } },
    ],
  }));
  const get = vi.fn(async (providerID: string): Promise<ProviderLimitStatus> => limit(providerID));
  const bar = new ProviderLimitStatusBar(
    {
      request,
      get status() {
        return status;
      },
    },
    { get },
    () => preferences
  );
  bars.push(bar);
  return {
    bar,
    preferences,
    request,
    get,
    setStatus(next: ServerStatus) {
      status = next;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.item.text = '';
  mocks.item.tooltip = '';
  mocks.configuration.displayMode = undefined;
});

afterEach(() => {
  for (const bar of bars.splice(0)) bar.dispose();
  vi.useRealTimers();
});

describe('pinned provider limit status bar', () => {
  it('renders pinned providers before OpenCode in provider-list order, not pin order', async () => {
    mocks.configuration.displayMode = 'all';
    const { bar, get } = setup();
    bar.updateConnection('/repo');
    await settle(() =>
      expect(mocks.item.text).toBe('Work: 5h 50%, w 78% · Anthropic: 5h 50%, w 78%')
    );
    expect(mocks.createStatusBarItem).toHaveBeenCalledWith('varro.provider-limits', 2, 1001);
    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenCalledWith('openai', null, '/repo');
    expect(get).not.toHaveBeenCalledWith('google', expect.anything(), expect.anything());
    expect(mocks.item.tooltip).toBe('OpenAI: 5h 50%, w 78%\n\nAnthropic: 5h 50%, w 78%');
  });

  it('follows custom provider order and puts hidden providers last without sorting by alias', async () => {
    mocks.configuration.displayMode = 'all';
    const { bar, preferences } = setup({ anthropic: 'Zed', openai: 'Work' });
    preferences.providerOrder = ['anthropic', 'openai'];
    bar.updateConnection('/repo');
    const customOrder = 'Zed: 5h 50%, w 78% · Work: 5h 50%, w 78%';
    const anthropicLast = 'Work: 5h 50%, w 78% · Zed: 5h 50%, w 78%';
    await settle(() => expect(mocks.item.text).toBe(customOrder));
    preferences.hiddenProviders = ['anthropic'];
    bar.preferencesChanged();
    expect(mocks.item.text).toBe(anthropicLast);
    preferences.hiddenProviders = [];
    bar.preferencesChanged();
    expect(mocks.item.text).toBe(customOrder);
    preferences.hiddenModels = ['anthropic:claude'];
    bar.preferencesChanged();
    expect(mocks.item.text).toBe(anthropicLast);
  });

  it('shows each window reset estimate in details only and updates it with live quotas', async () => {
    const { bar, get } = setup({ 'claude-agent': 'Claude' });
    const now = new Date(2026, 10, 18, 19, 50).getTime();
    vi.setSystemTime(now);
    const fiveHourReset = new Date(2026, 10, 18, 23, 10).getTime();
    const weeklyReset = now + (5 * 24 + 3) * 3600_000;
    const timeOptions = { hour: 'numeric', minute: '2-digit' } as const;
    const status = limit('claude-agent');
    status.windows = status.windows.map((window) => ({
      ...window,
      resetAt: window.id === 'five_hour' ? fiveHourReset : weeklyReset,
    }));
    status.note = 'Polled provider quota endpoint';
    get.mockResolvedValue(status);
    bar.updateConnection('/repo');
    await settle(() => expect(mocks.item.text).toBe('Claude: 5h 50%, w 78%'));
    expect(mocks.item.tooltip).toBe(
      `Claude Agent: 5h 50%, w 78%\n5-hour reset in 3h 20m (at ${new Date(fiveHourReset).toLocaleTimeString([], timeOptions)})\nWeekly reset in 5d 3h (at ${new Date(weeklyReset).toLocaleDateString()} ${new Date(weeklyReset).toLocaleTimeString([], timeOptions)})`
    );

    await vi.advanceTimersByTimeAsync(60_000);
    const updated = limit('claude-agent', 80);
    updated.windows = updated.windows.map((window) => ({
      ...window,
      resetAt: window.id === 'five_hour' ? fiveHourReset + 3600_000 : null,
    }));
    bar.acceptUpdate({ directory: '/repo', status: updated });
    expect(mocks.item.text).toBe('Claude: 5h 20%, w 78%');
    expect(mocks.item.tooltip).toContain(
      `5-hour reset in 4h 19m (at ${new Date(fiveHourReset + 3600_000).toLocaleDateString()} ${new Date(fiveHourReset + 3600_000).toLocaleTimeString([], timeOptions)})`
    );
    expect(mocks.item.tooltip).not.toContain('Weekly reset in');
  });

  it('counts reset estimates down without a new quota poll', async () => {
    const { bar, get } = setup({ 'claude-agent': 'Claude' });
    const now = new Date(2026, 10, 18, 19, 50).getTime();
    vi.setSystemTime(now);
    const status = limit('claude-agent');
    status.windows = status.windows.map((window) => ({
      ...window,
      resetAt: window.id === 'five_hour' ? now + 2 * 60_000 : null,
    }));
    get.mockResolvedValue(status);
    bar.updateConnection('/repo');
    await settle(() => expect(mocks.item.tooltip).toContain('5-hour reset in 2m'));

    // The countdown re-renders 50 ms after the minute boundary.
    await vi.advanceTimersByTimeAsync(60_000 + 50);
    expect(mocks.item.tooltip).toContain('5-hour reset in 1m');
  });

  it('marks a last successful snapshot kept after a failed refresh', async () => {
    const { bar, get } = setup({ 'claude-agent': 'Claude' });
    const status = limit('claude-agent');
    status.note =
      'Showing the last successful quota snapshot because the latest provider poll failed: timeout';
    get.mockResolvedValue(status);
    bar.updateConnection('/repo');
    await settle(() =>
      expect(mocks.item.tooltip).toContain('The latest quota refresh failed. Showing data from ')
    );
    expect(mocks.item.tooltip).not.toContain('timeout');
  });

  it.each([
    [-1, true],
    [0, false],
    [1, true],
  ])('includes the reset date only outside today: day offset %s', async (dayOffset, showDate) => {
    const { bar, get } = setup({ openai: '' });
    vi.setSystemTime(new Date(2026, 10, 18, 23, 50));
    const resetAt = new Date(2026, 10, 18 + dayOffset, 23, 55);
    const status = limit('openai');
    status.windows = status.windows.map((window) => ({ ...window, resetAt: resetAt.getTime() }));
    get.mockResolvedValue(status);
    bar.updateConnection('/repo');
    await vi.advanceTimersByTimeAsync(0);
    const time = resetAt.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    expect(mocks.item.tooltip).toContain(
      `(at ${showDate ? `${resetAt.toLocaleDateString()} ` : ''}${time})`
    );
    if (!showDate) expect(mocks.item.tooltip).not.toContain(resetAt.toLocaleDateString());
  });

  it.each([
    [-60_000, '0m'],
    [0, '0m'],
    [30_000, '1m'],
    [60_000, '1m'],
    [3600_000, '1h'],
    [3660_000, '1h 1m'],
    [86400_000, '1d'],
  ])('formats a reset %s milliseconds away as %s', async (remaining, duration) => {
    const { bar, get } = setup({ openai: '' });
    const status = limit('openai');
    status.windows = status.windows.map((window) => ({
      ...window,
      resetAt: Date.now() + remaining,
    }));
    get.mockResolvedValue(status);
    bar.updateConnection('/repo');
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.item.tooltip).toContain(`reset in ${duration} (at `);
  });

  it.each([null, NaN, Infinity, 9e15])(
    'omits unknown or invalid reset estimates: %s',
    async (resetAt) => {
      const { bar, get } = setup({ openai: '' });
      const status = limit('openai');
      status.windows = status.windows.map((window) => ({ ...window, resetAt }));
      get.mockResolvedValue(status);
      bar.updateConnection('/repo');
      await settle(() => expect(mocks.item.text).toBe('OpenAI: 5h 50%, w 78%'));
      expect(mocks.item.tooltip).toBe('OpenAI: 5h 50%, w 78%');
    }
  );

  it('refreshes while no webview is open and ignores repeated connection updates', async () => {
    const { bar, request, get } = setup({ openai: '' });
    bar.updateConnection('/repo');
    await settle(() => expect(get).toHaveBeenCalledTimes(1));
    bar.updateConnection('/repo');
    expect(request).toHaveBeenCalledTimes(1);
    bar.preferencesChanged();
    expect(request).toHaveBeenCalledTimes(1);
    get.mockResolvedValue(limit('openai', 90));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(get).toHaveBeenCalledTimes(2);
    expect(mocks.item.text).toBe('OpenAI: 5h 10%, w 78%');
  });

  it('does not poll without pins and stops polling after unpinning', async () => {
    const { bar, preferences, request, get } = setup({});
    bar.updateConnection('/repo');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(request).not.toHaveBeenCalled();
    preferences.providerLimitPins = { openai: '' };
    bar.preferencesChanged();
    await settle(() => expect(get).toHaveBeenCalledTimes(1));
    preferences.providerLimitPins = {};
    bar.preferencesChanged();
    expect(mocks.item.hide).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(240_000);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('uses workspace-matching provider-wide live updates only', async () => {
    const { bar } = setup({ openai: '' });
    bar.updateConnection('/repo');
    await settle(() => expect(mocks.item.text).toBe('OpenAI: 5h 50%, w 78%'));
    bar.acceptUpdate({ directory: '/other', status: limit('openai', 99) });
    bar.acceptUpdate({ directory: '/repo', status: { ...limit('openai', 99), modelID: 'gpt' } });
    expect(mocks.item.text).toContain('5h 50%');
    bar.acceptUpdate({ directory: '/repo', status: limit('openai', 80) });
    expect(mocks.item.text).toContain('5h 20%');
  });

  it('ignores late polls after stopping or disposing and resumes on reconnect', async () => {
    const { bar, setStatus, get } = setup({ openai: '' });
    let resolve: (status: ProviderLimitStatus) => void = () => {};
    get.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      })
    );
    bar.updateConnection('/repo');
    await settle(() => expect(get).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(PENDING_WINDOW_MS);
    expect(get).toHaveBeenCalledTimes(1);
    setStatus({ state: 'stopped' });
    bar.updateConnection('/repo');
    mocks.item.show.mockClear();
    resolve(limit('openai'));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(mocks.item.show).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledTimes(1);
    setStatus({ state: 'running', url: 'http://localhost:4096' });
    bar.updateConnection('/repo');
    await settle(() => expect(get).toHaveBeenCalledTimes(2));
    bar.dispose();
    mocks.item.show.mockClear();
    bar.acceptUpdate({ directory: '/repo', status: limit('openai', 99) });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(mocks.item.show).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it.each(['error', 'unsupported'] as const)(
    'hides %s quotas without dropping the pin',
    async (status) => {
      const { bar, get } = setup({ openai: '' });
      get.mockResolvedValue({
        providerID: 'openai',
        status,
        source: 'provider',
        checkedAt: 1,
        note: 'Quota request failed',
      });
      bar.updateConnection('/repo');
      await settle(() => expect(get).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(PENDING_WINDOW_MS);
      expect(mocks.item.text).toBe('');
      expect(mocks.item.show).not.toHaveBeenCalled();
      expect(mocks.item.hide).toHaveBeenCalled();
      get.mockResolvedValue(limit('openai'));
      await vi.advanceTimersByTimeAsync(120_000);
      expect(mocks.item.text).toBe('OpenAI: 5h 50%, w 78%');
    }
  );

  it('omits unavailable and empty providers between visible pins without extra separators', async () => {
    mocks.configuration.displayMode = 'all';
    const { bar, get } = setup({ openai: '', anthropic: '', google: '', 'claude-agent': '' });
    get.mockImplementation(async (providerID) =>
      providerID === 'anthropic'
        ? { providerID, status: 'unsupported', source: 'provider', checkedAt: 1, note: 'No quotas' }
        : providerID === 'claude-agent'
          ? { ...limit(providerID), windows: [] }
          : limit(providerID)
    );
    bar.updateConnection('/repo');
    await settle(() => expect(get).toHaveBeenCalledTimes(4));
    expect(mocks.item.text).toBe('OpenAI: 5h 50%, w 78% · Google: 5h 50%, w 78%');
    bar.acceptUpdate({ directory: '/repo', status: { ...limit('openai'), windows: [] } });
    expect(mocks.item.text).toBe('Google: 5h 50%, w 78%');
  });

  it('keeps loading providers hidden until a quota poll completes', async () => {
    const { bar, get } = setup({ openai: '' });
    let resolve: (status: ProviderLimitStatus) => void = () => {};
    get.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      })
    );
    bar.updateConnection('/repo');
    await settle(() => expect(get).toHaveBeenCalledTimes(1));
    // Let time pass while the poll is still pending: nothing may appear in the meantime.
    await vi.advanceTimersByTimeAsync(PENDING_WINDOW_MS);
    expect(mocks.item.text).toBe('');
    expect(mocks.item.show).not.toHaveBeenCalled();
    // The pending poll must not have been duplicated while it stalled.
    expect(get).toHaveBeenCalledTimes(1);
    resolve(limit('openai'));
    await settle(() => expect(mocks.item.text).toBe('OpenAI: 5h 50%, w 78%'));
  });

  it('polls pinned Claude Agent while idle and recovers without selecting or using a model', async () => {
    const { bar, get } = setup({ 'claude-agent': 'Claude' });
    get.mockResolvedValueOnce({
      providerID: 'claude-agent',
      status: 'unsupported',
      source: 'provider',
      checkedAt: 1,
      note: 'Claude Code OAuth credentials are unavailable',
    });
    bar.updateConnection('/repo');
    await settle(() => expect(get).toHaveBeenCalledWith('claude-agent', null, '/repo'));
    await vi.advanceTimersByTimeAsync(PENDING_WINDOW_MS);
    expect(mocks.item.text).toBe('');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenLastCalledWith('claude-agent', null, '/repo');
    expect(mocks.item.text).toBe('Claude: 5h 50%, w 78%');
  });

  it('hides disconnected pins and escapes status-bar icon syntax in aliases', async () => {
    const { bar } = setup({ missing: 'Missing', openai: '$(zap) Work' });
    bar.updateConnection('/repo');
    await settle(() => expect(mocks.item.text).toBe('\\$(zap) Work: 5h 50%, w 78%'));
  });

  it('hides a failed initial catalog lookup and recovers on refresh', async () => {
    const { bar, request } = setup({ openai: 'Work' });
    request.mockRejectedValueOnce(new Error('Catalog unavailable'));
    bar.updateConnection('/repo');
    await settle(() => expect(request).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(PENDING_WINDOW_MS);
    expect(mocks.item.text).toBe('');
    expect(mocks.item.show).not.toHaveBeenCalled();
    await bar.refresh();
    expect(mocks.item.text).toBe('Work: 5h 50%, w 78%');
    expect(mocks.item.tooltip).not.toContain('Catalog unavailable');
  });

  it('defaults to rotating one provider every 15 seconds in provider-list order', async () => {
    const { bar, request, get } = setup();
    bar.updateConnection('/repo');
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.item.text).toBe('Work: 5h 50%, w 78%');
    expect(mocks.item.tooltip).toContain('OpenAI: 5h 50%, w 78%');
    expect(mocks.item.tooltip).toContain('Anthropic: 5h 50%, w 78%');
    await vi.advanceTimersByTimeAsync(14_999);
    expect(mocks.item.text).toBe('Work: 5h 50%, w 78%');
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.item.text).toBe('Anthropic: 5h 50%, w 78%');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(mocks.item.text).toBe('Work: 5h 50%, w 78%');
    expect(request).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('holds the first available provider for 15 seconds while reload quotas arrive separately', async () => {
    const { bar, get, preferences } = setup({ openai: '', anthropic: '', google: '' });
    preferences.providerOrder = ['openai', 'anthropic', 'google'];
    const pending = new Map<string, (status: ProviderLimitStatus) => void>();
    get.mockImplementation(
      (providerID) =>
        new Promise((resolve) => {
          pending.set(providerID, resolve);
        })
    );
    bar.updateConnection('/repo');
    await vi.advanceTimersByTimeAsync(0);
    expect(get).toHaveBeenCalledTimes(3);
    pending.get('google')?.(limit('google'));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.item.text).toMatch(/^Google:/);

    await vi.advanceTimersByTimeAsync(4_000);
    pending.get('anthropic')?.(limit('anthropic'));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.item.text).toMatch(/^Google:/);
    await vi.advanceTimersByTimeAsync(4_000);
    pending.get('openai')?.(limit('openai'));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.item.text).toMatch(/^Google:/);
    expect(mocks.item.tooltip).toContain('OpenAI:');
    expect(mocks.item.tooltip).toContain('Anthropic:');

    await vi.advanceTimersByTimeAsync(6_999);
    expect(mocks.item.text).toMatch(/^Google:/);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.item.text).toMatch(/^OpenAI:/);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(mocks.item.text).toMatch(/^Anthropic:/);
  });

  it('keeps the current provider and deadline when another pin becomes available mid-cycle', async () => {
    const { bar, get, preferences } = setup({ openai: '', anthropic: '', google: '' });
    preferences.providerOrder = ['openai', 'anthropic', 'google'];
    get.mockImplementation(async (providerID) =>
      providerID === 'google'
        ? { providerID, status: 'unsupported', source: 'provider', checkedAt: 1, note: 'No quotas' }
        : limit(providerID)
    );
    bar.updateConnection('/repo');
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.item.text).toMatch(/^OpenAI:/);
    await vi.advanceTimersByTimeAsync(19_000);
    expect(mocks.item.text).toMatch(/^Anthropic:/);
    bar.acceptUpdate({ directory: '/repo', status: limit('google') });
    expect(mocks.item.text).toMatch(/^Anthropic:/);
    await vi.advanceTimersByTimeAsync(10_999);
    expect(mocks.item.text).toMatch(/^Anthropic:/);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.item.text).toMatch(/^Google:/);
  });

  it('switches display modes immediately without polling or leaving a rotation timer', async () => {
    const { bar, request } = setup();
    bar.updateConnection('/repo');
    await settle(() => expect(mocks.item.text).toMatch(/^Work:/));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(mocks.item.text).toMatch(/^Anthropic:/);
    mocks.configuration.displayMode = 'all';
    bar.configurationChanged();
    expect(mocks.item.text).toBe('Work: 5h 50%, w 78% · Anthropic: 5h 50%, w 78%');
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.item.text).toBe('Work: 5h 50%, w 78% · Anthropic: 5h 50%, w 78%');
    mocks.configuration.displayMode = 'rotating';
    bar.configurationChanged();
    expect(mocks.item.text).toBe('Work: 5h 50%, w 78%');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(mocks.item.text).toMatch(/^Anthropic:/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('keeps the current provider and rotation deadline when live quotas update', async () => {
    const { bar } = setup();
    bar.updateConnection('/repo');
    await settle(() => expect(mocks.item.text).toMatch(/^Work:/));
    await vi.advanceTimersByTimeAsync(15_000);
    bar.acceptUpdate({ directory: '/repo', status: limit('anthropic', 80) });
    expect(mocks.item.text).toBe('Anthropic: 5h 20%, w 78%');
    await vi.advanceTimersByTimeAsync(10_000);
    bar.acceptUpdate({ directory: '/repo', status: limit('openai', 90) });
    expect(mocks.item.text).toBe('Anthropic: 5h 20%, w 78%');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.item.text).toBe('Work: 5h 10%, w 78%');
  });

  it('skips unavailable providers and stops rotating when only one remains', async () => {
    const { bar } = setup({ openai: '', anthropic: '', google: '' });
    bar.updateConnection('/repo');
    await settle(() => expect(mocks.item.text).toMatch(/^OpenAI:/));
    bar.acceptUpdate({
      directory: '/repo',
      status: { ...limit('anthropic'), windows: [] },
    });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(mocks.item.text).toMatch(/^Google:/);
    bar.acceptUpdate({ directory: '/repo', status: { ...limit('google'), windows: [] } });
    expect(mocks.item.text).toMatch(/^OpenAI:/);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(mocks.item.text).toMatch(/^OpenAI:/);
  });

  it('cleans up rotation after unpinning, disconnecting, and disposal', async () => {
    const { bar, preferences, setStatus } = setup();
    bar.updateConnection('/repo');
    await settle(() => expect(mocks.item.text).toMatch(/^Work:/));
    expect(vi.getTimerCount()).toBe(2);
    preferences.providerLimitPins = {};
    bar.preferencesChanged();
    expect(vi.getTimerCount()).toBe(0);
    expect(mocks.item.text).toBe('');
    preferences.providerLimitPins = { openai: '', anthropic: '' };
    bar.preferencesChanged();
    await settle(() => expect(mocks.item.text).toMatch(/^OpenAI:/));
    expect(vi.getTimerCount()).toBe(2);
    setStatus({ state: 'stopped' });
    bar.updateConnection('/repo');
    expect(vi.getTimerCount()).toBe(0);
    setStatus({ state: 'running', url: 'http://localhost:4096' });
    bar.updateConnection('/repo');
    await settle(() => expect(mocks.item.text).toMatch(/^OpenAI:/));
    expect(vi.getTimerCount()).toBe(2);
    bar.dispose();
    expect(vi.getTimerCount()).toBe(0);
    mocks.item.show.mockClear();
    bar.configurationChanged();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.item.show).not.toHaveBeenCalled();
  });

  it.each(['rotating', 'all'])(
    'excludes providers selected in visible chats from %s without unpinning or repolling',
    async (mode) => {
      mocks.configuration.displayMode = mode;
      const pins = { openai: 'Work', anthropic: '', google: '' };
      const { bar, get, preferences } = setup(pins);
      bar.setVisibleChatProviders(['openai', 'anthropic']);
      bar.updateConnection('/repo');
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.item.text).toBe('Google: 5h 50%, w 78%');
      expect(mocks.item.tooltip).not.toContain('OpenAI:');
      expect(mocks.item.tooltip).not.toContain('Anthropic:');
      expect(get).toHaveBeenCalledTimes(3);

      bar.setVisibleChatProviders(['google']);
      expect(mocks.item.text).toBe(
        mode === 'all' ? 'Work: 5h 50%, w 78% · Anthropic: 5h 50%, w 78%' : 'Work: 5h 50%, w 78%'
      );
      bar.setVisibleChatProviders(['openai', 'anthropic', 'google']);
      expect(mocks.item.text).toBe('');
      expect(mocks.item.hide).toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);
      expect(preferences.providerLimitPins).toEqual(pins);

      bar.setVisibleChatProviders([]);
      expect(mocks.item.text).toContain('Work:');
      if (mode === 'all') {
        expect(mocks.item.text).toContain('Anthropic:');
        expect(mocks.item.text).toContain('Google:');
      } else {
        await vi.advanceTimersByTimeAsync(15_000);
        expect(mocks.item.text).toMatch(/^Anthropic:/);
      }
      expect(get).toHaveBeenCalledTimes(3);
    }
  );

  it('does not change the current provider or rotation deadline when another provider is excluded', async () => {
    const { bar } = setup({ openai: 'Work', anthropic: '', google: '' });
    bar.updateConnection('/repo');
    await vi.advanceTimersByTimeAsync(19_000);
    expect(mocks.item.text).toMatch(/^Anthropic:/);
    bar.setVisibleChatProviders(['google']);
    expect(mocks.item.text).toMatch(/^Anthropic:/);
    mocks.item.show.mockClear();
    bar.setVisibleChatProviders(['google', 'google']);
    expect(mocks.item.show).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(mocks.item.text).toMatch(/^Work:/);
  });
});
