/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion -- Native event envelopes are narrowed before projecting released payload contracts. */
import type { FormInfo, PermissionRequest } from '@opencode/client';
import { asRecord, isString, isNumber, type UnknownRecord } from '../../../shared/type-utils';
import { parseServerEvent } from '../../../shared/protocol';
import { parseSessionGoal } from '../../../shared/session-goal';
import {
  projectV2Form,
  projectV2Permission,
  v1Action,
  v2PartId,
  v2ToolOutput,
  v2ToolTitle,
  projectV2Message,
  promptOriginSessionID,
  normalizeV2Error,
  type V2MessageContext,
} from './projection';

/** Translate released v2 events into the existing Varro event vocabulary. */
export function projectV2Event(value: unknown, context: V2MessageContext = {}): unknown[] {
  const event = asRecord(value);
  const data = asRecord(event?.data);
  if (!event || !isString(event.type) || !data) return [];
  const properties: UnknownRecord = { ...data, timestamp: event.created };
  const location = asRecord(event.location) ?? asRecord(data.location);
  const durable = asRecord(event.durable);
  const base = {
    id: event.id,
    seq: durable?.seq,
    workspaceDirectory: location?.directory ?? context.directory,
  };
  const emit = (type: string, props = properties): unknown[] => [
    { ...base, type, properties: props },
  ];
  const sessionID = isString(data.sessionID) ? data.sessionID : '';
  const backgroundStatus = {
    type: 'busy',
    background: true,
    backgroundStartedAt: context.backgroundStartedAt,
    backgroundCommand: context.backgroundCommand,
    backgroundKind: context.backgroundKind,
    backgroundSessionID: context.backgroundSessionID,
    backgroundServices: context.backgroundServices,
    backgroundStuck: context.backgroundStuck,
  };
  const serviceStatus =
    context.backgroundServices !== undefined
      ? { backgroundServices: context.backgroundServices }
      : {};
  const idleStatus = { type: 'idle', ...serviceStatus };
  const busyStatus = { type: 'busy', ...serviceStatus };
  if (event.type === 'server.connected') return emit('server.connected');
  if (event.type === 'rpc.opencode.goal.changed') {
    const goal = parseSessionGoal(data.goal);
    if (!sessionID || (data.goal !== null && !goal)) return [];
    return emit('session.goal.updated', { sessionID, goal });
  }
  if (event.type === 'session.created')
    return emit('session.created', {
      info: {
        ...data,
        id: sessionID,
        directory: location?.directory,
        time: { created: event.created, updated: event.created },
        title: data.title ?? '',
      },
    });
  if (event.type === 'session.renamed')
    return emit('session.updated', {
      info: { id: sessionID, title: data.title, time: { updated: event.created } },
    });
  if (event.type === 'session.deleted')
    return emit('session.deleted', { sessionID, info: { id: sessionID } });
  if (event.type === 'session.archived' || event.type === 'session.unarchived')
    return emit(event.type);
  if (event.type === 'session.status.updated') {
    // Native idle describes model execution, not a session waiting on its jobs.
    if (context.backgroundPending && asRecord(data.status)?.type === 'idle') {
      return emit('session.status', { ...properties, status: backgroundStatus });
    }
    return emit('session.status');
  }
  if (event.type === 'session.execution.started')
    return emit('session.status', {
      sessionID,
      status: context.backgroundPending ? backgroundStatus : busyStatus,
    });
  if (
    [
      'session.execution.succeeded',
      'session.execution.interrupted',
      'session.execution.failed',
    ].includes(event.type)
  ) {
    if (event.type === 'session.execution.interrupted') {
      return [
        ...emit('session.error', {
          sessionID,
          error: { name: 'MessageAbortedError', data: {} },
        }),
        {
          ...base,
          id: `${String(event.id)}:idle`,
          seq: undefined,
          type: 'session.status',
          properties: {
            sessionID,
            status: context.backgroundPending ? backgroundStatus : idleStatus,
          },
        },
      ];
    }
    if (event.type !== 'session.execution.failed')
      return emit('session.status', {
        sessionID,
        timestamp: event.created,
        status: context.backgroundPending ? backgroundStatus : idleStatus,
      });
    // Record the failure before settling busy state, so an idle notification cannot report success.
    const error = normalizeV2Error(data.error);
    const messages: unknown[] = [];
    const endID = isString(event.id) ? event.id.replace(/^evt_/, 'msg_') : undefined;
    if (!context.hasAssistant && endID) {
      const failed = projectV2Message(
        {
          id: endID,
          type: 'idle',
          outcome: 'failed',
          time: { created: isNumber(event.created) ? event.created : 0 },
        },
        sessionID,
        context.directory,
        context.parentID,
        { ...context, error }
      );
      messages.push({
        ...base,
        id: `${event.id}:message`,
        seq: undefined,
        type: 'message.updated',
        properties: { info: failed.info },
      });
    }
    return [
      ...messages,
      ...emit('session.error', {
        sessionID,
        failedMessageID: context.failedStepID ?? endID,
        error: {
          name: 'APIError',
          data: {
            message: error?.message ?? 'OpenCode execution failed',
            statusCode: error?.status,
          },
        },
      }),
      {
        ...base,
        id: `${String(event.id)}:idle`,
        seq: undefined,
        type: 'session.status',
        properties: { sessionID, status: idleStatus },
      },
    ];
  }
  if (event.type === 'permission.asked' && isString(data.id) && Array.isArray(data.resources))
    return emit('permission.asked', projectV2Permission(data as PermissionRequest));
  if (event.type === 'permission.replied') return emit('permission.replied');
  if (event.type === 'form.created') {
    const form = asRecord(data.form);
    // Location-owned MCP forms must not enter session question/attention state.
    return form && form.sessionID !== 'global' && Array.isArray(form.fields)
      ? emit('question.asked', projectV2Form(form as FormInfo))
      : [];
  }
  if (event.type === 'form.replied' || event.type === 'form.cancelled') {
    if (data.sessionID === 'global') return [];
    return emit(event.type === 'form.replied' ? 'question.replied' : 'question.rejected', {
      sessionID: data.sessionID,
      requestID: data.id,
    });
  }
  if (event.type === 'session.inbox.enqueued') {
    const item = asRecord(data.item);
    if (item?.type === 'user') {
      const origin = promptOriginSessionID(asRecord(item.payload)?.metadata, sessionID);
      if (origin) properties.originSessionID = origin;
    }
    return emit('session.next.prompt.admitted', { ...properties, messageID: data.inboxID });
  }
  if (event.type === 'session.inbox.cancelled' || event.type === 'session.inbox.delivery.changed')
    return emit('session.next.inbox.updated', { sessionID, messageID: data.inboxID });
  if (event.type === 'session.inbox.delivered')
    return emit('session.next.prompted', { ...properties, messageID: data.inboxID });
  if (event.type === 'session.skill.activated') return emit('session.next.synthetic');
  if (event.type === 'session.shell.started' || event.type === 'session.shell.ended')
    return emit(event.type.replace('session.', 'session.next.'), {
      ...properties,
      callID: asRecord(data.shell)?.id,
      output: asRecord(data.output)?.output,
    });
  if (event.type === 'session.agent.selected') return emit('session.next.agent.switched');
  if (event.type === 'session.model.selected')
    return emit('session.next.model.switched', {
      ...properties,
      model: { ...asRecord(data.model), modelID: asRecord(data.model)?.id },
    });
  if (event.type === 'session.retry.scheduled')
    return emit('session.status', {
      sessionID,
      status: {
        type: 'retry',
        attempt: data.attempt,
        next: data.at,
        message: asRecord(data.error)?.message ?? 'Retrying',
      },
    });
  if (/^session\.(text|reasoning)\./.test(event.type)) {
    if (!isString(data.assistantMessageID) || !isNumber(data.ordinal)) return [];
    const type = event.type.startsWith('session.text.') ? 'text' : 'reasoning';
    const partID = v2PartId(data.assistantMessageID, type, data.ordinal);
    return emit(event.type.replace('session.', 'session.next.'), {
      ...properties,
      textID: partID,
      reasoningID: partID,
      time:
        event.type.endsWith('.ended') && isString(data.text)
          ? context.generationTiming?.time(sessionID, partID, data.text)
          : undefined,
    });
  }
  if (
    [
      'session.tool.input.started',
      'session.tool.input.delta',
      'session.tool.input.ended',
      'session.tool.called',
      'session.tool.progress',
      'session.tool.success',
      'session.tool.failed',
    ].includes(event.type)
  ) {
    return emit(event.type.replace('session.', 'session.next.'), {
      ...properties,
      callID: data.id,
      title: v2ToolTitle(data.metadata),
      structured: data.metadata,
      // V2.1 renamed call/result replay data; older supported servers retain separate fields.
      provider: event.type === 'session.tool.called' ? (data.native ?? data.state) : data.state,
      result:
        event.type === 'session.tool.called' ? data.resultState : (data.native ?? data.resultState),
      name: isString(data.name) ? v1Action(data.name) : undefined,
      output: v2ToolOutput(data.content),
    });
  }
  if (
    [
      'session.step.started',
      'session.step.streamed',
      'session.step.ended',
      'session.step.failed',
    ].includes(event.type)
  ) {
    if (event.type === 'session.step.streamed')
      return emit('session.next.context.updated', { sessionID });
    const model = asRecord(data.model);
    const events = emit(event.type.replace('session.', 'session.next.'), {
      ...properties,
      timestamp:
        event.type === 'session.step.started' && isNumber(data.started)
          ? data.started
          : properties.timestamp,
      model: model ? { ...model, modelID: model.id } : undefined,
      executionContinues: true,
    });
    const stepFiles =
      event.type !== 'session.step.started' && isString(data.assistantMessageID)
        ? context.takeStepFiles?.(data.assistantMessageID)
        : null;
    // The step's files belong to its message, before anything settles that message.
    if (stepFiles)
      events.unshift({
        ...base,
        id: `${String(event.id)}:step-files`,
        seq: undefined,
        type: 'message.part.updated',
        properties: { part: stepFiles, timestamp: event.created },
      });
    if (event.type === 'session.step.ended' && context.backgroundPending)
      return [
        ...events,
        {
          ...base,
          id: `${String(event.id)}:waiting`,
          seq: undefined,
          type: 'session.status',
          properties: { sessionID, status: backgroundStatus },
        },
      ];
    return events;
  }
  if (
    /^session\.(compaction|revert)\./.test(event.type) ||
    ['session.synthetic', 'session.moved'].includes(event.type)
  ) {
    if (event.type === 'session.compaction.failed')
      return [
        ...emit('session.next.compaction.ended'),
        {
          ...base,
          id: `${event.id}:error`,
          seq: undefined,
          type: 'session.error',
          properties: {
            sessionID,
            error: {
              name: 'APIError',
              data: { message: asRecord(data.error)?.message ?? 'Compaction failed' },
            },
          },
        },
      ];
    return emit(event.type.replace('session.', 'session.next.'));
  }
  if (
    [
      'provider.updated',
      'model.updated',
      'agent.updated',
      'integration.updated',
      'credential.updated',
      'command.updated',
      'skill.updated',
    ].includes(event.type)
  )
    return emit('catalog.updated');
  if (event.type === 'config.updated') return emit('global.disposed');
  if (parseServerEvent(event)) return [event];
  // Account for durable events which have no UI representation, without fabricating activity.
  return sessionID && isNumber(durable?.seq)
    ? [
        {
          ...base,
          type: 'session.next.context.updated',
          sequenceOnly: true,
          properties: { sessionID },
        },
      ]
    : [];
}
