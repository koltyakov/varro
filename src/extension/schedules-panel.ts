/* oxlint-disable unicorn/require-post-message-target-origin -- VS Code Webview.postMessage accepts no targetOrigin. */
/* oxlint-disable anti-slop/no-unknown-parameters -- Webview messages and rejected actions are untrusted and validated before use. */
import * as vscode from 'vscode';
import { isSafePersistedSessionId } from '../shared/protocol';
import { asRecord, isString } from '../shared/type-utils';
import { isAbsoluteWorkspacePath } from '../shared/workspace-path';
import { logger } from './logger';
import {
  DELETE_ACTIVE_REASON,
  canDelete,
  type ScheduleControl,
  type SchedulesService,
} from './schedules-service';
import {
  buildSchedulesViewState,
  renderSchedulesHtml,
  type ScheduleWorkspaceFolder,
} from './schedules-view';

export type SchedulesPanelDependencies = {
  extensionUri: vscode.Uri;
  service: SchedulesService;
  workspaceFolders: () => readonly ScheduleWorkspaceFolder[];
  openSession: (sessionId: string, directory?: string) => Promise<void>;
};

const CONTROLS: ReadonlySet<string> = new Set<ScheduleControl>(['pause', 'resume', 'run']);

/** The Schedules editor tab. One tab is reused; closing it stops the fast polling cadence. */
export class SchedulesPanel {
  static readonly viewType = 'varro.schedules';
  private panel: vscode.WebviewPanel | undefined;
  private disposables: vscode.Disposable[] = [];
  private unsubscribe: (() => void) | undefined;
  private projectPath: string | undefined;

  constructor(private readonly deps: SchedulesPanelDependencies) {}

  /**
   * Opens or reveals the tab. `projectPath` backs the Current project filter; `focusProject`
   * turns that filter back on, as when a chat's count opens the tab.
   */
  open(options: { projectPath?: string; focusProject?: boolean } = {}): void {
    this.projectPath = options.projectPath;
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Active);
      if (options.focusProject) void this.panel.webview.postMessage({ type: 'focus-project' });
      // Revisiting the tab re-sorts it; live updates keep the order the user is looking at.
      this.postState(true);
      void this.deps.service.refresh();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      SchedulesPanel.viewType,
      'OpenCode Schedules',
      vscode.ViewColumn.Active,
      { enableScripts: true, localResourceRoots: [] }
    );
    this.panel = panel;
    panel.iconPath = vscode.Uri.joinPath(this.deps.extensionUri, 'assets', 'icon.png');
    panel.webview.html = renderSchedulesHtml(panel.webview.cspSource);
    this.unsubscribe = this.deps.service.onDidChange(() => this.postState());
    this.disposables.push(
      panel.onDidChangeViewState(({ webviewPanel }) =>
        this.deps.service.setPanelVisible(webviewPanel.visible)
      ),
      panel.webview.onDidReceiveMessage((message: unknown) => this.handleMessage(message)),
      panel.onDidDispose(() => this.release(panel))
    );
    this.deps.service.setPanelVisible(panel.visible);
  }

  dispose(): void {
    const panel = this.panel;
    if (!panel) return;
    this.release(panel);
    panel.dispose();
  }

  private release(panel: vscode.WebviewPanel): void {
    if (this.panel !== panel) return;
    this.panel = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const disposable of this.disposables) disposable.dispose();
    this.disposables = [];
    this.deps.service.setPanelVisible(false);
  }

  /** `reorder` asks the page to adopt the sorted order instead of keeping its displayed one. */
  private postState(reorder = false): void {
    const panel = this.panel;
    if (!panel) return;
    void panel.webview.postMessage({
      type: 'state',
      state: buildSchedulesViewState(
        this.deps.service.state,
        this.deps.workspaceFolders(),
        vscode.env.language,
        this.projectPath
      ),
      reorder,
    });
  }

  /** Reports an action's outcome so the page re-enables its controls or shows the error. */
  private settle(id: string, work: Promise<void>): void {
    const panel = this.panel;
    void work
      .then(
        () => undefined,
        (error: unknown) => (error instanceof Error ? error.message : String(error))
      )
      .then((error) => {
        if (this.panel === panel)
          void panel?.webview.postMessage({ type: 'control-result', id, error });
      });
  }

  private async confirmDelete(name: string): Promise<boolean> {
    // Webviews cannot show confirm(); use a native modal instead.
    const choice = await vscode.window.showWarningMessage(
      `Delete the schedule "${name}"?`,
      {
        modal: true,
        detail: 'It stops running and is removed from OpenCode. This cannot be undone.',
      },
      'Delete'
    );
    return choice === 'Delete';
  }

  private handleMessage(message: unknown): void {
    const record = asRecord(message);
    switch (record?.action) {
      case 'ready':
        this.postState();
        return;
      case 'refresh':
        void this.deps.service.refresh();
        return;
      case 'control': {
        const { id, control } = record;
        if (!isString(id) || !isString(control) || !CONTROLS.has(control)) return;
        this.settle(
          id,
          this.deps.service.control(
            id,
            control === 'pause' ? 'pause' : control === 'resume' ? 'resume' : 'run'
          )
        );
        return;
      }
      case 'delete': {
        const { id } = record;
        if (!isString(id)) return;
        const connection = this.deps.service.connectionId;
        const schedule = this.deps.service.state.schedules.find((item) => item.id === id);
        // Refuse before asking, so the dialog never offers a deletion the service rejects.
        this.settle(
          id,
          !schedule
            ? Promise.reject(new Error('This schedule no longer exists.'))
            : !canDelete(schedule)
              ? Promise.reject(new Error(DELETE_ACTIVE_REASON))
              : this.confirmDelete(schedule.name).then((confirmed) =>
                  confirmed && connection === this.deps.service.connectionId
                    ? this.deps.service.delete(id)
                    : undefined
                )
        );
        return;
      }
      case 'openSession': {
        const { sessionId, directory } = record;
        if (!isSafePersistedSessionId(sessionId)) return;
        const folder =
          isString(directory) && isAbsoluteWorkspacePath(directory) ? directory : undefined;
        void this.deps.openSession(sessionId, folder).catch((error: unknown) => {
          const detail = error instanceof Error ? error.message : String(error);
          logger.warn(`Could not open the schedule's session: ${detail}`);
          void vscode.window.showErrorMessage(`Could not open the session: ${detail}`);
        });
        return;
      }
      case 'copy': {
        const { text } = record;
        if (!isString(text)) return;
        void Promise.resolve(vscode.env.clipboard.writeText(text)).catch((error: unknown) => {
          const detail = error instanceof Error ? error.message : String(error);
          logger.warn(`Could not copy schedule text: ${detail}`);
          void vscode.window.showErrorMessage(`Could not copy: ${detail}`);
        });
        return;
      }
      default:
        return;
    }
  }
}
