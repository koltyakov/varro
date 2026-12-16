/* oxlint-disable unicorn/require-post-message-target-origin -- VS Code webviews use an isolated message channel. */
import * as vscode from 'vscode';
import { contextCount, contextSnapshot, type ContextSnapshot } from '../shared/context-inspector';
import { asRecord, getString, isNumber, isString } from '../shared/type-utils';
import { isSameWorkspacePath } from '../shared/workspace-path';
import type { ServerEvent } from '../shared/protocol';
import type { OpenCodeServer } from './server';
import { workspaceFile } from './util/workspace-file';
import { inspectorHtml } from './context-inspector-view';

export function promptIndex<T>(
  value: T,
  sessionID: string,
  throughSeq: number,
  reveal?: { index: number; key: string }
) {
  const data = asRecord(value);
  if (data?.sessionID !== sessionID || !Array.isArray(data.parts))
    throw new Error('Invalid prompt index');
  const sequence = contextCount(data.throughSeq);
  if (sequence < throughSeq) throw new Error('Context changed. Refresh the breakdown.');
  const previews = new Map<number, string>();
  const parts = data.parts.map(asRecord).map((row, index) => {
    if (!row || row.index !== index) throw new Error('Invalid prompt order');
    const canReveal = row.slot === 'system' || row.slot === 'tools';
    // Chat events advance the sequence even when the selected instruction hasn't changed.
    // Multiple project files can share a wire, so compare the full identity before truncating.
    if (canReveal) {
      const ref = asRecord(row.ref);
      previews.set(
        index,
        JSON.stringify([row.slot, row.role, row.wire, row.title, ref?.source, ref?.name])
      );
    }
    if (reveal?.index === index && previews.get(index) !== reveal.key)
      throw new Error('Prompt changed');
    return {
      index,
      role: getString(row.role),
      title: canReveal
        ? getString(row.title).slice(0, 250)
        : getString(asRecord(row.ref)?.toolName).slice(0, 120) ||
          (row.category === 'reasoning' ? 'Reasoning' : 'Message'),
      tokens: contextCount(row.tokens),
      wire: getString(row.wire).slice(0, 150),
      canReveal,
      text: canReveal && index === reveal?.index && isString(row.text) ? row.text : undefined,
    };
  });
  return {
    parts,
    previews,
    throughSeq: sequence,
    source: data.source === 'live' ? 'Live' : 'Estimated',
  };
}

interface Target {
  id: string;
  directory: string;
  authorize: () => Promise<boolean>;
}

export class ContextInspector {
  private panel?: vscode.WebviewPanel;
  private target?: Target;
  private snapshot?: ContextSnapshot;
  private throughSeq = 0;
  private previews = new Map<number, string>();
  private pending?: AbortController;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  constructor(
    private readonly server: OpenCodeServer,
    private readonly extensionUri: vscode.Uri
  ) {}

