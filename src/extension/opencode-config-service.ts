/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type -- REST payloads are untrusted and validated against endpoint contracts before use. */
/* oxlint-disable anti-slop/no-known-value-widening, anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Endpoint assertions follow route-specific runtime validation. */
import * as vscode from 'vscode';
import { existsSync, realpathSync } from 'fs';
import { posix, win32 } from 'path';
import { isDeepStrictEqual } from 'util';
import {
  applyEdits,
  findNodeAtLocation,
  modify,
  parse,
  parseTree,
  printParseErrorCode,
  type ParseError,
} from 'jsonc-parser';
import type {
  OpenCodePermissionConfig,
  OpenCodeGlobalPermissionConfig,
  OpenCodePermissionConfigSource,
  OpenCodeServerMemoryPermission,
  OpenCodeServerMemoryPermissions,
  PermissionRule,
} from '../shared/opencode-types';
import { isScalarConfigPermission } from '../shared/permission-rules';
import type { McpDefaults, OpenCodeModelRouting } from '../shared/protocol';
import { parseMcpConfigSnippet } from '../shared/mcp-config';
import type { McpConfigScope } from '../shared/mcp-config';
import { VARRO_VISION_AGENT_DESCRIPTION, VARRO_VISION_AGENT_PROMPT } from '../shared/vision-agent';
import { isSameWorkspacePath, normalizeWorkspaceIdentity } from '../shared/workspace-path';
import { logger } from './logger';
import {
  readAutoApproveModel,
  readFollowupModel,
  readPromptCompletionModel,
} from './extension-config';
import { v1Action, v2Action } from './opencode/v2/projection';
import { editNativePermissionConfig } from './opencode-permission-config';
import { appendNativePermissionAllows } from './native-permission-rules';
import { getOpenCodeApiCapabilities } from './opencode-api-capabilities';
import type { OpenCodeServer } from './server';
import { asRecord, parseModelRoute } from './sidebar-provider-utils';
import { getOpenCodeConfigPaths } from './open-code-process';
import { writeRenamedSetting } from './renamed-settings';
import { deleteSkill } from './skill-deletion';
import type { RestProxyCallbacks } from './rest-proxy/types';

const openCodeConfigUpdateLocks = new Map<string, Promise<void>>();

export type OpenCodeConfigRequest =
  | { kind: 'get' }
  | {
      kind: 'update';
      target:
        | 'small_model'
        | 'agent'
        | 'commit_message'
        | 'review'
        | 'auto_approve'
        | 'prompt_completion'
        | 'followups';
      providerID: string;
      modelID: string;
      agentName?: string;
      unset: boolean;
    };

type OpenCodeConfigFile = {
  path: string;
  uri: vscode.Uri;
  raw: string;
  config: Record<string, unknown>;
};

type OpenCodeConfigSnapshot = {
  workspacePath: string;
  files: OpenCodeConfigFile[];
  config: Record<string, unknown>;
  target: OpenCodeConfigFile;
};

/** Reads and edits OpenCode config files and server-memory permission rules for the REST proxy. */
export class OpenCodeConfigService {
  constructor(
    private readonly callbacks: RestProxyCallbacks,
    private readonly requestServer: (
      ...args: Parameters<OpenCodeServer['request']>
    ) => ReturnType<OpenCodeServer['request']>,
    private readonly getCurrentWorkspacePath: () => string | undefined
  ) {}

  private getOpenCodeWorkspacePath() {
    const workspacePath = this.getCurrentWorkspacePath();
    if (!workspacePath) {
      throw new Error('Open a workspace folder before editing project OpenCode config');
    }
    return getOpenCodePathApi(workspacePath).resolve(workspacePath);
  }

  private async readOpenCodeConfigObject(includeGlobal = false): Promise<OpenCodeConfigSnapshot> {
    if (this.callbacks.server.isAttachOnly) {
      throw new Error(
        'File-based OpenCode configuration is not supported in attach-only mode. Edit model, provider, and project permission settings on the server host or inside the container. Session permissions remain available through the API.'
      );
    }
    const workspacePath = this.getOpenCodeWorkspacePath();
    const files: OpenCodeConfigFile[] = [];
    const pathApi = getOpenCodePathApi(workspacePath);
    const projectCandidates = resolveOpenCodeProjectConfigPaths(
      workspacePath,
      (path) => (pathApi.basename(path) === '.git' ? existsSync(path) : true),
      this.callbacks.server.apiVersion
    );
    const candidates = includeGlobal
      ? [...new Set([...getOpenCodeConfigPaths(), ...projectCandidates])]
      : projectCandidates;
    for (const path of candidates) {
      const uri = vscode.Uri.file(path);
      try {
        const bytes = await vscode.workspace.fs.readFile(uri);
        const raw = new TextDecoder().decode(bytes);
        files.push({ path, uri, raw, config: parseOpenCodeConfig(raw, path) });
      } catch (err) {
        if (
          err &&
          typeof err === 'object' &&
          'code' in err &&
          (err.code === 'FileNotFound' || err.code === 'ENOENT')
        ) {
          continue;
        }
        throw err;
      }
    }

    const config = files.reduce<Record<string, unknown>>(
      (merged, file) => mergeOpenCodeConfig(merged, file.config),
      {}
    );
    // V2 merges every .opencode config after every direct config. A local direct
    // write cannot override even an ancestor's .opencode settings.
    const targetDirectory =
      this.callbacks.server.apiVersion === 2 &&
      files.some((file) => pathApi.basename(pathApi.dirname(file.path)) === '.opencode')
        ? pathApi.join(workspacePath, '.opencode')
        : workspacePath;
    const localFiles = files.filter((file) => pathApi.dirname(file.path) === targetDirectory);
    const target = localFiles.at(-1) || {
      path: pathApi.join(targetDirectory, 'opencode.json'),
      uri: vscode.Uri.file(pathApi.join(targetDirectory, 'opencode.json')),
      raw: '{}\n',
      config: {} as Record<string, unknown>,
    };
    return { workspacePath, files, config, target };
  }

  private configuredSmallModel(config: Record<string, unknown>) {
    if (this.callbacks.server.apiVersion === 2) {
      const native = asRecord(asRecord(config.agents)?.title);
      if (native) return { key: 'agents' as const, value: native.model };
      const legacy = asRecord(asRecord(config.agent)?.title);
      if (legacy?.model !== undefined) return { key: 'agent' as const, value: legacy.model };
    }
    if (config.small_model !== undefined)
      return { key: 'small_model' as const, value: config.small_model };
    return undefined;
  }

  private smallModelWriteKey(local: Record<string, unknown>, merged: Record<string, unknown>) {
    if (this.callbacks.server.apiVersion !== 2) return 'small_model';
    const existing = this.configuredSmallModel(local);
    if (existing) return existing.key;
    if (local.agents !== undefined) return 'agents';
    if (local.agent !== undefined) return 'small_model';
    return (
      this.configuredSmallModel(merged)?.key ??
      (merged.agents === undefined && merged.agent !== undefined ? 'small_model' : 'agents')
    );
  }

  private normalizeOpenCodeModelRouting(config: Record<string, unknown>): OpenCodeModelRouting {
    const smallModel = parseModelRoute(this.configuredSmallModel(config)?.value);
    const agentModels: Record<string, { providerID: string; modelID: string }> = {};
    const agents = mergeOpenCodeConfig(asRecord(config.agent) ?? {}, asRecord(config.agents) ?? {});

    for (const [name, value] of Object.entries(agents)) {
      const agentConfig =
        name === 'title'
          ? ((this.callbacks.server.apiVersion === 2
              ? asRecord(asRecord(config.agents)?.title)
              : undefined) ?? asRecord(asRecord(config.agent)?.title))
          : asRecord(value);
      const route = parseModelRoute(agentConfig?.model);
      if (route) {
        agentModels[name] = route;
      }
    }

    const extensionConfig = vscode.workspace.getConfiguration('varro');
    const routing: OpenCodeModelRouting = {
      smallModel,
      agentModels,
      commitMessageModel: parseModelRoute(extensionConfig.get('commitMessage.model')),
      reviewModel: parseModelRoute(extensionConfig.get('walkthrough.model')),
      autoApproveModel: parseModelRoute(readAutoApproveModel(extensionConfig)),
      promptCompletionModel: parseModelRoute(readPromptCompletionModel(extensionConfig)),
    };
    const followupModel = parseModelRoute(readFollowupModel(extensionConfig));
    if (followupModel) routing.followupModel = followupModel;
    return routing;
  }

  private mcpServers(config: Record<string, unknown>) {
    const mcp = asRecord(config.mcp) ?? {};
    if (this.callbacks.server.apiVersion === 1) return mcp;
    return Object.fromEntries(
      Object.entries(asRecord(mcp.servers) ?? mcp).filter(([, value]) => {
        const server = asRecord(value);
        return (
          server?.type === 'local' ||
          server?.type === 'remote' ||
          typeof server?.enabled === 'boolean' ||
          typeof server?.disabled === 'boolean'
        );
      })
    );
  }

