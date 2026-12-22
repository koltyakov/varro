import { storePath } from '@solidjs/signals';
import { untrack } from 'solid-js';

import type { AssistantMessage, Message, MessageEntry, Part } from '../types';
import {
  readLatestActiveSessionId,
  defaultAppState,
  messageIndex,
  messageStructureVersion,
  setState,
  sessionListOwnsComposer,
  state,
  streamingDeltaQueue,
} from './app-state';
import type { AppState } from './app-state';
import { logInfo } from './log';
import {
  areMessageEntriesEquivalent,
  areMessageInfosEquivalent,
  isMessageLayoutInfoEquivalent,
  getSharedMessagePrefixLength,
} from './message-entry-sync';
import { recordProviderAuthSuccess } from './provider-connection-state';
import { markSessionResponseCompleted, markSessionSeen } from './state-session-lifecycle';
import { flushPendingStreamingDeltasFor, shouldUseStreamingText } from './streaming-deltas';
import { isTodoToolName, isTodoToolTitle } from './tool-normalization';
import { isString, type UnknownRecord, isObject } from './runtime-values';
import { isReasoningPartVisible } from './reasoning-content';
import { isViewAttended } from './view-attention';

const EMPTY_CHILD_RUNS_BY_PARENT_ID = new Map<string, Array<MessageEntry<AssistantMessage>>>();
const OPTIMISTIC_USER_MESSAGE_ID_PREFIX = 'optimistic-user-';
// Canonical parts can replace local part IDs before an older transcript request resolves.
const pendingOptimisticUserMessageKeys = new Set<string>();

let cachedChildRunsByParentIdMessages: MessageEntry[] | null = null;
let cachedChildRunsByParentIdVersion = -1;
let cachedChildRunsByParentId = EMPTY_CHILD_RUNS_BY_PARENT_ID;

function flushPendingStreamingDeltas() {
  flushPendingStreamingDeltasFor(defaultAppState);
}

/**
 * Diagnostics only: names the path that ended a text stream, so a mid-reply "Thinking…" can be
 * matched with its streamingPartId change. Reports identifiers and outcomes, never reply text.
 */
export function describeStreamEnd(
  messages: readonly MessageEntry[],
  partId: string,
  path: string,
  stream: 'live' | 'interrupted',
  detail?: string
): string {
  const info = messages.find((entry) => entry.parts.some((part) => part.id === partId))?.info;
  const reply =
    info?.role !== 'assistant'
      ? 'reply state unknown'
      : info.time.completed === undefined && !info.error
        ? 'reply unfinished'
        : 'reply finished';
  return `Text stream ended by ${path} in ${info?.sessionID ?? 'unknown session'} message ${
    info?.id ?? 'unknown'
  } part ${partId}: ${stream === 'live' ? 'streamingPartId cleared' : 'interrupted part cleared'}${
    detail ? `; ${detail}` : ''
  }; ${reply}`;
}

/** How an update's text relates to the text already shown, without revealing either. */
function compareShownText(incoming: string, shown: string) {
  if (incoming === shown) return 'same text as shown';
  if (incoming.startsWith(shown)) return 'longer than shown';
  if (shown.startsWith(incoming)) return 'shorter than shown';
  return 'different from shown';
}

export function upsertMessage(msg: MessageEntry) {
  recordProviderAuthSuccess(msg.info);
  flushPendingStreamingDeltas();
  if (isOptimisticUserMessage(msg) && !isOptimisticUserMessageId(msg.info.id)) {
    trackPendingOptimisticUserMessage(msg.info.sessionID, msg.info.id);
  }
  setState(
    storePath('messages', (msgs) => {
      const idx = messageIndex.findMessageIndex(msgs, msg.info.id);
      if (idx !== -1) {
        if (areMessageEntriesEquivalent(msgs[idx]!, msg)) return msgs;
        msgs[idx] = msg;
        messageIndex.invalidate();
      } else {
        msgs.push(msg);
        messageIndex.appendMessage(msgs);
      }

      return msgs;
    })
  );
}

export function upsertMessageInfo(info: Message) {
  recordProviderAuthSuccess(info);
  setState(
    storePath('messages', (msgs) => {
      const idx = messageIndex.findMessageIndex(msgs, info.id);
      if (idx !== -1) {
        if (isOptimisticUserMessage(msgs[idx]!) && info.role === 'user') {
          const optimisticEntry = msgs[idx]!;
          msgs[idx] = {
            info,
            parts: getAcknowledgedOptimisticParts(optimisticEntry, info),
          };
          messageIndex.invalidate();
          return msgs;
        }
        const previous = msgs[idx]!.info;
        if (areMessageInfosEquivalent(previous, info)) return msgs;
        const layoutChanged = !isMessageLayoutInfoEquivalent(previous, info);
        if (!layoutChanged && previous.role === 'assistant' && info.role === 'assistant') {
          // Preserve the info object so role/session/grouping readers do not subscribe to usage churn.
          previous.cost = info.cost;
          previous.tokens = info.tokens;
        } else msgs[idx]!.info = info;
        messageIndex.notifyInfoChange(layoutChanged);
        return msgs;
      } else {
        msgs.push({ info, parts: [] });
        messageIndex.appendMessage(msgs);
      }

      return msgs;
    })
  );
}

function getAcknowledgedOptimisticParts(optimisticEntry: MessageEntry, info: Message): Part[] {
  return optimisticEntry.parts.map((part, index) => {
    if (!isImageFilePart(part)) return part;
    if (
      !isLocalOptimisticPartId(part.id, optimisticEntry.info.id) &&
      !isOptimisticUserMessageId(optimisticEntry.info.id)
    )
      return part;
    return {
      ...cloneValue(part),
      id: getOptimisticImagePartId(info.id, index),
      sessionID: info.sessionID,
      messageID: info.id,
    };
  });
}

function isOptimisticUserMessage(entry: MessageEntry) {
  return (
    entry.info.role === 'user' &&
    (isOptimisticUserMessageId(entry.info.id) ||
      entry.parts.some((part) => isLocalOptimisticPartId(part.id, entry.info.id)))
  );
}

function isOptimisticUserMessageId(id: string) {
  return id.startsWith(OPTIMISTIC_USER_MESSAGE_ID_PREFIX);
}

function isLocalOptimisticPartId(partId: string, messageId: string) {
  return partId.startsWith(`${messageId}-part-`);
}

function getPendingOptimisticUserMessageKey(sessionId: string, messageId: string) {
  return `${sessionId}\0${messageId}`;
}

export function trackPendingOptimisticUserMessage(sessionId: string, messageId: string) {
  pendingOptimisticUserMessageKeys.add(getPendingOptimisticUserMessageKey(sessionId, messageId));
}

export function clearPendingOptimisticUserMessage(sessionId: string, messageId: string) {
  pendingOptimisticUserMessageKeys.delete(getPendingOptimisticUserMessageKey(sessionId, messageId));
}

function isPendingOptimisticUserMessage(entry: MessageEntry) {
  return pendingOptimisticUserMessageKeys.has(
    getPendingOptimisticUserMessageKey(entry.info.sessionID, entry.info.id)
  );
}

