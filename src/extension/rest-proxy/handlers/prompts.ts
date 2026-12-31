/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- REST payloads are untrusted and validated against endpoint contracts before use. */
/* oxlint-disable anti-slop/no-known-value-widening -- SAFETY: Endpoint assertions follow route-specific runtime validation. */
import {
  CURRENT_OPENCODE_ENDPOINTS,
  STOPPED_BEFORE_ADMISSION,
} from '../../../shared/opencode-endpoints';
import {
  createOpenCodeMessageID,
  renewMessageID,
  toAutomaticMessageID,
} from '../../../shared/opencode-id';
import { isExhaustedQuotaMessage } from '../../../shared/quota-continuation';
import {
  readSessionAgentMetadata,
  readSessionModelMetadata,
} from '../../../shared/session-selection-metadata';
import { normalizeModelVariant } from '../../../shared/model-variant';
import type { QuotaContinuation, SessionWorkspaceScope } from '../../../shared/protocol';
import { isSameWorkspacePath } from '../../../shared/workspace-path';
import { logger } from '../../logger';
import { readPermissionGuidance } from '../../extension-config';
import { parseSelectedModel } from '../../../shared/model-preferences';
import type { SessionBusyAttempt } from '../../session-state-manager';
import { asRecord, parseModelRoute } from '../../sidebar-provider-utils';
import type { RestProxyCallbacks } from '../types';
import type { SessionCatalog } from '../session-catalog';
import type { RequestScope } from '../request-context';

function isKnownPreAdmissionPromptFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message === STOPPED_BEFORE_ADMISSION ||
    /^4\d{2}(?:\s|$)/.test(message) ||
    message.includes('OpenCode server is not accepting requests while stopping')
  );
}

export class PromptRequests {
  constructor(
    private readonly callbacks: RestProxyCallbacks,
    private readonly scope: RequestScope,
    private readonly catalog: SessionCatalog
  ) {}

