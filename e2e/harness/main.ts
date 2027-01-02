/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type -- This E2E harness decodes and synthesizes extension-host protocol payloads at the browser boundary. */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Harness assertions bridge controlled scenario fixtures and browser globals to their protocol-owned shapes. */
import packageJson from '../../package.json';
import type {
  EditorContext,
  InitialWebviewState,
  LspStatus,
  McpDefaults,
  PermissionMode,
  RecycleBinEntry,
  ServerStatus,
  WebviewMessage,
  WebviewThemeKind,
} from '../../src/shared/protocol';
import { isPermissionMode, VARRO_API_ENDPOINTS } from '../../src/shared/protocol';
import { parseMcpConfigSnippet } from '../../src/shared/mcp-config';
import { BACKGROUND_OUTPUT_CHUNK_BYTES } from '../../src/shared/background-process';
import type { BackgroundProcess } from '../../src/shared/background-process';
import type { SessionGoal } from '../../src/shared/session-goal';
import type { FollowupSuggestionSet } from '../../src/shared/followups';
import { projectDeferredPart } from '../../src/extension/message-content';
import { getSessionPermissionRulesForMode } from '../../src/shared/permission-rules';
import { normalizeWorkspaceIdentity } from '../../src/shared/workspace-path';
import { isAbsolutePath, normalizePath } from '../../src/shared/path-display';
import type {
  Agent,
  AssistantMessage,
  Message,
  NormalizedTodo,
  Part,
  Provider,
  QuestionRequest,
  Session,
  SessionStatus,
  Todo,
} from '../../src/webview/types';
import type { getAssistantActivityGroupMap as GetAssistantActivityGroupMap } from '../../src/webview/lib/assistant-activity';
import {
  getMessageBlockExpanded,
  setMessageBlockExpanded,
} from '../../src/webview/lib/tool-call-expansion-state';

type AssistantActivityGroupMapBuilder = typeof GetAssistantActivityGroupMap;

type MessageEntry<TMessage extends Message = Message> = { info: TMessage; parts: Part[] };
type ReasoningPartTime = Extract<Part, { type: 'reasoning' }>['time'];
type UserMessageModel = Extract<Message, { role: 'user' }>['model'];
type DispatchedMessage = { type: string; payload?: unknown };
type TerminalCommand = { command: string; title?: string };
type OpenTarget = { path: string; line?: number; kind?: string };
type MessagePage = { items: MessageEntry[]; nextCursor?: string };
type PermissionResponse = {
  sessionId: string;
  permissionId: string;
  response: 'once' | 'always' | 'reject';
};
type RequestLog = { method: string; path: string; body?: unknown };
const SCENARIO_NAMES = [
  'blank',
  'pending-permission',
  'permission-tool-collapse',
  'returning-linked-permission',
  'hidden-linked-permission',
  'missed-permission-event',
  'restored-session',
  'maintenance-reconnect',
  'dispose-during-start',
  'startup-race',
  'plan-ready',
  'automatic-messages',
  'mixed-image-tiles',
  'sticky-preview',
  'sticky-preview-first-image',
  'sticky-preview-large-transcript',
  'sticky-preview-render-variants',
  'sticky-preview-terminal-attachment',
  'new-turn-placement',
  'todo-queue',
  'status-filters',
  'file-search',
  'transport-degraded',
  'usage-limit',
  'mcp-pickers',
  'reload-persistence',
  'slash-commands',
  'command-events',
  'no-providers',
  'free-model-setup',
  'busy-stop-send',
  'new-session-command',
  'session-search',
  'session-list-load',
  'model-search',
  'mcp-search',
  'full-access',
  'abort-command',
  'server-error-missing-cli',
  'server-error-generic',
  'server-error-cli-path-invalid',
  'server-error-update-failed-windows-lock',
  'server-error-update-blocked-sessions',
  'server-error-update-blocked-setting',
  'question-prompt',
  'native-form-prompt',
  'native-question-prompt',
  'native-question-inputs',
  'archive-overflow',
  'context-compact',
  'review-slash',
  'undo-session',
  'linked-tool-question',
  'completed-tool-question',
  'tool-cards',
  'tool-cards-large-transcript',
  'subagent-sessions',
  'subagent-permissions',
  'row-archive',
  'tool-card-errors',
  'grouped-permissions',
  'sequential-permissions',
  'tool-open-actions',
  'todo-completion',
  'message-rendering',
  'ralph-dashboard',
  'statusbar-focus',
  'large-transcript',
  'diff-preview-large-transcript',
  'assistant-heavy-history',
  'cold-large-history',
  'sparse-prompt-history',
  'compact-pagination-anchor',
  'incident-delayed-image-history',
  'mixed-small-transcript',
  'heterogeneous-large-transcript',
  'thinking-expanded-virtualized-anchor',
  'huge-content-transcript',
  'multi-agent-streaming',
  'rapid-streaming-jitter',
  'multi-agent-large-streaming',
  'session-playback',
] as const;
type ScenarioName = (typeof SCENARIO_NAMES)[number];

function isScenarioName(value: string | null): value is ScenarioName {
  return SCENARIO_NAMES.some((name) => name === value);
}

type WorkspaceFile = {
  path: string;
  relativePath: string;
  type: 'file' | 'directory';
};
type ScenarioState = {
  scenarioName: ScenarioName;
  workspacePath: string;
  sessions: Session[];
  sessionStatuses: Record<string, SessionStatus>;
  messagesBySessionId: Record<string, MessageEntry[]>;
  stalePromptMessageSnapshotBySessionId: Record<string, MessageEntry[]>;
  providers: Provider[];
  providerDefaults: Record<string, string>;
  agents: Agent[];
  questions: QuestionRequest[];
  pendingPermissions: Array<Record<string, unknown>>;
  initialPendingPermissions?: Array<Record<string, unknown>>;
  recycleBinEntries: RecycleBinEntry[];
  pinnedSessionIds: string[];
  persistedActiveSessionId: string | null;
  requests: RequestLog[];
  permissionResponses: PermissionResponse[];
  externalUrls: string[];
  planOpenRequests: string[];
  workspaceFiles: WorkspaceFile[];
  mcpStatus: Record<
    string,
    {
      status: 'connected' | 'disabled' | 'failed' | 'needs_auth' | 'needs_client_registration';
      error?: string;
    }
  >;
  lspStatus: LspStatus[];
  mcpDefaults?: McpDefaults;
  storedState: {
    sessionSelectedAgents?: Record<string, string>;
    sessionSelectedMcps?: Record<string, string[]>;
    sessionPermissionModes?: Record<string, 'default' | 'auto' | 'full'>;
    lastSeenSessions?: Record<string, number>;
    lastOpenedView?:
      | { type: 'new-session'; timestamp: number }
      | { type: 'sessions-list'; timestamp: number }
      | { type: 'session'; sessionId: string; timestamp: number };
    ralphRuns?: Record<string, unknown>;
  };
  postReadyMessages: unknown[];
  messageCursorTargets: Map<string, { sessionId: string; end: number }>;
  messageCursorTokensByBoundary: Map<string, string>;
  nextMessageCursorSequence: number;
  latestMessageRequestCounts: Record<string, number>;
  readyStatus?: ServerStatus;
  nextSequence: number;
  healthFailuresRemaining: number;
  showFileDiffs?: boolean;
  followups?: {
    cached: FollowupSuggestionSet;
    cacheDelayMs: number;
    generated?: FollowupSuggestionSet;
    generationDelayMs?: number;
  };
};

export type HarnessComposerState = {
  initialized: boolean;
  messagesLoading: boolean;
  workspaceCatalogReloadPending: boolean;
  pendingWorkspaceSelectionPath: string | null;
  activeSessionId: string | null;
  inputText: string;
};

type HarnessWindow = Window & {
  varroBackgroundProcessFixture?: {
    sessionID: string;
    processes: BackgroundProcess[];
    output: Record<string, string>;
  };
  __initialTheme?: string;
  __initialWebviewState?: InitialWebviewState;
  /** Spec-provided initial webview state, such as settings and queued messages. */
  varroInitialStateOverrides?: Partial<InitialWebviewState>;
  __sendToExtension?: (message: WebviewMessage) => void | Promise<void>;
  /** Exposed by specs that run the real extension host, which then answers every message. */
  varroExtensionHost?: (message: WebviewMessage) => void | Promise<void>;
  varroPlaybackCapture?: {
    session: Session;
    /** Open workspace folder, when the session runs elsewhere, such as in a worktree. */
    workspacePath?: string;
    initialMessages: MessageEntry[];
    pendingPermissions?: ScenarioState['pendingPermissions'];
    followups?: ScenarioState['followups'];
    goal?: SessionGoal | null;
    status?: SessionStatus;
    /** Child sessions, such as running subagents, with their statuses and optional history. */
    childSessions?: { session: Session; status: SessionStatus; messages?: MessageEntry[] }[];
  };
  __varroE2E?: {
    starterWatchId?: number;
    requests: RequestLog[];
    permissionResponses: PermissionResponse[];
    externalUrls: string[];
    planOpenRequests: string[];
    dispatchedMessages?: DispatchedMessage[];
    terminalCommands?: TerminalCommand[];
    settingsQueries?: string[];
    serverRestartCount?: number;
    filePickCount?: number;
    openTargets?: OpenTarget[];
    exportSessionIds?: string[];
    updateMessageInfo?: (info: Message) => void;
    updateMessagePart?: (part: Part) => void;
    updateSessionStatus?: (sessionId: string, status: SessionStatus) => void;
    updateSessionLocation?: (sessionId: string, directory: string) => void;
    updateMcpStatus?: (name: string, status: ScenarioState['mcpStatus'][string]) => void;
    releaseHistoryRequests?: () => void;
    releaseStartup?: () => void;
    releaseNextHistoryRequest?: () => boolean;
    pendingHistoryRequestCount?: () => number;
    /** While set, transcript reads wait for it. A rejection loses the reply. */
    transcriptReplyGate?: Promise<void>;
    getSessionMessages?: (sessionId: string) => MessageEntry[];
    getPendingPermissions?: () => Array<Record<string, unknown>>;
    getStartupState?: () => { initialized: boolean; loading: boolean };
    getComposerState?: () => HarnessComposerState;
    replayServerEvent?: (event: unknown, projectedMessage?: MessageEntry) => void;
  };
};

/** Rejects the first read of the saved history mode. */
let historyScopeFailures = new URLSearchParams(window.location.search).has('historyScopeFails')
  ? 1
  : 0;
/**
 * With `projectLookupFails`, startup reads fail until the view asks for folder chats only. The
 * `harness:restore-project-lookup` event then recovers in the background, as the host does, and
 * `harness:allow-project-lookup` lets the next history mode read succeed.
 */
let projectLookupWorks = false;
let projectLookup: 'failing' | 'folder-only' | 'working' = new URLSearchParams(
  window.location.search
).has('projectLookupFails')
  ? 'failing'
  : 'working';
/** Scope of the `worktreeGroups` fixture, which starts by listing every worktree. */
let worktreeHistoryScope = 'project';
const NO_PROJECT = new URLSearchParams(window.location.search).get('noProject') === '1';
// Milliseconds before a deferred part's details load. Enables the extension's history projection.
const DEFER_PARTS_MS = new URLSearchParams(window.location.search).get('deferParts');
const WORKSPACE_PATH = NO_PROJECT ? '/varro/scratch' : '/workspace/varro';
/** Second folder of the `severalFolders` fixture. */
const API_WORKSPACE_PATH = '/workspace/api';
const TMP_WORKSPACE_PATH = '/workspace/varro/tmp/e2e-workspace';
const BASE_TIME = Date.now();
const loggedOutMcpNames = new Set<string>();
const deletedSkillIds = new Set<string>();
const THEME = getThemeKind();
const deferredHistoryRequestResolves: Array<() => void> = [];
const PERSISTED_MESSAGE_STATE_KEY = 'varro.e2ePersistedMessageState';

function getThemeKind(): WebviewThemeKind {
  const value = new URLSearchParams(window.location.search).get('theme');
  if (value === 'light' || value === 'high-contrast' || value === 'high-contrast-light') {
    return value;
  }
  return 'dark';
}
const DEFAULT_PROVIDER_ID = 'copilot';
const DEFAULT_MODEL_ID = 'gpt-5-mini';
const DEFAULT_PERMISSION_RULES = [
  { permission: 'read', pattern: '*', action: 'allow' },
  { permission: 'glob', pattern: '*', action: 'allow' },
  { permission: 'grep', pattern: '*', action: 'allow' },
  { permission: 'bash', pattern: '*', action: 'ask' },
  { permission: 'shell', pattern: '*', action: 'ask' },
  { permission: 'edit', pattern: '*', action: 'ask' },
] as const satisfies Session['permission'];
const TMP_WORKSPACE_FILES: WorkspaceFile[] = [
  {
    path: `${TMP_WORKSPACE_PATH}/src/components/StickyHeader.tsx`,
    relativePath: 'src/components/StickyHeader.tsx',
    type: 'file',
  },
  {
    path: `${TMP_WORKSPACE_PATH}/src/components/PlanActions.tsx`,
    relativePath: 'src/components/PlanActions.tsx',
    type: 'file',
  },
  {
    path: `${TMP_WORKSPACE_PATH}/src/lib/session-filter.ts`,
    relativePath: 'src/lib/session-filter.ts',
    type: 'file',
  },
  {
    path: `${TMP_WORKSPACE_PATH}/tests/e2e/queue.spec.ts`,
    relativePath: 'tests/e2e/queue.spec.ts',
    type: 'file',
  },
  {
    path: `${TMP_WORKSPACE_PATH}/README.md`,
    relativePath: 'README.md',
    type: 'file',
  },
];

const providers: Provider[] = [
  {
    id: DEFAULT_PROVIDER_ID,
    name: 'GitHub Copilot',
    source: 'api',
    models: {
      [DEFAULT_MODEL_ID]: {
        id: DEFAULT_MODEL_ID,
        name: 'GPT-5 mini',
        capabilities: {
          reasoning: true,
          vision: false,
          toolcall: true,
        },
        cost: {
          input: 0,
          output: 0,
        },
        limit: {
          context: 128000,
          output: 8192,
        },
        variants: {
          low: {
            reasoningEffort: 'low',
          },
          balanced: {
            reasoningEffort: 'medium',
          },
          high: {
            reasoningEffort: 'high',
          },
        },
      },
    },
  },
  {
    id: 'z-ai',
    name: 'Z.ai',
    source: 'api',
    models: {
      'glm-5.1': {
        id: 'glm-5.1',
        name: 'GLM 5.1',
        capabilities: {
          reasoning: true,
          vision: false,
          toolcall: true,
        },
        cost: {
          input: 0,
          output: 0,
        },
        limit: {
          context: 128000,
          output: 16384,
        },
        variants: {
          balanced: {
            reasoningEffort: 'medium',
          },
        },
      },
    },
  },
  {
    id: 'openai',
    name: 'OpenAI',
    source: 'api',
    models: {
      'gpt-4.1': {
        id: 'gpt-4.1',
        name: 'GPT-4.1',
        capabilities: {
          reasoning: true,
          vision: true,
          toolcall: true,
        },
        cost: {
          input: 0,
          output: 0,
        },
        limit: {
          context: 1000000,
          output: 32768,
        },
        variants: {
          low: { reasoningEffort: 'low' },
          balanced: { reasoningEffort: 'medium' },
          high: { reasoningEffort: 'high' },
        },
      },
      'gpt-4.1-mini': {
        id: 'gpt-4.1-mini',
        name: 'GPT-4.1 mini',
        capabilities: {
          reasoning: true,
          vision: true,
          toolcall: true,
        },
        cost: {
          input: 0,
          output: 0,
        },
        limit: {
          context: 128000,
          output: 16384,
        },
        variants: {
          balanced: { reasoningEffort: 'medium' },
        },
      },
    },
  },
  {
    id: 'opencode',
    name: 'OpenCode Go',
    source: 'api',
    models: {
      'go-plan': {
        id: 'go-plan',
        name: 'Go Plan',
        capabilities: {
          reasoning: true,
          vision: false,
          toolcall: true,
        },
        cost: {
          input: 0,
          output: 0,
        },
        limit: {
          context: 256000,
          output: 16384,
        },
        variants: {
          balanced: { reasoningEffort: 'medium' },
          high: { reasoningEffort: 'high' },
        },
      },
      'go-build': {
        id: 'go-build',
        name: 'Go Build',
        capabilities: {
          reasoning: true,
          vision: false,
          toolcall: true,
        },
        cost: {
          input: 0,
          output: 0,
        },
        limit: {
          context: 256000,
          output: 16384,
        },
        variants: {
          balanced: { reasoningEffort: 'medium' },
        },
      },
    },
  },
];

const agents: Agent[] = [
  {
    name: 'build',
    description: 'Write and update code',
    mode: 'primary',
    builtIn: true,
    permission: {
      edit: 'ask',
      bash: {},
      webfetch: 'ask',
    },
    tools: {
      bash: true,
      read: true,
      grep: true,
    },
  },
  {
    name: 'plan',
    description: 'Draft implementation plans',
    mode: 'primary',
    builtIn: true,
    permission: {
      edit: 'ask',
      bash: {},
      webfetch: 'ask',
    },
    tools: {
      read: true,
    },
  },
];

// `?agents=many` mirrors a config with nested agent folders and enough agents to search.
// Configured models cover a provider icon, the generic fallback, and a missing model.
const manyAgentFixtures: Array<
  [name: string, description: string, model?: NonNullable<Agent['model']>]
> = [
  ['researcher', 'Investigates unfamiliar code before changes'],
  [
    'review/code-reviewer',
    'Reviews diffs for correctness, style, missing tests, and risky changes before merge',
    { providerID: DEFAULT_PROVIDER_ID, modelID: DEFAULT_MODEL_ID },
  ],
  [
    'review/security-auditor',
    'Audits changes for security issues',
    { providerID: 'openai', modelID: 'gpt-4.1', variant: 'high' },
  ],
  ['review/performance', 'Profiles hot paths and flags regressions'],
  [
    'team/frontend',
    'Builds UI components and styles',
    { providerID: 'opencode', modelID: 'go-build' },
  ],
  ['team/backend', 'Implements services and data access'],
  ['team/devops', 'Maintains CI pipelines and deployments'],
  ['writers/docs-editor', 'Edits documentation for clarity'],
  ['writers/release-notes', 'Drafts release notes from merged changes'],
  [
    'experiments/prototyper',
    'Spikes quick throwaway prototypes',
    { providerID: 'anthropic', modelID: 'claude-retired' },
  ],
  ['experiments/refactor-bot', 'Applies mechanical refactors across files'],
  ['experiments/test-writer', 'Writes missing unit tests'],
  ['experiments/migration-helper', 'Plans dependency and API migrations'],
];

// `?agents=many` lists every fixture; `?agents=<count>` keeps the first agents, defaults first.
function getHarnessAgents(): Agent[] {
  const requested = new URLSearchParams(window.location.search).get('agents');
  if (requested !== 'many' && !/^\d+$/.test(requested ?? '')) return structuredClone(agents);
  const all = getManyHarnessAgents();
  return requested === 'many' ? all : all.slice(0, Number(requested));
}

function getManyHarnessAgents(): Agent[] {
  return [
    ...structuredClone(agents),
    ...manyAgentFixtures.map(([name, description, model]): Agent => {
      const agent: Agent = {
        name,
        description,
        mode: 'all',
        builtIn: false,
        permission: { edit: 'ask', bash: {}, webfetch: 'ask' },
        tools: { read: true },
      };
      if (model) agent.model = { ...model };
      return agent;
    }),
  ];
}

function nextTimestamp(state: ScenarioState) {
  state.nextSequence += 1;
  return BASE_TIME + state.nextSequence * 1000;
}

function makeSession(id: string, title: string, updatedAt: number): Session {
  return {
    id,
    projectID: 'project-varro',
    directory: WORKSPACE_PATH,
    title,
    version: '1',
    time: {
      created: updatedAt - 30_000,
      updated: updatedAt,
    },
  };
}

function makeSessionWithPermission(
  id: string,
  title: string,
  updatedAt: number,
  permission: Session['permission']
): Session {
  return {
    ...makeSession(id, title, updatedAt),
    permission: permission ? [...permission] : undefined,
  };
}

/** Lists `session` as the only session and opens it with `messages`. */
function openOnlySession(
  state: ScenarioState,
  session: Session,
  messages: MessageEntry[],
  status: SessionStatus = { type: 'idle' }
) {
  state.sessions = [session];
  state.sessionStatuses[session.id] = status;
  state.messagesBySessionId[session.id] = messages;
  state.persistedActiveSessionId = session.id;
}

function makeUserMessage(
  sessionId: string,
  id: string,
  textParts: string[],
  createdAt: number
): MessageEntry {
  return {
    info: {
      id,
      sessionID: sessionId,
      role: 'user',
      time: { created: createdAt },
      agent: 'build',
      model: { providerID: DEFAULT_PROVIDER_ID, modelID: DEFAULT_MODEL_ID },
    },
    parts: textParts.map((text, index) => ({
      id: `${id}-part-${index + 1}`,
      sessionID: sessionId,
      messageID: id,
      type: 'text',
      text,
    })),
  };
}