export function upsertPart(part: Part) {
  flushPendingStreamingDeltas();
  let streamEnd: string | null = null;
  setState((draft) => {
    const stream =
      draft.streamingPartId === part.id
        ? 'live'
        : draft.interruptedStreamingPartId === part.id
          ? 'interrupted'
          : null;
    if (stream && (part.type === 'text' || part.type === 'reasoning')) {
      // Compare the update as received; materializing would extend it with the streamed text.
      const shownPart = draft.messages
        .find((entry) => entry.info.id === part.messageID)
        ?.parts.find((candidate) => candidate.id === part.id);
      const shown =
        stream === 'live'
          ? draft.streamingText
          : shownPart?.type === 'text' || shownPart?.type === 'reasoning'
            ? shownPart.text
            : '';
      streamEnd = describeStreamEnd(
        draft.messages,
        part.id,
        'full-part update',
        stream,
        `${part.type}, ${part.time?.end === undefined ? 'no end time' : 'end time'}, ${compareShownText(part.text, shown)}`
      );
    }
    const nextPart = materializeStreamingTextInPart(part, getStreamingTextSnapshot(draft));
    // SAFETY: The surrounding shape or discriminator check establishes the owner type contract used below.
    const msgId = (nextPart as { messageID: string }).messageID;
    const msgs = draft.messages;
    const update = () => {
      const idx = messageIndex.findMessageIndex(msgs, msgId);
      if (idx === -1) return msgs;
      // Repeated server updates must not consume another pending optimistic part.
      const location = messageIndex.findPartLocation(msgs, nextPart.id, idx);
      if (location) {
        const currentPart = msgs[idx]!.parts[location.partIdx];
        const mergedPart = mergePartUpdate(currentPart, nextPart);
        msgs[idx]!.parts[location.partIdx] = mergedPart;
        if (
          getAssistantDialogPartSignature(currentPart) !==
            getAssistantDialogPartSignature(mergedPart) ||
          isPartRenderVisibilityChanged(currentPart, mergedPart)
        ) {
          messageIndex.notifyPartContentChange();
        }
        return msgs;
      }
      if (isOptimisticUserMessage(msgs[idx]!) && !isLocalOptimisticPartId(nextPart.id, msgId)) {
        const combinedTextIds = getCombinedOptimisticTextPartIds(msgs[idx]!, [nextPart]);
        if (combinedTextIds) {
          const firstId = combinedTextIds.values().next().value;
          msgs[idx]!.parts = msgs[idx]!.parts.flatMap((currentPart) =>
            !combinedTextIds.has(currentPart.id)
              ? [currentPart]
              : currentPart.id === firstId
                ? [nextPart]
                : []
          );
          messageIndex.invalidate();
          return msgs;
        }
        const optimisticPartIndex = findMatchingOptimisticPartIndex(msgs[idx]!, nextPart);
        if (optimisticPartIndex !== -1) {
          const currentPart = msgs[idx]!.parts[optimisticPartIndex];
          msgs[idx]!.parts[optimisticPartIndex] = nextPart;
          messageIndex.invalidate();
          if (isPartRenderVisibilityChanged(currentPart, nextPart)) {
            messageIndex.notifyPartContentChange();
          }
          return msgs;
        }
      }
      if (isPendingOptimisticUserMessage(msgs[idx]!) && nextPart.type === 'text') {
        const acknowledgedTextIndex = msgs[idx]!.parts.findIndex(
          (currentPart) =>
            currentPart.id !== nextPart.id && areMatchingOptimisticParts(currentPart, nextPart)
        );
        if (acknowledgedTextIndex !== -1) {
          msgs[idx]!.parts[acknowledgedTextIndex] = nextPart;
          messageIndex.invalidate();
          return msgs;
        }
      }
      const optimisticImageIndex = removeAcknowledgedOptimisticImageFilePart(msgs[idx]!, nextPart);
      if (optimisticImageIndex !== -1) {
        msgs[idx]!.parts.splice(optimisticImageIndex, 0, nextPart);
        messageIndex.invalidate();
        return msgs;
      }
      msgs[idx]!.parts.push(nextPart);
      messageIndex.appendPart(msgs, nextPart.id, {
        msgIdx: idx,
        partIdx: msgs[idx]!.parts.length - 1,
      });

      return msgs;
    };
    update();
    if (draft.streamingPartId === nextPart.id) {
      draft.streamingPartId = null;
      draft.streamingText = '';
    }
    if (draft.interruptedStreamingPartId === nextPart.id) draft.interruptedStreamingPartId = null;
  });
  if (streamEnd) logInfo(streamEnd);
}

function findMatchingOptimisticPartIndex(entry: MessageEntry, incoming: Part) {
  const optimisticIndexes = entry.parts.flatMap((part, index) =>
    isLocalOptimisticPartId(part.id, entry.info.id) ? [index] : []
  );
  const exactIndex = optimisticIndexes.find((index) =>
    areMatchingOptimisticParts(entry.parts[index]!, incoming)
  );
  if (exactIndex !== undefined) return exactIndex;

  return optimisticIndexes.find((index) => entry.parts[index]!.type === incoming.type) ?? -1;
}

function areMatchingOptimisticParts(left: Part, right: Part) {
  if (left.type === 'text' && right.type === 'text') {
    return (
      left.text.replace(/\r\n?/g, '\n').trimEnd() === right.text.replace(/\r\n?/g, '\n').trimEnd()
    );
  }
  return areMatchingFileParts(left, right);
}

function getCombinedOptimisticTextPartIds(entry: MessageEntry, incoming: Part[]) {
  if (entry.info.role !== 'user') return null;
  const localTextParts = entry.parts.filter(
    (part): part is Extract<Part, { type: 'text' }> =>
      part.type === 'text' && isLocalOptimisticPartId(part.id, entry.info.id)
  );
  if (localTextParts.length < 2) return null;

  // V2 joins the prompt and text-based attachment references into one text part.
  const combined = {
    ...localTextParts[0]!,
    text: localTextParts.map((part) => part.text).join('\n'),
  };
  if (
    !incoming.some(
      (part) =>
        !isLocalOptimisticPartId(part.id, entry.info.id) &&
        areMatchingOptimisticParts(combined, part)
    )
  ) {
    return null;
  }
  return new Set(localTextParts.map((part) => part.id));
}

function isPartRenderVisibilityChanged(previous: Part | undefined, current: Part) {
  return isPartPotentiallyVisible(previous) !== isPartPotentiallyVisible(current);
}

function isPartPotentiallyVisible(part: Part | undefined) {
  if (!part) return false;
  if (part.type === 'text') return part.text.trim().length > 0;
  if (part.type === 'reasoning') return isReasoningPartVisible(part);
  if (part.type === 'tool') {
    if (isTodoToolName(part.tool)) return false;
    const title = 'title' in part.state ? part.state.title : undefined;
    return !isTodoToolTitle(title);
  }
  return (
    part.type === 'agent' ||
    part.type === 'retry' ||
    part.type === 'compaction' ||
    part.type === 'subtask' ||
    part.type === 'file'
  );
}

