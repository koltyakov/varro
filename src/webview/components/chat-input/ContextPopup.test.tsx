import { createSignal, flush as flushSolid } from 'solid-js';
import { render } from '@solidjs/web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContextPopup, type PromptCacheActivity } from './ContextPopup';
import { storePath } from '@solidjs/signals';
import { setState } from '../../lib/state';
import { client } from '../../lib/client';
import { deferred } from '../../test-fixtures';
import type { ContextSnapshot } from '../../../shared/context-inspector';

const LIFETIME = {
  ttlMs: 5 * 60_000,
  likelyMs: 5 * 60_000,
  description: 'Claude keeps the cache 5 min.',
};
const tokens = { total: 0, input: 10, output: 5, reasoning: 0, cacheRead: 100, cacheWrite: 0 };
const emptyTokens = { total: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
let container: HTMLDivElement;
let cleanup: (() => void) | undefined;

function mount(promptCache: () => PromptCacheActivity | null, session?: () => string) {
  cleanup = render(
    () => (
      <ContextPopup
        sessionId={session?.()}
        usage={{ used: 1000, limit: 10000, percent: 10 }}
        breakdown={[]}
        nestedBreakdown={[]}
        tokens={tokens}
        subagentTokens={emptyTokens}
        subagentCount={0}
        model={{ providerName: '', modelName: '' }}
        promptCache={promptCache()}
        compactDisabled
        onClose={() => {}}
        onCompact={() => {}}
      />
    ),
    container
  );
  flushSolid();
}

function cacheStatus() {
  const value = container.querySelector('.context-popup-prompt-cache .context-popup-row-value');
  const countdown = value?.querySelector('.context-popup-prompt-cache-countdown')?.textContent;
  const text = value?.firstChild?.textContent;
  return countdown ? `${text} ${countdown}` : value?.textContent;
}

// Runs every timer across a long gap, so callbacks scheduled inside it (such as a clock that
// stops early) still fire. The bulk runs synchronously, which is fast; the final two minutes run
// asynchronously so effects near the boundary settle between ticks as they would live.
async function advanceAcross(ms: number) {
  const asyncTailMs = 2 * 60_000;
  vi.advanceTimersByTime(ms - asyncTailMs);
  flushSolid();
  await vi.advanceTimersByTimeAsync(asyncTailMs);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  container = document.createElement('div');
  document.body.append(container);
});

afterEach(() => {
  cleanup?.();
  flushSolid();
  cleanup = undefined;
  container.remove();
  vi.useRealTimers();
});

describe('ContextPopup prompt cache', () => {
  it('aborts a stale session read and renders the measured amount separately from estimates', async () => {
    const pending = deferred<ContextSnapshot>();
    const current = {
      sessionID: 'ses_b',
      throughSeq: 2,
      estimatedTotal: 230,
      measured: 5400,
      limit: 10000,
      compactionTrigger: 8400,
      buckets: [{ id: 'files', label: 'Files', tokens: 230, count: 1, items: [] }],
    };
    const load = vi
      .spyOn(client.session, 'contextUsage')
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(current);
    const open = vi.spyOn(client.session, 'inspectContext').mockResolvedValue(true);
    const [session, setSession] = createSignal('ses_a');
    try {
      setState(
        storePath('serverStatus', { state: 'running', url: 'http://localhost', apiVersion: 2 })
      );
      flushSolid();
      mount(() => null, session);
      setSession('ses_b');
      flushSolid();
      expect(load.mock.calls[0]?.[2].aborted).toBe(true);
      pending.resolve({ ...current, sessionID: 'ses_a', measured: 9200, throughSeq: 100 });
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(container.querySelector('.context-popup-pct')?.textContent).toBe('54%');
      expect(container.textContent).toContain('Files');
      expect(container.textContent).toContain('230');
      container.querySelector<HTMLButtonElement>('.context-inspect')?.click();
      expect(open).toHaveBeenCalledWith('ses_b', undefined);
    } finally {
      load.mockRestore();
      open.mockRestore();
      setState(storePath('serverStatus', { state: 'stopped' }));
    }
  });
  it('keeps Retry but omits Inspect when the host has no editors', async () => {
    const usage: ContextSnapshot = {
      sessionID: 'ses_a',
      throughSeq: 1,
      estimatedTotal: 230,
      measured: 5400,
      limit: 10000,
      compactionTrigger: 8400,
      buckets: [{ id: 'files', label: 'Files', tokens: 230, count: 1, items: [] }],
    };
    const load = vi
      .spyOn(client.session, 'contextUsage')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(usage);
    Object.assign(window, { __initialWebviewState: { hostCapabilities: { editors: false } } });
    try {
      setState(
        storePath('serverStatus', { state: 'running', url: 'http://localhost', apiVersion: 2 })
      );
      flushSolid();
      mount(
        () => null,
        () => 'ses_a'
      );
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      const retry = container.querySelector<HTMLButtonElement>('.context-inspect');
      expect(retry?.textContent).toContain('Retry');
      retry?.click();
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(container.textContent).toContain('Estimated share');
      expect(container.textContent).not.toContain('Inspect');
    } finally {
      load.mockRestore();
      Reflect.deleteProperty(window, '__initialWebviewState');
      setState(storePath('serverStatus', { state: 'stopped' }));
    }
  });
  it('counts down the estimated warm window and then reports it as likely expired', async () => {
    mount(() => ({ lastUsedAt: 1_000_000 - 60_000, inUse: false, ...LIFETIME }));
    expect(cacheStatus()).toBe('Warm 4:00');

    await advanceAcross(3 * 60_000 + 30_000);
    flushSolid();
    expect(cacheStatus()).toBe('Warm 0:30');

    await vi.advanceTimersByTimeAsync(31_000);
    flushSolid();
    expect(cacheStatus()).toBe('Likely expired');
    expect(container.querySelector('.context-popup-prompt-cache')?.getAttribute('data-tone')).toBe(
      'cold'
    );
  });

  it("counts down the model's own lifetime, with hours for long caches", () => {
    mount(() => ({
      lastUsedAt: 1_000_000,
      inUse: false,
      ttlMs: 60 * 60_000,
      likelyMs: 60 * 60_000,
      description: 'Claude keeps the cache 1 h (cache.ttl).',
    }));
    expect(cacheStatus()).toBe('Warm 1:00:00');
  });

  it("reports a cache past the provider's minimum as maybe warm until its usual lifetime", async () => {
    mount(() => ({
      lastUsedAt: 1_000_000,
      inUse: false,
      ttlMs: 30 * 60_000,
      likelyMs: 3 * 60 * 60_000,
      description: 'OpenAI keeps the cache at least 30 min, and often up to about 3 h.',
    }));
    expect(cacheStatus()).toBe('Warm 30:00');

    await advanceAcross(31 * 60_000);
    flushSolid();
    expect(cacheStatus()).toBe('May be warm');

    await advanceAcross(150 * 60_000);
    flushSolid();
    expect(cacheStatus()).toBe('Likely expired');
  });

  it('shows in-use while the session works and hides without cache activity', () => {
    const [activity, setActivity] = createSignal<PromptCacheActivity | null>({
      lastUsedAt: 0,
      inUse: true,
      ...LIFETIME,
    });
    mount(activity);
    expect(cacheStatus()).toBe('In use');

    setActivity(null);
    flushSolid();
    expect(container.querySelector('.context-popup-prompt-cache')).toBeNull();
  });
});
