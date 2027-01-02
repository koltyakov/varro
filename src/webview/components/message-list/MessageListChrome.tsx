import { ariaBoolean } from '../../lib/aria';
import {
  createEffect,
  For,
  Show,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
  untrack,
} from 'solid-js';
import { recheckSessionStatus } from '../../hooks/useOpenCode';
import { createActiveCommandTitle } from '../../lib/active-command-title';
import { useSecondClock } from '../../lib/clock';
import { openBackgroundProcessView } from '../../lib/background-process-view';
import { openSubagentSessionsView } from '../../lib/subagent-sessions-view';
import { logError } from '../../lib/log';
import { formatMessageSentTime } from '../../lib/message-time';
import { formatElapsedClock } from '../../lib/time-format';
import { observeSettledResize } from '../../lib/settled-resize-observer';
import {
  getSessionTreeRootId,
  loadingLastActivityAt,
  loadingStartedAt,
  state,
} from '../../lib/state';
import {
  attachmentIcon,
  checkIcon,
  clockIcon,
  hourglassIcon,
  mediaImageIcon,
  navArrowUpIcon,
  navArrowDownIcon,
  navArrowRightIcon,
  warningCircleIcon,
  warningTriangleIcon,
} from '../../lib/ui-icons';
import type { Part, Permission, QuestionRequest } from '../../types';
import type { BackgroundWorkKind } from '../../../shared/background-process';
import { PermissionPrompt } from '../PermissionPrompt';
import { QuestionPrompt } from '../QuestionPrompt';
import { UiIcon } from '../UiIcon';
import { Tooltip } from '../Tooltip';
import { ThinkingIndicator } from '../ThinkingIndicator';
import {
  UserMessagePreviewContent,
  formatUserMessageMarkupSize,
} from '../message/UserMessageContent';
import type { StickyUserMessagePreview } from './sticky-preview';

const STALE_LOADING_TOTAL_MS = 90_000;
const STALE_LOADING_INACTIVITY_MS = 60_000;
/** Shorter than the request timeout, so a check without an answer does not look endless. */
const STALE_CHECK_TIMEOUT_MS = 10_000;
const STALE_CHECK_CONFIRMATION_MS = 2_000;
const HOVER_INTENT_DELAY_MS = 300;
const LOADING_VERBS = [
  'Thinking',
  'Analyzing',
  'Considering',
  'Pondering',
  'Musing',
  'Reasoning',
  'Evaluating',
  'Deliberating',
  'Reflecting',
  'Processing',
  'Synthesizing',
  'Formulating',
  'Examining',
  'Interpreting',
  'Inferring',
  'Deducing',
  'Contemplating',
  'Investigating',
  'Deciphering',
  'Integrating',
  'Discerning',
  'Ideating',
  'Refining',
  'Cogitating',
  'Computing',
  'Brainstorming',
  'Percolating',
  'Unraveling',
  'Calculating',
];

function bindStickyTextOverflowFade(trackText: () => string, onGeometryChange?: () => void) {
  let text: HTMLElement | undefined;
  let stopObservingResize: (() => void) | undefined;
  const update = () => {
    if (!text) return;
    const hasMoreBelow = text.scrollTop + text.clientHeight < text.scrollHeight - 1;
    text.parentElement?.classList.toggle('has-more-below', hasMoreBelow);
  };
  const updateAfterResize = () => {
    update();
    onGeometryChange?.();
  };

  createEffect(trackText, () => {
    queueMicrotask(update);
  });
  onCleanup(() => {
    text?.removeEventListener('scroll', update);
    stopObservingResize?.();
  });
  return (target: HTMLElement) => {
    text = target;
    text.addEventListener('scroll', update, { passive: true });
    stopObservingResize = observeSettledResize(text, updateAfterResize);
  };
}

