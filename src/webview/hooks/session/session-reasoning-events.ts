import { serverEvents } from '../../lib/client';
import { sessionStore } from '../../lib/stores/session-store';
import { uiStore } from '../../lib/stores/ui-store';
import type { MessageSyncOptions } from '../../lib/message-window';
import type { MessageEntry } from '../../types';
import { isNumber } from '../../../shared/type-utils';
import { getEventString, latestAssistantMessageForSession } from './session-event-utils';

type ReasoningEventContext = {
  getMessages(): MessageEntry[];
  syncSessionMessages(sessionId: string, options?: MessageSyncOptions): Promise<void>;
  /** The message load that other events of this session already started. */
  pendingMessageSync?(sessionId: string): Promise<void | boolean | object> | undefined;
  logError(context: string, cause: unknown): void;
  isSessionInActiveTree(sessionId: string | null | undefined): boolean;
  markSessionProgress(sessionId: string): void;
  ignoreStaleProgressForCompletedMessage(sessionId: string, messageId: string): boolean;
  ignoreStaleProgressAfterFinishedAssistant(sessionId: string): boolean;
  recordSessionMessageSnapshotMutation(sessionId: string): void;
};

export function registerReasoningEventHandlers(ctx: ReasoningEventContext): Array<() => void> {
  // An explicit owner may not be loaded yet. Fetch it rather than attaching its
  // reasoning to the previous step while the transcript catches up.
  const findReasoningMessage = (sessionId: string, assistantMessageID?: string) => {
    if (assistantMessageID) {
      const named = ctx
        .getMessages()
        .find(
          (entry) =>
            entry.info.id === assistantMessageID &&
            entry.info.sessionID === sessionId &&
            entry.info.role === 'assistant'
        );
      return named ?? null;
    }
    return latestAssistantMessageForSession(ctx.getMessages(), sessionId);
  };
  const ensureReasoningPart = (
    sessionId: string,
    reasoningId: string,
    assistantMessageID?: string
  ) => {
    const message = findReasoningMessage(sessionId, assistantMessageID);
    if (!message) return null;
    if (!message.parts.some((part) => part.id === reasoningId)) {
      sessionStore.upsertPart({
        id: reasoningId,
        sessionID: sessionId,
        messageID: message.info.id,
        type: 'reasoning',
        text: '',
        time: { start: message.info.time.created },
      });
    }
    return message.info.id;
  };
  const loadReasoningMessage = async (sessionId: string, assistantMessageID?: string) => {
    if (!assistantMessageID) return ctx.syncSessionMessages(sessionId);
    // The step's start usually requested its message a moment ago. A second load would
    // only bring the same messages again.
    await ctx.pendingMessageSync?.(sessionId)?.catch(() => {});
    if (findReasoningMessage(sessionId, assistantMessageID)) return;
    // A named message that is missing belongs to a step that just started.
    await ctx.syncSessionMessages(sessionId, { newestOnly: true });
  };
  const recovering = new Map<string, Array<(messageID: string) => void>>();
  const withReasoningMessage = (
    sessionId: string,
    reasoningId: string,
    apply: (messageID: string) => void,
    assistantMessageID?: string
  ) => {
    const key = `${sessionId}:${assistantMessageID ?? ''}:${reasoningId}`;
    const pending = recovering.get(key);
    if (pending) {
      pending.push(apply);
      return;
    }
    const messageID = ensureReasoningPart(sessionId, reasoningId, assistantMessageID);
    if (messageID) {
      apply(messageID);
      return;
    }
    const events = [apply];
    recovering.set(key, events);
    void loadReasoningMessage(sessionId, assistantMessageID)
      .then(() => {
        recovering.delete(key);
        if (!ctx.isSessionInActiveTree(sessionId)) return;
        const syncedMessageID = ensureReasoningPart(sessionId, reasoningId, assistantMessageID);
        if (!syncedMessageID) return;
        sessionStore.beginReasoningReplay(syncedMessageID, reasoningId);
        for (const event of events) event(syncedMessageID);
      })
      .catch((err) => {
        recovering.delete(key);
        ctx.logError('syncSessionMessages', err);
      });
  };

  // Marks progress unless the event belongs to an assistant message that already finished.
  const acceptSessionProgress = (sessionID: string, assistantMessageID: string | undefined) => {
    if (
      assistantMessageID &&
      ctx.ignoreStaleProgressForCompletedMessage(sessionID, assistantMessageID)
    ) {
      return false;
    }
    if (!assistantMessageID && ctx.ignoreStaleProgressAfterFinishedAssistant(sessionID)) {
      return false;
    }
    ctx.markSessionProgress(sessionID);
    return true;
  };

  const cleanups: Array<() => void> = [];

  cleanups.push(
    serverEvents.on('session.next.reasoning.started', (data) => {
      const p = data.properties;
      const sessionID = getEventString(p, 'sessionID');
      const reasoningID = getEventString(p, 'reasoningID');
      const assistantMessageID = getEventString(p, 'assistantMessageID');
      if (!sessionID || !acceptSessionProgress(sessionID, assistantMessageID)) return;
      if (!reasoningID || !ctx.isSessionInActiveTree(sessionID)) return;
      uiStore.markLoadingActivity();
      withReasoningMessage(
        sessionID,
        reasoningID,
        () => ctx.recordSessionMessageSnapshotMutation(sessionID),
        assistantMessageID
      );
    })
  );

  cleanups.push(
    serverEvents.on('session.next.reasoning.delta', (data) => {
      const p = data.properties;
      const sessionID = getEventString(p, 'sessionID');
      const reasoningID = getEventString(p, 'reasoningID');
      const assistantMessageID = getEventString(p, 'assistantMessageID');
      const delta = getEventString(p, 'delta') || getEventString(p, 'text');
      if (!sessionID || !acceptSessionProgress(sessionID, assistantMessageID)) return;
      if (!reasoningID || !delta || !ctx.isSessionInActiveTree(sessionID)) return;
      uiStore.markLoadingActivity();
      withReasoningMessage(
        sessionID,
        reasoningID,
        (messageID) => {
          ctx.recordSessionMessageSnapshotMutation(sessionID);
          sessionStore.applyMessagePartDelta(
            messageID,
            reasoningID,
            delta,
            sessionID,
            'text',
            'reasoning'
          );
        },
        assistantMessageID
      );
    })
  );

  cleanups.push(
    serverEvents.on('session.next.reasoning.ended', (data) => {
      const p = data.properties;
      const sessionID = getEventString(p, 'sessionID');
      const reasoningID = getEventString(p, 'reasoningID');
      const assistantMessageID = getEventString(p, 'assistantMessageID');
      if (!sessionID) return;
      const accepted = acceptSessionProgress(sessionID, assistantMessageID);
      if (!reasoningID || !ctx.isSessionInActiveTree(sessionID)) return;
      // The message can finish before its thought does. Settle that thought without reviving the
      // session, or it stays in its live presentation.
      if (
        !accepted &&
        !findReasoningMessage(sessionID, assistantMessageID)?.parts.some(
          (part) =>
            part.id === reasoningID && part.type === 'reasoning' && part.time.end === undefined
        )
      )
        return;
      if (accepted) uiStore.markLoadingActivity();
      const text = getEventString(p, 'text');
      withReasoningMessage(
        sessionID,
        reasoningID,
        (messageID) => {
          ctx.recordSessionMessageSnapshotMutation(sessionID);
          const message = ctx.getMessages().find((entry) => entry.info.id === messageID);
          const existing = message?.parts.find((part) => part.id === reasoningID);
          const reasoning = existing?.type === 'reasoning' ? existing : undefined;
          sessionStore.upsertPart({
            id: reasoningID,
            sessionID,
            messageID,
            type: 'reasoning',
            text: text || reasoning?.text || '',
            time: {
              start: reasoning?.time.start ?? message?.info.time.created ?? Date.now(),
              end: isNumber(p?.timestamp) ? p.timestamp : Date.now(),
            },
          });
        },
        assistantMessageID
      );
    })
  );

  return cleanups;
}
