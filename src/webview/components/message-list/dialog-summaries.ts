import { createEffect, createMemo, untrack, type Accessor } from 'solid-js';
import {
  state,
  messageStructureVersion,
  messageInfoVersion,
  getChildRunsByParentId,
} from '../../lib/state';
import {
  collectSessionProgress,
  getSessionPauseMapFromProgress,
  type SessionProgress,
} from '../../lib/session-pauses';
import { isSessionResumeMessage, readSessionPauses } from '../../../shared/session-pauses';
import type { AssistantMessage, MessageEntry } from '../../types';
import { hasUserMessageContent, parseUserMessageContent } from '../../lib/user-message-content';
import { editingMessage } from '../../lib/message-edit-state';
import {
  getPrefetchedSessionHistory,
  isSessionHistoryTruncated,
  mergeOlderHistory,
} from '../../lib/message-window';
import { createMessageSnapshots } from '../../lib/message-snapshots';
import { trackMessageBlockExpansionState } from '../../lib/tool-call-expansion-state';
import { type ModelChangeInfo } from './MessageRows';
import {
  flushesAssistantDialog,
  getAssistantDialogSummaryMap,
  type AssistantDialogSummaryInfo,
} from './assistant-dialog';
import {
  getFrozenSegmentBoundary,
  mergeSegmentMaps,
  sameFrozenSegmentBoundary,
  type FrozenSegmentBoundary,
  sameChildRuns,
  sameDialogSessions,
  sameEntries,
  sameKeys,
  sameValues,
} from './history-segments';
import type { VisibleScrollAnchor } from './anchor-capture';
import type { createActivityGroups } from './activity-groups';
import type { createSegments } from './transcript-segments';

/** The message before trailing metadata-only user records, or null when none trail it. */
function getMessageBeforeProvisionalUsers(messages: readonly MessageEntry[]): string | null {
  let index = messages.length - 1;
  while (index >= 0) {
    const { info, parts } = messages[index]!;
    if (
      info.role !== 'user' ||
      isSessionResumeMessage(parts) ||
      hasUserMessageContent(parseUserMessageContent(parts))
    ) {
      break;
    }
    index -= 1;
  }
  return index >= 0 && index < messages.length - 1 ? messages[index]!.info.id : null;
}
interface DialogSummariesOptions {
  segments: Pick<
    ReturnType<typeof createSegments>,
    'historyMessages' | 'tailMessages' | 'chainHistorySegments'
  >;
  activityGroups: Pick<
    ReturnType<typeof createActivityGroups>,
    | 'tailActivitySegmentState'
    | 'getRenderEmptySegment'
    | 'historyActivity'
    | 'tailAssistantActivityGroupMap'
  >;
  canonicalMessageSnapshots: Accessor<MessageEntry[]>;
  messages: Accessor<MessageEntry[]>;
  scheduleChangedLayoutRowMeasurements: (
    previous: ReadonlyMap<string, string>,
    current: ReadonlyMap<string, string>,
    preferredAnchor?: VisibleScrollAnchor | null,
    layout?: 'activity-group'
  ) => void;
  trailingSummaryMessageId: Accessor<string | null>;
  modelChangeMap: Accessor<Map<string, ModelChangeInfo>>;
  tailCompactActivityMessages: Accessor<MessageEntry[]>;
}

