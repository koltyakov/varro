import type { Accessor, Setter } from 'solid-js';
import { createEffect, createMemo, createSignal, onCleanup } from 'solid-js';
import { useMessageSnapshots } from '../../lib/message-snapshots';
import type { SessionModelRoute, SessionTokenBreakdown } from '../../../shared/protocol';
import {
  state,
  getSessionTreeRootId,
  getSessionTreeIds,
  isLoading,
  loadingStartedAt,
  getModelRouteNames,
} from '../../lib/state';
import { postMessage } from '../../lib/bridge';
import { client } from '../../lib/client';
import {
  promptCacheHistorySamples,
  promptCacheLifetimeFor,
  promptCacheUsedAt,
} from '../../../shared/prompt-cache-lifetime';
import {
  getContextWindow,
  isAssistantMessage,
  isContinuationAssistantFinish,
} from '../../lib/message-metrics';
import type { MessageEntry } from '../../types';
import { isSessionResumeMessage } from '../../../shared/session-pauses';
import type { PromptCacheActivity } from './ContextPopup';
import { hasUserMessageContent, parseUserMessageContent } from '../../lib/user-message-content';
import {
  combineContextCharacters,
  countContextCharacters,
  estimateContextBreakdown,
  estimateNestedContextBreakdown,
  type ContextMessageEntry,
} from '../../../shared/context-breakdown';
import { createSettledHistoryRanges, sameEntries } from '../message-list/history-segments';
import type { getLatestAssistantMessageInfo } from './message-usage';
import {
  getLatestAssistantMessageInfoWithTokens,
  getSessionCost,
  accumulateSessionMessageTotals,
  collectSessionModels,
  getSessionTreeTokenBreakdown,
  getSessionTreeTokenBreakdownFromTotals,
  mergeCompleteTokenBreakdown,
} from './message-usage';
import type { createComposerActivity } from './composer-activity';
import type { createComposerModel } from './composer-model';