  private mcpDefaultsFromFiles(files: OpenCodeConfigFile[]): McpDefaults {
    const globalPaths = getOpenCodeConfigPaths();
    const global = new Map<string, boolean>();
    const project = new Map<string, boolean>();
    const effective = new Map<string, boolean>();
    const inheritedServers = new Map<string, Record<string, unknown>>();
    for (const file of files) {
      const scope = globalPaths.includes(file.path) ? global : project;
      for (const [name, value] of Object.entries(this.mcpServers(file.config))) {
        let server = asRecord(value);
        if (!server) continue;
        if (this.callbacks.server.apiVersion === 1)
          server = { ...inheritedServers.get(name), ...server };
        inheritedServers.set(name, server);
        const enabled = server.disabled !== true && server.enabled !== false;
        scope.set(name, enabled);
        effective.set(name, enabled);
      }
    }
    const defaults: McpDefaults = {
      global: Object.fromEntries(global),
      project: Object.fromEntries(project),
      effective: Object.fromEntries(effective),
      editable: true,
    };
    const oauthServers = [...inheritedServers]
      .filter(([, server]) => server.type === 'remote' && server.oauth !== false)
      .map(([name]) => name);
    if (oauthServers.length) defaults.oauthServers = oauthServers;
    return defaults;
  }

  private mcpServer(config: Record<string, unknown>, name: string) {
    const servers = this.mcpServers(config);
    return Object.hasOwn(servers, name) ? asRecord(servers[name]) : null;
  }

  private mcpServerPath(config: Record<string, unknown>, name: string) {
    return this.callbacks.server.apiVersion === 2 && asRecord(asRecord(config.mcp)?.servers)
      ? ['mcp', 'servers', name]
      : ['mcp', name];
  }

  private resolveMcpServer(files: OpenCodeConfigFile[], name: string) {
    let resolved: Record<string, unknown> | null = null;
    for (const file of files) {
      const server = this.mcpServer(file.config, name);
      if (server)
        resolved =
          this.callbacks.server.apiVersion === 2 ? server : Object.assign({}, resolved, server);
    }
    return resolved;
  }

  /** Files defining the server in `scope`, or in the other scope when `scope` has no entry. */
  private findMcpDefinition(files: OpenCodeConfigFile[], scope: McpConfigScope, name: string) {
    const globalPaths = getOpenCodeConfigPaths();
    const configured = files.filter((file) => this.mcpServer(file.config, name));
    if (!configured.length)
      throw new Error(`MCP server ${name} is not defined in an OpenCode config file.`);
    const inScope = configured.filter(
      (file) => globalPaths.includes(file.path) === (scope === 'global')
    );
    const definition = inScope.length ? inScope : configured;
    const actualScope: McpConfigScope = globalPaths.includes(definition[0]!.path)
      ? 'global'
      : 'project';
    return {
      scope: actualScope,
      files: definition,
      others: configured.filter((file) => !definition.includes(file)),
    };
  }

  // A project entry can only be dropped when it adds nothing but the enabled flag.
  private isInheritedMcpCopy(server: Record<string, unknown>, inherited: Record<string, unknown>) {
    const { enabled: _enabled, disabled: _disabled, ...settings } = server;
    const { enabled: _globalEnabled, disabled: _globalDisabled, ...globalSettings } = inherited;
    return isDeepStrictEqual(
      this.callbacks.server.apiVersion === 2 ? settings : { ...globalSettings, ...settings },
      globalSettings
    );
  }

  async readMcpDefaults(): Promise<McpDefaults> {
    if (this.callbacks.server.isAttachOnly) {
      const config = asRecord(await this.requestServer('GET', '/config'));
      if (!config) throw new Error('OpenCode returned an invalid MCP configuration');
      const defaults = this.mcpDefaultsFromFiles([
        { path: '', uri: vscode.Uri.file('/'), raw: '', config },
      ]);
      return { ...defaults, global: {}, project: {}, editable: false };
    }
    return this.mcpDefaultsFromFiles((await this.readOpenCodeConfigObject(true)).files);
  }

  async openMcpConfig(scope: McpConfigScope, name?: string): Promise<void> {
    if (this.callbacks.server.isAttachOnly)
      throw new Error(
        'Open the OpenCode configuration on the server host. This connection is managed elsewhere.'
      );
    if (name !== undefined) {
      const { files } = await this.readOpenCodeConfigObject(true);
      // The last file has the highest precedence.
      const file = this.findMcpDefinition(files, scope, name).files.at(-1)!;
      const document = await vscode.workspace.openTextDocument(file.uri);
      const root = parseTree(document.getText(), undefined, { allowTrailingComma: true });
      const node = root && findNodeAtLocation(root, this.mcpServerPath(file.config, name));
      const options: vscode.TextDocumentShowOptions = { preview: false };
      if (node) {
        const start = document.positionAt((node.parent ?? node).offset);
        options.selection = new vscode.Range(start, start);
      }
      await vscode.window.showTextDocument(document, options);
      return;
    }
    if (scope === 'global') return openGlobalOpenCodeConfig();

    const workspacePath = this.getOpenCodeWorkspacePath();
    const pathApi = getOpenCodePathApi(workspacePath);
    const candidates = resolveOpenCodeProjectConfigPaths(
      workspacePath,
      (candidate) => (pathApi.basename(candidate) === '.git' ? existsSync(candidate) : true),
      this.callbacks.server.apiVersion
    );
    await openOpenCodeConfigFile(candidates, pathApi.join(workspacePath, 'opencode.json'));
  }

  private mcpConfigTarget(
    snapshot: OpenCodeConfigSnapshot,
    scope: McpConfigScope
  ): OpenCodeConfigFile {
    if (scope === 'project') return snapshot.target;
    const paths = getOpenCodeConfigPaths();
    const existing = snapshot.files.filter((file) => paths.includes(file.path)).at(-1);
    if (existing) return existing;
    const path = paths[1]!;
    return { path, uri: vscode.Uri.file(path), raw: '{}\n', config: {} };
  }

  async addMcpConfig(scope: McpConfigScope, json: string, name?: string): Promise<McpDefaults> {
    const { servers, requiresName } = parseMcpConfigSnippet(json, name);
    if (requiresName && !Object.keys(servers).length)
      throw new Error('Enter a name for this MCP server.');
    let snapshot = await this.readOpenCodeConfigObject(true);
    while (true) {
      const lockPath = getCanonicalOpenCodeConfigPath(this.mcpConfigTarget(snapshot, scope).path);
      const retry = await withOpenCodeConfigUpdateLock(lockPath, async () => {
        const current = await this.readOpenCodeConfigObject(true);
        const target = this.mcpConfigTarget(current, scope);
        if (getCanonicalOpenCodeConfigPath(target.path) !== lockPath) return current;
        if (
          vscode.workspace.textDocuments.some(
            (document) => document.isDirty && isSameWorkspacePath(document.uri.fsPath, target.path)
          )
        )
          throw new Error(`${target.path} has unsaved changes; save before adding MCP servers.`);
        const globalPaths = getOpenCodeConfigPaths();
        const scopeFiles = current.files.filter(
          (file) => globalPaths.includes(file.path) === (scope === 'global')
        );
        const duplicate = Object.keys(servers).find((key) =>
          scopeFiles.some((file) => this.mcpServer(file.config, key))
        );
        if (duplicate)
          throw new Error(
            `MCP server ${duplicate} is already configured in this scope. Open the config file to edit it.`
          );
        const initialStat = await readConfigStat(target.uri);
        const mcp = asRecord(target.config.mcp);
        if (
          (target.config.mcp !== undefined && !mcp) ||
          (mcp?.servers !== undefined && !asRecord(mcp.servers))
        )
          throw new Error(
            'The existing MCP configuration is invalid. Open the config file to fix it before adding servers.'
          );
        const native =
          this.callbacks.server.apiVersion === 2 &&
          (!!asRecord(mcp?.servers) || !Object.keys(this.mcpServers(target.config)).length);
        let raw = target.raw.trim() ? target.raw : '{}\n';
        if (!target.config.$schema)
          raw = applyJsoncChange(raw, ['$schema'], 'https://opencode.ai/config.json');
        for (const [key, value] of Object.entries(servers)) {
          const server = { ...value };
          if (native) {
            if (typeof server.enabled === 'boolean') server.disabled = !server.enabled;
            delete server.enabled;
          } else {
            if (typeof server.disabled === 'boolean') server.enabled = !server.disabled;
            delete server.disabled;
          }
          raw = applyJsoncChange(raw, native ? ['mcp', 'servers', key] : ['mcp', key], server);
        }
        if (!this.areConfigStatsEqual(initialStat, await readConfigStat(target.uri)))
          throw new Error(`${target.path} changed while adding MCP servers; please retry.`);
        if (initialStat) {
          const latest = new TextDecoder().decode(await vscode.workspace.fs.readFile(target.uri));
          if (latest !== target.raw)
            throw new Error(`${target.path} changed while adding MCP servers; please retry.`);
        } else
          await vscode.workspace.fs.createDirectory(
            vscode.Uri.file(getOpenCodePathApi(target.path).dirname(target.path))
          );
        await vscode.workspace.fs.writeFile(
          target.uri,
          new TextEncoder().encode(raw.endsWith('\n') ? raw : `${raw}\n`)
        );
        if (scope === 'global') await this.callbacks.refreshOpenCodeGlobalConfig?.();
        else
          await this.callbacks.refreshOpenCodeConfig?.(undefined, undefined, current.workspacePath);
        return undefined;
      });
      if (!retry) return this.readMcpDefaults();
      snapshot = retry;
    }
  }

