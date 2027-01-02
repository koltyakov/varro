/* oxlint-disable anti-slop/no-module-mocking -- VS Code status-bar items require a host API fake in unit tests. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import type { ServerEvent, ServerStatus } from '../shared/protocol';
import { parseServerEvent } from '../shared/protocol';
import { DailyUsageStatusBar } from './daily-usage-status-bar';
import type { TodayUsage } from './usage-report-service';

type Configuration = { display?: string };
type TestServer = { isAttachOnly: boolean; status: ServerStatus };

const mocks = vi.hoisted(() => {
  const configuration: Configuration = {};
  const item = {
    name: '',
    text: '',
    tooltip: '',
    command: '',
    show: vi.fn(),
    hide: vi.fn(),
    dispose: vi.fn(),
  };
  return { configuration, item };
});

vi.mock('vscode', () => ({
  window: { createStatusBarItem: vi.fn(() => mocks.item) },
  StatusBarAlignment: { Right: 2 },
  workspace: {
    getConfiguration: () => ({
      get: (key: string) =>
        key === 'usageReports.statusBar' ? mocks.configuration.display : undefined,
    }),
  },
}));
vi.mock('./logger', () => ({ logger: { warn: vi.fn() } }));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const usage = (total: number, durationMs = 3 * HOUR): TodayUsage => ({
  total,
  durationMs,
  providers: [
    { name: 'claude', total: total - 1_000_000, durationMs },
    { name: 'openai', total: 1_000_000, durationMs: 0 },
  ],
});
function serverEvent(value: { type: string; properties: object }): ServerEvent {
  const event = parseServerEvent(value);
  if (!event) throw new Error(`Unsupported server event ${value.type}`);
  return event;
}
const finished = serverEvent({
  type: 'session.next.step.ended',
  properties: { sessionID: 'one' },
});
const settle = () => vi.advanceTimersByTimeAsync(0);
const visible = () =>
  (mocks.item.show.mock.invocationCallOrder.at(-1) ?? 0) >
  (mocks.item.hide.mock.invocationCallOrder.at(-1) ?? 0);

const bars: DailyUsageStatusBar[] = [];

function setup() {
  const server: TestServer = {
    isAttachOnly: false,
    status: { state: 'running', url: 'http://localhost:4096' },
  };
  const read = vi.fn(async (_now: number, _signal?: AbortSignal): Promise<TodayUsage | null> =>
    usage(421_405_233)
  );
  const bar = new DailyUsageStatusBar(server, read);
  bars.push(bar);
  return { bar, read, server };
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 11, 30, 12) });
  vi.clearAllMocks();
  mocks.item.text = '';
  mocks.item.tooltip = '';
  mocks.configuration.display = 'tokens';
});

afterEach(() => {
  for (const bar of bars.splice(0)) bar.dispose();
  vi.useRealTimers();
});

describe('daily usage status bar', () => {
  it.each(['off', undefined])('reads nothing while the setting is %s', async (display) => {
    mocks.configuration.display = display;
    const { bar, read } = setup();
    bar.update();
    bar.handleServerEvent(finished);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).not.toHaveBeenCalled();
    expect(visible()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows the total with provider totals and opens the report on click', async () => {
    const { bar } = setup();
    bar.update();
    await settle();
    expect(visible()).toBe(true);
    expect(mocks.item.text).toBe('421M');
    expect(mocks.item.tooltip).toContain(`Tokens used today: ${(421_405_233).toLocaleString()}`);
    expect(mocks.item.tooltip).toContain('claude: 420.4M\nopenai: 1M');
    expect(mocks.item.command).toBe('varro.chat.openStats');
    // The OpenCode version item uses 1000; a lower priority sits to its right.
    expect(vscode.window.createStatusBarItem).toHaveBeenCalledWith('varro.daily-usage', 2, 999);
  });

  it.each([
    [999_499_999, '999M'],
    [999_500_000, '1.0B'],
    [1_196_100_000, '1.2B'],
    [12_340_000_000, '12.3B'],
  ])('shows one decimal only for billions: %i as %s', async (total, text) => {
    const { bar, read } = setup();
    read.mockResolvedValue(usage(total));
    bar.update();
    await settle();
    expect(mocks.item.text).toBe(text);
  });

  it('adds and removes the duration with its setting, without another read', async () => {
    const { bar, read } = setup();
    read.mockResolvedValue(usage(1_196_100_000, 55 * HOUR + 56 * MINUTE));
    bar.update();
    await settle();
    const withoutDuration = mocks.item.tooltip;
    expect(mocks.item.text).toBe('1.2B');
    expect(withoutDuration).not.toContain('55h');
    mocks.configuration.display = 'tokensAndDuration';
    bar.update();
    expect(mocks.item.text).toBe('1.2B · 56h');
    expect(mocks.item.tooltip).toContain('Duration: 55h 56m');
    expect(mocks.item.tooltip).toContain('claude: 1.2B · 55h 56m\nopenai: 1M\n');
    mocks.configuration.display = 'tokens';
    bar.update();
    expect(mocks.item.text).toBe('1.2B');
    expect(mocks.item.tooltip).toBe(withoutDuration);
    expect(read).toHaveBeenCalledOnce();
  });

  it.each([
    [0, '2M'],
    [20_000, '2M · <1m'],
    [42 * MINUTE, '2M · 42m'],
    [HOUR - 20_000, '2M · 1.0h'],
    [2 * HOUR + 32 * MINUTE, '2M · 2.5h'],
    [10 * HOUR - MINUTE, '2M · 10h'],
    [39 * HOUR + 28 * MINUTE, '2M · 39h'],
  ])('shortens a duration of %i ms: %s', async (durationMs, text) => {
    mocks.configuration.display = 'tokensAndDuration';
    const { bar, read } = setup();
    read.mockResolvedValue(usage(2_000_000, durationMs));
    bar.update();
    await settle();
    expect(mocks.item.text).toBe(text);
  });

  it.each([
    { type: 'session.idle', properties: { sessionID: 'one' } },
    { type: 'session.status', properties: { sessionID: 'one', status: { type: 'idle' } } },
    { type: 'session.next.compaction.ended', properties: { sessionID: 'one' } },
    {
      type: 'message.updated',
      properties: { info: { role: 'assistant', time: { completed: 1 } } },
    },
  ])('refreshes after $type', async (event) => {
    const { bar, read } = setup();
    bar.update();
    await vi.advanceTimersByTimeAsync(30_000);
    bar.handleServerEvent(serverEvent(event));
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('ignores unfinished responses and does not poll while idle', async () => {
    const { bar, read } = setup();
    bar.update();
    await vi.advanceTimersByTimeAsync(30_000);
    for (const event of [
      { type: 'session.status', properties: { sessionID: 'one', status: { type: 'busy' } } },
      { type: 'message.updated', properties: { info: { role: 'assistant', time: {} } } },
      { type: 'message.updated', properties: { info: { role: 'user', time: { completed: 1 } } } },
    ])
      bar.handleServerEvent(serverEvent(event));
    bar.update();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(read).toHaveBeenCalledOnce();
  });

  it('combines responses into one refresh every 30 seconds', async () => {
    const { bar, read } = setup();
    bar.update();
    await settle();
    for (let second = 0; second < 29; second += 1) {
      bar.handleServerEvent(finished);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('refreshes again when a response finishes during a slow read', async () => {
    const { bar, read } = setup();
    let resolve = (_usage: TodayUsage) => {};
    read.mockImplementationOnce(() => new Promise((done) => (resolve = done)));
    bar.update();
    bar.handleServerEvent(finished);
    await vi.advanceTimersByTimeAsync(10_000);
    resolve(usage(2_000_000));
    await settle();
    expect(mocks.item.text).toBe('2M');
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('resets at local midnight without waiting for a response', async () => {
    vi.setSystemTime(new Date(2026, 11, 30, 23, 59, 50));
    const { bar, read } = setup();
    bar.update();
    await settle();
    read.mockResolvedValue(usage(3_000_000));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.item.text).toBe('0');
    expect(mocks.item.tooltip).not.toContain('claude');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(mocks.item.text).toBe('3M');
  });

  it('discards a read that crossed midnight', async () => {
    vi.setSystemTime(new Date(2026, 11, 30, 23, 59, 59));
    const { bar, read } = setup();
    let resolve = (_usage: TodayUsage) => {};
    read.mockImplementationOnce(() => new Promise((done) => (resolve = done)));
    read.mockResolvedValue(usage(3_000_000));
    bar.update();
    await vi.advanceTimersByTimeAsync(2_000);
    resolve(usage(421_405_233));
    await settle();
    expect(mocks.item.text).toBe('');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.item.text).toBe('3M');
  });

  it('notices a new day after the computer slept through midnight', async () => {
    const { bar } = setup();
    bar.update();
    await settle();
    vi.setSystemTime(new Date(2026, 11, 31, 8));
    bar.update();
    expect(mocks.item.text).toBe('0');
  });

  it('stays hidden in attach-only mode and hides when a connection becomes attach-only', async () => {
    const { bar, read, server } = setup();
    server.isAttachOnly = true;
    bar.update();
    await settle();
    expect(read).not.toHaveBeenCalled();
    server.isAttachOnly = false;
    bar.update();
    await settle();
    expect(visible()).toBe(true);
    server.isAttachOnly = true;
    bar.update();
    bar.handleServerEvent(finished);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(visible()).toBe(false);
    expect(read).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits for a running server before treating the connection as local', async () => {
    const { bar, read, server } = setup();
    server.status = { state: 'stopped' };
    bar.update();
    await settle();
    expect(read).not.toHaveBeenCalled();
  });

  it('cancels a read when the setting is turned off', async () => {
    const { bar, read } = setup();
    let resolve = (_usage: TodayUsage) => {};
    read.mockImplementationOnce(() => new Promise((done) => (resolve = done)));
    bar.update();
    mocks.configuration.display = 'off';
    bar.update();
    expect(read.mock.calls[0]?.[1]?.aborted).toBe(true);
    resolve(usage(2_000_000));
    await settle();
    expect(visible()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the last total when a refresh fails and explains a first failure', async () => {
    const { bar, read } = setup();
    read.mockRejectedValueOnce(new Error('database is locked'));
    bar.update();
    await settle();
    expect(mocks.item.text).toBe('$(warning) Tokens');
    expect(mocks.item.tooltip).toContain('Could not refresh: database is locked');
    await vi.advanceTimersByTimeAsync(30_000);
    bar.handleServerEvent(finished);
    await settle();
    expect(mocks.item.tooltip).not.toContain('Could not refresh');
    read.mockRejectedValueOnce(new Error('database is locked'));
    await vi.advanceTimersByTimeAsync(30_000);
    bar.handleServerEvent(finished);
    await settle();
    expect(mocks.item.text).toBe('421M');
    expect(mocks.item.tooltip).toContain('Could not refresh: database is locked');
  });

  it('stays hidden without a local usage database', async () => {
    const { bar, read } = setup();
    read.mockResolvedValue(null);
    bar.update();
    await settle();
    expect(visible()).toBe(false);
  });
});
