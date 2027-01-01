import type { SessionWorkspaceScope } from './protocol';
import type { UnknownRecord } from './type-utils';
import type { FileChange } from './tool-file-change';
import type { NativeForm } from './native-form';
import type { SessionGoal } from './session-goal';
import type { BackgroundWorkKind } from './background-process';

export type OutputFormatText = {
  type: 'text';
};

export type JsonSchema = UnknownRecord;

export type OutputFormatJsonSchema = {
  type: 'json_schema';
  schema: JsonSchema;
  retryCount?: number;
};

export type OutputFormat = OutputFormatText | OutputFormatJsonSchema;

export type UserMessage = {
  id: string;
  sessionID: string;
  role: 'user';
  /** The prompt is waiting in OpenCode's inbox, outside the transcript. */
  pendingDelivery?: 'steer' | 'queue';
  /** Source of a prompt sent through OpenCode's cross-session tools. */
  originSessionID?: string;
  /** Original delivery mode, retained after the prompt leaves the inbox. */
  delivery?: 'steer' | 'queue';
  /** Short label for an explicitly clicked generated follow-up, retained in native metadata. */
  followupTitle?: string;
  time: { created: number };
  format?: OutputFormat;
  summary?: {
    title?: string;
    body?: string;
    diffs: FileDiff[];
    diffCount?: number;
    diffsOmitted?: boolean;
    diffsTruncated?: boolean;
  };
  agent: string;
  model: { providerID: string; modelID: string; variant?: string };
  system?: string;
  tools?: { [key: string]: boolean };
};

export type OpenCodeModelRoute = {
  providerID: string;
  modelID: string;
};

export type OpenCodeModelRouting = {
  smallModel: OpenCodeModelRoute | null;
  agentModels: Record<string, OpenCodeModelRoute>;
  globalVisionModel?: OpenCodeModelRoute | null;
  commitMessageModel: OpenCodeModelRoute | null;
  /** `varro.walkthrough.model`: walkthroughs use it instead of the chat's selected model. */
  reviewModel?: OpenCodeModelRoute | null;
  autoApproveModel: OpenCodeModelRoute | null;
  promptCompletionModel?: OpenCodeModelRoute | null;
  followupModel?: OpenCodeModelRoute | null;
  providerConfigPaths?: Record<string, string[]>;
};

export type OpenCodePermissionConfigSource = {
  path: string;
  rules: PermissionRule[];
  scope?: 'global' | 'project' | 'parent';
};

export type OpenCodePermissionConfig = {
  targetPath: string;
  projectRules: PermissionRule[];
  inheritedSources: OpenCodePermissionConfigSource[];
  effectiveRules: PermissionRule[];
  supportsPatterns?: boolean;
};

export type OpenCodeGlobalPermissionConfig = {
  targetPath: string;
  rules: PermissionRule[];
  supportsPatterns: boolean;
};

export type PermissionApprovalRequest = {
  sessionId: string;
  permissionId: string;
  patterns?: string[];
};

export type PermissionApprovalOptions = {
  directory?: string;
  patterns?: string[];
};

export type OpenCodeServerMemoryPermission = {
  id: string;
  projectID: string;
  permission: string;
  pattern: string;
  retractable?: boolean;
  editable?: boolean;
};

export type OpenCodeServerMemoryPermissions =
  | {
      supported: true;
      rules: OpenCodeServerMemoryPermission[];
      /** Native approvals whose origin this Varro workspace has not observed. */
      untrackedRules?: OpenCodeServerMemoryPermission[];
      /** Cached observations only; a fresh native snapshot is required before mutations. */
      stale?: string;
    }
  | { supported: false; rules: []; reason: string };

export type ProviderAuthError = {
  name: 'ProviderAuthError';
  data: { providerID: string; message: string };
};

export type UnknownError = {
  name: 'UnknownError';
  data: { message: string; ref?: string };
};

export type MessageOutputLengthError = {
  name: 'MessageOutputLengthError';
  data: { message?: string } & UnknownRecord;
};

