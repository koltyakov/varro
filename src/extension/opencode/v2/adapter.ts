/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/require-safety-comment-for-type-assertion -- HTTP envelopes are validated here; endpoint payload assertions use the pinned released client contract. */
import type {
  AgentInfo,
  CommandInfo,
  FormInfo,
  FormFields,
  IntegrationInfo,
  ModelInfo,
  PermissionRequest,
  ProviderInfo,
  SessionInfo,
  SessionActive,
  SessionMessageInfo,
  SessionMessagesResponse,
  SessionInboxInfo,
  SessionsResponse,
  ModelRef,
  ShellInfo,
  JobInfo,
  SkillInfo,
} from '@opencode/client';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  asRecord,
  isBoolean,
  isNumber,
  isString,
  type UnknownRecord,
} from '../../../shared/type-utils';
import { isAbortedAssistantError } from '../../../shared/error-classification';
import { parseFollowupTitle } from '../../../shared/followups';
import { parseSessionGoal } from '../../../shared/session-goal';
import { questionTimingParts } from '../../question-wait';
import { compareVersions, extractVersion } from '../../server-utils';
import { withStartupDeadline } from '../../../shared/startup';
import { parseSkillAttachment } from '../../../shared/skill-reference';
import { isNativeFormAnswer, parseNativeForm } from '../../../shared/native-form';
import { isSameWorkspacePath } from '../../../shared/workspace-path';
import { readPastedTextDataUrl } from '../../../shared/pasted-text';
import {
  appendPromptTextAttachments,
  isPromptTextAttachmentName,
  type PromptTextAttachment,
} from '../../../shared/prompt-text-attachments';
import {
  getPdfDataUrlSize,
  getPdfInputSupport,
  getPdfInputError,
  MAX_NATIVE_PDF_TOTAL_BYTES,
  MAX_NATIVE_PDF_FILENAME_LENGTH,
  NATIVE_PDF_MIME,
} from '../../../shared/native-pdf';
import {
  MAX_SIDE_QUESTION_LENGTH,
  MAX_SIDE_QUESTION_ANSWER_LENGTH,
  MAX_SIDE_QUESTION_TURNS,
  formatSideQuestion,
  getSideQuestionLimitError,
} from '../../../shared/side-question';
import type { SideQuestionRequest, SideQuestionTurn } from '../../../shared/side-question';
import { tracePrompt } from '../../prompt-trace';
import { readSessionFollowupUsage } from '../../followup-usage';
import {
  addV2StepFiles,
  findV2StepPlacement,
  hasV2StepFiles,
  OpenCodeV2StepFiles,
} from './step-files';
import {
  isCopiedMessage,
  parsePlacement,
  readPlacementBeforeNextMove,
  resolveMessageDirectories,
  type SessionPlacement,
} from '../../session-placement';
import { getBusySince, readV2SessionStepRecord } from '../../session-step-files';
import type {
  ProviderAuthMethod,
  ProviderAuthPromptCondition,
  ProviderAuthPromptText,
  SessionStatus,
} from '../../../shared/opencode-types';
import type { OpenCodeRequestOptions } from '../../open-code-transport';
import { PromptAdmissions } from '../../prompt-admissions';
import { OpenCodeResponseTooLargeError } from '../../opencode-response-error';
import { OpenCodeV2SessionState } from './session-state';
import {
  addCarriedRules,
  findAutoRules,
  getCarriedRules,
  hasConfiguredRules,
  hasSameRules,
  readAgentRules,
  removeCarriedRules,
  toNativeRules,
} from './auto-permission-rules';
import { getOpenCodeApiCapabilities } from '../../opencode-api-capabilities';
import { describeJob, OpenCodeV2BackgroundWork } from './background-work';
import {
  BACKGROUND_OUTPUT_CHUNK_BYTES,
  parseBackgroundProcessOutput,
} from '../../../shared/background-process';
import type {
  BackgroundProcess,
  BackgroundProcessOutput,
} from '../../../shared/background-process';
import type {
  BackgroundProcessEvidence,
  BackgroundProcessVerdict,
} from '../../background-process-judge';
import type { ProcessTreeSample } from '../../background-process-tree';
import { OpenCodeV2GenerationTiming } from './generation-timing';
import { logger } from '../../logger';
import { isAutomaticMessageID } from '../../../shared/opencode-id';
import {
  projectV2Agent,
  projectV2Form,
  projectV2Message,
  projectV2Model,
  projectV2ModelCost,
  projectV2Permission,
  projectV2Session,
  v1Action,
  v2ModelRef,
  isV2TranscriptMessage,
  isV2UserPrompt,
  normalizeV2Error,
  v2ToolTitle,
  type ProjectedV2Message,
  type V2MessageContext,
} from './projection';

const STOP_PASSES = 3;
/** A cancelled job can stay listed for a moment. */
const STOP_SETTLE_MS = 250;
/** How long a finished subagent or command may still wake an agent that was stopped. */
const STOP_GUARD_MS = 30_000;
const STOP_GUARD_INTERRUPTS = 5;
/** Another app that resumes the chat on purpose reports it right after the server accepted it. */
const STOP_GUARD_DELAY_MS = 300;

type StopGuard = {
  startedAt: number;
  until: number;
  interrupts: number;
  continued: boolean;
  /** A request in progress that ends this Stop if it succeeds. */
  continuing?: Promise<unknown>;
};

type WireRequest = (
  method: string,
  path: string,
  body?: unknown,
  options?: OpenCodeRequestOptions
) => Promise<unknown>;

// A folder OpenCode has not loaded yet lists no agents until its built-in ones register.
// The total wait stays below the two-second budget of the Ask-agent check, which reads this catalog.
const EMPTY_AGENT_CATALOG_READS = 5;
const EMPTY_AGENT_CATALOG_RETRY_MS = 200;
/** How long saving Auto rules waits for the configured rules. Stays below the request timeout. */
const CONFIGURED_RULES_WAIT_MS = 20_000;
const CONFIGURED_RULES_RETRY_MS = 200;
const CLAUDE_AGENT_ID = 'claude-agent';
/** OpenCode allows 30 seconds for `claude` to start and 30 more to read its models. */
const CLAUDE_LOGIN_CHECK_MS = 65_000;
const CLAUDE_LOGIN_CHECK_RETRY_MS = 1_000;

/** Recent messages scanned for the user prompt that opens a requested reply's turn. */
const V2_DIFF_ANCHOR_SCAN_LIMIT = 200;

// An aborted step only renders "Interrupted". The failed idle record can be the
// only visible explanation that native restart recovery has exhausted its budget.
function hasVisibleAssistantFailure(message: SessionMessageInfo): boolean {
  return message.type === 'assistant' && isVisibleFailure(message.error);
}

function isVisibleFailure(error: { type: string; message: string } | undefined): boolean {
  return !!error && !isAbortedAssistantError({ name: error.type, data: error });
}

function legacyModel(value: unknown): string | undefined {
  if (isString(value)) return value;
  const model = asRecord(value);
  if (!isString(model?.providerID) || !isString(model.model)) return undefined;
  return `${model.providerID}/${model.model}${isString(model.variant) ? `#${model.variant}` : ''}`;
}

function legacyRules(value: unknown): UnknownRecord[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map((item) => {
    const rule = asRecord(item) ?? {};
    return {
      permission: v1Action(String(rule.action)),
      pattern: rule.resource,
      action: rule.effect,
    };
  });
}

function mergeConfiguration(target: UnknownRecord, patch: UnknownRecord): void {
  for (const [key, value] of Object.entries(patch)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const record = asRecord(value);
    if (record) {
      const merged = { ...asRecord(target[key]) };
      mergeConfiguration(merged, record);
      target[key] = merged;
    } else if (key === 'permissions' && Array.isArray(value)) {
      const previous = target[key];
      target[key] = [...(Array.isArray(previous) ? previous : []), ...value];
    } else target[key] = value;
  }
}

function isNotFoundError(error: unknown) {
  return error instanceof Error && /^404\b/.test(error.message);
}

type V1AuthPromptBase = {
  key: string;
  message: string;
  required?: boolean;
  default?: string;
  hidden?: boolean;
  when?: ProviderAuthPromptCondition[];
};

function isFreeChatModel(model: ModelInfo): boolean {
  // Check native prices: projection fills absent prices with zero.
  return (
    model.providerID === 'opencode' &&
    model.enabled === true &&
    (model.type ?? 'chat') === 'chat' &&
    model.status !== 'deprecated' &&
    [model.capabilities?.input, model.capabilities?.output].every(
      (types) =>
        Array.isArray(types) && (!types.length || types.some((type) => type.startsWith('text')))
    ) &&
    Array.isArray(model.cost) &&
    model.cost.length > 0 &&
    model.cost.every(
      (cost) =>
        cost.input === 0 &&
        cost.output === 0 &&
        (cost.cache?.read ?? 0) === 0 &&
        (cost.cache?.write ?? 0) === 0
    )
  );
}

function connectionInfo(integration: IntegrationInfo | undefined) {
  const connections = integration?.connections ?? [];
  return {
    env: connections.flatMap((connection) => (connection.type === 'env' ? [connection.name] : [])),
    source: connections.some((connection) => connection.type === 'credential')
      ? 'api'
      : connections.some((connection) => connection.type === 'env')
        ? 'env'
        : 'custom',
  };
}

/** The saved sign-in in use. OpenCode lists it first and replaces shared identity sign-ins itself. */
function activeCredentialID(integration: IntegrationInfo | undefined) {
  const active = integration?.connections?.[0];
  return active?.type === 'credential' && !active.experimental?.identity ? active.id : undefined;
}

/**
 * Waits for OpenCode to check a saved Claude Code login. The provider has no models until the check
 * passes, and a failed check is reported on the active connection.
 */
async function waitForClaudeLogin(
  read: (path: string) => Promise<unknown>,
  signal: AbortSignal | undefined
): Promise<true> {
  const deadline = Date.now() + CLAUDE_LOGIN_CHECK_MS;
  while (true) {
    signal?.throwIfAborted();
    // Servers before 2.7.0 list models even when signed out, so read the reported problem last.
    const models = asRecord(await read('/api/model'))?.data as ModelInfo[] | undefined;
    const integration = asRecord(await read(`/api/integration/${CLAUDE_AGENT_ID}`))?.data as
      | IntegrationInfo
      | undefined;
    const connection = integration?.connections?.[0];
    if (connection?.status) throw new Error(connection.status.message);
    if (
      connection &&
      models?.some((model) => model.providerID === CLAUDE_AGENT_ID && model.status !== 'deprecated')
    )
      return true;
    if (Date.now() >= deadline)
      throw new Error(
        'OpenCode could not confirm your Claude Code login. Make sure Claude Code is installed and signed in, then check again.'
      );
    await delay(CLAUDE_LOGIN_CHECK_RETRY_MS, undefined, { signal });
  }
}

function isUnsupportedSubscriptionModel(provider: UnknownRecord, model: UnknownRecord): boolean {
  const providerSettings = asRecord(provider.options);
  const modelSettings = asRecord(model.settings) ?? asRecord(model.options);
  const tier =
    asRecord(model.body)?.service_tier ??
    asRecord(provider.body)?.service_tier ??
    modelSettings?.serviceTier ??
    providerSettings?.serviceTier;
  // Cyber models need separately approved Daybreak API access, not a Codex-plan login.
  const modelID = model.modelID ?? asRecord(model.api)?.id ?? model.id;
  const isCyber = isString(modelID) && /^gpt-\d+(?:\.\d+)?-cyber(?:-|$)/.test(modelID);
  if (tier !== 'flex' && !isCyber) return false;
  const baseURL = modelSettings?.baseURL ?? providerSettings?.baseURL;
  if (!isString(baseURL) || !URL.canParse(baseURL)) return false;
  let url = new URL(baseURL);
  // OpenAI's subscription request hook redirects API-origin model overrides too.
  if (
    provider.id === 'openai' &&
    url.origin === 'https://api.openai.com' &&
    isString(providerSettings?.baseURL) &&
    URL.canParse(providerSettings.baseURL)
  )
    url = new URL(providerSettings.baseURL);
  return (
    (url.hostname === 'chatgpt.com' || url.hostname === 'chat.openai.com') &&
    (url.pathname === '/backend-api/codex' || url.pathname.startsWith('/backend-api/codex/'))
  );
}

function v1AuthMethods(integration: IntegrationInfo | undefined): ProviderAuthMethod[] {
  return (
    integration?.methods
      .filter((item) => item.type === 'oauth' || item.type === 'key' || item.type === 'external')
      .map((item) => ({
        id: item.type === 'key' ? undefined : item.id,
        type: item.type === 'key' ? 'api' : item.type,
        label: item.label ?? 'API key',
        prompts: item.form?.flatMap<NonNullable<ProviderAuthMethod['prompts']>[number]>((field) => {
          if (field.type === 'external') return [];
          const base: V1AuthPromptBase = {
            key: field.key,
            message: field.title ?? field.description ?? field.key,
            required: field.required === true,
          };
          if (field.hidden) base.hidden = true;
          if (field.default !== undefined && !Array.isArray(field.default))
            base.default = String(field.default);
          if (field.when?.length)
            base.when = field.when.map((condition) => ({
              key: condition.key,
              op: condition.op,
              value: String(condition.value),
            }));
          if (field.type === 'boolean')
            return [
              {
                ...base,
                type: 'select',
                options: [
                  { value: 'true', label: 'Yes' },
                  { value: 'false', label: 'No' },
                ],
              },
            ];
          if (field.type === 'string' && field.options && !field.custom)
            return [
              {
                ...base,
                type: 'select' as const,
                options: field.options.map((option) => ({
                  label: option.label,
                  value: option.value,
                  hint: option.description,
                })),
              },
            ];
          const prompt: ProviderAuthPromptText = { ...base, type: 'text' };
          if (field.type === 'string' && field.placeholder !== undefined)
            prompt.placeholder = field.placeholder;
          return [prompt];
        }),
      })) ?? []
  );
}

function v2AuthAnswers(form: FormFields | undefined, value: unknown) {
  const answer = { ...asRecord(value) };
  // The legacy dialog transports strings. Convert before evaluating typed conditions.
  for (const field of form ?? []) {
    const input = answer[field.key];
    if (!isString(input)) continue;
    if (field.type === 'boolean') {
      if (input !== 'true' && input !== 'false')
        throw new Error(`Invalid boolean answer for ${field.title ?? field.key}`);
      answer[field.key] = input === 'true';
    }
    if (field.type === 'number' || field.type === 'integer') {
      const number = Number(input);
      if (
        !input.trim() ||
        !Number.isFinite(number) ||
        (field.type === 'integer' && !Number.isInteger(number))
      )
        throw new Error(`Invalid ${field.type} answer for ${field.title ?? field.key}`);
      answer[field.key] = number;
    }
  }
  for (const field of form ?? []) {
    if (field.type === 'external' || !field.hidden || answer[field.key] !== undefined) continue;
    if (
      field.when?.some((condition) =>
        condition.op === 'eq'
          ? answer[condition.key] !== condition.value
          : answer[condition.key] === condition.value
      )
    )
      continue;
    if (field.default !== undefined) answer[field.key] = field.default;
  }
  return Object.keys(answer).length > 0 ? answer : value;
}

/**
 * V2 passes rejection feedback to the model verbatim as the tool error. Use V1's wording so
 * the model reads it as a rejection with instructions, and Varro still labels the tool as
 * rejected after reloads.
 */
function v2PermissionReplyMessage(reply: unknown, message: unknown): string | undefined {
  if (reply !== 'reject' || !isString(message) || !message.trim()) return undefined;
  return `The user rejected permission to use this specific tool call with the following feedback: ${message.trim()}`;
}

type RawRequest = (verb: string, path: string, payload?: unknown) => Promise<unknown>;

/** `id` is the shell's if there is one, because a shell can outlive its job. */
type StoppableWork = {
  id: string;
  name: string;
  jobID?: string;
  shellID?: string;
};

type ClassifyBackgroundProcess = (
  shell: ShellInfo,
  directory: string | undefined,
  signal: AbortSignal,
  evidence?: BackgroundProcessEvidence
) => Promise<BackgroundProcessVerdict | null>;

/** Output size and process-tree CPU at the previous review of a blocking process. */
type BackgroundProbe = {
  at: number;
  quietSince: number;
  quietCpuMs: number;
  outputSize: number;
  cpuMs: number;
  pids: string;
};

const STUCK_OUTPUT_TAIL_BYTES = 4 * 1024;
/** Shorter quiet periods come from retries and deferred reviews, not the review schedule. */
const STUCK_MIN_QUIET_MS = 4 * 60_000;
/** After a window restart, jobs this old are reviewed at once instead of on their schedule. */
const STUCK_RESTART_REVIEW_MS = 30 * 60_000;

/** Restores the sample a previous window saved, so a restart can compare immediately. */
function parseBackgroundProbe(value: unknown): BackgroundProbe | undefined {
  const probe = asRecord(value);
  const numbers = [
    probe?.at,
    probe?.quietSince,
    probe?.quietCpuMs,
    probe?.outputSize,
    probe?.cpuMs,
  ];
  if (!probe || !isString(probe.pids) || !numbers.every((n) => isNumber(n) && Number.isFinite(n)))
    return undefined;
  return {
    at: Number(probe.at),
    quietSince: Number(probe.quietSince),
    quietCpuMs: Number(probe.quietCpuMs),
    outputSize: Number(probe.outputSize),
    cpuMs: Number(probe.cpuMs),
    pids: probe.pids,
  };
}

/** An idle tree can still tick timers: allow 1% of the quiet period, at least one second. */
function isQuietCpu(cpuMs: number, quietMs: number): boolean {
  return cpuMs <= Math.max(1_000, quietMs * 0.01);
}