  /** Resolves to null when the user cancels the confirmation. */
  async deleteMcpConfig(scope: McpConfigScope, name: string): Promise<McpDefaults | null> {
    const { files, workspacePath } = await this.readOpenCodeConfigObject(true);
    const definition = this.findMcpDefinition(files, scope, name);
    const inherited = this.resolveMcpServer(definition.files, name)!;
    // A project copy that only turns the global server on or off is meaningless without it.
    const overrides =
      definition.scope === 'global'
        ? definition.others.filter((file) =>
            this.isInheritedMcpCopy(this.mcpServer(file.config, name)!, inherited)
          )
        : [];
    const kept = definition.others.filter((file) => !overrides.includes(file));
    // Remove the definition first, so a failure cannot turn a disabled server back on.
    const targets = [...definition.files, ...overrides];
    const assertSaved = () => {
      const unsaved = targets.find((file) =>
        vscode.workspace.textDocuments.some(
          (document) => document.isDirty && isSameWorkspacePath(document.uri.fsPath, file.path)
        )
      );
      if (unsaved)
        throw new Error(`${unsaved.path} has unsaved changes; save before deleting an MCP server.`);
    };
    assertSaved();
    const detail = [
      `Removes its configuration from:\n${targets.map((file) => file.path).join('\n')}`,
    ];
    if (kept.length)
      detail.push(
        `${definition.scope === 'global' ? 'This project keeps its own configuration in' : 'The global configuration stays in'}:\n${kept.map((file) => file.path).join('\n')}`
      );
    // Webviews cannot show confirm(); use a native modal instead.
    const choice = await vscode.window.showWarningMessage(
      `Delete the MCP server "${name}" from ${definition.scope === 'global' ? 'your global configuration' : 'this project'}?`,
      { modal: true, detail: detail.join('\n\n') },
      'Delete'
    );
    if (choice !== 'Delete') return null;
    assertSaved();
    for (const file of targets) {
      await withOpenCodeConfigUpdateLock(getCanonicalOpenCodeConfigPath(file.path), async () => {
        const initialStat = await readConfigStat(file.uri);
        const raw = new TextDecoder().decode(await vscode.workspace.fs.readFile(file.uri));
        const config = parseOpenCodeConfig(raw, file.path);
        const server = this.mcpServer(config, name);
        if (!server) return;
        if (
          !isDeepStrictEqual(server, this.mcpServer(file.config, name)) ||
          !this.areConfigStatsEqual(initialStat, await readConfigStat(file.uri))
        )
          throw new Error(`${file.path} changed while deleting the MCP server; please retry.`);
        const next = applyJsoncChange(raw, this.mcpServerPath(config, name), undefined);
        await vscode.workspace.fs.writeFile(file.uri, new TextEncoder().encode(next));
      });
    }
    if (definition.scope === 'global') await this.callbacks.refreshOpenCodeGlobalConfig?.();
    if (definition.scope === 'project' || overrides.length)
      await this.callbacks.refreshOpenCodeConfig?.(undefined, undefined, workspacePath);
    return this.readMcpDefaults();
  }

  /** Resolves to false when the user cancels the confirmation. */
  async deleteSkill(id: string): Promise<boolean> {
    if (this.callbacks.server.isAttachOnly)
      throw new Error(
        'Delete the skill on the OpenCode server host. This connection is managed elsewhere.'
      );
    const workspacePath = this.getOpenCodeWorkspacePath();
    if (!(await deleteSkill(id, await this.requestServer('GET', '/skill')))) return false;
    // V2 watches skill folders; V1 keeps its list until the workspace reloads.
    if (this.callbacks.server.apiVersion === 1)
      await this.callbacks.refreshOpenCodeConfig?.(undefined, undefined, workspacePath);
    return true;
  }

  async updateMcpDefault(
    name: string,
    scope: 'global' | 'project',
    enabled: boolean | null
  ): Promise<McpDefaults> {
    if (enabled === null && scope !== 'project')
      throw new Error('Only a project MCP override can be cleared');
    let snapshot = await this.readOpenCodeConfigObject(true);
    const globalPaths = getOpenCodeConfigPaths();
    const selectTarget = (current: OpenCodeConfigSnapshot): OpenCodeConfigFile => {
      if (scope === 'project') return current.target;
      const candidates = current.files.filter((file) => globalPaths.includes(file.path));
      const configured = candidates.toReversed().find((file) => this.mcpServer(file.config, name));
      if (!configured)
        throw new Error(
          'This MCP is only configured in the project. Add it globally before changing its global default.'
        );
      return configured;
    };
    while (true) {
      const lockPath = getCanonicalOpenCodeConfigPath(selectTarget(snapshot).path);
      const result = await withOpenCodeConfigUpdateLock(lockPath, async () => {
        const current = await this.readOpenCodeConfigObject(true);
        const target = selectTarget(current);
        if (getCanonicalOpenCodeConfigPath(target.path) !== lockPath) return current;
        if (
          vscode.workspace.textDocuments.some(
            (document) => document.isDirty && isSameWorkspacePath(document.uri.fsPath, target.path)
          )
        ) {
          throw new Error(`${target.path} has unsaved changes; save before changing MCP defaults`);
        }
        const native = this.callbacks.server.apiVersion === 2;
        const globalServer = this.resolveMcpServer(
          current.files.filter((file) => globalPaths.includes(file.path)),
          name
        );
        const inherited =
          scope === 'global' ? globalServer : this.resolveMcpServer(current.files, name);
        if (!inherited) throw new Error(`MCP server ${name} is no longer configured`);
        const projectFiles = current.files.filter((file) => !globalPaths.includes(file.path));
        const projectFile = projectFiles.find((file) => file.path === target.path);
        const projectServer = projectFile ? this.mcpServer(projectFile.config, name) : null;
        const otherProjectFile = projectFiles.find(
          (file) => file.path !== target.path && this.mcpServer(file.config, name)
        );
        if (enabled === null) {
          if (!globalServer)
            throw new Error(`MCP server ${name} has no global configuration to fall back to`);
          if (otherProjectFile)
            throw new Error(`MCP server ${name} is also configured in ${otherProjectFile.path}`);
          if (projectServer && !this.isInheritedMcpCopy(projectServer, globalServer))
            throw new Error(
              `${target.path} has its own connection settings for ${name}; edit that file to use the global MCP`
            );
        }
        // Choosing the global value needs no project entry, so later global changes still apply.
        const canInherit =
          scope === 'project' &&
          !otherProjectFile &&
          globalServer !== null &&
          enabled === (globalServer.disabled !== true && globalServer.enabled !== false) &&
          (!projectServer || this.isInheritedMcpCopy(projectServer, globalServer));
        const removeOverride = enabled === null || canInherit;
        if (removeOverride && !projectServer) return undefined;
        const existingMcp = asRecord(target.config.mcp);
        const path =
          native && (asRecord(existingMcp?.servers) || !this.mcpServer(target.config, name))
            ? ['mcp', 'servers', name]
            : ['mcp', name];
        const server = { ...inherited };
        // V2 replaces the entire server entry. Copy its connection fields into a
        // project override rather than writing a disabled-only, invalid server.
        if (native && path.length === 3) {
          server.disabled = enabled === false;
          delete server.enabled;
        } else {
          server.enabled = enabled !== false;
          delete server.disabled;
        }
        const initialStat = await readConfigStat(target.uri);
        let raw = target.raw.trim() ? target.raw : '{}\n';
        if (!target.config.$schema && !removeOverride)
          raw = applyJsoncChange(raw, ['$schema'], 'https://opencode.ai/config.json');
        const configuredServer = this.mcpServer(target.config, name);
        if (removeOverride) raw = applyJsoncChange(raw, path, undefined);
        else if (configuredServer) {
          const key = native && path.length === 3 ? 'disabled' : 'enabled';
          raw = applyJsoncChange(raw, [...path, key], key === 'disabled' ? !enabled : enabled);
          const legacyKey = key === 'disabled' ? 'enabled' : 'disabled';
          if (Object.hasOwn(configuredServer, legacyKey))
            raw = applyJsoncChange(raw, [...path, legacyKey], undefined);
        } else raw = applyJsoncChange(raw, path, server);
        // Product decision: MCP defaults are configurable at any time, including while
        // sessions run, retry, or wait for a permission or question, in this or any other
        // project. Do not add a running-session gate here or in McpSettingsPanel; one was
        // reverted after briefly returning. Session MCP toggles cover the current turn.
        if (!this.areConfigStatsEqual(initialStat, await readConfigStat(target.uri))) {
          throw new Error(`${target.path} changed while updating MCP defaults; please retry`);
        }
        if (!initialStat)
          await vscode.workspace.fs.createDirectory(
            vscode.Uri.file(getOpenCodePathApi(target.path).dirname(target.path))
          );
        await vscode.workspace.fs.writeFile(target.uri, new TextEncoder().encode(raw));
        if (scope === 'global') await this.callbacks.refreshOpenCodeGlobalConfig?.();
        else
          await this.callbacks.refreshOpenCodeConfig?.(undefined, undefined, current.workspacePath);
        return undefined;
      });
      if (!result) return this.readMcpDefaults();
      snapshot = result;
    }
  }