export type MessageAbortedError = {
  name: 'MessageAbortedError';
  data: { message: string };
};

export type StructuredOutputError = {
  name: 'StructuredOutputError';
  data: { message: string; retries: number };
};

export type ContextOverflowError = {
  name: 'ContextOverflowError';
  data: { message: string; responseBody?: string };
};

export type ContentFilterError = {
  name: 'ContentFilterError';
  data: { message: string };
};

export type ApiError = {
  name: 'APIError';
  data: {
    message: string;
    statusCode?: number;
    isRetryable?: boolean;
    responseHeaders?: { [key: string]: string };
    responseBody?: string;
    metadata?: { [key: string]: string };
  };
};

export type LegacyAssistantError = {
  name: string;
  data?: { message?: string } & UnknownRecord;
};

export type AssistantMessageError =
  | ProviderAuthError
  | UnknownError
  | MessageOutputLengthError
  | MessageAbortedError
  | StructuredOutputError
  | ContextOverflowError
  | ContentFilterError
  | ApiError
  | LegacyAssistantError;

export type AssistantMessage = {
  id: string;
  sessionID: string;
  role: 'assistant';
  /** V2 servers also report when the first token arrived and when the response stream ended. */
  time: { created: number; firstToken?: number; streamed?: number; completed?: number };
  error?: AssistantMessageError;
  /** Automatic retry recorded by the server for this interrupted response. */
  retry?: { attempt: number; at: number };
  parentID: string;
  modelID: string;
  providerID: string;
  mode: string;
  agent?: string;
  path: { cwd: string; root: string };
  summary?: boolean;
  cost: number;
  tokens: {
    total?: number;
    input: number;
    output: number;
    reasoning: number;
    cache: { read: number; write: number };
  };
  structured?: unknown;
  variant?: string;
  finish?: string;
};

export type Message = UserMessage | AssistantMessage;

export type TextPart = {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'text';
  text: string;
  synthetic?: boolean;
  /** Verified native completion metadata, never inferred from prompt text or session titles. */
  subagentResult?: {
    sessionID: string;
    state: 'completed' | 'error' | 'cancelled';
    backgroundPending?: boolean;
    description?: string;
    agent?: string;
  };
  ignored?: boolean;
  time?: { start: number; end?: number };
  metadata?: UnknownRecord;
};

export type ReasoningPart = {
  deferred?: string;
  id: string;
  sessionID: string;
  messageID: string;
  type: 'reasoning';
  text: string;
  metadata?: UnknownRecord;
  time: { start: number; end?: number };
};

export type FilePart = {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'file';
  mime: string;
  filename?: string;
  url: string;
  /** Bounded display context supplied by the host before deferring annotation contents. */
  annotation?: { selectedText: string; note: string; sourceSessionId?: string };
  /** Bounded display context supplied by the host before deferring follow-up contents. */
  followup?: { title: string; prompt: string };
  source?: {
    text: { value: string; start: number; end: number };
    type: 'file' | 'symbol' | 'resource';
    path?: string;
    range?: {
      start: { line: number; character: number };
      end: { line: number; character: number };
    };
    name?: string;
    kind?: number;
    clientName?: string;
    uri?: string;
  };
};

export type ToolStatePending = {
  deferredFiles?: FileChange[];
  status: 'pending';
  input: UnknownRecord;
  raw: string;
};

export type ToolStateRunning = {
  deferredFiles?: FileChange[];
  status: 'running';
  input: UnknownRecord;
  title?: string;
  metadata?: UnknownRecord;
  time: { start: number };
};

export type ToolStateCompleted = {
  deferredFiles?: FileChange[];
  status: 'completed';
  input: UnknownRecord;
  output: string;
  title: string;
  metadata: UnknownRecord;
  time: { start: number; end: number; compacted?: number };
  attachments?: FilePart[];
};

