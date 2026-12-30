/* oxlint-disable anti-slop/no-runtime-typeof -- REST payloads are untrusted and validated against endpoint contracts before use. */
import * as vscode from 'vscode';
import { isSafePersistedSessionId, VARRO_API_ENDPOINTS } from '../../../shared/protocol';
import {
  readFollowupModel,
  readFollowupsEnabled,
  readPromptCompletionModel,
} from '../../extension-config';
import { parseSelectedModel } from '../../../shared/model-preferences';
import { asRecord, parseModelRoute } from '../../sidebar-provider-utils';
import type { OpenCodeConfigService } from '../../opencode-config-service';
import type { PromptCompletionService } from '../../prompt-completion-service';
import { FollowupService } from '../../followup-service';
import { EMPTY_FOLLOWUP_SUGGESTIONS, parseFollowupSource } from '../../../shared/followups';
import {
  parsePromptCompletionRequest,
  parsePromptCompletionTestRequest,
} from '../../../shared/prompt-completion';
import { parseDictationPolishRequest } from '../../../shared/dictation-polish';
import { parseShellTitleRequest } from '../../../shared/shell-title';
import type { RestProxyCallbacks } from '../types';
import type { SessionCatalog } from '../session-catalog';
import { parseOpenCodeConfigRequest } from '../request-parsers';
import type { RouteContext, RouteHandler } from '../request-context';

