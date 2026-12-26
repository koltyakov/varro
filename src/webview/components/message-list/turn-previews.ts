import { createEffect, createMemo, createSignal, type Accessor } from 'solid-js';
import { state } from '../../lib/state';
import { isSessionResumeMessage } from '../../../shared/session-pauses';
import { collectSteeringMessages, isDeliveredLocalPrompt } from '../../lib/message-steering';
import type { SteeringMessages } from '../../lib/message-steering';
import type { MessageEntry } from '../../types';
import { hasUserMessageContent, parseUserMessageContent } from '../../lib/user-message-content';
import { getSessionHistoryPromptEntries, mergeOlderHistory } from '../../lib/message-window';
import { createMessageSnapshots } from '../../lib/message-snapshots';
import { getUserMessageNavigationPreviews, type StickyUserMessagePreview } from './sticky-preview';
import { getVisibleThreadMessages } from './thread-visibility';
import { getFollowupActionTitle } from '../../../shared/followups';
import { mergeSegmentMaps, sameKeys } from './history-segments';
import type { createSegments } from './transcript-segments';

export function getPromptNumberMap(messages: readonly MessageEntry[]) {
  return numberPrompts(messages).numbers;
}

type PromptNumbers = {
  numbers: Map<string, number>;
  labels: Map<string, string>;
  lastNumber: number;
  turnsBySessionId: Map<string, { number: number; steeringCount: number }>;
  steering: SteeringMessages;
};

/** Carry turn identities and steering ordinals across history segment boundaries. */
function numberPrompts(messages: readonly MessageEntry[], previous?: PromptNumbers): PromptNumbers {
  const numbers = new Map<string, number>();
  const labels = new Map<string, string>();
  let promptNumber = previous?.lastNumber ?? 0;
  const turnsBySessionId = new Map(previous?.turnsBySessionId);
  const steering = collectSteeringMessages(messages, previous?.steering);
  for (const message of messages) {
    if (!isDeliveredLocalPrompt(message.info)) continue;
    if (isSessionResumeMessage(message.parts)) continue;
    if (getFollowupActionTitle(message.info, message.parts) !== null) continue;
    const parsed = parseUserMessageContent(message.parts);
    if (!hasUserMessageContent(parsed)) continue;
    if (steering.ids.has(message.info.id)) {
      const turn = turnsBySessionId.get(message.info.sessionID);
      // A partial page cannot invent a new turn for steering whose root is not loaded yet.
      if (!turn) continue;
      const steeringCount = turn.steeringCount + 1;
      turnsBySessionId.set(message.info.sessionID, { ...turn, steeringCount });
      numbers.set(message.info.id, turn.number);
      labels.set(message.info.id, `${turn.number}.${steeringCount}`);
      continue;
    }
    promptNumber += 1;
    turnsBySessionId.set(message.info.sessionID, { number: promptNumber, steeringCount: 0 });
    numbers.set(message.info.id, promptNumber);
    labels.set(message.info.id, String(promptNumber));
  }
  return { numbers, labels, lastNumber: promptNumber, turnsBySessionId, steering };
}

export function getActiveTurnMessageId(
  messages: readonly MessageEntry[],
  firstVisibleIndex: number | null,
  stickyTurnId: string | null,
  fallbackTurnId: string | null
): string | null {
  if (firstVisibleIndex === null) return stickyTurnId ?? fallbackTurnId;
  const firstVisibleMessage = messages[firstVisibleIndex];
  if (isDeliveredLocalPrompt(firstVisibleMessage?.info)) return firstVisibleMessage.info.id;
  if (stickyTurnId) return stickyTurnId;
  for (let index = firstVisibleIndex; index >= 0; index -= 1) {
    const info = messages[index]?.info;
    if (isDeliveredLocalPrompt(info)) return info.id;
  }
  return fallbackTurnId;
}

export function getActiveTurnNavigationMessageId(
  turns: readonly StickyUserMessagePreview[],
  viewportTurnId: string | null,
  selectedTurnId: string | null
): string | null {
  if (!selectedTurnId || !viewportTurnId) return selectedTurnId ?? viewportTurnId;
  const selectedIndex = turns.findIndex((turn) => turn.id === selectedTurnId);
  const viewportIndex = turns.findIndex((turn) => turn.id === viewportTurnId);
  return viewportIndex > selectedIndex ? viewportTurnId : selectedTurnId;
}
interface TurnPreviewsOptions {
  segments: Pick<
    ReturnType<typeof createSegments>,
    | 'historyMessages'
    | 'tailMessages'
    | 'mapHistorySegments'
    | 'chainHistorySegments'
    | 'messageIndexById'
    | 'subagentSessionIds'
  >;
  messageSnapshots: Accessor<MessageEntry[]>;
  messages: Accessor<MessageEntry[]>;
}

