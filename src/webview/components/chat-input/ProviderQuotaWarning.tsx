import { ariaBoolean } from '../../lib/aria';
import {
  createEffect,
  createMemo,
  createSignal,
  Match,
  onSettled,
  Show,
  Switch,
  untrack,
} from 'solid-js';
import { OPENCODE_V1_MIGRATION_DOCS_URL } from '../../../shared/opencode-install';
import type { ProviderLimitStatus, ProviderLimitWindow } from '../../../shared/protocol';
import { DEFAULT_RESET_WARNING_DAYS } from '../../../shared/provider-limit-config';
import { postMessage } from '../../lib/bridge';
import { useSecondClock } from '../../lib/clock';
import { codexLoginWarningDismissal } from '../../lib/codex-login-warning';
import {
  formatProviderLimitWindowValue,
  getProviderLimitTone,
  getProviderLimitWindowRemainingPercent,
} from '../../lib/format';
import { requestProviderConnection } from '../../lib/provider-connection-state';
import { STORAGE_KEYS } from '../../lib/state-storage';
import { formatTokenCount } from '../../lib/message-metrics';
import { formatDuration } from '../../lib/time-format';
import { xmarkIcon } from '../../lib/ui-icons';
import { UiIcon } from '../UiIcon';
import { createCodexLoginWarning } from './codex-login-warning';
import { ProviderLimitPopup } from './ProviderLimitPopup';
import { createPromptCacheWarning, type PromptCacheWarningInput } from './prompt-cache-warning';
import {
  getLowQuotaWindows,
  isQuotaWarningDismissed,
  quotaWarningDismissals,
  resetWarningDismissals,
} from './provider-quota-warning';
import { v1MigrationDismissal } from './v1-migration-warning';

const WARNING_ROTATION_MS = 15_000;

/**
 * Composer warnings in one row that rotates between an expired prompt cache, a Codex sign-in
 * notice, low quota windows, an expiring usage reset and a recommendation to leave OpenCode v1. The
 * cache warning comes first because it concerns the next message; the v2 recommendation is the least
 * urgent and comes last.
 */
