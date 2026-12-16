import { createEffect, createMemo, createSignal, type Accessor, type Setter } from 'solid-js';
import { state, requestMessageListScrollToBottom, getSessionTreeRootId } from '../../lib/state';
import { isAssistantActivityPartRunning } from '../../lib/assistant-activity';
import type { MessageEntry, Part, ToolPart } from '../../types';
import {
  buildPermissionRequestLookup,
  buildQuestionRequestLookup,
  samePermissionMatch,
  sameToolCallLookup,
  getToolCallLookupKey,
} from '../../lib/tool-call-matching';
import {
  reconcilePendingPermissionSequence,
  type PendingPermissionSequence,
} from './pending-prompts';
import { isRecord, isString } from '../../lib/runtime-values';
import { readStored, STORAGE_KEYS, writeStored } from '../../lib/state-storage';
import type { createSegments } from './transcript-segments';
import type { createResponseStatus } from './response-status';

type RejectedCall = Pick<ToolPart, 'sessionID' | 'messageID' | 'callID'>;

const MAX_RESTORED_REJECTIONS = 128;

function readRejectedCalls(): RejectedCall[] {
  const stored = readStored<unknown>(STORAGE_KEYS.rejectedToolCalls);
  if (!Array.isArray(stored)) return [];
  const calls: RejectedCall[] = [];
  for (const item of stored.slice(-MAX_RESTORED_REJECTIONS)) {
    if (!isRecord(item)) continue;
    const { sessionID, messageID, callID } = item;
    if (isString(sessionID) && isString(messageID) && isString(callID)) {
      calls.push({ sessionID, messageID, callID });
    }
  }
  return calls;
}
interface RequestsOptions {
  segments: Pick<ReturnType<typeof createSegments>, 'messageIndexById'>;
  responseStatus: Pick<
    ReturnType<typeof createResponseStatus>,
    | 'structurallyTrailingFinalResponseCandidateMessageId'
    | 'trailingFinalResponseMessageId'
    | 'trailingTurnInProgress'
    | 'loadingRowEligible'
  >;
  autoScroll: Accessor<boolean>;
  readonly pinnedToBottom: boolean;
  setReserveLoadingRow: Setter<boolean>;
  trailingSummarySettled: Accessor<boolean>;
  setTrailingSummarySettled: Setter<boolean>;
  trailingSummaryOwner: Accessor<{ sessionId: string; messageId: string } | null>;
  setTrailingSummaryOwner: Setter<{ sessionId: string; messageId: string } | null>;
  messages: Accessor<MessageEntry[]>;
}

