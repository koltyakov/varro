import { flush as flushSolid, createSignal } from 'solid-js';
import { render } from '@solidjs/web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderLimitStatus, ProviderLimitWindow } from '../../../shared/protocol';
import { codexLoginWarningDismissal } from '../../lib/codex-login-warning';
import {
  providerConnectionRequest,
  resetProviderConnectionState,
} from '../../lib/provider-connection-state';
import { STORAGE_KEYS, writeStored } from '../../lib/state-storage';
import type { PromptCacheWarningInput } from './prompt-cache-warning';
import { ProviderQuotaWarning } from './ProviderQuotaWarning';
import {
  getLowQuotaWindows,
  quotaWarningDismissals,
  resetWarningDismissals,
} from './provider-quota-warning';
import { v1MigrationDismissal } from './v1-migration-warning';

const NOW = Date.parse('2026-09-27T12:00:00Z');
const HOUR = 60 * 60_000;

function quota(
  id: string,
  remaining: number,
  resetAt: number | null = NOW + HOUR
): ProviderLimitWindow {
  return { id, label: id, unit: 'unknown', remaining, limit: 100, resetAt };
}

function snapshot(
  windows: ProviderLimitWindow[],
  providerID = 'openai'
): Extract<ProviderLimitStatus, { status: 'available' }> {
  return { providerID, status: 'available', source: 'provider', checkedAt: Date.now(), windows };
}

function tokenSharing(): ProviderLimitStatus {
  return {
    providerID: 'openai',
    status: 'unsupported',
    source: 'provider',
    checkedAt: NOW,
    note: 'Token sharing cannot read quotas',
    codexLoginRequired: { connectionID: 'integration-test-connection' },
  };
}

let container: HTMLDivElement;
let dispose: (() => void) | undefined;
const sendToExtension = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  flushSolid();
  writeStored(STORAGE_KEYS.quotaWarningDismissals, null);
  quotaWarningDismissals.reload();
  writeStored(STORAGE_KEYS.resetWarningDismissals, null);
  resetWarningDismissals.reload();
  writeStored(STORAGE_KEYS.v1MigrationWarningDismissal, null);
  v1MigrationDismissal.reload();
  writeStored(STORAGE_KEYS.codexLoginWarningDismissal, null);
  codexLoginWarningDismissal.reload();
  resetProviderConnectionState();
  container = document.createElement('div');
  document.body.append(container);
  sendToExtension.mockClear();
  Reflect.set(window, '__sendToExtension', sendToExtension);
  flushSolid();
});

afterEach(() => {
  dispose?.();
  flushSolid();
  dispose = undefined;
  container.remove();
  flushSolid();
  writeStored(STORAGE_KEYS.quotaWarningDismissals, null);
  vi.useRealTimers();
  writeStored(STORAGE_KEYS.resetWarningDismissals, null);
  Reflect.deleteProperty(window, '__sendToExtension');
  flushSolid();
});

function expiredCache(sessionId: string): PromptCacheWarningInput {
  return {
    sessionId,
    activity: {
      lastUsedAt: NOW - HOUR,
      inUse: false,
      ttlMs: 5 * 60_000,
      likelyMs: 5 * 60_000,
      description: 'Claude keeps the cache 5 min.',
    },
    contextTokens: 440_400,
    thresholdTokens: 300_000,
  };
}

function mount(
  initial: ProviderLimitStatus,
  modelID = 'gpt-6',
  initialCache?: PromptCacheWarningInput
) {
  const [limit, setLimit] = createSignal<ProviderLimitStatus | null>(initial);
  const [model, setModel] = createSignal(modelID);
  const [forceShow, setForceShow] = createSignal(false);
  const [resetWarningDays, setResetWarningDays] = createSignal<number>();
  const [promptCache, setPromptCache] = createSignal(initialCache);
  const [openCodeV1, setOpenCodeV1] = createSignal(false);
  const [varroVersion, setVarroVersion] = createSignal('0.38.9');
  const onRefresh = vi.fn();
  const mountBanner = () => {
    dispose = render(
      () => (
        <ProviderQuotaWarning
          limit={limit()}
          modelID={model()}
          modelName={model()}
          providerName={limit()?.providerID ?? ''}
          forceShow={forceShow()}
          resetWarningDays={resetWarningDays()}
          promptCache={promptCache()}
          openCodeV1={openCodeV1()}
          varroVersion={varroVersion()}
          onRefresh={onRefresh}
        />
      ),
      container
    );
  };
  mountBanner();
  return {
    setLimit,
    setModel,
    setForceShow,
    setResetWarningDays,
    setPromptCache,
    setOpenCodeV1,
    setVarroVersion,
    onRefresh,
    remount: () => {
      dispose?.();
      mountBanner();
    },
  };
}

function banner() {
  return container.querySelector('.chat-quota-warning');
}

function dismiss() {
  container.querySelector<HTMLButtonElement>('.chat-quota-warning-close')!.click();
  flushSolid();
}

