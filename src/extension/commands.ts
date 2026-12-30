/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- Command handlers decode VS Code extension API values before use. */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Assertions bind VS Code command contexts to contracts checked by each handler. */
/* oxlint-disable unicorn/require-post-message-target-origin -- VS Code Webview.postMessage accepts no targetOrigin. */
import * as vscode from 'vscode';
import { getSelectionRangesFromEditorContext } from '../shared/context-files';
import { isSafePersistedSessionId } from '../shared/protocol';
import { asRecord } from '../shared/type-utils';
import { isAbsoluteWorkspacePath } from '../shared/workspace-path';
import { describeInstallMethod, getUpgradeCommand } from '../shared/opencode-install';
import { readMaximumTestedOpenCodeVersion } from './extension-manifest';
import type { SidebarProvider } from './sidebar-provider';
import type { ContextProvider } from './context-provider';
import { RestartBlockedError, type OpenCodeServer, type OpenCodeServerInfo } from './server';
import { getOpenCodeConfigDirectory } from './open-code-process';
import { openGlobalOpenCodeConfig } from './opencode-config-service';
import { getRelativePath } from './util/path';
import { errorHub } from './error-hub';
import { logger } from './logger';
import { compareVersions, extractVersion, getString } from './server-utils';
import { openCodeApiVersion } from './opencode-connection';
import { renderAboutHtml } from './about-view';
import type { AboutViewData } from './about-view';
import { AboutDatabase } from './about-database';
import { DatabaseCompaction } from './database-compaction';
import type { AboutDatabaseDetails } from './about-database';
import type { OutdatedServiceMonitor, SharedServiceObservation } from './outdated-service-monitor';
import { diagnosticTimeline } from './diagnostics';
import { parseExtensionMessage } from '../shared/extension-message';
import { toEditorDiagnostic } from './workspace-problems';
import { isAllowedExternalUrl } from './webview-host/external-url-policy';

type ExtensionPackageJson = {
  name?: unknown;
  displayName?: unknown;
  description?: unknown;
  version?: unknown;
};

async function setShowFileDiffs(enabled: boolean): Promise<void> {
  const config = vscode.workspace.getConfiguration('varro');
  const inspected = config.inspect<boolean>('chat.showFileDiffs');
  const target =
    inspected?.workspaceValue !== undefined
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
  await config.update('chat.showFileDiffs', enabled, target);
}