export function StickyUserMessagePreviewCard(props: {
  preview: StickyUserMessagePreview;
  parts?: Part[];
  promptNumber?: number | string;
  promptContinuation?: boolean;
  steering?: boolean;
  sentAt?: number;
  showSentTimestamp?: boolean;
  suppressTimestampAnimation?: boolean;
  onClick?: (preview: StickyUserMessagePreview) => void;
  loading?: boolean;
  onGeometryChange?: () => void;
  onUserMessageHoverChange?: (messageId: string, hovering: boolean) => void;
}) {
  const isClickable = () => !!props.onClick;
  const onUserMessageHoverChange = props.onUserMessageHoverChange;
  let hoveredMessageId: string | null = null;
  let hoverIntentTimer: ReturnType<typeof setTimeout> | undefined;
  const [isHoverIntentActive, setIsHoverIntentActive] = createSignal(false);
  const timestampVisible = () => !!props.showSentTimestamp || isHoverIntentActive();
  const notifyUserMessageHoverChange = (hovering: boolean) => {
    if (hoverIntentTimer) {
      clearTimeout(hoverIntentTimer);
      hoverIntentTimer = undefined;
    }
    if (!hovering) {
      setIsHoverIntentActive(false);
      if (hoveredMessageId) {
        onUserMessageHoverChange?.(hoveredMessageId, false);
        hoveredMessageId = null;
      }
      return;
    }
    const messageId = props.preview.id;
    hoverIntentTimer = setTimeout(() => {
      hoverIntentTimer = undefined;
      hoveredMessageId = messageId;
      setIsHoverIntentActive(true);
      onUserMessageHoverChange?.(messageId, true);
    }, HOVER_INTENT_DELAY_MS);
  };
  onCleanup(() => {
    if (hoverIntentTimer) clearTimeout(hoverIntentTimer);
    if (hoveredMessageId) onUserMessageHoverChange?.(hoveredMessageId, false);
  });
  const sentTimestamp = createMemo(() =>
    props.sentAt === undefined ? null : formatMessageSentTime(props.sentAt)
  );

  return (
    <div class="latest-user-message-sticky-wrap" aria-hidden="true">
      <div class="latest-user-message-sticky-overlay" data-sticky-msg-id={props.preview.id}>
        <div class="latest-user-message-sticky-top" />
        <div class="latest-user-message-sticky-shell">
          <Show when={props.promptNumber}>
            {(promptNumber) => (
              <span
                class={[
                  'prompt-number-badge',
                  { 'prompt-number-badge-continuation': props.promptContinuation },
                ]}
                aria-hidden="true"
              >
                {promptNumber()}
              </span>
            )}
          </Show>
          <div
            class={`latest-user-message-sticky${props.steering ? ' user-message-steering' : ''}${isClickable() ? ' latest-user-message-sticky-clickable' : ''}${props.loading ? ' is-loading' : ''}`}
            title={props.loading ? 'Loading message' : undefined}
            onMouseEnter={() => notifyUserMessageHoverChange(true)}
            onMouseLeave={() => notifyUserMessageHoverChange(false)}
            ref={(element) =>
              element.addEventListener(
                'click',
                (event) => {
                  // The preview owns navigation, including clicks on nested links and attachments.
                  event.preventDefault();
                  event.stopPropagation();
                  if (!props.loading) props.onClick?.(props.preview);
                },
                { capture: true }
              )
            }
          >
            <div class="latest-user-message-sticky-text-clip">
              <div
                class={`latest-user-message-sticky-text${props.parts ? ' rendered-markdown' : ''}`}
                ref={bindStickyTextOverflowFade(
                  () => props.preview.text,
                  () => props.onGeometryChange?.()
                )}
              >
                <Show
                  when={props.parts}
                  fallback={
                    <Show when={props.preview.format} fallback={props.preview.text}>
                      {(format) => (
                        <>
                          <Show when={props.preview.formatPrefix}>
                            {(prefix) => <span>{prefix()} </span>}
                          </Show>
                          <span
                            class="latest-user-message-format-chip"
                            title={`${format().kind.toUpperCase()} content`}
                          >
                            <span>{format().kind.toUpperCase()}</span>
                            <span class="latest-user-message-format-detail">
                              {formatUserMessageMarkupSize(format().byteSize)}
                            </span>
                          </span>
                        </>
                      )}
                    </Show>
                  }
                >
                  {(parts) => (
                    <UserMessagePreviewContent
                      parts={parts()}
                      fallback={props.preview.text}
                      onOpenImagePreview={() => {
                        if (!props.loading) props.onClick?.(props.preview);
                      }}
                    />
                  )}
                </Show>
              </div>
            </div>
            <Show when={props.loading}>
              <div class="latest-user-message-sticky-loading">
                <span class="latest-user-message-sticky-spinner" aria-hidden="true" />
              </div>
            </Show>
            <Show when={props.preview.attachmentCount > 0 || props.preview.imageCount > 0}>
              <div class="latest-user-message-sticky-meta" aria-hidden="true">
                <Show when={props.preview.imageCount > 0}>
                  <span class="latest-user-message-sticky-meta-item" title="Images">
                    <UiIcon source={mediaImageIcon} width="12" height="12" />
                    <span>{props.preview.imageCount}</span>
                  </span>
                </Show>
                <Show when={props.preview.attachmentCount > 0}>
                  <span class="latest-user-message-sticky-meta-item" title="Attachments">
                    <UiIcon source={attachmentIcon} width="12" height="12" />
                    <span>{props.preview.attachmentCount}</span>
                  </span>
                </Show>
              </div>
            </Show>
          </div>
          <Show when={sentTimestamp()}>
            {(timestamp) => (
              <time
                class={`message-sent-time latest-user-message-sticky-time${timestampVisible() ? ' is-visible' : ''}${props.suppressTimestampAnimation ? ' is-animation-suppressed' : ''}`}
                datetime={new Date(props.sentAt!).toISOString()}
              >
                {timestamp()}
              </time>
            )}
          </Show>
        </div>
        <div class="latest-user-message-sticky-bottom-solid" />
        <div class="latest-user-message-sticky-bottom-fade" />
      </div>
    </div>
  );
}