export type ToolStateError = {
  deferredFiles?: FileChange[];
  status: 'error';
  input: UnknownRecord;
  error: string;
  metadata?: UnknownRecord;
  time: { start: number; end: number };
};

export type ToolState = ToolStatePending | ToolStateRunning | ToolStateCompleted | ToolStateError;

export type ToolPart = {
  deferred?: string;
  id: string;
  sessionID: string;
  messageID: string;
  type: 'tool';
  callID: string;
  tool: string;
  state: ToolState;
  metadata?: UnknownRecord;
};

export type StepStartPart = {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'step-start';
  snapshot?: string;
};

export type StepFinishPart = {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'step-finish';
  reason: string;
  snapshot?: string;
  cost: number;
  tokens: {
    total?: number;
    input: number;
    output: number;
    reasoning: number;
    cache: { read: number; write: number };
  };
};

export type SnapshotPart = {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'snapshot';
  snapshot: string;
};

export type PatchPart = {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'patch';
  hash: string;
  files: string[];
};

export type AgentPart = {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'agent';
  name: string;
  source?: { value: string; start: number; end: number };
};

export type SubtaskPart = {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'subtask';
  prompt: string;
  description: string;
  agent: string;
  model?: { providerID: string; modelID: string };
  command?: string;
};

export type RetryPart = {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'retry';
  attempt: number;
  error: ApiError | { name: string; data: { message: string } & UnknownRecord };
  time: { created: number };
};

export type CompactionPart = {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'compaction';
  auto: boolean;
  status?: 'running' | 'completed' | 'failed';
  error?: string;
  overflow?: boolean;
  tail_start_id?: string;
};

export type Part =
  | TextPart
  | SubtaskPart
  | ReasoningPart
  | FilePart
  | ToolPart
  | StepStartPart
  | StepFinishPart
  | SnapshotPart
  | PatchPart
  | AgentPart
  | RetryPart
  | CompactionPart;

export type PermissionRule = {
  permission: string;
  pattern: string;
  action: 'allow' | 'deny' | 'ask';
};

export type Session = {
  sharingSupported?: boolean;
  id: string;
  slug?: string;
  projectID: string;
  workspaceID?: string;
  directory: string;
  workspaceScope?: SessionWorkspaceScope;
  /** Presentation-only metadata from the server's saved Git worktree inventory. */
  isGitWorktree?: boolean;
  /** Local link retained in the workspace where this session was transferred from. */
  transfer?: {
    originDirectory: string;
    available: boolean;
    hidden?: boolean;
    hiddenOrigins?: string[];
  };
  path?: string;
  parentID?: string;
  summary?: {
    additions: number;
    deletions: number;
    files: number;
    diffs?: FileDiff[];
    diffCount?: number;
    diffsOmitted?: boolean;
    diffsTruncated?: boolean;
  };
  cost?: number;
  tokens?: {
    input: number;
    output: number;
    reasoning: number;
    cache: { read: number; write: number };
  };
  share?: {
    url: string;
  };
  title: string;
  agent?: string;
  model?: { id: string; providerID: string; variant?: string };
  version: string;
  metadata?: UnknownRecord;
  time: { created: number; updated: number; compacting?: number; archived?: number };
  permission?: PermissionRule[];
  /** `diff` is V1's rolled-back patch; `files` lists V2's rolled-back file diffs. */
  revert?: {
    messageID: string;
    partID?: string;
    snapshot?: string;
    diff?: string;
    files?: unknown[];
  };
};

export type Command = {
  name: string;
  description?: string;
  agent?: string;
  model?: string;
  source?: 'command' | 'mcp' | 'skill';
  template: string;
  subtask?: boolean;
  hints?: string[];
};