export function createTurnPreviews(host: TurnPreviewsOptions) {
  const { messageSnapshots, messages } = host;
  const {
    historyMessages,
    tailMessages,
    mapHistorySegments,
    chainHistorySegments,
    messageIndexById,
    subagentSessionIds,
  } = host.segments;

  // Older prompt pages only change numbering and positions when they add prompts the loaded
  // transcript lacks; otherwise the transcript splits like the message list.
  const olderPromptsOutsideTranscript = createMemo(
    () => {
      const sessionId = state.activeSessionId;
      const cachedPrompts = getSessionHistoryPromptEntries(sessionId);
      if (!cachedPrompts.length) return null;
      const olderPrompts = getVisibleThreadMessages(cachedPrompts, sessionId, state.sessions);
      const indexes = messageIndexById();
      const visible = messages();
      if (
        !olderPrompts.some((prompt) => {
          const index = indexes.get(prompt.info.id);
          return index === undefined || visible[index]?.info.sessionID !== prompt.info.sessionID;
        })
      ) {
        return null;
      }
      return olderPrompts.length === cachedPrompts.length ? cachedPrompts : olderPrompts;
    },
    {
      equals: (previous, next) =>
        previous === next ||
        (!!previous &&
          !!next &&
          previous.length === next.length &&
          previous.every((entry, index) => entry === next[index])),
    }
  );
  const olderPromptSnapshots = createMessageSnapshots(() => olderPromptsOutsideTranscript() ?? []);
  // Numbering, navigation and hover groups all need the same deduplicated order.
  const extendedPromptHistory = createMemo(() =>
    olderPromptsOutsideTranscript()
      ? mergeOlderHistory(messageSnapshots(), olderPromptSnapshots())
      : null
  );
  const historyPromptNumbers = chainHistorySegments<ReturnType<typeof numberPrompts>>(
    (segment, previous) => createMemo(() => numberPrompts(segment.entries(), previous?.()))
  );
  const promptNumbers = createMemo(() => {
    const extended = extendedPromptHistory();
    const history = extended ? [] : historyPromptNumbers.map((numbers) => numbers());
    const segments = extended
      ? [numberPrompts(extended)]
      : [...history, numberPrompts(tailMessages(), history.at(-1))];
    return {
      total: segments.at(-1)?.lastNumber ?? 0,
      numbers: segments.reduce(
        (merged, segment) => mergeSegmentMaps(merged, segment.numbers),
        new Map<string, number>()
      ),
      labels: segments.reduce(
        (merged, segment) => mergeSegmentMaps(merged, segment.labels),
        new Map<string, string>()
      ),
      steeringIds: new Set(segments.flatMap((segment) => [...segment.steering.ids])),
    };
  });
  const promptNumberMap = createMemo(() => promptNumbers().numbers);
  const promptNumberLabels = createMemo(() => promptNumbers().labels);
  const steeringMessageIds = createMemo<ReadonlySet<string>>(() => promptNumbers().steeringIds, {
    equals: sameKeys,
  });
  const promptGroupFirstMessageIds = createMemo(() => {
    const firstIds = new Map<number, string>();
    const groups = new Map<string, string>();
    for (const [id, number] of promptNumberMap()) {
      if (!firstIds.has(number)) firstIds.set(number, id);
      groups.set(id, firstIds.get(number)!);
    }
    return groups;
  });
  const historyNavigationPreviews = mapHistorySegments((segment) =>
    createMemo(() =>
      getUserMessageNavigationPreviews(segment.entries(), subagentSessionIds(), segment.offset())
    )
  );
  const ungroupedNavigationPreviews = createMemo(() => {
    const extended = extendedPromptHistory();
    if (extended) return getUserMessageNavigationPreviews(extended, subagentSessionIds());
    return [
      ...historyNavigationPreviews.flatMap((previews) => previews()),
      ...getUserMessageNavigationPreviews(
        tailMessages(),
        subagentSessionIds(),
        historyMessages().length
      ),
    ];
  });

  const turnNavigationPreviews = createMemo(() =>
    ungroupedNavigationPreviews().filter(
      (preview) => promptGroupFirstMessageIds().get(preview.id) === preview.id
    )
  );

  const messagePromptGroupIds = createMemo(() => {
    const entries = extendedPromptHistory() ?? messageSnapshots();
    const groups = promptGroupFirstMessageIds();
    const result = new Map<string, string>();
    let groupId: string | undefined;
    for (const entry of entries) {
      groupId = groups.get(entry.info.id) ?? groupId;
      if (groupId) result.set(entry.info.id, groupId);
    }
    return result;
  });
  // Rows clear their hover from cleanup when they unmount.
  const [hoveredTurnMessageId, setHoveredTurnMessageId] = createSignal<string | null>(null, {
    ownedWrite: true,
  });
  const [hoveredDotTurnId, setHoveredDotTurnId] = createSignal<string | null>(null, {
    ownedWrite: true,
  });
  const [hoveredResponseMessageId, setHoveredResponseMessageId] = createSignal<string | null>(
    null,
    { ownedWrite: true }
  );
  const hoveredTurnId = createMemo(() => {
    const id = hoveredTurnMessageId();
    return hoveredDotTurnId() ?? (id ? (messagePromptGroupIds().get(id) ?? null) : null);
  });
  const handleTurnHoverChange = (messageId: string, hovering: boolean) => {
    setHoveredTurnMessageId((current) =>
      hovering ? messageId : current === messageId ? null : current
    );
  };
  const handleDotHoverChange = (messageId: string, hovering: boolean) => {
    setHoveredDotTurnId((current) =>
      hovering ? messageId : current === messageId ? null : current
    );
  };
  const hoveredNavigationTurnId = createMemo(() => {
    const responseId = hoveredResponseMessageId();
    return (
      hoveredTurnId() ?? (responseId ? (messagePromptGroupIds().get(responseId) ?? null) : null)
    );
  });
  const handleResponseHoverChange = (messageId: string, hovering: boolean) => {
    setHoveredResponseMessageId((current) =>
      hovering ? messageId : current === messageId ? null : current
    );
  };
  createEffect(
    () => state.activeSessionId,
    () => {
      setHoveredTurnMessageId(null);
      setHoveredDotTurnId(null);
      setHoveredResponseMessageId(null);
    }
  );
  return {
    olderPromptsOutsideTranscript,
    promptNumbers,
    promptNumberMap,
    promptNumberLabels,
    steeringMessageIds,
    promptGroupFirstMessageIds,
    turnNavigationPreviews,
    messagePromptGroupIds,
    hoveredTurnId,
    handleTurnHoverChange,
    handleDotHoverChange,
    hoveredNavigationTurnId,
    handleResponseHoverChange,
  };
}