export function TurnNavigationRail(props: {
  turns: readonly StickyUserMessagePreview[];
  numbering?: { numbers: ReadonlyMap<string, number>; total: number };
  activeTurnId: string | null;
  visibleTurnIds?: ReadonlySet<string>;
  hoveredTurnId?: string | null;
  onTurnHoverChange?: (messageId: string, hovering: boolean) => void;
  loadingTurnId?: string | null;
  onSelect: (turn: StickyUserMessagePreview) => void;
}) {
  let rail: HTMLElement | undefined;
  const [capacity, setCapacity] = createSignal(20);
  const [start, setStart] = createSignal(0);
  const paginated = () => props.turns.length > capacity();
  const windowStart = () => Math.min(start(), Math.max(0, props.turns.length - capacity()));
  const windowTurns = createMemo(() =>
    props.turns.slice(windowStart(), windowStart() + capacity())
  );
  const turnsById = createMemo(() => new Map(props.turns.map((turn) => [turn.id, turn])));
  onSettled(() => {
    const cleanups: Array<() => void> = [];

    if (!rail)
      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    const update = () => {
      if (rail!.clientHeight > 0)
        setCapacity(Math.max(1, Math.floor((rail!.clientHeight - 40) / 11)));
    };
    update();
    const stop = observeSettledResize(rail, update);
    const element = rail;
    let wheelRemainder = 0;
    const handleWheel = (event: WheelEvent) => {
      if (!paginated() || event.ctrlKey || event.deltaY === 0) return;
      event.preventDefault();
      event.stopPropagation();
      const delta =
        event.deltaY * (event.deltaMode === 1 ? 11 : event.deltaMode === 2 ? capacity() * 11 : 1);
      if (Math.sign(delta) !== Math.sign(wheelRemainder)) wheelRemainder = 0;
      wheelRemainder += delta;
      const steps = Math.trunc(wheelRemainder / 11);
      wheelRemainder -= steps * 11;
      const next = Math.max(0, Math.min(props.turns.length - capacity(), windowStart() + steps));
      setStart(next);
      if ((next === 0 && delta < 0) || (next === props.turns.length - capacity() && delta > 0))
        wheelRemainder = 0;
    };
    element.addEventListener('wheel', handleWheel, { passive: false });
    cleanups.push(() => {
      stop();
      element.removeEventListener('wheel', handleWheel);
    });

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });
  // Preview refreshes and equivalent visibility sets must not undo manual paging.
  const viewportTurns = createMemo(
    () => {
      const activeIndex = props.turns.findIndex((turn) => turn.id === props.activeTurnId);
      const visibleIndexes = props.turns.flatMap((turn, index) =>
        props.visibleTurnIds?.has(turn.id) ? [index] : []
      );
      return {
        count: props.turns.length,
        size: capacity(),
        firstVisible: visibleIndexes[0] ?? activeIndex,
        lastVisible: visibleIndexes.at(-1) ?? activeIndex,
      };
    },
    {
      equals: (previous, next) =>
        previous.count === next.count &&
        previous.size === next.size &&
        previous.firstVisible === next.firstVisible &&
        previous.lastVisible === next.lastVisible,
    }
  );
  createEffect(viewportTurns, ({ count, size, firstVisible, lastVisible }) => {
    setStart((previous) => {
      const bounded = Math.min(previous, Math.max(0, count - size));
      if (firstVisible < 0 || (firstVisible >= bounded && lastVisible < bounded + size))
        return bounded;
      return Math.max(
        0,
        Math.min(
          firstVisible - Math.max(0, Math.floor((size - (lastVisible - firstVisible + 1)) / 2)),
          count - size
        )
      );
    });
  });
  return (
    <nav
      ref={(element) => {
        rail = element;
      }}
      class="turn-navigation"
      aria-label="Conversation turns"
      style={{ '--turn-count': props.turns.length }}
    >
      <Show when={paginated()}>
        <button
          type="button"
          class="turn-navigation-page"
          aria-label="Earlier turns"
          disabled={windowStart() === 0}
          onClick={() => setStart(Math.max(0, windowStart() - capacity() + 1))}
        >
          <UiIcon source={navArrowUpIcon} width="12" height="12" aria-hidden="true" />
        </button>
      </Show>
      <For each={windowTurns().map((turn) => turn.id)}>
        {(id) => {
          // Fallback only while a removed turn's row is still leaving the window.
          const initialTurn = untrack(() => turnsById().get(id)!);
          const turn = () => turnsById().get(id) ?? initialTurn;
          const turnNumber = () => props.numbering?.numbers.get(id);
          const sentTimestamp = createMemo(() => {
            const sentAt = turn().sentAt;
            return sentAt === undefined ? null : formatMessageSentTime(sentAt);
          });
          const active = () => id === props.activeTurnId;
          const highlighted = () => props.visibleTurnIds?.has(id) || active();
          const loading = () => id === props.loadingTurnId;
          let pointerOver = false;
          let ownsHover = false;
          const notifyHover = (hovering: boolean) => {
            ownsHover = hovering;
            props.onTurnHoverChange?.(id, hovering);
          };
          onCleanup(() => {
            if (ownsHover) props.onTurnHoverChange?.(id, false);
          });
          // Highlight changes rerun the marker's attributes; keep the prompt scan out of that path.
          const label = createMemo(() => {
            const preview = turn();
            if (preview.format) {
              const format = `${preview.format.kind.toUpperCase()} content`;
              return preview.formatPrefix ? `${preview.formatPrefix} ${format}` : format;
            }
            const text = preview.text.replaceAll(/\s+/g, ' ').trim();
            return text.length > 80 ? `${text.slice(0, 77)}...` : text;
          });
          return (
            <Tooltip
              placement="right"
              delay={150}
              content={
                <>
                  <Show when={turnNumber()}>
                    {(number) => <div>{`Turn ${number()} of ${props.numbering?.total}`}</div>}
                  </Show>
                  <div class="turn-navigation-tooltip-prompt">{label()}</div>
                  <Show when={sentTimestamp()}>
                    {(timestamp) => <div class="turn-navigation-tooltip-time">{timestamp()}</div>}
                  </Show>
                </>
              }
            >
              <button
                type="button"
                class={`turn-navigation-marker${highlighted() ? ' is-active' : ''}${props.hoveredTurnId === id ? ' is-hovered' : ''}${
                  loading() ? ' is-loading' : ''
                }`}
                aria-label={
                  turnNumber() === undefined
                    ? `Go to prompt: ${label()}`
                    : `Go to turn ${turnNumber()}: ${label()}`
                }
                aria-current={active() ? 'step' : undefined}
                onMouseEnter={() => {
                  pointerOver = true;
                  notifyHover(true);
                }}
                onMouseLeave={() => {
                  pointerOver = false;
                  notifyHover(false);
                }}
                onFocus={() => notifyHover(true)}
                onBlur={() => {
                  if (!pointerOver) notifyHover(false);
                }}
                disabled={loading()}
                onClick={() => props.onSelect(turn())}
              />
            </Tooltip>
          );
        }}
      </For>
      <Show when={paginated()}>
        <button
          type="button"
          class="turn-navigation-page"
          aria-label="Later turns"
          disabled={windowStart() + capacity() >= props.turns.length}
          onClick={() =>
            setStart(Math.min(props.turns.length - capacity(), windowStart() + capacity() - 1))
          }
        >
          <UiIcon source={navArrowDownIcon} width="12" height="12" aria-hidden="true" />
        </button>
      </Show>
    </nav>
  );
}