function getAssistantDialogPartSignature(part: Part | undefined): string | null {
  if (!part) return null;
  if (part.type === 'agent') return `agent:${part.name.trim().length > 0}`;
  if (part.type === 'subtask') return 'subtask';
  if (part.type !== 'tool') return null;

  const normalizedTool = part.tool.trim().toLowerCase().split('.').at(-1) || '';
  if (normalizedTool !== 'task') {
    return `tool:${normalizedTool}:${part.state.status === 'running'}`;
  }

  const metadata = 'metadata' in part.state ? part.state.metadata : undefined;
  const metadataSessionId = metadata?.sessionId ?? metadata?.sessionID;
  const description = part.state.input.description;
  const title = 'title' in part.state ? part.state.title : undefined;
  return JSON.stringify([
    normalizedTool,
    part.callID,
    part.sessionID,
    part.messageID,
    part.state.status,
    isString(metadataSessionId) ? metadataSessionId : '',
    isString(description) ? description : '',
    isString(title) ? title : '',
  ]);
}

// Only an ahead-of-stream history part carries this cursor. Replacing/removing the
// part drops it; it isn't part of the wire format or a second copy of the text.
const nextDeltaOffset = Symbol('nextDeltaOffset');
type StreamingTextPart = Extract<Part, { type: 'text' | 'reasoning' }> & {
  [nextDeltaOffset]?: number;
};
type TextHistory = { stream: StreamingTextSnapshot; final: boolean };

function mergePartUpdate(current: Part | undefined, incoming: Part, history?: TextHistory): Part {
  if (!current || current.type !== incoming.type) return incoming;
  if (isStreamingTextPart(current) && isStreamingTextPart(incoming)) {
    return mergeTextPartUpdate(current, incoming, history);
  }
  if (current.type === 'tool' && incoming.type === 'tool') {
    return mergeToolPartUpdate(current, incoming);
  }

  return incoming;
}

function mergeTextPartUpdate(
  current: StreamingTextPart,
  incoming: StreamingTextPart,
  history: TextHistory | undefined
): StreamingTextPart {
  const visible = materializeStreamingTextInPart(current, history?.stream ?? null).text;
  // A completed history read can correct or shorten the answer, but it can
  // also overtake the last few deltas just like an unfinished read.
  if (
    !history?.final &&
    visible.length > incoming.text.length &&
    visible.startsWith(incoming.text)
  ) {
    const retained = { ...incoming, text: visible };
    if (current[nextDeltaOffset] !== undefined)
      retained[nextDeltaOffset] = current[nextDeltaOffset];
    return retained;
  }
  // Only a history read can overtake the event stream. An ordered full-part
  // event establishes a new baseline for subsequent deltas.
  if (history !== undefined && incoming.text.startsWith(visible)) {
    const offset = current[nextDeltaOffset] ?? visible.length;
    if (offset < incoming.text.length) return { ...incoming, [nextDeltaOffset]: offset };
  }
  return incoming;
}

function mergeToolPartUpdate(
  current: Extract<Part, { type: 'tool' }>,
  incoming: Extract<Part, { type: 'tool' }>
): Part {
  if (current.callID !== incoming.callID) return incoming;
  const winner =
    getToolStateProgressRank(current.state) <= getToolStateProgressRank(incoming.state)
      ? incoming
      : current;
  const other = winner === incoming ? current : incoming;
  return winner.tool.trim() || !other.tool.trim() ? winner : { ...winner, tool: other.tool };
}

function getToolStateProgressRank(toolState: Extract<Part, { type: 'tool' }>['state']) {
  switch (toolState.status) {
    case 'pending':
      return 0;
    case 'running':
      return 1;
    case 'completed':
    case 'error':
      return 2;
  }
}

export function updateMessagePart(part: Part) {
  flushPendingStreamingDeltas();
  const partId = part.id;
  setState(
    storePath('messages', (msgs) => {
      const location = messageIndex.findPartLocation(msgs, partId);
      if (!location) return msgs;
      const msg = msgs[location.msgIdx];
      if (msg) {
        msg.parts[location.partIdx] = part;
        messageIndex.notifyPartContentChange();
      }

      return msgs;
    })
  );
}

export function getMessageById(id: string) {
  const index = messageIndex.findMessageIndex(state.messages, id);
  return index === -1 ? null : state.messages[index] || null;
}

export function getMessagePartById(messageId: string, partId: string) {
  const location = messageIndex.findPartLocation(state.messages, partId);
  if (!location) return null;
  const message = state.messages[location.msgIdx];
  if (message?.info.id !== messageId) return null;
  return message.parts[location.partIdx] || null;
}

// A missing owner has no previous part for mergeTextPartUpdate to compare against.
// Start at the beginning of the recovered thought, once, before replaying its events.
export function beginReasoningReplay(messageId: string, partId: string) {
  setState((draft) => {
    const message = draft.messages.find((entry) => entry.info.id === messageId);
    const part = message?.parts.find((candidate) => candidate.id === partId);
    if (part?.type === 'reasoning' && part.text) {
      const recovered: StreamingTextPart = part;
      recovered[nextDeltaOffset] ??= 0;
    }
  });
}

export function applyMessagePartDelta(
  messageId: string,
  partId: string,
  delta: string,
  sessionId?: string,
  field = 'text',
  fallbackPartType: 'text' | 'reasoning' = 'text'
) {
  if (field !== 'text' || !delta) return;

  const pending = streamingDeltaQueue.get(partId);
  if (pending && pending.messageId === messageId) {
    streamingDeltaQueue.bump(partId, pending.text + delta);
    streamingDeltaQueue.scheduleFlush();
    return;
  }
  if (pending && pending.messageId !== messageId) {
    flushPendingStreamingDeltas();
  }

  setState((draft) => {
    messageIndex.ensureIndex(draft.messages);
    const location = messageIndex.getIndexedPartLocation(partId);
    const message =
      location && draft.messages[location.msgIdx]?.info.id === messageId
        ? draft.messages[location.msgIdx]
        : draft.messages.find((item) => item.info.id === messageId);
    if (!message) return;

    const existingPart =
      location && message.parts[location.partIdx]?.id === partId
        ? message.parts[location.partIdx]
        : message.parts.find((item) => item.id === partId);
    const remaining =
      existingPart && isStreamingTextPart(existingPart)
        ? consumeHistoryOverlap(existingPart, delta)
        : delta;
    if (!remaining) return;
    const existingText =
      existingPart && (existingPart.type === 'text' || existingPart.type === 'reasoning')
        ? existingPart.text
        : '';
    const currentStreamingText =
      draft.streamingPartId === partId ? draft.streamingText : existingText;
    streamingDeltaQueue.set({
      messageId,
      partId,
      // A recovered delta may arrive after completion. There is no later
      // completion event to close a stream reopened by that delta.
      commitOnly:
        message.info.role === 'assistant' &&
        (message.info.time.completed !== undefined || !!message.info.error),
      partType:
        existingPart?.type === 'text' || existingPart?.type === 'reasoning'
          ? existingPart.type
          : fallbackPartType,
      partStartedAt: Date.now(),
      sessionId,
      text: currentStreamingText + remaining,
    });
    streamingDeltaQueue.scheduleFlush();
  });
}

