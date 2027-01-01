import { isSkippedPlanSession, state } from '../../lib/state';
import { isAssistantMessage } from '../../lib/message-metrics';
import { PLAN_IMPLEMENTATION_PROMPT } from '../../lib/plan-implementation';
import type { AssistantMessage, Message, Part } from '../../types';

export { isPlanImplementationMessage } from '../../lib/plan-implementation';

export function isPlanningAssistantMessage(info: AssistantMessage): boolean {
  return info.agent === 'plan';
}

export function buildPlanImplementationPrompt(parts: Part[]) {
  void parts;
  return PLAN_IMPLEMENTATION_PROMPT;
}

/** The prompt for a new chat that links the planning session instead of continuing it. */
export function buildLinkedPlanImplementationPrompt(sessionId: string) {
  return `session:${sessionId} Implement this plan from the linked planning session in the current workspace. Make the code changes instead of revising the plan.`;
}

export function buildPlanDocumentContent(parts: Part[]) {
  return parts
    .filter(
      (part): part is Extract<Part, { type: 'text' }> =>
        part.type === 'text' && !part.synthetic && !part.ignored
    )
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join('\n\n')
    .trim();
}

export function getLatestPlanImplementationMessageId(
  messages: Array<{ info: Message }>
): string | null {
  const lastMessage = messages[messages.length - 1]?.info;
  if (
    !lastMessage ||
    !isAssistantMessage(lastMessage) ||
    !isPlanningAssistantMessage(lastMessage)
  ) {
    return null;
  }

  return lastMessage.id;
}

export function shouldShowPlanImplementationAction(args: {
  hasBuildAgent: boolean;
  info: Message;
  latestPlanImplementationMessageId: string | null;
}) {
  if (
    !args.hasBuildAgent ||
    !isAssistantMessage(args.info) ||
    !isPlanningAssistantMessage(args.info) ||
    !!args.info.error
  ) {
    return false;
  }
  if (args.info.id !== args.latestPlanImplementationMessageId) {
    return false;
  }

  const session = state.sessions.find((item) => item.id === args.info.sessionID);
  return !session || !isSkippedPlanSession(args.info.sessionID, session.time.updated);
}

export function shouldShowPlanSkippedNotice(args: {
  info: Message;
  latestPlanImplementationMessageId: string | null;
}): boolean {
  if (
    !isAssistantMessage(args.info) ||
    !isPlanningAssistantMessage(args.info) ||
    !!args.info.error ||
    args.info.id !== args.latestPlanImplementationMessageId
  ) {
    return false;
  }

  const session = state.sessions.find((item) => item.id === args.info.sessionID);
  return !!session && isSkippedPlanSession(args.info.sessionID, session.time.updated);
}