export function registerCommands(
  context: vscode.ExtensionContext,
  sidebar: SidebarProvider,
  contextProvider: ContextProvider,
  server: OpenCodeServer,
  revealSidebar: () => PromiseLike<unknown>,
  outdatedServices?: OutdatedServiceMonitor
) {
  let aboutPanel: vscode.WebviewPanel | undefined;
  let aboutDiagnostics = '';
  let aboutDiagnosticsWithPaths = '';
  let aboutRefreshing = false;
  const aboutDatabase = new AboutDatabase(server);
  const readSharedService = async (): Promise<SharedServiceObservation | null> => {
    if (!outdatedServices) return null;
    try {
      return await outdatedServices.refresh();
    } catch (error) {
      logger.warn(
        `Could not check the shared OpenCode service: ${error instanceof Error ? error.message : String(error)}`
      );
      return outdatedServices.snapshot();
    }
  };
  const databaseCompaction = new DatabaseCompaction(server);
  const refreshAboutDatabase = () => {
    void aboutDatabase
      .read()
      .catch((error: unknown) =>
        logger.warn(
          `Failed to refresh About database details: ${error instanceof Error ? error.message : String(error)}`
        )
      );
  };

  context.subscriptions.push(
    vscode.languages.registerCodeActionsProvider(
      { scheme: 'file' },
      {
        provideCodeActions(document, _range, actionContext, token) {
          if (
            token.isCancellationRequested ||
            actionContext.diagnostics.length === 0 ||
            !vscode.workspace
              .getConfiguration('varro')
              .get<boolean>('chat.autoAttachProblems', false)
          )
            return [];
          // The Problems view includes contributed quick fixes in its context menu.
          const action = new vscode.CodeAction(
            'Varro: Add to Context',
            vscode.CodeActionKind.QuickFix
          );
          action.diagnostics = [...actionContext.diagnostics];
          action.command = {
            title: 'Varro: Add to Context',
            command: 'varro.chat.addProblemsToContext',
            arguments: [
              {
                diagnostics: actionContext.diagnostics.map((diagnostic) =>
                  toEditorDiagnostic(document.uri.fsPath, diagnostic)
                ),
              },
            ],
          };
          return [action];
        },
      },
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }
    ),

    vscode.commands.registerCommand('varro.chat.addProblemsToContext', async (payload: unknown) => {
      const targetViewId = sidebar.captureContextTarget();
      try {
        if (
          !vscode.workspace.getConfiguration('varro').get<boolean>('chat.autoAttachProblems', false)
        ) {
          throw new Error('Problems context is disabled in settings');
        }
        const message = parseExtensionMessage({ type: 'command/attach-problems', payload });
        if (!message || message.type !== 'command/attach-problems') {
          throw new Error('No valid problem details were provided');
        }
        await sidebar.revealContextTarget(targetViewId, async () => {
          await revealSidebar();
        });
        sidebar.postProblems(message.payload.diagnostics, targetViewId);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error(`varro.chat.addProblemsToContext: ${message}`);
        void vscode.window.showWarningMessage(message);
      }
    }),

    // Leave varro.chat.focus to VS Code so revealing a moved view never resets its location.
    vscode.commands.registerCommand('varro.chat.focusInput', async () => {
      try {
        await revealSidebar();
        sidebar.requestInputFocus();
      } catch (err) {
        logger.error(`varro.chat.focusInput: ${err instanceof Error ? err.message : String(err)}`);
      }
    }),

    vscode.commands.registerCommand('varro.chat.statusBarClick', async () => {
      try {
        const action = sidebar.getStatusBarClickAction();
        await revealSidebar();
        if (action === 'attention') {
          sidebar.openAttentionSessions();
          return;
        }
        if (action === 'sibling') {
          await sidebar.openSiblingWorkspaceSessions();
          return;
        }
        sidebar.requestInputFocus();
      } catch (err) {
        logger.error(
          `varro.chat.statusBarClick: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }),

    vscode.commands.registerCommand('varro.chat.newSession', async () => {
      sidebar.postCommand('new-session');
      await revealSidebar();
    }),

    vscode.commands.registerCommand('varro.chat.openSession', async (args: unknown) => {
      const { sessionId, directory } = asRecord(args) ?? {};
      if (!isSafePersistedSessionId(sessionId) || !sessionId.trim() || /\p{Cc}/u.test(sessionId)) {
        throw new Error('varro.chat.openSession requires a valid sessionId.');
      }
      if (
        directory !== undefined &&
        (typeof directory !== 'string' ||
          !isAbsoluteWorkspacePath(directory) ||
          directory.length > 4096 ||
          /\p{Cc}/u.test(directory))
      ) {
        throw new Error('varro.chat.openSession expects directory to be an absolute path.');
      }
      await sidebar.openSession(sessionId, directory);
    }),

    vscode.commands.registerCommand('varro.chat.newEditor', async () => {
      await sidebar.openNewEditor();
    }),

    vscode.commands.registerCommand('varro.chat.newWindow', async () => {
      await sidebar.openNewWindow();
    }),

    vscode.commands.registerCommand('varro.chat.newTerminalEditor', () => {
      sidebar.openNewTerminalEditor();
    }),

    vscode.commands.registerCommand('varro.chat.searchSessions', async () => {
      try {
        await revealSidebar();
        sidebar.searchSessions();
      } catch (err) {
        logger.error(
          `varro.chat.searchSessions: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }),

    vscode.commands.registerCommand('varro.chat.toggleDictation', async () => {
      try {
        await sidebar.toggleDictation(async () => {
          await revealSidebar();
        });
      } catch (err) {
        logger.error(
          `varro.chat.toggleDictation: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }),

    vscode.commands.registerCommand('varro.chat.openSettings', async () => {
      await vscode.commands.executeCommand('workbench.action.openSettings', 'Varro >');
    }),

    vscode.commands.registerCommand('varro.chat.showFileDiffs', async () => {
      await setShowFileDiffs(true);
    }),

    vscode.commands.registerCommand('varro.chat.hideFileDiffs', async () => {
      await setShowFileDiffs(false);
    }),

    vscode.commands.registerCommand('varro.chat.openStats', async () => {
      try {
        await sidebar.generateUsageReport();
      } catch (err) {
        // The report service has already displayed the actionable failure.
        logger.warn(`Usage report failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }),

    vscode.commands.registerCommand('varro.chat.openSkillSettings', async () => {
      sidebar.openSkillSettings();
      await revealSidebar();
    }),

    vscode.commands.registerCommand('varro.chat.openMcpSettings', async () => {
      sidebar.openMcpSettings();
      await revealSidebar();
    }),

    vscode.commands.registerCommand('varro.chat.openOpenCodeConfig', async () => {
      if (server.isAttachOnly) {
        await vscode.window.showInformationMessage(
          'Open the OpenCode configuration on the server host. This connection is managed elsewhere.'
        );
        return;
      }
      try {
        await openGlobalOpenCodeConfig();
      } catch (err) {
        const message = `Failed to open OpenCode config: ${err instanceof Error ? err.message : String(err)}`;
        logger.error(message);
        void vscode.window.showErrorMessage(message);
      }
    }),

    vscode.commands.registerCommand('varro.chat.deleteOldSessions', async () => {
      try {
        await sidebar.deleteOldSessions();
      } finally {
        aboutDatabase.invalidate();
        if (aboutPanel) refreshAboutDatabase();
      }
    }),

    vscode.commands.registerCommand('varro.database.compact', async () => {
      try {
        await databaseCompaction.run();
      } finally {
        aboutDatabase.invalidate();
        if (aboutPanel) refreshAboutDatabase();
      }
    }),

    vscode.commands.registerCommand('varro.schedules.open', async (args: unknown) => {
      try {
        const { directory } = asRecord(args) ?? {};
        await sidebar.openSchedules(
          typeof directory === 'string' && isAbsoluteWorkspacePath(directory)
            ? directory
            : undefined
        );
      } catch (err) {
        const message = `Could not open schedules: ${err instanceof Error ? err.message : String(err)}`;
        logger.error(message);
        void vscode.window.showErrorMessage(message);
      }
    }),

    vscode.commands.registerCommand('varro.chat.exportUsageCsv', async () => {
      try {
        await sidebar.exportUsageCsv();
      } catch (err) {
        // The export service has already displayed the actionable failure.
        logger.warn(`Usage CSV export failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }),

    vscode.commands.registerCommand('varro.chat.abort', async () => {
      sidebar.postCommand('abort');
      await revealSidebar();
    }),

    // Not contributed to VS Code. Varro Remote stops chats with it that have no open view.
    vscode.commands.registerCommand('varro.session.stop', async (args: unknown) => {
      const { sessionId, directory } = asRecord(args) ?? {};
      if (!isSafePersistedSessionId(sessionId)) throw new Error('Invalid session');
      await sidebar.stopSession(sessionId, typeof directory === 'string' ? directory : undefined);
    }),

    vscode.commands.registerCommand('varro.chat.previousSession', async () => {
      sidebar.switchSession('previous');
      await revealSidebar();
      // Revealing the view drops the focus the switched chat just took.
      sidebar.requestInputFocus();
    }),

    vscode.commands.registerCommand('varro.chat.nextSession', async () => {
      sidebar.switchSession('next');
      await revealSidebar();
      sidebar.requestInputFocus();
    }),

    vscode.commands.registerCommand('varro.chat.navigateBack', async () => {
      sidebar.navigateHistory('back');
      await revealSidebar();
      sidebar.requestInputFocus();
    }),

    vscode.commands.registerCommand('varro.chat.navigateForward', async () => {
      sidebar.navigateHistory('forward');
      await revealSidebar();
      sidebar.requestInputFocus();
    }),

    vscode.commands.registerCommand('varro.about', async () => {
      let openedPanel: vscode.WebviewPanel | undefined;
      let ownsRefresh = false;
      try {
        const pkg = readPackageJson(context);
        const iconPath = vscode.Uri.joinPath(context.extensionUri, 'assets', 'icon.png');
        const panel =
          aboutPanel ??
          vscode.window.createWebviewPanel('varro.about', 'About Varro', vscode.ViewColumn.Active, {
            enableScripts: true,
            localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'assets')],
          });
        openedPanel = panel;
        if (aboutPanel) {
          panel.reveal(vscode.ViewColumn.Active);
          if (aboutRefreshing) return;
        }
        aboutRefreshing = true;
        ownsRefresh = true;
        if (!aboutPanel) {
          aboutPanel = panel;
          panel.iconPath = iconPath;
          aboutDiagnostics = '';
          aboutDiagnosticsWithPaths = '';
          const messageSubscription = panel.webview.onDidReceiveMessage(
            async (message: unknown) => {
              if (!message || typeof message !== 'object') return;
              const { action, includePaths } = message as {
                action?: unknown;
                includePaths?: unknown;
              };
              if (action === 'refresh') {
                if (aboutRefreshing || !panel.visible || aboutPanel !== panel) return;
                aboutRefreshing = true;
                try {
                  refreshAboutDatabase();
                  const [updatedInfo, updatedServices] = await Promise.all([
                    server.readServerInfo(),
                    readSharedService(),
                  ]);
                  const updatedDatabase = aboutDatabase.snapshot();
                  if (aboutPanel !== panel || !panel.visible) return;
                  const updatedMarkdown = renderAboutMarkdown(
                    context,
                    updatedInfo,
                    updatedDatabase,
                    updatedServices
                  );
                  aboutDiagnostics = diagnosticTimeline.export(updatedMarkdown);
                  aboutDiagnosticsWithPaths = diagnosticTimeline.export(updatedMarkdown, false);
                  await panel.webview.postMessage({
                    type: 'about-update',
                    data: createAboutViewData(
                      readPackageJson(context),
                      updatedInfo,
                      panel.webview.asWebviewUri(iconPath).toString(),
                      updatedDatabase,
                      updatedServices
                    ),
                  });
                } catch (error) {
                  logger.warn(
                    `Failed to refresh Varro about: ${error instanceof Error ? error.message : String(error)}`
                  );
                } finally {
                  if (aboutPanel === panel) aboutRefreshing = false;
                }
                return;
              }
              if (action === 'compactDatabase') {
                await vscode.commands.executeCommand('varro.database.compact');
                return;
              }
              if (action === 'stopOutdatedServer') {
                if (aboutPanel !== panel || !panel.visible || !outdatedServices) return;
                const observed = outdatedServices.snapshot();
                if (
                  observed.state === 'outdated' &&
                  observed.service.key === asRecord(message)?.key
                )
                  await outdatedServices.stopFromUser(observed.service);
                else
                  void vscode.window.showInformationMessage(
                    'The shared OpenCode server has changed. Nothing was stopped.'
                  );
                return;
              }
              if (action !== 'copyDiagnostics' && action !== 'saveDiagnostics') return;
              if (!aboutDiagnostics) {
                await panel.webview.postMessage({
                  type: 'diagnostics-result',
                  text: 'Details are still loading.',
                });
                return;
              }
              const report = includePaths === true ? aboutDiagnosticsWithPaths : aboutDiagnostics;
              try {
                if (action === 'copyDiagnostics') {
                  await vscode.env.clipboard.writeText(report);
                } else {
                  const destination = await vscode.window.showSaveDialog({
                    title: 'Save Varro diagnostics',
                    filters: { Markdown: ['md'] },
                  });
                  if (!destination) return;
                  await vscode.workspace.fs.writeFile(
                    destination,
                    new TextEncoder().encode(report)
                  );
                }
                await panel.webview.postMessage({
                  type: 'diagnostics-result',
                  text: action === 'copyDiagnostics' ? 'Copied' : 'Saved',
                });
              } catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                void vscode.window.showErrorMessage(
                  `Could not export Varro diagnostics: ${detail}`
                );
                await panel.webview.postMessage({
                  type: 'diagnostics-result',
                  text: 'Export failed',
                });
              }
            }
          );
          panel.onDidDispose(() => {
            messageSubscription.dispose();
            if (aboutPanel === panel) {
              aboutPanel = undefined;
              aboutRefreshing = false;
            }
          });
          panel.webview.html = renderAboutHtml(
            createInitialAboutViewData(
              pkg,
              panel.webview.asWebviewUri(iconPath).toString(),
              aboutDatabase.snapshot()
            ),
            panel.webview.cspSource
          );
        }

        refreshAboutDatabase();
        const [serverInfo, sharedService] = await Promise.all([
          server.readServerInfo(),
          readSharedService(),
        ]);
        if (aboutPanel !== panel || !panel.visible) return;
        const database = aboutDatabase.snapshot();
        const markdown = renderAboutMarkdown(context, serverInfo, database, sharedService);
        aboutDiagnostics = diagnosticTimeline.export(markdown);
        aboutDiagnosticsWithPaths = diagnosticTimeline.export(markdown, false);
        await panel.webview.postMessage({
          type: 'about-update',
          data: createAboutViewData(
            pkg,
            serverInfo,
            panel.webview.asWebviewUri(iconPath).toString(),
            database,
            sharedService
          ),
        });
        const uri = await sidebar.openMarkdownDocument(markdown, 'Varro About', false);
        if (!uri) throw new Error('Could not open the generated about report.');
      } catch (err) {
        const message = `Failed to open Varro about: ${err instanceof Error ? err.message : String(err)}`;
        logger.error(message);
        vscode.window.showErrorMessage(message);
        if (openedPanel && aboutPanel === openedPanel && openedPanel.visible) {
          await openedPanel.webview.postMessage({
            type: 'about-update',
            data: createInitialAboutViewData(
              readPackageJson(context),
              openedPanel.webview
                .asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'assets', 'icon.png'))
                .toString(),
              aboutDatabase.snapshot(),
              message
            ),
          });
        }
      } finally {
        if (ownsRefresh && aboutPanel === openedPanel) aboutRefreshing = false;
      }
    }),

    vscode.commands.registerCommand('varro.openGitHub', async () => {
      await vscode.env.openExternal(vscode.Uri.parse('https://github.com/koltyakov/varro'));
    }),

    vscode.commands.registerCommand('varro.chat.copyLinkText', async (linkContext: unknown) => {
      if (
        !linkContext ||
        typeof linkContext !== 'object' ||
        !('varroLinkText' in linkContext) ||
        typeof linkContext.varroLinkText !== 'string' ||
        !linkContext.varroLinkText
      ) {
        throw new Error('No valid link text was provided');
      }
      await vscode.env.clipboard.writeText(linkContext.varroLinkText);
    }),

    vscode.commands.registerCommand('varro.chat.copyLink', async (linkContext: unknown) => {
      if (
        !linkContext ||
        typeof linkContext !== 'object' ||
        !('varroLinkUrl' in linkContext) ||
        typeof linkContext.varroLinkUrl !== 'string' ||
        !isAllowedExternalUrl(linkContext.varroLinkUrl)
      ) {
        throw new Error('No valid external link was provided');
      }
      await vscode.env.clipboard.writeText(linkContext.varroLinkUrl);
    }),

    vscode.commands.registerCommand('varro.chat.copyPath', async (fileContext: unknown) => {
      if (
        !fileContext ||
        typeof fileContext !== 'object' ||
        !('varroFilePath' in fileContext) ||
        typeof fileContext.varroFilePath !== 'string' ||
        !fileContext.varroFilePath.trim()
      ) {
        throw new Error('No valid file path was provided');
      }
      await vscode.env.clipboard.writeText(fileContext.varroFilePath);
    }),

    vscode.commands.registerCommand('varro.chat.copyQuote', async (quoteContext: unknown) => {
      if (
        !quoteContext ||
        typeof quoteContext !== 'object' ||
        !('varroQuoteText' in quoteContext) ||
        typeof quoteContext.varroQuoteText !== 'string' ||
        !quoteContext.varroQuoteText
      ) {
        throw new Error('No valid quote text was provided');
      }
      await vscode.env.clipboard.writeText(quoteContext.varroQuoteText);
    }),

    vscode.commands.registerCommand('varro.showOutput', () => {
      logger.show();
    }),

    vscode.commands.registerCommand('varro.openSourceControl', async () => {
      await vscode.commands.executeCommand('workbench.view.scm');
    }),

    vscode.commands.registerCommand(
      'varro.generateCommitMessage',
      async (sourceControl?: vscode.SourceControl) => {
        await sidebar.generateCommitMessage(sourceControl);
      }
    ),

    vscode.commands.registerCommand(
      'varro.walkThroughChanges',
      async (sourceControl?: vscode.SourceControl) => {
        await sidebar.walkThroughChanges(sourceControl);
      }
    ),

    vscode.commands.registerCommand(
      'varro.cancelCommitMessage',
      async (sourceControl?: vscode.SourceControl) => {
        await sidebar.cancelCommitMessage(sourceControl);
      }
    ),

    vscode.commands.registerCommand('varro.agents.openGlobal', async () => {
      try {
        if (server.isAttachOnly) {
          await vscode.window.showInformationMessage(
            'Editing global AGENTS.md is not supported in attach-only mode. Edit it in the OpenCode configuration directory on the server host or inside the container.'
          );
          return;
        }
        await openAgentsFile(vscode.Uri.file(getOpenCodeConfigDirectory()));
      } catch (err) {
        showAgentsFileError('global', err);
      }
    }),

    vscode.commands.registerCommand('varro.agents.initializeProject', async () => {
      const workspacePath = contextProvider.context.workspacePath;
      if (!workspacePath || contextProvider.context.workspaceFolders?.length === 0) {
        vscode.window.showWarningMessage('Varro: Open a project before initializing AGENTS.md.');
        return;
      }

      try {
        await openAgentsFile(vscode.Uri.file(workspacePath));
        await revealSidebar();
        sidebar.postCommand('new-session', { prefill: '/init' });
        sidebar.requestInputFocus();
      } catch (err) {
        showAgentsFileError('project', err);
      }
    }),

    vscode.commands.registerCommand(
      'varro.server.restart',
      async (options?: { force?: boolean }) => {
        try {
          const url = await server.restart({ force: options?.force === true });
          sidebar.post({ type: 'providers/refresh' });
          logger.info(`OpenCode server restarted at ${url}`);
        } catch (err) {
          if (err instanceof RestartBlockedError) {
            await revealSidebar();
            sidebar.post({ type: 'server/restart-blocked', payload: err.blockers });
            return;
          }
          const message = `Failed to restart server: ${err instanceof Error ? err.message : String(err)}`;
          // An explicit retry needs feedback even when startup already failed.
          errorHub.report({
            code: 'server-start',
            message,
            actions: [{ title: 'Show Output', run: () => logger.show() }],
          });
        }
      }
    ),

    vscode.commands.registerCommand('varro.server.forgetTrustedServers', async () => {
      try {
        await server.forgetTrustedServers();
        logger.info('Forgot trusted OpenCode servers');
        void vscode.window.showInformationMessage(
          'Varro forgot the trusted servers of this workspace. It will ask again when a connection needs approval.'
        );
      } catch (err) {
        const message = `Failed to forget trusted servers: ${err instanceof Error ? err.message : String(err)}`;
        logger.error(message);
        errorHub.report({
          code: 'server-start',
          message,
          actions: [{ title: 'Show Output', run: () => logger.show() }],
        });
      }
    }),

    vscode.commands.registerCommand('varro.chat.addTerminalSelectionToContext', async () => {
      const targetViewId = sidebar.captureContextTarget();
      try {
        const ok = await captureTerminalSelectionForContext(sidebar, contextProvider, targetViewId);
        if (!ok) {
          return;
        }
        await sidebar.revealContextTarget(targetViewId, async () => {
          await revealSidebar();
        });
      } catch (err) {
        logger.error(
          `varro.chat.addTerminalSelectionToContext: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }),

    vscode.commands.registerCommand('varro.chat.addSelectionToContext', async () => {
      const targetViewId = sidebar.captureContextTarget();
      try {
        const selectionTarget = await getEditorSelectionTarget();
        if (!selectionTarget) return;
        if (targetViewId === 'sidebar') sidebar.postDroppedFiles([selectionTarget]);
        else sidebar.postDroppedFiles([selectionTarget], targetViewId);
        await sidebar.revealContextTarget(targetViewId, async () => {
          await revealSidebar();
        });
      } catch (err) {
        logger.error(
          `varro.chat.addSelectionToContext: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }),

    ...registerSelectionPromptCommands(sidebar, revealSidebar),

    vscode.commands.registerCommand(
      'varro.chat.addToContext',
      async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
        const targetViewId = sidebar.captureContextTarget();
        try {
          const targets = uris && uris.length > 0 ? uris : uri ? [uri] : [];

          if (targets.length === 0) {
            const editor = vscode.window.activeTextEditor;
            if (!editor) return;
            targets.push(editor.document.uri);
          }

          const files = await Promise.all(
            targets.map(async (target) => {
              try {
                const stat = await vscode.workspace.fs.stat(target);
                const workspaceFolder = vscode.workspace.getWorkspaceFolder(target);
                const relativePath = getRelativePath(target, workspaceFolder);
                return {
                  path: target.fsPath,
                  relativePath,
                  type:
                    stat.type & vscode.FileType.Directory
                      ? ('directory' as const)
                      : ('file' as const),
                };
              } catch {
                return null;
              }
            })
          );

          const valid = files.filter(
            (f): f is { path: string; relativePath: string; type: 'file' | 'directory' } =>
              f !== null
          );
          if (valid.length > 0) {
            if (targetViewId === 'sidebar') sidebar.postDroppedFiles(valid);
            else sidebar.postDroppedFiles(valid, targetViewId);
            await sidebar.revealContextTarget(targetViewId, async () => {
              await revealSidebar();
            });
          }
        } catch (err) {
          logger.error(
            `varro.chat.addToContext: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    )
  );
}

const SELECTION_PROMPT_COMMANDS = [
  {
    id: 'varro.chat.explainSelection',
    prompt:
      'Explain the selected code clearly, including its purpose, control flow, important assumptions, and any non-obvious behavior.',
  },
  {
    id: 'varro.chat.reviewSelection',
    prompt:
      'Review the selected code for correctness, regressions, security, maintainability, and missing tests. Lead with concrete findings ordered by severity.',
  },
  {
    id: 'varro.chat.improveSelection',
    prompt:
      'Improve the selected code. Preserve its intended behavior unless a change is needed to fix a concrete problem, and verify the result.',
  },
] as const;

function registerSelectionPromptCommands(
  sidebar: SidebarProvider,
  revealSidebar: () => PromiseLike<unknown>
) {
  return SELECTION_PROMPT_COMMANDS.map(({ id, prompt }) =>
    vscode.commands.registerCommand(id, async () => {
      try {
        const selectionTarget = await getEditorSelectionTarget();
        if (!selectionTarget) {
          vscode.window.showWarningMessage('Varro: Select text in a saved workspace file first.');
          return;
        }

        await revealSidebar();
        sidebar.postCommand('new-session', { prefill: prompt });
        sidebar.postDroppedFiles([selectionTarget]);
        sidebar.requestInputFocus();
      } catch (err) {
        logger.error(`${id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    })
  );
}

async function openAgentsFile(directoryUri: vscode.Uri) {
  const fileUri = vscode.Uri.joinPath(directoryUri, 'AGENTS.md');
  await vscode.workspace.fs.createDirectory(directoryUri);

  try {
    await vscode.workspace.fs.stat(fileUri);
  } catch (err) {
    if (!isFileNotFoundError(err)) throw err;
    await vscode.workspace.fs.writeFile(fileUri, new Uint8Array());
  }

  const document = await vscode.workspace.openTextDocument(fileUri);
  await vscode.window.showTextDocument(document, { preview: false });
}

function isFileNotFoundError(err: unknown) {
  return (
    typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'FileNotFound'
  );
}

function showAgentsFileError(scope: 'global' | 'project', err: unknown) {
  const message = `Failed to open ${scope} AGENTS.md: ${err instanceof Error ? err.message : String(err)}`;
  logger.error(message);
  vscode.window.showErrorMessage(message);
}

type OpenCodeUpdateNotice = {
  title: string;
  headline: string;
  /** Explains what Varro does on its own, so a manual command is not mistaken for a requirement. */
  note?: string;
  command?: string;
  instruction?: string;
};

function isVarroManagedServer(serverInfo: OpenCodeServerInfo) {
  return (
    serverInfo.ownership === 'other-host' ||
    serverInfo.ownership === 'current-host' ||
    serverInfo.managedProcess
  );
}

function describeOpenCodeUpdate(
  serverInfo: OpenCodeServerInfo,
  autoUpdate: boolean
): OpenCodeUpdateNotice | null {
  const cliVersion = serverInfo.cliVersion ? extractVersion(serverInfo.cliVersion) : null;
  if (!cliVersion) return null;
  const apiVersion = cliVersion.startsWith('2.') ? 2 : 1;
  const managed = isVarroManagedServer(serverInfo);
  const serverVersion =
    serverInfo.health.healthy && serverInfo.health.version
      ? extractVersion(serverInfo.health.version)
      : null;
  // The owning window restarts a managed server on a newer same-family CLI once idle.
  if (
    managed &&
    serverVersion &&
    openCodeApiVersion(serverVersion) === apiVersion &&
    compareVersions(cliVersion, serverVersion) > 0
  ) {
    return {
      title: 'OpenCode update installed',
      headline: `OpenCode ${cliVersion} is installed.`,
      note: 'Varro restarts the server on it when no sessions are active.',
    };
  }
  const maximumTestedVersion = readMaximumTestedOpenCodeVersion(undefined, apiVersion);
  if (compareVersions(cliVersion, maximumTestedVersion) >= 0) return null;
  const command = getUpgradeCommand(
    serverInfo.installMethod,
    process.platform,
    apiVersion === 2 ? '@opencode/cli' : 'opencode-ai'
  );
  const notice: OpenCodeUpdateNotice = {
    title: 'OpenCode update available',
    headline: `OpenCode ${maximumTestedVersion} is available.`,
  };
  // Mirrors background maintenance: only managed servers update, and Windows v1 asks first.
  if (managed && autoUpdate && (process.platform !== 'win32' || apiVersion === 2)) {
    notice.note =
      'Varro installs it automatically and restarts the server when no sessions are active.';
  }
  if (command) notice.command = command;
  else
    notice.instruction = `${notice.note ? 'To update now, reinstall' : 'Reinstall'} OpenCode using ${describeInstallMethod(serverInfo.installMethod)}.`;
  return notice;
}

function describeSharedService(observation: SharedServiceObservation | null): string {
  if (!observation) return 'Not checked';
  if (observation.state === 'unchecked') return `Not checked (${observation.reason})`;
  if (observation.state === 'none') return 'None detected';
  const { service } = observation;
  return observation.state === 'outdated'
    ? `OpenCode ${service.version} · PID ${service.pid} · outdated (installed ${observation.installedVersion})`
    : `OpenCode ${service.version} · PID ${service.pid} · up to date`;
}

function describeOutdatedService(observation: SharedServiceObservation | null): string | undefined {
  if (observation?.state !== 'outdated') return undefined;
  const { service, installedVersion } = observation;
  return `OpenCode ${service.version} (PID ${service.pid}) uses this database while the installed OpenCode is ${installedVersion}. Different server versions on one database can conflict.`;
}

function renderAboutMarkdown(
  context: vscode.ExtensionContext,
  serverInfo: OpenCodeServerInfo,
  database: AboutDatabaseDetails,
  sharedService: SharedServiceObservation | null = null
) {
  const outdatedService = describeOutdatedService(sharedService);
  const pkg = readPackageJson(context);
  const name = getString(pkg.displayName) || getString(pkg.name) || 'Varro';
  const description =
    getString(pkg.description) || 'An OpenCode agent workbench built for Visual Studio Code.';
  const version = getString(pkg.version) || 'unknown';
  const autoUpdate = vscode.workspace
    .getConfiguration('varro')
    .get<boolean>('server.autoUpdate', true);
  const cliVersion = serverInfo.cliVersionError
    ? `error: ${serverInfo.cliVersionError}`
    : serverInfo.cliVersion || 'not found';
  const activeAgents = serverInfo.activeAgentError
    ? `error: ${serverInfo.activeAgentError}`
    : String(serverInfo.activeAgentCount ?? 'unknown');
  const installedVersion = serverInfo.cliVersion ? extractVersion(serverInfo.cliVersion) : null;
  const update = describeOpenCodeUpdate(serverInfo, autoUpdate);
  const updateNoticeLines = !update
    ? []
    : [
        '',
        `**${update.headline}**`,
        ...(update.command
          ? [
              '',
              update.note
                ? `${update.note} To update now, run:`
                : 'Run this command to install the update:',
              '',
              `\`\`\`${process.platform === 'win32' ? 'powershell' : 'sh'}`,
              update.command,
              '```',
            ]
          : ['', [update.note, update.instruction].filter(Boolean).join(' ')]),
      ];
  const ownership = isVarroManagedServer(serverInfo) ? 'managed by Varro' : 'unmanaged';
  const serverStatus =
    serverInfo.status.state === 'running'
      ? `running, event stream ${serverInfo.status.eventStream || 'unknown'}`
      : serverInfo.status.state === 'error'
        ? `error: ${serverInfo.status.message}`
        : serverInfo.status.state;
  return [
    `# ${name}`,
    '',
    `> ${description}`,
    '',
    '| Varro | OpenCode CLI | Server |',
    '| :--- | :--- | :--- |',
    `| ${markdownCode(version)} | ${markdownCode(installedVersion || 'unavailable')} | **${serverInfo.health.healthy ? 'Healthy' : 'Needs attention'}** |`,
    '',
    '[GitHub](https://github.com/koltyakov/varro) / [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=koltyakov.varro) / [Open VSX Registry](https://open-vsx.org/extension/koltyakov/varro)',
    '',
    '---',
    '',
    '## OpenCode',
    '- **CLI:**',
    `  - **Version:** ${markdownCode(cliVersion)}`,
    `  - **Install method:** ${describeInstallMethod(serverInfo.installMethod)}`,
    `  - **Binary:** ${markdownCode(serverInfo.resolvedCommand || 'not resolved')}`,
    `  - **Installed on:** ${formatAboutDateTime(serverInfo.cliInstalledAt)} (CLI file creation date)`,
    '- **Server:**',
    `  - **Version:** ${markdownCode(serverInfo.health.version || 'unknown')}`,
    `  - **URL:** [${serverInfo.url}](${serverInfo.url})`,
    `  - **PID:** ${markdownCode(String(serverInfo.processId ?? 'Unknown'))}`,
    `  - **Ownership:** ${ownership}`,
    `  - **Status:** ${markdownCode(serverStatus)}`,
    `  - **Health:** ${serverInfo.health.healthy ? 'healthy' : 'unhealthy'}`,
    `  - **Active sessions:** ${markdownCode(activeAgents)}`,
    `  - **Started on:** ${formatAboutDateTime(serverInfo.connections?.startedAt)}`,
    `  - **VS Code clients:** ${serverInfo.connections?.vscodeClients ?? 'Unknown'} (local connected processes)`,
    `  - **Other clients:** ${serverInfo.connections?.otherClients ?? 'Unknown'} (local connected processes)`,
    `- **Auto updates:** ${autoUpdate ? 'enabled' : 'disabled'}`,
    ...updateNoticeLines,
    '',
    '## OpenCode database',
    `- **Location:** ${markdownCode(database.location)}`,
    `- **Size:** ${database.size}`,
    `- **Reusable space:** ${database.reusable}`,
    `- **History age:** ${database.age}`,
    `- **Projects:** ${database.projects}`,
    `- **Sessions:** ${database.sessions}`,
    `- **Other servers:** ${describeSharedService(sharedService)}`,
    ...(outdatedService ? ['', `**Outdated OpenCode server detected.** ${outdatedService}`] : []),
    '',
    database.note,
    '',
    '## Runtime',
    `- **VS Code:** ${markdownCode(vscode.version)}`,
    `- **Node:** ${markdownCode(process.version)}`,
    `- **Platform:** ${markdownCode(`${process.platform} ${process.arch}`)}`,
    '',
  ].join('\n');
}

function createAboutViewBase(
  pkg: ExtensionPackageJson,
  logoUri: string,
  database: AboutDatabaseDetails
) {
  return {
    name: getString(pkg.displayName) || getString(pkg.name) || 'Varro',
    description:
      'OpenCode agent workbench with project-aware chat, parallel sessions, plan and change review, model and permission controls, commit messages, and usage insights.',
    logoUri,
    varroVersion: getString(pkg.version) || 'unknown',
    databaseLocation: database.location,
    databaseSize: database.size,
    databaseReusable: database.reusable,
    databaseAge: database.age,
    databaseProjects: database.projects,
    databaseSessions: database.sessions,
    databaseNote: database.note,
    autoUpdate: vscode.workspace.getConfiguration('varro').get<boolean>('server.autoUpdate', true),
    vscodeVersion: vscode.version,
    nodeVersion: process.version,
    platform: `${process.platform} ${process.arch}`,
  };
}

function createInitialAboutViewData(
  pkg: ExtensionPackageJson,
  logoUri: string,
  database: AboutDatabaseDetails,
  error?: string
): AboutViewData {
  const placeholder = error ? 'Unknown' : 'Loading...';
  return {
    ...createAboutViewBase(pkg, logoUri, database),
    cliVersion: placeholder,
    installMethod: placeholder,
    installedOn: placeholder,
    binary: placeholder,
    serverVersion: placeholder,
    serverUrl: placeholder,
    serverProcessId: placeholder,
    ownership: placeholder,
    serverStatus: error ?? 'Loading server details...',
    healthy: false,
    loading: !error,
    activeAgents: placeholder,
    serverStartedOn: placeholder,
    vscodeClients: placeholder,
    otherClients: '0',
    otherServers: placeholder,
  };
}

function createAboutViewData(
  pkg: ExtensionPackageJson,
  serverInfo: OpenCodeServerInfo,
  logoUri: string,
  database: AboutDatabaseDetails,
  sharedService: SharedServiceObservation | null = null
) {
  const ownership = isVarroManagedServer(serverInfo) ? 'Managed by Varro' : 'Unmanaged';
  const serverStatus =
    serverInfo.status.state === 'running'
      ? `Running, event stream ${serverInfo.status.eventStream || 'unknown'}`
      : serverInfo.status.state === 'error'
        ? `Error: ${serverInfo.status.message}`
        : serverInfo.status.state;
  const cliVersion = serverInfo.cliVersion ? extractVersion(serverInfo.cliVersion) : null;
  const base = createAboutViewBase(pkg, logoUri, database);
  const update = describeOpenCodeUpdate(serverInfo, base.autoUpdate);

  return {
    ...base,
    cliVersion: cliVersion || (serverInfo.cliVersionError ? 'Unavailable' : 'Not found'),
    installMethod: describeInstallMethod(serverInfo.installMethod),
    installedOn: formatAboutDateTime(serverInfo.cliInstalledAt),
    binary: serverInfo.resolvedCommand || 'Not resolved',
    serverVersion: serverInfo.health.version || 'Unknown',
    serverUrl: serverInfo.url,
    serverProcessId: String(serverInfo.processId ?? 'Unknown'),
    ownership,
    serverStatus,
    healthy: serverInfo.health.healthy,
    loading: false,
    activeAgents: serverInfo.activeAgentError
      ? `Error: ${serverInfo.activeAgentError}`
      : String(serverInfo.activeAgentCount ?? 'Unknown'),
    serverStartedOn: formatAboutDateTime(serverInfo.connections?.startedAt),
    vscodeClients: String(serverInfo.connections?.vscodeClients ?? 'Unknown'),
    otherClients: String(serverInfo.connections?.otherClients ?? 'Unknown'),
    otherServers: describeSharedService(sharedService),
    outdatedServerNotice: describeOutdatedService(sharedService),
    outdatedServerKey: sharedService?.state === 'outdated' ? sharedService.service.key : undefined,
    updateTitle: update?.title,
    updateNotice: update
      ? [
          update.headline,
          update.note,
          update.command
            ? `${update.note ? 'To update now, run' : 'Install it with'}: ${update.command}`
            : update.instruction,
        ]
          .filter(Boolean)
          .join(' ')
      : undefined,
  };
}

function formatAboutDateTime(timestamp: number | null | undefined): string {
  if (timestamp == null || !Number.isFinite(timestamp) || timestamp <= 0) return 'Unknown';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return 'Unknown';
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  });
}

function markdownCode(value: string | number) {
  const text = String(value).replace(/[\r\n]+/g, ' ');
  const longestRun = Math.max(0, ...(text.match(/`+/g)?.map((run) => run.length) ?? []));
  const fence = '`'.repeat(longestRun + 1);
  return `${fence}${text}${fence}`;
}

function readPackageJson(context: vscode.ExtensionContext): ExtensionPackageJson {
  const pkg = (context as { extension?: { packageJSON?: unknown } }).extension?.packageJSON;
  return pkg && typeof pkg === 'object' ? (pkg as ExtensionPackageJson) : {};
}

async function getEditorSelectionTarget() {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.selection.isEmpty) return null;

  const document = editor.document;
  if (document.isUntitled || document.uri.scheme === 'untitled') return null;

  try {
    const stat = await vscode.workspace.fs.stat(document.uri);
    if (stat.type & vscode.FileType.Directory) return null;

    const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri);
    return {
      path: document.uri.fsPath,
      relativePath: getRelativePath(document.uri, workspaceFolder),
      type: 'file' as const,
      lineRanges: getSelectionRangesFromEditorContext({
        startLine: editor.selection.start.line + 1,
        endLine: editor.selection.end.line + (editor.selection.end.character === 0 ? 0 : 1),
      }),
    };
  } catch {
    return null;
  }
}

async function captureTerminalSelectionForContext(
  sidebar: SidebarProvider,
  contextProvider: ContextProvider,
  targetViewId: string,
  options?: { silent?: boolean }
) {
  let result: Awaited<ReturnType<ContextProvider['captureTerminalSelection']>>;
  try {
    result = await contextProvider.captureTerminalSelection();
  } catch (err) {
    if (targetViewId === 'sidebar') sidebar.postTerminalSelection(null);
    else sidebar.postTerminalSelection(null, targetViewId);
    throw err;
  }

  if (!result.ok) {
    if (targetViewId === 'sidebar') sidebar.postTerminalSelection(null);
    else sidebar.postTerminalSelection(null, targetViewId);
    if (!options?.silent) {
      const message =
        result.reason === 'no-terminal'
          ? 'Open and focus a terminal first.'
          : 'Select text in the terminal first.';
      vscode.window.showWarningMessage(`Varro: ${message}`);
    }
    return false;
  }

  if (targetViewId === 'sidebar') sidebar.postTerminalSelection(contextProvider.terminalSelection);
  else sidebar.postTerminalSelection(contextProvider.terminalSelection, targetViewId);
  return true;
}