function consumeHistoryOverlap(part: StreamingTextPart, delta: string): string {
  const offset = part[nextDeltaOffset];
  if (offset === undefined) return delta;
  const overlap = Math.min(delta.length, part.text.length - offset);
  if (!part.text.startsWith(delta.slice(0, overlap), offset)) {
    // No positional match: keep the entire event, even if it repeats the visible suffix.
    delete part[nextDeltaOffset];
    return delta;
  }
  if (offset + overlap === part.text.length) delete part[nextDeltaOffset];
  else part[nextDeltaOffset] = offset + overlap;
  return delta.slice(overlap);
}

export function finishMessageStreaming(messageId: string) {
  flushPendingStreamingDeltas();
  const streamEnds: string[] = [];
  setState((draft) => {
    const interrupted = draft.interruptedStreamingPartId;
    if (
      interrupted &&
      draft.messages[messageIndex.findPartLocation(draft.messages, interrupted)?.msgIdx ?? -1]?.info
        .id === messageId
    ) {
      draft.interruptedStreamingPartId = null;
      streamEnds.push(
        describeStreamEnd(draft.messages, interrupted, 'message completion', 'interrupted')
      );
    }
    const partId = draft.streamingPartId;
    if (!partId) return;

    const location = messageIndex.findPartLocation(draft.messages, partId);
    if (!location) return;

    const message = draft.messages[location.msgIdx];
    if (!message || message.info.id !== messageId) return;

    streamingDeltaQueue.reset();
    const part = message.parts[location.partIdx];
    if (part && (part.type === 'text' || part.type === 'reasoning')) {
      part.text = draft.streamingText;
    }
    draft.streamingPartId = null;
    draft.streamingText = '';
    messageIndex.notifyPartContentChange();
    streamEnds.push(describeStreamEnd(draft.messages, partId, 'message completion', 'live'));
  });
  for (const streamEnd of streamEnds) logInfo(streamEnd);
}

export function removeMessagePart(sessionId: string, messageId: string, partId: string) {
  flushPendingStreamingDeltas();
  setState(
    storePath('messages', (msgs) => {
      const idx = messageIndex.findMessageIndex(msgs, messageId);
      if (idx !== -1 && msgs[idx]!.info.sessionID === sessionId) {
        const location = messageIndex.findPartLocation(msgs, partId);
        if (location && location.msgIdx === idx) {
          msgs[idx]!.parts.splice(location.partIdx, 1);
          messageIndex.removePart(msgs, partId, location);
        }
      }

      return msgs;
    })
  );
  if (state.streamingPartId === partId) {
    setState(storePath('streamingPartId', null));
    setState(storePath('streamingText', ''));
  }
}

export function removeMessage(sessionId: string, messageId: string) {
  flushPendingStreamingDeltas();
  const messageIndexToRemove = state.messages.findIndex(
    (entry) => entry.info.sessionID === sessionId && entry.info.id === messageId
  );
  if (messageIndexToRemove === -1) return;

  const removedStreamingPart = state.messages[messageIndexToRemove]!.parts.some(
    (part) => part.id === state.streamingPartId
  );
  if (removedStreamingPart) streamingDeltaQueue.reset();
  setState(
    storePath('messages', (messages) => {
      messages.splice(messageIndexToRemove, 1);

      return messages;
    })
  );
  if (removedStreamingPart) {
    setState(storePath('streamingPartId', null));
    setState(storePath('streamingText', ''));
  }
  messageIndex.invalidate();
  recordSettledAssistantMarkers(state.messages);
}

export function clearStreamingState() {
  streamingDeltaQueue.reset();
  setState(storePath('streamingPartId', null));
  setState(storePath('streamingText', ''));
  setState(storePath('interruptedStreamingPartId', null));
}

function describeClearedStream(
  source: Pick<AppState, 'messages' | 'streamingPartId' | 'interruptedStreamingPartId'>,
  path: string
) {
  const partId = source.streamingPartId ?? source.interruptedStreamingPartId;
  if (!partId) return null;
  return describeStreamEnd(
    source.messages,
    partId,
    path,
    source.streamingPartId ? 'live' : 'interrupted'
  );
}

export function clearMessages() {
  // Read through a draft: the committed store can lag writes staged earlier in this batch.
  let streamEnd: string | null = null;
  setState((draft) => {
    streamEnd = describeClearedStream(draft, 'transcript clear (session switch or new chat)');
  });
  if (streamEnd) logInfo(streamEnd);
  streamingDeltaQueue.reset();
  pendingOptimisticUserMessageKeys.clear();
  setState(storePath('messages', []));
  setState(storePath('todos', []));
  setState(storePath('diffs', []));
  setState(storePath('streamingPartId', null));
  setState(storePath('streamingText', ''));
  setState(storePath('interruptedStreamingPartId', null));
  messageIndex.invalidate();
}

type StreamingTextSnapshot = { partId: string; text: string } | null;

export function replaceMessages(incoming: MessageEntry[]) {
  for (const message of incoming) recordProviderAuthSuccess(message.info);
  flushPendingStreamingDeltas();
  const nextMessages = cloneMessageEntries(incoming);
  streamingDeltaQueue.reset();
  let streamEnd: string | null = null;
  setState((draft) => {
    streamEnd = describeClearedStream(draft, 'history replacement');
    materializeStreamingText(nextMessages, getStreamingTextSnapshot(draft));
    draft.messages = nextMessages;
    draft.streamingPartId = null;
    draft.streamingText = '';
    draft.interruptedStreamingPartId = null;
    messageIndex.invalidate();
  });
  if (streamEnd) logInfo(streamEnd);
  recordSettledAssistantMarkers(nextMessages);
}

export function pruneMessagesFrom(sessionId: string, messageId: string): (() => void) | null {
  flushPendingStreamingDeltas();
  const currentMessages = state.messages;
  const previousMessages = cloneMessageEntries(currentMessages);
  materializeStreamingText(previousMessages, getStreamingTextSnapshot());

  const targetIndex = currentMessages.findIndex(
    (entry) => entry.info.sessionID === sessionId && entry.info.id === messageId
  );
  if (targetIndex === -1) return null;

  const removedMessages = currentMessages.filter(
    (entry, index) => entry.info.sessionID === sessionId && index >= targetIndex
  );
  const removedMessageKeys = new Set(removedMessages.map(getMessageEntryKey));
  const removedMessageIds = new Set(removedMessages.map((entry) => entry.info.id));
  const retainedMessages = currentMessages.filter(
    (entry) => entry.info.sessionID !== sessionId || !removedMessageIds.has(entry.info.id)
  );
  const removedStreamingPart = removedMessages.some((entry) =>
    entry.parts.some((part) => part.id === state.streamingPartId)
  );
  if (removedStreamingPart) streamingDeltaQueue.reset();
  setState(storePath('messages', retainedMessages));
  if (removedStreamingPart) {
    setState(storePath('streamingPartId', null));
    setState(storePath('streamingText', ''));
  }
  messageIndex.invalidate();
  recordSettledAssistantMarkers(retainedMessages);
  return () => restorePrunedSessionMessages(previousMessages, removedMessageKeys);
}