export function matchConfiguration(
  {
    payload,
    method,
    requestGeneration,
    requestPathname,
    directSessionID,
    scopedWorkspaceDirectory,
    requestSignal,
  }: RouteContext,
  callbacks: Pick<
    RestProxyCallbacks,
    | 'postApiResponse'
    | 'server'
    | 'legacyFollowupPersistence'
    | 'getRequestGeneration'
    | 'dictationPolish'
    | 'shellTitles'
  >,
  catalog: Pick<
    SessionCatalog,
    'isHiddenSession' | 'getCurrentWorkspacePath' | 'assertSessionInWorkspace'
  >,
  openCodeConfig: OpenCodeConfigService,
  promptCompletion: PromptCompletionService,
  isDisposed: () => boolean
): RouteHandler | undefined {
  if (method === 'POST' && payload.path === VARRO_API_ENDPOINTS.openCodeConfigDisableProvider)
    return async () => {
      const providerID = asRecord(payload.body)?.providerID;
      if (typeof providerID !== 'string' || !['ollama', 'lmstudio', 'vllm'].includes(providerID)) {
        throw new Error('Invalid local provider');
      }
      await openCodeConfig.disableOpenCodeProvider(providerID);
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data: true });
    };

  const openCodeConfigRequest = parseOpenCodeConfigRequest(method, payload.path, payload.body);
  if (
    method === 'POST' &&
    /^\/varro\/session\/[^/]+\/followups(?:\/(?:dismiss|session))?$/.test(requestPathname)
  )
    return async () => {
      const modelRef = readFollowupModel();
      const model = modelRef
        ? parseModelRoute(modelRef)
        : parseSelectedModel(asRecord(payload.body)?.model);
      const source = parseFollowupSource(payload.body);
      if (!source) throw new Error('Invalid follow-ups source');
      const service = FollowupService.forServer(
        callbacks.server,
        callbacks.legacyFollowupPersistence
      );
      if (requestPathname.endsWith('/session')) {
        const action = asRecord(asRecord(payload.body)?.action);
        if (
          !directSessionID ||
          catalog.isHiddenSession(directSessionID) ||
          !isSafePersistedSessionId(action?.sessionId) ||
          !/^[\w-]{1,200}$/.test(action.sessionId) ||
          action.sessionId === directSessionID ||
          catalog.isHiddenSession(action.sessionId) ||
          typeof action.title !== 'string' ||
          typeof action.prompt !== 'string'
        )
          throw new Error('Invalid follow-up session link');
        const directory = scopedWorkspaceDirectory ?? catalog.getCurrentWorkspacePath();
        await catalog.assertSessionInWorkspace(action.sessionId, directory, directory);
        const data = await service.linkSession({
          sessionId: directSessionID,
          source,
          directory,
          action: { title: action.title, prompt: action.prompt, sessionId: action.sessionId },
        });
        callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }
      if (requestPathname.endsWith('/dismiss')) {
        if (!directSessionID || catalog.isHiddenSession(directSessionID))
          throw new Error('404 Session not found');
        await service.dismiss({
          sessionId: directSessionID,
          source,
          directory: scopedWorkspaceDirectory ?? catalog.getCurrentWorkspacePath(),
        });
        callbacks.postApiResponse(requestGeneration, { id: payload.id, data: true });
        return;
      }
      const data =
        readFollowupsEnabled() &&
        model &&
        directSessionID &&
        !catalog.isHiddenSession(directSessionID)
          ? await service.suggest({
              sessionId: directSessionID,
              source,
              model,
              directory: scopedWorkspaceDirectory ?? catalog.getCurrentWorkspacePath(),
              signal: requestSignal,
              allowGenerate: asRecord(payload.body)?.allowGenerate === true,
              cacheOnly: asRecord(payload.body)?.cacheOnly === true,
              isModelCurrent: () => readFollowupsEnabled() && readFollowupModel() === modelRef,
            })
          : EMPTY_FOLLOWUP_SUGGESTIONS;
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };
  if (method === 'POST' && requestPathname === VARRO_API_ENDPOINTS.promptCompletionTest)
    return async () => {
      const model = parsePromptCompletionTestRequest(payload.body);
      const data = await promptCompletion.test(
        model,
        scopedWorkspaceDirectory ?? catalog.getCurrentWorkspacePath(),
        requestSignal
      );
      requestSignal?.throwIfAborted();
      if (!isDisposed() && callbacks.getRequestGeneration() === requestGeneration) {
        const label = `${model.providerID}/${model.modelID}`;
        const duration = `${(data.elapsedMs / 1_000).toFixed(2)} s`;
        if (data.success) {
          void vscode.window.showInformationMessage(
            `Prompt completion test succeeded for ${label} in ${duration}.`
          );
        } else {
          void vscode.window.showErrorMessage(
            `Prompt completion test failed for ${label} after ${duration}: ${data.error}`
          );
        }
      }
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };
  if (method === 'POST' && requestPathname === VARRO_API_ENDPOINTS.dictationPolish)
    return async () => {
      const data = await callbacks.dictationPolish.polish(
        parseDictationPolishRequest(payload.body),
        scopedWorkspaceDirectory ?? catalog.getCurrentWorkspacePath(),
        requestSignal
      );
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };
  if (method === 'POST' && requestPathname === VARRO_API_ENDPOINTS.shellTitle)
    return async () => {
      const data = await callbacks.shellTitles.generate(
        parseShellTitleRequest(payload.body),
        scopedWorkspaceDirectory ?? catalog.getCurrentWorkspacePath()
      );
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };
  if (method === 'POST' && requestPathname === VARRO_API_ENDPOINTS.promptCompletion)
    return async () => {
      const model = parseModelRoute(readPromptCompletionModel());
      const data = model
        ? await promptCompletion.complete(
            parsePromptCompletionRequest(payload.body),
            model,
            scopedWorkspaceDirectory ?? catalog.getCurrentWorkspacePath(),
            requestSignal
          )
        : { suffix: '' };
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };
  if (
    requestPathname === VARRO_API_ENDPOINTS.mcpConfig ||
    requestPathname === VARRO_API_ENDPOINTS.mcpConfigOpen
  )
    return async () => {
      const body = asRecord(payload.body);
      const deleting = method === 'DELETE' && requestPathname === VARRO_API_ENDPOINTS.mcpConfig;
      if (
        (method !== 'POST' && !deleting) ||
        (body?.scope !== 'global' && body?.scope !== 'project')
      )
        throw new Error('Choose Global or This project for the MCP configuration.');
      let data;
      if (deleting) {
        if (typeof body.name !== 'string' || !body.name)
          throw new Error('Choose the MCP server to delete.');
        data = await openCodeConfig.deleteMcpConfig(body.scope, body.name);
      } else if (requestPathname === VARRO_API_ENDPOINTS.mcpConfigOpen) {
        if (body.name !== undefined && typeof body.name !== 'string')
          throw new Error('Invalid MCP server name.');
        await openCodeConfig.openMcpConfig(body.scope, body.name);
        data = true;
      } else {
        if (
          typeof body.json !== 'string' ||
          (body.name !== undefined && typeof body.name !== 'string')
        )
          throw new Error('MCP configuration must contain JSON and an optional server name.');
        data = await openCodeConfig.addMcpConfig(body.scope, body.json, body.name);
      }
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };
  if (method === 'DELETE' && requestPathname === VARRO_API_ENDPOINTS.skill)
    return async () => {
      const id = asRecord(payload.body)?.id;
      if (typeof id !== 'string' || !id) throw new Error('Choose the skill to delete.');
      const data = await openCodeConfig.deleteSkill(id);
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };
  if (requestPathname === VARRO_API_ENDPOINTS.mcpDefaults)
    return async () => {
      let data;
      if (method === 'GET') data = await openCodeConfig.readMcpDefaults();
      else {
        const body = asRecord(payload.body);
        if (
          method !== 'POST' ||
          typeof body?.name !== 'string' ||
          !body.name ||
          body.name.length > 512 ||
          (body.scope !== 'global' && body.scope !== 'project') ||
          (typeof body.enabled !== 'boolean' && (body.enabled !== null || body.scope !== 'project'))
        ) {
          throw new Error('Invalid MCP default update');
        }
        data = await openCodeConfig.updateMcpDefault(body.name, body.scope, body.enabled);
      }
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };
  if (openCodeConfigRequest)
    return async () => {
      if (
        openCodeConfigRequest.kind === 'update' &&
        openCodeConfigRequest.target === 'prompt_completion' &&
        !openCodeConfigRequest.unset
      ) {
        await promptCompletion.assertAvailable(
          openCodeConfigRequest,
          catalog.getCurrentWorkspacePath(),
          requestSignal
        );
      }
      const data =
        openCodeConfigRequest.kind === 'get'
          ? await openCodeConfig.readOpenCodeModelRouting()
          : await openCodeConfig.updateModelRouting(openCodeConfigRequest);
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  if (method === 'GET' && requestPathname === VARRO_API_ENDPOINTS.promptCompletionModels)
    return async () => {
      const data = await promptCompletion.availability(
        catalog.getCurrentWorkspacePath(),
        requestSignal
      );
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  return undefined;
}