  async readOpenCodeModelRouting(): Promise<OpenCodeModelRouting> {
    if (this.callbacks.server.isAttachOnly) {
      const config = asRecord(await this.requestServer('GET', '/config'));
      if (!config) throw new Error('OpenCode returned an invalid server configuration');
      return this.normalizeOpenCodeModelRouting(config);
    }
    const { files } = await this.readOpenCodeConfigObject(true);
    const routing = this.normalizeOpenCodeModelRoutingFiles(files);
    const providerConfigPaths = await this.readOpenCodeProviderConfigPaths(files);
    if (Object.keys(providerConfigPaths).length > 0)
      routing.providerConfigPaths = providerConfigPaths;
    return routing;
  }

  private normalizeOpenCodeModelRoutingFiles(files: OpenCodeConfigFile[]): OpenCodeModelRouting {
    const routing = this.normalizeOpenCodeModelRouting({});
    const globalPaths = getOpenCodeConfigPaths();
    let globalVisionModel: OpenCodeModelRouting['globalVisionModel'] = null;
    for (const { path, config } of files) {
      const next = this.normalizeOpenCodeModelRouting(config);
      Object.assign(routing.agentModels, next.agentModels);
      if (this.configuredSmallModel(config)?.value !== undefined) {
        routing.smallModel = next.smallModel;
        // A project small_model can override an inherited V2 title agent.
        if (this.callbacks.server.apiVersion === 2 && !next.agentModels.title)
          delete routing.agentModels.title;
      }
      if (globalPaths.includes(path) && next.agentModels.vision) {
        globalVisionModel = next.agentModels.vision;
      }
    }
    if (routing.agentModels.vision) routing.globalVisionModel = globalVisionModel;
    return routing;
  }

  private async readOpenCodeProviderConfigPaths(
    projectFiles: Array<{ path: string; config: Record<string, unknown> }>
  ) {
    const configuredPath = process.env.OPENCODE_CONFIG?.trim();
    const candidatePaths = [
      ...getOpenCodeConfigPaths(),
      ...(configuredPath ? [configuredPath] : []),
      ...projectFiles.map((file) => file.path),
    ].filter((path, index, paths) => paths.indexOf(path) === index);
    const projectConfigByPath = new Map(projectFiles.map((file) => [file.path, file.config]));
    const providerConfigPaths: Record<string, string[]> = {};

    for (const path of candidatePaths) {
      let config = projectConfigByPath.get(path);
      if (!config) {
        try {
          const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(path));
          config = parseOpenCodeConfig(new TextDecoder().decode(bytes), path);
        } catch {
          continue;
        }
      }

      const providers = asRecord(config.providers) ?? asRecord(config.provider);
      if (!providers) continue;
      for (const providerID of Object.keys(providers)) {
        (providerConfigPaths[providerID] ??= []).push(path);
      }
    }