export function ProviderQuotaWarning(props: {
  limit: ProviderLimitStatus | null;
  modelID: string | null;
  modelName: string;
  providerName: string;
  forceShow?: boolean;
  hideExhaustedWindows?: boolean;
  resetWarningDays?: number;
  promptCache?: PromptCacheWarningInput;
  openCodeV1?: boolean;
  varroVersion?: string;
  onRefresh: () => void;
}) {
  const promptCache = createPromptCacheWarning(() => props.promptCache);
  const contextTokens = () => props.promptCache?.contextTokens ?? 0;
  const cacheCount = createMemo(() => Number(promptCache.key() !== null));
  const codexLogin = createCodexLoginWarning(() => props.limit);
  /** Position of the first quota window, after the cache and Codex notices. */
  const quotaIndex = createMemo(() => cacheCount() + Number(codexLogin.visible()));
  const lowWindows = createMemo(() =>
    getLowQuotaWindows(props.limit, props.modelID, props.modelName, props.forceShow)
  );
  const [debugDismissed, setDebugDismissed] = createSignal(false);
  createEffect(
    () => props.forceShow,
    () => {
      setDebugDismissed(false);
    }
  );
  const resetCredits = createMemo(() => {
    const limit = props.limit;
    return limit?.status === 'available' && (limit.usageLimitResets?.availableCount ?? 0) > 0
      ? (limit.usageLimitResets?.credits ?? [])
      : [];
  });
  const now = useSecondClock(() => lowWindows().length > 0 || resetCredits().length > 0);
  const resetDismissals = createMemo(() => resetWarningDismissals.read());
  const expiringResets = createMemo(() => {
    const groups = new Map<number, number>();
    for (const credit of resetCredits()) {
      const expiresAt = credit.expiresAt;
      if (
        expiresAt === null ||
        expiresAt <= now() ||
        expiresAt - now() >
          (props.resetWarningDays ?? DEFAULT_RESET_WARNING_DAYS) * 24 * 60 * 60_000 ||
        (props.forceShow
          ? debugDismissed()
          : resetDismissals().some(
              (entry) =>
                entry.providerID === props.limit?.providerID &&
                entry.expiresAt === expiresAt &&
                entry.remindAt > now()
            ))
      )
        continue;
      groups.set(expiresAt, (groups.get(expiresAt) ?? 0) + 1);
    }
    return [...groups].toSorted(([left], [right]) => left - right);
  });
  const dismissals = createMemo(() => quotaWarningDismissals.read());
  const visibleWindows = createMemo(() =>
    lowWindows().filter(
      (window) =>
        !(props.hideExhaustedWindows && window.remaining <= 0) &&
        (window.resetAt === null || window.resetAt > now()) &&
        (props.forceShow
          ? !debugDismissed()
          : !isQuotaWarningDismissed(dismissals(), props.limit!.providerID, window, now()))
    )
  );
  const resetExpiration = createMemo(() => expiringResets()[0]?.[0]);
  const varroVersion = () => props.varroVersion ?? '';
  const showMigration = createMemo(
    () => props.openCodeV1 === true && !v1MigrationDismissal.isDismissed(varroVersion())
  );
  const migrationIndex = createMemo(
    () => quotaIndex() + visibleWindows().length + Number(resetExpiration() !== undefined)
  );
  const warningCount = createMemo(() => migrationIndex() + Number(showMigration()));
  const availableResets = createMemo(() => {
    const limit = props.limit;
    return limit?.status === 'available' ? (limit.usageLimitResets?.availableCount ?? 0) : 0;
  });
  const resetNoun = () => (availableResets() === 1 ? 'reset' : 'resets');
  const resetLabel = () => `${availableResets()} ${resetNoun()} available`;
  const [warningIndex, setWarningIndex] = createSignal(0);
  // Restart from the first warning when the set changes or another session's cache expires.
  createEffect(
    () => ({ count: warningCount(), cacheKey: promptCache.key() }),
    ({ count }) => {
      setWarningIndex(0);
      if (count < 2) return;
      const timer = window.setInterval(() => {
        // Rotating to a warning without reset details would close the popup while it is being read.
        if (!showResetPopup()) setWarningIndex((index) => (index + 1) % count);
      }, WARNING_ROTATION_MS);
      return () => window.clearInterval(timer);
    }
  );
  const activeIsCache = createMemo(() => warningIndex() < cacheCount());
  const activeIsCodex = createMemo(() => codexLogin.visible() && warningIndex() === cacheCount());
  const activeIsMigration = createMemo(() => showMigration() && warningIndex() >= migrationIndex());
  const showResets = createMemo(
    () => availableResets() > 0 && !activeIsCache() && !activeIsMigration()
  );
  const [showResetPopup, setShowResetPopup] = createSignal(false);
  let resetPopupAnchor: HTMLDivElement | undefined;
  let resetPopupButton: HTMLButtonElement | undefined;
  createEffect(
    () => !showResets() || warningCount() === 0,
    (empty) => {
      if (empty) setShowResetPopup(false);
    }
  );
  createEffect(showResetPopup, (shown) => {
    if (!shown) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && resetPopupAnchor?.contains(event.target)) return;
      setShowResetPopup(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setShowResetPopup(false);
      resetPopupButton?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  });
  const isCritical = createMemo(() =>
    visibleWindows().some((window) => getProviderLimitTone(props.limit, window) === 'error')
  );
  const activeQuota = createMemo(() => visibleWindows()[warningIndex() - quotaIndex()]);
  const activeQuotaLabel = createMemo(() => {
    const quota = activeQuota();
    return quota ? formatQuotaWarning(quota) : '';
  });
  const activeCountdown = createMemo(() => {
    const quota = activeQuota();
    const end = quota ? quota.resetAt : resetExpiration();
    return end == null ? '' : formatQuotaReset(end, now());
  });
  const activeTitle = () => {
    if (activeIsCache()) {
      const activity = props.promptCache?.activity;
      return `No request has used the prompt cache for over ${formatDuration(activity?.likelyMs)}, so the provider has likely dropped it. The next message re-sends the whole context at the uncached rate. This is an estimate: ${activity?.description ?? ''}`;
    }
    // The sign-in link has its own title.
    if (activeIsCodex()) return undefined;
    if (activeIsMigration())
      return 'OpenCode v1 is connected. Updating to OpenCode v2 is recommended.';
    if (!activeQuota()) return `Reset expires in ${activeCountdown()}`;
    return activeCountdown()
      ? `${activeQuotaLabel()} · resets in ${activeCountdown()}`
      : activeQuotaLabel();
  };
  const activeIsCritical = createMemo(() => {
    if (activeIsCache() || activeIsCodex() || activeIsMigration()) return false;
    const quota = activeQuota();
    return quota
      ? getProviderLimitTone(props.limit, quota) === 'error'
      : (resetExpiration() ?? Infinity) - now() <= 24 * 60 * 60_000;
  });
  const refreshedResets = new Set<string>();

  createEffect(
    () => {
      const limit = props.limit;
      if (!limit) return;
      // An expired snapshot must not reappear as a fresh warning at the reset boundary.
      // Request once per window cycle; normal provider polling handles retries/reporting delays.
      const expired = lowWindows().filter(
        (window) => window.resetAt !== null && window.resetAt <= now()
      );
      return expired.map((window) =>
        JSON.stringify([limit.providerID, props.modelID, window.id, window.resetAt])
      );
    },
    (keys) => {
      if (!keys) return;
      let refresh = false;
      for (const key of keys) {
        if (refreshedResets.has(key)) continue;
        refreshedResets.add(key);
        refresh = true;
      }
      if (refresh) untrack(props.onRefresh);
    }
  );

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === STORAGE_KEYS.quotaWarningDismissals)
        quotaWarningDismissals.reload();
      if (event.key === null || event.key === STORAGE_KEYS.resetWarningDismissals)
        resetWarningDismissals.reload();
      if (event.key === null || event.key === STORAGE_KEYS.v1MigrationWarningDismissal)
        v1MigrationDismissal.reload();
      if (event.key === null || event.key === STORAGE_KEYS.codexLoginWarningDismissal)
        codexLoginWarningDismissal.reload();
    };
    window.addEventListener('storage', onStorage);
    cleanups.push(() => {
      window.removeEventListener('storage', onStorage);
    });

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  return (
    <Show when={warningCount() > 0}>
      <div
        class={[
          'chat-quota-warning chat-provider-quota-warning',
          { error: activeIsCritical(), 'chat-codex-login-warning': activeIsCodex() },
        ]}
      >
        <div class="chat-quota-warning-copy" role="status" aria-live="polite">
          <div class="chat-quota-warning-row" title={activeTitle()}>
            <Switch
              fallback={
                <span>
                  Reset expires in <span class="chat-quota-warning-reset">{activeCountdown()}</span>
                </span>
              }
            >
              <Match when={activeIsCache()}>
                <span>Prompt cache likely expired</span>
                <span class="chat-quota-warning-reset">
                  {' '}
                  {'· '}
                  <span class="chat-quota-warning-usage-full">
                    next message re-sends {formatTokenCount(contextTokens())} tokens uncached
                  </span>
                  <span class="chat-quota-warning-usage-short">
                    re-sends {formatTokenCount(Math.round(contextTokens() / 1_000) * 1_000)}
                  </span>
                </span>
              </Match>
              <Match when={activeIsCodex()}>
                <button
                  type="button"
                  class="chat-quota-warning-usage"
                  title="Switch your OpenAI sign-in method through Codex browser authorization"
                  onClick={() => requestProviderConnection('openai', 'chatgpt-browser')}
                >
                  Sign in via Codex to see <span class="chat-codex-login-usage">usage </span>
                  limits
                </button>
              </Match>
              <Match when={activeIsMigration()}>
                <span>Update to OpenCode v2</span>
                <span class="chat-quota-warning-reset">
                  {' · '}
                  <span class="chat-quota-warning-usage-full">you are using v1</span>
                  <span class="chat-quota-warning-usage-short">now on v1</span>
                </span>
              </Match>
              <Match when={activeQuota()}>
                <span>{activeQuotaLabel()}</span>
                <Show when={activeCountdown()}>
                  <span class="chat-quota-warning-reset"> · resets in {activeCountdown()}</span>
                </Show>
              </Match>
            </Switch>
          </div>
        </div>
        <div class="chat-quota-warning-actions">
          <Show when={activeIsMigration()}>
            <button
              type="button"
              class="chat-quota-warning-usage"
              aria-label="Migration guide"
              title="Open the OpenCode v1 to v2 migration guide"
              onClick={() =>
                postMessage({
                  type: 'vscode/open-external',
                  payload: { url: OPENCODE_V1_MIGRATION_DOCS_URL },
                })
              }
            >
              <span class="chat-quota-warning-usage-full">Migration guide</span>
              <span class="chat-quota-warning-usage-short">Guide</span>
            </button>
          </Show>
          <Show when={showResets()}>
            <div ref={(el) => (resetPopupAnchor = el)} class="chat-quota-warning-resets">
              <button
                ref={(el) => (resetPopupButton = el)}
                type="button"
                class="chat-quota-warning-usage"
                aria-expanded={ariaBoolean(showResetPopup())}
                aria-label={resetLabel()}
                title={resetLabel()}
                onClick={() => setShowResetPopup((visible) => !visible)}
              >
                {availableResets()}
                <span class="chat-quota-warning-usage-full">{` ${resetNoun()} available`}</span>
                <span class="chat-quota-warning-usage-short">{' res.'}</span>
              </button>
              <Show when={showResetPopup()}>
                <ProviderLimitPopup
                  limit={props.limit}
                  providerName={props.providerName}
                  resetsOnly
                  onClose={() => setShowResetPopup(false)}
                />
              </Show>
            </div>
          </Show>
          <button
            type="button"
            class="chat-quota-warning-close"
            aria-label={
              activeIsCache()
                ? 'Dismiss prompt cache warning'
                : activeIsCodex()
                  ? 'Dismiss Codex sign-in notice'
                  : activeIsMigration()
                    ? 'Dismiss OpenCode v2 recommendation'
                    : `Dismiss ${props.providerName} quota warning`
            }
            title={
              activeIsCache()
                ? 'Dismiss until the cache is used again'
                : activeIsCodex()
                  ? 'Dismiss until you reauthenticate or change accounts'
                  : activeIsMigration()
                    ? 'Dismiss until the next major or minor Varro release'
                    : props.forceShow
                      ? 'Dismiss debug preview'
                      : expiringResets().length > 0
                        ? 'Snooze reset reminders until the next milestone and dismiss current quota warnings'
                        : isCritical()
                          ? 'Dismiss until quota resets (1 hour if unknown)'
                          : 'Dismiss until quota becomes critical or resets (1 hour if reset unknown)'
            }
            onClick={() => {
              if (activeIsCache()) promptCache.dismiss();
              else if (activeIsCodex()) codexLogin.dismiss();
              else if (activeIsMigration()) v1MigrationDismissal.dismiss(varroVersion());
              else if (props.forceShow) setDebugDismissed(true);
              else {
                const providerID = props.limit!.providerID;
                const windows = visibleWindows();
                const expirations = expiringResets().map(([expiresAt]) => expiresAt);
                const dismissedAt = Date.now();
                (() => {
                  quotaWarningDismissals.dismiss(providerID, windows, dismissedAt);
                  resetWarningDismissals.dismiss(providerID, expirations, dismissedAt);
                })();
              }
            }}
          >
            <UiIcon source={xmarkIcon} width="12" height="12" />
          </button>
        </div>
      </div>
    </Show>
  );
}

function formatQuotaWarning(window: ProviderLimitWindow): string {
  const remaining = window.remaining <= 0 ? 0 : getProviderLimitWindowRemainingPercent(window);
  if (remaining === null)
    return `${window.label}: ${formatProviderLimitWindowValue(window, window.remaining)} left`;
  return `${window.label}: ${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(remaining)}% left`;
}

function formatQuotaReset(resetAt: number, now: number): string {
  return formatDuration(Math.max(60_000, Math.round((resetAt - now) / 60_000) * 60_000));
}
