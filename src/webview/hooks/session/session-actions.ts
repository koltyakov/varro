import type { Message, MessageEntry, Part } from '../../types';
import type { QueuedAttachmentSnapshot } from './session-send';
import type { ChatModelSelection, SessionWorkspaceTarget } from '../../../shared/protocol';
import { createOpenCodeMessageID } from '../../../shared/opencode-id';
import { beginPrompt, pendingStop, promptStopped, sendRenewing } from '../../lib/prompt-admission';

type PlanImplementationSendOptions = {
  agent: string;
  selectedModel?: ChatModelSelection;
  queuedAttachments: QueuedAttachmentSnapshot;
  preserveComposer: true;
};

type InitSendOptions = { targetSessionId: string; messageId: string };
type CommandRouting = { agent?: string; model?: string; variant?: string };
type SessionCommandInput = CommandRouting & {
  command: string;
  arguments: string;
  messageID?: string;
};

export type SessionCommandOptions = {
  targetSessionId?: string | null;
  newSessionWorkspace?: SessionWorkspaceTarget;
  onAccepted?: () => void;
};

export const INIT_PROMPT = `Please analyze this codebase and create an AGENTS.md file containing:
1. Build, lint, and test commands - especially the command to run a single test.
2. Code style guidelines including imports, formatting, types, naming conventions, error handling, etc.

The file you create will be given to agentic coding agents (such as yourself) that operate in this repository. Make it about 20 lines long.
If there's already an AGENTS.md, improve it. If there are Cursor rules (in .cursor/rules/ or .cursorrules) or Copilot rules (in .github/copilot-instructions.md), include them.`;

export async function implementPlanWithDependencies(
  deps: {
    getActiveSessionId(): string | null;
    getBuildAgent(): string | null;
    setError(message: string): void;
    clearSkippedPlanSession(sessionId: string): void;
    applySelectedAgent(agent: string, sessionId: string): void;
    /** The model picking this agent would select, or null to keep the current one. */
    resolveAgentModel?(agent: string, sessionId: string): ChatModelSelection | null;
    sendMessage(
      prompt: string,
      options?: PlanImplementationSendOptions
    ): Promise<void | boolean | object>;
  },
  prompt: string,
  sessionId: string | null
) {
  if (!sessionId || sessionId !== deps.getActiveSessionId()) return;

  const buildAgent = deps.getBuildAgent();
  if (!buildAgent) {
    deps.setError('Build agent is unavailable');
    return;
  }

  deps.clearSkippedPlanSession(sessionId);
  // Resolve before the agent changes so the planning model is remembered for Plan.
  const selectedModel = deps.resolveAgentModel?.(buildAgent, sessionId) ?? null;
  deps.applySelectedAgent(buildAgent, sessionId);
  const options: PlanImplementationSendOptions = {
    agent: buildAgent,
    queuedAttachments: {
      droppedFiles: [],
      clipboardImages: [],
      nativePdfs: [],
      terminalSelection: null,
      attachedDiagnostics: null,
    },
    preserveComposer: true,
  };
  if (selectedModel) options.selectedModel = selectedModel;
  await deps.sendMessage(prompt, options);
}

export async function openPlanWithDependencies(
  deps: {
    getActiveSessionId(): string | null;
    setError(message: string | null): void;
    openPlan(markdown: string): Promise<void | boolean | object>;
  },
  markdown: string,
  sessionId: string | null
) {
  if (!sessionId || sessionId !== deps.getActiveSessionId()) return;

  const content = markdown.trim();
  if (!content) {
    deps.setError('Plan content is empty');
    return;
  }

  try {
    deps.setError(null);
    await deps.openPlan(content);
  } catch (err) {
    deps.setError(err instanceof Error ? err.message : 'Failed to open plan');
  }
}

export async function initSessionWithDependencies(
  deps: {
    getActiveSessionId(): string | null;
    createSession(): Promise<string | null>;
    getMessageCount(): number;
    setError(message: string): void;
    sendMessage(prompt: string, options?: InitSendOptions): Promise<void | boolean | object>;
  },
  prompt = INIT_PROMPT
) {
  const target = deps.getActiveSessionId();
  const messageId = createOpenCodeMessageID();
  const finish = beginPrompt(messageId, target);
  try {
    const sessionId = target ?? (await deps.createSession());
    if (!sessionId || promptStopped(messageId)) return false;
    if (sessionId === deps.getActiveSessionId() && deps.getMessageCount() > 0) {
      deps.setError('Init is only available for blank sessions');
      return false;
    }
    return (await deps.sendMessage(prompt, { targetSessionId: sessionId, messageId })) !== false;
  } finally {
    finish();
  }
}