  confirmPromptAdmission(workspacePath: string, signal?: AbortSignal): Promise<boolean> {
    const admission = this.callbacks.confirmPromptAdmission(workspacePath);
    if (!signal) return admission;
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const abort = () => {
        signal.removeEventListener('abort', abort);
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      void admission.then(
        (confirmed) => {
          signal.removeEventListener('abort', abort);
          resolve(confirmed);
        },
        (err: unknown) => {
          signal.removeEventListener('abort', abort);
          reject(err);
        }
      );
    });
  }

  async prepareQuotaContinuation(entry: QuotaContinuation, signal: AbortSignal) {
    const { sessionId, directory, model, agent } = entry;
    this.catalog.requireAuthorizedSessionDirectory(sessionId, directory);
    const options = { directory, signal };
    const path = `/session/${encodeURIComponent(sessionId)}`;
    const session = asRecord(await this.scope.request('GET', path, undefined, options));
    if (
      session?.id !== sessionId ||
      typeof session.directory !== 'string' ||
      !isSameWorkspacePath(session.directory, directory) ||
      this.catalog.isHiddenSession(sessionId) ||
      session.revert ||
      asRecord(session.time)?.archived
    )
      return null;
    const nativeModel = parseSelectedModel(session.model);
    const savedModel = readSessionModelMetadata(session.metadata);
    if (
      [nativeModel, savedModel].some(
        (selected) =>
          selected &&
          (selected.providerID !== model.providerID ||
            selected.modelID !== model.modelID ||
            normalizeModelVariant(model.modelID, selected.variant) !==
              normalizeModelVariant(model.modelID, model.variant))
      )
    )
      return null;
    if (
      [session.agent, readSessionAgentMetadata(session.metadata)].some(
        (selected) => selected && selected !== agent
      )
    )
      return null;
    if (!(await this.confirmPromptAdmission(directory, signal))) return null;
    const [idle, history] = await Promise.all([
      this.shouldAdmitInterruptedRecovery(sessionId, directory, signal),
      this.scope.request('GET', `${path}/message?limit=2`, undefined, {
        ...options,
        stripMessageParts: true,
      }),
    ]);
    const info = asRecord(asRecord(Array.isArray(history) ? history.at(-1) : null)?.info);
    const providerError = asRecord(asRecord(info?.error)?.data);
    if (
      !idle ||
      info?.id !== entry.messageId ||
      info.sessionID !== sessionId ||
      info.role !== 'assistant' ||
      (info.agent && info.agent !== agent) ||
      (info.providerID && info.providerID !== model.providerID) ||
      (info.modelID && info.modelID !== model.modelID) ||
      !(
        providerError?.statusCode === 429 ||
        (typeof providerError?.message === 'string' &&
          isExhaustedQuotaMessage(providerError.message))
      )
    )
      return null;
    const messageID = toAutomaticMessageID(createOpenCodeMessageID());
    const body = this.withSessionSystemPrompt(
      {
        messageID,
        agent,
        model: { providerID: model.providerID, modelID: model.modelID },
        variant: model.variant,
        parts: [{ type: 'text', text: 'Continue' }],
      },
      sessionId,
      this.catalog.readAndRememberSessionWorkspaceScope(session),
      directory
    );
    return async () => {
      signal.throwIfAborted();
      const wasHeld = await this.callbacks.settleSessionRules?.(sessionId, directory, {
        body,
        signal,
      });
      signal.throwIfAborted();
      this.catalog.requireAuthorizedSessionDirectory(sessionId, directory);
      if (this.catalog.isHiddenSession(sessionId)) return;
      const { continuations } = this.callbacks;
      // Scheduling it cleared earlier Stops, so any that is there now came later.
      if (!continuations.mayStart(sessionId)) return;
      const attempt = this.callbacks.sessionState.markSessionBusy(sessionId);
      try {
        await this.scope.request(
          'POST',
          CURRENT_OPENCODE_ENDPOINTS.sessionPromptAsync(sessionId),
          wasHeld ? { ...asRecord(body), messageID: renewMessageID(messageID) } : body,
          options
        );
        // Another app may have interrupted the chat just before the prompt got there.
        const stop = continuations.stopSince(sessionId, 0);
        if (stop)
          await this.scope.request(
            'POST',
            `${path}/abort`,
            stop.hold ? { hold: true } : undefined,
            {
              directory,
            }
          );
      } catch (error) {
        if (attempt) await this.reconcileFailedPrompt(attempt, error, directory);
        throw error;
      }
    };
  }

  async shouldAdmitInterruptedRecovery(
    sessionID: string,
    directory: string | undefined,
    signal?: AbortSignal
  ): Promise<boolean> {
    const options = { directory, signal };
    const [rawStatuses, rawPermissions, rawQuestions] = await Promise.all([
      this.scope.request('GET', '/session/status', undefined, options),
      this.scope.request('GET', '/permission', undefined, options),
      this.scope.request('GET', '/question', undefined, options),
    ]);
    const statuses = asRecord(rawStatuses);
    if (!statuses || !Array.isArray(rawPermissions) || !Array.isArray(rawQuestions)) {
      throw new Error('Cannot safely resume interrupted session: malformed server state');
    }

    const rawStatus = statuses[sessionID];
    if (rawStatus !== undefined) {
      const statusValue = asRecord(rawStatus)?.type;
      const statusType = typeof statusValue === 'string' ? statusValue : undefined;
      if (statusType !== 'idle' && statusType !== 'busy' && statusType !== 'retry') {
        throw new Error('Cannot safely resume interrupted session: malformed session status');
      }
      if (statusType === 'busy' || statusType === 'retry') return false;
    }

    for (const pending of [...rawPermissions, ...rawQuestions]) {
      const pendingValue = asRecord(pending)?.sessionID;
      const pendingSessionID = typeof pendingValue === 'string' ? pendingValue : undefined;
      if (!pendingSessionID) {
        throw new Error('Cannot safely resume interrupted session: malformed pending request');
      }
      if (pendingSessionID === sessionID) return false;
    }
    return true;
  }

  async requestDefaultModel(
    workspaceDirectory: string | undefined,
    signal?: AbortSignal
  ): Promise<unknown> {
    let response: unknown;
    try {
      response = signal
        ? await this.scope.request('GET', '/model/default', undefined, { signal })
        : await this.scope.request('GET', '/model/default');
    } catch (err) {
      if (signal?.aborted) throw err;
      logger.warn(
        `Default model request failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    if (response === null) return null;
    const endpointModel = asRecord(response);
    const endpointModelID = endpointModel?.modelID ?? endpointModel?.id;
    if (typeof endpointModel?.providerID === 'string' && typeof endpointModelID === 'string') {
      return { providerID: endpointModel.providerID, modelID: endpointModelID };
    }

    try {
      const configPath = workspaceDirectory
        ? `/config?directory=${encodeURIComponent(workspaceDirectory)}`
        : '/config';
      const config = asRecord(
        signal
          ? await this.scope.request('GET', configPath, undefined, { signal })
          : await this.scope.request('GET', configPath)
      );
      return parseModelRoute(config?.model) ?? undefined;
    } catch (err) {
      if (signal?.aborted) throw err;
      logger.warn(
        `Default model config fallback failed: ${err instanceof Error ? err.message : String(err)}`
      );
      return undefined;
    }
  }

  async reconcileFailedPrompt(
    attempt: SessionBusyAttempt,
    requestError: unknown,
    workspaceDirectory?: string
  ): Promise<void> {
    if (isKnownPreAdmissionPromptFailure(requestError)) {
      this.callbacks.sessionState.reconcilePromptFailure(attempt, undefined);
      return;
    }
    try {
      const result = workspaceDirectory
        ? await this.scope.request('GET', '/session/status', undefined, {
            directory: workspaceDirectory,
          })
        : await this.scope.request('GET', '/session/status');
      const statuses = Array.isArray(result) ? undefined : asRecord(result);
      if (!statuses) {
        this.callbacks.sessionState.deferPromptFailure(attempt);
        return;
      }
      this.callbacks.sessionState.reconcilePromptFailure(attempt, statuses[attempt.sessionID]);
    } catch (err) {
      this.callbacks.sessionState.deferPromptFailure(attempt);
      logger.warn(
        `Failed to reconcile rejected prompt for ${attempt.sessionID}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  withSessionSystemPrompt(
    body: unknown,
    sessionID: string,
    scope: SessionWorkspaceScope,
    workingDirectory: string
  ): unknown {
    const record = asRecord(body);
    if (!record) return body;
    const noProject =
      this.callbacks.contextProvider.context.workspaceFolders?.length === 0 &&
      isSameWorkspacePath(workingDirectory, this.callbacks.contextProvider.context.workspacePath);
    const scopePrompt = noProject
      ? [
          'No project or workspace folder is open in VS Code.',
          `Your working directory is ${JSON.stringify(workingDirectory)}, a general-purpose Varro scratch folder, not a project root.`,
          "Do not assume any repository or project is in scope. Access other locations only when needed for the user's request and subject to tool permissions.",
        ].join(' ')
      : scope === 'workspace'
        ? [
            'You are working in a VS Code multi-root workspace.',
            `Treat these folders as one logical workspace: ${JSON.stringify(
              this.callbacks.contextProvider.context.workspaceFolders ?? []
            )}.`,
            `The OpenCode working directory is ${JSON.stringify(workingDirectory)}. It is the base for commands and relative paths, not the boundary of the logical workspace.`,
          ].join(' ')
        : [
            'You are working in a VS Code multi-root workspace.',
            `The folder selected for this session and the OpenCode working directory is ${JSON.stringify(workingDirectory)}.`,
            `The workspace contains these folders: ${JSON.stringify(
              this.callbacks.contextProvider.context.workspaceFolders ?? []
            )}.`,
            'Treat the selected folder as the primary working scope. The other listed folders are sibling workspace context; accessing them may require external_directory approval.',
          ].join(' ');
    const existing = typeof record.system === 'string' ? record.system.trim() : '';
    const permissionGuidance = readPermissionGuidance();
    const permissionPrompt =
      permissionGuidance.mode === 'off'
        ? ''
        : permissionGuidance.mode === 'custom'
          ? permissionGuidance.text
          : 'When the user rejects a tool permission, do not retry the denied action, and do not reach the same result through another tool, command, or subagent on your own. If the rejection feedback or a later user message asks for a different approach, follow it as a new instruction, even if it reaches the same result as the denied action. That alternative still goes through its own permission check. If it is unclear whether the user is allowing an alternative, ask before acting. Otherwise, continue any independent permitted work. If the task cannot be completed without the denied action, explain what is blocked and ask the user how to proceed. A rejected permission is not a request to abandon the whole task.';
    const agentPrompt =
      typeof record.agent === 'string' && record.agent
        ? `The selected agent for this turn is ${JSON.stringify(record.agent)}. Follow this agent's current instructions and permissions. Earlier turns may have used a different agent; their mode restrictions and statements about being read-only do not define the current mode.`
        : '';
    const citationPrompt =
      'When referencing existing local files or folders, use complete paths relative to the session working directory shown above. Do not use a basename unless the file is directly in that directory, and do not use paths relative to a deeper subdirectory. For locations outside that directory, use absolute paths. File citations are linked only when the exact path exists. Include line ranges when relevant. To cite a function, class, or module, use a Markdown link with the symbol as its label and the verified file path and line as its target, such as [`loss_weights()`](src/loss.py:12). Bare symbols and grouped labels such as `transporter / franka / clip` do not identify a file. Do not invent targets for symbols you have not located. Label hypothetical paths and placeholders as examples and keep them in fenced code blocks, not file links.';
    const processPrompt =
      this.callbacks.server.apiVersion === 2
        ? 'A background shell result with state="cancelled" and the message "Cancelled" means the process was stopped intentionally. Older servers may report a manual stop as Shell.NotFoundError. In either case, do not investigate, restart, or replace the process unless the user asks. Continue unrelated work. A command that ended with a signal, or with exit code 137 or 143, was killed from outside unless you stopped it yourself. Someone or the system may have stopped it on purpose, for example because the machine was overloaded. It is not a test or build failure. You may run it once more, with less load if possible. If it is killed again, do not run it or a variant of it in any form, including through a subagent. Stop, report what was killed, and ask the user how to proceed.'
        : '';
    const setupPrompt = this.catalog.sessionSetupPrompt(sessionID, workingDirectory);
    const context = [
      scopePrompt,
      citationPrompt,
      permissionPrompt,
      processPrompt,
      agentPrompt,
      setupPrompt,
    ]
      .filter(Boolean)
      .join('\n\n');
    return {
      ...record,
      system: `${existing ? `${existing}\n\nVS Code workspace context:\n` : ''}${context}`,
    };
  }
}
