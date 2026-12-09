import { isSafePersistedSessionId, type QuotaContinuationUpdate } from './protocol';
import { asRecord, isNumber, isString } from './type-utils';

export function parseQuotaContinuation<T>(input: T): QuotaContinuationUpdate | null {
  const record = asRecord(input);
  if (!record) return null;
  const { sessionId, messageId, resetAt, directory, agent } = record;
  if (!isSafePersistedSessionId(sessionId) || !isSafePersistedSessionId(messageId)) return null;
  if (resetAt === null) return { sessionId, messageId, resetAt };
  const model = asRecord(record.model);
  if (
    !isNumber(resetAt) ||
    !Number.isSafeInteger(resetAt) ||
    resetAt <= 0 ||
    !isString(directory) ||
    !directory.trim() ||
    directory.length > 4096 ||
    !isSafePersistedSessionId(agent) ||
    !isSafePersistedSessionId(model?.providerID) ||
    !isSafePersistedSessionId(model.modelID) ||
    (model.variant !== undefined && !isSafePersistedSessionId(model.variant))
  )
    return null;
  return {
    sessionId,
    messageId,
    resetAt,
    directory,
    agent,
    model: { providerID: model.providerID, modelID: model.modelID, variant: model.variant },
  };
}

const quotaWindowPattern =
  /\b(?:\d+[- ]hour|hourly|daily|weekly|monthly|session) (?:usage )?limit\b/i;

export function getQuotaLimitLabel(message: string): string {
  const label = quotaWindowPattern.exec(message)?.[0].toLowerCase() ?? 'usage limit';
  return label.charAt(0).toUpperCase() + label.slice(1);
}

export function isExhaustedQuotaMessage(message: string): boolean {
  return (
    quotaWindowPattern.test(message) ||
    /\busage (?:limit|exceeded)\b|\b(?:messages?|tokens?|credits?|quota)\b.*\b(?:exhausted|exceeded|limit)\b/i.test(
      message
    )
  );
}