export type SessionStatus =
  | { type: 'idle'; backgroundServices?: number }
  | {
      type: 'retry';
      attempt: number;
      message: string;
      action?: {
        reason: string;
        provider: string;
        title: string;
        message: string;
        label: string;
        link?: string;
      };
      next: number;
    }
  | {
      type: 'busy';
      background?: boolean;
      backgroundStartedAt?: number;
      backgroundCommand?: string;
      /** Kind of the work named by `backgroundCommand`; unset for shell processes. */
      backgroundKind?: BackgroundWorkKind;
      /** Child session running the work named by `backgroundCommand`, for subagents. */
      backgroundSessionID?: string;
      backgroundServices?: number;
      /** Why the background judge thinks waited-for work may be stuck. Never stops anything. */
      backgroundStuck?: string;
    };

export type FileDiff = {
  file?: string;
  before?: string;
  after?: string;
  patch?: string;
  additions: number;
  deletions: number;
  status?: 'added' | 'deleted' | 'modified';
};

export type RepoFileStatus = {
  path: string;
  added: number;
  removed: number;
  status: 'added' | 'deleted' | 'modified';
};

export type PermissionGroupMember = {
  id: string;
  sessionID: string;
  messageID: string;
  callID?: string;
};

export type Permission = {
  id: string;
  type: string;
  pattern?: string | string[];
  always?: string[];
  sessionID: string;
  messageID: string;
  callID?: string;
  title: string;
  metadata: UnknownRecord;
  time: { created: number };
  autoApproveReason?: string;
  actionSummary?: string;
  recoveredIncomplete?: true;
  duplicateIDs?: string[];
  groupMembers?: PermissionGroupMember[];
};

export type QuestionOption = {
  label: string;
  description: string;
};

export type QuestionInfo = {
  question: string;
  header: string;
  options: Array<QuestionOption>;
  multiple?: boolean;
  custom?: boolean;
};

export type QuestionTool = {
  messageID: string;
  callID: string;
};

type QuestionRequestBase = {
  id: string;
  sessionID: string;
  questions: Array<QuestionInfo>;
  tool?: QuestionTool;
};

export type QuestionRequest = QuestionRequestBase &
  ({ kind?: 'legacy'; form?: never } | { kind: 'native-form'; form: NativeForm });

export type Todo = {
  content: string;
  status: string;
  priority: string;
};

export type NormalizedTodo = Todo & { id: string };

export type ModelCapabilitiesModality = 'text' | 'audio' | 'image' | 'video' | 'pdf';

type ModelCapabilitiesModalityMap = {
  text: boolean;
  audio: boolean;
  image: boolean;
  video: boolean;
  pdf: boolean;
};

type ModelCapabilitiesModalityList = Array<ModelCapabilitiesModality | string>;

export type ModelCapabilities = {
  temperature?: boolean;
  reasoning?: boolean;
  vision?: boolean;
  attachment?: boolean;
  toolcall?: boolean;
  tool_call?: boolean;
  tools?: boolean;
  input?: ModelCapabilitiesModalityMap | ModelCapabilitiesModalityList;
  output?: ModelCapabilitiesModalityMap | ModelCapabilitiesModalityList;
  interleaved?: boolean | { field: string };
};

export type ModelCost = {
  input: number;
  output: number;
  cache?: { read: number; write: number };
  tiers?: Array<{
    input: number;
    output: number;
    cache: { read: number; write: number };
    tier: { type: 'context'; size: number };
  }>;
  experimentalOver200K?: {
    input: number;
    output: number;
    cache: { read: number; write: number };
  };
};

export type Agent = {
  name: string;
  description?: string;
  mode: 'subagent' | 'primary' | 'all';
  builtIn?: boolean;
  native?: boolean;
  hidden?: boolean;
  color?: string;
  permission: AgentLegacyPermission | PermissionRule[];
  model?: { modelID: string; providerID: string; variant?: string };
  variant?: string;
  prompt?: string;
  tools?: { [key: string]: boolean };
  options?: UnknownRecord;
  steps?: number;
  maxSteps?: number;
  topP?: number;
  temperature?: number;
};

