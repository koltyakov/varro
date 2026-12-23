import { ariaBoolean } from '../../lib/aria';
import { For, createEffect, createMemo, createSignal, onCleanup, onSettled, Show } from 'solid-js';
import { CONTEXT_COLORS, type ContextSnapshot } from '../../../shared/context-inspector';
import { supportsEditors } from '../../host/extensions';
import { state } from '../../lib/state';
import { client } from '../../lib/client';
import {
  checkSquareIcon,
  databaseBackupIcon,
  databaseScriptPlusIcon,
  infoCircleIcon,
  navArrowRightIcon,
  squareIcon,
  reportsIcon,
} from '../../lib/ui-icons';
import { formatCost, formatNumber } from '../../lib/message-metrics';
import {
  alignPopupToBoundary,
  clampPopupToViewport,
  flipPopupDownIfNeeded,
  observePopupViewport,
} from '../../lib/popup-position';
import type {
  ContextBreakdownKey,
  ContextBreakdownSegment,
} from '../../../shared/context-breakdown';
import { Tooltip } from '../Tooltip';
import { UiIcon } from '../UiIcon';
import { isFunction } from '../../lib/runtime-values';
import { useSecondClock } from '../../lib/clock';

const CONTEXT_USAGE_WARNING_PERCENT = 70;
const CONTEXT_USAGE_ERROR_PERCENT = 90;
const CONTEXT_COMPACT_ACTION_PERCENT = 30;
const CACHE_READ_TOOLTIP =
  "Tokens reused from the provider's prompt cache. They count toward the context window but are excluded from session totals.";
const PROMPT_CACHE_TOOLTIP_SUFFIX =
  'Estimated from the last request that read or wrote it. Sending while it is warm is usually cheaper and faster.';
const CACHE_WRITE_TOOLTIP =
  "Tokens stored in the provider's prompt cache for reuse by later requests. They count toward session input and totals.";

type ContextBreakdownLabels = Record<ContextBreakdownKey, string>;

const BREAKDOWN_LABELS = {
  system: 'System',
  user: 'User',
  assistant: 'Assistant',
  tool: 'Tool Calls',
  other: 'Other',
} satisfies ContextBreakdownLabels;

type ContextTokens = {
  cost?: number;
  total: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
};

export type ContextPopupModel = { providerName: string; modelName: string };

/** When the session's latest completed response last used the prompt cache, and for how long it lives. */
export type PromptCacheActivity = {
  /** When the request that last read or wrote the cache was sent. */
  lastUsedAt: number;
  inUse: boolean;
  /** How long the model's cache is sure to live, from `resolvePromptCacheLifetime`. */
  ttlMs: number;
  /** How long it usually lives; at least `ttlMs`. Past this it is likely expired. */
  likelyMs: number;
  description: string;
};

type ContextTokenRow = {
  key: 'input' | 'output' | 'reasoning' | 'cacheRead' | 'cacheWrite';
  label: string;
  value: number;
};

function getSessionInputTokens(tokens: ContextTokens) {
  return tokens.input + tokens.cacheWrite;
}

function getSessionOutputTokens(tokens: ContextTokens) {
  return tokens.output + tokens.reasoning;
}

function getSessionTotalTokens(tokens: ContextTokens) {
  return getSessionInputTokens(tokens) + getSessionOutputTokens(tokens);
}

function getTokenRows(tokens: ContextTokens): ContextTokenRow[] {
  const items: ContextTokenRow[] = [
    { key: 'input', label: 'Input', value: getSessionInputTokens(tokens) },
    { key: 'output', label: 'Output', value: getSessionOutputTokens(tokens) },
  ];
  if (tokens.reasoning > 0) {
    items.push({ key: 'reasoning', label: 'Reasoning', value: tokens.reasoning });
  }
  if (tokens.cacheRead > 0) {
    items.push({ key: 'cacheRead', label: 'Cache read', value: tokens.cacheRead });
  }
  if (tokens.cacheWrite > 0) {
    items.push({ key: 'cacheWrite', label: 'Cache write', value: tokens.cacheWrite });
  }
  return items;
}