function nextBackgroundReviewAt(startedAt: number, now: number): number {
  const minutesRunning = Math.max(0, (now - startedAt) / 60_000);
  const nextMinute =
    [5, 10, 20, 30].find((minute) => minute > minutesRunning) ??
    (Math.floor(minutesRunning / 30) + 1) * 30;
  return startedAt + nextMinute * 60_000;
}

/** A native persistent shell outlives the turn unless the user chose to wait for it. */
function isShellService(saved: UnknownRecord | undefined, id: string, persistent = false): boolean {
  return saved?.[id] === true || (persistent && saved?.[`manual:${id}`] !== true);
}

function parseBackgroundJobs(value: unknown): JobInfo[] {
  if (!Array.isArray(value)) throw new Error('Invalid OpenCode v2 background-job list');
  for (const item of value) {
    const job = asRecord(item);
    const time = asRecord(job?.time);
    if (
      !job ||
      !isString(job.id) ||
      !isString(job.sessionID) ||
      !isString(job.status) ||
      !['running', 'completed', 'error', 'cancelled'].includes(String(job.status)) ||
      !isNumber(time?.started) ||
      !Number.isFinite(time.started) ||
      (job.title !== undefined && !isString(job.title)) ||
      !(job.kind === 'shell'
        ? isString(job.shellID) &&
          isString(job.command) &&
          (job.persistent === undefined || isBoolean(job.persistent))
        : job.kind === 'subagent'
          ? isString(job.childSessionID) && isString(job.agent) && isString(job.description)
          : job.kind === 'image'
            ? isString(job.path) && isString(job.model)
            : job.kind === 'video'
              ? isString(job.path)
              : job.kind === 'codemode')
    )
      throw new Error('Invalid OpenCode v2 background job');
  }
  return value as JobInfo[];
}

/** Events after which a loaded session list or session location can be out of date. */
const SESSION_LIST_EVENTS = new Set([
  'server.connected',
  'session.created',
  'session.forked',
  'session.deleted',
  'session.moved',
  'session.renamed',
  'session.archived',
  'session.unarchived',
  'session.metadata.updated',
  'session.permissions',
]);
const JOB_SESSION_MAX_AGE_MS = 60_000;

export class OpenCodeV2Adapter {
  private readonly backgroundWork = new OpenCodeV2BackgroundWork();
  private readonly backgroundServices: OpenCodeV2SessionState;
  private readonly backgroundJudgments = new Map<string, AbortController>();
  private readonly backgroundReviewTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Explicit wait choices made through this adapter: true detaches a service. */
  private readonly manualServiceChoices = new Map<string, boolean>();
  private readonly backgroundProbes = new Map<string, BackgroundProbe>();
  private readonly stuckProcesses = new Map<string, { sessionID: string; reason: string }>();
  /** Processes this window has seen; the first sighting of a long job reviews it at once. */
  private readonly seenBackgroundProcesses = new Set<string>();
  /** In-flight stale-wait refreshes per session; their own publication reports the result. */
  private readonly verifyingWaits = new Map<string, number>();
  private readonly permissions = new Map<string, string>();
  private readonly forms = new Map<string, FormInfo>();
  private readonly formResponses = new Set<string>();
  private readonly messageParents = new Map<string, string>();
  private readonly contexts = new Map<string, V2MessageContext>();
  private readonly inputTypes = new Map<string, string>();
  private readonly failures = new Map<string, V2MessageContext>();
  private readonly submissions = new Map<string, Promise<unknown>>();
  private readonly admissions = new PromptAdmissions();
  /** Whether the last Stop of a chat still applies, also according to other Varro apps. */
  isStopped: (sessionID: string) => boolean = () => true;
  private readonly stopGuards = new Map<string, StopGuard>();
  private readonly deliveries = new Map<string, () => void>();
  private readonly foregroundChildProgress = new Map<string, string>();
  private readonly runningToolTitles = new Map<string, string>();
  private readonly stepFiles = new OpenCodeV2StepFiles();
  private taskControlsGeneration = 0;
  private sessionChanges = 0;
  /** Where background-job sessions live. Every status check needs it, and it changes only by event. */
  private readonly jobSessions = new Map<
    string,
    { at: number; directory: string; parentID?: string }
  >();
  private apiCapabilities: Promise<ReturnType<typeof getOpenCodeApiCapabilities>> | undefined;
  private serverVersion: string | undefined;
  private backgroundJobsAvailable: boolean | undefined;
  private readonly oauth = new Map<
    string,
    {
      integrationID: string;
      attemptID: string;
      providerID: string;
      directory?: string;
      paste: boolean;
      staleCredentialID?: string;
    }
  >();

  constructor(
    private readonly wire: WireRequest,
    private readonly annotations = new OpenCodeV2SessionState(),
    private readonly openExternal: (url: string) => Promise<boolean> = async () => false,
    private readonly generationTiming = new OpenCodeV2GenerationTiming(),
    private readonly classifyBackgroundProcess?: ClassifyBackgroundProcess,
    /** Publishes a session's status, reading `/session/status` unless `status` is given. */
    private readonly backgroundChanged?: (
      sessionID: string,
      directory?: string,
      status?: SessionStatus
    ) => Promise<void>,
    /** Local process-tree sampling; stuck detection is off without it. */
    private readonly sampleProcessTree?: (pid: number) => Promise<ProcessTreeSample | null>
  ) {
    this.backgroundServices = new OpenCodeV2SessionState(
      join(annotations.directory, 'background-services')
    );
  }

  observe(
    type: string,
    data: UnknownRecord,
    eventID?: string,
    eventDirectory?: string,
    created?: unknown,
    sequence?: unknown
  ): void {
    if (type === 'server.connected') {
      this.apiCapabilities = undefined;
      this.backgroundJobsAvailable = undefined;
    }
    if (SESSION_LIST_EVENTS.has(type)) {
      this.sessionChanges += 1;
      if (isString(data.sessionID)) this.jobSessions.delete(data.sessionID);
      // Events are lost while the stream reconnects.
      else this.jobSessions.clear();
    }
    this.generationTiming.observe(type, data, created, sequence);
    this.stepFiles.observe(type, data, created);
    if ((type === 'shell.exited' || type === 'shell.deleted') && isString(data.id))
      this.forgetBackgroundProcess(data.id);
    this.backgroundWork.observe(type, data, eventDirectory);
    const verification = isString(data.sessionID)
      ? this.backgroundWork.takeVerification(data.sessionID)
      : undefined;
    if (verification && isString(data.sessionID))
      this.verifyBackgroundWait(data.sessionID, verification.directory ?? eventDirectory);
    if (isString(data.sessionID) && isString(data.assistantMessageID) && isString(data.id)) {
      const key = `${data.sessionID}:${data.assistantMessageID}:${data.id}`;
      if (type === 'session.tool.progress') {
        const metadata = asRecord(data.metadata);
        if (isString(metadata?.sessionID) && metadata.status === 'running') {
          this.foregroundChildProgress.set(key, metadata.sessionID);
          while (this.foregroundChildProgress.size > 4096)
            this.foregroundChildProgress.delete(this.foregroundChildProgress.keys().next().value!);
        }
        const title = v2ToolTitle(metadata);
        if (title) {
          this.runningToolTitles.set(key, title);
          while (this.runningToolTitles.size > 4096)
            this.runningToolTitles.delete(this.runningToolTitles.keys().next().value!);
        }
      }
      if (
        type === 'session.tool.success' ||
        type === 'session.tool.failed' ||
        type === 'session.tool.called'
      ) {
        this.foregroundChildProgress.delete(key);
        this.runningToolTitles.delete(key);
      }
    }
    if (isString(data.sessionID)) this.guardStop(type, data.sessionID, data, created);
    if (isString(data.sessionID)) {
      const context = { ...this.contexts.get(data.sessionID) };
      const directory = asRecord(data.location)?.directory;
      if (isString(directory)) context.directory = directory;
      if (type === 'session.agent.selected' && isString(data.agent)) context.agent = data.agent;
      const model = asRecord(data.model);
      if (type === 'session.model.selected' && v2ModelRef(model)) context.model = model as ModelRef;
      if (type === 'session.inbox.enqueued' && isString(data.inboxID)) {
        const item = asRecord(data.item);
        const payload = asRecord(item?.payload);
        const goalKickoff =
          item?.type === 'synthetic' &&
          asRecord(payload?.metadata)?.source === 'goal' &&
          isString(payload?.description) &&
          payload.description.length > 0;
        this.inputTypes.set(data.inboxID, goalKickoff ? 'user' : String(item?.type));
      }
      if (type === 'session.inbox.delivered' && isString(data.inboxID)) {
        this.deliveries.get(`${data.sessionID}:${data.inboxID}`)?.();
        if (this.inputTypes.get(data.inboxID) === 'user') {
          context.parentID = data.inboxID;
          context.hasAssistant = false;
          delete context.failedStepID;
        }
        this.inputTypes.delete(data.inboxID);
      }
      if (type === 'session.step.started') context.hasAssistant = true;
      if (type === 'session.step.failed' && isString(data.assistantMessageID)) {
        context.hasAssistant = true;
        if (isVisibleFailure(normalizeV2Error(data.error)))
          context.failedStepID = data.assistantMessageID;
      }
      if (type.startsWith('session.execution.')) {
        delete context.executionEndedAt;
        if (type === 'session.execution.succeeded' && isNumber(created))
          context.executionEndedAt = created;
      }
      if (type === 'session.execution.failed' && eventID) {
        const error = normalizeV2Error(data.error);
        if (error) this.failures.set(eventID.replace(/^evt_/, 'msg_'), { ...context, error });
      }
      this.contexts.set(data.sessionID, context);
      for (const map of [this.contexts, this.inputTypes, this.failures])
        while (map.size > 4096) map.delete(map.keys().next().value!);
    }
    if (type === 'permission.asked' && isString(data.id) && isString(data.sessionID))
      this.permissions.set(data.id, data.sessionID);
    if (type === 'permission.replied' && isString(data.requestID))
      this.permissions.delete(data.requestID);
    if (type === 'form.created') {
      const form = asRecord(data.form);
      if (
        form &&
        isString(form.id) &&
        isString(form.sessionID) &&
        form.sessionID !== 'global' &&
        Array.isArray(form.fields)
      )
        this.forms.set(form.id, form as FormInfo);
    }
    if ((type === 'form.replied' || type === 'form.cancelled') && isString(data.id))
      this.forms.delete(data.id);
  }

  setServerVersion(version: string | undefined): void {
    const next = version ? (extractVersion(version) ?? undefined) : undefined;
    if (next !== this.serverVersion) this.backgroundJobsAvailable = undefined;
    this.serverVersion = next;
  }

  /** Advances with each event that adds, removes, moves or relabels a listed session. */
  get sessionListRevision(): number {
    return this.sessionChanges;
  }

  reset(): void {
    this.sessionChanges += 1;
    this.jobSessions.clear();
    this.serverVersion = undefined;
    this.backgroundJobsAvailable = undefined;
    this.apiCapabilities = undefined;
    for (const controller of this.backgroundJudgments.values()) controller.abort();
    this.backgroundJudgments.clear();
    for (const timer of this.backgroundReviewTimers.values()) clearTimeout(timer);
    this.backgroundReviewTimers.clear();
    this.manualServiceChoices.clear();
    this.backgroundProbes.clear();
    this.stuckProcesses.clear();
    this.seenBackgroundProcesses.clear();
    this.generationTiming.reset();
    this.backgroundWork.reset();
    this.permissions.clear();
    this.forms.clear();
    this.messageParents.clear();
    this.contexts.clear();
    this.inputTypes.clear();
    this.failures.clear();
    this.stopGuards.clear();
    this.oauth.clear();
    this.foregroundChildProgress.clear();
    this.runningToolTitles.clear();
    this.stepFiles.reset();
    this.taskControlsGeneration += 1;
  }

  /** Saved messages omit tool progress, so a refresh would otherwise drop a running tool's title. */
  private applyRunningToolTitles(message: ProjectedV2Message): void {
    for (const part of message.parts) {
      const state = asRecord(part.state);
      if (part.type !== 'tool' || state?.status !== 'running') continue;
      const title = this.runningToolTitles.get(
        `${String(part.sessionID)}:${String(part.messageID)}:${String(part.callID)}`
      );
      if (title) part.state = { ...state, title };
    }
  }

  eventContext(sessionID: string): V2MessageContext | undefined {
    const work = this.backgroundWork.describe(sessionID);
    return {
      ...this.contexts.get(sessionID),
      backgroundPending: this.backgroundWork.isWaiting(sessionID),
      backgroundStartedAt: this.backgroundWork.startedAt(sessionID),
      backgroundCommand: work.command,
      backgroundKind: work.kind,
      backgroundSessionID: work.childSessionID,
      backgroundServices: this.backgroundWork.serviceCount(sessionID),
      backgroundStuck: this.stuckReason(sessionID),
      generationTiming: this.generationTiming,
      takeStepFiles: (messageID) => this.stepFiles.takeFinished(messageID),
    };
  }

  get supportsEditorMcp() {
    return !!this.serverVersion && compareVersions(this.serverVersion, '2.5.1') >= 0;
  }

