import type { Accessor } from 'solid-js';
import { createMemo, createSignal } from 'solid-js';
import { state } from '../../lib/state';
import { resumeSteering } from '../../hooks/useOpenCode';
import { setError } from '../../lib/app-state';
import { parseUserMessageContent } from '../../lib/user-message-content';
import { logError } from '../../lib/log';
import { isPendingComposerMessage } from '../../lib/message-steering';
import { steeringQueuedMessageIds } from './queued-steer';
import {
  getChatAnnotationLabel,
  readChatAnnotationFilePart,
} from '../../../shared/chat-annotation';
import {
  getFollowupAttachmentLabel,
  readFollowupFilePart,
} from '../../../shared/followup-attachment';
import type { createContextUsage } from './context-usage';

interface SteeringOptions {
  usage: Pick<
    ReturnType<typeof createContextUsage>,
    'composerMessageSnapshots' | 'messagesBySession'
  >;
  ownsQueuedMessage: (item: (typeof state.queuedMessages)[number]) => boolean;
  composerSessionId: () => string | null;
  isComposerBusy: Accessor<boolean>;
  hasPendingApproval: () => boolean;
}
export function createQueuedSteering(options: SteeringOptions) {
  const { ownsQueuedMessage, composerSessionId, isComposerBusy, hasPendingApproval } = options;
  const { composerMessageSnapshots, messagesBySession } = options.usage;

  const queuedForSession = createMemo(() =>
    composerSessionId()
      ? state.queuedMessages.filter(
          (item) => item.sessionId === composerSessionId() && ownsQueuedMessage(item)
        )
      : []
  );

  const pendingSteersForSession = createMemo(() => {
    const steering = queuedForSession().filter((item) => steeringQueuedMessageIds().has(item.id));
    // Delivery is only checked while steering messages are queued.
    const deliveredIds =
      steering.length === 0
        ? new Set<string>()
        : new Set(
            composerMessageSnapshots()
              .filter((entry) => entry.info.role === 'user' && !entry.info.pendingDelivery)
              .map((entry) => entry.info.id)
          );
    const queued = steering.filter((item) => !deliveredIds.has(item.messageId ?? ''));
    const queuedMessageIds = new Set(queued.map((item) => item.messageId));
    const sessionId = composerSessionId();
    return [
      ...queued,
      ...((sessionId && messagesBySession().get(sessionId)) || [])
        .filter(
          (entry) =>
            entry.info.sessionID === composerSessionId() &&
            isPendingComposerMessage(entry.info) &&
            !queuedMessageIds.has(entry.info.id)
        )
        .map((entry) => {
          const parsed = parseUserMessageContent(entry.parts);
          const attachmentLabels: Record<string, string> = {};
          for (const part of parsed.fileParts) {
            const annotation = readChatAnnotationFilePart(part);
            const followup = readFollowupFilePart(part);
            if (annotation) {
              attachmentLabels[`@${part.filename}`] = getChatAnnotationLabel(annotation.note);
            } else if (followup) {
              attachmentLabels[`@${part.filename}`] = getFollowupAttachmentLabel(followup.title);
            }
          }
          return {
            id: entry.info.id,
            sessionId: entry.info.sessionID,
            originSessionID: entry.info.role === 'user' ? entry.info.originSessionID : undefined,
            pendingDelivery: entry.info.role === 'user' ? entry.info.pendingDelivery : undefined,
            text: parsed.messageTexts.join('\n'),
            attachmentLabels,
            imageCount: parsed.fileParts.filter((part) => part.mime.startsWith('image/')).length,
            attachmentCount:
              parsed.attachments.length +
              parsed.fileParts.filter((part) => !part.mime.startsWith('image/')).length,
          };
        }),
    ];
  });

  const [resumingSteering, setResumingSteering] = createSignal(false);
  const canResumeSteering = () =>
    !resumingSteering() &&
    !isComposerBusy() &&
    !state.messagesLoading &&
    !hasPendingApproval() &&
    state.messages.some(
      (entry) =>
        entry.info.sessionID === composerSessionId() &&
        entry.info.role === 'user' &&
        entry.info.pendingDelivery === 'steer'
    );
  async function resumePendingSteering() {
    const sessionId = composerSessionId();
    if (!sessionId || !canResumeSteering()) return;
    setResumingSteering(true);
    try {
      await resumeSteering(sessionId);
    } catch (err) {
      logError('resumePendingSteering', err);
      if (composerSessionId() === sessionId)
        setError(err instanceof Error ? err.message : 'Failed to resume steering');
    } finally {
      setResumingSteering(false);
    }
  }
  return { queuedForSession, pendingSteersForSession, canResumeSteering, resumePendingSteering };
}