describe('ProviderQuotaWarning', () => {
  it('renders the Codex sign-in notice in the quota warning area for token-sharing connections', () => {
    mount(tokenSharing());
    flushSolid();
    expect(banner()?.textContent).toContain('Sign in via Codex to see usage limits');
    expect(container.querySelectorAll('.chat-quota-warning')).toHaveLength(1);
  });

  const CACHE = 'Prompt cache likely expired';
  const CODEX = 'Sign in via Codex to see usage limits';
  const V2 = 'Update to OpenCode v2';

  /** The single visible notice; fails when notices stack instead of sharing the row. */
  function shown() {
    const rows = container.querySelectorAll('.chat-quota-warning');
    expect(rows).toHaveLength(1);
    return [CACHE, CODEX, V2].filter((text) => rows[0]!.textContent?.includes(text));
  }

  function nextNotice() {
    vi.advanceTimersByTime(14_999);
    flushSolid();
    const before = shown();
    vi.advanceTimersByTime(1);
    flushSolid();
    return { before, after: shown() };
  }

  function mountAllNotices() {
    const view = mount(tokenSharing(), 'gpt-6', expiredCache('ses_codex'));
    view.setOpenCodeV1(true);
    flushSolid();
    return view;
  }

  it('rotates the cache, Codex and v2 notices in one row, 15 seconds each', () => {
    mountAllNotices();
    expect(shown()).toEqual([CACHE]);
    expect(nextNotice()).toEqual({ before: [CACHE], after: [CODEX] });
    expect(nextNotice()).toEqual({ before: [CODEX], after: [V2] });
    expect(nextNotice()).toEqual({ before: [V2], after: [CACHE] });
  });

  it('keeps the Codex notice in place when it is the only one', () => {
    mount(tokenSharing());
    flushSolid();
    expect(nextNotice()).toEqual({ before: [CODEX], after: [CODEX] });
  });

  it('opens the Codex sign-in from the rotating row', () => {
    mountAllNotices();
    nextNotice();
    container.querySelector<HTMLButtonElement>('.chat-quota-warning-usage')!.click();
    flushSolid();
    expect(providerConnectionRequest()).toMatchObject({
      providerID: 'openai',
      methodID: 'chatgpt-browser',
    });
    expect(shown()).toEqual([CODEX]);
  });

  it('closes only the Codex notice and keeps rotating the others', () => {
    mountAllNotices();
    nextNotice();
    dismiss();
    expect(codexLoginWarningDismissal.read()).toEqual({
      connectionID: 'integration-test-connection',
      dismissed: true,
    });
    expect(shown()).toEqual([CACHE]);
    expect(nextNotice().after).toEqual([V2]);
    expect(nextNotice().after).toEqual([CACHE]);
  });

  it('keeps the Codex notice when the others are closed', () => {
    mountAllNotices();
    dismiss();
    expect(shown()).toEqual([CODEX]);
    expect(nextNotice().after).toEqual([V2]);
    dismiss();
    expect(shown()).toEqual([CODEX]);
    expect(codexLoginWarningDismissal.read()?.dismissed).toBe(false);
  });

  function withResets(expirations: (number | null)[], providerID = 'openai') {
    return {
      ...snapshot([quota('weekly', 80)], providerID),
      usageLimitResets: {
        availableCount: expirations.length,
        credits: expirations.map((expiresAt) => ({ title: 'Full reset', expiresAt })),
      },
    };
  }

  it('warns within five days, shows only the nearest expiration and removes expired resets', () => {
    const expiresAt = NOW + 5 * 24 * HOUR;
    const { setLimit } = mount(withResets([expiresAt + 1_000, null, NOW]));
    flushSolid();
    expect(banner()).toBeNull();
    vi.advanceTimersByTime(1_000);
    flushSolid();
    expect(banner()?.textContent).toContain('Reset expires in 5d');
    setLimit(withResets([expiresAt, expiresAt - HOUR, expiresAt, null, NOW]));
    flushSolid();
    expect(container.querySelectorAll('.chat-quota-warning-row')).toHaveLength(1);
    expect(banner()?.textContent).toContain('Reset expires in 4d 23h');
    vi.setSystemTime(expiresAt);
    flushSolid();
    vi.advanceTimersByTime(1_000);
    flushSolid();
    expect(banner()).toBeNull();
  });

  it('updates the reset expiration window from the debug setting', () => {
    const { setResetWarningDays } = mount(withResets([NOW + 10 * 24 * HOUR]));
    flushSolid();
    expect(banner()).toBeNull();
    setResetWarningDays(14);
    flushSolid();
    expect(banner()?.textContent).toContain('Reset expires in 10d');
    setResetWarningDays(5);
    flushSolid();
    expect(banner()).toBeNull();
  });

  it('turns reset warnings red at 24 hours and removes them at expiration', () => {
    const expiresAt = NOW + 24 * HOUR + 1_000;
    mount(withResets([expiresAt]));
    flushSolid();
    expect(banner()?.classList.contains('error')).toBe(false);
    vi.advanceTimersByTime(1_000);
    flushSolid();
    expect(banner()?.classList.contains('error')).toBe(true);
    vi.setSystemTime(expiresAt - 2_000);
    flushSolid();
    vi.advanceTimersByTime(1_000);
    flushSolid();
    expect(banner()?.classList.contains('error')).toBe(true);
    vi.advanceTimersByTime(1_000);
    flushSolid();
    expect(banner()).toBeNull();
  });

  it('persists reset snoozes per provider and expiration across polling and remounts', () => {
    const expiresAt = NOW + 4 * 24 * HOUR;
    const { setLimit, setModel, remount } = mount(withResets([expiresAt]));
    flushSolid();
    dismiss();
    resetWarningDismissals.reload();
    setLimit(withResets([expiresAt]));
    flushSolid();
    setModel('gpt-6-sol');
    flushSolid();
    remount();
    expect(banner()).toBeNull();
    setLimit(withResets([expiresAt], 'anthropic'));
    flushSolid();
    expect(banner()).not.toBeNull();
    setLimit(withResets([expiresAt, expiresAt + HOUR]));
    flushSolid();
    expect(container.querySelectorAll('.chat-quota-warning-row')).toHaveLength(1);
    expect(banner()?.textContent).toContain('Reset expires in 4d 1h');
    setLimit({ ...withResets([expiresAt]), windows: [quota('weekly', 8)] });
    flushSolid();
    expect(banner()?.textContent).toContain('weekly: 8% left');
    expect(banner()?.textContent).not.toContain('Reset expires');
  });

  it('reminds again at closer milestones after each close, including across remounts', () => {
    const expiresAt = NOW + 5 * 24 * HOUR;
    const { setLimit, remount } = mount(withResets([expiresAt]));
    flushSolid();
    dismiss();

    for (const hours of [72, 24, 6, 1]) {
      vi.setSystemTime(expiresAt - hours * HOUR - 2_000);
      flushSolid();
      vi.advanceTimersByTime(1_000);
      flushSolid();
      setLimit(withResets([expiresAt]));
      flushSolid();
      resetWarningDismissals.reload();
      remount();
      expect(banner()).toBeNull();

      vi.advanceTimersByTime(1_000);
      flushSolid();
      expect(banner()?.textContent).toContain('Reset expires in');
      expect(banner()?.classList.contains('error')).toBe(hours <= 24);
      dismiss();
      expect(banner()).toBeNull();
      vi.advanceTimersByTime(1_000);
      flushSolid();
      remount();
      expect(banner()).toBeNull();
    }

    vi.setSystemTime(expiresAt - 2_000);
    flushSolid();
    vi.advanceTimersByTime(1_000);
    flushSolid();
    expect(banner()).toBeNull();
    vi.advanceTimersByTime(1_000);
    flushSolid();
    expect(banner()).toBeNull();
  });

  it('reminds after reopening past a milestone and snoozes until the next one', () => {
    const expiresAt = NOW + 4 * 24 * HOUR;
    const { remount } = mount(withResets([expiresAt]));
    flushSolid();
    dismiss();
    vi.setSystemTime(expiresAt - 5 * HOUR);
    flushSolid();
    remount();
    expect(banner()?.textContent).toContain('Reset expires in 5h');
    dismiss();
    remount();
    expect(banner()).toBeNull();
    vi.setSystemTime(expiresAt - HOUR - 1_000);
    flushSolid();
    vi.advanceTimersByTime(1_000);
    flushSolid();
    expect(banner()?.textContent).toContain('Reset expires in 1h');
  });

  it('restores reminders at 24 hours for older permanent dismissals', () => {
    const expiresAt = NOW + 2 * 24 * HOUR;
    writeStored(STORAGE_KEYS.resetWarningDismissals, [{ providerID: 'openai', expiresAt }]);
    mount(withResets([expiresAt]));
    flushSolid();
    expect(banner()).toBeNull();
    vi.setSystemTime(expiresAt - 24 * HOUR - 1_000);
    flushSolid();
    vi.advanceTimersByTime(1_000);
    flushSolid();
    expect(banner()?.textContent).toContain('Reset expires in');
    dismiss();
    expect(banner()).toBeNull();
    vi.setSystemTime(expiresAt - 6 * HOUR - 1_000);
    flushSolid();
    vi.advanceTimersByTime(1_000);
    flushSolid();
    expect(banner()?.textContent).toContain('Reset expires in 6h');
  });

  it('rotates quota and reset warnings in one panel', () => {
    mount({
      ...withResets([NOW + 4 * 24 * HOUR]),
      windows: [quota('weekly', 0), quota('five_hour', 20)],
    });
    flushSolid();
    expect(container.querySelectorAll('.chat-quota-warning')).toHaveLength(1);
    expect(banner()?.textContent).toContain('weekly: 0% left');
    expect(banner()?.textContent).not.toContain('Reset expires');
    vi.advanceTimersByTime(5_000);
    flushSolid();
    expect(banner()?.textContent).toContain('weekly: 0% left');
    vi.advanceTimersByTime(10_000);
    flushSolid();
    expect(banner()?.textContent).toContain('five_hour: 20% left');
    expect(banner()?.textContent).not.toContain('weekly:');
    expect(banner()?.classList.contains('error')).toBe(false);
    vi.advanceTimersByTime(15_000);
    flushSolid();
    expect(banner()?.textContent).toContain('Reset expires in');
    expect(banner()?.textContent).not.toContain('five_hour:');
    expect(banner()?.classList.contains('error')).toBe(false);
    vi.advanceTimersByTime(15_000);
    flushSolid();
    expect(banner()?.textContent).toContain('weekly: 0% left');
    expect(banner()?.classList.contains('error')).toBe(true);
  });

  it('shows an expired prompt cache first, then rotates it with quota warnings', () => {
    const { remount } = mount(
      {
        ...snapshot([quota('weekly', 17)]),
        usageLimitResets: { availableCount: 1, credits: null },
      },
      'gpt-6',
      expiredCache('ses_rotate')
    );
    flushSolid();
    const resetsButton = () => container.querySelector('.chat-quota-warning-usage');
    expect(container.querySelectorAll('.chat-quota-warning')).toHaveLength(1);
    expect(banner()?.textContent).toContain(
      'Prompt cache likely expired · next message re-sends 440.4K tokens uncached'
    );
    expect(banner()?.textContent).not.toContain('weekly:');
    expect(resetsButton()).toBeNull();
    vi.advanceTimersByTime(15_000);
    flushSolid();
    expect(banner()?.textContent).toContain('weekly: 17% left');
    expect(banner()?.textContent).not.toContain('Prompt cache');
    expect(resetsButton()).not.toBeNull();
    vi.advanceTimersByTime(15_000);
    flushSolid();
    expect(banner()?.textContent).toContain('Prompt cache likely expired');

    vi.advanceTimersByTime(15_000);
    flushSolid();
    remount();
    expect(banner()?.textContent).toContain('Prompt cache likely expired');
  });

  it('dismisses only the prompt cache warning from its phase', () => {
    mount(snapshot([quota('weekly', 17)]), 'gpt-6', expiredCache('ses_dismiss_phase'));
    flushSolid();
    const close = container.querySelector('.chat-quota-warning-close');
    expect(close?.getAttribute('aria-label')).toBe('Dismiss prompt cache warning');
    dismiss();
    expect(container.querySelectorAll('.chat-quota-warning')).toHaveLength(1);
    expect(banner()?.textContent).toContain('weekly: 17% left');
    expect(quotaWarningDismissals.read()).toEqual([]);
    vi.advanceTimersByTime(30_000);
    flushSolid();
    expect(banner()?.textContent).not.toContain('Prompt cache');
  });

  it('restarts the rotation with the cache warning for another session', () => {
    const { setPromptCache } = mount(
      snapshot([quota('weekly', 17), quota('five_hour', 20)]),
      'gpt-6',
      expiredCache('ses_first')
    );
    flushSolid();
    vi.advanceTimersByTime(15_000);
    flushSolid();
    expect(banner()?.textContent).toContain('weekly: 17% left');
    setPromptCache(expiredCache('ses_second'));
    flushSolid();
    expect(banner()?.textContent).toContain('Prompt cache likely expired');
    setPromptCache(undefined);
    flushSolid();
    expect(banner()?.textContent).toContain('weekly: 17% left');
  });

  it('recommends OpenCode v2 only while a v1 server is connected', () => {
    const { setOpenCodeV1 } = mount(snapshot([quota('weekly', 80)]));
    flushSolid();
    expect(banner()).toBeNull();
    setOpenCodeV1(true);
    flushSolid();
    expect(banner()?.textContent).toContain('Update to OpenCode v2 · you are using v1');
    expect(banner()?.classList.contains('error')).toBe(false);
    setOpenCodeV1(false);
    flushSolid();
    expect(banner()).toBeNull();
  });

  it('keeps the v2 recommendation after opening the migration guide', () => {
    const { setOpenCodeV1, remount } = mount(snapshot([quota('weekly', 80)]));
    setOpenCodeV1(true);
    flushSolid();
    container.querySelector<HTMLButtonElement>('.chat-quota-warning-usage')!.click();
    flushSolid();
    expect(sendToExtension.mock.calls).toEqual([
      [{ type: 'vscode/open-external', payload: { url: 'https://opencode.ai/docs/migrate-v1/' } }],
    ]);
    expect(banner()?.textContent).toContain('Update to OpenCode v2');
    remount();
    flushSolid();
    expect(banner()?.textContent).toContain('Update to OpenCode v2');
  });

  it('hides a closed v2 recommendation until the next minor release', () => {
    const { setOpenCodeV1, setVarroVersion, remount } = mount(snapshot([quota('weekly', 80)]));
    setOpenCodeV1(true);
    flushSolid();
    dismiss();
    expect(sendToExtension).not.toHaveBeenCalled();
    expect(banner()).toBeNull();
    setVarroVersion('0.38.10');
    flushSolid();
    remount();
    flushSolid();
    expect(banner()).toBeNull();
    setVarroVersion('0.39.0');
    flushSolid();
    expect(banner()?.textContent).toContain('Update to OpenCode v2');
    dismiss();
    setVarroVersion('1.39.0');
    flushSolid();
    expect(banner()?.textContent).toContain('Update to OpenCode v2');
  });

  it('rotates the v2 recommendation last and dismisses it separately from quotas', () => {
    const { setOpenCodeV1 } = mount({
      ...withResets([NOW + 12 * HOUR]),
      windows: [quota('weekly', 17)],
    });
    setOpenCodeV1(true);
    flushSolid();
    expect(banner()?.textContent).toContain('weekly: 17% left');
    vi.advanceTimersByTime(15_000);
    flushSolid();
    expect(banner()?.textContent).toContain('Reset expires in');
    vi.advanceTimersByTime(15_000);
    flushSolid();
    expect(banner()?.textContent).toContain('Update to OpenCode v2');
    expect(banner()?.textContent).not.toContain('available');
    expect(banner()?.classList.contains('error')).toBe(false);
    dismiss();
    expect(quotaWarningDismissals.read()).toEqual([]);
    expect(resetWarningDismissals.read()).toEqual([]);
    expect(banner()?.textContent).toContain('weekly: 17% left');
  });

  it('keeps the v2 recommendation after quota warnings are dismissed', () => {
    const { setOpenCodeV1 } = mount(snapshot([quota('weekly', 17)]));
    setOpenCodeV1(true);
    flushSolid();
    dismiss();
    expect(banner()?.textContent).toContain('Update to OpenCode v2');
  });

  it('pauses rotation while reset details are open', () => {
    const { setOpenCodeV1 } = mount(withResets([NOW + 4 * 24 * HOUR]));
    setOpenCodeV1(true);
    flushSolid();
    const button = container.querySelector<HTMLButtonElement>('.chat-quota-warning-usage')!;
    button.click();
    flushSolid();
    vi.advanceTimersByTime(30_000);
    flushSolid();
    expect(container.querySelector('.provider-limit-popup')).not.toBeNull();
    button.click();
    flushSolid();
    vi.advanceTimersByTime(15_000);
    flushSolid();
    expect(banner()?.textContent).toContain('Update to OpenCode v2');
  });

  it('syncs the v2 recommendation dismissal from another window', () => {
    const { setOpenCodeV1 } = mount(snapshot([quota('weekly', 80)]));
    setOpenCodeV1(true);
    flushSolid();
    writeStored(STORAGE_KEYS.v1MigrationWarningDismissal, '0.38');
    window.dispatchEvent(
      new StorageEvent('storage', { key: STORAGE_KEYS.v1MigrationWarningDismissal })
    );
    flushSolid();
    expect(banner()).toBeNull();
  });

  it.each([
    { phase: 'quota', elapsed: 0, text: 'weekly: 0% left' },
    { phase: 'second quota', elapsed: 15_000, text: 'five_hour: 20% left' },
    { phase: 'reset expiration', elapsed: 30_000, text: 'Reset expires in' },
  ])('dismisses both warnings from the $phase phase without rotating back', ({ elapsed, text }) => {
    const expiresAt = NOW + 4 * 24 * HOUR;
    const limit = {
      ...withResets([expiresAt, expiresAt + HOUR]),
      windows: [quota('weekly', 0), quota('five_hour', 20)],
    };
    const { setLimit, remount } = mount(limit);
    flushSolid();
    vi.advanceTimersByTime(elapsed);
    flushSolid();
    expect(banner()?.textContent).toContain(text);
    dismiss();
    expect(banner()).toBeNull();
    expect(quotaWarningDismissals.read().map((entry) => entry.windowID)).toEqual([
      'weekly',
      'five_hour',
    ]);
    expect(resetWarningDismissals.read().map((entry) => entry.expiresAt)).toEqual([
      expiresAt,
      expiresAt + HOUR,
    ]);
    vi.advanceTimersByTime(30_000);
    flushSolid();
    expect(banner()).toBeNull();
    quotaWarningDismissals.reload();
    resetWarningDismissals.reload();
    setLimit({ ...limit, checkedAt: Date.now() });
    flushSolid();
    remount();
    expect(banner()).toBeNull();
    vi.advanceTimersByTime(15_000);
    flushSolid();
    expect(banner()).toBeNull();
    setLimit(withResets([NOW + HOUR]));
    flushSolid();
    expect(banner()?.textContent).toContain('Reset expires in');
  });

  it('syncs reset dismissals through storage and keeps debug closes temporary', () => {
    const expiresAt = NOW + HOUR;
    const { setForceShow } = mount(withResets([expiresAt]));
    flushSolid();
    setForceShow(true);
    flushSolid();
    dismiss();
    expect(resetWarningDismissals.read()).toEqual([]);
    setForceShow(false);
    flushSolid();
    expect(banner()).not.toBeNull();
    resetWarningDismissals.dismiss('openai', [expiresAt], NOW);
    flushSolid();
    expect(banner()).toBeNull();
    writeStored(STORAGE_KEYS.resetWarningDismissals, [
      null,
      { providerID: 'openai', expiresAt: 'bad' },
    ]);
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEYS.resetWarningDismissals }));
    flushSolid();
    expect(banner()).not.toBeNull();
  });

  it('previews healthy quotas and saved dismissals without persisting debug closes', () => {
    const windows = [quota('weekly', 80), quota('five_hour', 100)];
    quotaWarningDismissals.dismiss('openai', windows, NOW);
    const saved = quotaWarningDismissals.read();
    const { setForceShow } = mount(snapshot(windows));
    flushSolid();
    expect(banner()).toBeNull();

    setForceShow(true);
    flushSolid();
    expect(banner()?.textContent).toContain('weekly: 80% left');
    expect(banner()?.textContent).not.toContain('five_hour:');
    vi.advanceTimersByTime(15_000);
    flushSolid();
    expect(banner()?.textContent).toContain('five_hour: 100% left');
    dismiss();
    expect(banner()).toBeNull();
    expect(quotaWarningDismissals.read()).toEqual(saved);

    setForceShow(false);
    flushSolid();
    setForceShow(true);
    flushSolid();
    expect(banner()).not.toBeNull();
    setForceShow(false);
    flushSolid();
    expect(banner()).toBeNull();
  });

  it.each([
    { windows: [quota('weekly', 8)], labels: ['weekly: 8% left'], critical: true },
    {
      windows: [quota('five_hour', 90), quota('weekly', 8)],
      labels: ['weekly: 8% left'],
      critical: true,
    },
    {
      windows: [quota('five_hour', 8), quota('weekly', 90)],
      labels: ['five_hour: 8% left'],
      critical: true,
    },
    {
      windows: [quota('five_hour', 8), quota('weekly', 15)],
      labels: ['five_hour: 8% left', 'weekly: 15% left'],
      critical: true,
    },
    {
      windows: [quota('five_hour', 0), quota('weekly', 0)],
      labels: ['five_hour: 0% left', 'weekly: 0% left'],
      critical: true,
    },
    { windows: [quota('monthly', 12)], labels: ['monthly: 12% left'], critical: false },
    { windows: [quota('weekly', 25)], labels: ['weekly: 25% left'], critical: false },
    { windows: [quota('weekly', 10)], labels: ['weekly: 10% left'], critical: true },
    { windows: [quota('weekly', 25.01), quota('five_hour', 100)], labels: [], critical: false },
  ])('selects low windows and severity for $windows', ({ windows, labels, critical }) => {
    mount(snapshot(windows));
    flushSolid();
    expect(banner()?.classList.contains('error') ?? false).toBe(critical);
    expect(banner() !== null).toBe(labels.length > 0);
    for (const label of labels) {
      const rows = container.querySelectorAll('.chat-quota-warning-row > span:first-child');
      expect(rows).toHaveLength(1);
      expect(rows[0]?.textContent).toBe(label);
      vi.advanceTimersByTime(15_000);
      flushSolid();
    }
  });

  it('rotates one row starting with the most depleted quota even after polling', () => {
    const windows = [
      { ...quota('five_hour', 22, NOW + 31 * 60_000), label: '5-Hour Limit' },
      { ...quota('weekly', 16, NOW + 281 * 60_000), label: 'Weekly All-Model' },
    ];
    const { setLimit } = mount(snapshot(windows));
    flushSolid();
    const rows = () =>
      Array.from(container.querySelectorAll('.chat-quota-warning-row'), (row) => row.textContent);
    expect(rows()).toEqual(['Weekly All-Model: 16% left · resets in 4h 41m']);
    vi.advanceTimersByTime(10_000);
    setLimit(snapshot(windows.map((window) => ({ ...window }))));
    flushSolid();
    expect(rows()).toEqual(['Weekly All-Model: 16% left · resets in 4h 41m']);
    vi.advanceTimersByTime(5_000);
    flushSolid();
    expect(rows()).toEqual(['5-Hour Limit: 22% left · resets in 31m']);
    vi.advanceTimersByTime(15_000);
    flushSolid();
    expect(rows()).toEqual(['Weekly All-Model: 16% left · resets in 4h 41m']);
  });

  it('uses reported percentages with missing bounds and does not guess unknown usage', () => {
    mount(
      snapshot([
        { ...quota('weekly', 10), limit: null, percent: 94 },
        { ...quota('unknown', 1), limit: null },
      ])
    );
    flushSolid();
    expect(banner()?.textContent).toContain('weekly: 6% left');
    expect(banner()?.textContent).not.toContain('unknown');
  });

  it('filters unrelated operation and model quotas while preserving account and extra-usage limits', () => {
    const limit = snapshot(
      [
        quota('seven_day', 12),
        quota('seven_day_sonnet', 2),
        quota('seven_day_opus', 3),
        quota('extra_usage', 4),
        quota('code_review', 0),
        quota('mcp', 0),
        quota('seven_day_cowork', 0),
        quota('spark_five_hour', 0),
      ],
      'anthropic'
    );
    const { setModel } = mount(limit, 'claude-opus-4-6');
    flushSolid();
    for (const label of [
      'seven_day_opus: 3% left',
      'extra_usage: 4% left',
      'seven_day: 12% left',
    ]) {
      expect(container.querySelector('.chat-quota-warning-row > span')?.textContent).toBe(label);
      vi.advanceTimersByTime(15_000);
      flushSolid();
    }
    setModel('claude-sonnet-4-6');
    flushSolid();
    expect(banner()?.textContent).toContain('seven_day_sonnet: 2% left');
    expect(banner()?.textContent).not.toContain('seven_day_opus');
  });

  it('warns about the weekly Fable limit only for Fable models', () => {
    const windows = [quota('five_hour', 50), quota('seven_day_fable', 3)];
    expect(
      getLowQuotaWindows(snapshot(windows), 'claude-fable-5-2', 'Fable 5.2').map(
        (window) => window.id
      )
    ).toEqual(['seven_day_fable']);
    expect(getLowQuotaWindows(snapshot(windows), 'claude-opus-5-5', 'Opus 5.5')).toEqual([]);
  });

  it('uses Spark windows only for Spark models', () => {
    const windows = [quota('five_hour', 2), quota('spark_seven_day', 8)];
    expect(
      getLowQuotaWindows(snapshot(windows), 'gpt-5.3-codex-spark', 'Codex Spark').map(
        (window) => window.id
      )
    ).toEqual(['spark_seven_day']);
  });

  it('keeps provider dismissals through polling, model switches and remounts without hiding a newly low window', () => {
    const weekly = quota('weekly', 8, NOW + 76 * HOUR);
    const { setLimit, setModel, remount } = mount(snapshot([quota('five_hour', 90), weekly]));
    flushSolid();
    dismiss();
    expect(banner()).toBeNull();
    setLimit(snapshot([quota('five_hour', 90), { ...weekly, remaining: 1 }]));
    flushSolid();
    setModel('gpt-6-sol');
    flushSolid();
    remount();
    expect(banner()).toBeNull();
    setLimit(snapshot([weekly], 'anthropic'));
    flushSolid();
    expect(banner()?.textContent).toContain('weekly');
    setLimit(snapshot([quota('five_hour', 8), weekly]));
    flushSolid();
    expect(banner()?.textContent).toContain('five_hour');
    expect(banner()?.textContent).not.toContain('weekly');
  });

  it('restores a dismissed yellow warning at the red threshold, then keeps red dismissed until renewal', () => {
    const weekly = quota('weekly', 20, NOW + 76 * HOUR);
    const { setLimit, remount } = mount(snapshot([weekly]));
    flushSolid();
    expect(banner()?.classList.contains('error')).toBe(false);
    expect(container.querySelector('.chat-quota-warning-close')?.getAttribute('title')).toContain(
      'until quota becomes critical'
    );
    dismiss();
    remount();
    expect(banner()).toBeNull();
    setLimit(snapshot([{ ...weekly, remaining: 10.01 }]));
    flushSolid();
    expect(banner()).toBeNull();
    setLimit(snapshot([{ ...weekly, remaining: 10 }]));
    flushSolid();
    expect(banner()?.classList.contains('error')).toBe(true);
    expect(banner()?.textContent).toContain('weekly: 10% left');
    expect(container.querySelector('.chat-quota-warning-close')?.getAttribute('title')).toContain(
      'until quota resets'
    );
    dismiss();
    remount();
    expect(banner()).toBeNull();
    setLimit(snapshot([{ ...weekly, remaining: 0 }]));
    flushSolid();
    expect(banner()).toBeNull();
    setLimit(snapshot([{ ...weekly, remaining: 20 }]));
    flushSolid();
    expect(banner()).toBeNull();
    setLimit(snapshot([{ ...weekly, resetAt: NOW + 168 * HOUR }]));
    flushSolid();
    expect(banner()?.textContent).toContain('weekly: 20% left');
  });

  it('tracks severity per window when dismissing a mix of yellow and red quotas', () => {
    const fiveHour = quota('five_hour', 8);
    const weekly = quota('weekly', 20, NOW + 76 * HOUR);
    const { setLimit, remount } = mount(snapshot([fiveHour, weekly]));
    flushSolid();
    dismiss();
    remount();
    expect(banner()).toBeNull();
    setLimit(
      snapshot([
        { ...fiveHour, remaining: 0 },
        { ...weekly, remaining: 10 },
      ])
    );
    flushSolid();
    expect(banner()?.textContent).toContain('weekly: 10% left');
    expect(banner()?.textContent).not.toContain('five_hour');
    dismiss();
    remount();
    expect(banner()).toBeNull();
  });

  it('allows critical warnings after dismissals saved without severity', () => {
    writeStored(STORAGE_KEYS.quotaWarningDismissals, [
      { providerID: 'openai', windowID: 'weekly', resetAt: NOW + HOUR, expiresAt: NOW + HOUR },
    ]);
    quotaWarningDismissals.reload();
    const { setLimit, remount } = mount(snapshot([quota('weekly', 20)]));
    flushSolid();
    expect(banner()).toBeNull();
    setLimit(snapshot([quota('weekly', 10)]));
    flushSolid();
    expect(banner()?.classList.contains('error')).toBe(true);
    dismiss();
    remount();
    expect(banner()).toBeNull();
  });

  it('dismisses multiple windows until their individual resets and waits for fresh quota data', () => {
    const fiveHour = quota('five_hour', 8, NOW + 2_000);
    const weekly = quota('weekly', 15, NOW + 76 * HOUR);
    const { setLimit, onRefresh } = mount(snapshot([fiveHour, weekly]));
    flushSolid();
    dismiss();
    vi.advanceTimersByTime(2_000);
    flushSolid();
    expect(banner()).toBeNull();
    expect(onRefresh).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(10_000);
    flushSolid();
    setLimit(snapshot([fiveHour, weekly]));
    flushSolid();
    expect(banner()).toBeNull();
    expect(onRefresh).toHaveBeenCalledOnce();
    setLimit(snapshot([quota('five_hour', 100, Date.now() + HOUR), weekly]));
    flushSolid();
    expect(banner()).toBeNull();
    setLimit(snapshot([quota('five_hour', 20, Date.now() + HOUR), weekly]));
    flushSolid();
    expect(banner()?.textContent).toContain('five_hour: 20% left');
    expect(banner()?.textContent).not.toContain('weekly');
  });

  it('recognizes an early provider reset as a new quota cycle', () => {
    const { setLimit } = mount(snapshot([quota('weekly', 8, NOW + 76 * HOUR)]));
    flushSolid();
    dismiss();
    setLimit(snapshot([quota('weekly', 100, NOW + 168 * HOUR)]));
    flushSolid();
    expect(banner()).toBeNull();
    setLimit(snapshot([quota('weekly', 8, NOW + 168 * HOUR)]));
    flushSolid();
    expect(banner()).not.toBeNull();
  });

  it('uses a one-hour fallback when reset time is unknown without extending it on reload', () => {
    const { remount } = mount(snapshot([quota('weekly', 8, null)]));
    flushSolid();
    expect(banner()?.textContent).not.toContain('resets');
    dismiss();
    vi.advanceTimersByTime(HOUR - 1_000);
    flushSolid();
    remount();
    expect(banner()).toBeNull();
    vi.advanceTimersByTime(1_000);
    flushSolid();
    expect(banner()).not.toBeNull();
  });

  it('ignores corrupt persisted dismissal data', () => {
    writeStored(STORAGE_KEYS.quotaWarningDismissals, [
      { providerID: 'openai', windowID: 'weekly', resetAt: NOW + HOUR, expiresAt: 'forever' },
      null,
    ]);
    quotaWarningDismissals.reload();
    mount(snapshot([quota('weekly', 8)]));
    flushSolid();
    expect(banner()).not.toBeNull();
  });

  it('shares dismissal changes with another mounted composer and storage events', () => {
    mount(snapshot([quota('weekly', 8)]));
    flushSolid();
    quotaWarningDismissals.dismiss('openai', [quota('weekly', 8)], NOW);
    flushSolid();
    expect(banner()).toBeNull();
    writeStored(STORAGE_KEYS.quotaWarningDismissals, []);
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEYS.quotaWarningDismissals }));
    flushSolid();
    expect(banner()).not.toBeNull();
  });

  it.each([
    ['openai', 'https://chatgpt.com/settings/usage?tab=overview'],
    ['anthropic', 'https://claude.ai/settings/usage'],
    ['claude-agent', 'https://claude.ai/settings/usage'],
  ])('opens reset details before linking to %s usage', (providerID, url) => {
    const expiresAt = NOW + HOUR;
    mount({
      ...snapshot([quota('extra_usage', 4), quota('five_hour', 90)], providerID),
      usageLimitResets: {
        availableCount: 2,
        credits: [{ title: 'Full reset', expiresAt }],
      },
    });
    flushSolid();
    const button = container.querySelector<HTMLButtonElement>('.chat-quota-warning-usage')!;
    button.click();
    flushSolid();
    expect(sendToExtension).not.toHaveBeenCalled();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    const popup = container.querySelector('.provider-limit-popup')!;
    expect(popup.querySelector('.provider-limit-reset-rows')?.textContent).toContain(
      `Expires ${new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' }).format(expiresAt)}`
    );
    expect(popup.textContent).toContain('Expiration details unavailable for 1 reset.');
    expect(popup.querySelector('.provider-limit-popup-rows')).toBeNull();
    const link = popup.querySelector<HTMLAnchorElement>('.provider-limit-reset-link')!;
    expect(link.href).toBe(url);
    link.click();
    flushSolid();
    expect(sendToExtension).toHaveBeenCalledWith({
      type: 'vscode/open-external',
      payload: { url },
    });
    expect(sendToExtension).toHaveBeenCalledTimes(1);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSolid();
    expect(container.querySelector('.provider-limit-popup')).toBeNull();
    expect(document.activeElement).toBe(button);
    button.click();
    flushSolid();
    expect(container.querySelector('.provider-limit-popup')).not.toBeNull();
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    flushSolid();
    expect(container.querySelector('.provider-limit-popup')).toBeNull();
    button.click();
    flushSolid();
    button.click();
    flushSolid();
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('.provider-limit-popup')).toBeNull();
  });

  it('updates available resets and hides missing or zero counts', () => {
    const { setLimit } = mount(snapshot([quota('weekly', 8)]));
    flushSolid();
    expect(container.querySelector('.chat-quota-warning-usage')).toBeNull();
    for (const count of [1, 3, 0]) {
      setLimit({
        ...snapshot([quota('weekly', 8)]),
        usageLimitResets: { availableCount: count, credits: null },
      });
      flushSolid();
      const link = container.querySelector('.chat-quota-warning-usage');
      if (count === 0) expect(link).toBeNull();
      else {
        const label = `${count} ${count === 1 ? 'reset' : 'resets'} available`;
        expect(link?.getAttribute('aria-label')).toBe(label);
        expect(link?.textContent).toBe(`${label} res.`);
      }
    }
    setLimit({
      ...snapshot([quota('weekly', 8)], 'custom-provider'),
      usageLimitResets: { availableCount: 2, credits: null },
    });
    flushSolid();
    expect(banner()?.textContent).toContain('2 resets available');
    container.querySelector<HTMLButtonElement>('.chat-quota-warning-usage')!.click();
    flushSolid();
    expect(container.querySelector('.provider-limit-popup')?.textContent).toContain(
      'Expiration details unavailable for 2 resets.'
    );
    expect(container.querySelector('.provider-limit-reset-link')).toBeNull();
    expect(banner()?.textContent).not.toContain('View usage');
  });

  it('removes warnings when quota recovers or becomes unavailable', () => {
    const { setLimit } = mount(snapshot([quota('weekly', 8)]));
    flushSolid();
    setLimit(snapshot([quota('weekly', 80)]));
    flushSolid();
    expect(banner()).toBeNull();
    setLimit(snapshot([quota('weekly', 8)]));
    flushSolid();
    expect(banner()).not.toBeNull();
    setLimit({
      providerID: 'openai',
      status: 'error',
      source: 'provider',
      checkedAt: NOW,
      note: 'Unavailable',
    });
    flushSolid();
    expect(banner()).toBeNull();
  });
});