export async function runSlashCommandWithDependencies(
  deps: {
    hasCommand(name: string): boolean;
    getCommandRouting(sessionId?: string | null): CommandRouting;
    getActiveSessionId(): string | null;
    createSession(workspaceTarget?: SessionWorkspaceTarget): Promise<string | null>;
    startLoading(): void;
    runSessionCommand(sessionId: string, input: SessionCommandInput): Promise<MessageEntry | void>;
    shouldApplyToActiveSession(sessionId: string): boolean;
    upsertMessageInfo(info: Message): void;
    upsertPart(part: Part): void;
    syncTodosFromMessages(): void;
    requestMessageListScrollToBottom(): void;
    syncSession(sessionId: string): Promise<void | boolean | object>;
    recheckSessionStatus(sessionId: string): Promise<void | boolean | object>;
    isSessionRunning(sessionId: string): Promise<boolean>;
    stopLoading(): void;
    setError(message: string): void;
  },
  name: string,
  args: string,
  options?: SessionCommandOptions
) {
  if (!deps.hasCommand(name)) {
    deps.setError(`Unknown command: /${name}`);
    return false;
  }

  let sessionId =
    options?.targetSessionId !== undefined ? options.targetSessionId : deps.getActiveSessionId();
  const routing = { ...deps.getCommandRouting(sessionId) };
  const messageID = createOpenCodeMessageID();
  const finish = beginPrompt(messageID, sessionId);
  try {
    if (!sessionId) {
      const createdId = options?.newSessionWorkspace
        ? await deps.createSession(options.newSessionWorkspace)
        : await deps.createSession();
      if (!createdId) return false;
      sessionId = createdId;
    }

    const stop = pendingStop(sessionId);
    if (stop) await stop.catch(() => {});
    if (promptStopped(messageID)) return false;
    try {
      if (deps.shouldApplyToActiveSession(sessionId)) deps.startLoading();
      const commandSessionId = sessionId;
      const result = await sendRenewing(messageID, (sentID) =>
        deps.runSessionCommand(commandSessionId, {
          command: name,
          arguments: args,
          messageID: sentID,
          ...routing,
        })
      );
      if (promptStopped(messageID)) return true;
      if (deps.shouldApplyToActiveSession(sessionId)) {
        options?.onAccepted?.();
        if (result) {
          deps.upsertMessageInfo(result.info);
          for (const part of result.parts) {
            deps.upsertPart(part);
          }
          deps.syncTodosFromMessages();
        }
        deps.requestMessageListScrollToBottom();
      }
      await Promise.all([deps.syncSession(sessionId), deps.recheckSessionStatus(sessionId)]).catch(
        () => {}
      );
      if (!promptStopped(messageID) && deps.shouldApplyToActiveSession(sessionId))
        deps.stopLoading();
      return true;
    } catch (err) {
      if (promptStopped(messageID)) return false;
      // Admission may have succeeded before the connection failed. Read state, never
      // replay the command or send a second prompt to request its result.
      await Promise.all([deps.syncSession(sessionId), deps.recheckSessionStatus(sessionId)]).catch(
        () => {}
      );
      const running = await deps.isSessionRunning(sessionId);
      if (deps.shouldApplyToActiveSession(sessionId)) {
        // Another client's turn can still be running and needs its Stop button.
        if (running) deps.startLoading();
        else deps.stopLoading();
        deps.setError(err instanceof Error ? err.message : `Failed to run /${name}`);
      }
      return false;
    }
  } finally {
    finish();
  }
}

type SessionActionDependencies = {
  getActiveSessionId(): string | null;
  getBuildAgent(): string | null;
  setError(message: string | null): void;
  clearSkippedPlanSession(sessionId: string): void;
  applySelectedAgent(agent: string, sessionId: string): void;
  resolveAgentModel?(agent: string, sessionId: string): ChatModelSelection | null;
  sendMessage(
    prompt: string,
    options?: PlanImplementationSendOptions | InitSendOptions
  ): Promise<void | boolean | object>;
  openPlan(markdown: string): Promise<void | boolean | object>;
  createSession(workspaceTarget?: SessionWorkspaceTarget): Promise<string | null>;
  getMessageCount(): number;
  hasCommand(name: string): boolean;
  getCommandRouting(sessionId?: string | null): CommandRouting;
  startLoading(): void;
  runSessionCommand(sessionId: string, input: SessionCommandInput): Promise<MessageEntry | void>;
  shouldApplyToActiveSession(sessionId: string): boolean;
  upsertMessageInfo(info: Message): void;
  upsertPart(part: Part): void;
  syncTodosFromMessages(): void;
  requestMessageListScrollToBottom(): void;
  syncSession(sessionId: string): Promise<void | boolean | object>;
  recheckSessionStatus(sessionId: string): Promise<void | boolean | object>;
  isSessionRunning(sessionId: string): Promise<boolean>;
  stopLoading(): void;
};

export class SessionActionOperations {
  constructor(private readonly deps: SessionActionDependencies) {}

  readonly implementPlan = async (prompt: string, sessionId: string | null) => {
    await implementPlanWithDependencies(this.deps, prompt, sessionId);
  };

  readonly openPlan = async (markdown: string, sessionId: string | null) => {
    await openPlanWithDependencies(this.deps, markdown, sessionId);
  };

  readonly initSession = async () => {
    return initSessionWithDependencies(this.deps);
  };

  readonly runSlashCommandByName = async (
    name: string,
    args: string,
    options?: SessionCommandOptions
  ) => {
    return runSlashCommandWithDependencies(this.deps, name, args, options);
  };
}