    return providerConfigPaths;
  }

  async updateModelRouting(
    request: Extract<OpenCodeConfigRequest, { kind: 'update' }>
  ): Promise<OpenCodeModelRouting> {
    if (
      request.target === 'commit_message' ||
      request.target === 'review' ||
      request.target === 'auto_approve' ||
      request.target === 'prompt_completion' ||
      request.target === 'followups'
    ) {
      const config = vscode.workspace.getConfiguration('varro');
      const value = request.unset ? undefined : `${request.providerID}/${request.modelID}`;
      if (request.target === 'auto_approve') {
        await writeRenamedSetting('permissions.approveModel', value, config);
      } else {
        const key =
          request.target === 'commit_message'
            ? 'commitMessage.model'
            : request.target === 'review'
              ? 'walkthrough.model'
              : request.target === 'prompt_completion'
                ? 'promptCompletion.model'
                : 'followups.model';
        await config.update(key, value, vscode.ConfigurationTarget.Global);
      }
      return this.readOpenCodeModelRouting();
    }
    return this.updateOpenCodeModelRouting(request);
  }

  async disableOpenCodeProvider(providerID: string): Promise<void> {
    let snapshot = await this.readOpenCodeConfigObject();
    while (true) {
      const lockPath = getCanonicalOpenCodeConfigPath(snapshot.target.path);
      const result = await withOpenCodeConfigUpdateLock(lockPath, async () => {
        const current = await this.readOpenCodeConfigObject();
        const { target } = current;
        if (getCanonicalOpenCodeConfigPath(target.path) !== lockPath) return current;
        if (
          vscode.workspace.textDocuments.some(
            (document) => document.isDirty && isSameWorkspacePath(document.uri.fsPath, target.path)
          )
        ) {
          throw new Error(
            `${target.path} has unsaved changes; save or revert before disabling a provider`
          );
        }
        const initialStat = await readConfigStat(target.uri);
        const experimental = asRecord(current.config.experimental);
        // Preserve native policies when present; the legacy key still supports the v2 floor.
        const nativePolicies = current.config.policies !== undefined;
        const policies = nativePolicies ? current.config.policies : experimental?.policies;
        if (policies !== undefined && !Array.isArray(policies)) {
          throw new Error('Invalid OpenCode provider policies');
        }
        const nextPolicies = [
          ...(policies ?? []).filter((value: unknown) => {
            const policy = asRecord(value);
            return policy?.action !== 'provider.use' || policy.resource !== providerID;
          }),
          { action: 'provider.use', resource: providerID, effect: 'deny' },
        ];
        const raw = applyJsoncChange(
          target.raw.trim() ? target.raw : '{}\n',
          nativePolicies ? ['policies'] : ['experimental', 'policies'],
          nextPolicies
        );
        if (!this.areConfigStatsEqual(initialStat, await readConfigStat(target.uri))) {
          throw new Error(`${target.path} changed while disabling the provider; please retry`);
        }
        if (!initialStat)
          await vscode.workspace.fs.createDirectory(
            vscode.Uri.file(getOpenCodePathApi(target.path).dirname(target.path))
          );
        await vscode.workspace.fs.writeFile(target.uri, new TextEncoder().encode(raw));
        // Provider policies require a reload even when model routing is unchanged.
        await this.callbacks.refreshOpenCodeConfig?.(undefined, undefined, current.workspacePath);
        return undefined;
      });
      if (!result) return;
      snapshot = result;
    }
  }

  private async updateOpenCodeModelRouting(
    request: Extract<OpenCodeConfigRequest, { kind: 'update' }>
  ): Promise<OpenCodeModelRouting> {
    if (request.target !== 'small_model' && request.target !== 'agent') {
      throw new Error('Unsupported OpenCode model routing target');
    }
    let snapshot = await this.readOpenCodeConfigObject(true);
    while (true) {
      const candidate = this.selectOpenCodeModelRoutingTarget(request, snapshot);
      if (!candidate) return this.normalizeOpenCodeModelRoutingFiles(snapshot.files);
      const lockPath = getCanonicalOpenCodeConfigPath(candidate.path);
      const result = await withOpenCodeConfigUpdateLock(lockPath, async () => {
        const currentSnapshot = await this.readOpenCodeConfigObject(true);
        const target = this.selectOpenCodeModelRoutingTarget(request, currentSnapshot);
        if (!target) {
          return {
            kind: 'complete' as const,
            routing: this.normalizeOpenCodeModelRoutingFiles(currentSnapshot.files),
          };
        }
        if (getCanonicalOpenCodeConfigPath(target.path) !== lockPath) {
          return { kind: 'retry' as const, snapshot: currentSnapshot };
        }

        const { workspacePath, files, config } = currentSnapshot;
        const globalVision = request.target === 'agent' && request.agentName === 'vision';
        const targetLabel = globalVision
          ? `Global ${target.path}`
          : `Project ${target.path.endsWith('.jsonc') ? 'opencode.jsonc' : 'opencode.json'}`;
        const { uri } = target;
        const dirtyDocument = vscode.workspace.textDocuments.find(
          (document) =>
            document.isDirty &&
            (document.uri.toString() === uri.toString() ||
              isSameWorkspacePath(document.uri.fsPath, uri.fsPath))
        );
        if (dirtyDocument) {
          throw new Error(
            `${targetLabel} has unsaved changes; save or revert the document before updating model routing`
          );
        }
        const initialStat = await readConfigStat(uri);
        let nextRaw = target.raw.trim() ? target.raw : '{}\n';
        if (
          !request.unset &&
          (typeof target.config.$schema !== 'string' || !target.config.$schema.trim())
        ) {
          nextRaw = applyJsoncChange(nextRaw, ['$schema'], 'https://opencode.ai/config.json');
        }

        const modelRef = `${request.providerID}/${request.modelID}`;
        const titleKey =
          request.target === 'small_model'
            ? this.smallModelWriteKey(target.config, config)
            : undefined;
        const nativeAgent = asRecord(asRecord(target.config.agents)?.[request.agentName || '']);
        const agentKey =
          titleKey ??
          ((
            request.unset
              ? parseModelRoute(nativeAgent?.model) !== null
              : globalVision
                ? nativeAgent !== undefined ||
                  (asRecord(asRecord(target.config.agent)?.vision) === undefined &&
                    this.callbacks.server.apiVersion === 2)
                : target.config.agents !== undefined ||
                  (target.config.agent === undefined && config.agents !== undefined)
          )
            ? 'agents'
            : 'agent');
        if (agentKey === 'small_model') {
          nextRaw = applyJsoncChange(
            nextRaw,
            ['small_model'],
            request.unset ? undefined : modelRef
          );
        } else {
          const agentName = titleKey ? 'title' : request.agentName;
          if (!agentName) {
            throw new Error('Agent name is required');
          }
          if (globalVision && !request.unset) {
            let existing: Record<string, unknown> = {};
            const globalPaths = getOpenCodeConfigPaths();
            for (const file of files) {
              if (!globalPaths.includes(file.path)) continue;
              existing = mergeOpenCodeConfig(
                existing,
                mergeOpenCodeConfig(
                  asRecord(asRecord(file.config.agent)?.vision) ?? {},
                  asRecord(asRecord(file.config.agents)?.vision) ?? {}
                )
              );
            }
            const defaults = {
              description: VARRO_VISION_AGENT_DESCRIPTION,
              mode: 'subagent',
              [agentKey === 'agents' ? 'system' : 'prompt']: VARRO_VISION_AGENT_PROMPT,
              [agentKey === 'agents' ? 'permissions' : 'permission']:
                agentKey === 'agents'
                  ? [
                      { action: 'read', resource: '*', effect: 'allow' },
                      { action: 'edit', resource: '*', effect: 'deny' },
                      { action: 'shell', resource: '*', effect: 'deny' },
                    ]
                  : { read: 'allow', edit: 'deny', bash: 'deny' },
            };
            for (const [key, value] of Object.entries(defaults)) {
              const hasExisting =
                key === 'system' || key === 'prompt'
                  ? existing.system !== undefined || existing.prompt !== undefined
                  : key === 'permissions' || key === 'permission'
                    ? existing.permissions !== undefined || existing.permission !== undefined
                    : existing[key] !== undefined;
              if (!hasExisting)
                nextRaw = applyJsoncChange(nextRaw, [agentKey, agentName, key], value);
            }
          }
          nextRaw = applyJsoncChange(
            nextRaw,
            [agentKey, agentName, 'model'],
            request.unset ? undefined : modelRef
          );
          if (request.unset) {
            let nextConfig = parseOpenCodeConfig(nextRaw, target.path);
            const agentConfig = asRecord(asRecord(nextConfig[agentKey])?.[agentName]);
            const masksLegacyTitle =
              agentKey === 'agents' &&
              agentName === 'title' &&
              (nextConfig.small_model !== undefined ||
                asRecord(asRecord(nextConfig.agent)?.title)?.model !== undefined);
            if (agentConfig && Object.keys(agentConfig).length === 0 && !masksLegacyTitle) {
              nextRaw = applyJsoncChange(nextRaw, [agentKey, agentName], undefined);
              nextConfig = parseOpenCodeConfig(nextRaw, target.path);
              const agents = asRecord(nextConfig[agentKey]);
              if (agents && Object.keys(agents).length === 0) {
                nextRaw = applyJsoncChange(nextRaw, [agentKey], undefined);
              }
            }
          }
        }

        const nextTargetConfig = parseOpenCodeConfig(nextRaw, target.path);
        const encoded = new TextEncoder().encode(nextRaw.endsWith('\n') ? nextRaw : `${nextRaw}\n`);
        const latestStat = await readConfigStat(uri);
        if (!this.areConfigStatsEqual(initialStat, latestStat)) {
          throw new Error(`${targetLabel} changed while updating model routing; please retry`);
        }
        const previousRouting = this.normalizeOpenCodeModelRoutingFiles(files);
        if (!initialStat)
          await vscode.workspace.fs.createDirectory(
            vscode.Uri.file(getOpenCodePathApi(target.path).dirname(target.path))
          );
        await vscode.workspace.fs.writeFile(uri, encoded);
        const updatedFiles = files.map((file) =>
          file.path === target.path ? { ...file, config: nextTargetConfig } : file
        );
        if (!files.some((file) => file.path === target.path)) {
          if (globalVision) updatedFiles.unshift({ ...target, config: nextTargetConfig });
          else updatedFiles.push({ ...target, config: nextTargetConfig });
        }
        const currentRouting = this.normalizeOpenCodeModelRoutingFiles(updatedFiles);
        if (globalVision) await this.callbacks.refreshOpenCodeGlobalConfig?.();
        else
          await this.callbacks.refreshOpenCodeConfig?.(
            previousRouting,
            currentRouting,
            workspacePath
          );
        return { kind: 'complete' as const, routing: currentRouting };
      });
      if (result.kind === 'complete') return result.routing;
      snapshot = result.snapshot;
    }
  }

  private usesNativePermissionConfig(config: Record<string, unknown>): boolean {
    return (
      Array.isArray(config.permissions) ||
      (this.callbacks.server.apiVersion === 2 && config.permission === undefined)
    );
  }

  private async readPermissionConfigSnapshot(
    scope: 'project' | 'global'
  ): Promise<OpenCodeConfigSnapshot> {
    const snapshot = await this.readOpenCodeConfigObject(scope === 'global');
    if (scope === 'project') return snapshot;
    if (this.callbacks.server.apiVersion !== 2)
      throw new Error('Global permission management requires OpenCode V2');
    const paths = getOpenCodeConfigPaths();
    const globalFiles = snapshot.files.filter((file) => paths.includes(file.path));
    const target = globalFiles.at(-1);
    if (target)
      return {
        ...snapshot,
        target,
        config: globalFiles.reduce<Record<string, unknown>>(
          (merged, file) => mergeOpenCodeConfig(merged, file.config),
          {}
        ),
      };
    const path = paths.find(
      (candidate) => getOpenCodePathApi(candidate).basename(candidate) === 'opencode.json'
    );
    if (!path) throw new Error('Could not resolve the global OpenCode config');
    return {
      ...snapshot,
      target: { path, uri: vscode.Uri.file(path), raw: '{}\n', config: {} },
      config: {},
    };
  }

  async allowOpenCodeConfigPermission(
    permission: string,
    patterns: string[],
    scope: 'project' | 'global' = 'project'
  ) {
    let snapshot = await this.readPermissionConfigSnapshot(scope);
    while (true) {
      const lockPath = getCanonicalOpenCodeConfigPath(snapshot.target.path);
      const result = await withOpenCodeConfigUpdateLock(lockPath, async () => {
        const currentSnapshot = await this.readPermissionConfigSnapshot(scope);
        const { target } = currentSnapshot;
        if (getCanonicalOpenCodeConfigPath(target.path) !== lockPath) {
          return { kind: 'retry' as const, snapshot: currentSnapshot };
        }

        const dirtyDocument = vscode.workspace.textDocuments.find(
          (document) =>
            document.isDirty &&
            (document.uri.toString() === target.uri.toString() ||
              isSameWorkspacePath(document.uri.fsPath, target.uri.fsPath))
        );
        if (dirtyDocument) {
          throw new Error(
            `${target.path} has unsaved changes; save or revert the document before updating permissions`
          );
        }

        const native = this.usesNativePermissionConfig(target.config);
        const existingNativeRules = Array.isArray(target.config.permissions)
          ? target.config.permissions
          : [];
        const nativeRules = native
          ? appendNativePermissionAllows(existingNativeRules, v2Action(permission), patterns)
          : [];
        if (native && nativeRules.length === existingNativeRules.length) {
          return { kind: 'complete' as const };
        }

        const initialStat = await readConfigStat(target.uri);
        let nextRaw = target.raw.trim() ? target.raw : '{}\n';
        if (typeof target.config.$schema !== 'string' || !target.config.$schema.trim()) {
          nextRaw = applyJsoncChange(
            nextRaw,
            ['$schema'],
            'https://opencode.ai/config.json',
            Array.isArray(target.config.permissions)
          );
        }

        const targetPermissionConfig = target.config.permission;
        const effectivePermissionConfig = currentSnapshot.config.permission;
        const scalarConfigPermission = isScalarConfigPermission(permission);
        if (!native && scalarConfigPermission && patterns.some((pattern) => pattern !== '*')) {
          throw new Error(
            `Project permission ${permission} only supports the wildcard pattern in OpenCode config`
          );
        }
        const fallbackAction = isPermissionAction(targetPermissionConfig)
          ? targetPermissionConfig
          : isPermissionAction(effectivePermissionConfig)
            ? effectivePermissionConfig
            : null;
        if (native) {
          nextRaw = editNativePermissionConfig(nextRaw, nativeRules);
        } else if (fallbackAction) {
          const permissionConfig: Record<string, unknown> = { '*': fallbackAction };
          permissionConfig[permission] = scalarConfigPermission
            ? 'allow'
            : Object.fromEntries(patterns.map((pattern) => [pattern, 'allow']));
          nextRaw = applyJsoncChange(nextRaw, ['permission'], permissionConfig);
        } else if (scalarConfigPermission) {
          nextRaw = applyJsoncChange(nextRaw, ['permission', permission], 'allow');
        } else {
          const targetPermission = asRecord(target.config.permission)?.[permission];
          const effectivePermission = asRecord(currentSnapshot.config.permission)?.[permission];
          const rules: Record<string, unknown> =
            typeof targetPermission === 'string'
              ? { '*': targetPermission }
              : asRecord(targetPermission)
                ? { ...asRecord(targetPermission) }
                : typeof effectivePermission === 'string'
                  ? { '*': effectivePermission }
                  : {};
          for (const pattern of patterns) rules[pattern] = 'allow';
          nextRaw = applyJsoncChange(nextRaw, ['permission', permission], rules);
        }

        const latestStat = await readConfigStat(target.uri);
        if (!this.areConfigStatsEqual(initialStat, latestStat)) {
          throw new Error(
            `Project ${target.path.endsWith('.jsonc') ? 'opencode.jsonc' : 'opencode.json'} changed while updating permissions; please retry`
          );
        }
        const encoded = new TextEncoder().encode(nextRaw.endsWith('\n') ? nextRaw : `${nextRaw}\n`);
        if (!initialStat)
          await vscode.workspace.fs.createDirectory(
            vscode.Uri.file(getOpenCodePathApi(target.path).dirname(target.path))
          );
        await vscode.workspace.fs.writeFile(target.uri, encoded);
        return { kind: 'complete' as const };
      });
      if (result.kind === 'complete') return;
      snapshot = result.snapshot;
    }
  }

  private normalizeOpenCodePermissionRules(value: unknown): PermissionRule[] {
    if (Array.isArray(value)) {
      return value.flatMap((item) => {
        const rule = asRecord(item);
        if (
          typeof rule?.action !== 'string' ||
          typeof rule.resource !== 'string' ||
          !isPermissionAction(rule.effect)
        )
          return [];
        return [{ permission: v1Action(rule.action), pattern: rule.resource, action: rule.effect }];
      });
    }
    if (isPermissionAction(value)) {
      return [{ permission: '*', pattern: '*', action: value }];
    }
    const permissions = asRecord(value);
    if (!permissions) return [];
    const rules: PermissionRule[] = [];
    for (const [permission, setting] of Object.entries(permissions)) {
      if (setting === 'allow' || setting === 'ask' || setting === 'deny') {
        rules.push({ permission, pattern: '*', action: setting });
        continue;
      }
      const patterns = asRecord(setting);
      if (!patterns) continue;
      for (const [pattern, action] of Object.entries(patterns)) {
        if (action === 'allow' || action === 'ask' || action === 'deny') {
          rules.push({ permission, pattern, action });
        }
      }
    }
    return rules;
  }

  normalizeSessionPermissionRules(value: unknown): PermissionRule[] {
    if (!Array.isArray(value)) return [];
    const rules: PermissionRule[] = [];
    for (const item of value) {
      const rule = asRecord(item);
      if (
        typeof rule?.permission !== 'string' ||
        typeof rule.pattern !== 'string' ||
        (rule.action !== 'allow' && rule.action !== 'ask' && rule.action !== 'deny')
      ) {
        continue;
      }
      rules.push({
        permission: rule.permission,
        pattern: rule.pattern,
        action: rule.action,
      });
    }
    return rules;
  }

  async readServerMemoryPermissions(
    sessionID?: string,
    directory?: string,
    mutation?:
      | { kind: 'remove'; id: string }
      | { kind: 'update'; id: string; permission: string; pattern: string }
  ): Promise<OpenCodeServerMemoryPermissions> {
    const serverURL = this.callbacks.server.url;
    const apiVersion = this.callbacks.server.apiVersion;
    const assertServerCurrent = () => {
      if (
        this.callbacks.server.url !== serverURL ||
        this.callbacks.server.apiVersion !== apiVersion
      )
        throw new Error('OpenCode server changed. Refresh saved approvals before retrying.');
    };
    const project = asRecord(
      await this.requestServer(
        'GET',
        sessionID ? `/session/${encodeURIComponent(sessionID)}` : '/project/current',
        undefined,
        { directory }
      )
    );
    const projectID =
      typeof (sessionID ? project?.projectID : project?.id) === 'string'
        ? sessionID
          ? project?.projectID
          : project?.id
        : '';
    if (typeof projectID !== 'string' || !projectID) throw new Error('Project is unavailable');
    const list = () => this.listServerMemoryPermissions(projectID, directory);

    const current = await list();
    if (!mutation) return current;
    assertServerCurrent();
    if (!current.supported)
      throw new Error('Saved permissions are unavailable on this OpenCode server');
    if (current.stale)
      throw new Error('Could not refresh saved permissions. Retry before changing approvals.');
    if (mutation.id.startsWith('legacy:')) {
      throw new Error('Restart OpenCode to clear this server-memory allowance');
    }
    const candidates =
      mutation.kind === 'remove'
        ? [...current.rules, ...(current.untrackedRules ?? [])]
        : current.rules;
    const savedRule = candidates.find(
      (rule) => rule.id === mutation.id && rule.projectID === projectID
    );
    if (!savedRule) {
      throw new Error('Saved permission not found for this project');
    }
    const path = `/api/permission/saved/${encodeURIComponent(mutation.id)}`;
    if (mutation.kind === 'update') {
      if (!savedRule.editable)
        throw new Error('Saved-permission editing is unavailable on this OpenCode server');
      const response = asRecord(
        await this.requestServer(
          'PATCH',
          path,
          {
            action: v2Action(mutation.permission),
            resource: mutation.pattern,
          },
          { directory }
        )
      );
      const updated = asRecord(response?.data);
      assertServerCurrent();
      if (
        updated?.id !== savedRule.id ||
        updated.projectID !== projectID ||
        updated.action !== v2Action(mutation.permission) ||
        updated.resource !== mutation.pattern
      )
        throw new Error('Could not verify the saved-permission update. Refresh before retrying.');
      await this.callbacks.rememberServerMemoryPermissions([
        {
          id: savedRule.id,
          projectID,
          permission: v1Action(updated.action),
          pattern: mutation.pattern,
        },
      ]);
    } else {
      await this.requestServer('DELETE', path, undefined, { directory });
      assertServerCurrent();
      const next = await list();
      assertServerCurrent();
      if (!next.supported || next.stale)
        throw new Error(
          'Removal was sent, but could not be verified. Refresh saved approvals to check.'
        );
      if ([...next.rules, ...(next.untrackedRules ?? [])].some((rule) => rule.id === savedRule.id))
        throw new Error('OpenCode still reports this saved approval. Refresh before retrying.');
      await this.callbacks.forgetServerMemoryPermission(savedRule);
      return apiVersion === 2 ? next : list();
    }
    return list();
  }

  private async listServerMemoryPermissions(
    projectID: string,
    directory?: string
  ): Promise<OpenCodeServerMemoryPermissions> {
    const serverURL = this.callbacks.server.url;
    const apiVersion = this.callbacks.server.apiVersion;
    const legacyRules = [...this.callbacks.getServerMemoryPermissions(projectID)];
    try {
      const response = await this.requestServer(
        'GET',
        `/api/permission/saved?projectID=${encodeURIComponent(projectID)}`,
        undefined,
        { directory }
      );
      const record = asRecord(response);
      const values = Array.isArray(response) ? response : record?.data;
      if (!Array.isArray(values)) {
        return {
          supported: false,
          rules: [],
          reason: 'The OpenCode server returned an unsupported saved-permission response.',
        };
      }
      let editable = false;
      if (this.callbacks.server.apiVersion === 2) {
        try {
          editable = getOpenCodeApiCapabilities(
            await this.requestServer('GET', '/openapi.json', undefined, { directory })
          ).savedPermissionEditing;
        } catch (cause) {
          // Optional editing discovery must not disable existing list/remove support.
          logger.warn(
            `Could not discover saved-permission editing: ${cause instanceof Error ? cause.message : String(cause)}`
          );
        }
      }
      const savedRules: OpenCodeServerMemoryPermission[] = [];
      for (const value of values) {
        const saved = asRecord(value);
        if (
          typeof saved?.id !== 'string' ||
          typeof saved.projectID !== 'string' ||
          typeof saved.action !== 'string' ||
          typeof saved.resource !== 'string'
        ) {
          throw new Error(
            'OpenCode returned an invalid saved-permission record. Refresh before retrying.'
          );
        }
        if (saved.projectID !== projectID) continue;
        const rule: OpenCodeServerMemoryPermission = {
          id: saved.id,
          projectID: saved.projectID,
          permission:
            this.callbacks.server.apiVersion === 2 ? v1Action(saved.action) : saved.action,
          pattern: saved.resource,
        };
        savedRules.push(rule);
      }
      if (
        this.callbacks.server.url !== serverURL ||
        this.callbacks.server.apiVersion !== apiVersion
      )
        throw new Error('OpenCode server changed. Refresh saved approvals before retrying.');
      const observedScopes = new Set(
        legacyRules
          .filter((rule) => rule.id.startsWith('legacy:'))
          .map((rule) => `${rule.permission}\0${rule.pattern}`)
      );
      const observedIDs = new Set(legacyRules.map((rule) => rule.id));
      const observedSavedRules = savedRules.filter(
        (rule) =>
          observedIDs.has(rule.id) || observedScopes.has(`${rule.permission}\0${rule.pattern}`)
      );
      if (editable) {
        for (const rule of observedSavedRules) rule.editable = true;
      }
      const savedScopes = new Set(
        observedSavedRules.map((rule) => `${rule.permission}\0${rule.pattern}`)
      );
      if (this.callbacks.server.apiVersion === 2) {
        // Follow native IDs across other clients' edits, not stale mirrored scopes.
        const savedIDs = new Set(observedSavedRules.map((rule) => rule.id));
        for (const rule of legacyRules) {
          if (
            rule.id.startsWith('legacy:')
              ? savedScopes.has(`${rule.permission}\0${rule.pattern}`)
              : !savedIDs.has(rule.id)
          )
            await this.callbacks.forgetServerMemoryPermission(rule);
        }
        await this.callbacks.rememberServerMemoryPermissions(observedSavedRules);
      }
      const result: OpenCodeServerMemoryPermissions = {
        supported: true,
        rules: [
          ...observedSavedRules,
          ...legacyRules.filter(
            (rule) =>
              (this.callbacks.server.apiVersion !== 2 || rule.id.startsWith('legacy:')) &&
              !savedScopes.has(`${rule.permission}\0${rule.pattern}`)
          ),
        ],
      };
      if (this.callbacks.server.apiVersion === 2) {
        const managedIDs = new Set(observedSavedRules.map((rule) => rule.id));
        const untracked = savedRules.filter((rule) => !managedIDs.has(rule.id));
        if (untracked.length > 0) result.untrackedRules = untracked;
      }
      return result;
    } catch (cause) {
      if (legacyRules.length > 0) {
        const fallback: OpenCodeServerMemoryPermissions = {
          supported: true,
          rules: legacyRules.map((rule) => {
            const cachedRule = { ...rule };
            delete cachedRule.editable;
            return cachedRule;
          }),
        };
        if (this.callbacks.server.apiVersion === 2)
          fallback.stale =
            cause instanceof Error ? cause.message : 'Could not refresh saved permissions';
        return fallback;
      }
      return {
        supported: false,
        rules: [],
        reason:
          cause instanceof Error
            ? `Saved permissions are unavailable: ${cause.message}`
            : 'Saved permissions are unavailable on this OpenCode server.',
      };
    }
  }

  async rememberApprovedServerMemoryPermissions(
    rules: readonly OpenCodeServerMemoryPermission[],
    directory?: string
  ): Promise<void> {
    await this.callbacks.rememberServerMemoryPermissions(rules);
    if (this.callbacks.server.apiVersion !== 2) return;
    // Resolve native IDs immediately after acknowledgement, even if the settings panel stays closed.
    for (const projectID of new Set(rules.map((rule) => rule.projectID))) {
      await this.listServerMemoryPermissions(projectID, directory);
    }
  }

  async prepareLegacyServerMemoryRules(
    method: string,
    path: string,
    body: unknown,
    directory: string | null | undefined
  ): Promise<OpenCodeServerMemoryPermission[]> {
    if (method !== 'POST' || asRecord(body)?.reply !== 'always') return [];
    const match = new URL(path, 'http://localhost').pathname.match(
      /^\/permission\/([^/]+)\/reply$/
    );
    if (!match?.[1]) return [];

    try {
      const permissionID = decodeURIComponent(match[1]);
      const pending = await this.requestServer('GET', '/permission', undefined, {
        directory: directory ?? undefined,
      });
      if (!Array.isArray(pending)) return [];
      const request = pending
        .map((value) => asRecord(asRecord(value)?.info) ?? asRecord(value))
        .find((value) => {
          const id = value?.id ?? value?.permissionID ?? value?.requestID;
          return id === permissionID;
        });
      const sessionID = typeof request?.sessionID === 'string' ? request.sessionID : '';
      const permission =
        typeof request?.permission === 'string'
          ? request.permission.trim()
          : typeof request?.type === 'string'
            ? request.type.trim()
            : '';
      const patterns = Array.isArray(request?.always)
        ? request.always
            .filter((value): value is string => typeof value === 'string')
            .map((value) => value.trim())
            .filter(Boolean)
        : [];
      if (!sessionID || !permission || patterns.length === 0) return [];
      const session = asRecord(
        await this.requestServer('GET', `/session/${encodeURIComponent(sessionID)}`, undefined, {
          directory: directory ?? undefined,
        })
      );
      const projectID = typeof session?.projectID === 'string' ? session.projectID : '';
      if (!projectID) return [];
      return [...new Set(patterns)].map((pattern, index) => ({
        id: `legacy:${permissionID}:${index}`,
        projectID,
        permission,
        pattern,
        retractable: false,
      }));
    } catch (cause) {
      logger.warn(
        `Could not mirror server-memory permission: ${cause instanceof Error ? cause.message : String(cause)}`
      );
      return [];
    }
  }

  async readOpenCodePermissionConfig(): Promise<OpenCodePermissionConfig> {
    const snapshot = await this.readOpenCodeConfigObject();
    const targetPath = getCanonicalOpenCodeConfigPath(snapshot.target.path);
    const globalConfig = await this.readGlobalOpenCodePermissionConfig();
    const effectiveConfig = mergeOpenCodeConfig(globalConfig.config, snapshot.config);
    const result: OpenCodePermissionConfig = {
      targetPath: snapshot.target.path,
      projectRules: this.normalizeOpenCodePermissionRules(
        snapshot.target.config.permissions ?? snapshot.target.config.permission
      ),
      inheritedSources: [
        ...globalConfig.sources,
        ...snapshot.files
          .filter((file) => getCanonicalOpenCodeConfigPath(file.path) !== targetPath)
          .map<OpenCodePermissionConfigSource>((file) => ({
            path: file.path,
            rules: this.normalizeOpenCodePermissionRules(
              file.config.permissions ?? file.config.permission
            ),
            scope: isSameWorkspacePath(
              getOpenCodePathApi(file.path).dirname(file.path),
              snapshot.workspacePath
            )
              ? 'project'
              : 'parent',
          })),
      ]
        .filter((source) => source.rules.length > 0)
        .toReversed(),
      effectiveRules: this.normalizeOpenCodePermissionRules(
        effectiveConfig.permissions ?? effectiveConfig.permission
      ),
    };
    if (this.usesNativePermissionConfig(snapshot.target.config)) result.supportsPatterns = true;
    return result;
  }

  async readOpenCodeGlobalPermissionConfig(): Promise<OpenCodeGlobalPermissionConfig> {
    const { target } = await this.readPermissionConfigSnapshot('global');
    return {
      targetPath: target.path,
      rules: this.normalizeOpenCodePermissionRules(
        target.config.permissions ?? target.config.permission
      ),
      supportsPatterns: this.usesNativePermissionConfig(target.config),
    };
  }

  private async readGlobalOpenCodePermissionConfig(): Promise<{
    config: Record<string, unknown>;
    sources: OpenCodePermissionConfigSource[];
  }> {
    const configuredPath = process.env.OPENCODE_CONFIG?.trim();
    const paths = [...getOpenCodeConfigPaths(), ...(configuredPath ? [configuredPath] : [])].filter(
      (path, index, values) => values.indexOf(path) === index
    );
    let effectiveConfig: Record<string, unknown> = {};
    const sources: OpenCodePermissionConfigSource[] = [];
    for (const path of paths) {
      try {
        const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(path));
        const config = parseOpenCodeConfig(new TextDecoder().decode(bytes), path);
        effectiveConfig = mergeOpenCodeConfig(effectiveConfig, config);
        sources.push({
          path,
          rules: this.normalizeOpenCodePermissionRules(config.permissions ?? config.permission),
          scope: 'global',
        });
      } catch {
        // Missing or unreadable optional global config files do not block project settings.
      }
    }
    return { config: effectiveConfig, sources };
  }

  async updateOpenCodePermissionConfig(rules: PermissionRule[]): Promise<OpenCodePermissionConfig> {
    await this.writeOpenCodePermissionConfig(rules, 'project');
    return this.readOpenCodePermissionConfig();
  }

  async updateOpenCodeGlobalPermissionConfig(
    rules: PermissionRule[]
  ): Promise<OpenCodeGlobalPermissionConfig> {
    await this.writeOpenCodePermissionConfig(rules, 'global');
    return this.readOpenCodeGlobalPermissionConfig();
  }

  private async writeOpenCodePermissionConfig(
    rules: PermissionRule[],
    scope: 'project' | 'global'
  ): Promise<void> {
    let snapshot = await this.readPermissionConfigSnapshot(scope);
    while (true) {
      const lockPath = getCanonicalOpenCodeConfigPath(snapshot.target.path);
      const result = await withOpenCodeConfigUpdateLock(lockPath, async () => {
        const currentSnapshot = await this.readPermissionConfigSnapshot(scope);
        const { target } = currentSnapshot;
        if (getCanonicalOpenCodeConfigPath(target.path) !== lockPath) {
          return { kind: 'retry' as const, snapshot: currentSnapshot };
        }
        const dirtyDocument = vscode.workspace.textDocuments.find(
          (document) =>
            document.isDirty &&
            (document.uri.toString() === target.uri.toString() ||
              isSameWorkspacePath(document.uri.fsPath, target.uri.fsPath))
        );
        if (dirtyDocument) {
          throw new Error(
            `Project ${target.path.endsWith('.jsonc') ? 'opencode.jsonc' : 'opencode.json'} has unsaved changes; save or revert the document before updating permissions`
          );
        }

        const initialStat = await readConfigStat(target.uri);
        let nextRaw = target.raw.trim() ? target.raw : '{}\n';
        if (typeof target.config.$schema !== 'string' || !target.config.$schema.trim()) {
          nextRaw = applyJsoncChange(
            nextRaw,
            ['$schema'],
            'https://opencode.ai/config.json',
            Array.isArray(target.config.permissions)
          );
        }
        const permissionConfig: Record<
          string,
          PermissionRule['action'] | Record<string, PermissionRule['action']>
        > = {};
        const native = this.usesNativePermissionConfig(target.config);
        for (const rule of rules) {
          if (!native && isScalarConfigPermission(rule.permission)) {
            if (rule.pattern !== '*') {
              throw new Error(
                `Project permission ${rule.permission} only supports the wildcard pattern in OpenCode config`
              );
            }
            permissionConfig[rule.permission] = rule.action;
            continue;
          }
          const permissionRules = permissionConfig[rule.permission];
          const patterns =
            permissionRules && typeof permissionRules !== 'string' ? permissionRules : {};
          patterns[rule.pattern] = rule.action;
          permissionConfig[rule.permission] = patterns;
        }
        nextRaw = native
          ? editNativePermissionConfig(
              nextRaw,
              rules.map((rule) => ({
                action: v2Action(rule.permission),
                resource: rule.pattern,
                effect: rule.action,
              }))
            )
          : applyJsoncChange(
              nextRaw,
              ['permission'],
              rules.length > 0 ? permissionConfig : undefined
            );

        const latestStat = await readConfigStat(target.uri);
        if (!this.areConfigStatsEqual(initialStat, latestStat)) {
          throw new Error(
            `Project ${target.path.endsWith('.jsonc') ? 'opencode.jsonc' : 'opencode.json'} changed while updating permissions; please retry`
          );
        }
        const encoded = new TextEncoder().encode(nextRaw.endsWith('\n') ? nextRaw : `${nextRaw}\n`);
        if (!initialStat)
          await vscode.workspace.fs.createDirectory(
            vscode.Uri.file(getOpenCodePathApi(target.path).dirname(target.path))
          );
        await vscode.workspace.fs.writeFile(target.uri, encoded);
        return { kind: 'complete' as const };
      });
      if (result.kind === 'complete') return;
      snapshot = result.snapshot;
    }
  }

  private selectOpenCodeModelRoutingTarget(
    request: Extract<OpenCodeConfigRequest, { kind: 'update' }>,
    snapshot: OpenCodeConfigSnapshot
  ): OpenCodeConfigFile | null {
    const globalPaths = getOpenCodeConfigPaths();
    const globalVision = request.target === 'agent' && request.agentName === 'vision';
    const candidates = snapshot.files.filter(
      (file) => globalPaths.includes(file.path) === globalVision
    );
    if (globalVision && !request.unset) {
      const path = globalPaths.find(
        (candidate) => getOpenCodePathApi(candidate).basename(candidate) === 'opencode.json'
      );
      if (!path) throw new Error('Could not resolve global OpenCode config');
      return candidates.at(-1) ?? { path, uri: vscode.Uri.file(path), raw: '{}\n', config: {} };
    }
    if (!request.unset) return snapshot.target;
    return (
      candidates.toReversed().find((file) => {
        const route =
          request.target === 'small_model'
            ? parseModelRoute(this.configuredSmallModel(file.config)?.value)
            : parseModelRoute(
                asRecord(asRecord(file.config.agents)?.[request.agentName || ''])?.model ??
                  asRecord(asRecord(file.config.agent)?.[request.agentName || ''])?.model
              );
        return route?.providerID === request.providerID && route.modelID === request.modelID;
      }) ?? null
    );
  }

  private areConfigStatsEqual(left: vscode.FileStat | null, right: vscode.FileStat | null) {
    if (left === null || right === null) {
      return left === right;
    }
    return left.mtime === right.mtime && left.size === right.size;
  }
}