function restorePrunedSessionMessages(
  previousMessages: MessageEntry[],
  removedMessageKeys: ReadonlySet<string>
) {
  flushPendingStreamingDeltas();
  const currentByKey = new Map(
    state.messages.map((entry) => [getMessageEntryKey(entry), entry] as const)
  );
  const restored: MessageEntry[] = [];
  const consumed = new Set<string>();

  for (const previous of previousMessages) {
    const key = getMessageEntryKey(previous);
    const current = currentByKey.get(key);
    if (current) {
      restored.push(current);
      consumed.add(key);
    } else if (removedMessageKeys.has(key)) {
      restored.push(previous);
      consumed.add(key);
    }
  }
  for (const current of state.messages) {
    if (!consumed.has(getMessageEntryKey(current))) restored.push(current);
  }

  setState(storePath('messages', restored));
  messageIndex.invalidate();
  recordSettledAssistantMarkers(restored);
}

export function removeMessagesForSessions(sessionIds: Iterable<string>) {
  flushPendingStreamingDeltas();
  const removedSessionIds = new Set(sessionIds);
  if (removedSessionIds.size === 0) return;

  const removedMessages = state.messages.filter((entry) =>
    removedSessionIds.has(entry.info.sessionID)
  );
  if (removedMessages.length === 0) return;
  const removedStreamingPart = removedMessages.some((entry) =>
    entry.parts.some((part) => part.id === state.streamingPartId)
  );
  if (removedStreamingPart) streamingDeltaQueue.reset();
  const retainedMessages = state.messages.filter(
    (entry) => !removedSessionIds.has(entry.info.sessionID)
  );
  setState(storePath('messages', retainedMessages));
  if (removedStreamingPart) {
    setState(storePath('streamingPartId', null));
    setState(storePath('streamingText', ''));
  }
  messageIndex.invalidate();
  recordSettledAssistantMarkers(retainedMessages);
}

function getMessageEntryKey(entry: MessageEntry) {
  return `${entry.info.sessionID}\0${entry.info.id}`;
}

export function setMessagesIncremental(
  incoming: MessageEntry[],
  options?: { preserveExtraParts?: boolean }
) {
  flushPendingStreamingDeltas();
  const mergeIncoming = (draft: AppState) => {
    const msgs = draft.messages;
    // Pagination passes the original store rows as an unchanged suffix. There is
    // nothing to reconcile or acknowledge in that suffix. Live text still needs
    // the normal merge to materialize any queued delta in the cached record.
    const added = incoming.length - msgs.length;
    if (
      added > 0 &&
      msgs.length > 0 &&
      !draft.streamingPartId &&
      pendingOptimisticUserMessageKeys.size === 0 &&
      msgs.every((entry, index) => entry === incoming[added + index])
    ) {
      const prefix = incoming.slice(0, added);
      for (const entry of prefix) recordProviderAuthSuccess(entry.info);
      msgs.unshift(...cloneMessageEntries(prefix));
      messageIndex.invalidate();
      return;
    }
    for (const message of incoming) recordProviderAuthSuccess(message.info);
    incoming = preserveMissingOptimisticUserMessages(msgs, incoming);
    const streamingSnapshot = getStreamingTextSnapshot(draft);
    streamingDeltaQueue.reset();
    draft.streamingPartId = null;
    draft.streamingText = '';
    if (msgs.length === 0 || incoming.length === 0) {
      const nextMessages = cloneMessageEntries(incoming);
      materializeStreamingText(nextMessages, streamingSnapshot);
      draft.messages = nextMessages;
      messageIndex.invalidate();
      return;
    }
    const insertion = getMessageInsertion(msgs, incoming);
    if (insertion) {
      reconcileMessageInsertion(msgs, incoming, insertion, options, streamingSnapshot);
      return;
    }
    const sharedPrefixLength = getSharedMessagePrefixLength(msgs, incoming);
    if (sharedPrefixLength === 0) {
      draft.messages = reconcileMessagesByIdentity(msgs, incoming, options, streamingSnapshot);
      messageIndex.invalidate();
      return;
    }
    let changed = false;
    for (let i = 0; i < incoming.length; i++) {
      const next = incoming[i]!;
      const currentEntry = msgs[i];
      if (
        currentEntry &&
        areMessageEntriesEquivalent(currentEntry, next) &&
        !hasExtraMessagePartsToPreserve(currentEntry, next, options) &&
        !hasStreamingTextToMaterialize(currentEntry, next, options, streamingSnapshot)
      ) {
        continue;
      }

      const nextEntry = mergeMessageEntry(currentEntry, next, options, streamingSnapshot);
      if (i < sharedPrefixLength) {
        if (!areMessageEntriesEquivalent(currentEntry!, nextEntry)) {
          msgs[i] = nextEntry;
          changed = true;
        }
        continue;
      }

      if (i < msgs.length) {
        if (!areMessageEntriesEquivalent(msgs[i]!, nextEntry)) {
          msgs[i] = nextEntry;
          changed = true;
        }
      } else {
        msgs.push(nextEntry);
        changed = true;
      }
    }
    if (msgs.length !== incoming.length) {
      msgs.length = incoming.length;
      changed = true;
    }
    if (changed) messageIndex.invalidate();
  };
  setState((draft) => {
    const interrupted = draft.streamingPartId ?? draft.interruptedStreamingPartId;
    mergeIncoming(draft);
    noteInterruptedStreamingPart(draft, interrupted);
  });
  recordSettledAssistantMarkers(incoming);
}

/**
 * A history merge ends the live stream even when its text is still arriving. Remember a text part
 * of an unfinished reply, so the transcript does not treat it as settled until its stream resumes,
 * the part is replaced in full, or its reply ends.
 */
function noteInterruptedStreamingPart(draft: AppState, partId: string | null) {
  draft.interruptedStreamingPartId =
    partId && !draft.streamingPartId && isUnfinishedReplyTextPart(draft.messages, partId)
      ? partId
      : null;
}

function isUnfinishedReplyTextPart(messages: readonly MessageEntry[], partId: string) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const { info, parts } = messages[index]!;
    const part = parts.find((candidate) => candidate.id === partId);
    if (!part) continue;
    return (
      part.type === 'text' &&
      part.time?.end === undefined &&
      info.role === 'assistant' &&
      info.time.completed === undefined &&
      !info.error
    );
  }
  return false;
}

