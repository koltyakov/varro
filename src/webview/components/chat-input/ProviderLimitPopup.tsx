import { ariaBoolean } from '../../lib/aria';
import { createSignal, For, onSettled, Show } from 'solid-js';
import type { ProviderLimitStatus, ProviderLimitWindow } from '../../../shared/protocol';
import {
  alignPopupToBoundary,
  clampPopupToViewport,
  observePopupViewport,
} from '../../lib/popup-position';
import {
  formatProviderLimitWindowReset,
  formatProviderLimitWindowValue,
  formatProviderLimitRetry,
  getOrderedProviderLimitWindows,
  getProviderLimitWindowRemainingPercent,
  getProviderLimitWindowUsedPercent,
} from '../../lib/format';
import { postMessage } from '../../lib/bridge';
import { getProviderUsageLink } from '../../lib/provider-usage';
import { isFunction } from '../../lib/runtime-values';
import { createProviderLimitDisplay } from '../../lib/provider-limit-display';
import { navArrowRightIcon, openNewWindowIcon, warningTriangleIcon } from '../../lib/ui-icons';
import { UiIcon } from '../UiIcon';

const PROVIDER_LIMIT_WARNING_PERCENT = 75;
const PROVIDER_LIMIT_ERROR_PERCENT = 90;

export function ProviderLimitPopup(props: {
  ref?: HTMLDivElement | ((el: HTMLDivElement) => void);
  boundaryRef?: HTMLElement;
  alignTo?: 'left' | 'right';
  limit: ProviderLimitStatus | null;
  providerName: string;
  resetsOnly?: boolean;
  onClose: () => void;
}) {
  const limit = createProviderLimitDisplay(() => props.limit);
  const [resetCreditsExpanded, setResetCreditsExpanded] = createSignal(false);
  const windows = () => getOrderedProviderLimitWindows(limit());
  // Claude Agent quotas belong to the Claude Code subscription, so name the account source.
  const providerName = () =>
    limit()?.providerID === 'claude-agent' ? 'Claude Code' : props.providerName;
  const planName = () => {
    const current = limit();
    return current?.status === 'available' ? current.planName || null : null;
  };
  const creditBalance = () => {
    const current = limit();
    const balance = current?.status === 'available' ? current.creditBalance : undefined;
    return balance === 0 ? undefined : balance;
  };
  const resetCredits = () => {
    const current = limit();
    if (current?.status !== 'available') return null;
    const resets = current.usageLimitResets;
    return resets && resets.availableCount > 0 ? resets : null;
  };
  const resetCreditsUsageLink = () => getProviderUsageLink(limit()?.providerID);
  const failureMessage = () => {
    const current = limit();
    if (!current) return null;
    if (current.status !== 'available') {
      return `${current.failureKind === 'authentication' ? 'Authentication failed. ' : ''}${current.note}`;
    }
    return current.stale ? `Quota data is stale. ${current.note ?? ''}` : null;
  };
  let popupEl: HTMLDivElement | undefined;

  const setRef = (el: HTMLDivElement) => {
    popupEl = el;
    const forwarded = props.ref;
    if (isFunction(forwarded)) forwarded(el);
  };

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    if (!popupEl)
      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    const reposition = () => {
      if (!popupEl) return;
      if (props.boundaryRef)
        alignPopupToBoundary(popupEl, props.boundaryRef, props.alignTo ?? 'right');
      clampPopupToViewport(popupEl);
    };
    cleanups.push(observePopupViewport(popupEl, reposition));

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  return (
    <div
      ref={setRef}

      class={['provider-limit-popup', { 'provider-limit-popup-resets': props.resetsOnly }]}
      onClick={(e) => e.stopPropagation()}
    >
      <Show when={!props.resetsOnly}>
        <div class="provider-limit-popup-header">
          <span class="provider-limit-popup-title">Provider Limits</span>
        </div>

        <Show
          when={limit()?.status === 'available' && windows().length > 0}
          fallback={
            <Show when={creditBalance() === undefined && !failureMessage()}>
              <div class="provider-limit-popup-empty">No active limits</div>
            </Show>
          }
        >
          <div class="provider-limit-popup-rows">
            <For each={windows()}>{(window) => <ProviderLimitRow window={window} />}</For>
          </div>
        </Show>
        <Show when={failureMessage()}>
          {(message) => (
            <div class="provider-limit-popup-warning" role="status">
              <UiIcon
                source={warningTriangleIcon}
                class="provider-limit-popup-warning-icon"
                width={16}
                height={16}
              />
              <div>
                {message()}
                <Show when={formatProviderLimitRetry(limit())}>
                  {(retry) => <div class="provider-limit-popup-retry">{retry()}</div>}
                </Show>
              </div>
            </div>
          )}
        </Show>

        <Show when={creditBalance() !== undefined}>
          <div class="provider-limit-credit-section provider-limit-row-head">
            <span class="provider-limit-row-label">Credits</span>
            <span class="provider-limit-row-pct">
              {creditBalance()?.toLocaleString(undefined, { maximumFractionDigits: 0 })}
            </span>
          </div>
        </Show>
      </Show>

      <Show when={resetCredits()}>
        {(resets) => {
          const unavailableCount = () =>
            Math.max(resets().availableCount - (resets().credits?.length ?? 0), 0);
          return (
            <div class="provider-limit-reset-section">
              <Show
                when={!props.resetsOnly}
                fallback={<div class="provider-limit-reset-heading">Usage limit resets</div>}
              >
                <button
                  type="button"
                  class="provider-limit-reset-toggle"
                  aria-expanded={ariaBoolean(resetCreditsExpanded())}
                  onClick={() => setResetCreditsExpanded((expanded) => !expanded)}
                >
                  <span>Usage limit resets ({resets().availableCount})</span>
                  <UiIcon
                    source={navArrowRightIcon}
                    class={`provider-limit-reset-chevron${resetCreditsExpanded() ? ' expanded' : ''}`}
                    width="10"
                    height="10"
                  />
                </button>
              </Show>
              <Show when={resets().stale}>
                <div class="provider-limit-reset-unavailable" role="status">
                  Reset credits may be outdated. Showing cached data because the latest refresh
                  failed.
                </div>
              </Show>
              <Show when={props.resetsOnly || resetCreditsExpanded()}>
                <div class="provider-limit-reset-content">
                  <ul class="provider-limit-reset-rows" aria-label="Available usage limit resets">
                    <For each={resets().credits ?? []}>
                      {(credit) => (
                        <li class="provider-limit-reset-row">
                          <Show
                            when={
                              limit()?.providerID === 'claude-agent' ||
                              !isGenericResetCreditTitle(credit.title)
                            }
                          >
                            <span class="provider-limit-reset-title">{credit.title}: </span>
                          </Show>
                          <span class="provider-limit-reset-expiration">
                            {credit.expiresAt == null
                              ? 'Does not expire'
                              : `Expires ${formatResetCreditExpiration(credit.expiresAt)}`}
                          </span>
                        </li>
                      )}
                    </For>
                    <Show when={unavailableCount() > 0}>
                      <li class="provider-limit-reset-unavailable">
                        Expiration details unavailable for {unavailableCount()}{' '}
                        {unavailableCount() === 1 ? 'reset' : 'resets'}.
                      </li>
                    </Show>
                  </ul>
                  <Show when={resetCreditsUsageLink()}>
                    {(link) => (
                      <a
                        class="provider-limit-reset-link"
                        href={link().url}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          postMessage({
                            type: 'vscode/open-external',
                            payload: { url: link().url },
                          });
                        }}
                      >
                        {link().label}
                        <UiIcon source={openNewWindowIcon} width="11" height="11" />
                      </a>
                    )}
                  </Show>
                </div>
              </Show>
            </div>
          );
        }}
      </Show>

      <Show when={!props.resetsOnly && providerName()}>
        <div class="provider-limit-popup-provider">
          {providerName()}
          <Show when={planName()}>{(name) => <> · {name()}</>}</Show>
        </div>
      </Show>
    </div>
  );
}

