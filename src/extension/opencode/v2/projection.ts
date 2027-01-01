/* oxlint-disable anti-slop/no-unknown-parameters -- This adapter validates and projects external protocol records. */
import type {
  AgentInfo,
  ModelInfo,
  PermissionRequest,
  SessionInfo,
  SessionMessageInfo,
  SessionMessageAssistantTool,
  FormInfo,
  ModelRef,
  SessionStructuredError,
} from '@opencode/client';
import { asRecord, isNumber, isString, type UnknownRecord } from '../../../shared/type-utils';
import { parseFollowupTitle } from '../../../shared/followups';
import { formatSkillAttachment } from '../../../shared/skill-reference';
import { parseNativeForm } from '../../../shared/native-form';
import { pastedTextDataUrl } from '../../../shared/pasted-text';
import { splitPromptTextAttachments } from '../../../shared/prompt-text-attachments';
import { isTodoToolTitle } from '../../../shared/tool-normalization';
import type { BackgroundWorkKind } from '../../../shared/background-process';
import type { OpenCodeV2GenerationTiming } from './generation-timing';

export function v2PartId(messageID: string, type: string, ordinal: number): string {
  return `${messageID}:${type}:${ordinal}`;
}

export function promptOriginSessionID(metadata: unknown, sessionID: string): string | undefined {
  const id = asRecord(asRecord(metadata)?.sessionOrigin)?.sessionID;
  return isString(id) && id !== sessionID && /^ses_[A-Za-z0-9_-]+$/.test(id) ? id : undefined;
}