  open(target: Target) {
    this.reset();
    this.target = target;
    if (this.panel) {
      this.panel.reveal();
      this.panel.webview.html = inspectorHtml();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'varro.contextInspector',
      'Context inspector',
      vscode.ViewColumn.Active,
      { enableScripts: true, localResourceRoots: [] }
    );
    this.panel = panel;
    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'assets', 'icon.png');
    panel.onDidDispose(() => {
      this.reset();
      this.panel = undefined;
      this.target = undefined;
    });
    panel.webview.onDidReceiveMessage(<T>(message: T) => {
      const input = asRecord(message);
      const action = getString(input?.action);
      if (!['refresh', 'parts', 'reveal', 'file'].includes(action)) return;
      const index = input?.index;
      if (
        (action === 'file' || action === 'reveal') &&
        (!isNumber(index) || !Number.isSafeInteger(index) || index < 0)
      )
        return;
      void this.load(action, isNumber(index) ? index : undefined);
    });
    panel.webview.html = inspectorHtml();
  }

  onEvent(event: ServerEvent) {
    if (!this.panel || !this.target || !event.properties) return;
    const id = this.target.id;
    if (event.type === 'session.deleted' && event.properties.info.id === id) {
      this.dispose();
      return;
    }
    if (!this.panel.visible) return;
    if (
      (event.type === 'session.compacted' && event.properties.sessionID === id) ||
      (event.type === 'message.updated' &&
        event.properties.info.sessionID === id &&
        event.properties.info.role === 'assistant' &&
        asRecord(event.properties.info.time)?.completed) ||
      (event.type === 'message.part.updated' &&
        event.properties.part.sessionID === id &&
        event.properties.part.type === 'step-finish')
    ) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = setTimeout(
        () => void this.panel?.webview.postMessage({ type: 'changed' }),
        250
      );
    }
  }

  private reset() {
    clearTimeout(this.refreshTimer);
    this.pending?.abort();
    this.snapshot = undefined;
    this.throughSeq = 0;
    this.previews.clear();
  }

  dispose() {
    this.reset();
    this.panel?.dispose();
  }

  private async load(action: string, index?: number) {
    const target = this.target;
    const panel = this.panel;
    if (!target || !panel || !panel.visible) return;
    this.pending?.abort();
    const pending = new AbortController();
    this.pending = pending;
    const signal = AbortSignal.any([pending.signal, AbortSignal.timeout(10000)]);
    const { id, directory } = target;
    const url = this.server.url;
    const epoch = this.server.connectionGeneration;
    const read = (suffix: string) =>
      this.server.request('GET', `/session/${encodeURIComponent(id)}${suffix}`, undefined, {
        directory,
        signal,
        maxResponseBytes: 4 * 1024 * 1024,
      });
    const check = () => {
      signal.throwIfAborted();
      if (
        this.server.url !== url ||
        this.server.connectionGeneration !== epoch ||
        this.server.status.state !== 'running' ||
        this.server.apiVersion !== 2
      )
        throw new Error('Connection changed');
    };
    try {
      check();
      if (!(await target.authorize())) throw new Error('Workspace closed');
      check();
      const session = asRecord(await read(''));
      if (session?.id !== id || !isSameWorkspacePath(getString(session.directory), directory))
        throw new Error('Session moved');
      check();
      const snapshot = this.snapshot;
      if (action === 'refresh' || !snapshot) {
        const data = contextSnapshot(await read('/context-usage'), id);
        check();
        if (data.throughSeq < this.throughSeq) throw new Error('Stale context');
        const files = data.buckets.find((b) => b.id === 'files')?.items ?? [];
        const links = await Promise.all(
          files.map(async (item) => Boolean(await workspaceFile(directory, item.label)))
        );
        check();
        this.previews.clear();
        this.throughSeq = data.throughSeq;
        this.snapshot = data;
        void panel.webview.postMessage({
          type: 'usage',
          data,
          title: getString(session.title),
          links,
        });
      } else if (action === 'file') {
        const item = snapshot.buckets.find((b) => b.id === 'files')?.items[index ?? -1];
        const file = item && (await workspaceFile(directory, item.label));
        if (!file) throw new Error('File unavailable');
        check();
        await vscode.window.showTextDocument(vscode.Uri.file(file.path), {
          viewColumn: vscode.ViewColumn.Beside,
          preview: true,
        });
      } else {
        const key =
          index !== undefined && action === 'reveal' ? this.previews.get(index) : undefined;
        if (action === 'reveal' && !key) throw new Error('Not a prompt preview');
        const { previews, ...data } = promptIndex(
          await read(`/context-raw?includePrompt=${Boolean(key)}`),
          id,
          this.throughSeq,
          key && index !== undefined ? { index, key } : undefined
        );
        check();
        this.throughSeq = data.throughSeq;
        if (key && index !== undefined) {
          const part = data.parts[index];
          if (!part?.canReveal) throw new Error('Prompt changed');
          // The raw read is capped at 4 MiB. Transfer only this part, as bytes for large prompts.
          const text = part.text;
          void panel.webview.postMessage({
            type: 'text',
            index,
            throughSeq: data.throughSeq,
            text: text && text.length >= 64 * 1024 ? new TextEncoder().encode(text) : text,
          });
        } else {
          this.previews = previews;
          void panel.webview.postMessage({ type: 'parts', ...data });
        }
      }
    } catch {
      // A failed raw request may contain private prompt content. Keep it out of logs and the UI.
      if (!pending.signal.aborted)
        void panel.webview.postMessage({
          type: 'error',
          message:
            action === 'file'
              ? 'File unavailable.'
              : 'Context unavailable or changed. Refresh to try again.',
        });
    }
  }
}