/** Root sessions whose history this webview already sent for prompt cache learning. */
const sentPromptCacheHistory = new Set<string>();
interface UsageOptions {
  currentModel: ReturnType<typeof createComposerModel>;
  busy: Pick<
    ReturnType<typeof createComposerActivity>,
    'composerBackgroundPending' | 'isComposerBusy' | 'isComposerDisplayBusy'
  >;
  props: { newSession?: boolean };
  showContextPopup: Accessor<boolean>;
  setShowContextPopup: Setter<boolean>;
  composerSessionId: () => string | null;
  togglePopup: (
    kind: 'context',
    shown: () => boolean,
    setShown: (next: boolean) => void
  ) => boolean;
}
export function createContextUsage(options: UsageOptions) {
  const { props, showContextPopup, setShowContextPopup, composerSessionId, togglePopup } = options;
  const { currentModel } = options;
  const { composerBackgroundPending, isComposerBusy, isComposerDisplayBusy } = options.busy;

  const [completeTokenBreakdown, setCompleteTokenBreakdown] = createSignal<{
    rootId: string;
    breakdown: SessionTokenBreakdown;
    nestedBreakdown: ReturnType<typeof estimateNestedContextBreakdown>;
    models: SessionModelRoute[];
  } | null>(null);
  const composerMessageSnapshots = useMessageSnapshots();
  const messagesBySession = createMemo(() => {
    const bySessionId = new Map<string, MessageEntry[]>();
    for (const entry of composerMessageSnapshots()) {
      const entries = bySessionId.get(entry.info.sessionID);
      if (entries) entries.push(entry);
      else bySessionId.set(entry.info.sessionID, [entry]);
    }
    return bySessionId;
  });
  const sessionsById = createMemo(
    () => new Map(state.sessions.map((session) => [session.id, session]))
  );
  const currentSessionMessageEntries = createMemo(() =>
    composerSessionId() ? messagesBySession().get(composerSessionId()!) || [] : []
  );
  const activeTurnStartedAt = createMemo(() => {
    if (props.newSession) return null;
    const entries = currentSessionMessageEntries();
    let latestAssistant: ReturnType<typeof getLatestAssistantMessageInfo> = null;
    let startedAt: number | null = null;
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index];
      if (!entry) continue;
      if (isAssistantMessage(entry.info) && entry.info.mode !== 'subagent') {
        if (
          startedAt !== null &&
          !entry.info.retry &&
          (entry.info.time.completed || entry.info.error) &&
          (!isContinuationAssistantFinish(entry.info.finish) || entry.info.error)
        ) {
          break;
        }
        if (!latestAssistant) latestAssistant = entry.info;
      }
      if (entry.info.role !== 'user') continue;
      // Automatic records continue the existing turn, even when their parts arrive later.
      if (
        entry.info.pendingDelivery ||
        entry.info.originSessionID ||
        entry.info.delivery === 'steer' ||
        (!isSessionResumeMessage(entry.parts) &&
          !hasUserMessageContent(parseUserMessageContent(entry.parts)))
      )
        continue;

      // Delivered steering joins the unfinished turn rather than restarting its clock.
      startedAt = entry.info.time.created;
    }
    const terminalAssistantSettled =
      latestAssistant &&
      !latestAssistant.retry &&
      (!!latestAssistant.time.completed || !!latestAssistant.error) &&
      (!isContinuationAssistantFinish(latestAssistant.finish) || !!latestAssistant.error);
    if (terminalAssistantSettled && !composerBackgroundPending()) return null;

    const incompleteAssistant =
      latestAssistant && !latestAssistant.time.completed && !latestAssistant.error;
    if (!isComposerDisplayBusy() && !isLoading() && !incompleteAssistant) return null;
    return startedAt ?? loadingStartedAt();
  });

  const contextUsage = createMemo(() => {
    if (!composerSessionId()) return null;

    const best = getLatestAssistantMessageInfoWithTokens(currentSessionMessageEntries(), {
      includeSubagents: true,
    });
    if (best) {
      const ctx = getContextWindow(best, state.providers);
      if (ctx) return ctx;
    }

    const limit = currentModel().contextLimit;
    if (!limit) return null;
    return { used: 0, limit, percent: 0 };
  });

  // Settled history character counts are reused while the trailing turn streams.
  const contextHistory = createSettledHistoryRanges(currentSessionMessageEntries);
  const contextFrozenCharacters = createMemo(() => countContextCharacters(contextHistory.frozen()));
  const contextHistoryCharacters = createMemo(() =>
    combineContextCharacters(
      contextFrozenCharacters(),
      countContextCharacters(contextHistory.recent())
    )
  );
  const countSessionContextCharacters = (messages: readonly ContextMessageEntry[]) =>
    messages === currentSessionMessageEntries()
      ? combineContextCharacters(
          contextHistoryCharacters(),
          countContextCharacters(messages.slice(contextHistory.historyEnd()))
        )
      : countContextCharacters(messages);
  const contextBreakdown = createMemo(() => {
    const inputTokens = getLatestAssistantMessageInfoWithTokens(currentSessionMessageEntries(), {
      includeSubagents: true,
    })?.tokens.input;
    return estimateContextBreakdown(
      currentSessionMessageEntries(),
      inputTokens ?? 0,
      countSessionContextCharacters
    );
  });
  const nestedContextBreakdown = createMemo(() => {
    const sessionId = composerSessionId();
    if (!sessionId) return [];
    const rootId = getSessionTreeRootId(sessionId) || sessionId;
    const sessionIds = new Set(getSessionTreeIds(rootId));
    const complete = completeTokenBreakdown();
    if (complete?.rootId === rootId && complete.nestedBreakdown.length > 0) {
      return complete.nestedBreakdown;
    }
    return estimateNestedContextBreakdown(
      [...sessionIds].map((id) => messagesBySession().get(id) || []),
      countSessionContextCharacters
    );
  });

  // Settled transcript usage is summed once; streaming updates continue from its totals.
  const tokenTreeRootId = createMemo(() => {
    const sessionId = composerSessionId();
    return sessionId ? getSessionTreeRootId(sessionId) || sessionId : null;
  });
  const tokenTreeSessionIds = createMemo(
    () => {
      const rootId = tokenTreeRootId();
      return rootId ? getSessionTreeIds(rootId) : [];
    },
    { equals: sameEntries }
  );
  const tokenHistory = createSettledHistoryRanges(composerMessageSnapshots);
  const tokenFrozenTotals = createMemo(() =>
    accumulateSessionMessageTotals(tokenHistory.frozen(), tokenTreeSessionIds())
  );
  const tokenHistoryTotals = createMemo(() =>
    accumulateSessionMessageTotals(
      tokenHistory.recent(),
      tokenTreeSessionIds(),
      tokenFrozenTotals()
    )
  );
  const localSessionTokenBreakdown = createMemo(() => {
    const rootId = tokenTreeRootId();
    if (!rootId) {
      return getSessionTreeTokenBreakdown([], [], [], '');
    }
    const sessionIds = tokenTreeSessionIds();
    return getSessionTreeTokenBreakdownFromTotals(
      accumulateSessionMessageTotals(
        state.messages.slice(tokenHistory.historyEnd()),
        sessionIds,
        tokenHistoryTotals()
      ),
      state.sessions,
      sessionIds,
      rootId
    );
  });

  const sessionTokenBreakdown = createMemo(() => {
    const sessionId = composerSessionId();
    const rootId = sessionId ? getSessionTreeRootId(sessionId) || sessionId : null;
    return mergeCompleteTokenBreakdown(
      localSessionTokenBreakdown(),
      completeTokenBreakdown(),
      rootId
    );
  });

  const sessionCost = createMemo(() => {
    const sessionId = composerSessionId();
    if (!sessionId) return null;
    const rootId = getSessionTreeRootId(sessionId) || sessionId;
    return getSessionCost(messagesBySession().get(rootId) || [], sessionsById().get(rootId));
  });

  // Each session's history teaches the extension how long this user's caches last. It is sent once
  // per webview; the extension also ignores samples it has already counted.
  createEffect(
    () => {
      const sessionId = composerSessionId();
      if (!sessionId || !state.promptCacheLearned) return null;
      const rootId = getSessionTreeRootId(sessionId) || sessionId;
      if (sentPromptCacheHistory.has(rootId)) return null;
      const messages = messagesBySession().get(rootId);
      return messages && messages.length > 1 ? { rootId, messages } : null;
    },
    (history) => {
      if (!history) return;
      sentPromptCacheHistory.add(history.rootId);
      const samples = promptCacheHistorySamples(history.messages, state.providers);
      if (samples.length > 0)
        postMessage({
          type: 'promptCache/samples',
          payload: { sessionId: history.rootId, samples },
        });
    }
  );

  const promptCacheActivity = createMemo(
    (): PromptCacheActivity | null => {
      const sessionId = composerSessionId();
      if (!sessionId) return null;
      const rootId = getSessionTreeRootId(sessionId) || sessionId;
      const messages = messagesBySession().get(rootId) || [];
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const entry = messages[index]!;
        const info = entry.info;
        if (info.role !== 'assistant' || !info.time.completed) continue;
        const cache = info.tokens?.cache;
        if (!cache || (cache.read <= 0 && cache.write <= 0)) return null;
        const lifetime = promptCacheLifetimeFor(
          state.providers,
          { providerID: info.providerID, modelID: info.modelID },
          state.promptCacheLearned ?? undefined
        );
        let steps = 0;
        for (const part of entry.parts) if (part.type === 'step-finish') steps += 1;
        const usedAt = promptCacheUsedAt(
          { created: info.time.created, completed: info.time.completed },
          steps,
          lifetime
        );
        return {
          lastUsedAt: usedAt,
          inUse: isComposerBusy(),
          ttlMs: lifetime.ttlMs,
          likelyMs: lifetime.likelyMs ?? lifetime.ttlMs,
          description: lifetime.description,
        };
      }
      return null;
    },
    {
      equals: (previous, next) =>
        previous === next ||
        (!!previous &&
          !!next &&
          previous.lastUsedAt === next.lastUsedAt &&
          previous.inUse === next.inUse &&
          previous.ttlMs === next.ttlMs &&
          previous.likelyMs === next.likelyMs &&
          previous.description === next.description),
    }
  );

  let tokenBreakdownRequestId = 0;
  onCleanup(() => tokenBreakdownRequestId++);
  async function loadCompleteTokenBreakdown() {
    const sessionId = composerSessionId();
    if (!sessionId) return;
    const rootId = getSessionTreeRootId(sessionId) || sessionId;
    const requestId = ++tokenBreakdownRequestId;
    try {
      const directory = sessionsById().get(rootId)?.directory;
      const summary = await client.varro.session.diffSummary(rootId, undefined, { directory });
      if (
        requestId !== tokenBreakdownRequestId ||
        (getSessionTreeRootId(composerSessionId()) || composerSessionId()) !== rootId ||
        !summary.tokenBreakdown
      ) {
        return;
      }
      setCompleteTokenBreakdown({
        rootId,
        breakdown: summary.tokenBreakdown,
        nestedBreakdown: summary.nestedContextBreakdown ?? [],
        models: summary.models ?? [],
      });
    } catch {}
  }

  function toggleContextPopup() {
    if (togglePopup('context', showContextPopup, setShowContextPopup))
      void loadCompleteTokenBreakdown();
  }

  // Only scanned while the popup is open; the server summary adds unloaded nested sessions.
  const sessionModels = createMemo(() => {
    const rootId = tokenTreeRootId();
    if (!showContextPopup() || !rootId) return [];
    const complete = completeTokenBreakdown();
    const lookup = messagesBySession();
    return collectSessionModels(
      tokenTreeSessionIds().map((id) => lookup.get(id) ?? []),
      complete?.rootId === rootId ? complete.models : []
    ).map((route) => getModelRouteNames(route));
  });

  function openSessionUsageReport() {
    const rootId = tokenTreeRootId();
    if (!rootId) return;
    const directory = sessionsById().get(rootId)?.directory;
    postMessage({
      type: 'usage/session-report',
      payload: directory ? { sessionId: rootId, directory } : { sessionId: rootId },
    });
  }
  return {
    composerMessageSnapshots,
    messagesBySession,
    sessionsById,
    currentSessionMessageEntries,
    activeTurnStartedAt,
    contextUsage,
    contextBreakdown,
    nestedContextBreakdown,
    sessionTokenBreakdown,
    sessionCost,
    promptCacheActivity,
    toggleContextPopup,
    sessionModels,
    openSessionUsageReport,
  };
}