function reconcileMessagesByIdentity(
  currentMessages: MessageEntry[],
  incoming: MessageEntry[],
  options: { preserveExtraParts?: boolean } | undefined,
  streamingSnapshot: StreamingTextSnapshot
) {
  const currentByKey = new Map(
    currentMessages.map((entry) => [getMessageEntryKey(entry), entry] as const)
  );
  const nextMessages = incoming.map((next) => {
    const current = currentByKey.get(getMessageEntryKey(next));
    if (
      current &&
      areMessageEntriesEquivalent(current, next) &&
      !hasExtraMessagePartsToPreserve(current, next, options) &&
      !hasStreamingTextToMaterialize(current, next, options, streamingSnapshot)
    ) {
      return current;
    }
    return mergeMessageEntry(current, next, options, streamingSnapshot);
  });

  return nextMessages;
}

function getMessageInsertion(current: MessageEntry[], incoming: MessageEntry[]) {
  const count = incoming.length - current.length;
  if (count <= 0) return null;

  let index = 0;
  while (index < current.length && sameMessageIdentity(current[index], incoming[index])) index += 1;
  for (let currentIndex = index; currentIndex < current.length; currentIndex += 1) {
    if (!sameMessageIdentity(current[currentIndex], incoming[currentIndex + count])) return null;
  }
  return { count, index };
}

function sameMessageIdentity(left: MessageEntry | undefined, right: MessageEntry | undefined) {
  return (
    !!left &&
    !!right &&
    left.info.id === right.info.id &&
    left.info.sessionID === right.info.sessionID
  );
}

function reconcileMessageInsertion(
  msgs: MessageEntry[],
  incoming: MessageEntry[],
  insertion: { count: number; index: number },
  options: { preserveExtraParts?: boolean } | undefined,
  streamingSnapshot: StreamingTextSnapshot
) {
  const inserted = incoming
    .slice(insertion.index, insertion.index + insertion.count)
    .map((entry) => mergeMessageEntry(undefined, entry, options, streamingSnapshot));
  msgs.splice(insertion.index, 0, ...inserted);

  for (let index = 0; index < incoming.length; index += 1) {
    if (index >= insertion.index && index < insertion.index + insertion.count) continue;
    const currentEntry = msgs[index]!;
    const next = incoming[index]!;
    if (
      areMessageEntriesEquivalent(currentEntry, next) &&
      !hasExtraMessagePartsToPreserve(currentEntry, next, options) &&
      !hasStreamingTextToMaterialize(currentEntry, next, options, streamingSnapshot)
    ) {
      continue;
    }
    msgs[index] = mergeMessageEntry(currentEntry, next, options, streamingSnapshot);
  }
  messageIndex.invalidate();
}

function preserveMissingOptimisticUserMessages(current: MessageEntry[], incoming: MessageEntry[]) {
  const incomingKeys = new Set(
    incoming.map((entry) => {
      const key = getPendingOptimisticUserMessageKey(entry.info.sessionID, entry.info.id);
      pendingOptimisticUserMessageKeys.delete(key);
      return key;
    })
  );
  const pending = current.filter(
    (entry) =>
      (isOptimisticUserMessage(entry) || isPendingOptimisticUserMessage(entry)) &&
      !isOptimisticUserMessageId(entry.info.id) &&
      !incomingKeys.has(getPendingOptimisticUserMessageKey(entry.info.sessionID, entry.info.id))
  );
  return pending.length > 0 ? [...incoming, ...pending] : incoming;
}

export function hasSettledLatestAssistantMessage(
  sessionId: string,
  messages: MessageEntry[] = state.messages
) {
  const latest = getLatestMessageEntryForSession(sessionId, messages);
  return (
    latest?.info.role === 'assistant' &&
    (!!latest.info.error || !!latest.info.time.completed) &&
    !hasRunningToolPart(latest.parts)
  );
}

function recordSettledAssistantMarkers(messages: MessageEntry[]) {
  const settledMessages = getSettledLatestAssistantMessages(messages);
  if (settledMessages.size === 0) return;

  // A session and its history can be published in the same tick.
  const activeSessionId = readLatestActiveSessionId();
  for (const [sessionId, message] of settledMessages) {
    if (message.error) continue;
    if (activeSessionId === sessionId && !sessionListOwnsComposer() && isViewAttended()) {
      markSessionSeen(sessionId, message.time.completed);
    } else {
      markSessionResponseCompleted(sessionId, message.time.completed);
    }
  }
}

function getSettledLatestAssistantMessages(messages: MessageEntry[]) {
  const latestBySession = new Map<string, MessageEntry>();
  for (const entry of messages) {
    latestBySession.set(entry.info.sessionID, entry);
  }

  const settled = new Map<string, AssistantMessage>();
  for (const [sessionId, entry] of latestBySession) {
    const message = entry.info;
    if (message.role !== 'assistant') continue;
    if (!message.error && !message.time.completed) continue;
    if (hasRunningToolPart(entry.parts)) continue;
    settled.set(sessionId, message);
  }
  return settled;
}

function getLatestMessageEntryForSession(sessionId: string, messages: MessageEntry[]) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const entry = messages[index];
    if (entry?.info.sessionID === sessionId) return entry;
  }
  return null;
}

function hasRunningToolPart(parts: Part[]) {
  return parts.some((part) => part.type === 'tool' && part.state.status === 'running');
}

/**
 * A history read can introduce text whose deltas are still queued behind it. No earlier delta
 * created the part here, so count the queue from the start of the text instead of appending it.
 */
function countDeltasOfIntroducedText(
  current: MessageEntry | undefined,
  next: MessageEntry,
  streamingSnapshot: StreamingTextSnapshot | undefined
) {
  if (next.info.role !== 'assistant') return;
  // A different message at this position can already be known at another one.
  if (current && current.info.id !== next.info.id) return;
  // Settled replies loaded whole, such as older history, have no deltas left to count.
  if (!current && next.info.time.completed !== undefined) return;
  for (const part of next.parts) {
    if (!isStreamingTextPart(part) || !part.text || part.id === streamingSnapshot?.partId) continue;
    if (current?.parts.some((candidate) => candidate.id === part.id)) continue;
    const introduced: StreamingTextPart = part;
    introduced[nextDeltaOffset] = 0;
  }
}