export async function openGlobalOpenCodeConfig(): Promise<void> {
  const candidates = getOpenCodeConfigPaths();
  await openOpenCodeConfigFile(candidates, candidates[1]!);
}

async function openOpenCodeConfigFile(candidates: string[], defaultPath: string): Promise<void> {
  let path = defaultPath;
  for (const candidate of candidates.toReversed()) {
    if (await readConfigStat(vscode.Uri.file(candidate))) {
      path = candidate;
      break;
    }
  }
  const uri = vscode.Uri.file(path);
  await withOpenCodeConfigUpdateLock(getCanonicalOpenCodeConfigPath(path), async () => {
    if (await readConfigStat(uri)) return;
    if (
      vscode.workspace.textDocuments.some((document) =>
        isSameWorkspacePath(document.uri.fsPath, path)
      )
    )
      return;
    await vscode.workspace.fs.createDirectory(
      vscode.Uri.file(getOpenCodePathApi(path).dirname(path))
    );
    await vscode.workspace.fs.writeFile(
      uri,
      new TextEncoder().encode('{\n  "$schema": "https://opencode.ai/config.json"\n}\n')
    );
  });
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), {
    preview: false,
  });
}

async function readConfigStat(uri: vscode.Uri) {
  try {
    return await vscode.workspace.fs.stat(uri);
  } catch (err) {
    if (
      err &&
      typeof err === 'object' &&
      'code' in err &&
      (err.code === 'FileNotFound' || err.code === 'ENOENT')
    ) {
      return null;
    }
    throw err;
  }
}