function makeAssistantMessage(
  sessionId: string,
  id: string,
  parentId: string,
  text: string,
  createdAt: number
): MessageEntry<AssistantMessage> {
  return {
    info: {
      id,
      sessionID: sessionId,
      role: 'assistant',
      time: { created: createdAt, completed: createdAt + 1 },
      parentID: parentId,
      modelID: DEFAULT_MODEL_ID,
      providerID: DEFAULT_PROVIDER_ID,
      mode: 'primary',
      agent: 'build',
      path: { cwd: WORKSPACE_PATH, root: WORKSPACE_PATH },
      summary: false,
      cost: 0,
      tokens: {
        input: 32,
        output: 64,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      finish: 'stop',
    },
    parts: [
      {
        id: `${id}-part-1`,
        sessionID: sessionId,
        messageID: id,
        type: 'text',
        text,
      },
    ],
  };
}

function markAssistantInProgress(message: MessageEntry<AssistantMessage>) {
  delete message.info.time.completed;
  delete message.info.finish;
}

function makeReasoningPart(
  sessionId: string,
  messageId: string,
  id: string,
  text: string,
  startedAt: number,
  endedAt?: number
): Extract<Part, { type: 'reasoning' }> {
  const time: ReasoningPartTime = { start: startedAt };
  if (endedAt) time.end = endedAt;
  return {
    id,
    sessionID: sessionId,
    messageID: messageId,
    type: 'reasoning',
    text,
    time,
  };
}

function makeTextPart(
  sessionId: string,
  messageId: string,
  id: string,
  text: string
): Extract<Part, { type: 'text' }> {
  return {
    id,
    sessionID: sessionId,
    messageID: messageId,
    type: 'text',
    text,
  };
}

function makePlanAssistantMessage(
  sessionId: string,
  id: string,
  parentId: string,
  createdAt: number,
  text: string
): MessageEntry<AssistantMessage> {
  const message = makeAssistantMessage(sessionId, id, parentId, text, createdAt);
  message.info.agent = 'plan';
  message.info.providerID = 'z-ai';
  message.info.modelID = 'glm-5.1';
  message.info.variant = 'balanced';
  message.parts = [
    makeReasoningPart(
      sessionId,
      id,
      `${id}-reasoning-1`,
      'Planning the implementation steps before writing the final plan.',
      createdAt,
      createdAt + 1
    ),
    makeTextPart(sessionId, id, `${id}-text-1`, text),
  ];
  message.info.tokens = {
    input: 188,
    output: 472,
    reasoning: 96,
    cache: { read: 0, write: 0 },
  };
  return message;
}

function makeTodoToolPart(
  sessionId: string,
  messageId: string,
  id: string,
  todos: NormalizedTodo[]
): Extract<Part, { type: 'tool' }> {
  return {
    id,
    sessionID: sessionId,
    messageID: messageId,
    type: 'tool',
    callID: `${id}-call`,
    tool: 'todowrite',
    state: {
      status: 'completed',
      input: { todos },
      output: JSON.stringify(todos),
      title: 'Track implementation tasks',
      metadata: {},
      time: { start: BASE_TIME, end: BASE_TIME + 1 },
    },
  };
}

function makeApplyPatchToolPart(
  sessionId: string,
  messageId: string,
  id: string,
  patchText: string
): Extract<Part, { type: 'tool' }> {
  return {
    id,
    sessionID: sessionId,
    messageID: messageId,
    type: 'tool',
    callID: `${id}-call`,
    tool: 'apply_patch',
    state: {
      status: 'running',
      input: { patchText },
      title: 'apply_patch',
      metadata: {},
      time: { start: BASE_TIME },
    },
  };
}

function makeCompletedAssistantMessageWithParts(
  sessionId: string,
  id: string,
  parentId: string,
  createdAt: number,
  text: string,
  extraParts: Part[] = []
): MessageEntry<AssistantMessage> {
  const message = makeAssistantMessage(sessionId, id, parentId, text, createdAt);
  message.parts = [makeTextPart(sessionId, id, `${id}-text-1`, text), ...extraParts];
  return message;
}

function getWorkspaceFilesForScenario(name: ScenarioName): WorkspaceFile[] {
  return name === 'file-search' ? structuredClone(TMP_WORKSPACE_FILES) : [];
}

function addDenseSearchModels(state: ScenarioState) {
  const openai = state.providers.find((provider) => provider.id === 'openai');
  if (openai) {
    openai.models['gpt-4o'] = {
      id: 'gpt-4o',
      name: 'GPT-4o',
      capabilities: { reasoning: true, vision: true, toolcall: true },
      cost: { input: 0, output: 0 },
      limit: { context: 128000, output: 16384 },
      variants: { balanced: { reasoningEffort: 'medium' } },
    };
    openai.models['gpt-4o-mini'] = {
      id: 'gpt-4o-mini',
      name: 'GPT-4o mini',
      capabilities: { reasoning: true, vision: true, toolcall: true },
      cost: { input: 0, output: 0 },
      limit: { context: 128000, output: 16384 },
      variants: { balanced: { reasoningEffort: 'medium' } },
    };
  }

  const opencode = state.providers.find((provider) => provider.id === 'opencode');
  if (opencode) {
    opencode.models['go-fast'] = {
      id: 'go-fast',
      name: 'Go Fast',
      capabilities: { reasoning: true, vision: false, toolcall: true },
      cost: { input: 0, output: 0 },
      limit: { context: 256000, output: 16384 },
      variants: { balanced: { reasoningEffort: 'medium' } },
    };
    opencode.models['go-review'] = {
      id: 'go-review',
      name: 'Go Review',
      capabilities: { reasoning: true, vision: false, toolcall: true },
      cost: { input: 0, output: 0 },
      limit: { context: 256000, output: 16384 },
      variants: { balanced: { reasoningEffort: 'medium' } },
    };
  }

  const zAi = state.providers.find((provider) => provider.id === 'z-ai');
  if (zAi) {
    zAi.models['glm-5.1-fast'] = {
      id: 'glm-5.1-fast',
      name: 'GLM 5.1 Fast',
      capabilities: { reasoning: true, vision: false, toolcall: true },
      cost: { input: 0, output: 0 },
      limit: { context: 128000, output: 16384 },
      variants: { balanced: { reasoningEffort: 'medium' } },
    };
  }
}

function createDenseMcpStatus() {
  return {
    chrome: { status: 'connected' as const },
    figma: { status: 'needs_auth' as const, error: 'Login required' },
    github: { status: 'failed' as const, error: 'CLI not authenticated' },
    playwright: { status: 'disabled' as const },
    linear: { status: 'connected' as const },
    notion: { status: 'disabled' as const },
    slack: { status: 'connected' as const },
    jira: { status: 'needs_client_registration' as const, error: 'Register client first' },
    sentry: { status: 'failed' as const, error: 'Token expired' },
  };
}

const MANY_MCP_NAMES = [
  'airtable',
  'asana',
  'atlassian',
  'aws-docs',
  'azure-devops',
  'browser-bridge',
  'chrome',
  'cloudflare',
  'context7',
  'control',
  'datadog',
  'docker',
  'figma',
  'filesystem',
  'gcp',
  'github',
  'gitlab',
  'google-drive',
  'grafana',
  'hubspot',
  'jira',
  'kubernetes',
  'lightpanda',
  'linear',
  'memory',
  'mongodb',
  'notion',
  'pagerduty',
  'playwright',
  'postgres',
  'powerbi',
  'sentry',
  'slack',
  'snowflake',
  'stripe',
  'supabase',
  'terraform',
  'vercel',
  'zendesk',
];

function createManyMcpStatus() {
  const special = new Map<string, ScenarioState['mcpStatus'][string]>([
    ['figma', { status: 'needs_auth', error: 'Login required' }],
    ['github', { status: 'failed', error: 'CLI not authenticated' }],
    ['jira', { status: 'needs_client_registration', error: 'Register client first' }],
    ['sentry', { status: 'failed', error: 'Token expired' }],
  ]);
  const statuses: ScenarioState['mcpStatus'] = {};
  for (const [index, name] of MANY_MCP_NAMES.entries()) {
    statuses[name] = special.get(name) ?? {
      status: index % 3 === 0 ? 'connected' : 'disabled',
    };
  }
  return statuses;
}

const MANY_SKILLS = [
  ['api-design', 'Design REST and GraphQL APIs with consistent naming, versioning, and errors.'],
  ['architecture-review', 'Review module boundaries, dependencies, and layering in a codebase.'],
  ['browser-bridge:browser-bridge', 'Inspect and control Chrome tabs through Browser Bridge.'],
  ['changelog', 'Write release notes and changelog entries from merged pull requests.'],
  ['code-review', 'Review a diff for correctness, security, and readability before merging.'],
  ['commit-message', 'Write conventional commit messages that explain the change and why.'],
  ['control', 'Inspect remote machines, check availability, and run tasks across the pool.'],
  ['data-analysis', 'Explore CSV and Parquet data, compute statistics, and chart the results.'],
  ['database-migrations', 'Plan reversible schema migrations and backfills for production data.'],
  ['deep-research', 'Research a topic across many sources and synthesize a narrative report.'],
  ['dependency-upgrade', 'Upgrade packages safely, read changelogs, and fix breaking changes.'],
  ['docker', 'Write small, cacheable Dockerfiles and compose files for local development.'],
  ['docs', 'Create and edit shareable documents, reports, proposals, and guides.'],
  ['docx', 'Create, read, and edit Word documents, including tracked changes.'],
  ['e2e-testing', 'Write stable Playwright end-to-end tests with clear fixtures.'],
  ['frontend-design', 'Build accessible, responsive UI that follows the design system.'],
  ['git-history', 'Investigate when and why code changed using blame, log, and bisect.'],
  ['i18n', 'Extract strings, add locales, and check pluralization and formatting.'],
  ['incident-response', 'Triage production incidents, gather evidence, and draft a postmortem.'],
  ['kubernetes', 'Debug pods, deployments, and services with kubectl and manifests.'],
  ['logging', 'Add structured logs with useful context and without leaking secrets.'],
  ['observability', 'Instrument metrics and traces and build actionable dashboards.'],
  ['onboarding', 'Explain a codebase to a new contributor with a guided tour.'],
  ['pdf', 'Read, merge, split, fill, and generate PDF files.'],
  ['performance', 'Profile hot paths, measure before and after, and remove waste.'],
  ['pptx', 'Create and edit PowerPoint presentations and speaker notes.'],
  ['refactoring', 'Restructure code in small, behavior-preserving steps with tests.'],
  ['regex', 'Write and explain regular expressions with test cases.'],
  ['security-audit', 'Find injection, authorization, and secret-handling issues in code.'],
  ['sql', 'Write and optimize SQL queries and explain query plans.'],
  ['terraform', 'Write and review Terraform modules and plan changes safely.'],
  ['typescript-types', 'Model domain types precisely and remove unsafe casts.'],
  ['unslop', 'Cut AI tells from any writing.'],
  ['xlsx', 'Create, clean, and analyze spreadsheets and CSV files.'],
] as const;

const MANY_SKILLS_DISABLED = ['docx', 'i18n', 'pptx', 'regex', 'terraform', 'xlsx'];

function persistRecentSessionView(
  state: ScenarioState,
  sessionId = state.persistedActiveSessionId
) {
  if (!sessionId) return;
  state.storedState.lastOpenedView = {
    type: 'session',
    sessionId,
    timestamp: Date.now(),
  };
}

function persistRecentSessionsListView(state: ScenarioState) {
  state.storedState.lastOpenedView = {
    type: 'sessions-list',
    timestamp: Date.now(),
  };
}

function createScenarioState(name: ScenarioName): ScenarioState {
  const state: ScenarioState = {
    scenarioName: name,
    workspacePath: name === 'file-search' ? TMP_WORKSPACE_PATH : WORKSPACE_PATH,
    sessions: [],
    sessionStatuses: {},
    messagesBySessionId: {},
    stalePromptMessageSnapshotBySessionId: {},
    providers: structuredClone(providers),
    providerDefaults: { [DEFAULT_PROVIDER_ID]: DEFAULT_MODEL_ID },
    agents: getHarnessAgents(),
    questions: [],
    pendingPermissions: [],
    recycleBinEntries: [],
    pinnedSessionIds: [],
    persistedActiveSessionId: null,
    requests: [],
    permissionResponses: [],
    externalUrls: [],
    planOpenRequests: [],
    workspaceFiles: getWorkspaceFilesForScenario(name),
    mcpStatus: {},
    lspStatus: [],
    storedState: {},
    postReadyMessages: [],
    messageCursorTargets: new Map(),
    messageCursorTokensByBoundary: new Map(),
    nextMessageCursorSequence: 0,
    latestMessageRequestCounts: {},
    // Fixtures use the V1 API unless a scenario explicitly selects V2.
    readyStatus: {
      state: 'running',
      url: 'mock://opencode',
      apiVersion: 1,
      eventStream: 'healthy',
    },
    nextSequence: 0,
    healthFailuresRemaining: 0,
  };

  const catalogSize = Number(new URLSearchParams(window.location.search).get('catalogSize'));
  if (name === 'blank' && (catalogSize === 32 || catalogSize === 120)) {
    const provider = state.providers.find((entry) => entry.id === 'openai')!;
    const template = provider.models['gpt-4.1']!;
    provider.models = Object.fromEntries(
      Array.from({ length: catalogSize }, (_, index) => {
        const id = `catalog-${index}`;
        const modelName =
          index === 0
            ? 'A model with a very long display name that should truncate'
            : `Model ${index}`;
        return [id, { ...template, id, name: modelName }];
      })
    );
  }

  if (name === 'session-playback') {
    const capture = (window as HarnessWindow).varroPlaybackCapture;
    if (!capture?.session?.id) throw new Error('Session playback capture was not injected');
    state.workspacePath = capture.workspacePath ?? capture.session.directory;
    state.sessions = [structuredClone(capture.session)];
    state.messagesBySessionId[capture.session.id] = structuredClone(capture.initialMessages);
    state.pendingPermissions = structuredClone(capture.pendingPermissions ?? []);
    state.sessionStatuses[capture.session.id] = capture.status ?? { type: 'idle' };
    for (const child of capture.childSessions ?? []) {
      state.sessions.push(structuredClone(child.session));
      state.messagesBySessionId[child.session.id] = structuredClone(child.messages ?? []);
      state.sessionStatuses[child.session.id] = child.status;
    }
    state.persistedActiveSessionId = capture.session.id;
    if (capture.followups) {
      state.followups = capture.followups;
    }
    if (capture.followups || capture.goal !== undefined) {
      state.readyStatus = { state: 'running', url: 'mock://opencode', apiVersion: 2 };
    }
    state.nextSequence = 300;
    return state;
  }

  if (name === 'restored-session') {
    const session = makeSession('session-restored', 'Restored Session', BASE_TIME - 2_000);
    const user = makeUserMessage(
      session.id,
      'message-restored-user',
      ['Review the refactor status'],
      BASE_TIME - 8_000
    );
    const assistant = makeAssistantMessage(
      session.id,
      'message-restored-assistant',
      user.info.id,
      'Refactor status looks good. The latest cleanup is ready for review.',
      BASE_TIME - 6_000
    );
    openOnlySession(state, session, [user, assistant]);
    state.nextSequence = 10;
    return state;
  }

  if (name === 'maintenance-reconnect') {
    const session = makeSession(
      'session-maintenance-reconnect',
      'Maintenance reconnect',
      BASE_TIME - 2_000
    );
    const user = makeUserMessage(
      session.id,
      'message-maintenance-user',
      ['Keep the refactor context loaded through maintenance.'],
      BASE_TIME - 8_000
    );
    const assistant = makeAssistantMessage(
      session.id,
      'message-maintenance-assistant',
      user.info.id,
      'The previous response should stay visible while the stream reconnects.',
      BASE_TIME - 6_000
    );
    openOnlySession(state, session, [user, assistant]);
    state.postReadyMessages.push(
      {
        __dispatchDelayMs: 200,
        __message: {
          type: 'server/status',
          payload: { state: 'running', url: 'mock://opencode', eventStream: 'degraded' },
        },
      },
      {
        __dispatchDelayMs: 2_000,
        __message: {
          type: 'server/status',
          payload: { state: 'running', url: 'mock://opencode', eventStream: 'healthy' },
        },
      }
    );
    state.nextSequence = 15;
    return state;
  }

  if (name === 'dispose-during-start') {
    const session = makeSession(
      'session-dispose-during-start',
      'Startup handoff',
      BASE_TIME - 2_000
    );
    const user = makeUserMessage(
      session.id,
      'message-dispose-start-user',
      ['Resume this chat once startup finishes.'],
      BASE_TIME - 8_000
    );
    const assistant = makeAssistantMessage(
      session.id,
      'message-dispose-start-assistant',
      user.info.id,
      'Startup completed without losing the restored session.',
      BASE_TIME - 6_000
    );
    openOnlySession(state, session, [user, assistant]);
    state.readyStatus = { state: 'starting' };
    state.postReadyMessages.push({
      __dispatchDelayMs: 800,
      __message: {
        type: 'server/status',
        payload: { state: 'running', url: 'mock://opencode', eventStream: 'healthy' },
      },
    });
    state.nextSequence = 18;
    return state;
  }

  if (name === 'startup-race') {
    const session = makeSession('session-startup-race', 'Startup race recovery', BASE_TIME - 2_000);
    const user = makeUserMessage(
      session.id,
      'message-startup-race-user',
      ['Keep the restored session when the first startup attempt fails.'],
      BASE_TIME - 8_000
    );
    const assistant = makeAssistantMessage(
      session.id,
      'message-startup-race-assistant',
      user.info.id,
      'The second startup attempt connected and restored the session state.',
      BASE_TIME - 6_000
    );
    openOnlySession(state, session, [user, assistant]);
    state.readyStatus = { state: 'starting' };
    state.healthFailuresRemaining = 1;
    state.postReadyMessages.push(
      {
        __dispatchDelayMs: 200,
        __message: {
          type: 'server/status',
          payload: { state: 'running', url: 'mock://opencode', eventStream: 'healthy' },
        },
      },
      {
        __dispatchDelayMs: 1_000,
        __message: {
          type: 'server/status',
          payload: { state: 'running', url: 'mock://opencode', eventStream: 'healthy' },
        },
      }
    );
    state.nextSequence = 21;
    return state;
  }

  if (name === 'pending-permission') {
    const session = makeSession('session-permission', 'Permission Request', BASE_TIME - 1_000);
    openOnlySession(state, session, []);
    state.pendingPermissions = [
      {
        id: 'permission-run-tests',
        permission: 'bash',
        sessionID: session.id,
        messageID: 'message-pending',
        title: 'Allow running npm test?',
        metadata: {
          command: 'npm test',
        },
        patterns: ['npm test'],
        time: { created: BASE_TIME - 500 },
      },
    ];
    state.nextSequence = 20;
    return state;
  }

  if (name === 'permission-tool-collapse') {
    const session = makeSession(
      'session-permission-tool-collapse',
      'Permission tool collapse',
      BASE_TIME - 1_000
    );
    const history: MessageEntry[] = [];
    for (let index = 0; index < 26; index += 1) {
      const user = makeUserMessage(
        session.id,
        `message-permission-collapse-history-user-${index}`,
        [`Historical permission request ${index + 1}.`],
        BASE_TIME - 120_000 + index * 2_000
      );
      const assistant = makeAssistantMessage(
        session.id,
        `message-permission-collapse-history-assistant-${index}`,
        user.info.id,
        `Historical permission response ${index + 1}.`,
        BASE_TIME - 119_000 + index * 2_000
      );
      history.push(user, assistant);
    }
    const user = makeUserMessage(
      session.id,
      'message-permission-collapse-user',
      ['Run every verification command.'],
      BASE_TIME - 6_000
    );
    const assistant = makeAssistantMessage(
      session.id,
      'message-permission-collapse-assistant',
      user.info.id,
      'The verification commands are waiting for approval.',
      BASE_TIME - 5_000
    );
    assistant.parts = Array.from({ length: 8 }, (_, index): Part => ({
      id: `tool-permission-collapse-${index}`,
      sessionID: session.id,
      messageID: assistant.info.id,
      type: 'tool',
      callID: `permission-collapse-call-${index}`,
      tool: 'bash',
      state: {
        status: 'running',
        input: { command: 'npm test' },
        title: `Verification command ${index + 1}`,
        metadata: {},
        time: { start: BASE_TIME - 4_000 + index },
      },
    }));
    openOnlySession(state, session, [...history, user, assistant], { type: 'busy' });
    state.pendingPermissions = assistant.parts.map((part, index) => ({
      id: `permission-collapse-${index}`,
      permission: 'bash',
      sessionID: session.id,
      title: 'Allow running npm test?',
      metadata: { command: 'npm test' },
      tool: { messageID: assistant.info.id, callID: 'callID' in part ? part.callID : '' },
      patterns: ['npm test'],
      time: { created: BASE_TIME - 3_900 + index },
    }));
    state.nextSequence = 20;
    return state;
  }

  if (name === 'returning-linked-permission') {
    const session = makeSession(
      'session-returning-linked-permission',
      'Returning linked permission',
      BASE_TIME - 1_000
    );
    const user = makeUserMessage(
      session.id,
      'message-returning-permission-user',
      ['Remove the temporary sandbox after checking the implementation.'],
      BASE_TIME - 6_000
    );
    const assistant = makeAssistantMessage(
      session.id,
      'message-returning-permission-assistant',
      user.info.id,
      'The implementation is ready. I need approval to clean up the sandbox.',
      BASE_TIME - 5_000
    );
    assistant.parts = [
      {
        id: 'tool-returning-activity-1',
        sessionID: session.id,
        messageID: assistant.info.id,
        type: 'tool',
        callID: 'returning-activity-call-1',
        tool: 'grep',
        state: {
          status: 'running',
          input: { pattern: 'permission' },
          title: 'Search permission flow',
          metadata: {},
          time: { start: BASE_TIME - 4_500 },
        },
      },
      {
        id: 'tool-returning-permission-1',
        sessionID: session.id,
        messageID: assistant.info.id,
        type: 'tool',
        callID: 'returning-permission-call-1',
        tool: 'bash',
        state: {
          status: 'running',
          input: { command: 'rm -rf /tmp/varro-sandbox' },
          title: 'Remove temporary sandbox',
          metadata: {},
          time: { start: BASE_TIME - 4_000 },
        },
      },
    ];
    state.sessions = [session];
    state.sessionStatuses[session.id] = { type: 'busy' };
    const history: MessageEntry[] = [];
    for (let index = 0; index < 26; index += 1) {
      const historicalUser = makeUserMessage(
        session.id,
        `message-returning-history-user-${index}`,
        [`Historical permission verification request ${index + 1}.`],
        BASE_TIME - 100_000 + index * 2_000
      );
      const historicalAssistant = makeAssistantMessage(
        session.id,
        `message-returning-history-assistant-${index}`,
        historicalUser.info.id,
        `Historical verification response ${index + 1}.`,
        BASE_TIME - 99_000 + index * 2_000
      );
      history.push(historicalUser, historicalAssistant);
    }
    state.messagesBySessionId[session.id] = [...history, user, assistant];
    state.persistedActiveSessionId = session.id;
    state.pendingPermissions = [
      {
        id: 'permission-returning-1',
        permission: 'external_directory',
        sessionID: session.id,
        title: 'Allow access to the temporary sandbox?',
        metadata: { path: '/tmp/varro-sandbox' },
        tool: { messageID: assistant.info.id, callID: 'returning-permission-call-1' },
        time: { created: BASE_TIME - 3_900 },
      },
    ];
    state.nextSequence = 20;
    return state;
  }

  if (name === 'hidden-linked-permission') {
    const session = makeSession(
      'session-hidden-linked-permission',
      'Hidden linked permission',
      BASE_TIME - 1_000
    );
    const user = makeUserMessage(
      session.id,
      'message-hidden-permission-user',
      ['Update the task plan, then ask before running npm test.'],
      BASE_TIME - 6_000
    );
    const assistant = makeAssistantMessage(
      session.id,
      'message-hidden-permission-assistant',
      user.info.id,
      'I need approval before running the command.',
      BASE_TIME - 5_000
    );
    assistant.parts = [
      {
        id: 'tool-hidden-permission-1',
        sessionID: session.id,
        messageID: assistant.info.id,
        type: 'tool',
        callID: 'hidden-permission-call-1',
        tool: 'TodoWrite',
        state: {
          status: 'running',
          input: {
            todos: [
              {
                content: 'Inspect the permission flow',
                status: 'in_progress',
                priority: 'high',
              },
            ],
          },
          title: 'Updating plan',
          metadata: {},
          time: { start: BASE_TIME - 5_000 },
        },
      },
    ];
    openOnlySession(state, session, [user, assistant]);
    state.pendingPermissions = [
      {
        id: 'permission-hidden-linked-1',
        permission: 'bash',
        sessionID: session.id,
        title: 'Allow running npm test?',
        metadata: { command: 'npm test' },
        tool: { messageID: assistant.info.id, callID: 'hidden-permission-call-1' },
        time: { created: BASE_TIME - 4_900 },
      },
    ];
    state.nextSequence = 25;
    return state;
  }

  if (name === 'missed-permission-event') {
    const session = makeSession(
      'session-missed-permission-event',
      'Missed permission event',
      BASE_TIME - 1_000
    );
    const user = makeUserMessage(
      session.id,
      'message-missed-permission-user',
      ['Run npm test.'],
      BASE_TIME - 6_000
    );
    const assistant = makeAssistantMessage(
      session.id,
      'message-missed-permission-assistant',
      user.info.id,
      'Preparing to run the command.',
      BASE_TIME - 5_000
    );
    assistant.parts = [
      {
        id: 'tool-missed-permission-1',
        sessionID: session.id,
        messageID: assistant.info.id,
        type: 'tool',
        callID: 'missed-permission-call-1',
        tool: 'bash',
        state: {
          status: 'running',
          input: { command: 'npm test' },
          title: 'Run command',
          metadata: {},
          time: { start: BASE_TIME - 5_000 },
        },
      },
    ];
    openOnlySession(state, session, [user, assistant], { type: 'busy' });
    state.initialPendingPermissions = [];
    state.pendingPermissions = [
      {
        id: 'permission-missed-event-1',
        permission: 'bash',
        sessionID: session.id,
        title: 'Allow running npm test?',
        metadata: { command: 'npm test' },
        tool: { messageID: assistant.info.id, callID: 'missed-permission-call-1' },
        patterns: ['npm test'],
        time: { created: BASE_TIME - 4_900 },
      },
    ];
    state.postReadyMessages.push({
      type: 'server/event',
      payload: {
        type: 'session.next.shell.started',
        properties: {
          sessionID: session.id,
          callID: 'missed-permission-call-1',
          command: 'npm test',
        },
      },
    });
    state.nextSequence = 26;
    return state;
  }

  if (name === 'automatic-messages') {
    const session = makeSession(
      'session-automatic-messages',
      'Automatic action notices',
      BASE_TIME
    );
    const messages: MessageEntry[] = [];
    if (new URLSearchParams(window.location.search).get('history') === '1') {
      for (let index = 0; index < 35; index += 1) {
        const user = makeUserMessage(
          session.id,
          `history-user-${index}`,
          [`Earlier prompt ${index}`],
          BASE_TIME - 100_000 + index * 2
        );
        messages.push(
          user,
          makeAssistantMessage(
            session.id,
            `history-assistant-${index}`,
            user.info.id,
            'Earlier response with enough text to exercise transcript virtualization.',
            BASE_TIME - 99_999 + index * 2
          )
        );
      }
    }
    const mixed = makeUserMessage(session.id, 'mixed-user', ['Test message'], BASE_TIME - 10_000);
    // Shapes observed read-only in ses_f76ffb53fffeEyyn9aQWZo7Njq and ses_f534acd07ffe23EXvNejQ6ZD33.
    for (const [index, text] of [
      'Called the Read tool with the following input: {"filePath":"/repo/package.json"}',
      '<path>/repo/package.json</path>\n<type>file</type>\n<content>Private file contents</content>',
      'The user explicitly invoked the unslop skill. Use the corresponding skill tool to handle this request.',
    ].entries()) {
      mixed.parts.push({
        id: `context-${index}`,
        sessionID: session.id,
        messageID: mixed.info.id,
        type: 'text',
        text,
        synthetic: true,
      });
    }
    messages.push(mixed);
    // V2 history ses_f910ce880ffejAZPpMtMrr4Dpf has a completed compaction at seq 58,
    // immediately followed by its synthetic continuation at seq 59.
    const compaction = makeUserMessage(session.id, 'automatic-compaction', [], BASE_TIME - 9_100);
    compaction.parts = [
      {
        id: 'automatic-compaction-part',
        sessionID: session.id,
        messageID: compaction.info.id,
        type: 'compaction',
        auto: true,
        status: 'completed',
      },
    ];
    messages.push(compaction);
    // Exact continuation text and metadata from msg_0ae773de1001iAMMLNtFJkKJcS.
    const automaticTexts = [
      'Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.',
      'Summarize the task tool output above and continue with your task.',
      'The plan at /repo/plan.md has been approved, you can now edit files. Execute the plan',
      'The server restarted while you were working.',
      'Instructions from: /repo/AGENTS.md\nLong project instructions',
      '<shell id="sh_test" state="completed" command="npm test">\nLong test output\n</shell>',
      'Unknown internal instructions that must not be rendered as a user prompt.',
    ];
    for (const [index, text] of automaticTexts.entries()) {
      const entry = makeUserMessage(
        session.id,
        `automatic-${index}`,
        [text],
        BASE_TIME - 9_000 + index
      );
      entry.parts = entry.parts.map((part) =>
        part.type === 'text'
          ? {
              ...part,
              synthetic: true,
              metadata: index === 0 ? { compaction_continue: true } : undefined,
            }
          : part
      );
      messages.push(entry);
      if (index === 1 || index === 5) {
        const activity = makeAssistantMessage(
          session.id,
          `automatic-tool-${index}`,
          mixed.info.id,
          '',
          BASE_TIME - 8_990 + index
        );
        if (activity.info.role === 'assistant') activity.info.finish = 'tool-calls';
        activity.parts = [
          {
            id: `automatic-tool-part-${index}`,
            sessionID: session.id,
            messageID: activity.info.id,
            type: 'tool',
            callID: `automatic-call-${index}`,
            tool: 'bash',
            state: {
              status: 'completed',
              input: { command: 'npm test' },
              output: 'Tests passed',
              title: 'npm test',
              metadata: {},
              time: { start: BASE_TIME - 8_990, end: BASE_TIME - 8_989 },
            },
          },
        ];
        messages.push(activity);
      }
    }
    messages.push(
      makeAssistantMessage(
        session.id,
        'automatic-response',
        mixed.info.id,
        'Work continued.',
        BASE_TIME - 1_000
      )
    );
    openOnlySession(state, session, messages);
    return state;
  }

  if (name === 'plan-ready') {
    const session = makeSession('session-plan-ready', 'Plan migration rollout', BASE_TIME - 1_000);
    const user = makeUserMessage(
      session.id,
      'message-plan-user',
      [
        'Use Copilot GPT-5-mini and Z.ai GLM 5.1 to draft a practical rollout plan for migrating the e2e coverage.',
      ],
      BASE_TIME - 8_000
    );
    const assistant = makePlanAssistantMessage(
      session.id,
      'message-plan-assistant',
      user.info.id,
      BASE_TIME - 5_000,
      [
        '# Migration Plan',
        '',
        '1. Audit the current Playwright harness coverage and identify missing real user journeys.',
        '2. Add a planning-mode path that ends in a durable plan artifact instead of code changes.',
        '3. Validate default-permission flows with a real bash request such as `opencode --version`.',
        '4. Exercise sticky prompt behavior with a long assistant reply and confirm the preview yields before overlap.',
      ].join('\n')
    );
    openOnlySession(state, session, [user, assistant]);
    state.nextSequence = 40;
    return state;
  }

  if (name === 'sticky-preview') {
    const session = makeSession('session-sticky-preview', 'Sticky header overlap', BASE_TIME - 500);
    const longPrompt = Array.from(
      { length: 18 },
      (_, index) => `Line ${index + 1}: keep this prompt visible while the answer scrolls.`
    ).join('\n');
    const longResponse = Array.from(
      { length: 36 },
      (_, index) =>
        `Response section ${index + 1}: verifying that the sticky preview remains readable without colliding with the next prompt.`
    ).join('\n\n');
    const followupPrompt =
      'Follow-up prompt that should hide the sticky preview before any overlap occurs.';
    const user1 = makeUserMessage(
      session.id,
      'message-sticky-user-1',
      [longPrompt],
      BASE_TIME - 20_000
    );
    const assistant1 = makeAssistantMessage(
      session.id,
      'message-sticky-assistant-1',
      user1.info.id,
      longResponse,
      BASE_TIME - 18_000
    );
    const user2 = makeUserMessage(
      session.id,
      'message-sticky-user-2',
      [followupPrompt],
      BASE_TIME - 2_000
    );
    const assistant2 = makeAssistantMessage(
      session.id,
      'message-sticky-assistant-2',
      user2.info.id,
      'Short final response to keep the second prompt near the viewport.',
      BASE_TIME - 1_000
    );
    if (new URLSearchParams(window.location.search).get('generationTiming') === '1') {
      assistant2.info.time.completed = BASE_TIME;
      const text = assistant2.parts.find((part) => part.type === 'text');
      if (text) text.time = { start: BASE_TIME - 1_000, end: BASE_TIME };
    }
    openOnlySession(state, session, [user1, assistant1, user2, assistant2]);
    addDenseSearchModels(state);
    state.nextSequence = 50;
    return state;
  }

  if (name === 'new-turn-placement') {
    const session = makeSession(
      'session-new-turn-placement',
      'New turn placement',
      BASE_TIME - 500
    );
    const user = makeUserMessage(
      session.id,
      'message-new-turn-placement-user',
      ['Verify the current implementation and summarize the result.'],
      BASE_TIME - 8_000
    );
    const assistant = makeAssistantMessage(
      session.id,
      'message-new-turn-placement-assistant',
      user.info.id,
      Array.from(
        { length: 28 },
        (_, index) =>
          `Verification result ${index + 1}: the implementation remains stable under the current checks.`
      ).join('\n\n'),
      BASE_TIME - 6_000
    );
    openOnlySession(state, session, [user, assistant]);
    state.nextSequence = 55;
    return state;
  }

  if (name === 'mixed-image-tiles') {
    const singleImage = new URLSearchParams(window.location.search).has('singleImage');
    const session = makeSession('session-mixed-image-tiles', 'Mixed image tiles', BASE_TIME - 500);
    const earlierMessages: ReturnType<typeof makeUserMessage>[] = [];
    for (let index = 1; index <= 26; index += 1) {
      const earlierUser = makeUserMessage(
        session.id,
        `message-mixed-image-earlier-user-${index}`,
        [`Earlier prompt ${index}`],
        BASE_TIME - 100_000 + index * 2_000
      );
      earlierMessages.push(
        earlierUser,
        makeAssistantMessage(
          session.id,
          `message-mixed-image-earlier-assistant-${index}`,
          earlierUser.info.id,
          `Earlier response ${index} with enough text to reflow when the sidebar width changes.`,
          BASE_TIME - 99_000 + index * 2_000
        )
      );
    }
    const user = makeUserMessage(
      session.id,
      'message-mixed-image-tiles-user',
      [
        singleImage
          ? 'Single image prompt. Keep this bubble against the right edge.'
          : 'Ten image tiles',
      ],
      BASE_TIME - 2_000
    );
    for (let index = 1; index <= (singleImage ? 1 : 10); index += 1) {
      user.parts.push({
        id: `message-mixed-image-tiles-file-${index}`,
        sessionID: session.id,
        messageID: user.info.id,
        type: 'file',
        mime: 'image/svg+xml',
        filename: `image-${index}.svg`,
        url:
          'data:image/svg+xml,' +
          encodeURIComponent(
            `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><text x="8" y="36">${index}</text></svg>`
          ),
      });
    }
    const assistant = makeAssistantMessage(
      session.id,
      'message-mixed-image-tiles-assistant',
      user.info.id,
      singleImage ? 'Received one image.' : 'Received ten images.',
      BASE_TIME - 1_000
    );
    openOnlySession(state, session, [...earlierMessages, user, assistant]);
    state.nextSequence = 20;
    return state;
  }

  if (name === 'sticky-preview-first-image') {
    const session = makeSession(
      'session-sticky-preview-first-image',
      'First image sticky overlap',
      BASE_TIME - 500
    );
    const user = makeUserMessage(
      session.id,
      'message-sticky-first-image-user',
      ['Sticky message overlap with message containing image is broken'],
      BASE_TIME - 20_000
    );
    user.parts.push({
      id: 'message-sticky-first-image-file',
      sessionID: session.id,
      messageID: user.info.id,
      type: 'file',
      mime: 'image/svg+xml',
      filename: 'first-image.svg',
      url:
        'data:image/svg+xml,' +
        encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"/>'),
    });
    const messages: MessageEntry[] = [user];
    for (let index = 0; index < 79; index += 1) {
      messages.push(
        makeAssistantMessage(
          session.id,
          `message-sticky-first-image-assistant-${index}`,
          user.info.id,
          `Response step ${index + 1}: enough history to exercise paginated sticky behavior.`,
          BASE_TIME - 18_000 + index
        )
      );
    }
    const laterImageUser = makeUserMessage(
      session.id,
      'message-sticky-later-image-user',
      ['A later image prompt must also yield before a slow wheel tick reveals it.'],
      BASE_TIME - 10_000
    );
    laterImageUser.parts.push({
      id: 'message-sticky-later-image-file',
      sessionID: session.id,
      messageID: laterImageUser.info.id,
      type: 'file',
      mime: 'image/svg+xml',
      filename: 'later-image.svg',
      url:
        'data:image/svg+xml,' +
        encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"/>'),
    });
    messages.push(laterImageUser);
    for (let index = 0; index < 39; index += 1) {
      messages.push(
        makeAssistantMessage(
          session.id,
          `message-sticky-later-image-assistant-${index}`,
          laterImageUser.info.id,
          `Later image response step ${index + 1}.`,
          BASE_TIME - 9_000 + index
        )
      );
    }
    openOnlySession(state, session, messages);
    state.nextSequence = 50;
    return state;
  }

  if (name === 'sticky-preview-large-transcript') {
    const session = makeSession(
      'session-sticky-preview-large',
      'Large sticky header overlap',
      BASE_TIME - 500
    );
    const messages: MessageEntry[] = [];
    const historyUser = makeUserMessage(
      session.id,
      'message-sticky-large-history-user',
      ['Earlier request that keeps this transcript above the virtualization threshold.'],
      BASE_TIME - 100_000
    );
    messages.push(historyUser);
    for (let index = 0; index < 56; index += 1) {
      messages.push(
        makeAssistantMessage(
          session.id,
          `message-sticky-large-history-assistant-${index}`,
          historyUser.info.id,
          `Earlier implementation step ${index + 1}.`,
          BASE_TIME - 99_000 + index
        )
      );
    }

    const stickyUser = makeUserMessage(
      session.id,
      'message-sticky-large-user-1',
      [
        'Do not animate text in agent calls. Remove this spinning in details. Instead, while the Explore subagent is working, show the supplied 16px hourglass icon with the requested SVG geometry and preserve the existing status treatment.',
      ],
      BASE_TIME - 20_000
    );
    messages.push(stickyUser);
    for (let index = 0; index < 2; index += 1) {
      messages.push(
        makeAssistantMessage(
          session.id,
          `message-sticky-large-assistant-${index}`,
          stickyUser.info.id,
          index === 1
            ? 'The implementation is in place. Verifying targeted behavior and validation now.'
            : `Implementation detail ${index + 1}: checking the agent-call icon and status behavior.`,
          BASE_TIME - 19_000 + index
        )
      );
    }
    const compactionUser = makeUserMessage(
      session.id,
      'message-sticky-large-compaction-user',
      [],
      BASE_TIME - 10_000
    );
    compactionUser.parts = [
      {
        id: 'message-sticky-large-compaction-part',
        sessionID: session.id,
        messageID: compactionUser.info.id,
        type: 'compaction',
        auto: true,
        overflow: false,
      },
    ];
    const compactionAssistant = makeAssistantMessage(
      session.id,
      'message-sticky-large-compaction-assistant',
      compactionUser.info.id,
      Array.from(
        { length: 18 },
        (_, index) =>
          `Compacted implementation detail ${index + 1}: preserve the requested tool visuals and verification context.`
      ).join('\n\n'),
      BASE_TIME - 9_000
    );
    messages.push(compactionUser, compactionAssistant);
    const longActiveTurn =
      new URLSearchParams(window.location.search).get('longActiveTurn') === '1';
    const nextUser = makeUserMessage(
      session.id,
      'message-sticky-large-user-2',
      [
        longActiveTurn
          ? 'Run a variety of virtualization verifications and cold scroll to the top, sticky messages, active explore tools completion, chat jumps, and streaming behavior. Keep the prompt visible throughout.'
          : 'Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.',
      ],
      BASE_TIME - 2_000
    );
    messages.push(nextUser);
    const finalAssistantCount = longActiveTurn ? 70 : 12;
    for (let index = 0; index < finalAssistantCount; index += 1) {
      const assistantText =
        longActiveTurn && index % 10 === 0
          ? Array.from(
              { length: 4 },
              (_, paragraph) =>
                `Live retained response ${index + 1}.${paragraph + 1} keeps the prompt source just above the virtualized viewport during activity transitions.`
            ).join('\n\n')
          : index === 0
            ? 'Planning targeted test and lint verification.'
            : `Follow-up implementation and verification step ${index + 1}.`;
      const assistant = makeAssistantMessage(
        session.id,
        `message-sticky-large-final-assistant-${index}`,
        nextUser.info.id,
        assistantText,
        BASE_TIME - 1_000 + index
      );
      if (finalAssistantCount > 12 && index % 10 !== 0) {
        assistant.parts = [
          makeReasoningPart(
            session.id,
            assistant.info.id,
            `${assistant.info.id}-reasoning`,
            `Checking virtualized activity step ${index + 1}.`,
            BASE_TIME - 1_000 + index,
            BASE_TIME - 900 + index
          ),
          {
            id: `${assistant.info.id}-tool`,
            sessionID: session.id,
            messageID: assistant.info.id,
            type: 'tool',
            callID: `${assistant.info.id}-tool-call`,
            tool: index % 2 === 0 ? 'read' : 'bash',
            state: {
              status: 'completed',
              input:
                index % 2 === 0
                  ? { file_path: `/workspace/varro/src/activity-${index}.ts` }
                  : { command: `npm run activity-${index}` },
              output: 'Completed',
              title: `Activity ${index + 1}`,
              metadata: {},
              time: { start: BASE_TIME - 1_000 + index, end: BASE_TIME - 900 + index },
            },
          },
        ];
      }
      messages.push(assistant);
    }

    openOnlySession(state, session, messages);
    state.nextSequence = 51;
    return state;
  }

  if (name === 'sticky-preview-terminal-attachment') {
    const session = makeSession(
      'session-sticky-preview-terminal',
      'Terminal attachment sticky navigation',
      BASE_TIME - 500
    );
    const messages: MessageEntry[] = [];
    const olderUser = makeUserMessage(
      session.id,
      'message-sticky-terminal-older-user',
      ['Older request that remains outside the initial message window.'],
      BASE_TIME - 200_000
    );
    messages.push(olderUser);
    for (let index = 0; index < 69; index += 1) {
      messages.push(
        makeAssistantMessage(
          session.id,
          `message-sticky-terminal-older-assistant-${index}`,
          olderUser.info.id,
          `Older implementation step ${index + 1}.`,
          BASE_TIME - 199_000 + index
        )
      );
    }
    const historyUser = makeUserMessage(
      session.id,
      'message-sticky-terminal-history-user',
      ['Earlier request that fills the virtualized transcript.'],
      BASE_TIME - 100_000
    );
    messages.push(historyUser);
    for (let index = 0; index < 15; index += 1) {
      messages.push(
        makeAssistantMessage(
          session.id,
          `message-sticky-terminal-history-assistant-${index}`,
          historyUser.info.id,
          `Earlier implementation step ${index + 1}.`,
          BASE_TIME - 99_000 + index
        )
      );
    }

    const terminalUser = makeUserMessage(
      session.id,
      'message-sticky-terminal-user',
      [
        `[Working directory: ${WORKSPACE_PATH}]`,
        '[Selection from terminal zsh]\n```text\nnpm run test:e2e\n3 failed\n```',
      ],
      BASE_TIME - 20_000
    );
    messages.push(terminalUser);
    for (let index = 0; index < 33; index += 1) {
      const assistant = makeAssistantMessage(
        session.id,
        `message-sticky-terminal-assistant-${index}`,
        terminalUser.info.id,
        index === 32
          ? Array.from(
              { length: 12 },
              (_, line) => `Final verification detail ${line + 1} remains visible near the bottom.`
            ).join('\n\n')
          : '',
        BASE_TIME - 19_000 + index
      );
      if (index < 18) {
        assistant.parts = [
          {
            id: `message-sticky-terminal-tool-${index}`,
            sessionID: session.id,
            messageID: assistant.info.id,
            type: 'tool',
            callID: `message-sticky-terminal-call-${index}`,
            tool: 'bash',
            state: {
              status: 'completed',
              input: { command: `npm run verification-${index + 1}` },
              output: `Verification ${index + 1} passed`,
              title: `npm run verification-${index + 1}`,
              metadata: { exit: 0 },
              time: { start: BASE_TIME - 19_000 + index, end: BASE_TIME - 18_000 + index },
            },
          },
          makeTextPart(
            session.id,
            assistant.info.id,
            `message-sticky-terminal-result-${index}`,
            `Verification ${index + 1} completed.`
          ),
        ];
      } else if (index !== 32) {
        assistant.parts = [];
      }
      messages.push(assistant);
    }

    openOnlySession(state, session, messages);
    state.nextSequence = 70;
    return state;
  }

  if (name === 'sticky-preview-render-variants') {
    const session = makeSession(
      'session-sticky-preview-render-variants',
      'Sticky preview render variants',
      BASE_TIME - 500
    );
    const variants = [
      {
        id: 'plain',
        text: ['Plain text prompt used to verify sticky collision geometry.'],
      },
      {
        id: 'markdown',
        text: ['Review this code:\n```ts\nconst answer = 42;\n```'],
      },
      {
        id: 'svg',
        text: ['Update this icon:\n<svg viewBox="0 0 16 16"><path d="M2 8h12"/></svg>'],
      },
      {
        id: 'terminal',
        text: ['[Selection from terminal zsh]\n```text\nnpm run test\n7 passed\n```'],
      },
      {
        id: 'selection',
        text: ['[Selection from /workspace/src/app.ts: 10-18]'],
      },
      {
        id: 'pasted',
        text: [] as string[],
      },
      {
        id: 'image',
        text: [] as string[],
      },
      {
        id: 'image-text',
        text: ['Review the attached image.'],
      },
      {
        id: 'agent',
        text: [] as string[],
      },
    ];
    const setupUser = makeUserMessage(
      session.id,
      'message-sticky-variant-setup-user',
      ['Setup history before the collision variants.'],
      BASE_TIME - 120_000
    );
    const messages: MessageEntry[] = [
      setupUser,
      makeAssistantMessage(
        session.id,
        'message-sticky-variant-setup-assistant',
        setupUser.info.id,
        Array.from(
          { length: 20 },
          (_, paragraph) => `Setup response ${paragraph + 1}: provide scrollable history.`
        ).join('\n\n'),
        BASE_TIME - 119_000
      ),
    ];

    for (const [index, variant] of variants.entries()) {
      const user = makeUserMessage(
        session.id,
        `message-sticky-variant-${variant.id}-user`,
        variant.text,
        BASE_TIME - 100_000 + index * 10_000
      );
      if (variant.id === 'image' || variant.id === 'image-text') {
        user.parts.push({
          id: `message-sticky-variant-${variant.id}-file`,
          sessionID: session.id,
          messageID: user.info.id,
          type: 'file',
          mime: 'image/svg+xml',
          filename: 'variant.svg',
          url:
            'data:image/svg+xml,' +
            encodeURIComponent(
              '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"/>'
            ),
        });
      }
      if (variant.id === 'pasted') {
        user.parts.push({
          id: 'message-sticky-variant-pasted-file',
          sessionID: session.id,
          messageID: user.info.id,
          type: 'file',
          mime: 'text/plain',
          filename: 'pasted-text-18f20017.txt',
          url: 'data:text/plain;base64,' + btoa('Review the dependency audit output.'),
        });
      }
      if (variant.id === 'agent') {
        user.parts.push({
          id: 'message-sticky-variant-agent-part',
          sessionID: session.id,
          messageID: user.info.id,
          type: 'agent',
          name: 'explore',
        });
      }
      messages.push(
        user,
        makeAssistantMessage(
          session.id,
          `message-sticky-variant-${variant.id}-assistant`,
          user.info.id,
          Array.from(
            { length: variant.id === 'agent' ? 20 : 14 },
            (_, paragraph) =>
              `${variant.id} response ${paragraph + 1}: preserve the sticky prompt without blinking or collision.`
          ).join('\n\n'),
          BASE_TIME - 99_000 + index * 10_000
        )
      );
    }

    openOnlySession(state, session, messages);
    state.nextSequence = 71;
    return state;
  }

  if (name === 'todo-queue') {
    const session = makeSessionWithPermission(
      'session-todo-queue',
      'Queued follow-up coverage',
      BASE_TIME - 500,
      DEFAULT_PERMISSION_RULES as unknown as Session['permission']
    );
    const user = makeUserMessage(
      session.id,
      'message-todo-user',
      ['Keep working through the remaining e2e tasks.'],
      BASE_TIME - 8_000
    );
    const assistant = makeCompletedAssistantMessageWithParts(
      session.id,
      'message-todo-assistant',
      user.info.id,
      BASE_TIME - 6_000,
      new URLSearchParams(window.location.search).get('queuedSteerHandoff') === '1'
        ? Array.from(
            { length: 10 },
            (_, index) =>
              `Captured implementation detail ${index + 1} while waiting for follow-up work.`
          ).join('\n')
        : 'Captured the next implementation steps and waiting for follow-up work.',
      [
        makeTodoToolPart(session.id, 'message-todo-assistant', 'todo-tool-1', [
          {
            id: 'todo-1',
            content: 'Add queue coverage for busy sessions',
            status: 'in_progress',
            priority: 'high',
          },
          {
            id: 'todo-2',
            content: 'Confirm todos stay visible above the composer',
            status: 'pending',
            priority: 'medium',
          },
        ]),
      ]
    );
    markAssistantInProgress(assistant);
    openOnlySession(state, session, [user, assistant], { type: 'busy' });
    if (new URLSearchParams(window.location.search).get('mcp') === '1') {
      state.mcpStatus = createDenseMcpStatus();
    }
    state.nextSequence = 60;
    return state;
  }

  if (name === 'todo-completion') {
    const session = makeSessionWithPermission(
      'session-todo-completion',
      'Todo completion refresh',
      BASE_TIME - 500,
      DEFAULT_PERMISSION_RULES as unknown as Session['permission']
    );
    const user = makeUserMessage(
      session.id,
      'message-todo-completion-user',
      ['Finish the remaining implementation tasks.'],
      BASE_TIME - 8_000
    );
    const assistant = makeCompletedAssistantMessageWithParts(
      session.id,
      'message-todo-completion-assistant',
      user.info.id,
      BASE_TIME - 6_000,
      'Finished the remaining tasks and recorded the final todo state.',
      [
        makeTodoToolPart(session.id, 'message-todo-completion-assistant', 'todo-tool-1', [
          {
            id: 'todo-1',
            content: 'Patch stale incremental message equivalence and add regression coverage',
            status: 'completed',
            priority: 'high',
          },
        ]),
      ]
    );
    openOnlySession(state, session, [user, assistant]);
    state.nextSequence = 70;
    return state;
  }

  if (name === 'status-filters') {
    const running = makeSession('session-running', 'Running lint repair', BASE_TIME - 5_000);
    const failed = makeSession('session-failed', 'Failing provider sync', BASE_TIME - 4_000);
    const attention = makeSession('session-attention', 'Waiting on permission', BASE_TIME - 3_000);
    const planReady = makeSession(
      'session-plan-filter',
      'Plan awaiting implementation',
      BASE_TIME - 2_000
    );
    const completed = makeSession(
      'session-completed',
      'Completed sticky cleanup',
      BASE_TIME - 1_000
    );
    const failedUser = makeUserMessage(
      failed.id,
      'message-failed-user',
      ['Retry the provider sync.'],
      BASE_TIME - 4_500
    );
    const failedAssistant = makeAssistantMessage(
      failed.id,
      'message-failed-assistant',
      failedUser.info.id,
      'Provider sync failed.',
      BASE_TIME - 4_000
    );
    failedAssistant.info.error = {
      name: 'ProviderError',
      data: { message: 'Provider sync failed.' },
    };
    state.sessions = [completed, planReady, attention, failed, running];
    state.sessionStatuses[running.id] = { type: 'busy' };
    state.sessionStatuses[failed.id] = { type: 'idle' };
    state.sessionStatuses[attention.id] = { type: 'idle' };
    state.sessionStatuses[planReady.id] = { type: 'idle' };
    state.sessionStatuses[completed.id] = { type: 'idle' };
    state.messagesBySessionId = {
      [running.id]: [],
      [failed.id]: [failedUser, failedAssistant],
      [attention.id]: [],
      [planReady.id]: [],
      [completed.id]: [],
    };
    state.postReadyMessages.push({
      __message: {
        type: 'server/event',
        payload: {
          type: 'message.updated',
          properties: { info: failedAssistant.info },
        },
      },
    });
    state.pendingPermissions = [
      {
        id: 'permission-status-filter',
        permission: 'bash',
        type: 'bash',
        sessionID: attention.id,
        messageID: 'message-attention',
        title: 'Allow running npm run lint?',
        metadata: { command: 'npm run lint' },
        patterns: ['npm run lint'],
        time: { created: BASE_TIME - 2_500 },
      },
    ];
    state.persistedActiveSessionId = completed.id;
    state.nextSequence = 70;
    state.storedState = {
      sessionSelectedAgents: { [planReady.id]: 'plan' },
      lastSeenSessions: {
        [completed.id]: BASE_TIME - 10_000,
        [planReady.id]: BASE_TIME - 10_000,
      },
    };
    persistRecentSessionsListView(state);
    return state;
  }

  if (name === 'file-search') {
    const session = makeSessionWithPermission(
      'session-file-search',
      'Attach tmp workspace files',
      BASE_TIME - 500,
      DEFAULT_PERMISSION_RULES as unknown as Session['permission']
    );
    openOnlySession(state, session, []);
    state.nextSequence = 80;
    return state;
  }

  if (name === 'transport-degraded') {
    const session = makeSession('session-transport', 'Reconnecting stream', BASE_TIME - 500);
    openOnlySession(state, session, []);
    state.readyStatus = { state: 'running', url: 'mock://opencode', eventStream: 'degraded' };
    state.nextSequence = 90;
    return state;
  }

  if (name === 'usage-limit') {
    const session = makeSession('session-usage-limit', '429 retry handling', BASE_TIME - 500);
    const user = makeUserMessage(
      session.id,
      'message-usage-user',
      ['Retry the OpenAI request after the provider quota resets.'],
      BASE_TIME - 6_000
    );
    const assistant = makeAssistantMessage(
      session.id,
      'message-usage-assistant',
      user.info.id,
      'The provider returned 429 usage limit reached. retry in 45s attempt #2',
      BASE_TIME - 5_000
    );
    assistant.info.providerID = 'openai';
    assistant.info.modelID = 'gpt-4.1';
    assistant.info.error = {
      name: 'rate_limit_exceeded',
      data: { message: '429 usage limit reached. retry in 45s attempt #2' },
    };
    state.sessions = [session];
    state.sessionStatuses[session.id] = {
      type: 'retry',
      attempt: 2,
      message: '429 usage limit reached. retry in 45s attempt #2',
      next: 45,
    };
    state.messagesBySessionId[session.id] = [user, assistant];
    state.persistedActiveSessionId = session.id;
    state.nextSequence = 100;
    return state;
  }

  if (name === 'mcp-pickers') {
    const session = makeSessionWithPermission(
      'session-mcp-picker',
      'Inspect MCP integrations',
      BASE_TIME - 500,
      DEFAULT_PERMISSION_RULES as unknown as Session['permission']
    );
    openOnlySession(state, session, []);
    state.mcpStatus = {
      chrome: { status: 'connected' },
      figma: { status: 'needs_auth', error: 'Login required' },
      playwright: { status: 'disabled' },
      github: { status: 'failed', error: 'CLI not authenticated' },
    };
    if (new URLSearchParams(window.location.search).has('mcpAuth')) {
      state.mcpStatus = {
        atlassian: {
          status: 'needs_auth',
          error: 'MCP server "https://mcp.atlassian.com/v2/mcp" requires a login',
        },
        'browser-bridge': { status: 'disabled' },
        lightpanda: { status: 'disabled' },
      };
    }
    if (new URLSearchParams(window.location.search).has('mcpEmpty')) state.mcpStatus = {};
    if (new URLSearchParams(window.location.search).has('mcpAccount')) {
      state.mcpStatus = {
        atlassian: { status: 'connected' },
        'browser-bridge': { status: 'connected' },
        control: { status: 'connected' },
        lightpanda: { status: 'disabled' },
        powerbi: { status: 'connected' },
      };
    }
    if (new URLSearchParams(window.location.search).has('manyIntegrations')) {
      state.mcpStatus = createManyMcpStatus();
    }
    if (new URLSearchParams(window.location.search).has('lsp')) {
      state.lspStatus = [
        { id: 'typescript', name: 'TypeScript', root: '/workspace/varro', status: 'connected' },
        {
          id: 'oxlint',
          name: 'Oxlint',
          root: '/workspace/varro/packages/really-long-package-name/src',
          status: 'connected',
        },
        { id: 'eslint', name: 'ESLint', root: '', status: 'error' },
      ];
    }
    state.storedState = {
      sessionSelectedMcps: {
        [session.id]: new URLSearchParams(window.location.search).has('mcpAccount')
          ? ['atlassian', 'browser-bridge', 'control', 'powerbi']
          : new URLSearchParams(window.location.search).has('manyIntegrations')
            ? Object.entries(state.mcpStatus)
                .filter(([, status]) => status.status === 'connected')
                .map(([server]) => server)
            : ['chrome'],
      },
    };
    state.nextSequence = 110;
    return state;
  }

  if (name === 'reload-persistence') {
    const session = makeSessionWithPermission(
      'session-reload-persistence',
      'Reload persistence',
      BASE_TIME - 500,
      DEFAULT_PERMISSION_RULES as unknown as Session['permission']
    );
    openOnlySession(state, session, []);
    state.mcpStatus = {
      chrome: { status: 'connected' },
      figma: { status: 'needs_auth', error: 'Login required' },
      playwright: { status: 'disabled' },
      github: { status: 'failed', error: 'CLI not authenticated' },
    };
    state.nextSequence = 115;
    return state;
  }

  if (name === 'slash-commands') {
    const session = makeSessionWithPermission(
      'session-slash',
      'Slash command flows',
      BASE_TIME - 500,
      DEFAULT_PERMISSION_RULES as unknown as Session['permission']
    );
    openOnlySession(state, session, []);
    state.mcpStatus = {
      chrome: { status: 'connected' },
      playwright: { status: 'disabled' },
    };
    state.storedState = {
      sessionSelectedMcps: {
        [session.id]: ['chrome'],
      },
    };
    state.nextSequence = 120;
    if (
      new URLSearchParams(window.location.search).get('nativeCommand') === '1' ||
      new URLSearchParams(window.location.search).get('goalCommand') === '1'
    ) {
      state.readyStatus = { state: 'running', url: 'mock://opencode', apiVersion: 2 };
    }
    return state;
  }

  if (name === 'command-events') {
    const session = makeSession('session-command-events', 'Host command events', BASE_TIME - 500);
    const secondSession = makeSession(
      'session-command-events-2',
      'Follow up attention queue',
      BASE_TIME - 700
    );
    const thirdSession = makeSession(
      'session-command-events-3',
      'Build approval required',
      BASE_TIME - 900
    );
    state.sessions = [session, secondSession, thirdSession];
    state.sessionStatuses[session.id] = { type: 'idle' };
    state.sessionStatuses[secondSession.id] = { type: 'idle' };
    state.sessionStatuses[thirdSession.id] = { type: 'idle' };
    state.messagesBySessionId[session.id] = [];
    state.messagesBySessionId[secondSession.id] = [];
    state.messagesBySessionId[thirdSession.id] = [];
    state.persistedActiveSessionId = session.id;
    state.postReadyMessages.push(
      { type: 'command/focus-input' },
      { type: 'command/open-attention-sessions' }
    );
    state.pendingPermissions = [
      {
        id: 'permission-command-event',
        permission: 'bash',
        type: 'bash',
        sessionID: secondSession.id,
        messageID: 'message-command-event',
        title: 'Allow running npm run build?',
        metadata: { command: 'npm run build' },
        patterns: ['npm run build'],
        time: { created: BASE_TIME - 100 },
      },
      {
        id: 'permission-command-event-2',
        permission: 'edit',
        type: 'edit',
        sessionID: thirdSession.id,
        messageID: 'message-command-event-2',
        title: 'Allow editing src/routes.ts?',
        metadata: { path: 'src/routes.ts' },
        patterns: ['src/routes.ts'],
        time: { created: BASE_TIME - 90 },
      },
    ];
    state.nextSequence = 130;
    return state;
  }

  if (name === 'free-model-setup') {
    state.readyStatus = { state: 'running', url: 'mock://opencode', apiVersion: 2 };
    state.providers = [
      {
        id: 'opencode',
        name: 'OpenCode',
        source: 'custom',
        freeModelIDs: ['public-chat'],
        models: {
          'public-chat': {
            id: 'public-chat',
            name: 'Public Chat',
            enabled: true,
            capabilities: { tools: true },
            cost: { input: 0, output: 0 },
          },
        },
      },
    ];
    state.providerDefaults = { opencode: 'public-chat' };
    return state;
  }

  if (name === 'no-providers') {
    state.providers = [];
    state.providerDefaults = {};
    state.nextSequence = 140;
    return state;
  }

  if (name === 'busy-stop-send') {
    const session = makeSession('session-busy-stop-send', 'Busy stop and send', BASE_TIME - 500);
    const user = makeUserMessage(
      session.id,
      'message-busy-user',
      ['Continue the refactor while I prepare one more instruction.'],
      BASE_TIME - 4_000
    );
    const assistant = makeAssistantMessage(
      session.id,
      'message-busy-assistant',
      user.info.id,
      'Still working through the requested refactor steps.',
      BASE_TIME - 3_000
    );
    markAssistantInProgress(assistant);
    openOnlySession(state, session, [user, assistant], { type: 'busy' });
    state.nextSequence = 150;
    return state;
  }

  if (name === 'new-session-command') {
    const session = makeSession('session-command-seed', 'Existing session', BASE_TIME - 500);
    openOnlySession(state, session, []);
    state.postReadyMessages.push({ type: 'command/new-session' });
    state.nextSequence = 160;
    return state;
  }

  if (name === 'session-list-load') {
    const params = new URLSearchParams(window.location.search);
    const older = params.has('olderSessions');
    const length = older ? 2_500 : 1_000;
    state.sessions = Array.from({ length }, (_, index) => {
      const session = makeSession(
        `load-${index}`,
        `Load session ${String(index).padStart(4, '0')}`,
        BASE_TIME - index * 10_000 - (older && index >= 25 ? 8 * 86_400_000 : 0)
      );
      // Two pages of subagents leave the end of Older visible across consecutive requests.
      if (older && index >= 100 && index < 300) session.parentID = 'load-0';
      if (index === length - 1 && params.has('deepArchive')) session.time.archived = BASE_TIME;
      if (!older && index >= 250) session.parentID = `load-${index % 250}`;
      const user = makeUserMessage(
        session.id,
        `load-user-${index}`,
        [`Prompt ${index}`],
        BASE_TIME
      );
      state.messagesBySessionId[session.id] = [
        user,
        makeAssistantMessage(
          session.id,
          `load-assistant-${index}`,
          user.info.id,
          `Response ${index}`,
          BASE_TIME + 1
        ),
      ];
      state.sessionStatuses[session.id] = { type: 'idle' };
      return session;
    });
    state.pinnedSessionIds = state.sessions
      .slice(0, Number(params.get('pins') ?? 0))
      .map(({ id }) => id);
    return state;
  }

  if (name === 'session-search') {
    const alpha = makeSession('session-search-alpha', 'Alpha release checklist', BASE_TIME - 500);
    const beta = makeSession('session-search-beta', 'Beta rollout notes', BASE_TIME - 700);
    const gamma = makeSession('session-search-gamma', 'Gamma cleanup pass', BASE_TIME - 900);
    if (new URLSearchParams(window.location.search).has('worktreeGroups')) {
      beta.directory = '/worktrees/feature';
      beta.isGitWorktree = true;
    }
    if (new URLSearchParams(window.location.search).has('severalFolders'))
      gamma.directory = API_WORKSPACE_PATH;
    if (new URLSearchParams(window.location.search).has('emptyFolder')) {
      for (const session of [alpha, gamma]) session.directory = '/worktrees/other';
    }
    // The user picked Plan after a turn that ran with Build.
    if (new URLSearchParams(window.location.search).has('planAfterBuild')) {
      for (const session of [alpha, beta]) {
        session.agent = 'build';
        session.metadata = { varro: { agent: 'plan' } };
      }
    }
    state.sessions = [alpha, beta, gamma];
    state.sessionStatuses[alpha.id] = { type: 'idle' };
    state.sessionStatuses[beta.id] = { type: 'idle' };
    state.sessionStatuses[gamma.id] = { type: 'idle' };
    state.messagesBySessionId[alpha.id] = [];
    state.messagesBySessionId[beta.id] = [];
    state.messagesBySessionId[gamma.id] = [];
    state.persistedActiveSessionId = alpha.id;
    persistRecentSessionsListView(state);
    state.nextSequence = 170;
    return state;
  }

  if (name === 'model-search') {
    const session = makeSession('session-model-search', 'Model picker search', BASE_TIME - 500);
    openOnlySession(state, session, []);
    addDenseSearchModels(state);
    state.nextSequence = 180;
    return state;
  }

  if (name === 'mcp-search') {
    const session = makeSession('session-mcp-search', 'MCP picker search', BASE_TIME - 500);
    openOnlySession(state, session, []);
    state.mcpStatus = createDenseMcpStatus();
    state.storedState = {
      sessionSelectedMcps: {
        [session.id]: ['chrome', 'linear'],
      },
    };
    state.nextSequence = 190;
    return state;
  }

  if (name === 'full-access') {
    const session = makeSessionWithPermission(
      'session-full-access',
      'Full access mode',
      BASE_TIME - 500,
      [
        { permission: 'read', pattern: '*', action: 'allow' },
        { permission: 'edit', pattern: '*', action: 'allow' },
        { permission: 'glob', pattern: '*', action: 'allow' },
        { permission: 'grep', pattern: '*', action: 'allow' },
        { permission: 'bash', pattern: '*', action: 'allow' },
      ] as unknown as Session['permission']
    );
    openOnlySession(state, session, []);
    state.storedState = {
      sessionPermissionModes: {
        [session.id]: 'full',
      },
    };
    state.nextSequence = 200;
    return state;
  }

  if (name === 'abort-command') {
    const session = makeSession('session-abort-command', 'Abort command flow', BASE_TIME - 500);
    const user = makeUserMessage(
      session.id,
      'message-abort-user',
      ['Continue running until the extension sends an abort command.'],
      BASE_TIME - 4_000
    );
    const assistant = makeAssistantMessage(
      session.id,
      'message-abort-assistant',
      user.info.id,
      'The task is still running.',
      BASE_TIME - 3_000
    );
    openOnlySession(state, session, [user, assistant], { type: 'busy' });
    state.postReadyMessages.push({ type: 'command/abort' });
    state.nextSequence = 210;
    return state;
  }

  if (name === 'server-error-missing-cli') {
    state.readyStatus = { state: 'error', message: 'OpenCode CLI not found in PATH' } as const;
    state.providers = [];
    state.providerDefaults = {};
    state.nextSequence = 220;
    return state;
  }

  if (name === 'server-error-generic') {
    state.readyStatus = { state: 'error', message: 'Failed to bind local server port' } as const;
    state.providers = [];
    state.providerDefaults = {};
    state.nextSequence = 230;
    return state;
  }

  if (name === 'server-error-cli-path-invalid') {
    state.readyStatus = {
      state: 'error',
      message:
        'OpenCode CLI not found at the configured path: /opt/nope/opencode. Update varro.server.command to point at your OpenCode executable, or clear it to let Varro search PATH.',
      detail: {
        kind: 'cli-path-invalid',
        configuredCommand: '/opt/nope/opencode',
        settingId: 'varro.server.command',
      },
    } as const;
    state.providers = [];
    state.providerDefaults = {};
    state.nextSequence = 231;
    return state;
  }

  if (name === 'server-error-update-failed-windows-lock') {
    state.readyStatus = {
      state: 'error',
      message:
        'OpenCode update required. Varro requires OpenCode 1.17.0 or newer, but the installed CLI is 1.15.13. The automatic update failed. Windows could not replace opencode.exe because it is still running. Close the OpenCode TUI and any other VS Code window using Varro, then retry. Update it manually with: npm install -g opencode-ai@latest',
      detail: {
        kind: 'update-failed',
        installMethod: 'npm',
        suggestedCommand: 'npm install -g opencode-ai@latest',
        cause: 'EPERM: operation not permitted, rename opencode.exe',
      },
    } as const;
    state.providers = [];
    state.providerDefaults = {};
    state.nextSequence = 232;
    return state;
  }

  if (name === 'server-error-update-blocked-sessions') {
    state.readyStatus = {
      state: 'error',
      message:
        'OpenCode update required. Varro requires OpenCode 1.17.0 or newer, but the running server is 1.15.13. The old server has active sessions and was not stopped to avoid interrupting work. Finish or close those sessions, then run "Varro: Restart Server" to update.',
      detail: { kind: 'update-blocked', blockedBy: 'active-sessions' },
    } as const;
    state.providers = [];
    state.providerDefaults = {};
    state.nextSequence = 233;
    return state;
  }

  if (name === 'server-error-update-blocked-setting') {
    state.readyStatus = {
      state: 'error',
      message:
        'OpenCode update required. Varro requires OpenCode 1.17.0 or newer, but the installed CLI is 1.15.13. Automatic updates are disabled. Enable varro.server.autoUpdate, then restart the Varro server.',
      detail: {
        kind: 'update-blocked',
        blockedBy: 'auto-update-disabled',
        settingId: 'varro.server.autoUpdate',
        installMethod: 'brew',
        suggestedCommand: 'brew upgrade opencode',
      },
    } as const;
    state.providers = [];
    state.providerDefaults = {};
    state.nextSequence = 234;
    return state;
  }

  if (name === 'native-form-prompt') {
    const session = makeSession('session-native-form', 'Native form flow', BASE_TIME - 500);
    openOnlySession(state, session, []);
    state.questions = [
      {
        id: 'frm_native',
        sessionID: session.id,
        kind: 'native-form',
        questions: [],
        form: {
          id: 'frm_native',
          sessionID: session.id,
          title: 'Connection settings',
          fields: [
            { key: 'proxy', type: 'boolean', title: 'Use proxy?', default: false, required: true },
            {
              key: 'url',
              type: 'string',
              title: 'Proxy URL',
              required: true,
              format: 'uri',
              when: [{ key: 'proxy', op: 'eq', value: true }],
            },
            { key: 'count', type: 'integer', title: 'Retry count', minimum: 0 },
            {
              key: 'region',
              type: 'string',
              title: 'Region',
              required: true,
              options: [
                { label: 'Same region', value: 'east' },
                { label: 'Same region', value: 'west' },
              ],
            },
            {
              key: 'setup',
              type: 'external',
              title: 'External setup',
              url: 'https://example.com/setup',
            },
          ],
        },
      },
    ];
    return state;
  }

  if (name === 'native-question-prompt' || name === 'native-question-inputs') {
    const session = makeSession('session-native-question', 'Native question flow', BASE_TIME - 500);
    openOnlySession(state, session, []);
    state.questions = [
      {
        id: 'frm_native_question',
        sessionID: session.id,
        kind: 'native-form',
        questions: [],
        form: {
          id: 'frm_native_question',
          sessionID: session.id,
          title: 'Questions',
          metadata: { kind: 'question' },
          fields:
            name === 'native-question-inputs'
              ? [
                  {
                    key: 'notes',
                    type: 'string',
                    title: 'Notes',
                    description: 'What else should we know?',
                    options: [],
                    custom: true,
                  },
                  {
                    key: 'capabilities',
                    type: 'multiselect',
                    title: 'Capabilities',
                    description: 'Select any that apply, or add your own',
                    custom: true,
                    options: [
                      {
                        value: 'search',
                        label: 'Search',
                        description: 'Search across the workspace',
                      },
                      {
                        value: 'edit',
                        label: 'Edit',
                        description: 'Update files in the workspace',
                      },
                    ],
                  },
                ]
              : [
                  {
                    key: 'q0',
                    type: 'string',
                    title:
                      new URLSearchParams(window.location.search).get('questionTitle') ??
                      'Restore actual limits',
                    description:
                      'Should I use your separate Codex login for actual quota and reset-credit polling, while leaving token sharing enabled for chat?',
                    custom: true,
                    options: [
                      {
                        value: 'separate-login',
                        label: 'Use separate Codex login',
                        description:
                          'Keep current chat authentication. Restore numeric limits and reset credits using a renewed Codex login for the intended account.',
                      },
                      {
                        value: 'switch-chat',
                        label: 'Switch chat to Codex',
                        description:
                          'Use Codex authentication for both chat and usage. This changes the active chat connection and may change model availability.',
                      },
                    ],
                  },
                ],
        },
      },
    ];
    return state;
  }

  if (name === 'question-prompt') {
    const session = makeSession('session-question-prompt', 'Question prompt flow', BASE_TIME - 500);
    openOnlySession(state, session, []);
    state.questions = [
      {
        id: 'question-prompt-1',
        sessionID: session.id,
        questions: [
          {
            question: 'Which rollout should we use?',
            header: 'Rollout choice',
            options: [
              { label: 'Canary', description: 'Ship it gradually' },
              { label: 'Big bang', description: 'Ship it everywhere at once' },
            ],
          },
        ],
      },
    ];
    state.nextSequence = 240;
    return state;
  }

  if (name === 'archive-overflow') {
    const sessions = Array.from({ length: 6 }, (_, index) =>
      makeSession(
        `session-archive-${index + 1}`,
        `Archive candidate ${index + 1}`,
        BASE_TIME - (index + 2) * 24 * 60 * 60 * 1000
      )
    );
    state.sessions = sessions;
    for (const session of sessions) {
      state.sessionStatuses[session.id] = { type: 'idle' };
      state.messagesBySessionId[session.id] = [];
    }
    state.persistedActiveSessionId = sessions[0]?.id || null;
    persistRecentSessionsListView(state);
    state.nextSequence = 250;
    return state;
  }

  if (name === 'context-compact') {
    const session = makeSession('session-context-compact', 'Context compact flow', BASE_TIME - 500);
    const user = makeUserMessage(
      session.id,
      'message-context-user',
      ['Summarize the large session before continuing.'],
      BASE_TIME - 4_000
    );
    const assistant = makeAssistantMessage(
      session.id,
      'message-context-assistant',
      user.info.id,
      'The session has grown large enough that compacting would help before continuing.',
      BASE_TIME - 3_000
    );
    assistant.info.tokens = {
      input: 200_000,
      output: 40_000,
      reasoning: 10_000,
      cache: { read: 0, write: 0 },
      total: 250_000,
    };
    assistant.info.providerID = 'opencode';
    assistant.info.modelID = 'go-plan';
    openOnlySession(state, session, [user, assistant]);
    state.nextSequence = 260;
    return state;
  }

  if (name === 'review-slash') {
    const session = makeSession('session-review-slash', 'Review slash flow', BASE_TIME - 500);
    openOnlySession(state, session, []);
    state.nextSequence = 270;
    return state;
  }

  if (name === 'undo-session') {
    const session = makeSession('session-undo', 'Undo session flow', BASE_TIME - 500);
    const user = makeUserMessage(
      session.id,
      'message-undo-user',
      ['Generate a first draft before undoing it.'],
      BASE_TIME - 5_000
    );
    const assistant = makeAssistantMessage(
      session.id,
      'message-undo-assistant',
      user.info.id,
      'Here is the first draft that can be reverted.',
      BASE_TIME - 4_000
    );
    openOnlySession(state, session, [user, assistant]);
    state.nextSequence = 280;
    return state;
  }

  if (name === 'linked-tool-question') {
    const session = makeSession('session-linked-question', 'Linked tool question', BASE_TIME - 500);
    const user = makeUserMessage(
      session.id,
      'message-linked-question-user',
      ['Run the tool and ask which environment to use.'],
      BASE_TIME - 5_000
    );
    const assistant = makeAssistantMessage(
      session.id,
      'message-linked-question-assistant',
      user.info.id,
      'I need one more answer before continuing.',
      BASE_TIME - 4_000
    );
    assistant.parts = [
      {
        id: 'tool-question-1',
        sessionID: session.id,
        messageID: assistant.info.id,
        type: 'tool',
        callID: 'linked-question-call-1',
        tool: 'question',
        state: {
          status: 'running',
          input: { question: 'Which environment should I target?' },
          title: 'Ask follow-up question',
          metadata: {},
          time: { start: BASE_TIME - 4_000 },
        },
      },
    ];
    openOnlySession(state, session, [user, assistant]);
    state.questions = [
      {
        id: 'linked-tool-question-1',
        sessionID: session.id,
        tool: { messageID: assistant.info.id, callID: 'linked-question-call-1' },
        questions: [
          {
            question: 'Which environment should I target?',
            header: 'Target environment',
            options: [
              { label: 'Staging', description: 'Use the staging environment' },
              { label: 'Production', description: 'Use the production environment' },
            ],
          },
        ],
      },
    ];
    if (new URLSearchParams(window.location.search).get('history') === '1') {
      const history = Array.from({ length: 72 }, (_, index) => {
        const entry = makeAssistantMessage(
          session.id,
          `question-history-${index}`,
          user.info.id,
          '',
          BASE_TIME - 4_900 + index
        );
        entry.parts = [
          {
            id: `question-history-tool-${index}`,
            sessionID: session.id,
            messageID: entry.info.id,
            type: 'tool',
            callID: `question-history-call-${index}`,
            tool: 'read',
            state: {
              status: 'completed',
              input: { filePath: '/workspace/varro/package.json' },
              output: 'Read package metadata.',
              title: 'Read package metadata',
              metadata: {},
              time: { start: BASE_TIME - 4_900 + index, end: BASE_TIME - 4_800 + index },
            },
          },
        ];
        return entry;
      });
      const response = makeAssistantMessage(
        session.id,
        'question-history-response',
        user.info.id,
        'Two facts shape the resume:\n\n' +
          '- **The tested revision moved:** 25 commits landed since `f987628a` (184 files, includes streaming, permissions, and model-picker work). The automated preflight I ran applies to the old commit; the editor will load `5102e3c6`. I will re-run the preflight once at the new HEAD so the ledger evidence is coherent.\n' +
          '- **The OpenAI credential is still expired** (token expiry `2026-08-21`, confirmed still expired today). My earlier question was interrupted by the restart, so re-asking:',
        BASE_TIME - 4_100
      );
      state.messagesBySessionId[session.id] = [user, ...history, response, assistant];
    }
    state.nextSequence = 290;
    return state;
  }

  if (name === 'completed-tool-question') {
    const questionTitle = new URLSearchParams(window.location.search).get('questionTitle');
    const session = makeSession(
      'session-completed-question',
      'Completed tool question',
      BASE_TIME - 500
    );
    const user = makeUserMessage(
      session.id,
      'message-completed-question-user',
      ['Collect the reporting preferences.'],
      BASE_TIME - 5_000
    );
    const assistant = makeAssistantMessage(
      session.id,
      'message-completed-question-assistant',
      user.info.id,
      'The reporting preferences are recorded.',
      BASE_TIME - 4_000
    );
    assistant.parts = [
      {
        id: 'tool-completed-question-1',
        sessionID: session.id,
        messageID: assistant.info.id,
        type: 'tool',
        callID: 'completed-question-call-1',
        tool: 'question',
        state: {
          status: 'completed',
          input: {
            questions: questionTitle
              ? [{ header: questionTitle, question: 'Which sessions should the report include?' }]
              : [
                  { header: 'Scope', question: 'Which sessions should the report include?' },
                  {
                    header: 'Periods',
                    question: 'How should daily, weekly, and monthly periods be defined?',
                  },
                  {
                    header: 'Costs',
                    question: 'How should API cost estimates use the selected composer model?',
                  },
                  {
                    header: 'Output',
                    question: 'Where should the generated Markdown file be written?',
                  },
                ],
          },
          output: 'User has answered your questions.',
          title: questionTitle ? 'Question' : 'Asked 4 questions',
          metadata: {
            answers: questionTitle
              ? [['All OpenCode projects']]
              : [
                  ['All OpenCode projects'],
                  ['Today, Last 7 days, Last 30 days, plus all time'],
                  [
                    // Overflow three lines at wide widths even with narrower Linux font metrics.
                    'Token stats by provider and model are calculated to the API cost. The current model can fetch the prices. Include input, output, and cached tokens separately for each provider and model. Keep the original token counts alongside estimated costs so the calculation can be checked. Record the price source and retrieval date, and flag models whose prices are unavailable. Do not treat missing prices as zero-cost usage. Include the full reporting period and project scope in the generated report. '.repeat(
                      2
                    ),
                  ],
                  ['Untitled Markdown'],
                ],
          },
          time: { start: BASE_TIME - 4_000, end: BASE_TIME - 3_000 },
        },
      },
    ];
    openOnlySession(state, session, [user, assistant]);
    state.nextSequence = 300;
    return state;
  }

  if (name === 'tool-cards') {
    const session = makeSession('session-tool-cards', 'Tool card rendering', BASE_TIME - 500);
    const user = makeUserMessage(
      session.id,
      'message-tool-cards-user',
      ['Show read, edit, and bash tool cards.'],
      BASE_TIME - 6_000
    );
    const assistant = makeAssistantMessage(
      session.id,
      'message-tool-cards-assistant',
      user.info.id,
      'Here are representative tool invocations.',
      BASE_TIME - 5_000
    );
    assistant.parts = [
      {
        id: 'tool-read-1',
        sessionID: session.id,
        messageID: assistant.info.id,
        type: 'tool',
        callID: 'tool-read-call-1',
        tool: 'read',
        state: {
          status: 'completed',
          input: { file_path: '/workspace/varro/src/index.ts', offset: 1, limit: 20 },
          output: '<type>file</type>\n<content>export const value = 1;</content>',
          title: 'Read file',
          metadata: {},
          time: { start: BASE_TIME - 5_000, end: BASE_TIME - 4_900 },
        },
      },
      {
        id: 'tool-edit-1',
        sessionID: session.id,
        messageID: assistant.info.id,
        type: 'tool',
        callID: 'tool-edit-call-1',
        tool: 'edit',
        state: {
          status: 'completed',
          input: {
            file_path: '/workspace/varro/src/index.ts',
            old_string: 'value = 1',
            new_string: 'value = 2',
          },
          output: 'Updated /workspace/varro/src/index.ts',
          title: 'Edit file',
          metadata: {
            files: [
              { type: 'update', relativePath: 'src/index.ts', additions: 1, deletions: 1 },
              { type: 'update', relativePath: 'src/format.ts', additions: 0, deletions: 0 },
              { type: 'update', relativePath: 'src/state.ts', additions: 0, deletions: 0 },
              { type: 'update', relativePath: 'src/types.ts', additions: 0, deletions: 0 },
            ],
          },
          time: { start: BASE_TIME - 4_800, end: BASE_TIME - 4_700 },
        },
      },
      {
        id: 'tool-grep-1',
        sessionID: session.id,
        messageID: assistant.info.id,
        type: 'tool',
        callID: 'tool-grep-call-1',
        tool: 'grep',
        state: {
          status: 'completed',
          input: { pattern: '--color-vscode-input-border', path: 'src/webview/styles' },
          output:
            'src/webview/styles/session-list.css:413:  border: 1px solid var(--color-vscode-input-border);\nsrc/webview/styles/prompts.css:245:  --color-vscode-input-border,',
          title: 'Search files',
          metadata: {},
          time: { start: BASE_TIME - 4_700, end: BASE_TIME - 4_650 },
        },
      },
      {
        id: 'tool-bash-1',
        sessionID: session.id,
        messageID: assistant.info.id,
        type: 'tool',
        callID: 'tool-bash-call-1',
        tool: 'bash',
        state: {
          status: 'completed',
          input: { command: 'npm test', description: 'Runs the test suite' },
          output: '3 passed',
          title: 'Run command',
          metadata: {},
          time: { start: BASE_TIME - 4_600, end: BASE_TIME - 4_400 },
        },
      },
    ];
    if (new URLSearchParams(window.location.search).get('fullActivity') === '1') {
      const ids = { sessionID: session.id, messageID: assistant.info.id };
      const time = { start: BASE_TIME - 5_000, end: BASE_TIME - 4_900 };
      const completed = {
        status: 'completed' as const,
        input: {},
        output: 'Done',
        metadata: {},
        time,
      };
      assistant.parts = [];
      for (const read of [1, 2, 6]) {
        if (assistant.parts.length) {
          assistant.parts.push(
            makeTextPart(session.id, ids.messageID, `text-${read}`, 'Next step.')
          );
        }
        const counts = {
          read,
          reasoning: 5,
          grep: 11,
          edit: 1,
          bash: 42,
          skill: 1,
          automatic_action: 5,
          custom_tool: 9,
        };
        for (const [tool, count] of Object.entries(counts)) {
          for (let i = 0; i < count; i++) {
            const id = `${read}-${tool}-${i}`;
            if (tool === 'reasoning') {
              assistant.parts.push({ ...ids, id, type: 'reasoning', text: 'Checking files', time });
            } else {
              const toolState = { ...completed, title: tool };
              assistant.parts.push({
                ...ids,
                id,
                type: 'tool',
                tool,
                callID: id,
                state: toolState,
              });
            }
          }
        }
      }
    }
    const activeTray = new URLSearchParams(window.location.search).get('activeTray') === '1';
    const activeTrayCount =
      Number.parseInt(
        new URLSearchParams(window.location.search).get('activeTrayCount') || '',
        10
      ) || 12;
    const activeTrayPrefix =
      new URLSearchParams(window.location.search).get('activeTrayPrefix') === '1';
    if (activeTray) {
      markAssistantInProgress(assistant);
      assistant.parts = [
        ...(activeTrayPrefix
          ? [
              {
                id: 'tool-active-prefix',
                sessionID: session.id,
                messageID: assistant.info.id,
                type: 'text' as const,
                text: `\`\`\`ts\n${Array.from({ length: 120 }, (_, index) => `const line${index} = ${index};`).join('\n')}\n\`\`\``,
              },
            ]
          : []),
        ...(new URLSearchParams(window.location.search).get('activeTrayCompletedPrefix') === '1'
          ? assistant.parts.slice(0, 1)
          : []),
        ...Array.from({ length: activeTrayCount }, (_, index) => ({
          id: `tool-active-${index}`,
          sessionID: session.id,
          messageID: assistant.info.id,
          type: 'tool' as const,
          callID: `tool-active-call-${index}`,
          tool: index % 2 === 0 ? 'grep' : 'bash',
          state: {
            status: 'running' as const,
            input:
              index % 2 === 0
                ? { pattern: `activity-${index}`, path: 'src/webview' }
                : { command: `npm run check-${index}` },
            title: index % 2 === 0 ? `Search ${index}` : `Command ${index}`,
            time: { start: BASE_TIME - 1_000 + index },
          },
        })),
      ];
      if (new URLSearchParams(window.location.search).get('activeTrayReasoning') === '1') {
        assistant.parts = assistant.parts.map((part) =>
          part.type === 'tool' && part.state.status === 'running'
            ? makeReasoningPart(
                session.id,
                assistant.info.id,
                part.id,
                `Checking activity ${part.id}.`,
                BASE_TIME - 1_000
              )
            : part
        );
      }
    }
    state.sessions = [session];
    state.sessionStatuses[session.id] = activeTray ? { type: 'busy' } : { type: 'idle' };
    state.messagesBySessionId[session.id] = [user, assistant];
    state.persistedActiveSessionId = session.id;
    state.nextSequence = 300;
    return state;
  }

  if (name === 'tool-cards-large-transcript') {
    const searchParams = new URLSearchParams(window.location.search);
    const activeTray = searchParams.get('activeTray') === '1';
    const compactSteps = searchParams.get('compactSteps') === '1';
    const activeTrayIndex = Number.parseInt(searchParams.get('activeTrayIndex') ?? '20', 10);
    const activeTrayCount = Number.parseInt(searchParams.get('activeTrayCount') ?? '1', 10);
    const session = makeSession(
      'session-tool-cards-large-transcript',
      'Tool card virtualization stability',
      BASE_TIME - 500
    );
    const messages: MessageEntry[] = [];

    for (let index = 0; index < 70; index += 1) {
      const createdAt = BASE_TIME - (200 - index) * 1000;
      const user = makeUserMessage(
        session.id,
        `message-tool-cards-user-${index}`,
        [`Check compact tool row ${index}.`],
        createdAt
      );
      const messageId = `message-tool-cards-assistant-${index}`;
      const assistant = makeAssistantMessage(
        session.id,
        messageId,
        user.info.id,
        '',
        createdAt + 1
      );
      const toolId = `${messageId}-tool`;
      const commonToolPart = {
        id: toolId,
        sessionID: session.id,
        messageID: messageId,
        type: 'tool' as const,
        callID: `${toolId}-call`,
      };

      switch (index % 5) {
        case 0:
          assistant.parts = [
            {
              ...commonToolPart,
              tool: 'read',
              state: {
                status: 'completed',
                input: {
                  file_path: `/workspace/varro/src/tool-${index}.ts`,
                  offset: index + 1,
                  limit: 20,
                },
                output: '<type>file</type>\n<content>export const stable = true;</content>',
                title: `Read tool-${index}.ts`,
                metadata: {},
                time: { start: createdAt + 1, end: createdAt + 2 },
              },
            },
          ];
          break;
        case 1:
          assistant.parts = [
            {
              ...commonToolPart,
              tool: 'edit',
              state: {
                status: 'completed',
                input: {
                  file_path: `/workspace/varro/src/tool-${index}.ts`,
                  old_string: 'stable = false',
                  new_string: 'stable = true',
                },
                output: `Updated /workspace/varro/src/tool-${index}.ts`,
                title: `Edit tool-${index}.ts`,
                metadata: { additions: 1, deletions: 1 },
                time: { start: createdAt + 1, end: createdAt + 2 },
              },
            },
          ];
          break;
        case 2:
          assistant.parts = [
            {
              ...commonToolPart,
              tool: 'bash',
              state: {
                status: 'completed',
                input: { command: `npm run test -- tool-${index}` },
                output: 'passed',
                title: `npm run test -- tool-${index}`,
                metadata: {},
                time: { start: createdAt + 1, end: createdAt + 2 },
              },
            },
          ];
          break;
        case 3:
          assistant.parts = [
            {
              ...commonToolPart,
              tool: 'grep',
              state: {
                status: 'completed',
                input: { pattern: `tool-${index}`, path: 'src' },
                output: `src/tool-${index}.ts:1:export const stable = true;`,
                title: `Search: tool-${index}`,
                metadata: {},
                time: { start: createdAt + 1, end: createdAt + 2 },
              },
            },
          ];
          break;
        default:
          assistant.parts = [
            makeReasoningPart(
              session.id,
              messageId,
              `${messageId}-reasoning`,
              `Checking compact tool virtualization row ${index}.`,
              createdAt + 1,
              createdAt + 2
            ),
          ];
      }

      if (activeTray && index === activeTrayIndex) {
        markAssistantInProgress(assistant);
        assistant.parts = Array.from({ length: activeTrayCount }, (_, activityIndex) => ({
          ...commonToolPart,
          id: activityIndex === 0 ? commonToolPart.id : `${commonToolPart.id}-${activityIndex}`,
          callID:
            activityIndex === 0
              ? commonToolPart.callID
              : `${commonToolPart.callID}-${activityIndex}`,
          tool: 'grep',
          state: {
            status: 'running',
            input: { pattern: 'virtualized-activity', path: 'src/webview' },
            title: 'Search virtualized activity',
            time: { start: createdAt + 1 },
          },
        }));
        if (searchParams.get('activeTrayReasoning') === '1') {
          assistant.parts = assistant.parts.map((part) =>
            makeReasoningPart(
              session.id,
              messageId,
              part.id,
              `Checking virtualized activity ${part.id}.`,
              createdAt + 1
            )
          );
        }
      }

      messages.push(user, assistant);
      // Long tool runs collapse across assistant messages into a single summary.
      const part = assistant.parts[0];
      if (compactSteps && part?.type === 'tool' && part.tool === 'read') {
        for (let step = 1; step <= 20; step++) {
          const id = `${messageId}-step-${step}`;
          const callID = `${id}-tool`;
          messages.push({
            info: { ...assistant.info, id },
            parts: [{ ...part, id: callID, callID, messageID: id }],
          });
        }
      }
    }

    state.sessions = [session];
    state.sessionStatuses[session.id] = activeTray ? { type: 'busy' } : { type: 'idle' };
    state.messagesBySessionId[session.id] = messages;
    state.persistedActiveSessionId = session.id;
    state.nextSequence = 305;
    return state;
  }

  if (name === 'subagent-sessions') {
    const parent = makeSession('session-parent', 'Parent orchestration', BASE_TIME - 500);
    const childA = {
      ...makeSession('session-child-a', 'Inspect API routes', BASE_TIME - 400),
      parentID: parent.id,
    };
    const childB = {
      ...makeSession('session-child-b', 'Update tests', BASE_TIME - 300),
      parentID: parent.id,
    };
    state.sessions = [childB, childA, parent];
    state.sessionStatuses[parent.id] = { type: 'idle' };
    state.sessionStatuses[childA.id] = { type: 'idle' };
    state.sessionStatuses[childB.id] = { type: 'idle' };
    state.messagesBySessionId[parent.id] = [];
    state.messagesBySessionId[childA.id] = [];
    state.messagesBySessionId[childB.id] = [];
    if (new URLSearchParams(window.location.search).get('emptyChildModel') === '1') {
      childA.model = { providerID: 'openai', id: 'gpt-6.1-sol' };
      const interrupted = makeAssistantMessage(
        childA.id,
        'child-interrupted',
        'child-user',
        '',
        BASE_TIME - 100
      );
      interrupted.info.providerID = '';
      interrupted.info.modelID = '';
      interrupted.info.error = { name: 'MessageAbortedError', data: {} };
      interrupted.parts = [];
      state.messagesBySessionId[childA.id] = [interrupted];
    }
    state.persistedActiveSessionId = null;
    persistRecentSessionsListView(state);
    state.nextSequence = 310;
    if (new URLSearchParams(window.location.search).get('subagentResult') === '1') {
      const result = makeUserMessage(
        parent.id,
        'native-result',
        ['<subagent sessionID="session-child-b">\nAudit result\n</subagent>'],
        BASE_TIME + 10
      );
      result.parts = result.parts.map((part) =>
        part.type === 'text'
          ? {
              ...part,
              synthetic: true,
              subagentResult: {
                sessionID: childA.id,
                state: 'completed',
                description: 'Audit auth',
                agent: 'general',
              },
            }
          : part
      );
      state.messagesBySessionId[parent.id] = [result];
      state.persistedActiveSessionId = parent.id;
      persistRecentSessionView(state, parent.id);
    }
    const childTaskState = new URLSearchParams(window.location.search).get('childTaskState');
    if (
      childTaskState === 'running' ||
      childTaskState === 'completed' ||
      childTaskState === 'error'
    ) {
      const user = makeUserMessage(
        parent.id,
        'child-controls-user',
        ['Inspect the API routes.'],
        BASE_TIME - 200
      );
      const assistant = makeAssistantMessage(
        parent.id,
        'child-controls-assistant',
        user.info.id,
        '',
        BASE_TIME - 100
      );
      const input = { agent: 'general', prompt: 'Review the API routes without modifying files.' };
      const metadata = { sessionId: childA.id };
      const task: Extract<Part, { type: 'tool' }> = {
        id: 'child-controls-tool',
        sessionID: parent.id,
        messageID: assistant.info.id,
        type: 'tool',
        callID: 'child-controls-call',
        tool: 'task',
        state:
          childTaskState === 'running'
            ? {
                status: 'running',
                input,
                metadata,
                title: childA.title,
                time: { start: BASE_TIME - 100 },
              }
            : childTaskState === 'completed'
              ? {
                  status: 'completed',
                  input,
                  metadata,
                  title: childA.title,
                  output: 'API review complete.',
                  time: { start: BASE_TIME - 100, end: BASE_TIME },
                }
              : {
                  status: 'error',
                  input,
                  metadata,
                  error: 'Child interrupted.',
                  time: { start: BASE_TIME - 100, end: BASE_TIME },
                },
      };
      assistant.parts = [task];
      if (childTaskState === 'running') markAssistantInProgress(assistant);
      state.messagesBySessionId[parent.id] = [
        user,
        assistant,
        ...(state.messagesBySessionId[parent.id] ?? []),
      ];
      state.sessionStatuses[parent.id] = { type: childTaskState === 'running' ? 'busy' : 'idle' };
      state.sessionStatuses[childA.id] = { type: childTaskState === 'running' ? 'busy' : 'idle' };
      if (new URLSearchParams(window.location.search).has('nestedChildTask')) {
        const grandchild = {
          ...makeSession('child-controls-grandchild', 'Review nested routes', BASE_TIME - 100),
          parentID: childA.id,
        };
        state.sessions.push(grandchild);
        const nested = makeAssistantMessage(
          childA.id,
          'nested-assistant',
          'nested-user',
          '',
          BASE_TIME - 100
        );
        markAssistantInProgress(nested);
        nested.parts = [
          {
            ...task,
            id: 'nested-tool',
            callID: 'nested-call',
            sessionID: childA.id,
            messageID: nested.info.id,
            state: {
              status: 'running',
              input,
              metadata: { sessionId: grandchild.id },
              title: grandchild.title,
              time: { start: BASE_TIME - 100 },
            },
          },
        ];
        state.messagesBySessionId[childA.id] = [
          makeUserMessage(childA.id, 'nested-user', ['Review nested routes.'], BASE_TIME - 200),
          nested,
        ];
        state.sessionStatuses[grandchild.id] = { type: 'busy' };
      }
      state.persistedActiveSessionId = parent.id;
      persistRecentSessionView(state, parent.id);
    }
    return state;
  }

  if (name === 'subagent-permissions') {
    const parent = makeSession(
      'session-parent-permissions',
      'Parent permission orchestration',
      BASE_TIME - 500
    );
    const child = {
      ...makeSession('session-child-permissions', 'Child verification', BASE_TIME - 400),
      parentID: parent.id,
    };
    const childUser = makeUserMessage(
      child.id,
      'message-child-permission-user',
      ['Verify the implementation by running the targeted browser checks.'],
      BASE_TIME - 3_000
    );
    const childAssistant = makeAssistantMessage(
      child.id,
      'message-child-permission-assistant',
      childUser.info.id,
      'Waiting for approval before running the child verification.',
      BASE_TIME - 2_000
    );
    markAssistantInProgress(childAssistant);
    childAssistant.parts = [
      {
        id: 'tool-child-permission-1',
        sessionID: child.id,
        messageID: childAssistant.info.id,
        type: 'tool',
        callID: 'child-permission-call-1',
        tool: 'bash',
        state: {
          status: 'running',
          input: { command: 'npm run test:e2e -- child-verification' },
          title: 'Run child verification',
          metadata: {},
          time: { start: BASE_TIME - 1_500 },
        },
      },
    ];
    state.sessions = [child, parent];
    state.sessionStatuses[parent.id] = { type: 'busy' };
    state.sessionStatuses[child.id] = { type: 'busy' };
    state.messagesBySessionId[parent.id] = [];
    state.messagesBySessionId[child.id] = [childUser, childAssistant];
    state.persistedActiveSessionId = parent.id;
    state.pendingPermissions = [
      {
        id: 'permission-child-verification',
        permission: 'bash',
        sessionID: child.id,
        title: 'Allow child verification to run?',
        metadata: { command: 'npm run test:e2e -- child-verification' },
        patterns: ['npm run test:e2e -- child-verification'],
        tool: { messageID: childAssistant.info.id, callID: 'child-permission-call-1' },
        time: { created: BASE_TIME - 1_400 },
      },
    ];
    if (new URLSearchParams(window.location.search).get('mode') === 'auto') {
      state.storedState.sessionPermissionModes = { [parent.id]: 'auto' };
    }
    state.nextSequence = 315;
    return state;
  }

  if (name === 'row-archive') {
    const alpha = makeSession('session-row-archive-a', 'Archive row target', BASE_TIME - 500);
    const beta = makeSession('session-row-archive-b', 'Keep me', BASE_TIME - 700);
    state.sessions = [alpha, beta];
    state.sessionStatuses[alpha.id] = { type: 'idle' };
    state.sessionStatuses[beta.id] = { type: 'idle' };
    state.messagesBySessionId[alpha.id] = [];
    state.messagesBySessionId[beta.id] = [];
    state.persistedActiveSessionId = beta.id;
    persistRecentSessionsListView(state);
    state.nextSequence = 320;
    return state;
  }

  if (name === 'tool-card-errors') {
    const session = makeSession('session-tool-card-errors', 'Tool card errors', BASE_TIME - 500);
    const user = makeUserMessage(
      session.id,
      'message-tool-errors-user',
      ['Show aborted and failed tool cards.'],
      BASE_TIME - 5_000
    );
    const assistant = makeAssistantMessage(
      session.id,
      'message-tool-errors-assistant',
      user.info.id,
      'Here are failing tool states.',
      BASE_TIME - 4_000
    );
    assistant.parts = [
      {
        id: 'tool-read-error-1',
        sessionID: session.id,
        messageID: assistant.info.id,
        type: 'tool',
        callID: 'tool-read-error-call-1',
        tool: 'read',
        state: {
          status: 'error',
          input: { file_path: '/workspace/varro/src/missing.ts' },
          error: 'aborted',
          metadata: {},
          time: { start: BASE_TIME - 4_000, end: BASE_TIME - 3_900 },
        },
      },
      {
        id: 'tool-bash-error-1',
        sessionID: session.id,
        messageID: assistant.info.id,
        type: 'tool',
        callID: 'tool-bash-error-call-1',
        tool: 'bash',
        state: {
          status: 'error',
          input: { command: 'npm test' },
          error: 'Command failed with exit code 1',
          metadata: {},
          time: { start: BASE_TIME - 3_800, end: BASE_TIME - 3_700 },
        },
      },
    ];
    openOnlySession(state, session, [user, assistant]);
    state.nextSequence = 330;
    return state;
  }

  if (name === 'grouped-permissions') {
    const session = makeSession(
      'session-grouped-permissions',
      'Grouped permissions',
      BASE_TIME - 500
    );
    openOnlySession(state, session, []);
    state.pendingPermissions = [
      {
        id: 'permission-group-1',
        permission: 'bash',
        sessionID: session.id,
        messageID: 'message-group-1',
        callID: 'call-group-1',
        title: 'Allow running npm test?',
        metadata: { command: 'npm test' },
        patterns: ['npm test'],
        time: { created: BASE_TIME - 100 },
      },
      {
        id: 'permission-group-2',
        permission: 'bash',
        sessionID: session.id,
        messageID: 'message-group-2',
        callID: 'call-group-2',
        title: 'Allow running npm test?',
        metadata: { command: 'npm test' },
        patterns: ['npm test'],
        time: { created: BASE_TIME - 99 },
      },
    ];
    state.nextSequence = 340;
    return state;
  }

  if (name === 'sequential-permissions') {
    const session = makeSession(
      'session-sequential-permissions',
      'Sequential permissions',
      BASE_TIME - 500
    );
    openOnlySession(state, session, []);
    state.pendingPermissions = [
      {
        id: 'permission-sequence-1',
        permission: 'bash',
        sessionID: session.id,
        messageID: 'message-sequence-1',
        title: 'Allow running npm test?',
        metadata: { command: 'npm test' },
        patterns: ['npm test'],
        time: { created: BASE_TIME - 100 },
      },
      {
        id: 'permission-sequence-2',
        permission: 'bash',
        sessionID: session.id,
        messageID: 'message-sequence-2',
        title: 'Allow running npm run build?',
        metadata: { command: 'npm run build' },
        patterns: ['npm run build'],
        time: { created: BASE_TIME - 99 },
      },
    ];
    state.nextSequence = 341;
    return state;
  }

  if (name === 'tool-open-actions') {
    const session = makeSession('session-tool-open-actions', 'Tool open actions', BASE_TIME - 500);
    const user = makeUserMessage(
      session.id,
      'message-tool-open-user',
      ['Open the file and directory from tool cards.'],
      BASE_TIME - 5_000
    );
    const assistant = makeAssistantMessage(
      session.id,
      'message-tool-open-assistant',
      user.info.id,
      'Tool cards should open VS Code targets.',
      BASE_TIME - 4_000
    );
    assistant.parts = [
      {
        id: 'tool-open-read-1',
        sessionID: session.id,
        messageID: assistant.info.id,
        type: 'tool',
        callID: 'tool-open-read-call-1',
        tool: 'read',
        state: {
          status: 'completed',
          input: { file_path: '/workspace/varro/src/components/App.tsx', offset: 1, limit: 20 },
          output: '<type>file</type>\n<content>export function App() {}</content>',
          title: 'Read file',
          metadata: {},
          time: { start: BASE_TIME - 4_000, end: BASE_TIME - 3_900 },
        },
      },
      {
        id: 'tool-open-dir-1',
        sessionID: session.id,
        messageID: assistant.info.id,
        type: 'tool',
        callID: 'tool-open-dir-call-1',
        tool: 'read',
        state: {
          status: 'completed',
          input: { file_path: '/workspace/varro/src/components' },
          output: '<type>directory</type>\n<entries>App.tsx</entries>',
          title: 'Read directory',
          metadata: {},
          time: { start: BASE_TIME - 3_800, end: BASE_TIME - 3_700 },
        },
      },
    ];
    openOnlySession(state, session, [user, assistant]);
    state.nextSequence = 350;
    return state;
  }

  if (name === 'message-rendering') {
    const session = makeSession(
      'session-message-rendering',
      'Rendered message actions',
      BASE_TIME - 500
    );
    const user = makeUserMessage(
      session.id,
      'message-rendering-user',
      ['Show a longer answer with markdown actions.'],
      BASE_TIME - 5_000
    );
    const assistant = makeAssistantMessage(
      session.id,
      'message-rendering-assistant',
      user.info.id,
      [
        'This answer verifies rich assistant message controls across a realistic response.',
        '',
        'Use the [release notes](https://example.com/varro/releases) for the rollout checklist.',
        '',
        '```ts',
        "export const useful = 'e2e coverage';",
        '```',
        '',
        '1. Confirm the read mode action is available for long answers.',
        '2. Confirm code blocks expose a copy button.',
        '3. Confirm safe external links route through the extension bridge.',
        '4. Confirm the read mode dialog renders the same markdown content.',
        '5. Confirm closing read mode returns to the chat without losing content.',
        '6. Confirm the composer remains available after interacting with rendered content.',
        '',
        '- Type declaration: [`src/webview/global.d.ts`](src/webview/global.d.ts) - browser globals',
        '- Main readme: [`README.md`](README.md) - project overview',
        '- License file: `LICENSE` - repository license',
        '- Git ignore rules: **`.gitignore`**',
        '- Docker image recipe: [`scripts/opencode-compatibility/Dockerfile`](scripts/opencode-compatibility/Dockerfile)',
        '- Main stylesheet: [`src/webview/index.css`](src/webview/index.css)',
        '- CommonJS script: **`scripts/vscode-sandbox/suite.cjs`**',
        '- Tool configuration: **`.oxlintrc.json`**',
        '- Markdown guide: `docs/architecture.md`',
        '- Review finding: [MarkdownRenderer.tsx](src/webview/components/MarkdownRenderer.tsx#L1447)',
        '- Missing reference: `missing-file.ts`',
        ...(new URLSearchParams(window.location.search).has('symbolCitations')
          ? [
              '',
              'Symbols: `loss_weights()`, `soft_updates()`, `stack_on_channel()`, and `CustomMultiTaskRLBenchEnv`.',
              'Grouped modules: `transporter / franka / clip`.',
            ]
          : []),
      ].join('\n'),
      BASE_TIME - 4_000
    );
    openOnlySession(state, session, [user, assistant]);
    state.nextSequence = 360;
    return state;
  }

  if (name === 'ralph-dashboard') {
    const session = makeSession('session-ralph-1', 'Ralph: PLAN.md', BASE_TIME - 2_000);
    openOnlySession(state, session, []);
    state.nextSequence = 370;
    state.storedState = {
      ralphRuns: {
        [session.id]: {
          config: {
            managerSessionId: session.id,
            workspaceDirectory: state.workspacePath,
            planDocPath: 'plan-abc123.md',
            iterations: 5,
            promptTemplate: 'You are iteration {{iteration}} of {{totalIterations}}.',
            permissionMode: 'full',
            model: null,
            agent: null,
            createdAt: BASE_TIME - 2_000,
          },
          status: 'running',
          currentIteration: 2,
          iterations: [
            {
              index: 1,
              childSessionId: 'session-ralph-child-1',
              status: 'passed',
              startedAt: BASE_TIME - 1_800,
              endedAt: BASE_TIME - 1_200,
              filesChanged: ['src/a.ts'],
              verification: { lint: 'pass', typecheck: 'pass', test: 'pass' },
              tokens: {
                input: 1000,
                output: 500,
                reasoning: 200,
                cacheRead: 0,
                cacheWrite: 0,
                total: 1700,
              },
            },
            {
              index: 2,
              childSessionId: 'session-ralph-child-2',
              status: 'running',
              startedAt: BASE_TIME - 1_000,
              endedAt: null,
              filesChanged: [],
              verification: {},
            },
            {
              index: 3,
              childSessionId: null,
              status: 'pending',
              startedAt: null,
              endedAt: null,
              filesChanged: [],
              verification: {},
            },
          ],
          updatedAt: BASE_TIME - 1_000,
        },
      },
    };
    return state;
  }

  if (name === 'statusbar-focus') {
    const session = makeSession('session-statusbar-1', 'Status bar focus test', BASE_TIME - 500);
    const secondSession = makeSession(
      'session-statusbar-2',
      'Second session no attention',
      BASE_TIME - 700
    );
    state.sessions = [session, secondSession];
    state.sessionStatuses[session.id] = { type: 'idle' };
    state.sessionStatuses[secondSession.id] = { type: 'idle' };
    state.messagesBySessionId[session.id] = [];
    state.messagesBySessionId[secondSession.id] = [];
    state.persistedActiveSessionId = session.id;
    state.postReadyMessages.push({ type: 'command/focus-input' });
    state.nextSequence = 380;
    return state;
  }

  if (name === 'large-transcript') {
    const session = makeSession('session-large-transcript', 'Large transcript', BASE_TIME - 500);
    const messages: MessageEntry[] = [];
    const wrappingBoundary =
      new URLSearchParams(window.location.search).get('wrappingBoundary') === '1';
    const longTables = new URLSearchParams(window.location.search).get('longTables') === '1';

    for (let index = 0; index < 240; index += 1) {
      const createdAt = BASE_TIME - (500 - index) * 1000;
      const user = makeUserMessage(
        session.id,
        `message-large-user-${index}`,
        [
          wrappingBoundary
            ? `Review large transcript section ${index} and keep the UI responsive while tracking the following assistant as a stable painted marker.`
            : `Review large transcript section ${index} and keep the UI responsive.`,
        ],
        createdAt
      );
      const assistant = makeCompletedAssistantMessageWithParts(
        session.id,
        `message-large-assistant-${index}`,
        user.info.id,
        createdAt + 1,
        (longTables
            ? [
                '| Step | Detail |',
                '| --- | --- |',
                ...Array.from(
                  { length: 30 },
                  (_, row) =>
                    `| ${index}.${row} | Table detail ${row} that wraps in a narrow sidebar. |`
                ),
                '',
                `Closing note ${index}.`,
              ]
            : [
                `## Section ${index}`,
                '',
                `Large transcript response ${index} with enough markdown to exercise rendering, virtualization, and scroll anchoring.`,
                '',
                index % 12 === 0 ? '```ts\nexport const value = 1;\n```' : '- bounded row count',
              ]).join('\n')
      );
      messages.push(user, assistant);
    }

    if (new URLSearchParams(window.location.search).get('activeReasoningEntrance') === '1') {
      const latestAssistant = messages.at(-1)!;
      const completedAt =
        ('completed' in latestAssistant.info.time
          ? latestAssistant.info.time.completed
          : undefined) ?? latestAssistant.info.time.created + 1;
      latestAssistant.parts = [
        makeReasoningPart(
          session.id,
          latestAssistant.info.id,
          'reasoning-bottom-follow-completed',
          'Establishing the existing activity group.',
          latestAssistant.info.time.created,
          completedAt
        ),
      ];
      messages.push({
        info: {
          ...latestAssistant.info,
          id: 'message-large-assistant-active',
          time: { created: completedAt + 1 },
        },
        parts: [],
      });
    }

    state.sessions = [session];
    state.sessionStatuses[session.id] =
      new URLSearchParams(window.location.search).get('activeReasoningEntrance') === '1'
        ? { type: 'busy' }
        : { type: 'idle' };
    state.messagesBySessionId[session.id] = messages;
    state.persistedActiveSessionId = session.id;
    state.nextSequence = 390;
    return state;
  }

  if (name === 'diff-preview-large-transcript') {
    const session = makeSession(
      'session-diff-preview-large-transcript',
      'Async diff preview scroll stability',
      BASE_TIME - 500
    );
    const messages: MessageEntry[] = [];
    const includeMultiFileDiff =
      new URLSearchParams(window.location.search).get('multiFileDiff') === '1';
    const includeActiveTurnCollapse =
      new URLSearchParams(window.location.search).get('activeTurnCollapse') === '1';
    const includeSpacingBoundary =
      new URLSearchParams(window.location.search).get('spacingBoundary') === '1';
    const turnCount = Number(
      new URLSearchParams(window.location.search).get('diffPreviewTurns') ?? 60
    );

    for (let index = 0; index < turnCount; index += 1) {
      const createdAt = BASE_TIME - (200 - index) * 1000;
      const user = makeUserMessage(
        session.id,
        `message-diff-preview-user-${index}`,
        [`Review asynchronous report change ${index}.`],
        createdAt
      );
      const assistantId = `message-diff-preview-assistant-${index}`;
      const patchId = `${assistantId}-patch`;
      const patchText =
        includeMultiFileDiff && index === 59
          ? [
              '*** Begin Patch',
              '*** Update File: src/report-59.ts',
              '@@',
              "-export const status = 'pending';",
              "+export const status = 'ready';",
              '*** Add File: src/report-59-details.ts',
              ...Array.from({ length: 45 }, (_, line) => `+export const detail${line} = ${line};`),
              '*** End Patch',
            ].join('\n')
          : `*** Begin Patch\n*** Update File: src/report-${index}.ts\n@@\n-export const status = 'pending';\n+export const status = 'ready';\n*** End Patch`;
      const patchPart = makeApplyPatchToolPart(session.id, assistantId, patchId, patchText);
      if (
        ((includeActiveTurnCollapse || includeSpacingBoundary) && index === 59) ||
        (index === turnCount - 1 &&
          new URLSearchParams(window.location.search).get('diffPreviewCompleted') === '1')
      ) {
        patchPart.state = {
          status: 'completed',
          input: patchPart.state.input,
          output: 'Done',
          title: 'apply_patch',
          metadata: {},
          time: { start: createdAt + 2, end: createdAt + 3 },
        };
      }
      const assistant = makeCompletedAssistantMessageWithParts(
        session.id,
        assistantId,
        user.info.id,
        createdAt + 1,
        `Prepared report update ${index}.`,
        [patchPart]
      );
      if (includeSpacingBoundary && index === 59) {
        assistant.parts.push({
          id: `${assistantId}-spacing-tool`,
          sessionID: session.id,
          messageID: assistantId,
          type: 'tool',
          callID: `${assistantId}-spacing-tool-call`,
          tool: 'bash',
          state: {
            status: 'completed',
            input: { command: 'npm run verify-report' },
            output: 'Passed',
            title: 'Verify report',
            metadata: {},
            time: { start: createdAt + 4, end: createdAt + 5 },
          },
        });
      }
      messages.push(user, assistant);

      if (includeActiveTurnCollapse && index === 59) {
        const readPart: Extract<Part, { type: 'tool' }> = {
          id: `${assistantId}-read`,
          sessionID: session.id,
          messageID: assistantId,
          type: 'tool',
          callID: `${assistantId}-read-call`,
          tool: 'read',
          state: {
            status: 'completed',
            input: { filePath: 'src/report-59.ts' },
            output: 'source',
            title: 'src/report-59.ts',
            metadata: {},
            time: { start: createdAt + 1, end: createdAt + 2 },
          },
        };
        assistant.parts = [readPart, patchPart];

        for (let step = 0; step < 8; step += 1) {
          const stepMessage = makeAssistantMessage(
            session.id,
            `message-diff-preview-active-step-${step}`,
            user.info.id,
            `Active turn follow-up ${step}. ${'Stable anchor content. '.repeat(18)}`,
            createdAt + 4 + step * 2
          );
          if (step === 7) markAssistantInProgress(stepMessage);
          messages.push(stepMessage);
        }
      }
    }

    if (new URLSearchParams(window.location.search).get('boundarySticky') === '1') {
      messages.push(
        makeUserMessage(
          session.id,
          'message-diff-preview-user-60',
          ['Review asynchronous report change 60.'],
          BASE_TIME - 140 * 1000
        )
      );
    }

    state.sessions = [session];
    state.sessionStatuses[session.id] =
      includeActiveTurnCollapse ||
      new URLSearchParams(window.location.search).get('diffPreviewCompleted') === '1'
        ? { type: 'busy' }
        : { type: 'idle' };
    state.messagesBySessionId[session.id] = messages;
    state.persistedActiveSessionId = session.id;
    state.showFileDiffs =
      new URLSearchParams(window.location.search).get('diffPreviewInline') !== '0';
    state.nextSequence = 392;
    return state;
  }

  if (name === 'assistant-heavy-history') {
    const session = makeSession(
      'session-assistant-heavy-history',
      'Assistant-heavy paginated history',
      BASE_TIME - 500
    );
    const messages: MessageEntry[] = [];
    const firstUser = makeUserMessage(
      session.id,
      'message-assistant-heavy-user-0',
      ['Initial request'],
      BASE_TIME - 100_000
    );
    messages.push(firstUser);
    for (let index = 0; index < 199; index += 1) {
      const detail = 'Variable-height history detail. '.repeat((index % 5) * 3);
      messages.push(
        makeAssistantMessage(
          session.id,
          `message-assistant-heavy-before-${index}`,
          firstUser.info.id,
          `Initial response step ${index}. ${detail}`,
          BASE_TIME - (99_000 - index)
        )
      );
    }
    const targetUser = makeUserMessage(
      session.id,
      'message-assistant-heavy-target',
      ['Apply the needed fixes/improvements'],
      BASE_TIME - 80_000
    );
    messages.push(targetUser);
    for (let index = 0; index < 228; index += 1) {
      const detail = 'Variable-height implementation detail. '.repeat((index % 7) * 2);
      messages.push(
        makeAssistantMessage(
          session.id,
          `message-assistant-heavy-after-${index}`,
          targetUser.info.id,
          `Implementation step ${index}. ${detail}`,
          BASE_TIME - (79_000 - index)
        )
      );
    }

    openOnlySession(state, session, messages);
    return state;
  }

  if (name === 'sparse-prompt-history') {
    const session = makeSession(
      'session-sparse-prompt-history',
      'Long turn with few prompts',
      BASE_TIME - 500
    );
    const latest = new URLSearchParams(window.location.search).get('latestPrompt');
    const prompts = latest === 'none' ? [773, 1222, 1295] : [23, 773, 1222, 1295];
    const total = 1_298;
    const messages = Array.from({ length: total }, (_, index) => {
      const fromEnd = total - index;
      const id = `message-sparse-${fromEnd}`;
      const createdAt = BASE_TIME - fromEnd * 1_000;
      if (prompts.includes(fromEnd)) {
        const user = makeUserMessage(session.id, id, [`Prompt ${fromEnd} from the end`], createdAt);
        // The prompts between the oldest and the newest never start a turn.
        if (user.info.role === 'user') {
          if (fromEnd === 1222 || (fromEnd === 23 && latest === 'steer'))
            user.info.delivery = 'steer';
          if (fromEnd === 773 || (fromEnd === 23 && latest === 'followup'))
            user.info.followupTitle = 'Run the tests';
        }
        return user;
      }
      return makeAssistantMessage(
        session.id,
        id,
        `message-sparse-${fromEnd < 23 ? 23 : 1295}`,
        `Step ${fromEnd} from the end. ${'The same row has to stay in place. '.repeat(fromEnd % 9)}`,
        createdAt
      );
    });
    openOnlySession(state, session, messages);
    return state;
  }

  if (name === 'cold-large-history') {
    const session = makeSession(
      'session-cold-large-history',
      'Cold large paginated history',
      BASE_TIME - 500
    );
    const messages: MessageEntry[] = [];
    for (let index = 0; index < 260; index += 1) {
      const createdAt = BASE_TIME - (1_000 - index) * 1_000;
      const user = makeUserMessage(
        session.id,
        `message-cold-large-user-${index}`,
        [
          index % 8 === 0
            ? `Review cold-session history section ${index}. ${'Keep the same visible row stable during slow upward pagination. '.repeat(5)}`
            : `Review cold-session history section ${index}.`,
        ],
        createdAt
      );
      messages.push(
        user,
        makeAssistantMessage(
          session.id,
          `message-cold-large-assistant-${index}`,
          user.info.id,
          [
            `## Cold history result ${index}`,
            '',
            `This row has a deliberately variable measured height. ${'Virtual estimates must settle without moving the viewport anchor. '.repeat(index % 9)}`,
            '',
            index % 7 === 0
              ? '```ts\nconst viewportAnchorIsStable = true;\n```'
              : '- pagination remains under direct user scroll ownership',
          ].join('\n'),
          createdAt + 1
        )
      );
    }

    const switchTarget = makeSession(
      'session-cold-large-switch-target',
      'History switch target',
      BASE_TIME - 1_500
    );
    const switchUser = makeUserMessage(
      switchTarget.id,
      'message-cold-large-switch-user',
      ['Keep this session available for a history reopen check.'],
      BASE_TIME - 1_400
    );
    state.sessions = [session, switchTarget];
    state.sessionStatuses[session.id] = { type: 'idle' };
    state.sessionStatuses[switchTarget.id] = { type: 'idle' };
    state.messagesBySessionId[session.id] = messages;
    state.messagesBySessionId[switchTarget.id] = [
      switchUser,
      makeAssistantMessage(
        switchTarget.id,
        'message-cold-large-switch-assistant',
        switchUser.info.id,
        'The history switch target is ready.',
        BASE_TIME - 1_399
      ),
    ];
    state.persistedActiveSessionId = session.id;
    return state;
  }

  if (name === 'compact-pagination-anchor') {
    const session = makeSession(
      'session-compact-pagination-anchor',
      'Compact paginated anchor',
      BASE_TIME - 500
    );
    const messages: MessageEntry[] = [];
    const olderUser = makeUserMessage(
      session.id,
      'message-compact-pagination-older-user',
      ['Review the older compact activity group.'],
      BASE_TIME - 200_000
    );
    messages.push(olderUser);
    for (let index = 0; index < 198; index += 1) {
      const message = makeAssistantMessage(
        session.id,
        `message-compact-pagination-older-reasoning-${index}`,
        olderUser.info.id,
        '',
        BASE_TIME - (199_000 - index)
      );
      message.parts = [];
      messages.push(message);
    }
    const firstUser = makeUserMessage(
      session.id,
      'message-compact-pagination-first-user',
      ['Investigate the compact paginated transcript.'],
      BASE_TIME - 100_000
    );
    messages.push(firstUser);

    for (let index = 1; index <= 62; index += 1) {
      if (index === 1 || index === 10 || index === 20) {
        messages.push(
          makeAssistantMessage(
            session.id,
            `message-compact-pagination-history-${index}`,
            firstUser.info.id,
            `Earlier retained response ${index}. ${'Measured historical detail remains above the visible anchor. '.repeat(5)}`,
            BASE_TIME - (100_000 - index)
          )
        );
        continue;
      }
      const message = makeAssistantMessage(
        session.id,
        `message-compact-pagination-reasoning-${index}`,
        firstUser.info.id,
        '',
        BASE_TIME - (100_000 - index)
      );
      message.parts = [
        makeReasoningPart(
          session.id,
          message.info.id,
          `${message.info.id}-part`,
          `Investigating compact history step ${index}.`,
          message.info.time.created,
          message.info.time.created + 1
        ),
      ];
      messages.push(message);
    }

    messages.push(
      makeAssistantMessage(
        session.id,
        'message-compact-pagination-anchor',
        firstUser.info.id,
        'The visible boundary response stays fixed while older compact activity loads.\n\n' +
          'This row intentionally spans several wrapped lines so a misplaced provisional offset is immediately visible.',
        BASE_TIME - 37_000
      )
    );

    for (let index = 0; index < 2; index += 1) {
      const message = makeAssistantMessage(
        session.id,
        `message-compact-pagination-later-reasoning-${index}`,
        firstUser.info.id,
        '',
        BASE_TIME - (36_000 - index)
      );
      message.parts = [
        makeReasoningPart(
          session.id,
          message.info.id,
          `${message.info.id}-part`,
          `Preparing the next compact section ${index + 1}.`,
          message.info.time.created,
          message.info.time.created + 1
        ),
      ];
      messages.push(message);
    }

    messages.push(
      makeAssistantMessage(
        session.id,
        'message-compact-pagination-checkpoint',
        firstUser.info.id,
        'The first verification checkpoint follows the compact activity summary.',
        BASE_TIME - 34_000
      )
    );
    for (let index = 0; index < 12; index += 1) {
      messages.push(
        makeAssistantMessage(
          session.id,
          `message-compact-pagination-result-${index}`,
          firstUser.info.id,
          `Verification result ${index + 1}. ${'Stable viewport detail. '.repeat((index % 3) + 1)}`,
          BASE_TIME - (33_000 - index)
        )
      );
    }

    const followUp = makeUserMessage(
      session.id,
      'message-compact-pagination-follow-up',
      ['Continue with final verification.'],
      BASE_TIME - 20_000
    );
    messages.push(followUp);
    for (let index = 0; index < 5; index += 1) {
      messages.push(
        makeAssistantMessage(
          session.id,
          `message-compact-pagination-final-${index}`,
          followUp.info.id,
          `Final verification ${index + 1}. ${'Latest compact transcript detail. '.repeat(3)}`,
          BASE_TIME - (19_000 - index)
        )
      );
    }

    openOnlySession(state, session, messages);
    return state;
  }

  if (name === 'incident-delayed-image-history') {
    const session = makeSession(
      'session-incident-delayed-image-history',
      'Scrubbed delayed-image pagination incident',
      BASE_TIME - 500
    );
    const messages: MessageEntry[] = [];
    const firstUser = makeUserMessage(
      session.id,
      'message-incident-history-user-0',
      ['Investigate the original paginated viewport report.'],
      BASE_TIME - 100_000
    );
    messages.push(firstUser);
    for (let index = 0; index < 199; index += 1) {
      const detail = 'Scrubbed variable-height history detail. '.repeat((index % 5) * 3);
      messages.push(
        makeAssistantMessage(
          session.id,
          `message-incident-history-before-${index}`,
          firstUser.info.id,
          `Historical response step ${index}. ${detail}`,
          BASE_TIME - (99_000 - index)
        )
      );
    }

    const targetUser = makeUserMessage(
      session.id,
      'message-incident-history-target',
      ['Apply the scrubbed pagination and image-layout corrections.'],
      BASE_TIME - 80_000
    );
    messages.push(targetUser);
    for (let index = 0; index < 228; index += 1) {
      if (index === 223) {
        const imageUser = makeUserMessage(
          session.id,
          'message-incident-delayed-image-user',
          ['Verify the delayed image while its virtual row remounts.'],
          BASE_TIME - (79_000 - index)
        );
        imageUser.parts.push({
          id: 'message-incident-delayed-image-file',
          sessionID: session.id,
          messageID: imageUser.info.id,
          type: 'file',
          mime: 'image/svg+xml',
          filename: 'scrubbed-incident-image.svg',
          url: '/e2e/harness/incident-delayed-image.svg',
        });
        messages.push(imageUser);
        continue;
      }

      const detail = 'Scrubbed variable-height implementation detail. '.repeat((index % 7) * 2);
      messages.push(
        makeAssistantMessage(
          session.id,
          `message-incident-history-after-${index}`,
          targetUser.info.id,
          `Implementation step ${index}. ${detail}`,
          BASE_TIME - (79_000 - index)
        )
      );
    }

    openOnlySession(state, session, messages);
    return state;
  }

  if (name === 'mixed-small-transcript') {
    const session = makeSession(
      'session-mixed-small-transcript',
      'Small mixed transcript scroll stability',
      BASE_TIME - 500
    );
    const messages: MessageEntry[] = [];

    for (let index = 0; index < 18; index += 1) {
      const createdAt = BASE_TIME - (200 - index) * 1000;
      const user = makeUserMessage(
        session.id,
        `message-small-user-${index}`,
        [
          index % 4 === 0
            ? `Small-chat scroll check ${index}. ${'This prompt is intentionally taller than average. '.repeat(6)}`
            : `Small-chat prompt ${index}.`,
        ],
        createdAt
      );
      const assistant = makeCompletedAssistantMessageWithParts(
        session.id,
        `message-small-assistant-${index}`,
        user.info.id,
        createdAt + 1,
        [
          `### Mixed response ${index}`,
          '',
          `${'Non-virtualized scroll should not jump while wheel input is active. '.repeat(3 + (index % 5))}`,
          '',
          index % 5 === 0
            ? '```sh\nnpm run test:e2e -- e2e/tests/scroll.spec.ts\n```'
            : '- stable viewport',
        ].join('\n'),
        index % 6 === 0
          ? [
              makeTodoToolPart(
                session.id,
                `message-small-assistant-${index}`,
                `message-small-assistant-${index}-todo`,
                [
                  {
                    id: `small-todo-${index}`,
                    content: 'Keep scroll position under direct user control',
                    status: 'completed',
                    priority: 'high',
                  },
                ]
              ),
            ]
          : []
      );
      messages.push(user, assistant);
    }

    openOnlySession(state, session, messages);
    state.nextSequence = 395;
    return state;
  }

  if (name === 'heterogeneous-large-transcript') {
    const tallThinkingAnchor =
      new URLSearchParams(window.location.search).get('tallThinkingAnchor') === '1';
    const thinkingUnmountAnchor =
      new URLSearchParams(window.location.search).get('thinkingUnmountAnchor') === '1';
    const thinkingLastAnswer =
      new URLSearchParams(window.location.search).get('thinkingLastAnswer') === '1';
    const session = makeSession(
      'session-heterogeneous-large-transcript',
      'Chat scroll jitter and e2e regression tests',
      BASE_TIME - 500
    );
    const messages: MessageEntry[] = [];

    for (let index = 0; index < 120; index += 1) {
      const createdAt = BASE_TIME - (500 - index) * 1000;
      const terminalOnly = index % 20 === 2;
      const imageOnly = index % 20 === 7;
      const user = makeUserMessage(
        session.id,
        `message-heterogeneous-user-${index}`,
        terminalOnly
          ? [
              `[Selection from terminal zsh]\n\`\`\`text\n${Array.from(
                { length: index === 2 ? 1 : 30 },
                (_, line) => `virtualization verification line ${line + 1}`
              ).join('\n')}\n\`\`\``,
            ]
          : imageOnly
            ? []
            : [
                index % 9 === 0
                  ? `Investigate chat scroll jitter regression ${index}. Include browser reproduction details and acceptance criteria. ${'Keep the viewport stable while moving through earlier content. '.repeat(5)}`
                  : `Review scroll stability section ${index}.`,
              ],
        createdAt
      );
      if (imageOnly) {
        user.parts.push({
          id: `message-heterogeneous-user-${index}-image`,
          sessionID: session.id,
          messageID: user.info.id,
          type: 'file',
          mime: 'image/svg+xml',
          filename: `virtualization-${index}.svg`,
          url:
            'data:image/svg+xml,' +
            encodeURIComponent(
              '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="640"><rect width="320" height="640" fill="#3b82f6"/></svg>'
            ),
        });
      }
      messages.push(user);

      const firstAssistant = makeCompletedAssistantMessageWithParts(
        session.id,
        `message-heterogeneous-assistant-${index}-a`,
        user.info.id,
        createdAt + 1,
        [
          `## Diagnostic pass ${index}`,
          '',
          `This assistant turn intentionally varies height and content type for virtualized scrolling. ${'The row may be much taller than the default estimate. '.repeat(index % 7)}`,
          '',
          index === 101 && thinkingUnmountAnchor
            ? Array.from(
                { length: 900 },
                (_, line) => `${line + 1}. Giant trailing response line ${line + 1}.`
              ).join('\n')
            : index === 60 && tallThinkingAnchor
              ? Array.from(
                  { length: 60 },
                  (_, line) => `${line + 1}. Anchor line ${line + 1}.`
                ).join('\n')
              : index % 5 === 0
                ? '```ts\nexport function keepScrollStable() {\n  return true;\n}\n```'
                : '- measured row height should include padding',
        ].join('\n'),
        [
          ...((
            thinkingUnmountAnchor
              ? index <= 100 || (thinkingLastAnswer && index === 119)
              : index % 4 === 0
          )
            ? [
                makeReasoningPart(
                  session.id,
                  `message-heterogeneous-assistant-${index}-a`,
                  `message-heterogeneous-assistant-${index}-reasoning`,
                  `Reasoning through scroll anchoring and virtualization for section ${index}. ${'Anchor corrections must not fight user wheel input. '.repeat(3)}`,
                  createdAt + 1,
                  createdAt + 2
                ),
              ]
            : []),
          ...(index % 6 === 0
            ? [
                makeTodoToolPart(
                  session.id,
                  `message-heterogeneous-assistant-${index}-a`,
                  `message-heterogeneous-assistant-${index}-todo`,
                  [
                    {
                      id: `todo-${index}-1`,
                      content: 'Reproduce jitter in a heterogeneous long chat',
                      status: 'completed',
                      priority: 'high',
                    },
                    {
                      id: `todo-${index}-2`,
                      content: 'Add e2e regression coverage for large upward jumps',
                      status: 'in_progress',
                      priority: 'high',
                    },
                  ]
                ),
              ]
            : []),
        ]
      );
      if (index === 60 || (thinkingLastAnswer && index === 119)) {
        // Match live turns where completed reasoning precedes the final Markdown response.
        firstAssistant.parts = [...firstAssistant.parts.slice(1), firstAssistant.parts[0]!];
      }
      messages.push(firstAssistant);

      if (index % 3 === 0) {
        const finalAssistant = makeCompletedAssistantMessageWithParts(
          session.id,
          `message-heterogeneous-assistant-${index}-b`,
          user.info.id,
          createdAt + 3,
          [
            `Final answer ${index}`,
            '',
            `The fix should preserve user intent and avoid applying stale measurement anchors. ${'This text represents a final answer block in a multi-agent session. '.repeat(4 + (index % 5))}`,
            '',
            index % 12 === 0
              ? '- agent handoff summarized\n- tool output reviewed\n- regression covered'
              : 'Done.',
          ].join('\n'),
          index % 12 === 0
            ? [
                {
                  id: `message-heterogeneous-assistant-${index}-agent`,
                  sessionID: session.id,
                  messageID: `message-heterogeneous-assistant-${index}-b`,
                  type: 'agent',
                  name: 'explore',
                },
                {
                  id: `message-heterogeneous-assistant-${index}-subtask`,
                  sessionID: session.id,
                  messageID: `message-heterogeneous-assistant-${index}-b`,
                  type: 'subtask',
                  prompt: 'Inspect scroll code paths',
                  description: 'Explore virtualized message scrolling',
                  agent: 'explore',
                },
              ]
            : []
        );
        messages.push(finalAssistant);
      }
    }

    openOnlySession(state, session, messages);
    state.nextSequence = 400;
    return state;
  }

  if (name === 'thinking-expanded-virtualized-anchor') {
    const session = makeSession(
      'session-thinking-expanded-virtualized-anchor',
      'Expanded thinking virtualized anchor',
      BASE_TIME - 500
    );
    const messages: MessageEntry[] = [];
    for (let index = 0; index < 60; index += 1) {
      const user = makeUserMessage(
        session.id,
        `message-thinking-anchor-user-${index}`,
        [`Earlier prompt ${index}.`],
        BASE_TIME - (500 - index) * 1_000
      );
      messages.push(
        user,
        makeAssistantMessage(
          session.id,
          `message-thinking-anchor-assistant-${index}`,
          user.info.id,
          `Earlier response ${index}. ${'Measured transcript content. '.repeat(index % 4)}`,
          user.info.time.created + 1
        )
      );
    }

    const groupUser = makeUserMessage(
      session.id,
      'message-thinking-anchor-group-user',
      ['Investigate the expanded reasoning group.'],
      BASE_TIME - 100_000
    );
    messages.push(groupUser);
    const groupAssistant = makeAssistantMessage(
      session.id,
      'message-thinking-anchor-group-assistant',
      groupUser.info.id,
      '',
      BASE_TIME - 99_000
    );
    groupAssistant.parts = Array.from({ length: 9 }, (_, index) =>
      makeReasoningPart(
        session.id,
        groupAssistant.info.id,
        `${groupAssistant.info.id}-reasoning-${index}`,
        `Expanded reasoning detail ${index + 1}. ${'This block changes the offscreen group height. '.repeat(3)}`,
        groupAssistant.info.time.created + index,
        groupAssistant.info.time.created + index + 1
      )
    );
    messages.push(groupAssistant);

    for (let index = 0; index < 6; index += 1) {
      const user = makeUserMessage(
        session.id,
        `message-thinking-anchor-tail-user-${index}`,
        [`Later prompt ${index}.`],
        BASE_TIME - (80_000 - index)
      );
      messages.push(
        user,
        makeAssistantMessage(
          session.id,
          `message-thinking-anchor-tail-assistant-${index}`,
          user.info.id,
          `Later response ${index}. ${'The bottom viewport remains detached. '.repeat(2)}`,
          user.info.time.created + 1
        )
      );
    }

    openOnlySession(state, session, messages);
    return state;
  }

  if (name === 'huge-content-transcript') {
    const session = makeSession(
      'session-huge-content-transcript',
      'Huge content scroll size regression',
      BASE_TIME - 500
    );
    const messages: MessageEntry[] = [];

    for (let index = 0; index < 90; index += 1) {
      const createdAt = BASE_TIME - (500 - index) * 1000;
      const user = makeUserMessage(
        session.id,
        `message-huge-user-${index}`,
        [
          `Review huge-content section ${index}. The scrollbar size must match the transcript size.`,
        ],
        createdAt
      );
      const assistant = makeCompletedAssistantMessageWithParts(
        session.id,
        `message-huge-assistant-${index}`,
        user.info.id,
        createdAt + 1,
        [
          `## Huge section ${index}`,
          '',
          index === 46
            ? Array.from({ length: 16 }, (_, paragraphIndex) =>
                paragraphIndex % 2 === 0
                  ? `Mixed paragraph ${paragraphIndex + 1} stays short.`
                  : `Mixed paragraph ${paragraphIndex + 1}: ${'width reflow must preserve the same painted paragraph while earlier text wraps. '.repeat(12)}`
              ).join('\n\n')
            : Array.from(
                { length: 80 },
                (_, lineIndex) =>
                  `${index === 45 ? `${lineIndex + 1}. ` : ''}Line ${lineIndex} of section ${index}: virtual height estimation must account for large markdown content before this row is measured.`
              ).join('\n'),
          '',
          '```ts',
          `export const hugeSection${index} = true;`,
          '```',
        ].join('\n')
      );
      messages.push(user, assistant);
    }

    openOnlySession(state, session, messages);
    state.nextSequence = 405;
    return state;
  }

  if (name === 'multi-agent-streaming') {
    const session = makeSession(
      'session-multi-agent-streaming',
      'Multi-agent streaming scroll test',
      BASE_TIME - 300
    );
    const messages: MessageEntry[] = [];

    for (let index = 0; index < 4; index += 1) {
      const createdAt = BASE_TIME - (300 - index * 60) * 1000;
      const user = makeUserMessage(
        session.id,
        `message-multi-agent-user-${index}`,
        [
          `Investigate section ${index} and provide a comprehensive analysis with code examples. ${'Include detailed reasoning about the approach and potential edge cases. '.repeat(4)}`,
        ],
        createdAt
      );
      messages.push(user);

      const firstAssistant = makeCompletedAssistantMessageWithParts(
        session.id,
        `message-multi-agent-assistant-${index}-a`,
        user.info.id,
        createdAt + 1,
        [
          `## Analysis ${index}`,
          '',
          `Working through the approach for section ${index}. ${'This initial analysis covers the main algorithmic considerations and data flow patterns. '.repeat(6)}`,
          '',
          '```ts',
          `export function analyze${index}() {`,
          '  // Detailed implementation',
          '  return { result: true, confidence: 0.95 };',
          '}',
          '```',
        ].join('\n'),
        [
          makeReasoningPart(
            session.id,
            `message-multi-agent-assistant-${index}-a`,
            `message-multi-agent-assistant-${index}-a-reasoning`,
            `Let me think through the approach for section ${index}. ${'The key consideration is ensuring scroll stability when multiple agent responses exist. '.repeat(4)}`,
            createdAt + 1,
            createdAt + 3
          ),
          makeTodoToolPart(
            session.id,
            `message-multi-agent-assistant-${index}-a`,
            `message-multi-agent-assistant-${index}-a-todo`,
            [
              {
                id: `multi-todo-${index}-1`,
                content: `Analyze section ${index}`,
                status: 'completed',
                priority: 'high',
              },
              {
                id: `multi-todo-${index}-2`,
                content: 'Write test coverage',
                status: 'completed',
                priority: 'high',
              },
              {
                id: `multi-todo-${index}-3`,
                content: 'Review edge cases',
                status: 'completed',
                priority: 'medium',
              },
            ]
          ),
        ]
      );
      messages.push(firstAssistant);

      const finalAssistant = makeCompletedAssistantMessageWithParts(
        session.id,
        `message-multi-agent-assistant-${index}-b`,
        user.info.id,
        createdAt + 10,
        [
          `Final answer ${index}`,
          '',
          `The solution for section ${index} is complete. ${'This final response summarizes the key findings and provides the definitive implementation. '.repeat(8)}`,
          '',
          '- Finding 1: Scroll anchoring preserves position',
          '- Finding 2: Virtualization does not interfere with streaming',
          '- Finding 3: Auto-scroll re-engagement works correctly',
          '',
          `Conclusion: All ${index + 1} sections pass the regression suite.`,
        ].join('\n'),
        [
          {
            id: `message-multi-agent-assistant-${index}-b-agent`,
            sessionID: session.id,
            messageID: `message-multi-agent-assistant-${index}-b`,
            type: 'agent',
            name: 'build',
          },
        ]
      );
      messages.push(finalAssistant);
    }

    const streamingUser = makeUserMessage(
      session.id,
      'message-multi-agent-user-streaming',
      ['Now verify the scroll behavior during active streaming with all previous results visible.'],
      BASE_TIME
    );
    messages.push(streamingUser);

    const streamingAssistant: MessageEntry<AssistantMessage> = {
      info: {
        id: 'message-multi-agent-assistant-streaming',
        sessionID: session.id,
        role: 'assistant',
        time: { created: BASE_TIME + 1 },
        parentID: streamingUser.info.id,
        modelID: DEFAULT_MODEL_ID,
        providerID: DEFAULT_PROVIDER_ID,
        mode: 'primary',
        agent: 'build',
        path: { cwd: WORKSPACE_PATH, root: WORKSPACE_PATH },
        summary: false,
        cost: 0,
        tokens: { input: 32, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [
        {
          id: 'message-multi-agent-assistant-streaming-text-1',
          sessionID: session.id,
          messageID: 'message-multi-agent-assistant-streaming',
          type: 'text',
          text: 'Starting streaming response...',
        },
      ],
    };
    messages.push(streamingAssistant);

    openOnlySession(state, session, messages, { type: 'busy' });
    state.nextSequence = 500;
    return state;
  }

  if (name === 'rapid-streaming-jitter') {
    const session = makeSession(
      'session-rapid-streaming-jitter',
      'Rapid streaming jitter test',
      BASE_TIME - 200
    );
    const messages: MessageEntry[] = [];

    for (let index = 0; index < 48; index += 1) {
      const createdAt = BASE_TIME - (200 - index) * 1000;
      const user = makeUserMessage(
        session.id,
        `message-rapid-user-${index}`,
        [
          `Rapid jitter test prompt ${index}. ${index % 5 === 0 ? 'This is a taller prompt with extra text to vary heights. '.repeat(3) : ''}`,
        ],
        createdAt
      );
      const assistant = makeCompletedAssistantMessageWithParts(
        session.id,
        `message-rapid-assistant-${index}`,
        user.info.id,
        createdAt + 1,
        [
          `Response ${index}`,
          '',
          `${'Rapid jitter test content for scroll stability verification. '.repeat(2 + (index % 4))}`,
          index % 6 === 0 ? '```js\nconst test = true;\n```' : '- stable',
        ].join('\n')
      );
      messages.push(user, assistant);
    }

    const streamingUser = makeUserMessage(
      session.id,
      'message-rapid-user-streaming',
      ['Stream rapidly while at the bottom to exercise jitter resistance.'],
      BASE_TIME
    );
    messages.push(streamingUser);

    const streamingAssistant: MessageEntry<AssistantMessage> = {
      info: {
        id: 'message-rapid-assistant-streaming',
        sessionID: session.id,
        role: 'assistant',
        time: { created: BASE_TIME + 1 },
        parentID: streamingUser.info.id,
        modelID: DEFAULT_MODEL_ID,
        providerID: DEFAULT_PROVIDER_ID,
        mode: 'primary',
        agent: 'build',
        path: { cwd: WORKSPACE_PATH, root: WORKSPACE_PATH },
        summary: false,
        cost: 0,
        tokens: { input: 32, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [
        {
          id: 'message-rapid-assistant-streaming-text-1',
          sessionID: session.id,
          messageID: 'message-rapid-assistant-streaming',
          type: 'text',
          text: 'Starting...',
        },
      ],
    };
    messages.push(streamingAssistant);

    openOnlySession(state, session, messages, { type: 'busy' });
    state.nextSequence = 600;
    if (new URLSearchParams(window.location.search).get('secondBusySession') === '1') {
      const second = makeSession('session-rapid-second', 'Second busy session', BASE_TIME);
      const user = makeUserMessage(second.id, 'second-user', ['Continue working'], BASE_TIME);
      const reply = makeAssistantMessage(
        second.id,
        'second-assistant',
        user.info.id,
        'Starting...',
        BASE_TIME + 1
      );
      markAssistantInProgress(reply);
      state.sessions.push(second);
      state.sessionStatuses[second.id] = { type: 'busy' };
      state.messagesBySessionId[second.id] = [user, reply];
    }
    return state;
  }

  if (name === 'multi-agent-large-streaming') {
    const session = makeSession(
      'session-multi-agent-large-streaming',
      'Large multi-agent streaming scroll test',
      BASE_TIME - 600
    );
    const messages: MessageEntry[] = [];

    for (let index = 0; index < 25; index += 1) {
      const createdAt = BASE_TIME - (600 - index * 20) * 1000;
      const user = makeUserMessage(
        session.id,
        `message-mla-user-${index}`,
        [
          `Investigate section ${index} with detailed analysis. ${'Include reasoning about edge cases and potential issues. '.repeat(2 + (index % 3))}`,
        ],
        createdAt
      );
      messages.push(user);

      const firstAssistant = makeCompletedAssistantMessageWithParts(
        session.id,
        `message-mla-assistant-${index}-a`,
        user.info.id,
        createdAt + 1,
        [
          `## Analysis ${index}`,
          '',
          `Working through section ${index}. ${'This analysis covers algorithmic considerations and data flow patterns for scroll stability. '.repeat(3 + (index % 5))}`,
          '',
          index % 4 === 0
            ? '```ts\nexport function analyze() {\n  return { stable: true };\n}\n```'
            : '- measured row height',
        ].join('\n'),
        [
          ...(index % 3 === 0
            ? [
                makeReasoningPart(
                  session.id,
                  `message-mla-assistant-${index}-a`,
                  `message-mla-assistant-${index}-a-reasoning`,
                  `Reasoning through scroll anchoring for section ${index}. ${'Anchor corrections must not fight user wheel input. '.repeat(2)}`,
                  createdAt + 1,
                  createdAt + 2
                ),
              ]
            : []),
          ...(index % 5 === 0
            ? [
                makeTodoToolPart(
                  session.id,
                  `message-mla-assistant-${index}-a`,
                  `message-mla-assistant-${index}-a-todo`,
                  [
                    {
                      id: `mla-todo-${index}-1`,
                      content: `Analyze section ${index}`,
                      status: 'completed',
                      priority: 'high',
                    },
                    {
                      id: `mla-todo-${index}-2`,
                      content: 'Verify scroll stability',
                      status: 'completed',
                      priority: 'medium',
                    },
                  ]
                ),
              ]
            : []),
        ]
      );
      messages.push(firstAssistant);

      const finalAssistant = makeCompletedAssistantMessageWithParts(
        session.id,
        `message-mla-assistant-${index}-b`,
        user.info.id,
        createdAt + 5,
        [
          `Final answer ${index}`,
          '',
          `Solution for section ${index} is complete. ${'This final response summarizes key findings and provides the definitive implementation. '.repeat(4 + (index % 4))}`,
          '',
          '- Scroll anchoring preserves position',
          '- Virtualization does not interfere with streaming',
          `Conclusion: Section ${index} passes.`,
        ].join('\n'),
        index % 8 === 0
          ? [
              {
                id: `message-mla-assistant-${index}-b-agent`,
                sessionID: session.id,
                messageID: `message-mla-assistant-${index}-b`,
                type: 'agent',
                name: 'explore',
              },
            ]
          : []
      );
      messages.push(finalAssistant);
    }

    const streamingUser = makeUserMessage(
      session.id,
      'message-mla-user-streaming',
      ['Verify scroll behavior during active streaming with all previous agent results visible.'],
      BASE_TIME
    );
    messages.push(streamingUser);

    const streamingAssistant: MessageEntry<AssistantMessage> = {
      info: {
        id: 'message-mla-assistant-streaming',
        sessionID: session.id,
        role: 'assistant',
        time: { created: BASE_TIME + 1 },
        parentID: streamingUser.info.id,
        modelID: DEFAULT_MODEL_ID,
        providerID: DEFAULT_PROVIDER_ID,
        mode: 'primary',
        agent: 'build',
        path: { cwd: WORKSPACE_PATH, root: WORKSPACE_PATH },
        summary: false,
        cost: 0,
        tokens: { input: 32, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [
        {
          id: 'message-mla-assistant-streaming-text-1',
          sessionID: session.id,
          messageID: 'message-mla-assistant-streaming',
          type: 'text',
          text: 'Starting streaming response in large multi-agent session...',
        },
      ],
    };
    messages.push(streamingAssistant);

    openOnlySession(state, session, messages, { type: 'busy' });
    state.nextSequence = 700;
    return state;
  }

  state.nextSequence = 30;
  return state;
}

function getScenarioName(): ScenarioName {
  const value = new URLSearchParams(window.location.search).get('scenario');
  if (isScenarioName(value)) {
    return value;
  }
  return 'blank';
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function getSession(state: ScenarioState, id: string) {
  const session = state.sessions.find((item) => item.id === id);
  if (!session) throw new Error(`Unknown session: ${id}`);
  return session;
}

function getSessionTodos(state: ScenarioState, id: string): Todo[] {
  const messages = state.messagesBySessionId[id] || [];
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const message = messages[messageIndex]!;
    if (message.info.role !== 'assistant') continue;
    for (let partIndex = message.parts.length - 1; partIndex >= 0; partIndex -= 1) {
      const part = message.parts[partIndex]!;
      if (part.type !== 'tool' || !part.tool.toLowerCase().includes('todo')) continue;
      const stateRecord = asRecord(part.state);
      const todos =
        extractTodoPayload(stateRecord.input) || extractTodoPayload(stateRecord.metadata);
      if (todos) return todos;
      if (typeof stateRecord.output === 'string') {
        try {
          const outputTodos = extractTodoPayload(JSON.parse(stateRecord.output));
          if (outputTodos) return outputTodos;
        } catch {}
      }
    }
  }
  return [];
}

function persistHarnessMessageState(state: ScenarioState) {
  window.sessionStorage.setItem(
    PERSISTED_MESSAGE_STATE_KEY,
    JSON.stringify({
      scenarioName: state.scenarioName,
      messagesBySessionId: state.messagesBySessionId,
      nextSequence: state.nextSequence,
      sessionPermissionModes: state.storedState.sessionPermissionModes,
    })
  );
}

function restoreHarnessMessageState(state: ScenarioState) {
  const serialized = window.sessionStorage.getItem(PERSISTED_MESSAGE_STATE_KEY);
  if (!serialized) return;

  try {
    const persisted = asRecord(JSON.parse(serialized));
    if (persisted.scenarioName !== state.scenarioName) return;
    if (
      !persisted.messagesBySessionId ||
      typeof persisted.messagesBySessionId !== 'object' ||
      Array.isArray(persisted.messagesBySessionId)
    ) {
      return;
    }
    state.messagesBySessionId = persisted.messagesBySessionId as Record<string, MessageEntry[]>;
    if (
      typeof persisted.nextSequence === 'number' &&
      Number.isSafeInteger(persisted.nextSequence)
    ) {
      state.nextSequence = persisted.nextSequence;
    }
    const sessionPermissionModes = asRecord(persisted.sessionPermissionModes);
    if (sessionPermissionModes) {
      state.storedState.sessionPermissionModes = Object.fromEntries(
        Object.entries(sessionPermissionModes).filter((entry): entry is [string, PermissionMode] =>
          isPermissionMode(entry[1])
        )
      );
    }
  } catch {
    window.sessionStorage.removeItem(PERSISTED_MESSAGE_STATE_KEY);
  }
}

function normalizeMockPromptParts(
  rawParts: unknown[],
  sessionId: string,
  messageId: string,
  sequence: number
): Part[] {
  const parts: Part[] = [];
  for (const rawPart of rawParts) {
    const part = asRecord(rawPart);
    const id = `part-server-${sequence}-${parts.length + 1}`;
    if (part.type === 'text' && typeof part.text === 'string') {
      parts.push({
        id,
        sessionID: sessionId,
        messageID: messageId,
        type: 'text',
        text: part.text,
      });
      continue;
    }
    if (
      part.type === 'file' &&
      typeof part.mime === 'string' &&
      part.mime.length > 0 &&
      typeof part.url === 'string' &&
      part.url.length > 0
    ) {
      const filePart: Extract<Part, { type: 'file' }> = {
        id,
        sessionID: sessionId,
        messageID: messageId,
        type: 'file',
        mime: part.mime,
        url: part.url,
      };
      if (typeof part.filename === 'string') filePart.filename = part.filename;
      parts.push(filePart);
    }
  }
  return parts;
}

function appendMockPromptMessages(
  state: ScenarioState,
  sessionId: string,
  rawParts: unknown[],
  options: {
    providerID?: string;
    modelID?: string;
    variant?: string;
    agent?: string;
    messageID?: string;
  } = {}
) {
  const providerID = options.providerID || DEFAULT_PROVIDER_ID;
  const modelID = options.modelID || DEFAULT_MODEL_ID;
  const agent = options.agent || 'build';
  const createdAt = nextTimestamp(state);
  const userId = options.messageID || `message-user-${state.nextSequence}`;
  const assistantId = `message-assistant-${state.nextSequence}`;
  const parts = normalizeMockPromptParts(rawParts, sessionId, userId, state.nextSequence);
  const promptText =
    parts.find(
      (part): part is Extract<Part, { type: 'text' }> =>
        part.type === 'text' && !part.text.startsWith('[Working directory:')
    )?.text || 'Untitled request';
  const model: UserMessageModel = {
    providerID,
    modelID,
  };
  if (options.variant) model.variant = options.variant;
  const userMessage: MessageEntry = {
    info: {
      id: userId,
      sessionID: sessionId,
      role: 'user',
      time: { created: createdAt },
      agent,
      model,
    },
    parts,
  };
  const assistantMessage = makeAssistantMessage(
    sessionId,
    assistantId,
    userId,
    `Mock assistant response for: ${promptText}`,
    createdAt + 1
  );
  assistantMessage.info.providerID = providerID;
  assistantMessage.info.modelID = modelID;
  assistantMessage.info.agent = agent;
  if (options.variant) assistantMessage.info.variant = options.variant;

  state.messagesBySessionId[sessionId] = [
    ...(state.messagesBySessionId[sessionId] || []),
    userMessage,
    assistantMessage,
  ];

  return { userMessage, assistantMessage, createdAt };
}

function extractTodoPayload(value: unknown): Todo[] | null {
  if (Array.isArray(value)) {
    return value.map(normalizeTodo).filter((todo): todo is Todo => Boolean(todo));
  }
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  if (!record) return null;
  return extractTodoPayload(record.todos) || extractTodoPayload(record.items) || null;
}

function normalizeTodo(value: unknown): Todo | null {
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  if (!record) return null;
  const content = typeof record.content === 'string' ? record.content : '';
  if (!content) return null;
  return {
    content,
    status: typeof record.status === 'string' ? record.status : 'pending',
    priority: typeof record.priority === 'string' ? record.priority : 'medium',
  };
}

function isCoveredPermission(source: Record<string, unknown>, candidate: Record<string, unknown>) {
  return (
    source.sessionID === candidate.sessionID &&
    source.permission === candidate.permission &&
    source.title === candidate.title &&
    JSON.stringify(source.patterns || source.pattern || null) ===
      JSON.stringify(candidate.patterns || candidate.pattern || null) &&
    JSON.stringify(source.metadata || null) === JSON.stringify(candidate.metadata || null)
  );
}

function buildInitialState(state: ScenarioState): InitialWebviewState {
  const editorContext: EditorContext = {
    workspacePath: state.workspacePath,
    activeFile: null,
    selection: null,
    diagnostics: [],
  };
  if (NO_PROJECT) {
    editorContext.workspaceDirectory = state.workspacePath;
    editorContext.workspaceFolders = [];
  }
  if (new URLSearchParams(window.location.search).has('severalFolders')) {
    editorContext.workspaceFolders = [
      { name: 'varro', path: WORKSPACE_PATH },
      { name: 'api', path: API_WORKSPACE_PATH },
    ];
  }
  return {
    theme: THEME,
    serverStatus: { state: 'stopped' },
    editorContext,
    terminalSelection: null,
    droppedFiles: [],
    emptyStateLogoUri: '/assets/icon.png',
    showFileDiffs: state.showFileDiffs,
    // Problems context is off by default, as in VS Code; specs that need it pass `problems=1`.
    autoAttachProblems: new URLSearchParams(window.location.search).get('problems') === '1',
    followupModel: state.followups ? 'test/small' : undefined,
    defaultPermissionMode: 'default',
    chatEditorFontSize: 12,
    chatFontSize: 13,
    chatFontFamily: 'default',
    permissionAutomation: { owner: true, lease: 1 },
    sessionPermissionModes: state.storedState.sessionPermissionModes,
    pendingPermissions: state.initialPendingPermissions ?? state.pendingPermissions,
    pendingQuestions: [],
    recycleBinEntries: state.recycleBinEntries,
    pinnedSessionIds: state.pinnedSessionIds,
    ...(window as HarnessWindow).varroInitialStateOverrides,
  };
}

function dispatchToWebview(message: unknown) {
  const typed =
    message && typeof message === 'object' && 'type' in message
      ? (message as { type: string; payload?: unknown })
      : null;
  if (typed) {
    const dispatchedMessage: DispatchedMessage = { type: typed.type };
    if (typed.payload !== undefined) dispatchedMessage.payload = typed.payload;
    (window as HarnessWindow).__varroE2E?.dispatchedMessages?.push(dispatchedMessage);
  }
  window.postMessage(message, '*');
}

function replayServerEvent(
  state: ScenarioState,
  eventValue: unknown,
  projectedMessage?: MessageEntry
) {
  const event = asRecord(eventValue);
  const properties = asRecord(event.properties);
  const type = event.type;
  if (projectedMessage) {
    const sessionId = projectedMessage.info.sessionID;
    const messages = state.messagesBySessionId[sessionId];
    if (
      !messages ||
      properties.sessionID !== sessionId ||
      !String(type).startsWith('session.next.')
    ) {
      throw new Error('Native playback snapshot has invalid session routing');
    }
    const index = messages.findIndex((entry) => entry.info.id === projectedMessage.info.id);
    if (index < 0) messages.push(structuredClone(projectedMessage));
    else messages[index] = structuredClone(projectedMessage);
  }
  if (type === 'message.updated') {
    const info = asRecord(properties.info);
    const sessionId = typeof info.sessionID === 'string' ? info.sessionID : '';
    const messageId = typeof info.id === 'string' ? info.id : '';
    const messages = state.messagesBySessionId[sessionId];
    if (messages && messageId) {
      const existing = messages.find((entry) => entry.info.id === messageId);
      if (existing) existing.info = { ...existing.info, ...info } as Message;
      else if (info.role === 'user' || info.role === 'assistant') {
        messages.push({ info: info as Message, parts: [] });
      }
    }
  } else if (type === 'message.part.updated') {
    const part = properties.part as Part | undefined;
    if (part?.sessionID) {
      const message = state.messagesBySessionId[part.sessionID]?.find(
        (entry) => entry.info.id === part.messageID
      );
      if (message) {
        const index = message.parts.findIndex((candidate) => candidate.id === part.id);
        if (index < 0) message.parts.push(structuredClone(part));
        else message.parts[index] = structuredClone(part);
      }
    }
  } else if (type === 'message.part.delta') {
    const sessionId = typeof properties.sessionID === 'string' ? properties.sessionID : '';
    const messageId = typeof properties.messageID === 'string' ? properties.messageID : '';
    const partId = typeof properties.partID === 'string' ? properties.partID : '';
    const field = typeof properties.field === 'string' ? properties.field : '';
    const delta = typeof properties.delta === 'string' ? properties.delta : '';
    const part = state.messagesBySessionId[sessionId]
      ?.find((entry) => entry.info.id === messageId)
      ?.parts.find((candidate) => candidate.id === partId);
    if (part && field) {
      const mutablePart = part as unknown as Record<string, unknown>;
      mutablePart[field] =
        `${typeof mutablePart[field] === 'string' ? mutablePart[field] : ''}${delta}`;
    }
  } else if (type === 'message.part.removed') {
    const sessionId = typeof properties.sessionID === 'string' ? properties.sessionID : '';
    const messageId = typeof properties.messageID === 'string' ? properties.messageID : '';
    const partId = typeof properties.partID === 'string' ? properties.partID : '';
    const message = state.messagesBySessionId[sessionId]?.find(
      (entry) => entry.info.id === messageId
    );
    if (message) message.parts = message.parts.filter((part) => part.id !== partId);
  } else if (type === 'message.removed') {
    const sessionId = typeof properties.sessionID === 'string' ? properties.sessionID : '';
    const messageId = typeof properties.messageID === 'string' ? properties.messageID : '';
    if (state.messagesBySessionId[sessionId]) {
      state.messagesBySessionId[sessionId] = state.messagesBySessionId[sessionId].filter(
        (entry) => entry.info.id !== messageId
      );
    }
  } else if (type === 'session.status') {
    const sessionId = typeof properties.sessionID === 'string' ? properties.sessionID : '';
    if (sessionId && properties.status) {
      state.sessionStatuses[sessionId] = properties.status as SessionStatus;
    }
  }
  dispatchToWebview({ type: 'server/event', payload: eventValue });
}

function dispatchPostReadyMessage(message: unknown) {
  if (
    message &&
    typeof message === 'object' &&
    '__message' in message &&
    typeof (message as { __message: unknown })['__message'] !== 'undefined'
  ) {
    const scheduled = message as { __dispatchDelayMs?: unknown; __message: unknown };
    const delayMs =
      typeof scheduled['__dispatchDelayMs'] === 'number' ? scheduled['__dispatchDelayMs'] : 0;
    window.setTimeout(() => dispatchPostReadyMessage(scheduled['__message']), delayMs);
    return;
  }

  if (
    message &&
    typeof message === 'object' &&
    'type' in message &&
    (message.type === 'command/open-attention-sessions' || message.type === 'command/abort')
  ) {
    window.setTimeout(() => dispatchToWebview(message), 150);
    return;
  }

  dispatchToWebview(message);
}

function sendApiResponse(id: number, payload: { data?: unknown; error?: string }) {
  dispatchToWebview({
    type: 'api/response',
    payload: { id, ...payload },
  });
}

// The harness plays the extension host's role for Ralph orchestration: this
// localStorage key emulates the host's Memento persistence (the webview no
// longer reads it directly - it only mirrors `ralph/state` broadcasts).
const RALPH_RUNS_KEY = 'varro.ralph.runs';

type HarnessRalphRun = {
  config: {
    managerSessionId: string;
    workspaceDirectory: string | null;
    iterations: number;
    model?: unknown;
  };
  status: string;
  stopReason?: string;
  currentIteration: number;
  iterations: unknown[];
  updatedAt: number;
};

function readRalphRuns(): Record<string, HarnessRalphRun> {
  try {
    return JSON.parse(window.localStorage.getItem(RALPH_RUNS_KEY) || '{}');
  } catch {
    return {};
  }
}

function writeRalphRuns(runs: Record<string, HarnessRalphRun>) {
  window.localStorage.setItem(RALPH_RUNS_KEY, JSON.stringify(runs));
}

function broadcastRalphState() {
  const runs = readRalphRuns();
  dispatchToWebview({
    type: 'ralph/state',
    payload: {
      runs,
      activeIds: Object.keys(runs).filter((id) => runs[id]?.status === 'running'),
    },
  });
}

function mutateRalphRun(managerSessionId: string, mutate: (run: HarnessRalphRun) => void) {
  const runs = readRalphRuns();
  const run = runs[managerSessionId];
  if (run) {
    mutate(run);
    run.updatedAt = Date.now();
    writeRalphRuns(runs);
  }
  broadcastRalphState();
}

function getMessageCursor(state: ScenarioState, sessionId: string, end: number) {
  const boundaryKey = `${sessionId}\u0000${end}`;
  const existing = state.messageCursorTokensByBoundary.get(boundaryKey);
  if (existing) return existing;

  state.nextMessageCursorSequence += 1;
  const token = `msg_cursor_${state.nextMessageCursorSequence.toString(36).padStart(4, '0')}`;
  state.messageCursorTokensByBoundary.set(boundaryKey, token);
  state.messageCursorTargets.set(token, { sessionId, end });
  return token;
}

function resolveMessageCursor(state: ScenarioState, sessionId: string, token: string) {
  const target = state.messageCursorTargets.get(token);
  if (!target) throw new Error(`Unknown message cursor "${token}"`);
  if (target.sessionId !== sessionId) {
    throw new Error(
      `Message cursor "${token}" belongs to session "${target.sessionId}", not "${sessionId}"`
    );
  }
  return target.end;
}

let startupCatalogBurstAt: number | null = null;

function restoreProjectLookup() {
  projectLookup = 'working';
  dispatchToWebview({ type: 'session/catalog-invalidated' });
}
window.addEventListener('harness:restore-project-lookup', restoreProjectLookup);
window.addEventListener('harness:allow-project-lookup', () => {
  projectLookupWorks = true;
});

async function handleApiRequest(
  state: ScenarioState,
  method: string,
  rawPath: string,
  body: unknown
) {
  const url = new URL(rawPath, 'http://varro.test');
  const path = url.pathname;
  if (
    new URLSearchParams(window.location.search).has('sessionMoves') &&
    method === 'GET' &&
    /^\/session\/[^/]+(?:\/message)?$/.test(path)
  ) {
    const sessionId = decodeURIComponent(path.split('/')[2]!);
    const session = state.sessions.find((entry) => entry.id === sessionId);
    if (session?.transfer && url.searchParams.get('directory') !== session.directory)
      throw new Error('404 Session not found');
  }

  if (
    method === 'GET' &&
    /^\/varro\/session\/[^/]+\/diff-summary$/.test(path) &&
    new URLSearchParams(window.location.search).has('locationAlignment')
  ) {
    return {
      files: 0,
      additions: 0,
      deletions: 0,
      tokens: 0,
      durationMs: 358_000,
      activeStartedAt: null,
    };
  }

  if (method === 'POST' && /^\/varro\/session\/[^/]+\/followups$/.test(path) && state.followups) {
    const fixture = state.followups;
    const cacheOnly = asRecord(body).cacheOnly === true;
    const delayMs = cacheOnly ? fixture.cacheDelayMs : (fixture.generationDelayMs ?? 0);
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    return cacheOnly ? fixture.cached : (fixture.generated ?? fixture.cached);
  }

  if (method === 'POST' && path === '/varro/citation-symbols') {
    const request = asRecord(body);
    if (!Array.isArray(request.symbols)) throw new Error('Missing citation symbols');
    const delayMs = Number(new URLSearchParams(window.location.search).get('citationCheckDelayMs'));
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(delayMs, 2000)));
    const targets = new Map([
      ['loss_weights()', { path: `${WORKSPACE_PATH}/src/loss.py`, line: 12 }],
      ['stack_on_channel()', { path: `${WORKSPACE_PATH}/src/stack.py`, line: 56 }],
      ['CustomMultiTaskRLBenchEnv', { path: `${WORKSPACE_PATH}/src/env.py`, line: 78 }],
    ]);
    // soft_updates has ambiguous definitions in this fixture and must remain code.
    return request.symbols.map((value) =>
      typeof value === 'string' ? (targets.get(value) ?? null) : null
    );
  }

  if (method === 'POST' && path === '/varro/citation-paths') {
    const request = asRecord(body);
    const paths = request.paths;
    if (!Array.isArray(paths)) throw new Error('Missing citation paths');
    const search = new URLSearchParams(window.location.search);
    const delayMs = Number(search.get('citationCheckDelayMs'));
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(delayMs, 2000)));
    const directory = typeof request.directory === 'string' ? request.directory : WORKSPACE_PATH;
    // Scenarios can name more absolute paths that no longer exist, such as moved chat files.
    const missingPaths = new Set(search.getAll('missingPath'));
    // Scenario citations represent existing fixture files except explicitly missing references.
    return paths.map((value) => {
      if (
        typeof value !== 'string' ||
        /(?:^|[/\\])missing-file\.ts$/.test(value) ||
        missingPaths.has(value)
      )
        return null;
      const normalized = normalizePath(value);
      if (isAbsolutePath(normalized)) return normalized;
      return decodeURIComponent(new URL(normalized, `file://${directory}/`).pathname).replace(
        /\/$/,
        ''
      );
    });
  }

  if (method === 'GET' && /^\/session\/[^/]+\/child-task-controls$/.test(path)) {
    const id = decodeURIComponent(path.split('/')[2]!);
    const parentID = state.sessions.find((session) => session.id === id)?.parentID ?? null;
    return {
      parentID,
      stopChild: Boolean(parentID),
      backgroundEligible:
        Boolean(parentID) && new URLSearchParams(window.location.search).has('childTaskBackground'),
    };
  }

  const backgroundRoute = path.match(
    /^\/session\/([^/]+)\/background-process(?:\/([^/]+)\/output)?$/
  );
  if (method === 'GET' && /^\/session\/[^/]+\/goal$/.test(path)) {
    const capture = (window as HarnessWindow).varroPlaybackCapture;
    return capture?.session.id === decodeURIComponent(path.split('/')[2]!)
      ? (capture.goal ?? null)
      : null;
  }
  if (method === 'GET' && backgroundRoute) {
    const fixture = (window as HarnessWindow).varroBackgroundProcessFixture;
    if (!fixture || fixture.sessionID !== decodeURIComponent(backgroundRoute[1]!)) return [];
    if (!backgroundRoute[2]) return structuredClone(fixture.processes);
    const id = decodeURIComponent(backgroundRoute[2]);
    if (!fixture.processes.some((process) => process.id === id)) throw new Error('Process removed');
    const output = fixture.output[id] ?? '';
    const start = url.searchParams.has('cursor')
      ? Number(url.searchParams.get('cursor'))
      : Math.max(0, output.length - BACKGROUND_OUTPUT_CHUNK_BYTES);
    const end = Math.min(start + BACKGROUND_OUTPUT_CHUNK_BYTES, output.length);
    return {
      output: output.slice(start, end),
      cursor: end,
      size: output.length,
      truncated: start > 0 && !url.searchParams.has('cursor'),
    };
  }

  const backgroundMutation = path.match(/^\/session\/([^/]+)\/background-process\/([^/]+)$/);
  if (backgroundMutation && (method === 'PATCH' || method === 'DELETE')) {
    const fixture = (window as HarnessWindow).varroBackgroundProcessFixture;
    const id = decodeURIComponent(backgroundMutation[2]!);
    const process = fixture?.processes.find((candidate) => candidate.id === id);
    if (!fixture || fixture.sessionID !== decodeURIComponent(backgroundMutation[1]!) || !process)
      throw new Error('Background process not found');
    if (method === 'DELETE')
      fixture.processes = fixture.processes.filter((candidate) => candidate.id !== id);
    else {
      const service = asRecord(body)?.service;
      if (typeof service !== 'boolean') throw new Error('Service must be a boolean');
      process.service = service;
    }
    const services = fixture.processes.filter(
      (candidate) => candidate.status === 'running' && candidate.service
    ).length;
    const awaited = fixture.processes.find(
      (candidate) => candidate.status === 'running' && !candidate.service
    );
    state.sessionStatuses[fixture.sessionID] = awaited
      ? {
          type: 'busy',
          background: true,
          backgroundCommand: awaited.command,
          backgroundServices: services || undefined,
        }
      : { type: 'idle', backgroundServices: services || undefined };
    dispatchToWebview({
      type: 'server/event',
      payload: {
        type: 'session.status',
        properties: {
          sessionID: fixture.sessionID,
          status: { ...state.sessionStatuses[fixture.sessionID]!, backgroundServices: services },
        },
      },
    });
    return true;
  }

  const startupOptions = new URLSearchParams(window.location.search);
  if (
    projectLookup === 'failing' &&
    method === 'GET' &&
    ['/session', '/session/status', '/question', '/permission'].includes(path)
  )
    throw new Error('Project list unavailable');
  if (
    startupOptions.has('startupBackgroundPending') &&
    method === 'GET' &&
    [
      '/mcp',
      '/lsp',
      '/provider/auth',
      '/experimental/workspace/status',
      '/varro/session-trash',
    ].includes(path)
  ) {
    // Model optional status that never settles without touching a live backend.
    return new Promise<never>(() => {});
  }

  if (method === 'GET' && path === '/global/health') {
    if (
      startupOptions.has('startupHealthRetry') &&
      state.requests.filter((request) => request.path === '/global/health').length === 1
    )
      return { healthy: false };
    if (state.healthFailuresRemaining > 0) {
      state.healthFailuresRemaining -= 1;
      throw new Error('offline');
    }
    return { healthy: true, version: 'e2e' };
  }

  if (method === 'GET' && path === '/session') {
    const search = url.searchParams.get('search')?.toLowerCase();
    if (startupOptions.has('sparseHistory') && search === '*') {
      const continuation = url.searchParams.get('continuation');
      if (!continuation) return { items: [], hasMore: false, continuation: 1 };
      const item = {
        ...makeSession(`older-${continuation}`, `Older session ${continuation}`, Date.now()),
        directory: `${WORKSPACE_PATH}/src`,
      };
      return continuation === '1'
        ? { items: [item], hasMore: true, continuation: 2 }
        : { items: [item], hasMore: false };
    }
    const rootsOnly = url.searchParams.get('roots') === 'true';
    const archivedOnly = url.searchParams.get('archivedOnly') === 'true';
    const limit = Number(url.searchParams.get('limit'));
    const sessions = state.sessions.filter(
      (session) =>
        (projectLookup === 'folder-only'
          ? [WORKSPACE_PATH, API_WORKSPACE_PATH].includes(session.directory)
          : worktreeHistoryScope === 'project' || session.directory === WORKSPACE_PATH) &&
        (!rootsOnly || !session.parentID) &&
        (!archivedOnly || session.time.archived != null) &&
        (!search || session.title.toLowerCase().includes(search))
    );
    if (Number.isSafeInteger(limit) && limit > 0) {
      if (startupOptions.has('olderSessions') && !archivedOnly && limit > 100)
        await new Promise<void>((resolve) => deferredHistoryRequestResolves.push(resolve));
      return {
        items: sessions.slice(0, limit),
        hasMore: sessions.length > limit,
        folderOnly: projectLookup === 'folder-only' ? true : undefined,
      };
    }
    return sessions;
  }

  if (method === 'GET' && path === '/varro/session-trash') {
    return state.recycleBinEntries;
  }

  if (method === 'POST' && path === '/varro/local-image') {
    // Deterministic local media response; never read the host filesystem in the harness.
    await new Promise<void>((resolve) => window.setTimeout(resolve, 350));
    const canvas = document.createElement('canvas');
    const original = asRecord(body)?.original === true;
    canvas.width = original ? 960 : 384;
    canvas.height = original ? 540 : 216;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas unavailable');
    context.fillStyle = '#4080c0';
    context.fillRect(0, 0, canvas.width, canvas.height);
    return {
      url: canvas.toDataURL('image/png'),
      path: `${WORKSPACE_PATH}/chart.png`,
      mime: 'image/png',
    };
  }

  if (method === 'POST' && path === '/varro/remote-image') {
    // Deterministic host response only. This fixture never contacts the supplied URL.
    await new Promise<void>((resolve) => window.setTimeout(resolve, 300));
    if (String(asRecord(body)?.url).endsWith('.svg')) {
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24"><path fill="none" stroke="#888" stroke-width="1.5" d="M12 20V4m0 0l6 6m-6-6l-6 6"/></svg>';
      return { url: `data:image/svg+xml;base64,${btoa(svg)}`, hostname: 'images.example' };
    }
    const canvas = document.createElement('canvas');
    canvas.width = 384;
    canvas.height = 216;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas unavailable');
    context.fillStyle = '#4080c0';
    context.fillRect(0, 0, canvas.width, canvas.height);
    return { url: canvas.toDataURL('image/webp'), hostname: 'images.example' };
  }

  if (method === 'GET' && path === '/varro/workspace-problems') {
    return {
      total: 2,
      diagnostics: [
        {
          path: `${WORKSPACE_PATH}/playwright.config.ts`,
          line: 1,
          severity: 'error',
          message: 'Missing playwright dependency',
        },
        {
          path: `${WORKSPACE_PATH}/src/other.ts`,
          line: 9,
          severity: 'warning',
          message: 'Unused workspace variable',
        },
      ],
    };
  }

  if (startupOptions.has('sparseHistory') && path === '/varro/session-history-scope') {
    if (url.searchParams.has('options'))
      return { nested: url.searchParams.has('older') ? true : null, worktree: false };
    return { scope: method === 'POST' ? asRecord(body)?.scope : 'directory', git: true };
  }
  if (
    startupOptions.has('worktreeGroups') &&
    method === 'POST' &&
    path === '/varro/session-history-scope'
  ) {
    worktreeHistoryScope = String(asRecord(body)?.scope);
    return { scope: worktreeHistoryScope, git: true, projectID: 'project-varro' };
  }
  if (method === 'POST' && path === '/varro/session-history-folder-only') {
    if (projectLookup === 'failing') projectLookup = 'folder-only';
    return projectLookup === 'folder-only';
  }
  if (method === 'GET' && path === '/varro/session-history-scope') {
    if (projectLookup !== 'working') {
      if (!projectLookupWorks) throw new Error('Project list unavailable');
      restoreProjectLookup();
    }
    if (historyScopeFailures > 0 && !url.searchParams.has('options')) {
      historyScopeFailures -= 1;
      throw new Error('OpenCode request timed out');
    }
    if (startupOptions.has('worktreeGroups')) {
      return url.searchParams.has('options')
        ? { nested: false, worktree: true }
        : { scope: worktreeHistoryScope, git: true, projectID: 'project-varro' };
    }
    if (url.searchParams.get('options') === 'true') return { nested: false, worktree: false };
    return { scope: 'directory', git: true };
  }

  if (method === 'GET' && path === '/session/status') {
    const fixture = (window as HarnessWindow).varroBackgroundProcessFixture;
    const count =
      fixture?.processes.filter((process) => process.service && process.status === 'running')
        .length ?? 0;
    if (fixture && count > 0) {
      const current = state.sessionStatuses[fixture.sessionID];
      const type = current?.type === 'busy' ? 'busy' : 'idle';
      return {
        ...state.sessionStatuses,
        [fixture.sessionID]: { ...current, type, backgroundServices: count },
      };
    }
    return state.sessionStatuses;
  }

  if (
    startupOptions.has('startupCatalogEvents') &&
    method === 'GET' &&
    (path === '/agent' || path === '/config/providers')
  ) {
    // A freshly launched server emits catalog events in waves while its first
    // workspace requests run; each event starts a newer routing load mid-flight.
    if (startupCatalogBurstAt === null) {
      startupCatalogBurstAt = Date.now();
      setTimeout(() => {
        dispatchToWebview({ type: 'server/event', payload: { type: 'integration.updated' } });
      }, 20);
      setTimeout(() => {
        dispatchToWebview({ type: 'server/event', payload: { type: 'models-dev.refreshed' } });
      }, 200);
    }
    if (Date.now() - startupCatalogBurstAt < 400)
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
  }

  if (method === 'GET' && path === '/agent') {
    return state.agents;
  }

  if (method === 'GET' && path === '/command') {
    if (
      startupOptions.has('startupCatalogFailure') &&
      !startupOptions.has('startupCatalogRecovered')
    )
      throw new Error('Command catalog unavailable');
    if (new URLSearchParams(window.location.search).get('skillCommand') === '1') {
      return [{ name: 'control', template: 'Check machines', source: 'skill' }];
    }
    if (new URLSearchParams(window.location.search).get('goalCommand') === '1') {
      return [{ name: 'goal', template: '', source: 'command', hints: ['objective'] }];
    }
    if (new URLSearchParams(window.location.search).get('nativeCommand') === '1') {
      return [{ name: 'audit', source: 'command', description: '', template: '', hints: [] }];
    }
    return [];
  }

  if (
    method === 'POST' &&
    state.scenarioName === 'free-model-setup' &&
    path === '/provider/openai/oauth/authorize'
  ) {
    return {
      method: 'auto',
      url: 'https://example.test/sign-in',
      instructions: 'Sign in with your browser.',
      paste: true,
    };
  }
  if (method === 'GET' && state.scenarioName === 'free-model-setup') {
    if (path === '/provider/auth')
      return {
        openai: [
          { type: 'oauth', id: 'chatgpt-browser', label: 'Codex browser' },
          { type: 'api', label: 'API key' },
        ],
      };
    if (path === '/provider') return { all: providers, default: {}, connected: [] };
    if (path === '/model/default') return { providerID: 'opencode', modelID: 'public-chat' };
  }

  if (method === 'GET' && path === '/config/providers') {
    return {
      providers: state.providers,
      default: state.providerDefaults,
    };
  }

  if (
    method === 'GET' &&
    path === '/varro/opencode-config' &&
    new URLSearchParams(window.location.search).get('commitModel') === '1'
  ) {
    return {
      smallModel: null,
      agentModels: {},
      commitMessageModel: { providerID: DEFAULT_PROVIDER_ID, modelID: DEFAULT_MODEL_ID },
      autoApproveModel: null,
    };
  }

  if (method === 'GET' && path === '/model/default') {
    return { providerID: DEFAULT_PROVIDER_ID, modelID: DEFAULT_MODEL_ID };
  }

  if (method === 'GET' && path === '/mcp') {
    return state.mcpStatus;
  }

  if (method === 'GET' && path === '/lsp') {
    return state.lspStatus;
  }

  if (new URLSearchParams(window.location.search).has('manyIntegrations')) {
    const globalPath = '/home/user/.config/opencode/opencode.json';
    const globalRules = MANY_SKILLS_DISABLED.map((pattern) => ({
      permission: 'skill',
      pattern,
      action: 'deny',
    }));
    if (method === 'DELETE' && path === VARRO_API_ENDPOINTS.skill) {
      const id = asRecord(body)?.id;
      if (typeof id !== 'string' || !MANY_SKILLS.some(([name]) => name === id))
        throw new Error('Invalid skill deletion fixture request');
      deletedSkillIds.add(id);
      return true;
    }
    if (method === 'GET' && path === '/skill') {
      return MANY_SKILLS.filter(([name]) => !deletedSkillIds.has(name)).map(
        ([name, description]) => ({
          name,
          description,
          location: name.includes(':')
            ? `skill://${name}/SKILL.md`
            : `/home/user/.config/opencode/skills/${name}/SKILL.md`,
        })
      );
    }
    if (method === 'GET' && path === VARRO_API_ENDPOINTS.openCodeConfigPermissions) {
      return {
        targetPath: '/workspace/opencode.json',
        projectRules: [],
        inheritedSources: [{ path: globalPath, rules: globalRules, scope: 'global' }],
        effectiveRules: globalRules,
      };
    }
    if (method === 'GET' && path === VARRO_API_ENDPOINTS.openCodeGlobalPermissions) {
      return { targetPath: globalPath, rules: globalRules, supportsPatterns: false };
    }
  }

  const mcpAuth = path.match(/^\/mcp\/([^/]+)\/auth(?:\/(callback))?$/);
  if (mcpAuth && method === 'DELETE') {
    const name = decodeURIComponent(mcpAuth[1]!);
    loggedOutMcpNames.add(name);
    state.mcpStatus[name] = { status: 'needs_auth' };
    return { success: true };
  }
  if (mcpAuth && method === 'POST') {
    const name = decodeURIComponent(mcpAuth[1]!);
    if (mcpAuth[2] === 'callback') {
      if (asRecord(body)?.code !== 'test-oauth-code') throw new Error('Invalid test OAuth code');
      state.mcpStatus[name] = { status: 'connected' };
      loggedOutMcpNames.delete(name);
      return state.mcpStatus[name];
    }
    const started = {
      authorizationUrl: 'https://mcp.example.com/authorize',
      oauthState: 'test-state',
    };
    return new URLSearchParams(window.location.search).has('mcpPaste')
      ? { ...started, paste: true }
      : started;
  }

  if (path === VARRO_API_ENDPOINTS.mcpConfigOpen && method === 'POST') return true;
  if (path === VARRO_API_ENDPOINTS.mcpConfig && method === 'DELETE') {
    const request = asRecord(body);
    const defaults = state.mcpDefaults;
    if (
      !defaults ||
      typeof request?.name !== 'string' ||
      (request.scope !== 'global' && request.scope !== 'project')
    )
      throw new Error('Invalid MCP deletion fixture request');
    const { scope, name } = request;
    const other = scope === 'global' ? 'project' : 'global';
    const target = Object.hasOwn(defaults[scope], name) ? defaults[scope] : defaults[other];
    if (!Object.hasOwn(target, name)) throw new Error('MCP server is not configured');
    delete target[name];
    defaults.effective = { ...defaults.global, ...defaults.project };
    // Keep status stale until reload, as a running OpenCode server can.
    return structuredClone(defaults);
  }
  if (path === VARRO_API_ENDPOINTS.mcpConfig && method === 'POST') {
    const bodyRecord = asRecord(body);
    if (
      !state.mcpDefaults ||
      typeof bodyRecord?.json !== 'string' ||
      (bodyRecord.scope !== 'global' && bodyRecord.scope !== 'project')
    )
      throw new Error('Invalid MCP import fixture request');
    const { servers } = parseMcpConfigSnippet(
      bodyRecord.json,
      typeof bodyRecord.name === 'string' ? bodyRecord.name : undefined
    );
    const target = state.mcpDefaults[bodyRecord.scope];
    if (Object.keys(servers).some((name) => Object.hasOwn(target, name)))
      throw new Error('MCP server is already configured in this scope');
    for (const [name, server] of Object.entries(servers)) {
      target[name] = server.disabled !== true && server.enabled !== false;
      state.mcpStatus[name] = { status: 'disabled' };
    }
    state.mcpDefaults.effective = { ...state.mcpDefaults.global, ...state.mcpDefaults.project };
    return structuredClone(state.mcpDefaults);
  }
  if (path === VARRO_API_ENDPOINTS.mcpDefaults) {
    if (!state.mcpDefaults) {
      const global = Object.fromEntries(
        Object.entries(state.mcpStatus).map(([name, status]) => [
          name,
          status.status === 'connected',
        ])
      );
      state.mcpDefaults = { global, project: {}, effective: { ...global }, editable: true };
      const oauthServers = Object.keys(state.mcpStatus).filter(
        (name) => name === 'atlassian' || name === 'figma'
      );
      if (oauthServers.length) state.mcpDefaults.oauthServers = oauthServers;
    }
    if (method === 'POST') {
      const update = asRecord(body);
      if (
        typeof update?.name !== 'string' ||
        !Object.hasOwn(state.mcpStatus, update.name) ||
        (update.scope !== 'global' && update.scope !== 'project') ||
        (typeof update.enabled !== 'boolean' && update.enabled !== null)
      )
        throw new Error('Invalid MCP default update');
      if (
        update.enabled === null ||
        (update.scope === 'project' && state.mcpDefaults.global[update.name] === update.enabled)
      )
        delete state.mcpDefaults.project[update.name];
      else state.mcpDefaults[update.scope][update.name] = update.enabled;
      state.mcpDefaults.effective = { ...state.mcpDefaults.global, ...state.mcpDefaults.project };
    }
    return structuredClone(state.mcpDefaults);
  }

  if (method === 'GET' && path === '/question') {
    return state.questions;
  }

  if (method === 'GET' && path === '/permission') {
    return state.pendingPermissions;
  }

  if (method === 'POST' && path === '/varro/permission/judge') {
    const decision =
      new URLSearchParams(window.location.search).get('judge') === 'ask' ? 'ask' : 'allow';
    return { decision, reason: `Harness judge returned ${decision}.` };
  }

  if (method === 'GET' && path === '/vcs/status') {
    return [];
  }

  if (method === 'POST' && /\/mcp\/[^/]+\/(connect|disconnect)$/.test(path)) {
    const match = path.match(/^\/mcp\/([^/]+)\/(connect|disconnect)$/);
    const name = match ? decodeURIComponent(match[1]!) : null;
    const action = match?.[2];
    if (name && state.mcpStatus[name]) {
      if (action === 'connect') {
        state.mcpStatus[name] = {
          status:
            loggedOutMcpNames.has(name) || state.mcpStatus[name]?.status === 'needs_auth'
              ? 'needs_auth'
              : 'connected',
        };
      } else {
        state.mcpStatus[name] = { status: 'disabled' };
      }
    }
    dispatchToWebview({
      type: 'server/event',
      payload: { type: 'mcp.tools.changed' },
    });
    return true;
  }

  if (method === 'GET' && path === '/varro/provider-limit') {
    if (state.persistedActiveSessionId === 'session-usage-limit') {
      return {
        providerID: url.searchParams.get('providerID') || 'openai',
        modelID: url.searchParams.get('modelID') || 'gpt-4.1',
        status: 'available',
        source: 'provider',
        checkedAt: Date.now(),
        note: 'Provider usage window exhausted in mock scenario.',
        usageLimitResets: {
          availableCount: 2,
          credits: [
            {
              title: 'Full reset',
              expiresAt: BASE_TIME + 7 * 24 * 60 * 60 * 1000,
            },
            {
              title: 'Full reset',
              expiresAt: BASE_TIME + 21 * 24 * 60 * 60 * 1000,
            },
          ],
        },
        windows: [
          {
            id: 'messages',
            label: 'Messages',
            unit: 'messages',
            remaining: 0,
            limit: 40,
            resetAt: BASE_TIME + 45_000,
          },
        ],
      };
    }
    return {
      providerID: url.searchParams.get('providerID') || DEFAULT_PROVIDER_ID,
      modelID: url.searchParams.get('modelID') || DEFAULT_MODEL_ID,
      status: 'unsupported',
      source: 'opencode',
      checkedAt: Date.now(),
      note: 'Provider limits are not mocked in e2e.',
    };
  }

  if (method === 'POST' && path === '/varro/plan/open') {
    const payload = asRecord(body);
    if (typeof payload.content === 'string') {
      state.planOpenRequests.push(payload.content);
    }
    return { path: `${state.workspacePath}/PLAN.md` };
  }

  if (method === 'POST' && path === '/session') {
    const payload = asRecord(body);
    const createdAt = nextTimestamp(state);
    const sessionId = `session-${state.nextSequence}`;
    const title =
      typeof payload.title === 'string' && payload.title.trim().length > 0
        ? payload.title.trim()
        : `Mock Session ${state.sessions.length + 1}`;
    const session: Session = {
      id: sessionId,
      projectID: 'project-varro',
      directory: state.workspacePath,
      title,
      parentID: typeof payload.parentID === 'string' ? payload.parentID : undefined,
      version: '1',
      time: {
        created: createdAt,
        updated: createdAt,
      },
      permission: Array.isArray(payload.permission)
        ? (payload.permission as Session['permission'])
        : undefined,
    };
    state.sessions = [session, ...state.sessions];
    state.messagesBySessionId[session.id] = [];
    state.sessionStatuses[session.id] = { type: 'idle' };
    return session;
  }

  const skillCommandMatch = path.match(/^\/session\/([^/]+)\/command$/);
  if (skillCommandMatch && method === 'POST') {
    const capture = (window as HarnessWindow).varroPlaybackCapture;
    const payload = asRecord(body);
    const sessionID = decodeURIComponent(skillCommandMatch[1]!);
    if (capture?.goal && capture.session.id === sessionID && payload.command === 'goal') {
      const action = payload.arguments;
      if (action !== 'pause' && action !== 'resume' && action !== 'clear')
        throw new Error('Unexpected goal control');
      capture.goal =
        action === 'clear'
          ? null
          : {
              ...capture.goal,
              status: action === 'pause' ? 'paused' : 'active',
              updatedAt: Date.now(),
            };
      dispatchToWebview({
        type: 'server/event',
        payload: { type: 'session.goal.updated', properties: { sessionID, goal: capture.goal } },
      });
      return undefined;
    }
  }
  if (
    skillCommandMatch &&
    method === 'POST' &&
    (new URLSearchParams(window.location.search).get('skillCommand') === '1' ||
      new URLSearchParams(window.location.search).get('goalCommand') === '1')
  ) {
    if (new URLSearchParams(window.location.search).get('skillCommandFailure') === '1') {
      throw new Error('Skill command rejected');
    }
    if (new URLSearchParams(window.location.search).get('goalCommandFailure') === '1') {
      throw new Error('Goal command rejected');
    }
    const sessionId = decodeURIComponent(skillCommandMatch[1]!);
    const payload = asRecord(body);
    const message = makeUserMessage(
      sessionId,
      `command-user-${state.nextSequence}`,
      [`/${String(payload.command)} ${String(payload.arguments)}`],
      nextTimestamp(state)
    );
    state.messagesBySessionId[sessionId] = [
      ...(state.messagesBySessionId[sessionId] ?? []),
      message,
    ];
    return payload.command === 'goal' ? undefined : message;
  }

  const activationMatch = path.match(/^\/varro\/session\/([^/]+)\/activate$/);
  if (activationMatch && method === 'POST') {
    return getSession(state, decodeURIComponent(activationMatch[1]!));
  }

  const permissionModeMatch = path.match(/^\/varro\/session\/([^/]+)\/permission-mode$/);
  if (permissionModeMatch && method === 'POST') {
    const sessionId = decodeURIComponent(permissionModeMatch[1]!);
    const mode = asRecord(body).mode;
    if (!isPermissionMode(mode)) throw new Error('Invalid permission mode request');
    const session = getSession(state, sessionId);
    session.permission = getSessionPermissionRulesForMode(mode, 'update');
    session.time.updated = nextTimestamp(state);
    const modes = { ...state.storedState.sessionPermissionModes, [sessionId]: mode };
    state.storedState.sessionPermissionModes = modes;
    persistHarnessMessageState(state);
    dispatchToWebview({ type: 'permission-modes/sync', payload: { modes } });
    return session;
  }

  const sessionMatch = path.match(/^\/session\/([^/]+)$/);
  if (sessionMatch && method === 'GET') {
    return getSession(state, decodeURIComponent(sessionMatch[1]!));
  }

  if (sessionMatch && method === 'DELETE') {
    const sessionId = decodeURIComponent(sessionMatch[1]!);
    const root = state.sessions.find((item) => item.id === sessionId);
    if (!root) return true;
    const hidden = new Set<string>();
    const pending = [sessionId];
    while (pending.length > 0) {
      const current = pending.pop();
      if (!current || hidden.has(current)) continue;
      hidden.add(current);
      for (const session of state.sessions) {
        if (session.parentID === current) pending.push(session.id);
      }
    }
    state.recycleBinEntries = [
      {
        rootID: sessionId,
        deletedAt: Date.now(),
        expiresAt: Date.now() + 24 * 60 * 60 * 1000,
        root: { ...root },
        sessions: state.sessions.filter((item) => hidden.has(item.id)).map((item) => ({ ...item })),
      },
      ...state.recycleBinEntries.filter((entry) => entry.rootID !== sessionId),
    ];
    state.sessions = state.sessions.filter((item) => !hidden.has(item.id));
    return true;
  }

  const reorderPinMatch = path.match(/^\/varro\/session\/([^/]+)\/reorder-pin$/);
  if (reorderPinMatch && method === 'POST') {
    const sourceId = decodeURIComponent(reorderPinMatch[1]!);
    const targetIndex = state.pinnedSessionIds.indexOf(String(asRecord(body)?.targetSessionID));
    const pinned = state.pinnedSessionIds.filter((id) => id !== sourceId);
    pinned.splice(targetIndex, 0, sourceId);
    state.pinnedSessionIds = pinned;
    return pinned;
  }

  if (method === 'POST' && path.match(/^\/varro\/session-trash\/[^/]+\/restore$/)) {
    const match = path.match(/^\/varro\/session-trash\/([^/]+)\/restore$/);
    const rootID = match ? decodeURIComponent(match[1]!) : null;
    const entry = rootID ? state.recycleBinEntries.find((item) => item.rootID === rootID) : null;
    if (!entry) return false;
    state.recycleBinEntries = state.recycleBinEntries.filter((item) => item.rootID !== rootID);
    state.sessions = [
      ...entry.sessions.map((session) => ({ ...session })),
      ...state.sessions,
    ].toSorted((left, right) => right.time.updated - left.time.updated);
    return true;
  }

  if (method === 'DELETE' && path.match(/^\/varro\/session-trash\/[^/]+\/delete$/)) {
    const match = path.match(/^\/varro\/session-trash\/([^/]+)\/delete$/);
    const rootID = match ? decodeURIComponent(match[1]!) : null;
    const entry = rootID ? state.recycleBinEntries.find((item) => item.rootID === rootID) : null;
    if (!entry || asRecord(body)?.deletedAt !== entry.deletedAt) return false;
    state.recycleBinEntries = state.recycleBinEntries.filter((item) => item.rootID !== rootID);
    for (const session of entry.sessions) {
      delete state.messagesBySessionId[session.id];
      delete state.sessionStatuses[session.id];
    }
    return true;
  }

  if (method === 'DELETE' && path === '/varro/session-trash') {
    const requested = asRecord(asRecord(body)?.deletedAt);
    const removed = state.recycleBinEntries.filter(
      (entry) => requested?.[entry.rootID] === entry.deletedAt
    );
    for (const entry of removed) {
      for (const session of entry.sessions) {
        delete state.messagesBySessionId[session.id];
        delete state.sessionStatuses[session.id];
      }
    }
    state.recycleBinEntries = state.recycleBinEntries.filter((entry) => !removed.includes(entry));
    return removed.map((entry) => entry.rootID);
  }

  const partMatch = path.match(/^\/session\/([^/]+)\/message\/([^/]+)\/part\/([^/]+)$/);
  if (DEFER_PARTS_MS !== null && partMatch && method === 'GET') {
    const [sessionId, messageId, partId] = partMatch.slice(1).map(decodeURIComponent);
    await new Promise((resolve) => setTimeout(resolve, Number(DEFER_PARTS_MS)));
    return structuredClone(
      state.messagesBySessionId[sessionId!]
        ?.find((entry) => entry.info.id === messageId)
        ?.parts.find((part) => part.id === partId)
    );
  }

  const messageMatch = path.match(/^\/session\/([^/]+)\/message$/);
  if (messageMatch && method === 'GET') {
    const sessionId = decodeURIComponent(messageMatch[1]!);
    await (window as HarnessWindow).__varroE2E?.transcriptReplyGate;
    const stalePromptSnapshot = state.stalePromptMessageSnapshotBySessionId[sessionId];
    let messages = state.messagesBySessionId[sessionId] || [];
    if (stalePromptSnapshot) {
      delete state.stalePromptMessageSnapshotBySessionId[sessionId];
      messages = stalePromptSnapshot;
    }
    const windowed = new URLSearchParams(window.location.search).get('windowed') === '1';
    if (!windowed) {
      if (DEFER_PARTS_MS === null) return messages;
      return messages.map((entry) => ({
        ...entry,
        parts: entry.parts.map((part) => projectDeferredPart({ ...part })),
      }));
    }

    const before = url.searchParams.get('before');
    const options = new URLSearchParams(window.location.search);
    const configuredPageSize =
      (before === null && Number(options.get('firstMessagePageSize'))) ||
      Number(options.get('messagePageSize'));
    const limit = Math.max(1, configuredPageSize || Number(url.searchParams.get('limit')) || 50);
    if (before === null) {
      state.latestMessageRequestCounts[sessionId] =
        (state.latestMessageRequestCounts[sessionId] ?? 0) + 1;
    }
    const requestedEnd =
      before === null ? messages.length : resolveMessageCursor(state, sessionId, before);
    if (
      before !== null &&
      new URLSearchParams(window.location.search).get('deferHistory') === '1'
    ) {
      await new Promise<void>((resolve) => deferredHistoryRequestResolves.push(resolve));
    }
    const end = Math.max(0, Math.min(messages.length, requestedEnd));
    const start = Math.max(0, end - limit);
    const omitLatestCursor =
      before === null &&
      new URLSearchParams(window.location.search).get('omitReopenedLatestCursor') === '1' &&
      (state.latestMessageRequestCounts[sessionId] ?? 0) > 1;
    const result: MessagePage = {
      items: messages.slice(start, end),
    };
    if (start > 0 && !omitLatestCursor) {
      result.nextCursor = getMessageCursor(state, sessionId, start);
    }
    return result;
  }

  const deleteMessageMatch = path.match(/^\/session\/([^/]+)\/message\/([^/]+)$/);
  if (deleteMessageMatch && method === 'DELETE') {
    const sessionId = decodeURIComponent(deleteMessageMatch[1]!);
    const messageId = decodeURIComponent(deleteMessageMatch[2]!);
    const messages = state.messagesBySessionId[sessionId] || [];
    const nextMessages = messages.filter((message) => message.info.id !== messageId);
    if (nextMessages.length === messages.length) return false;
    state.messagesBySessionId[sessionId] = nextMessages;
    persistHarnessMessageState(state);
    return true;
  }

  const todoMatch = path.match(/^\/session\/([^/]+)\/todo$/);
  if (todoMatch && method === 'GET') {
    return getSessionTodos(state, decodeURIComponent(todoMatch[1]!));
  }

  const diffMatch = path.match(/^\/session\/([^/]+)\/diff$/);
  if (diffMatch && method === 'GET') {
    return [];
  }

  const v2PromptMatch = path.match(/^\/api\/session\/([^/]+)\/prompt$/);
  if (v2PromptMatch && method === 'POST') {
    const sessionId = decodeURIComponent(v2PromptMatch[1]!);
    const payload = asRecord(body);
    const prompt = asRecord(payload.prompt);
    const promptText = typeof prompt.text === 'string' ? prompt.text : 'Untitled request';
    const { createdAt } = appendMockPromptMessages(
      state,
      sessionId,
      promptText.split('\n').map((text) => ({ type: 'text', text }))
    );
    const session = getSession(state, sessionId);
    session.time.updated = createdAt + 1;
    if (!session.title.trim()) {
      session.title = promptText.slice(0, 60);
    }
    if (state.sessionStatuses[sessionId]?.type === 'busy') {
      state.sessionStatuses[sessionId] = { type: 'busy' };
    } else {
      state.sessionStatuses[sessionId] = { type: 'idle' };
    }
    persistHarnessMessageState(state);
    return null;
  }

  const promptMatch = path.match(/^\/session\/([^/]+)\/prompt_async$/);
  if (promptMatch && method === 'POST') {
    const sessionId = decodeURIComponent(promptMatch[1]!);
    const payload = asRecord(body);
    const simulateQueuedSteerHandoff =
      new URLSearchParams(window.location.search).get('queuedSteerHandoff') === '1';
    if (simulateQueuedSteerHandoff) {
      await new Promise((resolve) => window.setTimeout(resolve, 100));
    }
    const simulateStalePromptSync =
      new URLSearchParams(window.location.search).get('stalePromptSync') === '1';
    if (simulateStalePromptSync) {
      state.stalePromptMessageSnapshotBySessionId[sessionId] = [
        ...(state.messagesBySessionId[sessionId] || []),
      ];
    }
    const rawParts = Array.isArray(payload.parts) ? payload.parts : [];
    const textParts = rawParts
      .map((part) => asRecord(part))
      .filter((part) => part.type === 'text')
      .map((part) => String(part.text || ''));
    const promptText =
      textParts.find((text) => !text.startsWith('[Working directory:')) || 'Untitled request';
    const model = asRecord(payload.model);
    const providerID =
      typeof model.providerID === 'string' && model.providerID
        ? model.providerID
        : DEFAULT_PROVIDER_ID;
    const modelID =
      typeof model.modelID === 'string' && model.modelID ? model.modelID : DEFAULT_MODEL_ID;
    const variant = typeof payload.variant === 'string' ? payload.variant : undefined;
    const agent = typeof payload.agent === 'string' && payload.agent ? payload.agent : 'build';
    const { userMessage, assistantMessage, createdAt } = appendMockPromptMessages(
      state,
      sessionId,
      rawParts,
      {
        providerID,
        modelID,
        variant,
        agent,
        messageID: typeof payload.messageID === 'string' ? payload.messageID : undefined,
      }
    );
    const assistantId = assistantMessage.info.id;
    if (userMessage.info.role === 'user' && typeof payload.followupTitle === 'string') {
      userMessage.info.followupTitle = payload.followupTitle;
    }
    if (simulateStalePromptSync) {
      dispatchToWebview({
        type: 'server/event',
        payload: { type: 'message.updated', properties: { info: userMessage.info } },
      });
      window.setTimeout(() => {
        for (const part of userMessage.parts) {
          dispatchToWebview({
            type: 'server/event',
            payload: { type: 'message.part.updated', properties: { part } },
          });
        }
      }, 50);
    }

    if (
      agent === 'plan' ||
      (/\b(plan|planning mode|implementation plan|rollout plan)\b/i.test(promptText) &&
        !/^Implement the plan from your last response/i.test(promptText))
    ) {
      assistantMessage.info.agent = 'plan';
      assistantMessage.info.providerID = 'z-ai';
      assistantMessage.info.modelID = 'glm-5.1';
      assistantMessage.info.variant = variant || 'balanced';
      assistantMessage.parts = [
        makeReasoningPart(
          sessionId,
          assistantId,
          `${assistantId}-reasoning-1`,
          'Evaluating the scope and sequencing the work into a concrete plan.',
          createdAt + 1,
          createdAt + 2
        ),
        makeTextPart(
          sessionId,
          assistantId,
          `${assistantId}-text-1`,
          [
            '# Plan',
            '',
            '1. Confirm the current harness and seed realistic providers and models.',
            '2. Capture the permission request path with a bash command that asks by default.',
            '3. Verify sticky prompt overlap handling with a long conversation.',
          ].join('\n')
        ),
      ];
      assistantMessage.info.tokens = {
        input: 96,
        output: 210,
        reasoning: 48,
        cache: { read: 0, write: 0 },
      };
    }

    const session = getSession(state, sessionId);
    if (
      (session.permission ?? DEFAULT_PERMISSION_RULES).some(
        (rule) => rule.permission === 'bash' && rule.pattern === '*' && rule.action === 'ask'
      ) &&
      /\b(opencode(?:\s+|.*\s)--version|get opencode version|bash)\b/i.test(promptText)
    ) {
      const permissionRequest = {
        id: `permission-bash-${state.nextSequence}`,
        permission: 'bash',
        type: 'bash',
        pattern: ['opencode --version'],
        sessionID: sessionId,
        messageID: assistantId,
        title: 'Allow running opencode --version?',
        metadata: {
          command: 'opencode --version',
          providerID,
          modelID,
        },
        patterns: ['opencode --version'],
        time: { created: createdAt + 2 },
      };
      state.pendingPermissions = [...state.pendingPermissions, permissionRequest];
      dispatchToWebview({
        type: 'server/event',
        payload: {
          type: 'permission.asked',
          properties: permissionRequest,
        },
      });
    }

    session.time.updated = createdAt + 1;
    if (!session.title.trim()) {
      session.title = promptText.slice(0, 60);
    }
    if (state.sessionStatuses[sessionId]?.type === 'busy') {
      state.sessionStatuses[sessionId] = { type: 'busy' };
    } else {
      state.sessionStatuses[sessionId] = { type: 'idle' };
    }
    if (simulateQueuedSteerHandoff) {
      state.messagesBySessionId[sessionId] = (state.messagesBySessionId[sessionId] || []).filter(
        (entry) => entry.info.id !== assistantId
      );
    }
    persistHarnessMessageState(state);
    if (simulateStalePromptSync) {
      await new Promise((resolve) => window.setTimeout(resolve, 100));
    }
    return null;
  }

  const permissionMatch = path.match(/^\/session\/([^/]+)\/permissions\/([^/]+)$/);
  if (permissionMatch && method === 'POST') {
    const sessionId = decodeURIComponent(permissionMatch[1]!);
    const permissionId = decodeURIComponent(permissionMatch[2]!);
    const payload = asRecord(body);
    const response = payload.response;
    if (response !== 'once' && response !== 'always' && response !== 'reject') {
      throw new Error('Invalid permission response');
    }
    state.permissionResponses.push({ sessionId, permissionId, response });
    state.pendingPermissions = state.pendingPermissions.filter((item) => item.id !== permissionId);
    return true;
  }

  const permissionReplyMatch = path.match(/^\/permission\/([^/]+)\/reply$/);
  if (permissionReplyMatch && method === 'POST') {
    const permissionId = decodeURIComponent(permissionReplyMatch[1]!);
    const payload = asRecord(body);
    const response = payload.reply;
    if (response !== 'once' && response !== 'always' && response !== 'reject') {
      throw new Error('Invalid permission response');
    }
    const source = state.pendingPermissions.find((item) => item.id === permissionId);
    const sessionId = typeof source?.sessionID === 'string' ? source.sessionID : '';
    const coveredIds =
      source && response !== 'once'
        ? state.pendingPermissions
            .filter((item) => isCoveredPermission(source, item))
            .map((item) => String(item.id))
        : [permissionId];
    state.permissionResponses.push({ sessionId, permissionId, response });
    state.pendingPermissions = state.pendingPermissions.filter(
      (item) => !coveredIds.includes(String(item.id))
    );
    for (const id of coveredIds) {
      dispatchToWebview({
        type: 'server/event',
        payload: {
          type: 'permission.replied',
          properties: { permissionID: id, sessionID: sessionId },
        },
      });
    }
    if (
      state.scenarioName === 'subagent-permissions' &&
      permissionId === 'permission-child-verification'
    ) {
      const childAssistant = state.messagesBySessionId[sessionId]?.find(
        (entry) => entry.info.id === 'message-child-permission-assistant'
      );
      const part = childAssistant?.parts.find((item) => item.id === 'tool-child-permission-1');
      if (
        childAssistant?.info.role === 'assistant' &&
        part?.type === 'tool' &&
        part.state.status === 'running'
      ) {
        const completedPart: Part = {
          ...part,
          state: {
            status: 'completed',
            input: part.state.input,
            output: 'Child verification completed.',
            title: part.state.title ?? '',
            metadata: part.state.metadata ?? {},
            time: { start: part.state.time.start, end: Date.now() },
          },
        };
        childAssistant.parts[childAssistant.parts.indexOf(part)] = completedPart;
        childAssistant.info.time.completed = Date.now();
        childAssistant.info.finish = 'stop';
        state.sessionStatuses[sessionId] = { type: 'idle' };
        state.sessionStatuses['session-parent-permissions'] = { type: 'idle' };
        dispatchToWebview({
          type: 'server/event',
          payload: { type: 'message.part.updated', properties: { part: completedPart } },
        });
        dispatchToWebview({
          type: 'server/event',
          payload: { type: 'message.updated', properties: { info: childAssistant.info } },
        });
        for (const completedSessionId of [sessionId, 'session-parent-permissions']) {
          dispatchToWebview({
            type: 'server/event',
            payload: {
              type: 'session.status',
              properties: { sessionID: completedSessionId, status: { type: 'idle' } },
            },
          });
        }
      }
    }
    if (
      state.scenarioName === 'returning-linked-permission' &&
      permissionId === 'permission-returning-1'
    ) {
      const assistant = state.messagesBySessionId[sessionId]?.find(
        (entry) => entry.info.id === 'message-returning-permission-assistant'
      );
      for (const partId of ['tool-returning-activity-1', 'tool-returning-permission-1']) {
        const partIndex = assistant?.parts.findIndex((part) => part.id === partId) ?? -1;
        const part = partIndex >= 0 ? assistant?.parts[partIndex] : undefined;
        if (
          !assistant ||
          partIndex < 0 ||
          part?.type !== 'tool' ||
          part.state.status !== 'running'
        ) {
          continue;
        }
        const completedPart: Part = {
          ...part,
          state: {
            status: 'completed',
            input: part.state.input,
            output: '',
            title: part.state.title ?? '',
            metadata: part.state.metadata ?? {},
            time: { start: part.state.time.start, end: Date.now() },
          },
        };
        assistant.parts[partIndex] = completedPart;
        dispatchToWebview({
          type: 'server/event',
          payload: { type: 'message.part.updated', properties: { part: completedPart } },
        });
      }
      window.setTimeout(() => {
        const permission = {
          id: 'permission-returning-2',
          permission: 'bash',
          sessionID: sessionId,
          title: 'Allow removing the temporary sandbox?',
          metadata: { command: 'rm -rf /tmp/varro-sandbox' },
          time: { created: BASE_TIME - 3_800 },
        };
        state.pendingPermissions = [permission];
        dispatchToWebview({
          type: 'server/event',
          payload: { type: 'permission.asked', properties: permission },
        });
      }, 10);
    }
    return true;
  }

  const rejectQuestionMatch = path.match(/^\/question\/([^/]+)\/reject$/);
  if (rejectQuestionMatch && method === 'POST') {
    const requestId = decodeURIComponent(rejectQuestionMatch[1]!);
    state.questions = state.questions.filter((item) => item.id !== requestId);
    return true;
  }

  const replyQuestionMatch = path.match(/^\/question\/([^/]+)\/reply$/);
  if (replyQuestionMatch && method === 'POST') {
    const requestId = decodeURIComponent(replyQuestionMatch[1]!);
    state.questions = state.questions.filter((item) => item.id !== requestId);
    return true;
  }

  const updateSessionMatch = path.match(/^\/session\/([^/]+)$/);
  if (updateSessionMatch && method === 'PATCH') {
    const sessionId = decodeURIComponent(updateSessionMatch[1]!);
    const payload = asRecord(body);
    const session = getSession(state, sessionId);
    const { archived } = asRecord(payload.time);
    if (typeof archived === 'number') session.time.archived = archived;
    if (archived === null) delete session.time.archived;
    if (typeof payload.title === 'string') {
      session.title = payload.title;
    }
    if (payload.metadata && typeof payload.metadata === 'object') {
      session.metadata = asRecord(payload.metadata);
    }
    if (Array.isArray(payload.permission)) {
      session.permission = payload.permission as Session['permission'];
    }
    session.time.updated = nextTimestamp(state);
    return session;
  }

  const revertMatch = path.match(/^\/session\/([^/]+)\/(revert|unrevert)$/);
  if (revertMatch && method === 'POST' && state.scenarioName === 'session-playback') {
    const session = getSession(state, decodeURIComponent(revertMatch[1]!));
    if (revertMatch[2] === 'unrevert') delete session.revert;
    else session.revert = { messageID: String(asRecord(body).messageID) };
    session.time.updated = nextTimestamp(state);
    return structuredClone(session);
  }

  const todoMarkMatch = path.match(/^\/varro\/session\/([^/]+)\/todo$/);
  if (todoMarkMatch && method === 'POST') {
    return asRecord(body).todo ? [decodeURIComponent(todoMarkMatch[1]!)] : [];
  }

  if (/(\/abort|\/revert|\/summarize)$/.test(path) && method === 'POST') {
    return true;
  }

  throw new Error(`Unhandled mock API route: ${method} ${rawPath}`);
}

function installBridge(state: ScenarioState) {
  const harnessWindow = window as HarnessWindow;
  const { varroExtensionHost } = harnessWindow;
  if (varroExtensionHost) {
    harnessWindow.__sendToExtension = (message: unknown) =>
      varroExtensionHost(message as WebviewMessage);
    return;
  }
  harnessWindow.__sendToExtension = async (message: unknown) => {
    const type = asRecord(message).type;
    if (typeof type !== 'string') {
      return;
    }

    const webviewMessage = message as WebviewMessage;

    switch (webviewMessage.type) {
      case 'starters/watch': {
        const { path, watchId } = webviewMessage.payload;
        if (harnessWindow.__varroE2E) harnessWindow.__varroE2E.starterWatchId = watchId;
        if (path && !new URLSearchParams(window.location.search).has('deferStarters')) {
          dispatchToWebview({
            type: 'starters/update',
            payload: {
              path,
              watchId,
              empty: false,
              changed: false,
              branch: null,
              defaultBranch: null,
            },
          });
        }
        return;
      }
      case 'dictation/request':
        dispatchToWebview({
          type: 'dictation/result',
          payload: {
            requestId: webviewMessage.payload.requestId,
            available: false,
            running: false,
            state: 'idle',
          },
        });
        return;
      case 'api/request': {
        const { id, method, path, body } = webviewMessage.payload;
        state.requests.push({ method, path, body });
        // Leave the simulated browser handoff pending until the user cancels.
        if (state.scenarioName === 'free-model-setup' && path === '/provider/openai/oauth/callback')
          return;
        try {
          const data = await handleApiRequest(state, method, path, body);
          sendApiResponse(id, { data });
        } catch (error) {
          sendApiResponse(id, {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      }
      case 'ready':
        dispatchToWebview({
          type: 'server/status',
          payload: state.readyStatus || { state: 'running', url: 'mock://opencode' },
        });
        dispatchToWebview({
          type: 'theme/update',
          payload: { theme: THEME },
        });
        dispatchToWebview({
          type: 'context/update',
          payload: buildInitialState(state).editorContext,
        });
        queueMicrotask(() => {
          const dispatch = () => {
            for (const msg of state.postReadyMessages) {
              dispatchPostReadyMessage(msg);
            }
          };
          if (
            state.scenarioName === 'dispose-during-start' &&
            new URLSearchParams(window.location.search).has('holdStartup')
          ) {
            harnessWindow.__varroE2E!.releaseStartup = dispatch;
          } else {
            dispatch();
          }
        });
        return;
      case 'queued-messages/claim':
        queueMicrotask(() => {
          dispatchToWebview({
            type: 'queued-messages/claim-result',
            payload: {
              ...webviewMessage.payload,
              granted: true,
              lease: 1,
            },
          });
        });
        return;
      case 'queued-messages/release':
        return;
      case 'vscode/open-external':
        state.externalUrls.push(webviewMessage.payload.url);
        return;
      case 'terminal/run':
        {
          const terminalCommand: TerminalCommand = {
            command: webviewMessage.payload.command,
          };
          if (webviewMessage.payload.title) terminalCommand.title = webviewMessage.payload.title;
          harnessWindow.__varroE2E?.terminalCommands?.push(terminalCommand);
        }
        return;
      case 'vscode/open-settings':
        harnessWindow.__varroE2E?.settingsQueries?.push(webviewMessage.payload.query || '');
        return;
      case 'server/restart':
        if (harnessWindow.__varroE2E) {
          harnessWindow.__varroE2E.serverRestartCount =
            (harnessWindow.__varroE2E.serverRestartCount || 0) + 1;
        }
        return;
      case 'files/pick':
        if (harnessWindow.__varroE2E) {
          harnessWindow.__varroE2E.filePickCount =
            (harnessWindow.__varroE2E.filePickCount || 0) + 1;
        }
        return;
      case 'files/search': {
        const query = webviewMessage.payload.query.trim().toLowerCase();
        const requestId = webviewMessage.payload.requestId;
        const limit =
          typeof webviewMessage.payload.limit === 'number' ? webviewMessage.payload.limit : 12;
        const files = state.workspaceFiles
          .filter((file) => {
            if (!query) return true;
            return (
              file.relativePath.toLowerCase().includes(query) ||
              file.path.toLowerCase().includes(query)
            );
          })
          .slice(0, limit)
          .map((file) => ({ ...file }));
        dispatchToWebview({
          type: 'files/search-results',
          payload: { requestId, query: webviewMessage.payload.query, files },
        });
        return;
      }
      case 'terminal-selection/clear':
      case 'files/clear':
      case 'files/remove':
      case 'context/request':
      case 'webview/focus':
      case 'log':
      case 'files/drop':
      case 'files/drop-content':
      case 'file/read':
      case 'config/update':
        return;
      case 'ralph/sync': {
        const runs = readRalphRuns();
        for (const [id, run] of Object.entries(webviewMessage.payload.legacyRuns || {})) {
          if (!runs[id]) runs[id] = run as unknown as HarnessRalphRun;
        }
        writeRalphRuns(runs);
        broadcastRalphState();
        return;
      }
      case 'ralph/start': {
        const runs = readRalphRuns();
        const config = webviewMessage.payload.config;
        runs[config.managerSessionId] = {
          config,
          status: 'running',
          currentIteration: 0,
          iterations: [],
          updatedAt: Date.now(),
        };
        writeRalphRuns(runs);
        broadcastRalphState();
        return;
      }
      case 'ralph/stop':
        mutateRalphRun(webviewMessage.payload.managerSessionId, (run) => {
          run.status = 'stopped';
          run.stopReason = 'manual_stop';
        });
        return;
      case 'ralph/pause':
        mutateRalphRun(webviewMessage.payload.managerSessionId, (run) => {
          run.status = 'paused';
          delete run.stopReason;
        });
        return;
      case 'ralph/resume':
        mutateRalphRun(webviewMessage.payload.managerSessionId, (run) => {
          if (run.status === 'incomplete') run.config.iterations += 5;
          run.status = 'running';
          delete run.stopReason;
        });
        return;
      case 'ralph/update-model':
        mutateRalphRun(webviewMessage.payload.managerSessionId, (run) => {
          run.config.model = webviewMessage.payload.model;
        });
        return;
      case 'session/export':
        harnessWindow.__varroE2E?.exportSessionIds?.push(webviewMessage.payload.sessionId);
        return;
      case 'vscode/open':
        {
          const openTarget: OpenTarget = {
            path: webviewMessage.payload.path,
          };
          if (typeof webviewMessage.payload.line === 'number') {
            openTarget.line = webviewMessage.payload.line;
          }
          if (typeof webviewMessage.payload.kind === 'string') {
            openTarget.kind = webviewMessage.payload.kind;
          }
          harnessWindow.__varroE2E?.openTargets?.push(openTarget);
        }
        if (typeof webviewMessage.payload.requestId === 'number') {
          const status = /(?:^|[/\\])missing-file\.ts$/.test(webviewMessage.payload.path)
            ? 'unavailable'
            : 'opened';
          queueMicrotask(() => {
            window.postMessage(
              {
                type: 'vscode/open-result',
                payload: { requestId: webviewMessage.payload.requestId, status },
              },
              '*'
            );
          });
        }
        return;
      default:
        return;
    }
  };
}

function expandScenarioActivityGroups(
  state: ScenarioState,
  getAssistantActivityGroupMap: AssistantActivityGroupMapBuilder
) {
  const groupKeys = new Set<string>();
  for (const messages of Object.values(state.messagesBySessionId)) {
    for (const groups of getAssistantActivityGroupMap(messages).values()) {
      for (const group of groups) groupKeys.add(group.key);
    }
  }
  for (const key of groupKeys) {
    if (getMessageBlockExpanded(key) !== true) setMessageBlockExpanded(key, true);
  }
}

function setUpHarness() {
  const scenarioName = getScenarioName();
  const scenarioState = createScenarioState(scenarioName);
  const harnessWindow = window as HarnessWindow;
  const previousScenarioName = window.sessionStorage.getItem('varro.e2eScenario');
  const shouldResetStorage = previousScenarioName !== scenarioName;
  const workspaceIdentity = normalizeWorkspaceIdentity(scenarioState.workspacePath);
  const viewStorageSuffix = workspaceIdentity ? `:${workspaceIdentity}` : '';

  if (shouldResetStorage) {
    window.sessionStorage.removeItem(PERSISTED_MESSAGE_STATE_KEY);
    window.localStorage.clear();
    // Fixtures default to V1, so hide its upgrade recommendation unless a spec asks for it.
    if (new URLSearchParams(window.location.search).get('v1Migration') !== '1') {
      window.localStorage.setItem(
        'varro.v1MigrationWarningDismissal',
        JSON.stringify(packageJson.version.split('.').slice(0, 2).join('.'))
      );
    }
    if (scenarioState.persistedActiveSessionId && !scenarioState.storedState.lastOpenedView) {
      persistRecentSessionView(scenarioState);
    }
    if (scenarioState.persistedActiveSessionId) {
      window.localStorage.setItem(
        `varro.lastActiveSessionId${viewStorageSuffix}`,
        JSON.stringify(scenarioState.persistedActiveSessionId)
      );
    }
    if (scenarioState.storedState.sessionSelectedAgents) {
      window.localStorage.setItem(
        'varro.sessionSelectedAgents',
        JSON.stringify(scenarioState.storedState.sessionSelectedAgents)
      );
    }
    if (scenarioState.storedState.sessionSelectedMcps) {
      window.localStorage.setItem(
        'varro.sessionSelectedMcps',
        JSON.stringify(scenarioState.storedState.sessionSelectedMcps)
      );
    }
    if (scenarioState.storedState.sessionPermissionModes) {
      window.localStorage.setItem(
        'varro.sessionPermissionModes',
        JSON.stringify(scenarioState.storedState.sessionPermissionModes)
      );
    }
    if (scenarioState.storedState.lastSeenSessions) {
      window.localStorage.setItem(
        'varro.lastSeenSessions',
        JSON.stringify(scenarioState.storedState.lastSeenSessions)
      );
    }
    if (scenarioState.storedState.lastOpenedView) {
      window.localStorage.setItem(
        `varro.lastOpenedView${viewStorageSuffix}`,
        JSON.stringify(scenarioState.storedState.lastOpenedView)
      );
    }
    if (scenarioState.storedState.ralphRuns) {
      window.localStorage.setItem(
        'varro.ralph.runs',
        JSON.stringify(scenarioState.storedState.ralphRuns)
      );
    }
  } else {
    restoreHarnessMessageState(scenarioState);
  }
  window.sessionStorage.setItem('varro.e2eScenario', scenarioName);
  harnessWindow.__initialTheme = THEME;
  harnessWindow.__initialWebviewState = buildInitialState(scenarioState);
  harnessWindow.__varroE2E = {
    requests: scenarioState.requests,
    permissionResponses: scenarioState.permissionResponses,
    externalUrls: scenarioState.externalUrls,
    planOpenRequests: scenarioState.planOpenRequests,
    dispatchedMessages: [],
    terminalCommands: [],
    settingsQueries: [],
    serverRestartCount: 0,
    filePickCount: 0,
    openTargets: [],
    exportSessionIds: [],
    releaseHistoryRequests: () => {
      for (const resolve of deferredHistoryRequestResolves) resolve();
      deferredHistoryRequestResolves.length = 0;
    },
    releaseNextHistoryRequest: () => {
      const resolve = deferredHistoryRequestResolves.shift();
      resolve?.();
      return !!resolve;
    },
    pendingHistoryRequestCount: () => deferredHistoryRequestResolves.length,
    getSessionMessages: (sessionId) =>
      structuredClone(scenarioState.messagesBySessionId[sessionId] || []),
    getPendingPermissions: () => structuredClone(scenarioState.pendingPermissions),
    updateMessageInfo: (info) => {
      const messages = scenarioState.messagesBySessionId[info.sessionID];
      const message = messages?.find((entry) => entry.info.id === info.id);
      if (message) message.info = info;
      else messages?.push({ info, parts: [] });
    },
    updateMessagePart: (part) => {
      const messages = scenarioState.messagesBySessionId[part.sessionID];
      const message = messages?.find((entry) => entry.info.id === part.messageID);
      if (!message) return;

      const partIndex = message.parts.findIndex((candidate) => candidate.id === part.id);
      if (partIndex === -1) message.parts.push(part);
      else message.parts[partIndex] = part;
    },
    updateSessionStatus: (sessionId, status) => {
      scenarioState.sessionStatuses[sessionId] = status;
    },
    updateSessionLocation: (sessionId, directory) => {
      const session = getSession(scenarioState, sessionId);
      session.transfer = {
        originDirectory: session.transfer?.originDirectory ?? session.directory,
        available: true,
      };
      session.directory = directory;
      dispatchToWebview({
        type: 'session/transferred',
        payload: { sessionId, directory, available: true },
      });
    },
    updateMcpStatus: (name, status) => {
      scenarioState.mcpStatus[name] = status;
      if (status.status === 'connected') loggedOutMcpNames.delete(name);
    },
    replayServerEvent: (event, projectedMessage) =>
      replayServerEvent(scenarioState, event, projectedMessage),
  };
  document.body.dataset.vscodeThemeKind = THEME;
  if (THEME !== 'dark') {
    // The theme variable overrides live on :root because VSCode injects
    // --vscode-* variables on the html element; body-level overrides resolve
    // too late for Tailwind @theme tokens.
    document.documentElement.classList.add(`theme-${THEME}`);
  }
  installBridge(scenarioState);
  return scenarioState;
}

const scenarioState = setUpHarness();

await import('../../src/webview/index');
const {
  connectionInitialized,
  inputText,
  state: appState,
} = await import('../../src/webview/lib/app-state');
(window as HarnessWindow).__varroE2E!.getStartupState = () => ({
  initialized: connectionInitialized(),
  loading: appState.messagesLoading,
});
(window as HarnessWindow).__varroE2E!.getComposerState = () => ({
  initialized: connectionInitialized(),
  messagesLoading: appState.messagesLoading,
  workspaceCatalogReloadPending: appState.workspaceCatalogReloadPending,
  pendingWorkspaceSelectionPath: appState.pendingWorkspaceSelectionPath,
  activeSessionId: appState.activeSessionId,
  inputText: inputText(),
});

if (new URLSearchParams(window.location.search).get('expandedActivity') === '1') {
  const { getAssistantActivityGroupMap } = await import('../../src/webview/lib/assistant-activity');
  const expandActivity = () =>
    expandScenarioActivityGroups(scenarioState, getAssistantActivityGroupMap);
  const expansionObserver = new MutationObserver(expandActivity);
  expansionObserver.observe(document.body, {
    attributes: true,
    attributeFilter: ['aria-expanded'],
    childList: true,
    subtree: true,
  });
  expandActivity();
  setTimeout(() => {
    expandActivity();
    expansionObserver.disconnect();
  }, 1_000);
}