function mergeMessageEntry(
  current: MessageEntry | undefined,
  incoming: MessageEntry,
  options?: { preserveExtraParts?: boolean },
  streamingSnapshot?: StreamingTextSnapshot
) {
  const next = cloneValue(incoming);
  countDeltasOfIntroducedText(current, next, streamingSnapshot);
  if (!current || current.info.id !== incoming.info.id) {
    materializeStreamingTextInEntry(next, streamingSnapshot ?? null);
    return next;
  }

  preserveLongerToolExecutionTimes(current, next);
  preserveCompletionState(current, next);
  preserveOptimisticImageFileParts(current, next, options?.preserveExtraParts);
  const history =
    incoming.info.role === 'assistant'
      ? {
          stream: streamingSnapshot ?? null,
          final: incoming.info.time.completed !== undefined && !options?.preserveExtraParts,
        }
      : undefined;
  if ((!options?.preserveExtraParts && !history) || current.parts.length === 0) {
    materializeStreamingTextInEntry(next, streamingSnapshot ?? null);
    return next;
  }

  const currentPartById = new Map(current.parts.map((part) => [part.id, part]));
  for (let index = 0; index < next.parts.length; index += 1) {
    const part = next.parts[index]!;
    if (options?.preserveExtraParts || isStreamingTextPart(part)) {
      next.parts[index] = mergePartUpdate(currentPartById.get(part.id), part, history);
    }
  }

  if (!options?.preserveExtraParts) {
    if (!history?.final) materializeStreamingTextInEntry(next, streamingSnapshot ?? null);
    return next;
  }
  const incomingPartIds = new Set(next.parts.map((part) => part.id));
  const combinedTextIds = getCombinedOptimisticTextPartIds(current, next.parts);
  const matchedOptimisticPartIndexes = new Set<number>();
  for (const part of current.parts) {
    if (isOptimisticImageFilePart(part)) continue;
    if (incomingPartIds.has(part.id)) continue;
    if (combinedTextIds?.has(part.id)) continue;
    if (current.info.role === 'user' && isLocalOptimisticPartId(part.id, current.info.id)) {
      const matchIndex = next.parts.findIndex(
        (incomingPart, index) =>
          !matchedOptimisticPartIndexes.has(index) && areMatchingOptimisticParts(part, incomingPart)
      );
      if (matchIndex !== -1) {
        matchedOptimisticPartIndexes.add(matchIndex);
        continue;
      }
    }
    next.parts.push(cloneValue(part));
  }

  materializeStreamingTextInEntry(next, streamingSnapshot ?? null);
  return next;
}

function preserveOptimisticImageFileParts(
  current: MessageEntry | undefined,
  next: MessageEntry,
  preserveExtraParts = false
) {
  if (!current || current.info.role !== 'user' || next.info.role !== 'user') return;
  const pending = current.parts.filter(isOptimisticImageFilePart);
  if (!pending.length) return;
  const knownIds = new Set(
    current.parts.filter((part) => !isOptimisticImageFilePart(part)).map((part) => part.id)
  );
  const replacements = new Map<string, Part>();
  const unmatched: Part[] = [];
  for (const canonical of next.parts.filter(isImageFilePart)) {
    // An already acknowledged image cannot consume another pending attachment on a stale refresh.
    if (isOptimisticImageFilePart(canonical) || knownIds.has(canonical.id)) continue;
    const match = pending.find(
      (part) => !replacements.has(part.id) && areMatchingImageFileParts(part, canonical)
    );
    if (match) replacements.set(match.id, canonical);
    else unmatched.push(canonical);
  }
  // Reserve exact matches before using order for servers that rewrite filenames or MIME types.
  for (const canonical of unmatched) {
    const match = pending.find((part) => !replacements.has(part.id));
    if (match) replacements.set(match.id, canonical);
  }
  const incoming = new Map(next.parts.filter(isImageFilePart).map((part) => [part.id, part]));
  const ordered: Part[] = [];
  for (const part of current.parts.filter(isImageFilePart)) {
    const replacement = replacements.get(part.id) ?? incoming.get(part.id);
    if (replacement) {
      ordered.push(replacement);
      incoming.delete(replacement.id);
      incoming.delete(part.id);
    } else if (isOptimisticImageFilePart(part) || preserveExtraParts) {
      ordered.push(cloneValue(part));
    }
  }
  ordered.push(...incoming.values());
  // Keep image slots in their original order without changing the ordering of other part types.
  let imageIndex = 0;
  next.parts = next.parts.flatMap((part) => {
    if (!isImageFilePart(part)) return [part];
    const replacement = ordered[imageIndex++];
    return replacement ? [replacement] : [];
  });
  next.parts.push(...ordered.slice(imageIndex));
}

function removeAcknowledgedOptimisticImageFilePart(entry: MessageEntry, incoming: Part) {
  if (
    entry.info.role !== 'user' ||
    !isImageFilePart(incoming) ||
    isOptimisticImageFilePart(incoming)
  ) {
    return -1;
  }
  const matchingIndex = entry.parts.findIndex(
    (part) => isOptimisticImageFilePart(part) && areMatchingImageFileParts(part, incoming)
  );
  const index =
    matchingIndex !== -1
      ? matchingIndex
      : entry.parts.findIndex((part) => isOptimisticImageFilePart(part));
  if (index === -1) return -1;
  entry.parts.splice(index, 1);
  messageIndex.invalidate();
  return index;
}

function isImageFilePart(part: Part): part is Extract<Part, { type: 'file' }> {
  return part.type === 'file' && part.mime.startsWith('image/');
}

function isOptimisticImageFilePart(part: Part): boolean {
  return (
    isImageFilePart(part) &&
    (part.id.includes('-optimistic-file-') || isLocalOptimisticPartId(part.id, part.messageID))
  );
}

function getOptimisticImagePartId(messageId: string, index: number) {
  return `${messageId}-optimistic-file-${index}`;
}

function areMatchingImageFileParts(left: Part, right: Part) {
  return isImageFilePart(left) && isImageFilePart(right) && areMatchingFileParts(left, right);
}

// The extension projects canonical file URLs to deferred content, so named files match by name.
function areMatchingFileParts(left: Part, right: Part) {
  if (left.type !== 'file' || right.type !== 'file') return false;
  if (left.mime !== right.mime || left.filename !== right.filename) return false;
  return (
    left.url === right.url ||
    (Boolean(left.filename) &&
      (left.url.startsWith('varro-content:') || right.url.startsWith('varro-content:')))
  );
}

function preserveCompletionState(current: MessageEntry | undefined, next: MessageEntry) {
  if (!current || current.info.role !== 'assistant' || next.info.role !== 'assistant') return;
  if (next.info.time.completed === undefined && current.info.time.completed !== undefined) {
    next.info.time = { ...next.info.time, completed: current.info.time.completed };
  }
  if (!next.info.error && current.info.error) {
    next.info.error = current.info.error;
  }
}

function preserveLongerToolExecutionTimes(current: MessageEntry | undefined, next: MessageEntry) {
  if (!current?.parts.length) return;

  const currentToolParts = new Map<string, Extract<Part, { type: 'tool' }>>();
  for (const part of current.parts) {
    if (part.type === 'tool') currentToolParts.set(part.id, part);
  }
  if (currentToolParts.size === 0) return;

  for (let index = 0; index < next.parts.length; index += 1) {
    const incomingPart = next.parts[index]!;
    if (incomingPart.type !== 'tool') continue;
    const currentPart = currentToolParts.get(incomingPart.id);
    if (!currentPart || currentPart.callID !== incomingPart.callID) continue;

    const currentDuration = getToolStateDurationMs(currentPart.state);
    const incomingDuration = getToolStateDurationMs(incomingPart.state);
    if (
      currentDuration === null ||
      incomingDuration === null ||
      currentDuration <= incomingDuration
    ) {
      continue;
    }
    if (currentPart.state.status === 'completed' && incomingPart.state.status === 'completed') {
      next.parts[index] = {
        ...incomingPart,
        state: { ...incomingPart.state, time: currentPart.state.time },
      };
      continue;
    }

    if (currentPart.state.status === 'error' && incomingPart.state.status === 'error') {
      next.parts[index] = {
        ...incomingPart,
        state: { ...incomingPart.state, time: currentPart.state.time },
      };
    }
  }
}