export type Provider = {
  id: string;
  name: string;
  /** Native OpenCode chat models available without credentials, before price normalization. */
  freeModelIDs?: string[];
  disconnectMode?: 'disable';
  source: 'env' | 'config' | 'custom' | 'api';
  env?: string[];
  key?: string;
  options?: UnknownRecord;
  models: {
    [key: string]: {
      id: string;
      enabled?: boolean;
      providerID?: string;
      api?: { id: string; url: string; npm: string };
      name: string;
      family?: string;
      capabilities: ModelCapabilities;
      cost: ModelCost;
      limit?: {
        context: number;
        input?: number;
        output: number;
      };
      status?: 'alpha' | 'beta' | 'deprecated' | 'active';
      options?: UnknownRecord;
      headers?: { [key: string]: string };
      release_date?: string;
      variants?: {
        [key: string]: UnknownRecord;
      };
    };
  };
};

export type SessionEventInfo = Partial<Session> & { id?: string | null; agent?: string | null };

export type MessageEventInfo =
  | Message
  | {
      id?: string;
      sessionID: string;
      role?: Message['role'];
      agent?: string;
      error?: AssistantMessage['error'];
      time?: Message['time'];
    };

export type PartEventInfo =
  | Part
  | {
      id?: string;
      sessionID: string;
      messageID?: string;
      type?: Part['type'];
    };

export type PermissionEventProperties =
  | Permission
  | {
      id?: string;
      permissionID?: string;
      requestID?: string;
      permission?: string;
      action?: string;
      pattern?: string | string[];
      patterns?: string | string[];
      resources?: string[];
      always?: string[];
      save?: string[];
      sessionID: string;
      messageID?: string;
      callID?: string;
      title?: string;
      metadata?: UnknownRecord;
      time?: { created: number };
      tool?: { messageID?: string; callID?: string };
      source?: { type?: string; messageID?: string; callID?: string };
      type?: string;
    };

export type PermissionReplyProperties = {
  id?: string;
  permissionID?: string;
  requestID?: string;
  sessionID?: string;
};

export type PermissionV2AskedProperties = {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  save?: string[];
  metadata?: UnknownRecord;
  source?: { type: 'tool'; messageID: string; callID: string };
};

export type PermissionV2ReplyProperties = {
  sessionID: string;
  requestID: string;
  reply: unknown;
};

export type QuestionReplyProperties = {
  id?: string;
  requestID: string;
  sessionID?: string;
};

export type QuestionV2AskedProperties = {
  id: string;
  sessionID: string;
  questions: QuestionInfo[];
  tool?: QuestionTool;
};

export type QuestionV2ReplyProperties = {
  id?: string;
  sessionID: string;
  requestID: string;
  answers?: unknown[];
};

export type MessagePartUpdatedProperties = {
  sessionID?: string;
  info?: { id?: string; sessionID?: string };
  part: PartEventInfo;
};

export type MessagePartDeltaProperties = {
  sessionID: string;
  messageID: string;
  partID: string;
  delta: string;
  field: string;
};

export type MessagePartRemovedProperties = {
  sessionID: string;
  messageID: string;
  partID: string;
};

export type MessageRemovedProperties = {
  sessionID: string;
  messageID: string;
};

export type SessionDiffProperties = {
  sessionID: string;
  diff: FileDiff[];
};

export type SessionErrorProperties = {
  sessionID?: string;
  /** V2 only: the message that carries this failure in the chat history. */
  failedMessageID?: string;
  error?: AssistantMessage['error'];
};

export type TodoUpdatedProperties = {
  sessionID: string;
  todos: unknown;
};

export type WorkspaceConnectionState = 'connected' | 'connecting' | 'disconnected' | 'error';

export type WorkspaceStatusEntry = {
  workspaceID: string;
  status: WorkspaceConnectionState;
};

export type ServerLifecycleEventProperties = UnknownRecord;

export type ProjectUpdatedProperties = {
  id: string;
  worktree?: string;
  name?: string;
  vcs?: string;
  icon?: UnknownRecord;
  commands?: UnknownRecord;
  time?: UnknownRecord;
  sandboxes?: string[];
};