function formatCountdown(ms: number) {
  const seconds = Math.ceil(ms / 1000);
  const pad = (value: number) => String(value).padStart(2, '0');
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(seconds % 60)}`
    : `${minutes}:${pad(seconds % 60)}`;
}

function PromptCacheRow(props: { activity: PromptCacheActivity }) {
  const now = useSecondClock(() => !props.activity.inUse);
  const status = () => {
    const activity = props.activity;
    if (activity.inUse) return { tone: 'warm', text: 'In use', countdown: '' };
    const idle = now() - activity.lastUsedAt;
    if (idle < activity.ttlMs)
      return { tone: 'warm', text: 'Warm', countdown: formatCountdown(activity.ttlMs - idle) };
    // Past the provider's minimum, some caches usually still last a while.
    if (idle < activity.likelyMs) return { tone: 'warm', text: 'May be warm', countdown: '' };
    return { tone: 'cold', text: 'Likely expired', countdown: '' };
  };

  return (
    <div class="context-popup-row context-popup-prompt-cache" data-tone={status().tone}>
      <span class="context-popup-row-label">
        Prompt cache
        <Tooltip content={`${props.activity.description} ${PROMPT_CACHE_TOOLTIP_SUFFIX}`}>
          <span class="context-popup-cost-info" tabindex="0" aria-label="Prompt cache estimate">
            <UiIcon source={infoCircleIcon} width="11" height="11" />
          </span>
        </Tooltip>
      </span>
      <span class="context-popup-row-value">
        {status().text}
        <Show when={status().countdown}>
          {(countdown) => <span class="context-popup-prompt-cache-countdown">{countdown()}</span>}
        </Show>
      </span>
    </div>
  );
}

function formatModelName(model: ContextPopupModel) {
  return `${model.providerName} / ${model.modelName}`;
}

function CacheReadInfo() {
  return (
    <Tooltip content={CACHE_READ_TOOLTIP}>
      <span class="context-popup-cache-read-info" tabindex="0" aria-label="Cache read details">
        <UiIcon source={databaseBackupIcon} width="11" height="11" />
      </span>
    </Tooltip>
  );
}

function CacheWriteInfo() {
  return (
    <Tooltip content={CACHE_WRITE_TOOLTIP}>
      <span class="context-popup-cache-write-info" tabindex="0" aria-label="Cache write details">
        <UiIcon source={databaseScriptPlusIcon} width="11" height="11" />
      </span>
    </Tooltip>
  );
}

export function ContextPopup(props: {
  sessionId?: string | null;
  ref?: HTMLDivElement | ((el: HTMLDivElement) => void);
  boundaryRef?: HTMLElement;
  alignTo?: 'left' | 'right';
  usage: { used: number; limit: number; percent: number };
  breakdown: ContextBreakdownSegment[];
  nestedBreakdown: ContextBreakdownSegment[];
  tokens: ContextTokens;
  cost?: number | null;
  subagentTokens: ContextTokens;
  subagentCount: number;
  model: { providerName: string; modelName: string };
  /** Models with recorded usage across the session tree; more than one marks mixed usage. */
  models?: ContextPopupModel[];
  promptCache?: PromptCacheActivity | null;
  compactDisabled: boolean;
  showCompactAction?: boolean;
  onClose: () => void;
  onCompact: () => void;
  onOpenUsageReport?: () => void;
}) {
  const [subagentsExpanded, setSubagentsExpanded] = createSignal(false);
  const [nestedBreakdown, setNestedBreakdown] = createSignal(true);
  const [snapshot, setSnapshot] = createSignal<ContextSnapshot | null>(null);
  const [retry, setRetry] = createSignal(0);
  const [failed, setFailed] = createSignal(false);
  const directory = createMemo(
    () => state.sessions.find((s) => s.id === props.sessionId)?.directory
  );
  const lastStep = createMemo(() => {
    if (!props.sessionId) return '';
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const { info, parts } = state.messages[i]!;
      if (info.sessionID !== props.sessionId) continue;
      if (info.role === 'user' && parts.some((p) => p.type === 'compaction')) return info.id;
      if (info.role !== 'assistant') continue;
      if (info.time.completed) return `${info.id}:${info.time.completed}`;
      const step = parts.findLast((p) => p.type === 'step-finish');
      if (step) return step.id;
    }
    return '';
  });
  createEffect(
    () => {
      const session = props.sessionId;
      const server = state.serverStatus;
      if (!session || server.state !== 'running' || server.apiVersion !== 2) return null;
      return { session, directory: directory(), url: server.url, step: lastStep(), retry: retry() };
    },
    (key, previous) => {
      if (
        !key ||
        key.session !== previous?.session ||
        key.url !== previous.url ||
        key.directory !== previous.directory
      )
        setSnapshot(null);
      setFailed(false);
      if (!key) return;
      const controller = new AbortController();
      void client.session
        .contextUsage(key.session, key.directory, controller.signal)
        .then((result) => {
          if (!controller.signal.aborted && result.sessionID === key.session) {
            setSnapshot((old) => (old && old.throughSeq > result.throughSeq ? old : result));
          }
        })
        // oxlint-disable-next-line anti-slop/no-unknown-parameters -- The transport may reject with an arbitrary value.
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          setSnapshot(null);
          setFailed(!/\b(?:404|405|501)\b/.test(String(error)));
        });
      return () => controller.abort();
    }
  );
  const [opening, setOpening] = createSignal(false);
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });
  async function inspect() {
    const id = props.sessionId;
    if (!id || opening()) return;
    setOpening(true);
    try {
      await client.session.inspectContext(id, directory());
      if (!disposed && props.sessionId === id) props.onClose();
    } catch {
      if (!disposed && props.sessionId === id) setFailed(true);
    } finally {
      if (!disposed) setOpening(false);
    }
  }
  const usage = createMemo(() => {
    const data = snapshot();
    if (!data) return props.usage;
    const used = data.measured || data.estimatedTotal;
    const limit = data.limit || props.usage.limit;
    return { used, limit, percent: limit ? (used / limit) * 100 : 0 };
  });
  const [includeNested, setIncludeNested] = createSignal(false);
  const showNative = () => snapshot() && !(includeNested() && props.nestedBreakdown.length);
  const visibleBreakdown = () =>
    (snapshot() ? includeNested() : nestedBreakdown()) && props.nestedBreakdown.length > 0
      ? props.nestedBreakdown
      : props.breakdown;
  const contextUsageAvailable = () => usage().used > 0;
  const sessionTotal = () => getSessionTotalTokens(props.tokens);
  const subagentTotal = () => getSessionTotalTokens(props.subagentTokens);
  const sessionTokensAvailable = () => sessionTotal() > 0;
  const overallTotal = () => sessionTotal() + subagentTotal();
  const showUsageReport = () => !!props.onOpenUsageReport && overallTotal() > 0;
  const mixedModels = () => {
    const models = props.models ?? [];
    return models.length > 1 ? models : undefined;
  };
  let popupEl: HTMLDivElement | undefined;

  const setRef = (el: HTMLDivElement) => {
    popupEl = el;
    const forwarded = props.ref;
    if (isFunction(forwarded)) forwarded(el);
  };

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    if (!popupEl || !props.boundaryRef)
      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };

    const reposition = () => {
      if (!popupEl || !props.boundaryRef) return;
      flipPopupDownIfNeeded(popupEl);
      alignPopupToBoundary(popupEl, props.boundaryRef, props.alignTo ?? 'right');
      clampPopupToViewport(popupEl);
    };

    cleanups.push(observePopupViewport(popupEl, reposition));

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  return (
    <div ref={setRef} class="context-popup" onClick={(e) => e.stopPropagation()}>
      <div class="context-popup-header">
        <span class="context-popup-title">Context Window</span>
        <span class={`context-popup-pct${contextUsageAvailable() ? '' : ' unavailable'}`}>
          {contextUsageAvailable() ? `${Math.round(usage().percent)}%` : '--'}
        </span>
      </div>

      <div class="context-popup-bar">
        <div
          class={`context-popup-bar-fill ${getContextUsageTone(usage().percent)}`}
          style={{ width: `${Math.min(usage().percent, 100)}%` }}
        />
        <Show when={snapshot()?.compactionTrigger}>
          {(trigger) => (
            <span
              class="context-trigger"
              style={{ left: `${Math.min(100, (trigger() / usage().limit) * 100)}%` }}
            />
          )}
        </Show>
      </div>

      <div class="context-popup-stat">
        <span class={`context-popup-stat-value${contextUsageAvailable() ? '' : ' unavailable'}`}>
          {contextUsageAvailable() ? formatNumber(usage().used) : '--'}
        </span>
        <span class="context-popup-sep">/</span>
        <span>{formatNumber(usage().limit)}</span>
        <span class="context-popup-unit">
          tokens{snapshot()?.measured === 0 ? ' (estimated)' : ''}
        </span>
      </div>

      <div class="context-popup-section">Session Tokens</div>
      <div class="context-popup-rows">
        <For each={getTokenRows(props.tokens)}>
          {(row) => (
            <div
              class={[
                'context-popup-row',
                {
                  'context-popup-row-cache-read': row.key === 'cacheRead',
                  'context-popup-row-cache-write': row.key === 'cacheWrite',
                },
              ]}
            >
              <span class="context-popup-row-label">{row.label}</span>
              <span
                class={`context-popup-row-value${sessionTokensAvailable() ? '' : ' unavailable'}`}
              >
                <Show when={row.key === 'cacheRead'}>
                  <CacheReadInfo />
                </Show>
                <Show when={row.key === 'cacheWrite'}>
                  <CacheWriteInfo />
                </Show>
                {sessionTokensAvailable() ? formatNumber(row.value) : '--'}
              </span>
            </div>
          )}
        </For>
        <div class="context-popup-row context-popup-row-total">
          <span class="context-popup-row-label">Total</span>
          <span class={`context-popup-row-value${sessionTokensAvailable() ? '' : ' unavailable'}`}>
            {sessionTokensAvailable() ? formatNumber(sessionTotal()) : '--'}
          </span>
        </div>
        <Show
          when={formatCost(
            Math.max(props.cost ?? 0, props.tokens.cost ?? 0) + (props.subagentTokens.cost ?? 0)
          )}
        >
          {(cost) => (
            <div class="context-popup-row context-popup-cost-row">
              <span class="context-popup-row-label">
                Cost
                <Show when={props.subagentCount > 0}>
                  <Tooltip content="Cost includes all subagents.">
                    <span
                      class="context-popup-cost-info"
                      tabindex="0"
                      aria-label="Cost includes all subagents"
                    >
                      <UiIcon source={infoCircleIcon} width="11" height="11" />
                    </span>
                  </Tooltip>
                </Show>
              </span>
              <span class="context-popup-row-value">{cost()}</span>
            </div>
          )}
        </Show>
        <Show when={props.promptCache}>
          {(activity) => <PromptCacheRow activity={activity()} />}
        </Show>
      </div>

      <Show when={snapshot() || visibleBreakdown().length > 0}>
        <div class="context-popup-breakdown-header">
          <div class="context-popup-breakdown-title">Context Breakdown</div>
          <Show when={showNative()}>
            <span class="context-popup-unit">Est.</span>
          </Show>
          <Show when={props.subagentCount > 0 && props.nestedBreakdown.length > 0}>
            <label class="context-breakdown-nested">
              <input
                type="checkbox"
                checked={snapshot() ? includeNested() : nestedBreakdown()}
                onChange={(event) =>
                  snapshot()
                    ? setIncludeNested(event.currentTarget.checked)
                    : setNestedBreakdown(event.currentTarget.checked)
                }
              />
              <UiIcon
                source={
                  (snapshot() ? includeNested() : nestedBreakdown()) ? checkSquareIcon : squareIcon
                }
                class={`context-breakdown-checkbox context-breakdown-checkbox-${(snapshot() ? includeNested() : nestedBreakdown()) ? 'checked' : 'unchecked'}`}
                width="16"
                height="16"
              />
              <span>nested</span>
            </label>
          </Show>
        </div>
        <Show when={!showNative()}>
          <div class="context-breakdown-bar" aria-label="Estimated context breakdown">
            <For each={visibleBreakdown()}>
              {(segment) => (
                <div
                  class={`context-breakdown-segment ${segment.key}`}
                  style={{ width: `${segment.percent}%` }}
                />
              )}
            </For>
          </div>
          <div class="context-breakdown-legend">
            <For each={visibleBreakdown()}>
              {(segment) => (
                <div class="context-breakdown-item">
                  <span class={`context-breakdown-dot ${segment.key}`} />
                  <span>{BREAKDOWN_LABELS[segment.key]}</span>
                  <span class="context-breakdown-percent">{segment.percent.toFixed(1)}%</span>
                </div>
              )}
            </For>
          </div>
        </Show>
        <Show when={showNative() && snapshot()}>
          {(data) => (
            <>
              <div class="context-breakdown-bar" aria-label="Estimated context breakdown">
                <For each={data().buckets}>
                  {(bucket, index) => (
                    <div
                      style={{
                        background: CONTEXT_COLORS[index() % CONTEXT_COLORS.length],
                        width: `${(bucket.tokens / Math.max(1, data().estimatedTotal)) * 100}%`,
                      }}
                    />
                  )}
                </For>
              </div>
              <For each={data().buckets.slice(0, 3)}>
                {(bucket, index) => (
                  <div class="context-popup-row context-category">
                    <span
                      class="context-breakdown-dot"
                      style={{ background: CONTEXT_COLORS[index()] }}
                    />
                    <span>{bucket.label}</span>
                    <span class="context-popup-row-value">{formatNumber(bucket.tokens)}</span>
                  </div>
                )}
              </For>
            </>
          )}
        </Show>
        <Show when={snapshot()}>
          {(data) => (
            <div class="context-popup-row">
              <span>
                {showNative() && data().buckets.length > 3
                  ? `${data().buckets.length - 3} more categories`
                  : 'Estimated share'}
              </span>
              <Show when={supportsEditors()}>
                <button
                  type="button"
                  class="context-inspect"
                  disabled={opening()}
                  onClick={() => void inspect()}
                >
                  Inspect ↗
                </button>
              </Show>
            </div>
          )}
        </Show>
      </Show>
      <Show when={failed()}>
        <div class="context-popup-row">
          Context unavailable{' '}
          <button class="context-inspect" type="button" onClick={() => setRetry((n) => n + 1)}>
            Retry
          </button>
        </div>
      </Show>

      <Show when={subagentTotal() > 0}>
        <button
          type="button"
          class="context-popup-section context-popup-section-toggle"
          aria-expanded={ariaBoolean(subagentsExpanded())}
          onClick={() => setSubagentsExpanded((expanded) => !expanded)}
        >
          <span>Agents{props.subagentCount > 0 ? ` (${props.subagentCount})` : ''}</span>
          <UiIcon
            source={navArrowRightIcon}
            class={`context-popup-section-chevron${subagentsExpanded() ? ' expanded' : ''}`}
            width="10"
            height="10"
          />
          <Show when={!subagentsExpanded()}>
            <span class="context-popup-section-summary">{formatNumber(subagentTotal())}</span>
          </Show>
        </button>
        <Show when={subagentsExpanded()}>
          <div class="context-popup-rows context-popup-subagent-rows">
            <For each={getTokenRows(props.subagentTokens)}>
              {(row) => (
                <div
                  class={[
                    'context-popup-row',
                    {
                      'context-popup-row-cache-read': row.key === 'cacheRead',
                      'context-popup-row-cache-write': row.key === 'cacheWrite',
                    },
                  ]}
                >
                  <span class="context-popup-row-label">{row.label}</span>
                  <span class="context-popup-row-value">
                    <Show when={row.key === 'cacheRead'}>
                      <CacheReadInfo />
                    </Show>
                    <Show when={row.key === 'cacheWrite'}>
                      <CacheWriteInfo />
                    </Show>
                    {formatNumber(row.value)}
                  </span>
                </div>
              )}
            </For>
            <div class="context-popup-row context-popup-row-total">
              <span class="context-popup-row-label">Total</span>
              <span class="context-popup-row-value">{formatNumber(subagentTotal())}</span>
            </div>
          </div>
        </Show>
        <div class="context-popup-row context-popup-overall-total">
          <span class="context-popup-row-label">Overall</span>
          <span class="context-popup-row-value">{formatNumber(overallTotal())}</span>
        </div>
      </Show>

      <Show
        when={
          props.showCompactAction !== false &&
          !props.compactDisabled &&
          shouldShowContextCompact(usage().percent)
        }
      >
        <div class="context-popup-actions">
          <button
            type="button"
            class="context-popup-action"
            disabled={props.compactDisabled}
            onClick={() => {
              props.onClose();
              props.onCompact();
            }}
          >
            Compact session
          </button>
        </div>
      </Show>

      <Show when={props.model.modelName || mixedModels() || showUsageReport()}>
        <div class="context-popup-footer">
          <Show
            when={mixedModels()}
            fallback={
              <Show when={props.model.modelName}>
                <div class="context-popup-model">{formatModelName(props.model)}</div>
              </Show>
            }
          >
            {(models) => (
              <Tooltip
                content={
                  <div class="context-popup-models-tooltip">
                    <div>Models used in this session:</div>
                    <For each={models()}>{(model) => <div>{formatModelName(model)}</div>}</For>
                  </div>
                }
              >
                <div
                  class="context-popup-model context-popup-models-mixed"
                  tabindex="0"
                  aria-label={`Models used in this session: ${models()
                    .map((model) => formatModelName(model))
                    .join(', ')}`}
                >
                  Mixed models ({models().length})
                </div>
              </Tooltip>
            )}
          </Show>
          <Show when={showUsageReport()}>
            <Tooltip content="Usage by model and session, including nested sessions">
              <button
                type="button"
                class="context-popup-report-button"
                aria-label="Open session usage report"
                onClick={() => {
                  props.onClose();
                  props.onOpenUsageReport?.();
                }}
              >
                <UiIcon source={reportsIcon} width="11" height="11" />
                <span>Report</span>
              </button>
            </Tooltip>
          </Show>
        </div>
      </Show>
    </div>
  );
}

export function ContextUsageButton(props: {
  ref?: HTMLButtonElement | ((el: HTMLButtonElement) => void);
  percent: number;
  available: boolean;
  title?: string;
  onClick: () => void;
}) {
  const label = () => formatContextUsageTitle(props.percent, props.available);

  return (
    <Tooltip content={props.title ?? label()} disabled={!props.title}>
      <button
        ref={props.ref}
        class={`chat-context-usage ${getContextUsageTone(props.percent)}`}
        onClick={props.onClick}
        aria-label={label()}
      >
        <svg class="circular-progress" viewBox="0 0 36 36">
          <circle class="progress-bg" cx="18" cy="18" r="14" />
          <circle
            class="progress-arc"
            cx="18"
            cy="18"
            r="14"
            stroke-dasharray="87.96"
            stroke-dashoffset={`${87.96 - (props.percent / 100) * 87.96}`}
          />
        </svg>
      </button>
    </Tooltip>
  );
}

function getContextUsageTone(percent: number) {
  if (percent >= CONTEXT_USAGE_ERROR_PERCENT) return 'error';
  if (percent >= CONTEXT_USAGE_WARNING_PERCENT) return 'warning';
  return '';
}

export function formatContextUsageTitle(percent: number, available = true) {
  return available ? `Context usage (${Math.round(percent)}%)` : 'Context usage unavailable';
}

function shouldShowContextCompact(percent: number) {
  return percent >= CONTEXT_COMPACT_ACTION_PERCENT;
}