function formatResetCreditExpiration(expiresAt: number) {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(expiresAt);
}

function isGenericResetCreditTitle(title: string) {
  return new Set(['full reset', 'weekly quota reset']).has(title.trim().toLowerCase());
}

function ProviderLimitRow(props: { window: ProviderLimitWindow }) {
  const remainingPercent = () => getProviderLimitWindowRemainingPercent(props.window);
  const usedPercent = () => getProviderLimitWindowUsedPercent(props.window);
  const tone = () => {
    const used = usedPercent();
    if (props.window.remaining <= 0) return 'error';
    if (used == null) return '';
    if (used >= PROVIDER_LIMIT_ERROR_PERCENT) return 'error';
    if (used >= PROVIDER_LIMIT_WARNING_PERCENT) return 'warning';
    return '';
  };
  const reset = () =>
    props.window.resetAt ? formatProviderLimitWindowReset(props.window.resetAt) : null;
  const remainingLabel = () => formatProviderLimitWindowValue(props.window, props.window.remaining);
  const percentageOnly = () =>
    props.window.unit === 'unknown' && props.window.limit === 100 && props.window.percent != null;

  return (
    <div class="provider-limit-row">
      <div class="provider-limit-row-head">
        <span class="provider-limit-row-label">{props.window.label}</span>
        <Show
          when={remainingPercent() != null}
          fallback={<span class="provider-limit-row-pct">-</span>}
        >
          <span class="provider-limit-row-pct">{Math.round(remainingPercent()!)}%</span>
        </Show>
      </div>
      <Show when={usedPercent() != null}>
        <div class="provider-limit-row-bar">
          <div
            class={`provider-limit-row-bar-fill ${tone()}`}
            style={{ width: `${Math.min(usedPercent()!, 100)}%` }}
          />
        </div>
      </Show>
      <div class="provider-limit-row-meta">
        <span>
          <Show
            when={percentageOnly()}
            fallback={
              <>
                {remainingLabel()}
                <span class="provider-limit-row-unit"> left</span>
              </>
            }
          >
            {usedPercent()}%<span class="provider-limit-row-unit"> used</span>
          </Show>
        </span>
        <Show when={reset()}>
          <span class="provider-limit-row-reset">resets in {reset()}</span>
        </Show>
      </div>
    </div>
  );
}