export type AgentPermissionAction = 'ask' | 'allow' | 'deny';

export type AgentLegacyPermission = {
  edit?: AgentPermissionAction;
  bash?: { [key: string]: AgentPermissionAction };
  webfetch?: AgentPermissionAction;
  doom_loop?: AgentPermissionAction;
  external_directory?: AgentPermissionAction;
};

export type ToolOutputContent =
  | { type: 'text'; text: string }
  | { type: 'file'; uri: string; mime: string; name?: string };

export type SessionNextProviderResult = {
  executed: boolean;
  metadata?: UnknownRecord;
};

export type SessionNextUnknownError = {
  type?: string;
  message?: string;
};

export type SessionNextRetryError = {
  message: string;
  statusCode?: number;
  isRetryable?: boolean;
  responseHeaders?: { [key: string]: string };
  responseBody?: string;
  metadata?: { [key: string]: string };
};

export type ProviderAuthPromptText = {
  type: 'text';
  key: string;
  message: string;
  placeholder?: string;
  default?: string;
  required?: boolean;
  hidden?: boolean;
  when?: ProviderAuthPromptCondition | ProviderAuthPromptCondition[];
};

export type ProviderAuthPromptCondition = {
  key: string;
  op: 'eq' | 'neq';
  value: string;
};

export type ProviderAuthPromptSelect = {
  type: 'select';
  key: string;
  message: string;
  default?: string;
  options: Array<{
    label: string;
    value: string;
    hint?: string;
  }>;
  required?: boolean;
  hidden?: boolean;
  when?: ProviderAuthPromptCondition | ProviderAuthPromptCondition[];
};

export type ProviderAuthMethod = {
  id?: string;
  type: 'oauth' | 'api' | 'external';
  label: string;
  prompts?: Array<ProviderAuthPromptText | ProviderAuthPromptSelect>;
};

export type ProviderAuthMethodsByProvider = Record<string, ProviderAuthMethod[]>;

export type ProviderAuthAuthorization = {
  url: string;
  method: 'auto' | 'code' | 'complete';
  instructions: string;
  attemptID?: string;
  /** An automatic attempt also accepts a pasted browser redirect URL as its code. */
  paste?: true;
  /** The sign-in is saved, but OpenCode still has to check it. The callback waits for the result. */
  pendingCheck?: true;
};

type DeferredToolEventDetails = {
  deferred?: string | true;
  deferredFiles?: FileChange[];
};