export function v2ModelRef(value: unknown): UnknownRecord | undefined {
  if (isString(value)) {
    const match = value.match(/^([^/]+)\/(.+?)(?:#([^#]+))?$/);
    return match ? { providerID: match[1], id: match[2], variant: match[3] } : undefined;
  }
  const model = asRecord(value);
  if (!model || !isString(model.providerID) || !model.providerID) return undefined;
  const id = model.modelID ?? model.id ?? model.model;
  // OpenCode stores a blank model as the session's choice, and every later turn then fails.
  return isString(id) && id
    ? {
        providerID: model.providerID,
        id,
        variant: isString(model.variant) ? model.variant : undefined,
      }
    : undefined;
}

export function v2Action(action: string): string {
  if (action === 'bash') return 'shell';
  if (action === 'task') return 'subagent';
  if (action === 'write' || action === 'patch') return 'edit';
  return action;
}

export function v1Action(action: string): string {
  if (action === 'shell') return 'bash';
  if (action === 'subagent') return 'task';
  return action;
}

export function v2Rules(value: unknown): UnknownRecord[] {
  if (!Array.isArray(value)) throw new Error('Invalid OpenCode permission rules');
  return value.map((item: unknown) => {
    const rule = asRecord(item);
    const action = rule?.permission ?? rule?.action;
    const resource = rule?.pattern ?? rule?.resource;
    const effect = rule?.permission !== undefined ? rule.action : rule?.effect;
    if (
      !isString(action) ||
      !isString(resource) ||
      !['allow', 'deny', 'ask'].includes(String(effect))
    )
      throw new Error('Invalid OpenCode permission rule');
    return { action: v2Action(action), resource, effect };
  });
}

export function projectV2Session(session: SessionInfo): UnknownRecord {
  return {
    ...session,
    sharingSupported: false,
    // Native v2 omits the legacy version field required by recycle-bin snapshots.
    version: '2',
    title: session.title ?? '',
    directory: session.location.directory,
    permission: session.permissions?.map((rule) => ({
      permission: v1Action(rule.action),
      pattern: rule.resource,
      action: rule.effect,
    })),
    model: session.model ? { ...session.model, modelID: session.model.id } : undefined,
    revert: session.revert,
  };
}

export function projectV2Permission(request: PermissionRequest): UnknownRecord {
  const source = asRecord(request.source);
  return {
    ...request,
    permission: v1Action(request.action),
    patterns: request.resources,
    always: request.save ?? [],
    metadata: request.metadata ?? {},
    tool: source ? { messageID: source.messageID, callID: source.callID ?? source.id } : undefined,
  };
}

export function projectV2Agent(agent: AgentInfo): UnknownRecord {
  return {
    ...agent,
    name: agent.id,
    prompt: agent.system,
    model: agent.model
      ? { providerID: agent.model.providerID, modelID: agent.model.id }
      : undefined,
    variant: agent.model?.variant,
    permission: agent.permissions.map((rule) => ({
      permission: v1Action(rule.action),
      pattern: rule.resource,
      action: rule.effect,
    })),
    options: agent.request.body ?? {},
  };
}

export function projectV2ModelCost(value: unknown) {
  const tiers = (Array.isArray(value) ? value : [value])
    .map(asRecord)
    .filter((tier) => tier !== null);
  const cost = tiers.find((tier) => !tier.tier) ?? tiers[0];
  const cache = asRecord(cost?.cache);
  const read = isNumber(cache?.read) ? cache.read : 0;
  const write = isNumber(cache?.write) ? cache.write : 0;
  return {
    input: isNumber(cost?.input) ? cost.input : 0,
    output: isNumber(cost?.output) ? cost.output : 0,
    cache_read: read,
    cache_write: write,
    cache: { read, write },
    tiers: tiers.filter((tier) => tier.tier),
  };
}

export function projectV2Model(model: ModelInfo): UnknownRecord {
  const released = new Date(model.time.released);
  return {
    ...model,
    release_date:
      model.time.released > 0 && Number.isFinite(released.getTime())
        ? released.toISOString().slice(0, 10)
        : undefined,
    api: { id: model.modelID, npm: model.package ?? '', url: '' },
    cost: projectV2ModelCost(model.cost),
    variants: Object.fromEntries(model.variants.map((variant) => [variant.id, variant])),
    capabilities: model.capabilities,
    options: model.settings ?? {},
  };
}

export function v2ToolOutput(value: unknown): string {
  if (!Array.isArray(value)) return '';
  return value
    .map((item: unknown) => asRecord(item))
    .filter((item) => item?.type === 'text')
    .map((item) => item?.text ?? '')
    .join('\n');
}

const MAX_TOOL_TITLE_CHARS = 512;
/** Generic names that say less than the command or the nested calls shown without a title. */
const PLACEHOLDER_TOOL_TITLES = new Set([
  'shell',
  'bash',
  'execute',
  'code mode',
  'code mode script',
]);

/** The title a tool reported for itself, if it says more than what the row shows without one. */
export function v2ToolTitle(metadata: unknown): string | undefined {
  const value = asRecord(metadata)?.title;
  if (!isString(value)) return undefined;
  const title = value.slice(0, MAX_TOOL_TITLE_CHARS).replace(/\s+/g, ' ').trim();
  // The transcript hides cards with a todo title. V2 todo tools are recognized by name.
  return title && !PLACEHOLDER_TOOL_TITLES.has(title.toLowerCase()) && !isTodoToolTitle(title)
    ? title
    : undefined;
}

function projectTool(
  tool: SessionMessageAssistantTool,
  sessionID: string,
  messageID: string,
  stripToolAttachments: boolean
): UnknownRecord {
  const base = {
    id: tool.id,
    callID: tool.id,
    sessionID,
    messageID,
    type: 'tool',
    tool: v1Action(tool.name),
  };
  const state = tool.state;
  const time = {
    start: tool.time.ran ?? tool.time.created,
    end: tool.time.completed,
  };
  if (state.status === 'streaming')
    return { ...base, state: { status: 'pending', input: {}, raw: state.input } };
  const metadata = state.metadata ?? {};
  const title = v2ToolTitle(metadata);
  if (state.status === 'running')
    return { ...base, state: { status: state.status, input: state.input, title, metadata, time } };
  const { content, ...toolState } = state;
  const attachments = stripToolAttachments
    ? []
    : content
        ?.filter((item) => item.type === 'file')
        .map((item, index) => ({
          id: `${tool.id}:file:${index}`,
          sessionID,
          messageID,
          type: 'file',
          url: item.uri,
          mime: item.mime,
          filename: item.name,
        }));
  return {
    ...base,
    state: {
      ...toolState,
      metadata,
      title,
      time,
      output: v2ToolOutput(content),
      error: state.status === 'error' ? state.error.message : undefined,
      attachments,
    },
  };
}

export type ProjectedV2Message = { info: UnknownRecord; parts: UnknownRecord[] };

export type V2MessageContext = {
  agent?: string;
  model?: ModelRef;
  parentID?: string;
  directory?: string;
  hasAssistant?: boolean;
  /** The step whose error explains a failed turn, so history omits the turn's own failure record. */
  failedStepID?: string;
  /** Server time the latest turn succeeded, until another one starts. */
  executionEndedAt?: number;
  backgroundPending?: boolean;
  backgroundStartedAt?: number;
  backgroundCommand?: string;
  backgroundKind?: BackgroundWorkKind;
  backgroundSessionID?: string;
  backgroundServices?: number;
  /** Why a waited-for background process appears stuck. */
  backgroundStuck?: string;
  error?: SessionStructuredError;
  generationTiming?: OpenCodeV2GenerationTiming;
  /** Removes and returns the files a finished claude-agent step recorded. */
  takeStepFiles?: (messageID: string) => UnknownRecord | null;
};

export function normalizeV2Error(value: unknown): SessionStructuredError | undefined {
  const error = asRecord(value);
  if (!isString(error?.message)) return undefined;
  const authorization = /^(?:Integration\.Authorization:\s*)?Request failed:\s*(401|403)\b/i.exec(
    error.message
  );
  return {
    type: isString(error.type) ? error.type : 'unknown',
    message: error.message.slice(0, 16384),
    status: isNumber(error.status)
      ? error.status
      : authorization
        ? Number(authorization[1])
        : undefined,
  };
}

export function isV2TranscriptMessage(message: SessionMessageInfo): boolean {
  return (
    message.type === 'user' ||
    message.type === 'synthetic' ||
    message.type === 'assistant' ||
    message.type === 'compaction' ||
    message.type === 'skill' ||
    message.type === 'shell' ||
    (message.type === 'idle' && (message.outcome === 'failed' || message.outcome === 'interrupted'))
  );
}

export function isV2UserPrompt(message: SessionMessageInfo): boolean {
  return (
    message.type === 'user' ||
    (message.type === 'synthetic' && message.metadata?.source === 'goal' && !!message.description)
  );
}

function goalPrompt(text: string): string | undefined {
  const objective = /<untrusted_objective>\n([\s\S]*?)\n<\/untrusted_objective>/.exec(text)?.[1];
  if (objective === undefined) return undefined;
  // Decode once, in reverse escaping order, so literal entity text stays intact.
  return `/goal ${objective.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')}`;
}

export function projectV2Message(
  message: SessionMessageInfo,
  sessionID: string,
  directory = '',
  parentID = '',
  context: V2MessageContext = {},
  options: { stripToolAttachments?: boolean } = {}
): ProjectedV2Message {
  const base = { id: message.id, sessionID, time: message.time };
  const part = (ordinal: number, type: string, fields: UnknownRecord): UnknownRecord => ({
    id: v2PartId(message.id, message.type === 'assistant' ? type : 'content', ordinal),
    sessionID,
    messageID: message.id,
    type,
    ...fields,
  });
  if (message.type === 'skill' || message.type === 'shell') {
    const completed = message.type === 'skill' || message.status !== 'running';
    const time = {
      created: message.time.created,
      completed: completed
        ? ((message.type === 'shell' ? message.time.completed : undefined) ?? message.time.created)
        : undefined,
    };
    const input: Record<string, string> =
      message.type === 'skill' ? { name: message.skill } : { command: message.command };
    const output = message.type === 'skill' ? message.text : (message.output?.output ?? '');
    const shellFailure =
      message.type === 'shell'
        ? message.status === 'timeout' || message.status === 'killed'
          ? `Shell ${message.status}`
          : message.status === 'exited' && message.exit !== undefined && message.exit !== 0
            ? `Shell exited with code ${message.exit}`
            : undefined
        : undefined;
    const error = shellFailure
      ? {
          type: 'ShellError',
          message: [output, shellFailure].filter(Boolean).join('\n'),
        }
      : undefined;
    return projectV2Message(
      {
        id: message.id,
        type: 'assistant',
        agent: context.agent ?? '',
        model: context.model ?? { providerID: '', id: '' },
        time,
        content: [
          {
            type: 'tool',
            id: message.type === 'shell' ? message.shellID : v2PartId(message.id, 'content', 0),
            name: message.type,
            time,
            state: error
              ? { status: 'error', input, error }
              : completed
                ? { status: 'completed', input, content: [{ type: 'text', text: output }] }
                : { status: 'running', input, metadata: { output } },
          },
        ],
      },
      sessionID,
      directory,
      parentID,
      context,
      options
    );
  }
  if (
    message.type === 'idle' &&
    (message.outcome === 'failed' || message.outcome === 'interrupted')
  ) {
    const interrupted = message.outcome === 'interrupted';
    const error = normalizeV2Error(message.error) ?? normalizeV2Error(context.error);
    // Status records have no model of their own. Only retain a complete contextual identity.
    const model = context.model?.id && context.model.providerID ? context.model : undefined;
    return {
      info: {
        ...base,
        role: 'assistant',
        parentID,
        agent: context.agent ?? '',
        mode: context.agent ?? '',
        modelID: model?.id ?? '',
        providerID: model?.providerID ?? '',
        variant: model?.variant,
        path: { cwd: directory, root: directory },
        time: { created: message.time.created, completed: message.time.created },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        error: interrupted
          ? { name: 'MessageAbortedError', data: {} }
          : {
              name:
                error?.status === 401 || error?.status === 403
                  ? 'ProviderAuthError'
                  : 'UnknownError',
              data: {
                providerID: context.model?.providerID,
                statusCode: error?.status,
                message:
                  error?.message ??
                  'OpenCode failed before a response was recorded. Check the provider connection and the OpenCode server log.',
              },
            },
      },
      parts: [],
    };
  }
  if (message.type === 'assistant') {
    // V2 stream ordinals count within each content type, including empty blocks.
    const ordinals = { text: 0, reasoning: 0 };
    return {
      info: {
        ...base,
        role: 'assistant',
        parentID,
        agent: message.agent,
        mode: message.agent,
        providerID: message.model.providerID,
        modelID: message.model.id,
        variant: message.model.variant,
        path: { cwd: directory, root: directory },
        cost: message.cost ?? 0,
        tokens: message.tokens ?? {
          input: 0,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        finish: message.finish,
        retry: message.retry ? { attempt: message.retry.attempt, at: message.retry.at } : undefined,
        error: message.error
          ? {
              name: message.error.type,
              data: { message: message.error.message, statusCode: message.error.status },
            }
          : undefined,
      },
      parts: message.content.map((content) =>
        content.type === 'tool'
          ? projectTool(content, sessionID, message.id, options.stripToolAttachments === true)
          : part(ordinals[content.type]++, content.type, {
              text: content.text,
              // V2 saved text has no generation timing. Do not synthesize it from message
              // creation/completion: that interval includes latency, not just generation.
              // Reasoning timing alone cannot establish TPS for output + reasoning tokens.
              time:
                content.type === 'reasoning'
                  ? {
                      start: content.time?.created ?? message.time.created,
                      end: content.time?.completed,
                    }
                  : undefined,
            })
      ),
    };
  }
  const info: UnknownRecord = {
    ...base,
    role: 'user',
    agent: context.agent ?? '',
    model: {
      providerID: context.model?.providerID ?? '',
      modelID: context.model?.id ?? '',
      variant: context.model?.variant,
    },
  };
  if (message.type === 'user') {
    const originSessionID = promptOriginSessionID(message.metadata, sessionID);
    if (originSessionID) info.originSessionID = originSessionID;
    const followupTitle = parseFollowupTitle(message.metadata?.varroFollowupTitle);
    if (followupTitle) info.followupTitle = followupTitle;
    const delivery = message.metadata?.varroDelivery;
    if (delivery === 'steer' || delivery === 'queue') info.delivery = delivery;
    const prompt = splitPromptTextAttachments(message.text);
    const files = [
      ...(message.files ?? []).map((file) => ({
        mime: file.mime,
        filename: file.name,
        url: file.source.type === 'uri' ? file.source.uri : `data:${file.mime};base64,${file.data}`,
      })),
      ...prompt.attachments.map((attachment) => ({
        mime: 'text/plain',
        filename: attachment.name,
        url: pastedTextDataUrl(attachment.text),
      })),
    ];
    return {
      info,
      parts: [
        part(0, 'text', {
          text:
            message.metadata?.source === 'goal'
              ? (goalPrompt(prompt.text) ?? prompt.text)
              : prompt.text,
        }),
        ...files.map((file, index) => part(index + 1, 'file', file)),
        ...(message.agents ?? []).map((agent, index) =>
          part(files.length + index + 1, 'agent', { name: agent.name })
        ),
        ...(message.skills ?? []).map((skill, index) =>
          part(files.length + (message.agents?.length ?? 0) + index + 1, 'text', {
            text: formatSkillAttachment(skill.id),
            synthetic: true,
          })
        ),
      ],
    };
  }
  if (message.type === 'synthetic') {
    const metadata = message.metadata;
    if (metadata?.source === 'goal') {
      // Only the kickoff has a description. Continuations and resumes are internal
      // instructions, not new user prompts or expandable activity.
      const text = message.description
        ? (goalPrompt(message.text) ?? message.description)
        : undefined;
      return { info, parts: text ? [part(0, 'text', { text })] : [] };
    }
    const state = metadata?.state;
    const subagentResult =
      metadata?.source === 'subagent' &&
      isString(metadata.childID) &&
      metadata.childID.length > 0 &&
      (state === 'completed' || state === 'error' || state === 'cancelled')
        ? {
            sessionID: metadata.childID,
            state,
            description: message.description,
            agent: isString(metadata.agent) ? metadata.agent : undefined,
          }
        : undefined;
    const fields: UnknownRecord = { text: message.text, synthetic: true };
    if (subagentResult) {
      // The native metadata describes this execution period, while its envelope
      // can say that the child still has background work after the period ends.
      const pendingChild =
        /^<(?:subagent|background-result kind="subagent") sessionID="([^"\r\n]+)" state="running"(?=\s|>)/.exec(
          message.text
        )?.[1];
      fields.subagentResult =
        subagentResult.state === 'completed' && pendingChild === subagentResult.sessionID
          ? { ...subagentResult, backgroundPending: true }
          : subagentResult;
    }
    return {
      info,
      parts: [part(0, 'text', fields)],
    };
  }
  if (message.type === 'compaction')
    return {
      info,
      parts: [
        part(0, 'compaction', {
          auto: message.reason === 'auto',
          status: message.status,
          error: message.status === 'failed' ? message.error.message : undefined,
        }),
      ],
    };
  // Control records and internal instructions must stay invisible on direct reads too.
  return { info, parts: [] };
}

export function projectV2Form(form: FormInfo): UnknownRecord {
  const native = parseNativeForm(form);
  if (!native) throw new Error('Invalid OpenCode native form');
  const result: UnknownRecord = {
    id: form.id,
    sessionID: form.sessionID,
    kind: 'native-form',
    form: native,
    // Older webviews retain a visible, non-answerable fallback. Never flatten native fields.
    questions: [
      {
        header: form.title,
        question:
          'This form needs an updated Varro view. Reload the view or answer in another OpenCode client.',
        options: [],
        custom: false,
      },
    ],
  };
  const tool = asRecord(native.metadata?.tool);
  if (isString(tool?.messageID) && isString(tool.id)) {
    result.tool = { messageID: tool.messageID, callID: tool.id };
  }
  return result;
}