export function resolveOpenCodeProjectConfigPaths(
  directory: string,
  pathExists: (path: string) => boolean = existsSync,
  apiVersion: 1 | 2 = 1
) {
  const files: string[] = [];
  const directories: string[] = [];
  const pathApi = getOpenCodePathApi(directory);
  let current = pathApi.resolve(directory);
  while (true) {
    directories.push(current);
    for (const name of ['opencode.jsonc', 'opencode.json']) {
      const candidate = pathApi.join(current, name);
      if (pathExists(candidate)) files.push(candidate);
    }
    if (apiVersion === 1 && pathExists(pathApi.join(current, '.git'))) break;
    const parent = pathApi.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const ordered = files.toReversed();
  if (apiVersion === 2) {
    for (const ancestor of directories.toReversed()) {
      for (const name of ['opencode.json', 'opencode.jsonc']) {
        const candidate = pathApi.join(ancestor, '.opencode', name);
        if (pathExists(candidate)) ordered.push(candidate);
      }
    }
  }
  return ordered;
}

function getOpenCodePathApi(path: string) {
  // VS Code can expose POSIX paths from remote workspaces even on Windows.
  return /^[a-z]:[\\/]/i.test(path) || path.startsWith('\\\\') ? win32 : posix;
}

function getCanonicalOpenCodeConfigPath(path: string) {
  const pathApi = getOpenCodePathApi(path);
  let resolved = pathApi.resolve(path);
  try {
    resolved = realpathSync.native(resolved);
  } catch {
    try {
      resolved = pathApi.join(
        realpathSync.native(pathApi.dirname(resolved)),
        pathApi.basename(resolved)
      );
    } catch {
      // The target and its parent can both be absent before the first config write.
    }
  }
  return normalizeWorkspaceIdentity(resolved) ?? resolved;
}

async function withOpenCodeConfigUpdateLock<T>(
  path: string,
  operation: () => Promise<T>
): Promise<T> {
  const previous = openCodeConfigUpdateLocks.get(path);
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  openCodeConfigUpdateLocks.set(path, current);
  if (previous) await previous;
  try {
    return await operation();
  } finally {
    release();
    if (openCodeConfigUpdateLocks.get(path) === current) openCodeConfigUpdateLocks.delete(path);
  }
}

function parseOpenCodeConfig(raw: string, path: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  const errors: ParseError[] = [];
  const parsed = parse(raw, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    throw new Error(`Invalid OpenCode config at ${path}: ${printParseErrorCode(errors[0]!.error)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`OpenCode config at ${path} must contain a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function isPermissionAction(value: unknown): value is PermissionRule['action'] {
  return value === 'allow' || value === 'ask' || value === 'deny';
}

function mergeOpenCodeConfig(
  target: Record<string, unknown>,
  source: Record<string, unknown>
): Record<string, unknown> {
  const merged = { ...target };
  for (const [key, value] of Object.entries(source)) {
    const current = asRecord(merged[key]);
    const incoming = asRecord(value);
    merged[key] = current && incoming ? mergeOpenCodeConfig(current, incoming) : value;
  }
  return merged;
}

function applyJsoncChange(
  raw: string,
  path: (string | number)[],
  value: unknown,
  preserveFormatting = false
) {
  return applyEdits(
    raw,
    modify(raw, path, value, {
      formattingOptions: preserveFormatting ? undefined : { insertSpaces: true, tabSize: 2 },
    })
  );
}