export type ServerEventPropertiesByName = {
  'server.connected': ServerLifecycleEventProperties;
  'server.heartbeat': ServerLifecycleEventProperties;
  'server.instance.disposed': ServerLifecycleEventProperties;
  'global.disposed': UnknownRecord;
  'catalog.updated': UnknownRecord;
  'models-dev.refreshed': UnknownRecord;
  'installation.updated': UnknownRecord;
  'installation.update-available': UnknownRecord;
  'integration.updated': UnknownRecord;
  'integration.connection.updated': UnknownRecord;
  'file.edited': UnknownRecord;
  'file.watcher.updated': UnknownRecord;
  'reference.updated': UnknownRecord;
  'plugin.added': UnknownRecord;
  'project.directories.updated': UnknownRecord;
  'project.updated': ProjectUpdatedProperties;
  'session.created': { sessionID?: string; info: SessionEventInfo };
  'session.updated': { sessionID?: string; info: SessionEventInfo };
  'session.archived': { sessionID: string };
  'session.unarchived': { sessionID: string };
  'session.deleted': { sessionID?: string; info: { id: string } };
  'session.status': { sessionID: string; status: SessionStatus; timestamp?: number };
  'session.goal.updated': { sessionID: string; goal: SessionGoal | null };
  'session.error': SessionErrorProperties;
  'session.idle': { sessionID: string };
  'session.compacted': { sessionID: string };
  'session.diff': SessionDiffProperties;
  'message.updated': { info: MessageEventInfo };
  'message.part.updated': MessagePartUpdatedProperties;
  'message.part.delta': MessagePartDeltaProperties;
  'message.part.removed': MessagePartRemovedProperties;
  'message.removed': MessageRemovedProperties;
  'permission.updated': PermissionEventProperties;
  'permission.asked': PermissionEventProperties;
  'permission.replied': PermissionReplyProperties;
  'permission.v2.asked': PermissionV2AskedProperties;
  'permission.v2.replied': PermissionV2ReplyProperties;
  'question.asked': QuestionRequest;
  'question.replied': QuestionReplyProperties;
  'question.rejected': QuestionReplyProperties;
  'question.v2.asked': QuestionV2AskedProperties;
  'question.v2.replied': QuestionV2ReplyProperties;
  'question.v2.rejected': QuestionV2ReplyProperties;
  'todo.updated': TodoUpdatedProperties;
  'command.executed': UnknownRecord;
  'lsp.client.diagnostics': UnknownRecord;
  'lsp.updated': UnknownRecord;
  'vcs.branch.updated': { branch?: string };
  'mcp.tools.changed': { server?: string };
  'mcp.browser.open.failed': { mcpName?: string; url?: string };
  'pty.created': UnknownRecord;
  'pty.updated': UnknownRecord;
  'pty.exited': UnknownRecord;
  'pty.deleted': UnknownRecord;
  'tui.prompt.append': UnknownRecord;
  'tui.command.execute': UnknownRecord;
  'tui.toast.show': UnknownRecord;
  'tui.session.select': UnknownRecord;
  'workspace.ready': { name?: string };
  'workspace.failed': { message?: string };
  'workspace.status': WorkspaceStatusEntry;
  'worktree.ready': UnknownRecord;
  'worktree.failed': UnknownRecord;
  'worktree.updated': { projectID?: string };
  'session.next.agent.switched': {
    timestamp?: number;
    sessionID: string;
    messageID?: string;
    agent: string;
  };
  'session.next.model.switched': {
    timestamp?: number;
    sessionID: string;
    messageID?: string;
    model: { id?: string; providerID?: string; variant?: string };
  };
  'session.next.moved': {
    timestamp?: number;
    sessionID: string;
    location?: UnknownRecord;
    subdirectory?: string;
  };
  'session.next.prompted': {
    timestamp?: number;
    sessionID: string;
    messageID?: string;
    prompt?: UnknownRecord;
    delivery?: 'steer' | 'queue';
  };
  'session.next.prompt.admitted': {
    originSessionID?: string;
    timestamp?: number;
    sessionID: string;
    messageID?: string;
    prompt?: UnknownRecord;
    /** What OpenCode v2 queued. Only `type: 'user'` comes from a person. */
    item?: UnknownRecord;
    delivery?: 'steer' | 'queue';
  };
  'session.next.inbox.updated': {
    sessionID: string;
    messageID: string;
  };
  'session.next.context.updated': {
    timestamp?: number;
    sessionID: string;
    messageID?: string;
    text?: string;
  };
  'session.next.synthetic': {
    timestamp?: number;
    sessionID: string;
    messageID?: string;
    text?: string;
  };
  'session.next.shell.started': {
    timestamp?: number;
    sessionID: string;
    messageID?: string;
    callID?: string;
    command?: string;
  };
  'session.next.shell.ended': {
    timestamp?: number;
    sessionID: string;
    callID?: string;
    output?: string;
  };
  'session.next.step.started': {
    executionContinues?: boolean;
    timestamp?: number;
    sessionID: string;
    assistantMessageID?: string;
    agent?: string;
    model?: { id?: string; providerID?: string; variant?: string };
    snapshot?: string;
  };
  'session.next.step.ended': {
    executionContinues?: boolean;
    timestamp?: number;
    sessionID: string;
    assistantMessageID?: string;
    finish?: string;
    cost?: number;
    tokens?: UnknownRecord;
    snapshot?: string;
    files?: string[];
  };
  'session.next.step.failed': {
    timestamp?: number;
    sessionID: string;
    assistantMessageID?: string;
    error?: { type?: string; message?: string };
  };
  'session.next.text.started': {
    timestamp?: number;
    sessionID: string;
    assistantMessageID?: string;
    textID?: string;
  };
  'session.next.text.delta': {
    timestamp?: number;
    sessionID: string;
    assistantMessageID?: string;
    textID?: string;
    delta?: string;
    text?: string;
  };
  'session.next.text.ended': {
    timestamp?: number;
    sessionID: string;
    assistantMessageID?: string;
    textID?: string;
    text?: string;
  };
  'session.next.reasoning.started': {
    timestamp?: number;
    sessionID: string;
    assistantMessageID?: string;
    reasoningID?: string;
    providerMetadata?: UnknownRecord;
  };
  'session.next.reasoning.delta': {
    timestamp?: number;
    sessionID: string;
    assistantMessageID?: string;
    reasoningID?: string;
    delta?: string;
    text?: string;
  };
  'session.next.reasoning.ended': {
    timestamp?: number;
    sessionID: string;
    assistantMessageID?: string;
    reasoningID?: string;
    text?: string;
    providerMetadata?: UnknownRecord;
  };
  'session.next.tool.input.started': {
    timestamp?: number;
    sessionID: string;
    assistantMessageID?: string;
    callID?: string;
    name?: string;
  };
  'session.next.tool.input.delta': DeferredToolEventDetails & {
    timestamp?: number;
    sessionID: string;
    assistantMessageID?: string;
    callID?: string;
    delta?: string;
    input?: string;
  };
  'session.next.tool.input.ended': DeferredToolEventDetails & {
    timestamp?: number;
    sessionID: string;
    assistantMessageID?: string;
    callID?: string;
    text?: string;
  };
  'session.next.tool.called': DeferredToolEventDetails & {
    timestamp?: number;
    sessionID: string;
    assistantMessageID?: string;
    callID?: string;
    tool?: string;
    title?: string;
    input?: UnknownRecord;
    provider?: SessionNextProviderResult;
  };
  'session.next.tool.progress': DeferredToolEventDetails & {
    timestamp?: number;
    sessionID: string;
    assistantMessageID?: string;
    callID?: string;
    title?: string;
    progress?: string;
    structured?: UnknownRecord;
    content?: ToolOutputContent[];
  };
  'session.next.tool.success': DeferredToolEventDetails & {
    timestamp?: number;
    sessionID: string;
    assistantMessageID?: string;
    callID?: string;
    title?: string;
    output?: string;
    structured?: UnknownRecord;
    content?: ToolOutputContent[];
    outputPaths?: string[];
    result?: unknown;
    provider?: SessionNextProviderResult;
  };
  'session.next.tool.failed': DeferredToolEventDetails & {
    timestamp?: number;
    sessionID: string;
    assistantMessageID?: string;
    callID?: string;
    error?: string | SessionNextUnknownError;
    result?: unknown;
    provider?: SessionNextProviderResult;
  };
  'session.next.retried': {
    timestamp?: number;
    sessionID: string;
    attempt?: number;
    error?: SessionNextRetryError;
  };
  'session.next.compaction.started': {
    timestamp?: number;
    sessionID: string;
    messageID?: string;
    reason?: 'auto' | 'manual';
  };
  'session.next.compaction.delta': {
    timestamp?: number;
    sessionID: string;
    messageID?: string;
    text?: string;
  };
  'session.next.compaction.ended': {
    timestamp?: number;
    sessionID: string;
    messageID?: string;
    reason?: 'auto' | 'manual';
    text?: string;
    recent?: string;
    include?: string;
  };
  'session.next.revert.staged': {
    timestamp?: number;
    sessionID: string;
    revert?: UnknownRecord;
  };
  'session.next.revert.cleared': {
    timestamp?: number;
    sessionID: string;
  };
  'session.next.revert.committed': {
    timestamp?: number;
    sessionID: string;
    messageID?: string;
  };
};