export function ChatContentBottomFade(props: { belowContent?: boolean } = {}) {
  return (
    <div
      class={['interactive-list-bottom-fade-wrap', { 'is-below-content': props.belowContent }]}
      aria-hidden="true"
    >
      <div class="interactive-list-bottom-fade-overlay">
        <div class="interactive-list-bottom-fade-gradient" />
      </div>
    </div>
  );
}

export function PendingActionRows(props: {
  questions: QuestionRequest[];
  permissions: Permission[];
  permissionPosition?: number;
  permissionTotal?: number;
}) {
  return (
    <>
      <For each={props.questions}>
        {(question) => (
          <div class="interactive-item-container interactive-response">
            <QuestionPrompt request={question} />
          </div>
        )}
      </For>
      <Show when={props.permissions[0]}>
        {(permission) => (
          <div class="interactive-item-container interactive-response">
            <PermissionPrompt
              permission={permission()}
              queuePosition={props.permissionPosition}
              queueTotal={props.permissionTotal}
            />
          </div>
        )}
      </Show>
    </>
  );
}

type StaleCheckPhase = 'checking' | 'running' | 'failed';

/** A status check requested from the row. Any later activity makes it obsolete. */
interface StaleCheck {
  sessionId: string;
  lastActivityAt: number | null;
  phase: StaleCheckPhase;
}