export function createDialogSummaries(host: DialogSummariesOptions) {
  const {
    canonicalMessageSnapshots,
    messages,
    scheduleChangedLayoutRowMeasurements,
    trailingSummaryMessageId,
    modelChangeMap,
    tailCompactActivityMessages,
  } = host;
  const { historyMessages, tailMessages, chainHistorySegments } = host.segments;
  const {
    tailActivitySegmentState,
    getRenderEmptySegment,
    historyActivity,
    tailAssistantActivityGroupMap,
  } = host.activityGroups;

  const prefetchedMessages = createMessageSnapshots(() =>
    getPrefetchedSessionHistory(state.activeSessionId)
  );
  const assistantDialogMessages = createMemo(() => {
    messageStructureVersion();
    return mergeOlderHistory(canonicalMessageSnapshots(), prefetchedMessages());
  });

  const collectingLeadingDialogStats = createMemo(() => {
    const sessionId = state.activeSessionId;
    if (!sessionId || !isSessionHistoryTruncated(sessionId)) return false;
    const firstVisible = state.messages.find((entry) => entry.info.sessionID === sessionId);
    if (!firstVisible || firstVisible.info.role === 'user') return false;
    return !prefetchedMessages().some((entry) => entry.info.role === 'user');
  });

  const projectDialogSessions = () =>
    state.sessions.map((session) => ({
      id: session.id,
      parentID: session.parentID,
      title: session.title,
      time: { created: session.time.created },
      cost: session.cost,
      tokens: session.tokens
        ? { input: session.tokens.input, output: session.tokens.output }
        : undefined,
    }));
  // Settled dialogs are summarized per history segment and reused until something they read
  // changes: their messages, subagent runs, pauses, or the projected sessions.
  const dialogSessions = createMemo(projectDialogSessions, { equals: sameDialogSessions });
  const dialogChildRuns = createMemo<Map<string, Array<MessageEntry<AssistantMessage>>>>(
    () => {
      messageStructureVersion();
      const dialogMessages = assistantDialogMessages();
      return untrack(() => getChildRunsByParentId(dialogMessages));
    },
    { equals: sameChildRuns }
  );
  const dialogPauses = createMemo(
    () =>
      readSessionPauses(
        state.sessions.find((session) => session.id === state.activeSessionId)?.metadata
      ),
    {
      equals: (previous, next) =>
        previous.length === next.length &&
        previous.every(
          (pause, index) =>
            pause.messageId === next[index]!.messageId && pause.pausedAt === next[index]!.pausedAt
        ),
    }
  );
  const dialogFlushes = (entry: MessageEntry) =>
    flushesAssistantDialog(entry, state.activeSessionId ?? undefined);
  const dialogHistoryEnd = createMemo(() => {
    const dialogMessages = assistantDialogMessages();
    for (let index = dialogMessages.length - 1; index > 0; index -= 1) {
      if (dialogFlushes(dialogMessages[index]!)) return index;
    }
    return 0;
  });
  const dialogFrozenBoundary = createMemo<FrozenSegmentBoundary>(
    (previous = { entry: null, index: 0 }) =>
      getFrozenSegmentBoundary(
        assistantDialogMessages(),
        dialogHistoryEnd(),
        previous,
        dialogFlushes
      ),
    { equals: sameFrozenSegmentBoundary }
  );
  const dialogCreatedAt = (index: Accessor<number>) =>
    createMemo(() => assistantDialogMessages()[index()]?.info.time.created);
  const dialogFrozenNextCreated = dialogCreatedAt(() => dialogFrozenBoundary().index);
  const dialogHistoryNextCreated = dialogCreatedAt(dialogHistoryEnd);
  const dialogFrozenPrefix = createMemo(
    () => assistantDialogMessages().slice(0, dialogFrozenBoundary().index),
    { equals: sameEntries }
  );
  const dialogHistoryPrefix = createMemo(
    () => assistantDialogMessages().slice(0, dialogHistoryEnd()),
    { equals: sameEntries }
  );
  // First occurrences, matching the summary's own lookup over the full transcript.
  const firstEntriesById = (
    entries: readonly MessageEntry[],
    base = new Map<string, MessageEntry>()
  ) => {
    const entriesById = new Map(base);
    for (const entry of entries) {
      if (!entriesById.has(entry.info.id)) entriesById.set(entry.info.id, entry);
    }
    return entriesById;
  };
  const dialogFrozenEntriesById = createMemo(() => firstEntriesById(dialogFrozenPrefix()));
  const dialogHistoryEntriesById = createMemo(() =>
    firstEntriesById(
      dialogHistoryPrefix().slice(dialogFrozenBoundary().index),
      dialogFrozenEntriesById()
    )
  );
  const settledDialogOptions = () => ({
    sessions: dialogSessions(),
    primarySessionId: state.activeSessionId ?? undefined,
    collectLeadingSummaryStats: collectingLeadingDialogStats(),
    pauses: dialogPauses(),
    childRunsByParentId: dialogChildRuns(),
  });
  const frozenDialogSummaries = createMemo(() => {
    const end = dialogFrozenBoundary().index;
    const nextUserRequestCreated = dialogFrozenNextCreated();
    if (end === 0 || nextUserRequestCreated === undefined) {
      return new Map<string, AssistantDialogSummaryInfo>();
    }
    return getAssistantDialogSummaryMap(dialogFrozenPrefix(), undefined, {
      ...settledDialogOptions(),
      range: { start: 0, end, nextUserRequestCreated },
    });
  });
  const recentDialogSummaries = createMemo(() => {
    const start = dialogFrozenBoundary().index;
    const end = dialogHistoryEnd();
    const nextUserRequestCreated = dialogHistoryNextCreated();
    if (end <= start || nextUserRequestCreated === undefined) {
      return new Map<string, AssistantDialogSummaryInfo>();
    }
    return getAssistantDialogSummaryMap(dialogHistoryPrefix(), undefined, {
      ...settledDialogOptions(),
      entriesById: dialogFrozenEntriesById(),
      range: { start, end, nextUserRequestCreated },
    });
  });
  const tailAssistantDialogSummaryMap = createMemo(
    () => {
      messageStructureVersion();
      messageInfoVersion();
      const suppressTrailingSummary = trailingSummaryMessageId() === null;
      const sessions = projectDialogSessions();
      const dialogMessages = assistantDialogMessages();
      const collectLeadingSummaryStats = collectingLeadingDialogStats();
      const pauses = readSessionPauses(
        state.sessions.find((session) => session.id === state.activeSessionId)?.metadata
      );
      return untrack(() =>
        getAssistantDialogSummaryMap(dialogMessages, undefined, {
          sessions,
          primarySessionId: state.activeSessionId ?? undefined,
          suppressTrailingSummary,
          collectLeadingSummaryStats,
          pauses,
          entriesById: dialogHistoryEntriesById(),
          range: { start: dialogHistoryEnd(), end: dialogMessages.length },
        })
      );
    },
    { equals: sameValues }
  );
  const historyDialogSummaries = createMemo(() =>
    mergeSegmentMaps(frozenDialogSummaries(), recentDialogSummaries())
  );
  const assistantDialogSummaryMap = createMemo(() =>
    mergeSegmentMaps(historyDialogSummaries(), tailAssistantDialogSummaryMap())
  );
  const historyRenderEmptyMessageIds = () =>
    historyActivity.flatMap((activity) => [...activity().empty]);
  // Rows whose message content paints nothing, before row-local chrome is considered.
  const contentEmptyMessageIds = createMemo(
    () => {
      messageStructureVersion();
      trackMessageBlockExpansionState();
      return new Set([
        ...historyRenderEmptyMessageIds(),
        ...getRenderEmptySegment(
          tailCompactActivityMessages(),
          tailAssistantActivityGroupMap(),
          tailActivitySegmentState
        ),
      ]);
    },
    { equals: sameKeys }
  );
  // A model change on a row without visible content, such as a response interrupted before
  // its first output, introduces the next response. It follows that row's summary instead.
  const modelChangeAfterSummaryMessageIds = createMemo(
    () => {
      const contentEmpty = contentEmptyMessageIds();
      return new Set([...modelChangeMap().keys()].filter((id) => contentEmpty.has(id)));
    },
    { equals: sameKeys }
  );
  const trailingAssistantDialogSummary = createMemo<{
    message: MessageEntry;
    summary: AssistantDialogSummaryInfo;
  } | null>((previous) => {
    const messageId = trailingSummaryMessageId();
    if (!messageId) return null;
    // The summary must paint above the row's model change, so keep it in that measured row.
    if (modelChangeAfterSummaryMessageIds().has(messageId)) return null;
    const summary = assistantDialogSummaryMap().get(messageId);
    const visibleMessages = messages();
    const messageIndex = visibleMessages.findIndex((entry) => entry.info.id === messageId);
    const message = visibleMessages[messageIndex];
    // Manual compaction is a separate action after the completed turn. Keep
    // that turn's summary in its measured row, before the compaction action.
    if (
      visibleMessages
        .slice(messageIndex + 1)
        .some((entry) => entry.parts.some((part) => part.type === 'compaction' && !part.auto))
    ) {
      return null;
    }
    if (message && summary) return { message, summary };
    return previous?.message.info.id === messageId && message
      ? { message, summary: previous.summary }
      : null;
  });
  const historySessionProgressSegments = chainHistorySegments<SessionProgress>(
    (segment, previous) =>
      createMemo(() => collectSessionProgress(segment.entries(), segment.offset(), previous?.()))
  );
  const historySessionProgress = () => historySessionProgressSegments.at(-1)!();
  const sessionPauseMap = createMemo(() =>
    getSessionPauseMapFromProgress(
      state.sessions,
      collectSessionProgress(tailMessages(), historyMessages().length, historySessionProgress())
    )
  );
  const rowSessionPauseMap = createMemo(() => {
    const pauses = sessionPauseMap();
    if (editingMessage()) return pauses;
    const trailingId = trailingAssistantDialogSummary()?.message.info.id;
    if (!trailingId || !pauses.has(trailingId)) return pauses;
    const rowPauses = new Map(pauses);
    rowPauses.delete(trailingId);
    return rowPauses;
  });
  let previousPauseLayoutSignatures = new Map<string, string>();
  createEffect(
    () =>
      new Map(
        [...rowSessionPauseMap()].map(([messageId, pause]) => [
          messageId,
          `${pause.pausedAt}:${pause.resumed}`,
        ])
      ),
    (current) => {
      scheduleChangedLayoutRowMeasurements(previousPauseLayoutSignatures, current);
      previousPauseLayoutSignatures = current;
    }
  );
  // A string memo, so streaming structure changes do not rebuild the row summary map.
  const provisionalPromptAnchorId = createMemo(() => getMessageBeforeProvisionalUsers(messages()));
  const rowAssistantDialogSummaryMap = createMemo<Map<string, AssistantDialogSummaryInfo>>(
    (previous) => {
      const summaries = assistantDialogSummaryMap();
      if (editingMessage()) return summaries;
      const trailing = trailingAssistantDialogSummary();
      let rowSummaries = summaries;
      if (trailing && summaries.has(trailing.message.info.id)) {
        const withoutTrailing = new Map(summaries);
        withoutTrailing.delete(trailing.message.info.id);
        rowSummaries = withoutTrailing;
      }
      // A prompt first arrives as a metadata-only record, which marks the session busy and
      // suppresses the trailing dialog summary until its text arrives. Keep a summary this
      // row already painted for that window, so the row does not collapse and clamp scrolling.
      const retainedId = provisionalPromptAnchorId();
      const retained = retainedId ? previous?.get(retainedId) : undefined;
      if (
        !retainedId ||
        !retained ||
        rowSummaries.has(retainedId) ||
        trailing?.message.info.id === retainedId
      ) {
        return rowSummaries;
      }
      const withRetained = new Map(rowSummaries);
      withRetained.set(retainedId, retained);
      return withRetained;
    }
  );
  let previousModelChangeOrderLayoutSignatures = new Map<string, string>();
  createEffect(
    () => {
      const summaries = rowAssistantDialogSummaryMap();
      return new Map(
        [...modelChangeAfterSummaryMessageIds()]
          .filter((messageId) => summaries.has(messageId))
          .map((messageId) => [messageId, 'after-summary'])
      );
    },
    (current) => {
      scheduleChangedLayoutRowMeasurements(previousModelChangeOrderLayoutSignatures, current);
      previousModelChangeOrderLayoutSignatures = current;
    }
  );
  // The first prefix and the first render of a prepended page must agree on which
  // rows are empty. A later signal write would mount collapsed members for one pass.
  const knownZeroHeightMessageIds = createMemo<ReadonlySet<string>>(
    () => {
      const candidates = contentEmptyMessageIds();
      const modelChanges = modelChangeMap();
      const dialogSummaries = rowAssistantDialogSummaryMap();
      const pauses = rowSessionPauseMap();
      return new Set(
        [...candidates].filter(
          (messageId) =>
            !modelChanges.has(messageId) &&
            !dialogSummaries.has(messageId) &&
            !pauses.has(messageId)
        )
      );
    },
    { equals: sameKeys }
  );
  return {
    assistantDialogSummaryMap,
    modelChangeAfterSummaryMessageIds,
    trailingAssistantDialogSummary,
    sessionPauseMap,
    rowSessionPauseMap,
    rowAssistantDialogSummaryMap,
    knownZeroHeightMessageIds,
  };
}