export function createRequests(host: RequestsOptions) {
  const {
    autoScroll,
    setReserveLoadingRow,
    trailingSummarySettled,
    setTrailingSummarySettled,
    trailingSummaryOwner,
    setTrailingSummaryOwner,
    messages,
  } = host;
  const { messageIndexById } = host.segments;
  const {
    structurallyTrailingFinalResponseCandidateMessageId,
    trailingFinalResponseMessageId,
    trailingTurnInProgress,
    loadingRowEligible,
  } = host.responseStatus;

  const pendingPermissionSequence = createMemo<PendingPermissionSequence>((previous) =>
    reconcilePendingPermissionSequence(previous, state.permissions, state.activeSessionId)
  );
  createEffect(
    () => pendingPermissionSequence().activePermission?.id ?? null,
    (permissionId, previous) => {
      if (!permissionId || previous === undefined || permissionId === previous) return;

      queueMicrotask(() => {
        if (
          pendingPermissionSequence().activePermission?.id !== permissionId ||
          (!autoScroll() && !host.pinnedToBottom)
        ) {
          return;
        }
        requestMessageListScrollToBottom();
      });
    }
  );
  const activeSessionRootId = createMemo(
    () => getSessionTreeRootId(state.activeSessionId) || state.activeSessionId
  );

  createEffect(
    () => {
      const sessionId = state.activeSessionId;
      const owner = trailingSummaryOwner();
      const ownerMatchesCurrentResponse =
        !trailingTurnInProgress() &&
        owner &&
        owner.sessionId === sessionId &&
        owner.messageId === structurallyTrailingFinalResponseCandidateMessageId();
      if (ownerMatchesCurrentResponse)
        return { keepOwner: true as const, settled: trailingSummarySettled() };
      const messageId = trailingFinalResponseMessageId();
      const settled = !trailingTurnInProgress() && messageId !== null;
      const nextOwner = settled && sessionId && messageId ? { sessionId, messageId } : null;
      return {
        keepOwner: false as const,
        settled,
        nextOwner,
        releaseReserve: settled && !loadingRowEligible(),
      };
    },
    (next) => {
      if (next.keepOwner) {
        if (!next.settled) setTrailingSummarySettled(true);
        return;
      }
      setTrailingSummarySettled(next.settled);
      setTrailingSummaryOwner(next.nextOwner);
      if (next.releaseReserve) setReserveLoadingRow(false);
    }
  );

  const questionRequestsByToolCall = createMemo(
    () => buildQuestionRequestLookup(state.questions, activeSessionRootId()),
    { equals: (previous, next) => sameToolCallLookup(previous, next) }
  );
  const permissionRequestsByToolCall = createMemo(
    () => {
      const sequence = pendingPermissionSequence();
      return buildPermissionRequestLookup(
        state.permissions,
        activeSessionRootId(),
        sequence.position,
        sequence.total,
        sequence.activePermission?.id
      );
    },
    { equals: (previous, next) => sameToolCallLookup(previous, next, samePermissionMatch) }
  );

  function getQuestionRequestForTool(part: Extract<Part, { type: 'tool' }>) {
    if (state.messagesLoading) return null;
    const key = getToolCallLookupKey(activeSessionRootId(), part.messageID, part.callID);
    return key ? (questionRequestsByToolCall().get(key) ?? null) : null;
  }

  function getPermissionMatchForTool(part: Extract<Part, { type: 'tool' }>) {
    if (state.messagesLoading) return null;
    const key = getToolCallLookupKey(activeSessionRootId(), part.messageID, part.callID);
    return key ? (permissionRequestsByToolCall().get(key) ?? null) : null;
  }

  // Acknowledgement removes the prompt, but the tool can still be projected as running.
  // Keep just that call inline until its terminal update, even if its part object is replaced.
  const [rejectedCalls, setRejectedCalls] = createSignal(readRejectedCalls());
  // Restore before the first layout pass. A pending snapshot alone cannot distinguish
  // an approved tool from one waiting for its terminal rejection.
  createEffect(rejectedCalls, (calls, previous) => {
    if (!calls.length && !previous?.length) return;
    writeStored(
      STORAGE_KEYS.rejectedToolCalls,
      calls.length ? calls.slice(-MAX_RESTORED_REJECTIONS) : null
    );
  });
  function awaitingRejection(part: ToolPart) {
    return (
      isAssistantActivityPartRunning(part) &&
      rejectedCalls().some(
        (call) =>
          call.sessionID === part.sessionID &&
          call.messageID === part.messageID &&
          call.callID === part.callID
      )
    );
  }
  createEffect(
    () => {
      const calls = rejectedCalls();
      if (!calls.length || state.messagesLoading || !state.activeSessionId || !messages().length)
        return null;
      const pending = calls.filter((call) => {
        const index = messageIndexById().get(call.messageID);
        const entry = index === undefined ? undefined : messages()[index];
        return (
          entry?.info.sessionID === call.sessionID &&
          entry.parts.some(
            (part) =>
              part.type === 'tool' &&
              part.callID === call.callID &&
              isAssistantActivityPartRunning(part)
          )
        );
      });
      return pending.length === calls.length ? null : pending;
    },
    (pending) => {
      if (pending) setRejectedCalls(pending);
    }
  );
  return {
    pendingPermissionSequence,
    activeSessionRootId,
    questionRequestsByToolCall,
    permissionRequestsByToolCall,
    getQuestionRequestForTool,
    getPermissionMatchForTool,
    setRejectedCalls,
    awaitingRejection,
  };
}