  async request(
    method: string,
    path: string,
    body: unknown,
    options: OpenCodeRequestOptions = {}
  ): Promise<unknown> {
    options.signal?.throwIfAborted();
    const url = new URL(path, 'http://localhost');
    const route = url.pathname;
    // VS Code lowercases drive letters. OpenCode 2.0.6 can overflow its instruction
    // discovery stack when that differs from the filesystem's uppercase drive.
    const directory = (url.searchParams.get('directory') ?? options.directory)?.replace(
      /^[a-z]:[\\/]/,
      (drive) => drive.toUpperCase()
    );
    const query = (targetPath: string, location = false) => {
      const target = new URL(targetPath, 'http://localhost');
      if (location && directory) target.searchParams.set('location[directory]', directory);
      return target.pathname + target.search;
    };
    const raw = (
      verb: string,
      targetPath: string,
      payload?: unknown,
      maxResponseBytes = options.maxResponseBytes
    ) => {
      options.signal?.throwIfAborted();
      return this.wire(verb, targetPath, payload, {
        ...options,
        maxResponseBytes,
        unscoped: true,
        captureNextCursor: false,
        stripMessageParts: false,
        stripSummaryDiffs: false,
        // Native v2 content is projected below; enforce its wire budget here.
        maxProjectedResponseBytes: maxResponseBytes,
        stripToolAttachments: false,
      });
    };
    const data = async <T>(verb: string, targetPath: string, payload?: unknown): Promise<T> => {
      const response = asRecord(await raw(verb, targetPath, payload));
      if (!response || !('data' in response))
        throw new Error(`Invalid OpenCode v2 response for ${targetPath.split('?')[0]}`);
      return response.data as T;
    };
    const readConfigEntries = async (target: string): Promise<unknown[]> => {
      const entries = await raw('GET', target);
      const documents = Array.isArray(entries) ? entries : asRecord(entries)?.data;
      if (!Array.isArray(documents)) throw new Error('Invalid OpenCode v2 configuration response');
      return documents;
    };
    const readAgents = async () => {
      const target = query('/api/agent', true);
      let agents = await data<AgentInfo[]>('GET', target);
      for (let read = 1; agents.length === 0 && read < EMPTY_AGENT_CATALOG_READS; read += 1) {
        await delay(EMPTY_AGENT_CATALOG_RETRY_MS, undefined, { signal: options.signal });
        agents = await data<AgentInfo[]>('GET', target);
      }
      return agents;
    };
    /** Auto rules would lift configured denials, so the denials have to follow them. */
    const sessionRules = async (permission: unknown, location = directory) => {
      const rules = toNativeRules(permission);
      if (findAutoRules(rules) < 0) return rules;
      const search = location ? `?${new URLSearchParams({ 'location[directory]': location })}` : '';
      const deadline = Date.now() + CONFIGURED_RULES_WAIT_MS;
      try {
        while (true) {
          // Before the agents: a plugin list that is complete now covers the agents read after it.
          const [plugins, config] = await Promise.all([
            data<unknown[]>('GET', `/api/plugin${search}`),
            readConfigEntries(`/api/config${search}`),
          ]);
          const agents = readAgentRules(await data<AgentInfo[]>('GET', `/api/agent${search}`));
          if (hasConfiguredRules(agents, plugins, config))
            return addCarriedRules(rules, getCarriedRules(agents));
          if (Date.now() >= deadline)
            throw new Error('OpenCode did not add the configured rules to its agents in time');
          await delay(CONFIGURED_RULES_RETRY_MS, undefined, { signal: options.signal });
        }
      } catch (cause) {
        options.signal?.throwIfAborted();
        throw new Error(
          'Could not read the deny rules in your OpenCode config, so Auto approve was not applied. Try again.',
          { cause }
        );
      }
    };
    const input = asRecord(body) ?? {};
    if (method === 'GET' && route === '/openapi.json') return raw('GET', '/openapi.json');

    // Internal callers already use a few native permission endpoints.
    if (route.startsWith('/api/')) return raw(method, query(path, true), body);
    if (method === 'POST' && route === '/global/dispose') {
      await raw('POST', '/api/location/reload');
      return true;
    }
    if (method === 'POST' && route === '/instance/dispose') {
      await raw('DELETE', query('/api/debug/location', true));
      return true;
    }
    if (route === '/agent' && method === 'GET') {
      const agents = (await readAgents()).map(projectV2Agent);
      const config = asRecord(await this.request('GET', '/config', undefined, options));
      for (const [name, value] of Object.entries(asRecord(config?.agent) ?? {})) {
        const agent = asRecord(value);
        if (!agent) continue;
        const existing = agents.findIndex((item) => item.name === name);
        if (agent.disabled === true) {
          if (existing >= 0) agents.splice(existing, 1);
          continue;
        }
        const resolvedAgent = agents[existing];
        const model = v2ModelRef(agent.model);
        const normalized = {
          mode: 'primary',
          hidden: false,
          ...resolvedAgent,
          ...agent,
          name,
          permission: agent.permission ?? resolvedAgent?.permission,
          options: {
            ...asRecord(resolvedAgent?.options),
            ...asRecord(asRecord(agent.request)?.body),
          },
          model: model
            ? {
                providerID: model.providerID,
                modelID: model.id,
                variant: model.variant,
              }
            : resolvedAgent?.model,
        };
        if (existing >= 0) agents[existing] = normalized;
        else agents.push(normalized);
      }
      return agents;
    }
    if (route === '/provider' || route === '/config/providers')
      return this.providers(route, directory, options);
    if (route === '/provider/auth') {
      const providers = await data<ProviderInfo[]>('GET', query('/api/provider', true));
      const integrations = await data<IntegrationInfo[]>('GET', query('/api/integration', true));
      return {
        ...Object.fromEntries(
          integrations.map((integration) => [integration.id, v1AuthMethods(integration)])
        ),
        ...Object.fromEntries(
          providers.map((provider) => [
            provider.id,
            v1AuthMethods(
              integrations.find((item) => item.id === (provider.integrationID ?? provider.id))
            ),
          ])
        ),
      };
    }
    if (route === '/model/default') {
      const config = asRecord(await this.request('GET', '/config', undefined, options));
      if (isString(config?.model)) {
        const match = config.model.match(/^([^/]+)\/(.+?)(?:#(.+))?$/);
        if (match) return { providerID: match[1], modelID: match[2], variant: match[3] };
      }
      const model = await data<ModelInfo | null>('GET', query('/api/model/default', true));
      return model ? { providerID: model.providerID, modelID: model.id } : null;
    }
    if (route === '/config' || route === '/global/config') {
      if (method !== 'GET')
        throw new Error('OpenCode v2 configuration updates must target a configuration file');
      const documents = await readConfigEntries(query('/api/config', true));
      const config: UnknownRecord = {};
      for (const document of documents) {
        const entry = asRecord(document);
        const info = asRecord(entry?.info);
        if (info) mergeConfiguration(config, info);
      }
      const agents = Object.fromEntries(
        Object.entries(asRecord(config.agents) ?? {}).map(([name, value]) => {
          const agent = asRecord(value) ?? {};
          return [
            name,
            {
              ...agent,
              model: legacyModel(agent.model),
              prompt: agent.system,
              permission: legacyRules(agent.permissions),
            },
          ];
        })
      );
      return {
        ...config,
        model: legacyModel(config.model),
        small_model: asRecord(agents.title)?.model,
        agent: agents,
        provider: config.providers,
        command: config.commands,
        permission: legacyRules(config.permissions),
        compaction: {
          ...asRecord(config.compaction),
          reserved: asRecord(config.compaction)?.buffer,
        },
      };
    }
    if (route === '/session/status') {
      const version = this.backgroundWork.snapshotVersion();
      const generation = this.taskControlsGeneration;
      const [active, shells, jobs] = await Promise.all([
        data<Record<string, SessionActive>>('GET', '/api/session/active'),
        data<ShellInfo[]>('GET', query('/api/shell', true)),
        this.readBackgroundJobs((target) => data<unknown>('GET', target), directory),
      ]);
      const nativeShells = [...(jobs?.values() ?? [])].flat().filter((job) => job.kind === 'shell');
      const choices = await this.readBackgroundServiceChoices(
        shells,
        nativeShells.map((job) => job.sessionID)
      );
      options.signal?.throwIfAborted();
      if (generation !== this.taskControlsGeneration)
        throw new Error('OpenCode background status was reset');
      const persistentIDs = new Set<string>();
      const serviceIDs = new Set<string>();
      for (const job of nativeShells) {
        if (job.persistent) persistentIDs.add(job.shellID);
        if (isShellService(choices.get(job.sessionID), job.shellID, job.persistent))
          serviceIDs.add(job.shellID);
      }
      for (const shell of shells) {
        const sessionID = shell.metadata.sessionID;
        if (!isString(sessionID)) continue;
        if (shell.metadata.persistent === true) persistentIDs.add(shell.id);
        if (isShellService(choices.get(sessionID), shell.id, persistentIDs.has(shell.id)))
          serviceIDs.add(shell.id);
      }
      const previouslyWaiting = this.backgroundWork.waitingIDs();
      const waiting = this.backgroundWork.reconcile(
        shells,
        new Set(Object.keys(active)),
        directory,
        version,
        serviceIDs,
        jobs
      );
      // No server event announces that a wait ended, so publish it to views other than this caller.
      for (const id of previouslyWaiting) {
        if (waiting.includes(id) || active[id] || this.verifyingWaits.has(id)) continue;
        const ended: SessionStatus = { type: 'idle' };
        const backgroundServices = this.backgroundWork.serviceCount(id);
        if (backgroundServices > 0) ended.backgroundServices = backgroundServices;
        this.notifyBackgroundChange(id, directory, ended);
      }
      for (const shell of shells) {
        const sessionID = shell.metadata.sessionID;
        if (shell.status !== 'running' || !isString(sessionID)) continue;
        const saved = choices.get(sessionID) ?? {};
        this.applyStuck(shell.id, sessionID, saved[`stuck:${shell.id}`]);
        const review = asRecord(saved[`review:${shell.id}`]);
        const manual = saved[`manual:${shell.id}`] === true;
        // An explicit service is never reviewed. Explicit waits are reviewed only for stuck evidence.
        if (
          (persistentIDs.has(shell.id) && !manual) ||
          (manual && saved[shell.id] !== false) ||
          (!manual && isBoolean(saved[shell.id]) && !review)
        ) {
          this.cancelBackgroundReview(shell.id);
          continue;
        }
        if (!this.backgroundProbes.has(shell.id)) {
          const probe = parseBackgroundProbe(saved[`probe:${shell.id}`]);
          if (probe) this.backgroundProbes.set(shell.id, probe);
        }
        // A window restart checks a long blocking job once, at once. The saved sample above
        // lets that first review compare instead of waiting for a second sample.
        const firstSighting = !this.seenBackgroundProcesses.has(shell.id);
        this.seenBackgroundProcesses.add(shell.id);
        const reviewNow =
          firstSighting &&
          !!this.sampleProcessTree &&
          saved[shell.id] !== true &&
          Date.now() - shell.time.started >= STUCK_RESTART_REVIEW_MS;
        this.scheduleBackgroundJudgment(
          shell,
          sessionID,
          directory,
          !reviewNow && isNumber(review?.next) && Number.isFinite(review.next)
            ? review.next
            : undefined,
          manual
        );
      }
      return Object.fromEntries([
        ...Object.entries(active).map(([id, status]) => {
          if (status.type !== 'running')
            throw new Error('Invalid OpenCode v2 active-session status');
          const backgroundServices = this.backgroundWork.serviceCount(id);
          const projected: SessionStatus = { type: 'busy' };
          if (backgroundServices > 0) projected.backgroundServices = backgroundServices;
          return [id, projected];
        }),
        ...waiting.map((id) => {
          const backgroundServices = this.backgroundWork.serviceCount(id);
          const work = this.backgroundWork.describe(id);
          const projected: SessionStatus = {
            type: 'busy',
            background: true,
            backgroundStartedAt: this.backgroundWork.startedAt(id),
            backgroundCommand: work.command,
          };
          if (work.kind) projected.backgroundKind = work.kind;
          if (work.childSessionID) projected.backgroundSessionID = work.childSessionID;
          if (backgroundServices > 0) projected.backgroundServices = backgroundServices;
          const stuck = this.stuckReason(id);
          if (stuck) projected.backgroundStuck = stuck;
          return [id, projected];
        }),
        ...this.backgroundWork
          .serviceSessionIDs()
          .filter((id) => !active[id] && !waiting.includes(id))
          .map((id) => [
            id,
            { type: 'idle', backgroundServices: this.backgroundWork.serviceCount(id) },
          ]),
      ]);
    }
    if ((route === '/session' || route === '/experimental/session') && method === 'GET') {
      const target = new URL('/api/session', 'http://localhost');
      for (const key of ['limit', 'search', 'parentID', 'cursor', 'order']) {
        const value = url.searchParams.get(key);
        if (value) target.searchParams.set(key, value);
      }
      // Legacy archived=true includes both states. Native true means archived-only,
      // so do not forward it: usage reports and global history need both states.
      if (
        url.searchParams.get('archivedOnly') === 'true' &&
        (await this.capabilities(options)).sessionArchiving
      )
        target.searchParams.set('archived', 'true');
      if (options.sessionProjectID) {
        target.searchParams.set('project', options.sessionProjectID);
      } else if (url.searchParams.get('scope') === 'project' && directory) {
        const location = asRecord(await raw('GET', query('/api/location', true)));
        const projectID = asRecord(location?.project)?.id;
        if (isString(projectID)) target.searchParams.set('project', projectID);
        else if (route === '/session') target.searchParams.set('directory', directory);
      } else if (route === '/session' && directory) {
        target.searchParams.set('directory', directory);
      }
      if (url.searchParams.get('roots') === 'true') target.searchParams.set('parentID', 'null');
      const result = (await raw('GET', target.pathname + target.search)) as SessionsResponse;
      if (!Array.isArray(result?.data)) throw new Error('Invalid OpenCode v2 session list');
      // V2 supplies a cursor for every nonempty page, even the last one. Count
      // raw rows before filtering so sparse scope searches keep scanning full pages.
      const filter = options.sessionDirectoryFilter;
      const nextCursor =
        (options.sessionDirectoriesOnly || filter) &&
        result.data.length < Number(target.searchParams.get('limit'))
          ? undefined
          : (result.cursor?.next ?? undefined);
      if (options.sessionDirectoriesOnly) {
        return {
          data: result.data.map(({ id, parentID, projectID, location, metadata }) => ({
            id,
            parentID,
            projectID,
            directory: location.directory,
            metadata,
          })),
          nextCursor,
        };
      }
      const rows = filter
        ? result.data.filter((session) => filter(session.location.directory, session.projectID))
        : result.data;
      const sessions = await Promise.all(rows.map((session) => this.session(session, options)));
      return options.captureNextCursor ? { data: sessions, nextCursor } : sessions;
    }
    if (route === '/session' && method === 'POST') {
      const session = await data<SessionInfo>('POST', '/api/session', {
        title: input.title,
        id: input.id,
        metadata: input.metadata,
        permissions:
          input.permission !== undefined ? await sessionRules(input.permission) : undefined,
        model: v2ModelRef(input.model),
        agent: input.agent,
        location: directory ? { directory } : undefined,
      });
      if (input.parentID) await this.annotations.update(session.id, { parentID: input.parentID });
      return this.session(session, options);
    }
    if (route === '/permission' && method === 'GET') {
      const requests = await data<PermissionRequest[]>(
        'GET',
        query('/api/permission/request', true)
      );
      for (const request of requests) this.permissions.set(request.id, request.sessionID);
      return requests.map(projectV2Permission);
    }
    if (route === '/question' && method === 'GET') {
      const forms = await data<FormInfo[]>('GET', query('/api/form', true));
      // MCP elicitation uses a location-owned "global" sentinel, not a session.
      // Leave those forms pending for a client with location-scoped form UI.
      const sessionForms = forms.filter((form) => form.sessionID !== 'global');
      for (const form of sessionForms) this.forms.set(form.id, form);
      return sessionForms.map(projectV2Form);
    }
    const approval = route.match(/^\/(permission|question)\/([^/]+)\/(reply|reject)$/);
    if (approval) {
      const id = decodeURIComponent(approval[2]!);
      const kind = approval[1];
      if (kind === 'permission') {
        if (!this.permissions.has(id)) await this.request('GET', '/permission', undefined, options);
        const sessionID = this.permissions.get(id);
        if (!sessionID) throw new Error(`404 Permission request not found: ${id}`);
        await raw(
          'POST',
          `/api/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(id)}/reply`,
          { decision: input.reply, message: v2PermissionReplyMessage(input.reply, input.message) }
        );
        this.permissions.delete(id);
      } else {
        if (!this.forms.has(id)) await this.request('GET', '/question', undefined, options);
        const form = this.forms.get(id);
        if (!form) throw new Error('OpenCode question is no longer pending');
        if (this.formResponses.has(id))
          throw new Error('A response to this native form is already in progress');
        const target = `/api/session/${encodeURIComponent(form.sessionID)}/form/${encodeURIComponent(id)}`;
        this.formResponses.add(id);
        try {
          if (approval[3] === 'reject') await raw('DELETE', target);
          else {
            if (
              input.kind !== 'native-form' ||
              input.sessionID !== form.sessionID ||
              !isNativeFormAnswer(input.answer) ||
              Object.keys(input).some((key) => !['kind', 'sessionID', 'answer'].includes(key))
            ) {
              throw new Error('Native forms require keyed, typed answers. Reload the Varro view.');
            }
            const native = parseNativeForm(form);
            if (!native || native.fields.some((field) => field.type === 'unsupported')) {
              throw new Error(
                'This native form contains unsupported fields. Answer in another OpenCode client or skip it.'
              );
            }
            await raw('POST', `${target}/reply`, { answer: input.answer });
          }
          this.forms.delete(id);
        } finally {
          this.formResponses.delete(id);
        }
      }
      return true;
    }
    const sessionRoute = route.match(/^\/session\/([^/]+)(?:\/(.*))?$/);
    if (sessionRoute) {
      const sessionID = decodeURIComponent(sessionRoute[1]!);
      const endpoint = `/api/session/${encodeURIComponent(sessionID)}`;
      const action = sessionRoute[2] ?? '';
      if (method === 'GET' && (action === 'context-usage' || action === 'context-raw')) {
        const target = `/api/experimental/session/${encodeURIComponent(sessionID)}/context`;
        return data(
          'GET',
          action === 'context-usage'
            ? `${target}/usage?topItems=8&includeText=false`
            : `${target}/raw?includePrompt=${url.searchParams.get('includePrompt') === 'true'}`
        );
      }
      if (action === 'goal' && method === 'GET') {
        const response = asRecord(
          await raw('POST', query('/api/rpc/opencode.goal/get', true), {
            input: { sessionID },
          })
        );
        if (response?.output === null) return null;
        const goal = parseSessionGoal(response?.output);
        if (!goal) throw new Error('Invalid OpenCode goal response');
        return goal;
      }
      if (
        (action === 'child-task-controls' && method === 'GET') ||
        ((action === 'interrupt-child' || action === 'background-parent') && method === 'POST')
      ) {
        if (body !== undefined) throw new Error('Child task controls do not accept a body');
        const generation = this.taskControlsGeneration;
        const assertTaskConnection = () => {
          options.signal?.throwIfAborted();
          if (generation !== this.taskControlsGeneration)
            throw new Error(
              'Connection changed while managing child work. Refresh before retrying.'
            );
        };
        const child = await data<SessionInfo>('GET', endpoint);
        if (directory && !isSameWorkspacePath(child.location.directory, directory))
          throw new Error('Conversation moved. Refresh before managing this child.');
        const parentID = child.parentID;
        const parentEndpoint = parentID ? `/api/session/${encodeURIComponent(parentID)}` : null;
        if (parentEndpoint) {
          const parent = await data<SessionInfo>('GET', parentEndpoint);
          if (!isSameWorkspacePath(parent.location.directory, child.location.directory))
            throw new Error('Child task controls require parent and child in the same directory');
        }
        const spec = asRecord(await raw('GET', '/openapi.json'));
        const paths = asRecord(spec?.paths);
        const interrupt = asRecord(asRecord(paths?.['/api/session/{sessionID}/interrupt'])?.post);
        const background = asRecord(asRecord(paths?.['/api/session/{sessionID}/background'])?.post);
        const parameters = Array.isArray(interrupt?.parameters) ? interrupt.parameters : [];
        const resume = parameters.map(asRecord).find((entry) => entry?.name === 'resume');
        const resumeSchema = asRecord(resume?.schema);
        const resumeVariants = Array.isArray(resumeSchema?.anyOf)
          ? resumeSchema.anyOf
          : [resumeSchema];
        const supportsNoResume = resumeVariants.some((variant) => {
          const values = asRecord(variant)?.enum;
          return Array.isArray(values) && values.includes('false') && values.includes('true');
        });
        const stopChild = Boolean(
          parentID &&
          interrupt?.operationId === 'session.interrupt' &&
          resume?.in === 'query' &&
          supportsNoResume
        );
        if (action === 'interrupt-child') {
          if (!stopChild) throw new Error('Child-only interruption is unavailable on this server');
          assertTaskConnection();
          // Unlike abort, this neither resolves the root nor deletes background shells.
          const result = asRecord(await raw('POST', `${endpoint}/interrupt?resume=false`, {}));
          assertTaskConnection();
          if (!isBoolean(result?.interrupted))
            throw new Error('Invalid native child interruption acknowledgement');
          return { interrupted: result.interrupted };
        }
        let backgroundEligible = false;
        let messages: SessionMessageInfo[] = [];
        if (parentEndpoint && background?.operationId === 'session.background') {
          messages = await data<SessionMessageInfo[]>(
            'GET',
            `${parentEndpoint}/message?limit=50&order=desc`
          );
          const latest = messages.find((message) => message.type === 'assistant');
          // Native subagent progress establishes a foreground child link. Do not infer
          // eligibility from a shell, a local status, or a compatibility annotation.
          backgroundEligible = Boolean(
            latest?.type === 'assistant' &&
            latest.content.some(
              (part) =>
                part.type === 'tool' &&
                part.name === 'subagent' &&
                part.state.status === 'running' &&
                part.state.input.background !== true &&
                ((part.state.metadata?.sessionID === sessionID &&
                  part.state.metadata?.status === 'running') ||
                  this.foregroundChildProgress.get(`${parentID}:${latest.id}:${part.id}`) ===
                    sessionID)
            )
          );
        }
        assertTaskConnection();
        if (action === 'child-task-controls')
          return {
            parentID: parentID ?? null,
            stopChild,
            backgroundEligible,
            directory: child.location.directory,
          };
        if (!backgroundEligible || !parentEndpoint)
          throw new Error('No verified foreground child work is eligible for background handoff');
        const before = new Set(messages.map((message) => message.id));
        const pendingBefore = await data<SessionInboxInfo[]>('GET', `${parentEndpoint}/inbox`);
        for (const item of pendingBefore) before.add(item.id);
        assertTaskConnection();
        await raw('POST', `${parentEndpoint}/background`, {});
        assertTaskConnection();
        // Read admission before projection so delivery between reads cannot hide
        // the native guidance from both snapshots.
        const pendingAfter = await data<SessionInboxInfo[]>('GET', `${parentEndpoint}/inbox`);
        const after = await data<SessionMessageInfo[]>(
          'GET',
          `${parentEndpoint}/message?limit=50&order=desc`
        );
        assertTaskConnection();
        // The native route is a no-op if the job finished between inspection and
        // execution. Its durable guidance, not HTTP 204 alone, proves a handoff.
        return {
          backgrounded:
            pendingAfter.some(
              (item) =>
                !before.has(item.id) &&
                item.type === 'synthetic' &&
                item.payload.text.startsWith(
                  'User requested that active blocking work be moved to the background.\n'
                )
            ) ||
            after.some(
              (message) =>
                !before.has(message.id) &&
                message.type === 'synthetic' &&
                message.text.startsWith(
                  'User requested that active blocking work be moved to the background.\n'
                )
            ),
        };
      }
      if (action === 'side-question' && method === 'POST') {
        if (
          Object.keys(input).some((key) => !['question', 'context', 'history'].includes(key)) ||
          !isString(input.question) ||
          !input.question.trim() ||
          (input.context !== undefined && !isString(input.context))
        ) {
          throw new Error('Invalid side question');
        }
        const history = input.history === undefined ? [] : input.history;
        if (!Array.isArray(history) || history.length >= MAX_SIDE_QUESTION_TURNS) {
          throw new Error('Invalid side-question history');
        }
        const turns: SideQuestionTurn[] = [];
        for (const value of history) {
          const turn = asRecord(value);
          if (
            !turn ||
            Object.keys(turn).some((key) => !['question', 'context', 'answer'].includes(key)) ||
            !isString(turn.question) ||
            !turn.question.trim() ||
            turn.question.length > MAX_SIDE_QUESTION_LENGTH ||
            (turn.context !== undefined && !isString(turn.context)) ||
            !isString(turn.answer) ||
            !turn.answer.trim() ||
            turn.answer.length > MAX_SIDE_QUESTION_ANSWER_LENGTH
          ) {
            throw new Error('Invalid side-question history');
          }
          turns.push({ question: turn.question, context: turn.context, answer: turn.answer });
        }
        const request: SideQuestionRequest = {
          question: input.question,
          context: input.context,
          history: turns,
        };
        const limitError = getSideQuestionLimitError(request);
        if (limitError) throw new Error(limitError);
        const canonical = await data<unknown>('GET', endpoint);
        const session = asRecord(canonical);
        const sessionDirectory = asRecord(session?.location)?.directory;
        if (
          session?.id !== sessionID ||
          !isString(sessionDirectory) ||
          (directory && !isSameWorkspacePath(sessionDirectory, directory))
        ) {
          throw new Error(
            'Conversation location changed. Reopen it before asking a side question.'
          );
        }
        const result = await data<unknown>('POST', `${endpoint}/generate`, {
          prompt: await tracePrompt(this, {
            purpose: 'side-question',
            sessionID,
            directory,
            signal: options.signal,
            prompt: [
              'The user is asking a quick side question about the conversation so far.',
              'Answer directly and concisely in Markdown from what you already know.',
              'Do not call any tools and do not take any actions.',
              'File and line references do not imply file contents. Use only included text or existing conversation context, and do not claim to read files.',
              ...(turns.length
                ? [
                    'This is a follow-up in a side conversation. Its earlier questions and answers, oldest first:',
                    JSON.stringify(turns),
                    'These earlier side questions and answers take priority over the main conversation. When the follow-up refers to something said earlier, look for it here first, and use the main conversation only if it is not here.',
                    'Answer the following follow-up:',
                  ]
                : []),
              '',
              formatSideQuestion(request).trim(),
            ].join('\n'),
          }),
        });
        const text = asRecord(result)?.text;
        if (!isString(text) || !text.trim()) {
          throw new Error('OpenCode returned no answer. Side questions cannot run tools.');
        }
        if (text.length > MAX_SIDE_QUESTION_ANSWER_LENGTH) {
          throw new Error('The side-question answer was too long. Try a narrower question.');
        }
        return { text: text.trim() };
      }
      if (method === 'GET' && action === 'background-process') {
        const shells = await data<ShellInfo[]>('GET', query('/api/shell', true));
        const services = await this.backgroundServices.read(sessionID);
        return shells
          .filter((shell) => shell.metadata.sessionID === sessionID)
          .map((shell): BackgroundProcess => {
            const service = isShellService(services, shell.id, shell.metadata.persistent === true);
            const stuck = asRecord(services[`stuck:${shell.id}`])?.reason;
            return {
              id: shell.id,
              status: shell.status,
              command: shell.command.slice(0, 16 * 1024),
              cwd: shell.cwd,
              pid: shell.pid,
              exit: shell.exit,
              signal: shell.signal,
              time: shell.time,
              service: service || undefined,
              callID: isString(shell.metadata.callID) ? shell.metadata.callID : undefined,
              stuck:
                !service && shell.status === 'running' && isString(stuck) && stuck
                  ? stuck
                  : undefined,
            };
          });
      }
      const backgroundProcess = action.match(/^background-process\/([^/]+)$/);
      if (backgroundProcess && (method === 'PATCH' || method === 'DELETE')) {
        if (method === 'PATCH' && !isBoolean(input.service))
          throw new Error('Background process service must be a boolean');
        const shellID = decodeURIComponent(backgroundProcess[1]!);
        const shellEndpoint = query(`/api/shell/${encodeURIComponent(shellID)}`, true);
        const shell = await data<ShellInfo>('GET', shellEndpoint);
        if (shell.id !== shellID || shell.metadata.sessionID !== sessionID)
          throw new Error('404 Background process not found');
        if (method === 'DELETE') {
          // Deleting a shell out from under its job reports a failure to the agent.
          const cancelled = await this.cancelShellJob(sessionID, shellID, raw);
          if (!cancelled) await raw('DELETE', shellEndpoint);
          this.forgetBackgroundProcess(shellID);
          this.backgroundWork.observe('shell.deleted', { id: shellID }, directory);
          this.notifyBackgroundChange(sessionID, directory);
          return true;
        }
        if (shell.status !== 'running') throw new Error('Background process is no longer running');
        const service = input.service === true;
        this.manualServiceChoices.set(shellID, service);
        this.cancelBackgroundReview(shellID);
        this.backgroundWork.observe('shell.created', { info: shell }, directory);
        const patch: UnknownRecord = { [shellID]: service, [`manual:${shellID}`]: true };
        // A service is not expected to finish, so it cannot be stuck.
        if (service) {
          patch[`stuck:${shellID}`] = undefined;
          patch[`probe:${shellID}`] = undefined;
        }
        try {
          await this.backgroundServices.update(sessionID, patch, options.signal);
        } catch (error) {
          this.manualServiceChoices.delete(shellID);
          this.queueBackgroundReview(shellID, sessionID, directory, Date.now() + 60_000);
          throw error;
        }
        this.backgroundWork.setService(shellID, service);
        if (service) {
          this.stuckProcesses.delete(shellID);
          this.backgroundProbes.delete(shellID);
        } else {
          // Explicit waits stay under review, but only for stuck evidence.
          this.queueBackgroundReview(
            shellID,
            sessionID,
            directory,
            nextBackgroundReviewAt(shell.time.started, Date.now())
          );
        }
        this.notifyBackgroundChange(sessionID, directory);
        return true;
      }
      const backgroundOutput = action.match(/^background-process\/([^/]+)\/output$/);
      if (method === 'GET' && backgroundOutput) {
        const shellID = decodeURIComponent(backgroundOutput[1]!);
        const shellEndpoint = `/api/shell/${encodeURIComponent(shellID)}`;
        const shell = await data<ShellInfo>('GET', query(shellEndpoint, true));
        if (shell.metadata.sessionID !== sessionID)
          throw new Error('404 Background process not found');
        const target = new URL(query(`${shellEndpoint}/output`, true), 'http://localhost');
        const cursor = url.searchParams.get('cursor');
        if (cursor !== null && (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor))))
          throw new Error('Invalid background output cursor');
        // On first open, inspect the size then read only the tail. Never transfer a full log.
        target.searchParams.set('cursor', cursor ?? '0');
        target.searchParams.set(
          'limit',
          cursor === null ? '1' : String(BACKGROUND_OUTPUT_CHUNK_BYTES)
        );
        const first = await data<BackgroundProcessOutput>('GET', target.pathname + target.search);
        if (cursor !== null) return first;
        const start = Math.max(0, first.size - BACKGROUND_OUTPUT_CHUNK_BYTES);
        target.searchParams.set('cursor', String(start));
        target.searchParams.set('limit', String(BACKGROUND_OUTPUT_CHUNK_BYTES));
        const output = await data<BackgroundProcessOutput>('GET', target.pathname + target.search);
        return { ...output, truncated: start > 0 || output.truncated };
      }
      const restoreGenerationTiming = async (messages: readonly SessionMessageInfo[]) => {
        try {
          // Timing metadata is optional. Bound annotation reads and admission as
          // well as the log fetch; never wait for its queued disk writes to paint history.
          await withStartupDeadline(
            (signal) =>
              this.generationTiming.restore(
                sessionID,
                messages,
                async (after) => {
                  const log = await this.wire(
                    'GET',
                    `/api/experimental/session/${encodeURIComponent(sessionID)}/log?follow=false&after=${after}`,
                    undefined,
                    {
                      unscoped: true,
                      maxResponseBytes: Math.min(
                        options.maxResponseBytes ?? 2 * 1024 * 1024,
                        2 * 1024 * 1024
                      ),
                      signal,
                    }
                  );
                  if (!isString(log))
                    throw new Error('Invalid OpenCode generation timing log response');
                  return log;
                },
                signal
              ),
            2000,
            'Generation timing lookup',
            options.signal
          );
        } catch (error) {
          options.signal?.throwIfAborted();
          logger.warn(
            `Could not restore optional generation timing: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      };
      if (!action) {
        if (method === 'GET')
          return this.session(await data<SessionInfo>('GET', endpoint), options);
        if (method === 'DELETE') {
          await raw('DELETE', endpoint);
          await this.annotations.remove(sessionID);
          return true;
        }
        if (method === 'PATCH') {
          const time = asRecord(input.time);
          const changesArchive = Boolean(time && Object.hasOwn(time, 'archived'));
          if (
            changesArchive &&
            time?.archived !== null &&
            time?.archived !== undefined &&
            (!isNumber(time?.archived) || !Number.isFinite(time.archived))
          )
            throw new Error('Invalid session archive timestamp');
          const nativeArchive =
            changesArchive && (await this.capabilities(options)).sessionArchiving;
          let permissions =
            input.permission !== undefined ? toNativeRules(input.permission) : undefined;
          if (permissions && findAutoRules(permissions) >= 0) {
            const stored = await data<SessionInfo>('GET', endpoint);
            permissions = await sessionRules(permissions, stored.location.directory);
            // Every send refreshes these rules. Most of the time nothing changed.
            if (hasSameRules(permissions, stored.permissions)) permissions = undefined;
          }
          if (input.title !== undefined || permissions || nativeArchive) {
            const nativePatch: UnknownRecord = { title: input.title, permissions };
            if (nativeArchive) nativePatch.archived = isNumber(time?.archived);
            await raw('PATCH', endpoint, nativePatch);
          }
          const patch: UnknownRecord = {};
          if (input.metadata !== undefined) patch.metadata = input.metadata;
          if (time) {
            const localTime = { ...time };
            if (nativeArchive) delete localTime.archived;
            if (Object.keys(localTime).length) patch.time = localTime;
          }
          if (Object.keys(patch).length)
            await this.annotations.update(sessionID, patch, options.signal);
          return this.session(await data<SessionInfo>('GET', endpoint), options);
        }
      }
      if (action === 'children' && options.captureNextCursor) {
        // One page for a caller with its own limit on how many children it can use.
        const limit = Number(url.searchParams.get('limit')) || 1000;
        const cursor = url.searchParams.get('cursor');
        const page = (await raw(
          'GET',
          `/api/session?parentID=${encodeURIComponent(sessionID)}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
        )) as SessionsResponse;
        return {
          data: await Promise.all(
            // The API description that this can load is shared, not part of the caller's read.
            page.data.map((session) =>
              this.session(session, { ...options, stepFilesBudget: undefined })
            )
          ),
          nextCursor: page.data.length < limit ? undefined : (page.cursor?.next ?? undefined),
        };
      }
      if (action === 'children') {
        const limit = 1000;
        const children: SessionInfo[] = [];
        const seen = new Set<string>();
        let cursor: string | undefined;
        do {
          const page = (await raw(
            'GET',
            `/api/session?parentID=${encodeURIComponent(sessionID)}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
          )) as SessionsResponse;
          children.push(...page.data);
          // OpenCode returns a next cursor with every non-empty page.
          cursor = page.data.length < limit ? undefined : (page.cursor?.next ?? undefined);
          if (cursor && seen.has(cursor))
            throw new Error('OpenCode repeated a session pagination cursor');
          if (cursor) seen.add(cursor);
        } while (cursor);
        return Promise.all(children.map((session) => this.session(session, options)));
      }
      if (action === 'followup-usage' && method === 'GET') {
        if (body !== undefined) throw new Error('Follow-up usage does not accept a body');
        return readSessionFollowupUsage(
          {
            readInbox: () => data<SessionInboxInfo[]>('GET', `${endpoint}/inbox`),
            readPage: async (cursor, limit) =>
              (await raw(
                'GET',
                cursor
                  ? `${endpoint}/message?limit=${limit}&cursor=${encodeURIComponent(cursor)}`
                  : `${endpoint}/message?limit=${limit}&order=desc`
              )) as SessionMessagesResponse,
          },
          { maxBytes: options.maxResponseBytes }
        );
      }
      if (action === 'step-files' && method === 'GET') {
        const session = await data<SessionInfo>('GET', endpoint);
        return readV2SessionStepRecord(
          {
            id: sessionID,
            parentID: session.parentID,
            createdAt: session.time.created,
            revertID: session.revert?.messageID,
            forkID: session.fork?.sessionID,
            busySince: getBusySince(session.time.busy, session.time.idle),
            projectID: session.projectID,
            directory: session.location.directory,
            subpath: session.subpath,
          },
          async (cursor, limit, maxBytes) =>
            (await raw(
              'GET',
              cursor
                ? `${endpoint}/message?limit=${limit}&cursor=${encodeURIComponent(cursor)}`
                : `${endpoint}/message?limit=${limit}&order=desc`,
              undefined,
              maxBytes
            )) as SessionMessagesResponse,
          options.stepFilesBudget,
          async (sourceID, filter, maxBytes) =>
            (await raw(
              'GET',
              `/api/session/${encodeURIComponent(sourceID)}/message?${filter}`,
              undefined,
              maxBytes
            )) as SessionMessagesResponse
        );
      }
      if (action === 'message' && method === 'GET') {
        const target = new URL(`${endpoint}/message`, 'http://localhost');
        target.searchParams.set('order', 'desc');
        const limit = url.searchParams.has('limit')
          ? Number(url.searchParams.get('limit'))
          : Infinity;
        if (!(limit > 0)) throw new Error('Invalid message page limit');
        const collected: SessionMessageInfo[] = [];
        const records: SessionMessageInfo[] = [];
        let cursor = url.searchParams.get('before') ?? undefined;
        const seen = new Set<string>();
        let bytes = 0;
        // Read pending inputs first so delivery between the two reads cannot hide a prompt.
        // Older pages keep their transcript-only boundaries and cursor semantics.
        const inbox = cursor ? [] : await data<SessionInboxInfo[]>('GET', `${endpoint}/inbox`);
        if (!Array.isArray(inbox)) throw new Error('Invalid OpenCode v2 session inbox');
        bytes += Buffer.byteLength(JSON.stringify(inbox));
        do {
          target.searchParams.set('limit', String(Math.min(200, limit - collected.length)));
          if (cursor) {
            target.searchParams.set('cursor', cursor);
            target.searchParams.delete('order');
          }
          const result = (await raw(
            'GET',
            target.pathname + target.search
          )) as SessionMessagesResponse;
          if (!Array.isArray(result?.data)) throw new Error('Invalid OpenCode v2 message page');
          bytes += Buffer.byteLength(JSON.stringify(result.data));
          if (bytes > (options.maxResponseBytes ?? 16 * 1024 * 1024))
            throw new OpenCodeResponseTooLargeError(options.maxResponseBytes ?? 16 * 1024 * 1024);
          records.push(...result.data);
          collected.push(...result.data.filter(isV2TranscriptMessage));
          cursor = result.cursor?.next ?? undefined;
          if (cursor && seen.has(cursor))
            throw new Error('OpenCode repeated a message pagination cursor');
          if (cursor) seen.add(cursor);
        } while (cursor && collected.length < limit);
        const ordered = records.toReversed();
        const firstAssistant = ordered.findIndex(
          (message) =>
            message.type === 'assistant' ||
            message.type === 'skill' ||
            message.type === 'shell' ||
            (message.type === 'idle' &&
              (message.outcome === 'failed' || message.outcome === 'interrupted'))
        );
        const firstUser = ordered.findIndex(isV2UserPrompt);
        let parent =
          firstAssistant >= 0 ? (this.messageParents.get(ordered[firstAssistant]!.id) ?? '') : '';
        let assistantFailed = false;
        // V2 messages omit parent IDs. Read context outside the page without adding rows or changing its cursor.
        if (!parent && firstAssistant >= 0 && (firstUser < 0 || firstAssistant < firstUser)) {
          let contextCursor = cursor;
          const contextCursors = new Set<string>();
          while (contextCursor) {
            if (contextCursors.has(contextCursor))
              throw new Error('OpenCode repeated a context pagination cursor');
            contextCursors.add(contextCursor);
            const context = (await raw(
              'GET',
              `${endpoint}/message?limit=200&cursor=${encodeURIComponent(contextCursor)}`
            )) as SessionMessagesResponse;
            if (!Array.isArray(context?.data)) throw new Error('Invalid OpenCode v2 context page');
            bytes += Buffer.byteLength(JSON.stringify(context.data));
            if (bytes > (options.maxResponseBytes ?? 16 * 1024 * 1024))
              throw new OpenCodeResponseTooLargeError(options.maxResponseBytes ?? 16 * 1024 * 1024);
            const user = context.data.find(isV2UserPrompt);
            const preceding = context.data.slice(0, user ? context.data.indexOf(user) : undefined);
            assistantFailed ||= preceding.some(hasVisibleAssistantFailure);
            if (user) {
              parent = user.id;
              break;
            }
            if (!context.data.length) break;
            contextCursor = context.cursor?.next ?? undefined;
          }
        }
        const directories = await this.readMessageDirectories(
          sessionID,
          records,
          directory ?? '',
          url.searchParams.has('before'),
          (resource) => raw('GET', resource)
        );
        const context = { ...this.contexts.get(sessionID) };
        if (!options.stripMessageParts) await restoreGenerationTiming(ordered);
        const stepPlacement =
          !options.stripMessageParts && ordered.some(hasV2StepFiles)
            ? await this.readStepPlacement(sessionID, (resource) => data('GET', resource))
            : undefined;
        const messages = ordered.flatMap((message) => {
          if (message.type === 'agent-switched') context.agent = message.agent;
          // Earlier versions could save a blank model when retrying.
          if (message.type === 'model-switched' && v2ModelRef(message.model))
            context.model = message.model;
          if (!isV2TranscriptMessage(message)) return [];
          if (message.type === 'idle' && message.outcome === 'failed' && assistantFailed) return [];
          const projected = projectV2Message(
            message,
            sessionID,
            directories.get(message.id),
            parent,
            { ...context, ...this.failures.get(message.id) },
            options
          );
          if (isV2UserPrompt(message)) {
            parent = message.id;
            assistantFailed = false;
          }
          assistantFailed ||= hasVisibleAssistantFailure(message);
          if (projected.info.role === 'assistant' && parent)
            this.messageParents.set(message.id, parent);
          // The projected user message carries the conversation's model, which can differ
          // from the one that actually summarized it. Forks copy their parent's summaries.
          if (
            options.keepCompactionUsage &&
            message.type === 'compaction' &&
            message.status === 'completed' &&
            message.model &&
            message.tokens &&
            !isCopiedMessage(message)
          )
            projected.info.compactionUsage = { model: message.model, tokens: message.tokens };
          if (options.stripMessageParts)
            projected.parts = options.keepQuestionTimings
              ? questionTimingParts(projected.parts)
              : [];
          else {
            this.generationTiming.apply(projected);
            this.applyRunningToolTitles(projected);
          }
          if (stepPlacement && hasV2StepFiles(message)) {
            const placement = findV2StepPlacement(
              directories.get(message.id),
              stepPlacement,
              records
            );
            if (placement) this.stepFiles.setMessagePlacement(message.id, placement);
            addV2StepFiles(projected.parts, message, sessionID, placement);
          }
          return [projected];
        });
        while (this.messageParents.size > 4096)
          this.messageParents.delete(this.messageParents.keys().next().value!);
        if (!messages.length && cursor) {
          url.searchParams.set('before', cursor);
          return this.request(method, url.pathname + url.search, body, options);
        }
        const messageIDs = new Set(messages.map((message) => message.info.id));
        for (const item of inbox.toSorted((a, b) => a.time.created - b.time.created)) {
          if (messageIDs.has(item.id)) continue;
          // Restart notices may not wake an idle owner, and a goal kickoff is the
          // user's prompt. Show both now, under the same ID they keep on delivery.
          if (
            item.type === 'synthetic' &&
            ((item.payload.metadata?.source === 'shell' &&
              item.payload.metadata.state === 'cancelled') ||
              (item.payload.metadata?.source === 'goal' && !!item.payload.description))
          ) {
            const notice = projectV2Message(
              { ...item.payload, id: item.id, type: 'synthetic', time: item.time },
              sessionID,
              directory,
              '',
              context,
              options
            );
            if (options.stripMessageParts) notice.parts = [];
            messages.push(notice);
            messageIDs.add(item.id);
            continue;
          }
          if (item.type !== 'user') continue;
          const projected = projectV2Message(
            { ...item.payload, id: item.id, type: 'user', time: item.time },
            sessionID,
            directory,
            '',
            context,
            options
          );
          if (options.stripMessageParts) projected.parts = [];
          messages.push(projected);
          projected.info.pendingDelivery = item.delivery;
          messageIDs.add(item.id);
        }
        return options.captureNextCursor ? { data: messages, nextCursor: cursor } : messages;
      }
      if (action.startsWith('message/') && method === 'GET') {
        const message = await data<SessionMessageInfo>('GET', `${endpoint}/${action}`);
        if (!options.stripMessageParts) await restoreGenerationTiming([message]);
        const projected = projectV2Message(
          message,
          sessionID,
          directory,
          this.messageParents.get(message.id),
          this.contexts.get(sessionID),
          options
        );
        this.generationTiming.apply(projected);
        this.applyRunningToolTitles(projected);
        if (!options.stripMessageParts && hasV2StepFiles(message)) {
          const placement =
            this.stepFiles.messagePlacement(message.id) ??
            (await this.readStepPlacement(sessionID, (resource) => data('GET', resource)));
          addV2StepFiles(projected.parts, message, sessionID, placement);
        }
        return projected;
      }
      if (action.startsWith('message/') && method === 'DELETE') {
        const messageID = decodeURIComponent(action.slice('message/'.length));
        const notLast = new Error(
          'OpenCode v2 can only delete messages from the end of the transcript'
        );
        let cursor: string | undefined;
        const seen = new Set<string>();
        let bytes = 0;
        let trailingFailure = false;
        let found = false;
        do {
          const page = (await raw(
            'GET',
            `${endpoint}/message?limit=20&${cursor ? `cursor=${encodeURIComponent(cursor)}` : 'order=desc'}`
          )) as SessionMessagesResponse;
          if (!Array.isArray(page?.data)) throw new Error('Invalid OpenCode v2 message page');
          bytes += Buffer.byteLength(JSON.stringify(page.data));
          if (bytes > (options.maxResponseBytes ?? 16 * 1024 * 1024))
            throw new OpenCodeResponseTooLargeError(options.maxResponseBytes ?? 16 * 1024 * 1024);
          for (const message of page.data) {
            if (!isV2TranscriptMessage(message)) continue;
            if (message.id === messageID) {
              // History suppresses failed idle records when the assistant already carries the error.
              if (trailingFailure && !(message.type === 'assistant' && message.error))
                throw notLast;
              found = true;
              break;
            }
            if (message.type !== 'idle' || message.outcome !== 'failed') throw notLast;
            trailingFailure = true;
          }
          if (found) break;
          cursor = page.cursor?.next ?? undefined;
          if (cursor && seen.has(cursor))
            throw new Error('OpenCode repeated a message pagination cursor');
          if (cursor) seen.add(cursor);
        } while (cursor);
        if (!found) throw notLast;
        await raw('POST', `${endpoint}/revert/stage`, { messageID, files: false });
        await raw('POST', `${endpoint}/revert/commit`, {});
        return true;
      }
      if (['prompt_async', 'prompt', 'message', 'command'].includes(action) && method === 'POST') {
        const started = this.admissions.capture();
        const admit = (post: () => Promise<unknown>) => {
          const native = () =>
            this.admissions.admit(sessionID, started, () =>
              this.continueWith(sessionID, async () => {
                // Delivery proves the runner consumed this exact prompt, even if the
                // admission HTTP response stalls. A generic busy event cannot do that.
                if (!isString(input.messageID)) return post();
                const key = `${sessionID}:${input.messageID}`;
                const delivered = new Promise<void>((resolve) => this.deliveries.set(key, resolve));
                try {
                  return await Promise.race([post(), delivered]);
                } finally {
                  this.deliveries.delete(key);
                }
              })
            );
          return options.admitPrompt ? options.admitPrompt(native) : native();
        };
        return this.submit(sessionID, async () => {
          const model = v2ModelRef(input.model);
          if (model && input.variant !== undefined) model.variant = input.variant;
          const parts = Array.isArray(input.parts)
            ? input.parts.map(asRecord).filter((part) => part !== null)
            : [];
          const pdfs = parts.filter(
            (part) => part.type === 'file' && part.mime === NATIVE_PDF_MIME
          );
          if (pdfs.length) {
            let total = 0;
            for (const pdf of pdfs) {
              const size = isString(pdf.url) ? getPdfDataUrlSize(pdf.url) : null;
              if (
                size === null ||
                !isString(pdf.filename) ||
                !pdf.filename.length ||
                pdf.filename.length > MAX_NATIVE_PDF_FILENAME_LENGTH
              )
                throw new Error('Invalid PDF attachment. Reattach the PDF and try again.');
              total += size;
            }
            if (total > MAX_NATIVE_PDF_TOTAL_BYTES)
              throw new Error('PDFs must total 20 MiB or less.');
            if (action === 'message' && (input.system || input.format)) {
              throw new Error('PDF attachments are not supported by one-shot generation.');
            }
            if (action === 'command') {
              // The command catalog omits model/agent overrides, including child routing.
              throw new Error(
                'PDF input support cannot be verified for configured commands. Send the PDF as a regular prompt with a PDF-capable model.'
              );
            }
            // Admission alone is insufficient: native V2 can replace unsupported media with text.
            // Check the location's authoritative catalog before model changes or revert commits.
            const selected = model ?? (await data<SessionInfo>('GET', endpoint)).model;
            const catalog = await data<ModelInfo[]>('GET', query('/api/model', true)).catch(
              (cause: unknown) => {
                throw new Error(
                  'Cannot verify PDF input support from the backend model catalog. No PDF was submitted. Refresh the catalog or choose another model.',
                  { cause }
                );
              }
            );
            const resolved = selected
              ? (Array.isArray(catalog) ? catalog : []).find(
                  (entry) => entry.providerID === selected.providerID && entry.id === selected.id
                )
              : await data<ModelInfo | null>('GET', query('/api/model/default', true));
            const error = getPdfInputError(getPdfInputSupport(resolved?.capabilities?.input));
            if (error) throw new Error(error);
          }
          const textParts = parts
            .filter((part) => part.type === 'text')
            .map((part) => part.text ?? '');
          const attachedSkillIds = [
            ...new Set(
              textParts
                .map((value) => (isString(value) ? parseSkillAttachment(value) : null))
                .filter(isString)
            ),
          ];
          const text = textParts
            .filter((value) => !isString(value) || !parseSkillAttachment(value))
            .join('\n');
          if (action === 'message' && (input.system || input.format)) {
            const format = asRecord(input.format);
            const prompt = [
              input.system,
              textParts.join('\n'),
              format?.type === 'json_schema'
                ? `Return only JSON matching this schema:\n${JSON.stringify(format.schema)}`
                : '',
            ]
              .filter(Boolean)
              .join('\n\n');
            if (model) await raw('POST', `${endpoint}/model`, { model });
            const result = await data<UnknownRecord>('POST', `${endpoint}/generate`, { prompt });
            const response = isString(result.text) ? result.text : '';
            return {
              info: { id: `msg_${randomUUID().replaceAll('-', '')}`, sessionID, role: 'assistant' },
              parts: [{ type: 'text', text: response }],
            };
          }
          if (input.agent) await raw('POST', `${endpoint}/agent`, { agent: input.agent });
          if (model) await raw('POST', `${endpoint}/model`, { model });
          // A staged edit is committed only when the replacement input is submitted.
          const current = await data<SessionInfo>('GET', endpoint);
          if (current.revert) await raw('POST', `${endpoint}/revert/commit`, {});
          // V2 prompt bodies have no system field; keep host context in a replaceable entry.
          if (isString(input.system)) {
            await raw(
              'PUT',
              `/api/experimental/session/${encodeURIComponent(sessionID)}/instructions/entries/varro.system`,
              { value: input.system }
            );
          }
          // Command arguments replace the prompt text, so their pasted text stays attached.
          const promptTextAttachments = new Map<UnknownRecord, PromptTextAttachment>();
          if (action !== 'command') {
            for (const part of parts) {
              if (
                part.type !== 'file' ||
                part.mime !== 'text/plain' ||
                !isString(part.filename) ||
                !isPromptTextAttachmentName(part.filename) ||
                !isString(part.url)
              )
                continue;
              const content = readPastedTextDataUrl(part.url);
              if (content !== null)
                promptTextAttachments.set(part, { name: part.filename, text: content });
            }
          }
          const followupTitle = parseFollowupTitle(input.followupTitle);
          const metadata: UnknownRecord = {};
          if (input.delivery === 'steer' || input.delivery === 'queue')
            metadata.varroDelivery = input.delivery;
          if (followupTitle) metadata.varroFollowupTitle = followupTitle;
          const payload = {
            id: input.messageID,
            text:
              action === 'command'
                ? (input.arguments ?? text)
                : appendPromptTextAttachments(text, [...promptTextAttachments.values()]),
            files: parts
              .filter((part) => part.type === 'file' && !promptTextAttachments.has(part))
              .map((part) => ({ uri: part.url, name: part.filename })),
            agents: parts
              .filter((part) => part.type === 'agent')
              .map((part) => ({ name: part.name })),
            skills: attachedSkillIds.length ? attachedSkillIds.map((id) => ({ id })) : undefined,
            // Keep the prompt with pending context, including Plan mode's synthetic reminder.
            // Queuing by default lets the reminder run as a separate provider turn.
            delivery: input.delivery === 'queue' ? 'queue' : 'steer',
            metadata: Object.keys(metadata).length ? metadata : undefined,
            resume: input.noReply ? false : undefined,
          };
          if (action === 'command') {
            const commands = await data<CommandInfo[]>('GET', query('/api/command', true));
            if (!commands.some((command) => command.name === input.command)) {
              const skills = await data<SkillInfo[]>('GET', query('/api/skill', true));
              const skill = skills.find((entry) => entry.id === input.command);
              if (skill) {
                await admit(() =>
                  raw('POST', `${endpoint}/prompt`, {
                    ...payload,
                    skills: [...new Set([skill.id, ...attachedSkillIds])].map((id) => ({ id })),
                  })
                );
                return;
              }
            }
          }
          const admitted = await admit(() =>
            raw(
              'POST',
              `${endpoint}/${action === 'command' ? 'command' : 'prompt'}`,
              action === 'command' ? { ...payload, name: input.command } : payload
            )
          );
          // Commands run asynchronously in V2; their messages arrive through events and history.
          if (action === 'command') return;
          if (action === 'prompt_async' || input.noReply) return admitted;
          await raw('POST', `/api/experimental/session/${encodeURIComponent(sessionID)}/wait`, {});
          const messages = await data<SessionMessageInfo[]>(
            'GET',
            `${endpoint}/message?limit=50&order=desc`
          );
          const message = messages.find((candidate) => candidate.type === 'assistant');
          if (!message) throw new Error('OpenCode finished without an assistant message');
          return projectV2Message(message, sessionID, directory);
        });
      }
      if (action === 'abort') {
        // Varro also interrupts a turn itself, for example to switch the model. That must not end
        // the commands of the chat, unless they are all that is left to stop.
        const hold = input.hold === true;
        return this.admissions.reserveStop(sessionID, options.signal).run(async () => {
          if (hold || this.backgroundWork.isWaiting(sessionID))
            await this.stopSession(sessionID, directory, raw);
          else await raw('POST', `${endpoint}/interrupt?resume=false`, {});
          return true;
        }, hold);
      }
      if (method === 'POST' && ['summarize', 'unrevert'].includes(action))
        this.continueAfterStop(sessionID);
      if (action === 'resume-steering' && method === 'POST') {
        const inbox = await data<SessionInboxInfo[]>('GET', `${endpoint}/inbox`);
        if (!Array.isArray(inbox)) throw new Error('Invalid OpenCode v2 session inbox');
        const pending = inbox.find((item) => item.type === 'user' && item.delivery === 'steer');
        if (!pending) return false;
        // Since 2.6.5, interrupt?resume=true also runs queued prompts after steering.
        // Only resume a mixed inbox on servers known to keep those prompts parked.
        if (
          (!this.serverVersion || compareVersions(this.serverVersion, '2.6.5') >= 0) &&
          inbox.some((item) => item.type === 'user' && item.delivery === 'queue')
        ) {
          throw new Error(
            'Cannot resume steering separately while OpenCode has queued prompts. Review and clear the queue in OpenCode, then retry.'
          );
        }
        await this.continueWith(sessionID, () =>
          raw('POST', `${endpoint}/interrupt?resume=true`, {})
        );
        return true;
      }
      if (action === 'summarize') {
        return this.submit(sessionID, async () => {
          if (isString(input.providerID) && isString(input.modelID)) {
            await raw('POST', `${endpoint}/model`, {
              model: { providerID: input.providerID, id: input.modelID },
            });
          }
          await raw('POST', `${endpoint}/compact`, {});
          return true;
        });
      }
      if (action === 'fork')
        return this.session(
          await data<SessionInfo>('POST', `${endpoint}/fork`, { before: input.messageID }),
          options
        );
      if (action === 'revert') {
        await raw('POST', `${endpoint}/revert/stage`, { messageID: input.messageID, files: true });
        return this.session(await data<SessionInfo>('GET', endpoint), options);
      }
      if (action === 'unrevert') {
        return this.submit(sessionID, async () => {
          const inbox = await data<SessionInboxInfo[]>('GET', `${endpoint}/inbox`);
          if (!Array.isArray(inbox)) throw new Error('Invalid OpenCode v2 session inbox');
          const notice = inbox.length === 1 ? inbox[0] : undefined;
          // V2 wakes the runner on clear, even for a fork notice parked with resume:false.
          // Wait for that wake to finish before putting the notice back.
          if (notice?.type === 'synthetic' && notice.id === `msg_fork_notice_${sessionID}`) {
            if (!isString(notice.payload?.text)) throw new Error('Invalid OpenCode fork notice');
            // Once removal starts, finish restoring the notice even if the view closes.
            options.signal?.throwIfAborted();
            const redo: WireRequest = (verb, target, payload) =>
              this.wire(verb, target, payload, { ...options, unscoped: true, signal: undefined });
            await redo('DELETE', `${endpoint}/inbox/${encodeURIComponent(notice.id)}`);
            try {
              await redo('DELETE', `${endpoint}/revert`);
              await redo(
                'POST',
                `/api/experimental/session/${encodeURIComponent(sessionID)}/wait`,
                {}
              );
            } finally {
              await redo('POST', `${endpoint}/synthetic`, {
                ...notice.payload,
                id: notice.id,
                delivery: notice.delivery,
                resume: false,
              });
            }
          } else {
            await raw('DELETE', `${endpoint}/revert`);
          }
          return this.session(await data<SessionInfo>('GET', endpoint), options);
        });
      }
      if (action === 'revert-commit') {
        await raw('POST', `${endpoint}/revert/commit`, {});
        return this.session(await data<SessionInfo>('GET', endpoint), options);
      }
      if (action === 'diff') {
        const messageID = url.searchParams.get('messageID');
        // V2 anchors a turn diff on one of its user messages, while callers usually name the
        // assistant reply. Only an unspecified message means the newest turn.
        let from = messageID ?? undefined;
        if (messageID) {
          const messages = await data<SessionMessageInfo[]>(
            'GET',
            `${endpoint}/message?limit=${V2_DIFF_ANCHOR_SCAN_LIMIT}&order=desc`
          );
          const index = messages.findIndex((message) => message.id === messageID);
          // An older message outside the scanned page is passed through unchanged.
          if (index >= 0) {
            from = messages.slice(index).find((message) => message.type === 'user')?.id;
            // A reply whose opening prompt is outside the page has no diff we can name.
            if (!from) return [];
          }
        }
        return data('GET', `${endpoint}/diff${from ? `?from=${encodeURIComponent(from)}` : ''}`);
      }
      if (action === 'todo') {
        const messages = await data<SessionMessageInfo[]>(
          'GET',
          `${endpoint}/message?limit=100&order=desc`
        );
        for (const message of messages) {
          if (message.type !== 'assistant') continue;
          for (const content of message.content.toReversed()) {
            if (
              content.type === 'tool' &&
              content.name === 'todowrite' &&
              content.state.status !== 'streaming' &&
              Array.isArray(content.state.input.todos)
            )
              return content.state.input.todos;
          }
        }
        return [];
      }
    }
    if (route === '/command' && method === 'GET') {
      // The native registry owns precedence, including Markdown/plugin overrides. Config
      // documents are not a command catalog and cannot establish delegation mode.
      const commands = (await data<CommandInfo[]>('GET', query('/api/command', true))).map(
        (command) => ({
          name: command.name,
          description: command.description ?? '',
          source: 'command',
          template: '',
          hints: [],
        })
      );
      const skills = await data<SkillInfo[]>('GET', query('/api/skill', true));
      return [
        ...commands,
        ...skills
          .filter((skill) => !commands.some((command) => command.name === skill.id))
          .map((skill) => ({
            name: skill.id,
            description: skill.description ?? '',
            template: skill.content,
            source: 'skill',
            hints: [],
          })),
      ];
    }
    if (route === '/experimental/worktree' && method === 'GET') {
      const projectID = url.searchParams.get('projectID');
      if (!projectID) throw new Error('Worktree inventory requires a project ID');
      return raw('GET', `/api/worktree?projectID=${encodeURIComponent(projectID)}`);
    }
    if (route === '/experimental/worktree' && method === 'DELETE') {
      const projectID = url.searchParams.get('projectID');
      if (!projectID) throw new Error('Worktree removal requires a project ID');
      if (!isString(input.directory)) throw new Error('Worktree removal requires a directory');
      await raw('DELETE', '/api/worktree', {
        projectID,
        directory: input.directory,
        force: false,
      });
      return true;
    }
    if (route === '/experimental/worktree/refresh' && method === 'POST') {
      const projectID = url.searchParams.get('projectID');
      if (!projectID) throw new Error('Worktree refresh requires a project ID');
      await raw('POST', '/api/worktree/refresh', { projectID });
      return true;
    }
    if (route === '/project' && method === 'GET') return raw('GET', '/api/project');
    if (['/skill', '/vcs', '/vcs/status'].includes(route) && method === 'GET')
      return data('GET', query(`/api${route}`, true));
    if (route === '/project/current' || route === '/path') {
      const location = await raw('GET', query('/api/location', true));
      const record = asRecord(location) ?? {};
      const project = asRecord(record.project) ?? {};
      return route === '/project/current'
        ? { ...project, worktree: project.directory }
        : { directory: record.directory, worktree: project.directory, config: '', state: '' };
    }
    if (route === '/mcp' && method === 'GET') {
      const servers = await data<UnknownRecord[]>('GET', query('/api/mcp', true));
      return Object.fromEntries(servers.map((server) => [String(server.name), server.status]));
    }
    const mcpAuth = route.match(/^\/mcp\/([^/]+)\/auth(?:\/(authenticate|callback))?$/);
    if (mcpAuth) {
      const name = decodeURIComponent(mcpAuth[1]!);
      const servers = await data<UnknownRecord[]>('GET', query('/api/mcp', true));
      const integrationID = servers.find((server) => server.name === name)?.integrationID;
      if (!isString(integrationID))
        throw new Error('This MCP server does not expose an OpenCode authentication integration');
      const key = `mcp:${name}`;
      if (method === 'DELETE') {
        await this.authenticate(key, undefined, method, input, directory, options, integrationID);
        return { success: true };
      }
      if (mcpAuth[2] === 'callback') {
        await this.authenticate(key, 'callback', 'POST', input, directory, options, integrationID);
        return asRecord(await this.request('GET', '/mcp', undefined, options))?.[name];
      }
      const authorization = asRecord(
        await this.authenticate(key, 'authorize', 'POST', input, directory, options, integrationID)
      );
      if (!isString(authorization?.url))
        throw new Error('OpenCode did not provide an MCP authentication URL');
      if (mcpAuth[2] !== 'authenticate') {
        const started = {
          authorizationUrl: authorization.url,
          oauthState: authorization.attemptID,
        };
        return authorization.paste === true ? { ...started, paste: true } : started;
      }
      if (!(await this.openExternal(authorization.url)))
        throw new Error('Could not open the MCP authentication page');
      await this.authenticate(
        key,
        'callback',
        'POST',
        { attemptID: authorization.attemptID },
        directory,
        options,
        integrationID
      );
      return true;
    }
    const mcp = route.match(/^\/mcp\/([^/]+)\/(connect|disconnect)$/);
    if (mcp) {
      await raw('POST', query(`/api/experimental/mcp/${mcp[1]}/${mcp[2]}`, true), {});
      return true;
    }
    if (route === '/lsp') return []; // V2 intentionally has no LSP service.
    if (route === '/experimental/workspace/status') return []; // V2 does not expose legacy workspace warp jobs.
    const auth = route.match(/^\/(?:auth|provider)\/([^/]+)(?:\/oauth\/(authorize|callback))?$/);
    if (auth)
      return this.authenticate(
        decodeURIComponent(auth[1]!),
        auth[2],
        method,
        input,
        directory,
        options
      );
    throw new Error(`OpenCode v2 does not support this Varro operation: ${method} ${route}`);
  }

  private async readBackgroundServiceChoices(
    shells: ShellInfo[],
    jobSessionIDs: readonly string[] = []
  ): Promise<ReadonlyMap<string, UnknownRecord>> {
    const sessionIDs = [
      ...new Set([
        ...jobSessionIDs,
        ...shells.flatMap((shell) =>
          isString(shell.metadata.sessionID) ? [shell.metadata.sessionID] : []
        ),
      ]),
    ];
    return new Map(
      await Promise.all(
        sessionIDs.map(
          async (sessionID) => [sessionID, await this.backgroundServices.read(sessionID)] as const
        )
      )
    );
  }

  private async readBackgroundJobs(
    load: (path: string) => Promise<unknown>,
    directory?: string
  ): Promise<ReadonlyMap<string, readonly JobInfo[]> | undefined> {
    // The experimental route first shipped in 2.2.6. Do not probe older servers or
    // turn authentication, network, or malformed-response failures into an idle snapshot.
    if (
      !this.serverVersion ||
      compareVersions(this.serverVersion, '2.2.6') < 0 ||
      this.backgroundJobsAvailable === false
    )
      return undefined;
    const generation = this.taskControlsGeneration;
    let response: unknown;
    try {
      response = await load('/api/experimental/job');
    } catch (error: unknown) {
      if (!isNotFoundError(error)) throw error;
      if (generation === this.taskControlsGeneration) this.backgroundJobsAvailable = false;
      return undefined;
    }
    const jobs = parseBackgroundJobs(response).filter((job) => job.status !== 'cancelled');
    const sessions = new Map<
      string,
      Promise<{ directory: string; parentID?: string } | undefined>
    >();
    const session = (id: string) => {
      let pending = sessions.get(id);
      if (!pending) {
        const known = this.jobSessions.get(id);
        if (known && Date.now() - known.at < JOB_SESSION_MAX_AGE_MS) return Promise.resolve(known);
        const revision = this.sessionChanges;
        pending = load(`/api/session/${encodeURIComponent(id)}`)
          .then((value) => {
            const info = asRecord(value);
            const location = asRecord(info?.location);
            if (
              !info ||
              info.id !== id ||
              !isString(location?.directory) ||
              (info.parentID !== undefined && !isString(info.parentID))
            )
              throw new Error('Invalid OpenCode v2 background-job session');
            const placement = {
              at: Date.now(),
              directory: location.directory,
              parentID: info.parentID,
            };
            if (revision === this.sessionChanges) {
              this.jobSessions.set(id, placement);
              while (this.jobSessions.size > 4096)
                this.jobSessions.delete(this.jobSessions.keys().next().value!);
            }
            return placement;
          })
          .catch((error: unknown) => {
            // Deletion may race the job snapshot. Other failures must not erase pending work.
            if (isNotFoundError(error)) return undefined;
            throw error;
          });
        sessions.set(id, pending);
      }
      return pending;
    };
    const owners = await Promise.all(
      jobs.map(async (job) => {
        const included: string[] = [];
        const seen = new Set<string>();
        let id: string | undefined = job.sessionID;
        while (id && !seen.has(id)) {
          seen.add(id);
          const info = await session(id);
          if (!info) break;
          if (!directory || isSameWorkspacePath(info.directory, directory)) included.push(id);
          id = info.parentID;
        }
        return included;
      })
    );
    const grouped = new Map<string, JobInfo[]>();
    for (const [index, job] of jobs.entries()) {
      for (const id of owners[index] ?? []) {
        const items = grouped.get(id) ?? [];
        items.push(job);
        grouped.set(id, items);
      }
    }
    return grouped;
  }

  /** Undefined when the server cannot cancel jobs, which leaves deleting their shells. */
  private async listRunningJobs(
    raw: RawRequest,
    filter: Readonly<Record<string, string>>
  ): Promise<JobInfo[] | undefined> {
    // Native cancellation first shipped in 2.4.0.
    if (
      !this.serverVersion ||
      compareVersions(this.serverVersion, '2.4.0') < 0 ||
      this.backgroundJobsAvailable === false
    )
      return undefined;
    const query = new URLSearchParams({ ...filter, status: 'running' });
    try {
      const response = asRecord(await raw('GET', `/api/experimental/job?${query}`));
      return parseBackgroundJobs(response?.data).filter((job) => job.status === 'running');
    } catch (error: unknown) {
      // A deleted session or unavailable route leaves the shell-only fallback.
      if (isNotFoundError(error)) return undefined;
      throw error;
    }
  }

  /** An explicit process stop includes services but never other jobs or descendants. */
  private async cancelShellJob(
    sessionID: string,
    shellID: string,
    raw: RawRequest
  ): Promise<boolean> {
    const jobs = await this.listRunningJobs(raw, { sessionID, kind: 'shell' });
    const job = jobs?.find(
      (item) => item.kind === 'shell' && item.sessionID === sessionID && item.shellID === shellID
    );
    if (!job) return false;
    try {
      await raw('POST', `/api/experimental/job/${encodeURIComponent(job.id)}/cancel`, {});
      return true;
    } catch (error) {
      if (isNotFoundError(error)) return false;
      throw error;
    }
  }

  /**
   * Stops the agent, then everything it left running in its tree except services.
   *
   * The interrupt comes first, so that no slow or failing cancellation leaves the agent free to
   * start more. It is repeated after each cancellation, because work that ends in between wakes
   * the agent with its result.
   */
  private async stopSession(
    sessionID: string,
    directory: string | undefined,
    raw: RawRequest
  ): Promise<void> {
    const startedAt = Date.now();
    const guard: StopGuard = { startedAt, until: Infinity, interrupts: 0, continued: false };
    for (const [id, { until }] of this.stopGuards)
      if (until < startedAt) this.stopGuards.delete(id);
    this.stopGuards.set(sessionID, guard);
    try {
      await this.stopTree(sessionID, directory, raw, guard);
    } finally {
      guard.until = Date.now() + STOP_GUARD_MS;
    }
  }

  /** Something other than leftover work continues the chat, so its Stop is over. */
  private continueAfterStop(sessionID: string): void {
    const guard = this.stopGuards.get(sessionID);
    if (guard) guard.continued = true;
    this.stopGuards.delete(sessionID);
  }

  /** The guard waits for `send`, and stays if it fails. A Stop meanwhile has a guard of its own. */
  private continueWith<T>(sessionID: string, send: () => Promise<T>): Promise<T> {
    const guard = this.stopGuards.get(sessionID);
    if (!guard) return send();
    const sent = send().then((response) => {
      if (this.stopGuards.get(sessionID) === guard) this.continueAfterStop(sessionID);
      return response;
    });
    guard.continuing = sent;
    return sent;
  }

  /**
   * OpenCode acknowledges an interrupt before its cleanup ends. A subagent or command that finishes
   * during that cleanup still reports to the agent, which wakes it up again.
   */
  private guardStop(type: string, sessionID: string, data: UnknownRecord, created: unknown): void {
    const guard = this.stopGuards.get(sessionID);
    if (!guard) return;
    if (Date.now() > guard.until) {
      this.stopGuards.delete(sessionID);
      return;
    }
    if (isNumber(created) && created < guard.startedAt) return;
    if (type === 'session.inbox.enqueued') {
      const item = asRecord(data.item);
      const goal = asRecord(asRecord(item?.payload)?.metadata)?.source === 'goal';
      const automatic = isString(data.inboxID) && isAutomaticMessageID(data.inboxID);
      if (!automatic && (item?.type !== 'synthetic' || goal)) this.continueAfterStop(sessionID);
    } else if (type === 'session.execution.started' && guard.interrupts++ < STOP_GUARD_INTERRUPTS) {
      const interrupt = async () => {
        await guard.continuing?.catch(() => {});
        if (this.stopGuards.get(sessionID) !== guard || !this.isStopped(sessionID)) return;
        await this.wire(
          'POST',
          `/api/session/${encodeURIComponent(sessionID)}/interrupt?resume=false`,
          {},
          { unscoped: true }
        );
      };
      setTimeout(() => {
        void interrupt().catch((error) =>
          logger.warn('Could not stop a chat that continued by itself', error)
        );
      }, STOP_GUARD_DELAY_MS).unref();
    }
  }

  private async stopTree(
    sessionID: string,
    directory: string | undefined,
    raw: RawRequest,
    guard: StopGuard
  ): Promise<void> {
    // The Stop may not have reached the shared file, so only its removal means something.
    const shared = this.isStopped(sessionID);
    const continued = async () => {
      await guard.continuing?.catch(() => {});
      if (shared && !this.isStopped(sessionID)) {
        guard.continued = true;
        if (this.stopGuards.get(sessionID) === guard) this.stopGuards.delete(sessionID);
      }
      return guard.continued;
    };
    let interruptError: unknown;
    const interrupt = async () => {
      try {
        await raw(
          'POST',
          `/api/session/${encodeURIComponent(sessionID)}/interrupt?resume=false`,
          {}
        );
        interruptError = undefined;
      } catch (error) {
        interruptError = error ?? new Error('OpenCode did not confirm the interrupt');
      }
    };
    await interrupt();
    const attempted = new Set<string>();
    let surviving: string[] = [];
    let failure: unknown;
    try {
      // The interrupted step may start one more command while the first ones are cancelled.
      for (let pass = 0, waited = false; ; pass++) {
        const { running, native } = await this.listStoppableWork(sessionID, raw);
        // Whatever runs now can belong to a newer prompt from another app.
        if (await continued()) return;
        const pending = running.filter((work) => !attempted.has(work.id));
        // A tracked shell without a job only waits for the event that reports its end.
        const left = running.filter((work) => work.jobID !== undefined || pending.includes(work));
        if (left.length === 0) break;
        if (pass >= STOP_PASSES || (pending.length === 0 && waited)) {
          surviving = left.map((work) => work.name);
          break;
        }
        if (pending.length === 0) {
          waited = true;
          await delay(STOP_SETTLE_MS);
          continue;
        }
        const results = await Promise.allSettled(
          pending.map((work) => this.stopWork(work, directory, raw))
        );
        if (await continued()) return;
        await interrupt();
        for (const [index, result] of results.entries()) {
          const work = pending[index]!;
          attempted.add(work.id);
          if (result.status === 'rejected') {
            surviving.push(work.name);
            failure ??= result.reason;
          }
        }
        if (failure !== undefined || !native) break;
      }
    } catch (error) {
      failure ??= error;
    }
    if (interruptError !== undefined) throw interruptError;
    const reason = failure instanceof Error ? failure.message : failure && String(failure);
    if (surviving.length > 0) {
      throw new Error(
        `The agent was stopped, but this is still running: ${surviving.join(', ')}${reason ? ` (${reason})` : ''}`
      );
    }
    if (failure !== undefined)
      throw new Error(`The agent was stopped, but its commands could not be checked: ${reason}`);
    this.backgroundWork.clearSession(sessionID);
  }

  /** Commands of this session, and with native jobs all work in its tree, except services. */
  private async listStoppableWork(
    sessionID: string,
    raw: RawRequest
  ): Promise<{ running: StoppableWork[]; native: boolean }> {
    const jobs = await this.listRunningJobs(raw, {
      sessionID,
      descendants: 'true',
    });
    const shellIDs = this.backgroundWork.shellIDs(sessionID);
    const choices = await this.readBackgroundServiceChoices(
      [],
      [
        ...(shellIDs.length > 0 ? [sessionID] : []),
        ...(jobs ?? []).filter((job) => job.kind === 'shell').map((job) => job.sessionID),
      ]
    );
    const listed = new Set<string>();
    const running: StoppableWork[] = [];
    for (const job of jobs ?? []) {
      if (job.kind === 'shell') {
        listed.add(job.shellID);
        if (isShellService(choices.get(job.sessionID), job.shellID, job.persistent)) continue;
        running.push({
          id: job.shellID,
          name: describeJob(job),
          jobID: job.id,
          shellID: job.shellID,
        });
      } else running.push({ id: job.id, name: describeJob(job), jobID: job.id });
    }
    for (const id of shellIDs) {
      if (!listed.has(id) && !isShellService(choices.get(sessionID), id))
        running.push({
          id,
          name: this.backgroundWork.commandOf(id) ?? id,
          shellID: id,
        });
    }
    return { running, native: jobs !== undefined };
  }

  private async stopWork(
    { jobID, shellID }: StoppableWork,
    directory: string | undefined,
    raw: RawRequest
  ): Promise<void> {
    if (jobID !== undefined) {
      try {
        // Without `quiet`, OpenCode reports the cancellation to the agent, which wakes it up.
        await raw(
          'POST',
          `/api/experimental/job/${encodeURIComponent(jobID)}/cancel?quiet=true`,
          {}
        );
        return;
      } catch (error) {
        if (!isNotFoundError(error)) throw error;
      }
    }
    if (shellID === undefined) return;
    const location = directory
      ? `?${new URLSearchParams({ 'location[directory]': directory })}`
      : '';
    try {
      await raw('DELETE', `/api/shell/${encodeURIComponent(shellID)}${location}`);
    } catch (error) {
      // It ended together with the agent's turn.
      if (!isNotFoundError(error)) throw error;
    }
  }

  private scheduleBackgroundJudgment(
    shell: ShellInfo,
    sessionID: string,
    directory?: string,
    nextReviewAt?: number,
    manual = false
  ): void {
    const classify = this.classifyBackgroundProcess;
    if (
      !classify ||
      this.backgroundJudgments.has(shell.id) ||
      this.manualServiceChoices.get(shell.id) === true
    )
      return;
    if (nextReviewAt !== undefined && nextReviewAt > Date.now()) {
      this.queueBackgroundReview(shell.id, sessionID, directory, nextReviewAt);
      return;
    }
    if (this.backgroundJudgments.size >= 4) {
      this.queueBackgroundReview(shell.id, sessionID, directory, Date.now() + 20_000);
      return;
    }
    clearTimeout(this.backgroundReviewTimers.get(shell.id));
    this.backgroundReviewTimers.delete(shell.id);
    const controller = new AbortController();
    this.backgroundJudgments.set(shell.id, controller);
    // Do not delay status snapshots, startup, or chat rendering while the model judges lifetime.
    void this.reviewBackgroundProcess(
      classify,
      shell,
      sessionID,
      directory,
      manual || this.manualServiceChoices.has(shell.id),
      controller.signal
    )
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          logger.warn(
            `Could not save background process judgment: ${error instanceof Error ? error.message : String(error)}`
          );
          this.queueBackgroundReview(shell.id, sessionID, directory, Date.now() + 60_000);
        }
      })
      .finally(() => {
        if (this.backgroundJudgments.get(shell.id) === controller)
          this.backgroundJudgments.delete(shell.id);
      });
  }

  /**
   * Reviews one background process. Automatic choices are reclassified; explicit waits are judged
   * only when quiet evidence exists. A stuck flag is only a hint: nothing here stops a process.
   */
  private async reviewBackgroundProcess(
    classify: ClassifyBackgroundProcess,
    shell: ShellInfo,
    sessionID: string,
    directory: string | undefined,
    manual: boolean,
    signal: AbortSignal
  ): Promise<void> {
    const currentlyService = !manual && !this.backgroundWork.shellIDs(sessionID).includes(shell.id);
    const probed = !!this.sampleProcessTree && !currentlyService;
    // Without local process sampling, never await before classification starts.
    const probe = probed ? await this.probeBackgroundProcess(shell, directory, signal) : null;
    const evidence = probe === 'active' || probe === 'baseline' ? undefined : (probe ?? undefined);
    const verdict =
      !manual || evidence
        ? await classify(shell, directory, signal, evidence).catch((error: unknown) => {
            if (!signal.aborted)
              logger.warn(
                `Background process classification failed; preserving its current wait setting: ${error instanceof Error ? error.message : String(error)}`
              );
            return null;
          })
        : null;
    if (
      signal.aborted ||
      (!manual && this.manualServiceChoices.has(shell.id)) ||
      !this.backgroundWork.hasShell(shell.id)
    )
      return;
    const now = Date.now();
    const scheduled = nextBackgroundReviewAt(shell.time.started, now);
    // A long job's first sample is checked again once a quiet period could have passed.
    const next =
      probe === 'baseline' && now - shell.time.started >= STUCK_RESTART_REVIEW_MS
        ? Math.min(scheduled, now + STUCK_MIN_QUIET_MS)
        : scheduled;
    const patch: UnknownRecord = { [`review:${shell.id}`]: { next } };
    // Save the sample so a restarted window can compare without waiting for a new baseline.
    if (probed) patch[`probe:${shell.id}`] = this.backgroundProbes.get(shell.id);
    if (!manual && verdict && verdict.service !== null) patch[shell.id] = verdict.service;
    const service = manual ? false : (verdict?.service ?? currentlyService);
    // Activity or a service clears the flag. Quiet evidence with a verdict sets or clears it.
    // Unavailable evidence or a failed judgment leaves the current flag unchanged.
    if (service || probe === 'active') patch[`stuck:${shell.id}`] = undefined;
    else if (evidence && verdict)
      patch[`stuck:${shell.id}`] = verdict.stuck ? { reason: verdict.stuck } : undefined;
    await this.backgroundServices.update(
      sessionID,
      patch,
      signal,
      manual ? undefined : `manual:${shell.id}`
    );
    if (signal.aborted) return;
    const saved = await this.backgroundServices.read(sessionID);
    const savedManual = saved[`manual:${shell.id}`] === true;
    // An explicit choice made during this review owns the process now.
    if (
      signal.aborted ||
      this.manualServiceChoices.get(shell.id) === true ||
      savedManual !== manual ||
      (savedManual && saved[shell.id] === true)
    )
      return;
    const previousCount = this.backgroundWork.serviceCount(sessionID);
    const previousStuck = this.stuckReason(sessionID);
    if (!manual && isBoolean(saved[shell.id]))
      this.backgroundWork.setService(shell.id, saved[shell.id] === true);
    this.applyStuck(shell.id, sessionID, saved[`stuck:${shell.id}`]);
    this.queueBackgroundReview(shell.id, sessionID, directory, next);
    if (
      previousCount !== this.backgroundWork.serviceCount(sessionID) ||
      previousStuck !== this.stuckReason(sessionID)
    )
      this.notifyBackgroundChange(sessionID, directory);
  }

  /**
   * Compares output size and the local process tree with the previous review. Returns evidence
   * only after both stayed still long enough, 'active' when either changed, 'baseline' for a
   * first sample, and null while quiet is too short or evidence is unavailable.
   */
  private async probeBackgroundProcess(
    shell: ShellInfo,
    directory: string | undefined,
    signal: AbortSignal
  ): Promise<BackgroundProcessEvidence | 'active' | 'baseline' | null> {
    const previous = this.backgroundProbes.get(shell.id);
    const [output, tree] = await Promise.all([
      this.readBackgroundOutputTail(shell.id, directory, signal).catch(() => null),
      shell.pid !== undefined && this.sampleProcessTree
        ? this.sampleProcessTree(shell.pid).catch(() => null)
        : null,
    ]);
    signal.throwIfAborted();
    if (!output || !tree) {
      this.backgroundProbes.delete(shell.id);
      return null;
    }
    const now = Date.now();
    const pids = tree.processes
      .map((entry) => entry.pid)
      .toSorted((a, b) => a - b)
      .join(',');
    const cpuMs = previous ? tree.cpuMs - previous.cpuMs : 0;
    const quietCpuMs = (previous?.quietCpuMs ?? 0) + cpuMs;
    const quiet =
      previous !== undefined &&
      output.size === previous.outputSize &&
      pids === previous.pids &&
      cpuMs >= 0 &&
      isQuietCpu(quietCpuMs, now - previous.quietSince);
    const current = { at: now, outputSize: output.size, cpuMs: tree.cpuMs, pids };
    // One sample can already prove a long quiet period: nothing in the tree started recently,
    // and the tree's whole-life CPU fits the quiet budget.
    const youngestMs = Math.min(...tree.processes.map((entry) => entry.ageMs));
    const lifetimeQuiet =
      youngestMs >= STUCK_MIN_QUIET_MS && isQuietCpu(tree.cpuMs, youngestMs)
        ? { quietSince: now - youngestMs, quietCpuMs: tree.cpuMs }
        : undefined;
    if (previous && !quiet) {
      this.backgroundProbes.set(shell.id, { ...current, quietSince: now, quietCpuMs: 0 });
      return 'active';
    }
    // Keep the longer proven quiet period: compared samples or the tree's lifetime.
    const sampled = previous && { quietSince: previous.quietSince, quietCpuMs };
    const proven =
      lifetimeQuiet && (!sampled || lifetimeQuiet.quietSince < sampled.quietSince)
        ? lifetimeQuiet
        : sampled;
    if (!proven) {
      // Without a baseline or a quiet lifetime, wait for a second sample.
      this.backgroundProbes.set(shell.id, { ...current, quietSince: now, quietCpuMs: 0 });
      return 'baseline';
    }
    this.backgroundProbes.set(shell.id, { ...current, ...proven });
    if (now - proven.quietSince < STUCK_MIN_QUIET_MS) return null;
    return {
      quietSeconds: Math.floor((now - proven.quietSince) / 1000),
      quietCpuMs: proven.quietCpuMs,
      outputBytes: output.size,
      outputTail: output.output,
      processTree: tree.processes,
    };
  }

  private async readBackgroundOutputTail(
    shellID: string,
    directory: string | undefined,
    signal: AbortSignal
  ): Promise<BackgroundProcessOutput | null> {
    const read = async (cursor: number, limit: number) => {
      const target = new URL(
        `/api/shell/${encodeURIComponent(shellID)}/output`,
        'http://localhost'
      );
      if (directory) target.searchParams.set('location[directory]', directory);
      target.searchParams.set('cursor', String(cursor));
      target.searchParams.set('limit', String(limit));
      const response = asRecord(
        await this.wire('GET', target.pathname + target.search, undefined, {
          unscoped: true,
          signal,
        })
      );
      return parseBackgroundProcessOutput(response?.data);
    };
    // Inspect the size first, then read only the tail. Never transfer a full log.
    const head = await read(0, 1);
    if (!head) return null;
    return read(Math.max(0, head.size - STUCK_OUTPUT_TAIL_BYTES), STUCK_OUTPUT_TAIL_BYTES);
  }

  private applyStuck(shellID: string, sessionID: string, value: unknown): void {
    const reason = asRecord(value)?.reason;
    if (isString(reason) && reason.trim()) this.stuckProcesses.set(shellID, { sessionID, reason });
    else this.stuckProcesses.delete(shellID);
  }

  /** The stuck reason of a process the session still waits for. */
  private stuckReason(sessionID: string): string | undefined {
    for (const shellID of this.backgroundWork.shellIDs(sessionID)) {
      const stuck = this.stuckProcesses.get(shellID);
      if (stuck?.sessionID === sessionID) return stuck.reason;
    }
    return undefined;
  }

  private forgetBackgroundProcess(shellID: string): void {
    this.cancelBackgroundReview(shellID);
    this.backgroundProbes.delete(shellID);
    this.stuckProcesses.delete(shellID);
    this.seenBackgroundProcesses.delete(shellID);
  }

  private queueBackgroundReview(
    shellID: string,
    sessionID: string,
    directory: string | undefined,
    next: number
  ): void {
    if (
      !this.classifyBackgroundProcess ||
      this.backgroundReviewTimers.has(shellID) ||
      this.manualServiceChoices.get(shellID) === true
    )
      return;
    const timer = setTimeout(
      () => {
        this.backgroundReviewTimers.delete(shellID);
        const refresh = this.backgroundChanged
          ? this.backgroundChanged(sessionID, directory)
          : this.request('GET', '/session/status', undefined, { directory });
        void refresh.catch((error: unknown) => {
          logger.warn(
            `Could not refresh background processes for review: ${error instanceof Error ? error.message : String(error)}`
          );
          if (this.backgroundWork.hasShell(shellID))
            this.queueBackgroundReview(shellID, sessionID, directory, Date.now() + 60_000);
        });
      },
      Math.max(0, Math.min(next - Date.now(), 2_147_483_647))
    );
    timer.unref();
    this.backgroundReviewTimers.set(shellID, timer);
  }

  private cancelBackgroundReview(shellID: string): void {
    clearTimeout(this.backgroundReviewTimers.get(shellID));
    this.backgroundReviewTimers.delete(shellID);
    this.backgroundJudgments.get(shellID)?.abort();
  }

  private notifyBackgroundChange(
    sessionID: string,
    directory?: string,
    status?: SessionStatus
  ): void {
    void this.backgroundChanged?.(sessionID, directory, status).catch((error: unknown) =>
      logger.warn(
        `Could not publish background process status: ${error instanceof Error ? error.message : String(error)}`
      )
    );
  }

  /** Re-reads a wait that relied on a job snapshot older than the turn that just ended. */
  private verifyBackgroundWait(sessionID: string, directory: string | undefined): void {
    this.verifyingWaits.set(sessionID, (this.verifyingWaits.get(sessionID) ?? 0) + 1);
    // The published refresh carries this session's result, so the transition notice skips it.
    const refresh = this.backgroundChanged
      ? this.backgroundChanged(sessionID, directory)
      : this.request('GET', '/session/status', undefined, { directory });
    void refresh
      .catch((error: unknown) =>
        logger.warn(
          `Could not verify background work after the turn ended: ${error instanceof Error ? error.message : String(error)}`
        )
      )
      .finally(() => {
        const count = (this.verifyingWaits.get(sessionID) ?? 1) - 1;
        if (count > 0) this.verifyingWaits.set(sessionID, count);
        else this.verifyingWaits.delete(sessionID);
      });
  }

  private async capabilities(options: OpenCodeRequestOptions) {
    this.apiCapabilities ??= this.request('GET', '/openapi.json', undefined, options)
      .then((spec) => {
        if (!asRecord(asRecord(spec)?.paths))
          throw new Error('Invalid OpenCode API capability response');
        return getOpenCodeApiCapabilities(spec);
      })
      .catch((error: unknown) => {
        if (isNotFoundError(error)) return getOpenCodeApiCapabilities(undefined);
        this.apiCapabilities = undefined;
        throw error;
      });
    return this.apiCapabilities;
  }

  /**
   * Finds where each message of a page ran, because recorded tool paths are relative to that folder.
   * `records` are newest first. Moves outside the page matter when it is not the newest page, or
   * when it contains messages that a fork copied before its source moved.
   */
  private async readMessageDirectories(
    sessionID: string,
    records: readonly SessionMessageInfo[],
    directory: string,
    older: boolean,
    read: (path: string) => Promise<unknown>
  ): Promise<Map<string, string>> {
    const readDirectory = async (id: string, startedAt: number) =>
      (
        await readPlacementBeforeNextMove(
          async (query) =>
            (await read(
              `/api/session/${encodeURIComponent(id)}/message?${query}`
            )) as SessionMessagesResponse,
          startedAt
        )
      )?.directory;
    const newest = records.find((message) => message.type === 'assistant');
    const copied = records.find(
      (message) => message.type === 'assistant' && isCopiedMessage(message)
    );
    let pageDirectory: string | undefined;
    let ownDirectory: string | undefined;
    let copiedDirectory: string | undefined;
    try {
      if (older && newest) pageDirectory = await readDirectory(sessionID, newest.time.created);
      if (copied) {
        const session = asRecord(await read(`/api/session/${encodeURIComponent(sessionID)}`));
        const info = asRecord(session?.data);
        const sourceID = asRecord(info?.fork)?.sessionID;
        // Its source's copied moves do not say where the fork itself runs.
        const own = asRecord(info?.location)?.directory;
        if (isString(own)) ownDirectory = own;
        if (isString(sourceID)) {
          copiedDirectory = await readDirectory(sourceID, copied.time.created);
        }
      }
    } catch (error) {
      // A deleted fork source, or a server that cannot list moves, must not hide the messages.
      logger.warn(
        `Could not read where older messages of ${sessionID} ran: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    return resolveMessageDirectories(
      records,
      pageDirectory ?? ownDirectory ?? directory,
      copiedDirectory
    );
  }

  /** Where a session runs now. Its recorded step files are relative to that checkout. */
  private async readStepPlacement(
    sessionID: string,
    read: (resource: string) => Promise<unknown>
  ): Promise<SessionPlacement | undefined> {
    const known = this.stepFiles.placement(sessionID);
    if (known) return known;
    try {
      const placement = parsePlacement(await read(`/api/session/${encodeURIComponent(sessionID)}`));
      if (placement) this.stepFiles.setPlacement(sessionID, placement);
      return placement;
    } catch (error) {
      // The transcript is still complete without the recorded files.
      logger.warn(
        `Could not read where ${sessionID} runs: ${error instanceof Error ? error.message : String(error)}`
      );
      return undefined;
    }
  }

  private async session(
    value: SessionInfo,
    options: OpenCodeRequestOptions = {}
  ): Promise<UnknownRecord> {
    const projected = projectV2Session({
      ...value,
      permissions: value.permissions && removeCarriedRules(value.permissions),
    });
    const annotations = await this.annotations.read(value.id);
    const time = { ...value.time, ...asRecord(annotations.time) };
    if (
      Object.hasOwn(asRecord(annotations.time) ?? {}, 'archived') &&
      (await this.capabilities(options)).sessionArchiving
    ) {
      // Absence is authoritative too: another client may have restored the session.
      // Retain legacy annotations on disk, but never let them mask native state.
      delete time.archived;
      if (value.time.archived !== undefined) time.archived = value.time.archived;
    }
    const session: UnknownRecord = {
      ...projected,
      ...annotations,
      time,
    };
    // Timing belongs to transcript restoration, not session results. Including it
    // across full history can exceed the transport's projected-response budget.
    delete session.generationTiming;
    if (value.parentID) session.parentID = value.parentID;
    return session;
  }

  private async providers(
    route: string,
    directory: string | undefined,
    options: OpenCodeRequestOptions
  ): Promise<unknown> {
    const query = directory ? `?location[directory]=${encodeURIComponent(directory)}` : '';
    const [providerResult, modelResult, configResult, integrationResult] = await Promise.all([
      this.wire('GET', `/api/provider${query}`, undefined, { ...options, unscoped: true }),
      this.wire('GET', `/api/model${query}`, undefined, { ...options, unscoped: true }),
      this.request('GET', '/config', undefined, { ...options, directory }),
      this.wire('GET', `/api/integration${query}`, undefined, { ...options, unscoped: true }),
    ]);
    const providers = asRecord(providerResult)?.data as ProviderInfo[];
    const models = asRecord(modelResult)?.data as ModelInfo[];
    if (!Array.isArray(providers) || !Array.isArray(models))
      throw new Error('Invalid OpenCode v2 provider catalog');
    const integrations = asRecord(integrationResult)?.data as IntegrationInfo[];
    if (!Array.isArray(integrations)) throw new Error('Invalid OpenCode v2 integration catalog');
    const all = providers.map((provider) => ({
      ...provider,
      disconnectMode:
        !provider.integrationID && ['ollama', 'lmstudio', 'vllm'].includes(provider.id)
          ? ('disable' as const)
          : undefined,
      ...connectionInfo(
        integrations.find(
          (integration) => integration.id === (provider.integrationID ?? provider.id)
        )
      ),
      options: provider.settings ?? {},
      models: Object.fromEntries(
        models
          .filter((model) => model.providerID === provider.id)
          .map((model) => [model.id, projectV2Model(model)])
      ),
    }));
    for (const integration of integrations) {
      if (
        !all.some(
          (provider) => provider.integrationID === integration.id || provider.id === integration.id
        )
      )
        all.push({
          id: integration.id,
          disconnectMode: undefined,
          integrationID: integration.id,
          name: integration.name,
          package: '',
          activation: 'auto',
          ...connectionInfo(integration),
          options: {},
          models: {},
        });
    }
    // 2.0.5's catalog omits custom configuration entries even though prompt resolution accepts them.
    const config = asRecord(configResult);
    const configured = asRecord(config?.providers) ?? {};
    const experimentalPolicies = asRecord(config?.experimental)?.policies;
    // 2.0.29 normalizes legacy policies into the top-level key, whose entries win within a file.
    const policies = [
      ...(Array.isArray(experimentalPolicies) ? experimentalPolicies : []),
      ...(Array.isArray(config?.policies) ? config.policies : []),
    ];
    const nativeCatalog = this.serverVersion && compareVersions(this.serverVersion, '2.2.0') >= 0;
    for (const [id, entry] of Object.entries(configured)) {
      // Do not restore configured models that the native provider policy removed.
      if (
        policies.findLast((value) => {
          const policy = asRecord(value);
          return policy?.action === 'provider.use' && policy.resource === id;
        })?.effect === 'deny'
      ) {
        // A denied provider may still have a connectable integration in the native catalog.
        const index = all.findIndex((provider) => provider.id === id);
        if (index !== -1) all.splice(index, 1);
        continue;
      }
      const provider = asRecord(entry);
      if (!provider) continue;
      let target = all.find((item) => item.id === id);
      if (target?.source === 'custom') target.source = 'config';
      // Keep source labels and deny filtering above, but never restore native omissions.
      // Modern model catalogs exclude non-chat models and unavailable packages.
      if (nativeCatalog) continue;
      if (!target) {
        target = {
          id,
          disconnectMode: ['ollama', 'lmstudio', 'vllm'].includes(id) ? 'disable' : undefined,
          name: isString(provider.name) ? provider.name : id,
          package: String(provider.package ?? ''),
          activation: 'enabled',
          env: [],
          source: 'config',
          options: {},
          models: {},
        };
        all.push(target);
      }
      for (const [modelID, definition] of Object.entries(asRecord(provider.models) ?? {})) {
        const model = asRecord(definition);
        if (!model) continue;
        if (model.type !== undefined && model.type !== 'chat') continue;
        const existing = target.models[modelID];
        // Recent OpenCode/Go catalogs filter models server-side, including free-model exclusions.
        // Keep the old-server/custom-provider fallback without undoing those exclusions.
        if (
          !existing &&
          (id === 'opencode' || id === 'opencode-go') &&
          this.serverVersion &&
          compareVersions(this.serverVersion, '2.1.2') >= 0
        )
          continue;
        target.models[modelID] = {
          id: modelID,
          providerID: id,
          name: model.name ?? modelID,
          api: { id: model.modelID ?? modelID, npm: provider.package ?? '', url: '' },
          capabilities: { tools: true, input: ['text'], output: ['text'] },
          ...existing,
          ...model,
          cost:
            model.cost !== undefined
              ? projectV2ModelCost(model.cost)
              : (existing?.cost ?? projectV2ModelCost([])),
          limit: {
            context: 0,
            output: 0,
            ...asRecord(existing?.limit),
            ...asRecord(model.limit),
          },
          enabled: model.disabled !== true,
          variants: Array.isArray(model.variants)
            ? Object.fromEntries(
                model.variants.map((variant) => [String(asRecord(variant)?.id), variant])
              )
            : (existing?.variants ?? {}),
        };
      }
    }
    // The native catalog can offer Flex and Cyber despite the subscription route rejecting them.
    // Filter after legacy config restoration too, and before selecting defaults.
    for (const provider of all) {
      provider.models = Object.fromEntries(
        Object.entries(provider.models).filter(
          ([, model]) => !isUnsupportedSubscriptionModel(provider, model)
        )
      );
    }
    const defaults = Object.fromEntries(
      all.map((provider) => [
        provider.id,
        Object.keys(provider.models).find((id) => provider.models[id]?.enabled !== false) ?? '',
      ])
    );
    const connected = all
      .filter((provider) =>
        integrations.some(
          (integration) =>
            integration.id === (provider.integrationID ?? provider.id) &&
            (integration.connections?.length ?? 0) > 0
        )
      )
      .map((provider) => provider.id);
    if (route === '/config/providers') {
      const activeProviders = all.filter(
        (provider) =>
          connected.includes(provider.id) ||
          Object.hasOwn(configured, provider.id) ||
          provider.activation === 'enabled' ||
          Object.values(provider.models).some((model) => model.enabled !== false)
      );
      const publicProvider = activeProviders.find((provider) => provider.id === 'opencode');
      if (
        publicProvider?.activation === 'enabled' &&
        !connected.includes('opencode') &&
        !Object.hasOwn(configured, 'opencode')
      ) {
        const freeModelIDs = models
          .filter(
            (model) => isFreeChatModel(model) && publicProvider.models[model.id]?.enabled === true
          )
          .map((model) => model.id);
        if (freeModelIDs.length) Object.assign(publicProvider, { freeModelIDs });
      }
      return {
        providers: activeProviders,
        default: Object.fromEntries(
          activeProviders.map((provider) => [provider.id, defaults[provider.id]])
        ),
      };
    }
    return { all, default: defaults, connected };
  }

  private async authenticate(
    providerID: string,
    action: string | undefined,
    method: string,
    input: UnknownRecord,
    directory: string | undefined,
    options: OpenCodeRequestOptions,
    integrationOverride?: string
  ): Promise<unknown> {
    const suffix = directory ? `?location[directory]=${encodeURIComponent(directory)}` : '';
    const raw = (verb: string, path: string, body?: unknown) =>
      this.wire(verb, path + suffix, body, { ...options, unscoped: true });
    let integrationID = integrationOverride ?? providerID;
    if (!integrationOverride) {
      try {
        const provider = asRecord(
          asRecord(await raw('GET', `/api/provider/${encodeURIComponent(providerID)}`))?.data
        );
        if (isString(provider?.integrationID)) integrationID = provider.integrationID;
      } catch (error) {
        if (!isNotFoundError(error)) throw error;
        // Disconnected integrations need not have a registered provider yet.
      }
    }
    const base = `/api/integration/${encodeURIComponent(integrationID)}`;
    const staleCredential = (integration: IntegrationInfo) =>
      input.reauthenticate === true ? activeCredentialID(integration) : undefined;
    // OpenCode adds each sign-in beside the earlier ones. Drop the one a re-authentication replaced,
    // but only once another is active. The new sign-in is already saved, so neither a closed dialog
    // nor a failed removal may undo its success.
    const removeStaleCredential = async (credentialID: string | undefined) => {
      if (!credentialID) return;
      const settled = (verb: string, path: string) =>
        this.wire(verb, path + suffix, undefined, {
          ...options,
          signal: undefined,
          unscoped: true,
        });
      try {
        const integration = asRecord(await settled('GET', base))?.data as IntegrationInfo;
        const activeID = activeCredentialID(integration);
        if (!activeID || activeID === credentialID) return;
        await settled('DELETE', `/api/credential/${encodeURIComponent(credentialID)}`);
      } catch (error) {
        logger.warn(`Could not remove the replaced ${integrationID} sign-in`, error);
      }
    };
    if (method === 'PUT' && input.type === 'api') {
      const integration = asRecord(await raw('GET', base))?.data as IntegrationInfo;
      const staleCredentialID = staleCredential(integration);
      await raw('POST', `${base}/connect/key`, {
        key: input.key,
        answer: v2AuthAnswers(
          integration.methods.find((item) => item.type === 'key')?.form,
          input.metadata
        ),
      });
      await removeStaleCredential(staleCredentialID);
      return true;
    }
    if (method === 'DELETE') {
      let integration: IntegrationInfo | undefined;
      try {
        integration = asRecord(await raw('GET', base))?.data as IntegrationInfo;
      } catch (error) {
        // Local discovery providers such as Ollama have no integration or saved credential.
        if (isNotFoundError(error))
          throw new Error(
            'This provider has no saved credential. Disable it in this workspace to remove its models.',
            { cause: error }
          );
        throw error;
      }
      const connections = integration?.connections ?? [];
      const credentials = connections.filter((connection) => connection.type === 'credential');
      if (!credentials.length && connections.length)
        throw new Error(
          'Remove the provider environment variable to disconnect this OpenCode integration'
        );
      for (const credential of credentials)
        await raw('DELETE', `/api/credential/${encodeURIComponent(credential.id)}`);
      return true;
    }
    if (action === 'authorize') {
      const integration = asRecord(await raw('GET', base))?.data as IntegrationInfo;
      const methods = integration.methods.filter(
        (item) => item.type === 'key' || item.type === 'oauth' || item.type === 'external'
      );
      const selected = methods[Number(input.method ?? 0)];
      const staleCredentialID = staleCredential(integration);
      if (selected?.type === 'external') {
        await raw('POST', `${base}/connect/external`, {
          methodID: selected.id,
          answer: v2AuthAnswers(selected.form, input.inputs),
        });
        await removeStaleCredential(staleCredentialID);
        const saved = { url: '', method: 'complete', instructions: '' };
        return integrationID === CLAUDE_AGENT_ID ? { ...saved, pendingCheck: true } : saved;
      }
      if (selected?.type !== 'oauth') throw new Error('Unsupported OpenCode authentication method');
      const result = asRecord(
        asRecord(
          await raw('POST', `${base}/connect/oauth`, {
            methodID: selected.id,
            answer: v2AuthAnswers(selected.form, input.inputs),
          })
        )?.data
      );
      if (!isString(result?.attemptID)) throw new Error('Invalid OpenCode OAuth attempt');
      this.oauth.set(result.attemptID, {
        integrationID,
        attemptID: result.attemptID,
        providerID,
        directory,
        paste: result.mode === 'auto' && result.paste === true,
        staleCredentialID,
      });
      const authorization = {
        attemptID: result.attemptID,
        url: result.url,
        method: result.mode === 'code' ? 'code' : 'auto',
        instructions: result.instructions ?? '',
      };
      return result.paste === true ? { ...authorization, paste: true } : authorization;
    }
    if (action === 'callback') {
      // Claude Code signs in outside OpenCode, so there is no OAuth attempt to finish.
      if (integrationID === CLAUDE_AGENT_ID)
        return waitForClaudeLogin((path) => raw('GET', path), options.signal);
      const candidates = [...this.oauth.values()].filter(
        (attempt) => attempt.providerID === providerID && attempt.directory === directory
      );
      const attempt = isString(input.attemptID)
        ? candidates.find((candidate) => candidate.attemptID === input.attemptID)
        : candidates.length === 1
          ? candidates[0]
          : undefined;
      if (!attempt) throw new Error('OpenCode OAuth attempt was not started');
      const attemptPath = `/api/integration/${encodeURIComponent(attempt.integrationID)}/connect/oauth/${encodeURIComponent(attempt.attemptID)}`;
      if (input.submitOnly === true) {
        if (!attempt.paste || !isString(input.code) || !input.code.trim())
          throw new Error('This OAuth attempt does not accept a pasted redirect URL');
        // The existing callback owns polling and cancellation. A rejected paste must
        // leave that callback and its native attempt alive so the user can retry.
        await raw('POST', `${attemptPath}/complete`, { code: input.code });
        return true;
      }
      let completed = false;
      try {
        if (input.code) await raw('POST', `${attemptPath}/complete`, { code: input.code });
        const deadline = Date.now() + 5 * 60_000;
        while (true) {
          options.signal?.throwIfAborted();
          const result = asRecord(asRecord(await raw('GET', attemptPath))?.data);
          if (result?.status === 'complete') break;
          if (result?.status !== 'pending' || Date.now() >= deadline)
            throw new Error(
              isString(result?.message)
                ? result.message
                : 'OpenCode authentication did not complete'
            );
          await delay(500, undefined, { signal: options.signal });
        }
        completed = true;
        await removeStaleCredential(attempt.staleCredentialID);
        return true;
      } finally {
        this.oauth.delete(attempt.attemptID);
        if (!completed) {
          await this.wire('DELETE', attemptPath + suffix, undefined, {
            ...options,
            signal: undefined,
            unscoped: true,
          }).catch(() => undefined);
        }
      }
    }
    throw new Error('This credential operation requires OpenCode v2 credential management');
  }

  private async submit(sessionID: string, run: () => Promise<unknown>): Promise<unknown> {
    const previous = this.submissions.get(sessionID);
    const operation = (async () => {
      await previous?.catch(() => {});
      return run();
    })();
    this.submissions.set(sessionID, operation);
    try {
      return await operation;
    } finally {
      if (this.submissions.get(sessionID) === operation) this.submissions.delete(sessionID);
    }
  }
}