export function LoadingRow(props: {
  compacting: boolean;
  visible: boolean;
  waiting?: boolean;
  toolsRunning?: boolean;
  waitingStartedAt?: number;
  keepThinking?: boolean;
  waitingCommand?: string;
  /** Kind of the work named by `waitingCommand`; unset for shell processes. */
  waitingKind?: BackgroundWorkKind;
  /** Subagent session running the work named by `waitingCommand`. */
  waitingSessionID?: string;
  /** Why a waited-for background process may be stuck. The row only flags it. */
  waitingStuck?: string;
  /** Titles of the subagent sessions still running in the waiting tree. */
  waitingSubagents?: readonly string[];
  turnStartedAt?: number;
  elapsedStartedAt?: number;
  /** Active content owns the transcript's last line, so the hidden slot takes no space. */
  collapsed?: boolean;
}) {
  // A reserved, hidden row shows no elapsed time or stale state.
  const now = useSecondClock(() => props.visible);
  // oxlint-disable-next-line no-unassigned-vars
  let row: HTMLDivElement | undefined;
  const [hasPrecedingToolDuration, setHasPrecedingToolDuration] = createSignal(false);
  createEffect(
    () => props.visible && props.toolsRunning && !props.waiting && !props.compacting,
    (enabled) => {
      if (!enabled || !row?.parentElement) {
        setHasPrecedingToolDuration(false);
        return undefined;
      }
      const observer = new MutationObserver(() => update());
      const update = () => {
        observer.disconnect();
        if (row?.parentElement) observer.observe(row.parentElement, { childList: true });
        let previous = row?.previousElementSibling;
        while (previous) {
          observer.observe(previous, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: ['class', 'title'],
          });
          if (previous.textContent?.trim()) break;
          previous = previous.previousElementSibling;
        }
        const items = previous?.querySelectorAll<HTMLElement>(
          '[data-assistant-render-key]:not(.assistant-message-flow-item-hidden)'
        );
        const item = items?.[items.length - 1];
        const activities = item?.querySelectorAll(
          '.assistant-active-activity-item, .assistant-activity-detail'
        );
        const lastContent = activities?.length ? activities[activities.length - 1] : item;
        const tools = lastContent?.querySelectorAll('.chat-tool-invocation-part');
        const tool = tools?.[tools.length - 1];
        setHasPrecedingToolDuration(
          !!tool
            ?.querySelector(
              '.tool-invocation-header .tool-invocation-duration[title="Elapsed time"]'
            )
            ?.textContent?.trim()
        );
      };
      // Read the painted tool label, including preview rotation and task activity overrides.
      update();
      return () => observer.disconnect();
    }
  );
  const waiting = () => props.waiting && !props.compacting && !props.keepThinking;
  const waitingClock = createMemo<{
    sessionId: string | null;
    startedAt: number;
    command?: string;
    kind?: BackgroundWorkKind;
    childSessionId?: string;
  } | null>((previous = null) => {
    if (!waiting()) return null;
    const sessionId = state.activeSessionId;
    const retained = previous?.sessionId === sessionId ? previous : null;
    // The kind and child describe the named work, so they stay with its command.
    const work =
      props.waitingCommand === undefined
        ? retained
        : {
            command: props.waitingCommand,
            kind: props.waitingKind,
            childSessionId: props.waitingSessionID,
          };
    return {
      sessionId,
      startedAt: props.waitingStartedAt ?? retained?.startedAt ?? Date.now(),
      command: work?.command,
      kind: work?.kind,
      childSessionId: work?.childSessionId,
    };
  });
  const waitingLabel = () => {
    const kind = waitingClock()?.kind;
    const subagentCount = props.waitingSubagents?.length ?? 0;
    return kind === 'subagent'
      ? `Waiting for ${subagentCount > 1 ? `${subagentCount} subagents` : 'subagent'}`
      : kind === 'task'
        ? 'Background task'
        : 'Background process';
  };
  // Subagent rows name only the wait, so the description lives in the tooltip.
  const waitingCommandHidden = () => waitingClock()?.kind === 'subagent';
  // oxlint-disable-next-line no-unassigned-vars
  let waitingCard: HTMLDivElement | undefined;
  const waitingCommandTitle = createActiveCommandTitle(
    () => {
      const clock = waitingClock();
      return clock?.command && clock.sessionId && !clock.kind
        ? { command: clock.command, sessionID: clock.sessionId }
        : null;
    },
    () => waitingCard
  );
  const waitingStuck = () => (waiting() ? props.waitingStuck : undefined);
  const waitingTooltipLines = (): readonly string[] => {
    const command = waitingClock()?.command;
    const stuck = waitingStuck();
    const lines =
      waitingCommandHidden() && props.waitingSubagents?.length
        ? props.waitingSubagents
        : command
          ? [command]
          : [];
    return stuck ? [...lines, `Possibly stuck: ${stuck}`] : lines;
  };
  const [waitingTitleClipped, setWaitingTitleClipped] = createSignal(false);
  // oxlint-disable-next-line no-unassigned-vars
  let waitingTitle: HTMLSpanElement | undefined;
  const measureWaitingTitle = () =>
    setWaitingTitleClipped(!!waitingTitle && waitingTitle.scrollWidth > waitingTitle.clientWidth);
  const openWaitingDetails = () => {
    const sessionID = state.activeSessionId;
    if (!sessionID) return;
    const clock = waitingClock();
    if (clock?.kind === 'subagent') {
      openSubagentSessionsView(getSessionTreeRootId(sessionID) || sessionID, clock.childSessionId);
      return;
    }
    openBackgroundProcessView(
      sessionID,
      state.sessions.find((session) => session.id === sessionID)?.directory
    );
  };

  const inactiveMs = () => {
    const lastActivity = loadingLastActivityAt() ?? loadingStartedAt();
    return lastActivity === null ? 0 : now() - lastActivity;
  };
  const isStale = () => {
    const startedAt = loadingStartedAt();
    if (startedAt === null || now() - startedAt < STALE_LOADING_TOTAL_MS) return false;
    return inactiveMs() >= STALE_LOADING_INACTIVITY_MS;
  };

  const [staleCheck, setStaleCheck] = createSignal<StaleCheck | null>(null);
  let staleCheckTimer: number | undefined;
  let staleCheckGeneration = 0;
  onCleanup(() => {
    staleCheckGeneration += 1;
    window.clearTimeout(staleCheckTimer);
  });
  const checkStaleSession = () => {
    const sessionId = state.activeSessionId;
    if (!sessionId) return;
    const generation = ++staleCheckGeneration;
    const lastActivityAt = loadingLastActivityAt();
    const settle = (phase: StaleCheckPhase | null) => {
      if (generation !== staleCheckGeneration) return;
      // A late answer still updates the session, but no longer this check.
      staleCheckGeneration += 1;
      window.clearTimeout(staleCheckTimer);
      setStaleCheck(phase && { sessionId, lastActivityAt, phase });
      if (phase !== 'running') return;
      staleCheckTimer = window.setTimeout(() => setStaleCheck(null), STALE_CHECK_CONFIRMATION_MS);
    };
    window.clearTimeout(staleCheckTimer);
    setStaleCheck({ sessionId, lastActivityAt, phase: 'checking' });
    // End the request with the wait, so that another try does not leave it behind.
    const request = new AbortController();
    staleCheckTimer = window.setTimeout(() => {
      settle('failed');
      request.abort(new Error('The session status check timed out'));
    }, STALE_CHECK_TIMEOUT_MS);
    void recheckSessionStatus(sessionId, { signal: request.signal }).then(
      (check) => settle(check.state === 'running' || check.state === 'failed' ? check.state : null),
      (err) => {
        logError('Failed to recheck session status', err);
        settle('failed');
      }
    );
  };
  /** What the row says instead of its usual verb, or null while updates arrive. */
  const stalePhase = createMemo<StaleCheckPhase | 'quiet' | null>(() => {
    if (!props.visible || props.waiting || props.keepThinking) return null;
    const check = staleCheck();
    const current = check?.sessionId === state.activeSessionId ? check : null;
    // The answer itself counts as activity, so its confirmation outlasts the stale state.
    if (current?.phase === 'running') return 'running';
    if (!isStale()) return null;
    return current && current.lastActivityAt === loadingLastActivityAt() ? current.phase : 'quiet';
  });
  const staleLabel = () => {
    switch (stalePhase()) {
      case 'checking':
        return 'Checking status…';
      case 'running':
        return 'Still working';
      case 'failed':
        return 'Couldn’t check status';
      default: {
        const minutes = Math.max(1, Math.floor(inactiveMs() / 60_000));
        return `No updates for ${minutes < 60 ? `${minutes} min` : formatElapsedClock(minutes * 60)}`;
      }
    }
  };
  const staleIcon = () => {
    if (stalePhase() === 'running') return checkIcon;
    return stalePhase() === 'failed' ? warningTriangleIcon : clockIcon;
  };

  const totalElapsedMs = () => {
    const startedAt = waiting()
      ? (waitingClock()?.startedAt ?? null)
      : (props.elapsedStartedAt ?? loadingStartedAt());
    return startedAt === null ? 0 : Math.max(0, now() - startedAt);
  };
  const elapsedSeconds = () => Math.floor(totalElapsedMs() / 1000);
  // Completions reset the elapsed label without restarting the turn's verb cycle.
  const turnElapsedSeconds = () => {
    const startedAt = props.turnStartedAt ?? loadingStartedAt() ?? props.elapsedStartedAt;
    return startedAt == null ? 0 : Math.floor(Math.max(0, now() - startedAt) / 1000);
  };
  const verb = () => LOADING_VERBS[Math.floor(turnElapsedSeconds() / 6) % LOADING_VERBS.length];
  const visibleElapsed = () => {
    const seconds = elapsedSeconds();
    if (props.compacting) return turnElapsedSeconds() < 1 ? null : formatElapsedClock(seconds);
    if (seconds < 60 || (props.toolsRunning && hasPrecedingToolDuration())) return null;
    return formatElapsedClock(seconds);
  };

  return (
    <div
      ref={row}
      class={`interactive-item-container interactive-response interactive-loading-row${
        props.visible ? '' : ` is-reserved${props.collapsed ? ' is-collapsed' : ''}`
      }${waiting() ? ' is-background-waiting' : ''}${stalePhase() ? ' is-stale' : ''}`}
      aria-hidden={ariaBoolean(props.visible ? undefined : true)}
    >
      <Show
        when={waiting()}
        fallback={
          <Show
            when={stalePhase()}
            fallback={
              <div class={`loading-indicator ${props.compacting ? 'is-compacting' : ''}`}>
                <ThinkingIndicator
                  label={props.compacting ? 'Compacting' : props.keepThinking ? 'Thinking' : verb()}
                />
                <Show when={visibleElapsed()}>
                  <span class="loading-elapsed" title="Time since the last completed event">
                    {visibleElapsed()}
                  </span>
                </Show>
              </div>
            }
          >
            <div class={`loading-indicator stale is-${stalePhase()}`}>
              <Show
                when={stalePhase() === 'checking'}
                fallback={
                  <UiIcon
                    source={staleIcon()}
                    class="loading-stale-icon"
                    width="16"
                    height="16"
                    aria-hidden="true"
                  />
                }
              >
                <span class="loading-stale-spinner" aria-hidden="true" />
              </Show>
              {/* Announce the outcome of a check, but not every passing minute. */}
              <span
                class="loading-stale-label"
                role="status"
                aria-live={stalePhase() === 'quiet' ? 'off' : 'polite'}
              >
                {staleLabel()}
              </span>
              <Show when={stalePhase() === 'quiet' || stalePhase() === 'failed'}>
                <button type="button" class="loading-action" onClick={checkStaleSession}>
                  {stalePhase() === 'failed' ? 'Try again' : 'Check again'}
                </button>
              </Show>
            </div>
          </Show>
        }
      >
        <div
          ref={waitingCard}
          class="chat-tool-invocation-part background-process"
          role="status"
          aria-label={`${waitingLabel()} ${waitingStuck() ? 'may be stuck' : 'running'}`}
          aria-live="off"
        >
          {/* Matches the goal row: a row-wide panel that only shows text the label hides. */}
          <Tooltip
            variant="panel"
            class={waitingClock()?.kind ? undefined : 'background-process-tooltip'}
            anchor={() => waitingCard}
            disabled={
              waitingTooltipLines().length === 0 ||
              (!waitingCommandHidden() &&
                !waitingTitleClipped() &&
                !waitingStuck() &&
                !waitingCommandTitle())
            }
            content={
              <For each={waitingTooltipLines()}>
                {(line) => <div class="chat-goal-tooltip-objective">{line}</div>}
              </For>
            }
          >
            <button
              type="button"
              class="tool-invocation-header"
              aria-label={
                waitingClock()?.kind === 'subagent'
                  ? 'View subagent sessions'
                  : 'View background process details'
              }
              aria-haspopup={waitingClock()?.kind === 'subagent' ? undefined : 'dialog'}
              onMouseEnter={measureWaitingTitle}
              onFocus={measureWaitingTitle}
              onClick={openWaitingDetails}
            >
              <UiIcon
                source={waitingStuck() ? warningCircleIcon : hourglassIcon}
                class={
                  waitingStuck()
                    ? 'tool-call-icon background-stuck-icon'
                    : 'tool-call-icon tool-call-wait-icon tool-status-running'
                }
                width="16"
                height="16"
                aria-hidden="true"
              />
              <span
                ref={waitingTitle}
                class={['tool-invocation-title', { 'shimmer-progress': !waitingStuck() }]}
              >
                {waitingLabel()}
                <Show when={!waitingCommandHidden() && waitingClock()?.command}>
                  {(command) => <>: {waitingCommandTitle() ?? command()}</>}
                </Show>
              </span>
              <Show when={waitingStuck()}>
                <span class="background-process-stuck-badge">Possibly stuck</span>
              </Show>
              <span class="tool-invocation-duration">{formatElapsedClock(elapsedSeconds())}</span>
              <UiIcon source={navArrowRightIcon} width="14" height="14" aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
      </Show>
    </div>
  );
}