function getToolStateDurationMs(toolState: Extract<Part, { type: 'tool' }>['state']) {
  if (toolState.status !== 'completed' && toolState.status !== 'error') return null;
  return Math.max(0, toolState.time.end - toolState.time.start);
}

function getStreamingTextSnapshot(source = state): StreamingTextSnapshot {
  return source.streamingPartId
    ? { partId: source.streamingPartId, text: source.streamingText }
    : null;
}

function materializeStreamingText(
  entries: MessageEntry[],
  streamingSnapshot: StreamingTextSnapshot
) {
  if (!streamingSnapshot) return;
  for (const entry of entries) {
    materializeStreamingTextInEntry(entry, streamingSnapshot);
  }
}

function materializeStreamingTextInEntry(
  entry: MessageEntry,
  streamingSnapshot: StreamingTextSnapshot
) {
  if (!streamingSnapshot) return;
  for (let index = 0; index < entry.parts.length; index += 1) {
    const part = entry.parts[index]!;
    if (part.id !== streamingSnapshot.partId) continue;
    const nextPart = materializeStreamingTextInPart(part, streamingSnapshot);
    if (nextPart !== part) entry.parts[index] = nextPart;
    return;
  }
}

function materializeStreamingTextInPart<T extends Part>(
  part: T,
  streamingSnapshot: StreamingTextSnapshot
): T {
  if (!streamingSnapshot || part.id !== streamingSnapshot.partId) return part;
  if (!isStreamingTextPart(part)) return part;
  if (!shouldUseStreamingText(part.text, streamingSnapshot.text)) return part;
  if (part.text === streamingSnapshot.text) return part;
  return { ...part, text: streamingSnapshot.text };
}

function hasStreamingTextToMaterialize(
  current: MessageEntry | undefined,
  incoming: MessageEntry,
  options: { preserveExtraParts?: boolean } | undefined,
  streamingSnapshot: StreamingTextSnapshot
) {
  if (!streamingSnapshot) return false;

  const incomingPart = incoming.parts.find((part) => part.id === streamingSnapshot.partId);
  if (incomingPart) {
    return (
      isStreamingTextPart(incomingPart) &&
      incomingPart.text !== streamingSnapshot.text &&
      shouldUseStreamingText(incomingPart.text, streamingSnapshot.text)
    );
  }

  if (!current || !options?.preserveExtraParts) return false;
  const currentPart = current.parts.find((part) => part.id === streamingSnapshot.partId);
  return (
    !!currentPart &&
    isStreamingTextPart(currentPart) &&
    currentPart.text !== streamingSnapshot.text &&
    shouldUseStreamingText(currentPart.text, streamingSnapshot.text)
  );
}

function isStreamingTextPart(part: Part): part is StreamingTextPart {
  return part.type === 'text' || part.type === 'reasoning';
}

function hasExtraMessagePartsToPreserve(
  current: MessageEntry,
  incoming: MessageEntry,
  options?: { preserveExtraParts?: boolean }
) {
  if (!options?.preserveExtraParts || current.parts.length <= incoming.parts.length) return false;

  const incomingPartIds = new Set(incoming.parts.map((part) => part.id));
  return current.parts.some((part) => !incomingPartIds.has(part.id));
}

function cloneMessageEntries(entries: MessageEntry[]) {
  return entries.map((entry) => cloneValue(entry));
}

function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) {
    // SAFETY: The surrounding shape or discriminator check establishes the T contract used below.
    return value.map((item) => cloneValue(item)) as T;
  }
  if (value && isObject(value)) {
    const copy = Object.fromEntries(
      // SAFETY: The surrounding shape or discriminator check establishes the UnknownRecord contract used below.
      Object.entries(value as UnknownRecord).map(([key, entry]) => [key, cloneValue(entry)])
    );
    // Clones of retained parts (for example, a stale page omitting a live part)
    // keep the event cursor. JSON history has no such symbol.
    if (nextDeltaOffset in value)
      Object.assign(copy, { [nextDeltaOffset]: value[nextDeltaOffset] });
    // SAFETY: Each property of the source record was copied recursively.
    return copy as T;
  }
  return value;
}

export type MessageLookup = {
  byId: ReadonlyMap<string, MessageEntry>;
  bySessionId: ReadonlyMap<string, readonly MessageEntry[]>;
};

let cachedMessageLookupMessages: MessageEntry[] | null = null;
let cachedMessageLookupVersion = -1;
let cachedMessageLookup: MessageLookup = { byId: new Map(), bySessionId: new Map() };

/**
 * First occurrence of each message and each session's messages in transcript order, shared by
 * components that would otherwise scan every message. Rebuilt on structural message changes.
 */
export function getMessageLookup(): MessageLookup {
  const messages = state.messages;
  const version = messageStructureVersion();
  if (cachedMessageLookupMessages === messages && cachedMessageLookupVersion === version) {
    return cachedMessageLookup;
  }
  // The collection and structural version above own invalidation, not whichever caller
  // happens to populate the cache first.
  const lookup = untrack(() => {
    const byId = new Map<string, MessageEntry>();
    const bySessionId = new Map<string, MessageEntry[]>();
    for (const entry of messages) {
      if (!byId.has(entry.info.id)) byId.set(entry.info.id, entry);
      const sessionMessages = bySessionId.get(entry.info.sessionID);
      if (sessionMessages) sessionMessages.push(entry);
      else bySessionId.set(entry.info.sessionID, [entry]);
    }
    return { byId, bySessionId };
  });
  cachedMessageLookupMessages = messages;
  cachedMessageLookupVersion = version;
  cachedMessageLookup = lookup;
  return cachedMessageLookup;
}

export function getChildRunsByParentId(
  messages: MessageEntry[]
): Map<string, Array<MessageEntry<AssistantMessage>>> {
  if (
    messages === state.messages &&
    cachedChildRunsByParentIdMessages === messages &&
    cachedChildRunsByParentIdVersion === messageStructureVersion()
  ) {
    return cachedChildRunsByParentId;
  }

  const map = new Map<string, Array<MessageEntry<AssistantMessage>>>();
  for (const entry of messages) {
    if (entry.info.role !== 'assistant') continue;
    // SAFETY: The surrounding shape or discriminator check establishes the AssistantMessage contract used below.
    const a = entry.info as AssistantMessage;
    if (a.mode !== 'subagent') continue;
    const children = map.get(a.parentID);
    const assistantEntry: MessageEntry<AssistantMessage> = { info: a, parts: entry.parts };
    if (children) children.push(assistantEntry);
    else map.set(a.parentID, [assistantEntry]);
  }
  for (const children of map.values()) {
    children.sort((a, b) => a.info.time.created - b.info.time.created);
  }

  if (messages === state.messages) {
    cachedChildRunsByParentIdMessages = messages;
    cachedChildRunsByParentIdVersion = messageStructureVersion();
    cachedChildRunsByParentId = map;
  }

  return map;
}
