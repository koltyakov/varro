import { flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebviewMessage } from '../../shared/protocol';
import { parseExtensionMessage } from '../../shared/extension-message';
import type { AssistantMessage, Part, Provider, Session, UserMessage } from '../types';

type TestBridgeWindow = Window & {
  __sendToExtension?: (message: WebviewMessage) => void;
};

function getTestBridgeWindow() {
  // SAFETY: The test installs only the optional bridge callback declared by TestBridgeWindow.
  return window as TestBridgeWindow;
}

function assistantMessage(
  id: string,
  sessionID = 'session-1',
  created = 0,
  mode = 'default',
  parentID = 'user-1'
): AssistantMessage {
  return {
    id,
    sessionID,
    role: 'assistant',
    time: { created },
    parentID,
    modelID: 'model-1',
    providerID: 'provider-1',
    mode,
    path: { cwd: '/', root: '/' },
    cost: 0,
    tokens: {
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
  };
}

function userMessage(id: string, sessionID = 'session-1', created = 0): UserMessage {
  return {
    id,
    sessionID,
    role: 'user',
    time: { created },
    agent: 'build',
    model: { providerID: 'provider-1', modelID: 'model-1' },
  };
}

function sessionRecord(
  id: string,
  directory: string,
  time: Session['time'],
  fields: { projectID?: string; title?: string; parentID?: string } = {}
): Session {
  const record: Session = {
    id,
    projectID: fields.projectID ?? 'project-1',
    directory,
    title: fields.title ?? id,
    version: '1',
    time,
  };
  if (fields.parentID !== undefined) record.parentID = fields.parentID;
  return record;
}

function provider(id: string, modelIds: string[]): Provider {
  return {
    id,
    name: id,
    source: 'api',
    models: Object.fromEntries(
      modelIds.map((modelID) => [
        modelID,
        {
          id: modelID,
          name: modelID,
          capabilities: { toolcall: true },
          cost: { input: 0, output: 0 },
          variants: modelID === 'gpt-4.1' ? { high: { effort: 'high' } } : undefined,
        },
      ])
    ),
  };
}

/** Imports a fresh state module (after `vi.resetModules()`) and flushes its initial writes. */
async function loadState() {
  const stateModule = await import('./state');
  flushSolid();
  return stateModule;
}

function nextFrame() {
  return new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

beforeEach(() => {
  vi.resetModules();
  flushSolid();
});

describe('state helpers', () => {
  it('restores full text attachments from a saved draft', async () => {
    const { readStoredDroppedFiles } = await import('./state-stored-values');
    flushSolid();
    const file = {
      path: 'varro-paste:one',
      relativePath: 'paste.txt',
      type: 'file',
      pastedText: '雪\r\n  text  ',
    };
    window.localStorage.setItem('test.paste-files', JSON.stringify([file]));
    flushSolid();
    try {
      expect(readStoredDroppedFiles('test.paste-files')[0]).toMatchObject(file);
    } finally {
      window.localStorage.removeItem('test.paste-files');
      flushSolid();
    }
  });
  it('restores database attachment labels from saved draft files', async () => {
    const { readStoredDroppedFiles } = await import('./state-stored-values');
    flushSolid();
    const database = {
      name: 'users',
      dataSource: 'Demo SQLite',
      scope: 'selected-rows',
      rowCount: 2,
      selectedRowCount: 2,
      truncated: false,
      pendingChanges: false,
      cellEditing: false,
    };
    window.localStorage.setItem(
      'test.table-files',
      JSON.stringify([
        {
          path: '/snapshots/users-context.json',
          relativePath: 'users-context.json',
          type: 'file',
          database,
        },
      ])
    );
    flushSolid();
    try {
      expect(readStoredDroppedFiles('test.table-files')[0]?.database).toEqual(database);
    } finally {
      window.localStorage.removeItem('test.table-files');
      flushSolid();
    }
  });
  it('manages queued messages and loading timestamps', async () => {
    const stateModule = await loadState();

    stateModule.enqueueMessage({ id: 'q1', sessionId: 'session-1', text: 'first' });
    flushSolid();
    stateModule.enqueueMessage({ id: 'q2', sessionId: 'session-2', text: 'second' });
    flushSolid();
    stateModule.removeQueuedMessage('missing');
    flushSolid();

    expect(stateModule.state.queuedMessages.map((item) => item.id)).toEqual(['q1', 'q2']);

    stateModule.removeQueuedMessage('q1');
    flushSolid();
    expect(stateModule.state.queuedMessages.map((item) => item.id)).toEqual(['q2']);

    stateModule.clearQueuedMessagesForSession('session-2');
    flushSolid();
    expect(stateModule.state.queuedMessages).toEqual([]);

    stateModule.startLoading(100);
    flushSolid();
    stateModule.markLoadingActivity(150);
    flushSolid();
    stateModule.startLoading(200);
    flushSolid();

    expect(stateModule.isLoading()).toBe(true);
    expect(stateModule.loadingStartedAt()).toBe(100);
    expect(stateModule.loadingLastActivityAt()).toBe(200);

    stateModule.stopLoading();
    flushSolid();

    expect(stateModule.isLoading()).toBe(false);
    expect(stateModule.loadingStartedAt()).toBeNull();
    expect(stateModule.loadingLastActivityAt()).toBeNull();
  });

  it('invalidates loading ownership on a new start or stop, even at the same timestamp', async () => {
    const stateModule = await loadState();
    const ownsFirst = stateModule.startLoading(100);
    flushSolid();
    stateModule.markLoadingActivity(100);
    flushSolid();
    expect(ownsFirst()).toBe(true);

    const ownsSecond = stateModule.startLoading(100);
    flushSolid();
    expect(ownsFirst()).toBe(false);
    expect(ownsFirst('latest-start')).toBe(false);
    expect(ownsSecond()).toBe(true);
    stateModule.stopLoading();
    flushSolid();
    expect(ownsSecond()).toBe(false);
    expect(ownsSecond('latest-start')).toBe(true);
  });

  it('replaces queued messages without changing their position', async () => {
    const stateModule = await loadState();

    stateModule.enqueueMessage({ id: 'q1', sessionId: 'session-1', text: 'first' });
    flushSolid();
    stateModule.enqueueMessage({ id: 'other', sessionId: 'session-2', text: 'other' });
    flushSolid();
    stateModule.enqueueMessage({ id: 'q2', sessionId: 'session-1', text: 'second' });
    flushSolid();

    expect(
      stateModule.replaceQueuedMessage('q2', {
        id: 'q2-edited',
        sessionId: 'session-1',
        text: 'second edited',
      })
    ).toBe(true);
    flushSolid();

    expect(stateModule.state.queuedMessages.map((item) => item.id)).toEqual([
      'q1',
      'other',
      'q2-edited',
    ]);
    expect(stateModule.replaceQueuedMessage('missing', stateModule.state.queuedMessages[0]!)).toBe(
      false
    );
    flushSolid();
  });

  it('pauses queued messages individually or across one session', async () => {
    const stateModule = await loadState();

    stateModule.enqueueMessage({ id: 'q1', sessionId: 'session-1', text: 'first' });
    flushSolid();
    stateModule.enqueueMessage({ id: 'other', sessionId: 'session-2', text: 'other' });
    flushSolid();
    stateModule.enqueueMessage({ id: 'q2', sessionId: 'session-1', text: 'second' });
    flushSolid();

    stateModule.setQueuedMessagePaused('q1', true);
    flushSolid();
    expect(stateModule.state.queuedMessages.map((item) => item.paused)).toEqual([
      true,
      undefined,
      undefined,
    ]);

    stateModule.setQueuedMessagePaused('q2', true, true);
    flushSolid();
    expect(stateModule.state.queuedMessages.map((item) => item.paused)).toEqual([
      true,
      undefined,
      true,
    ]);
    expect(JSON.parse(window.localStorage.getItem('varro.queuedMessages') || '[]')).toMatchObject([
      { id: 'q1', paused: true },
      { id: 'other' },
      { id: 'q2', paused: true },
    ]);

    stateModule.setQueuedMessagePaused('q1', false, true);
    flushSolid();
    expect(stateModule.state.queuedMessages.map((item) => item.paused)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('persists queued messages and restores their session-aware order', async () => {
    let stateModule = await loadState();

    stateModule.enqueueMessage({
      id: 'q1',
      sessionId: 'session-1',
      text: 'first',
      droppedFiles: [
        {
          path: '/repo/src/a.ts',
          relativePath: 'src/a.ts',
          type: 'file',
          attachmentSequence: 2,
          lineRanges: [{ startLine: 2, endLine: 4 }],
        },
      ],
      clipboardImages: [
        {
          id: 'img-1',
          url: 'data:image/png;base64,AA==',
          mime: 'image/png',
          filename: 'img.png',
          size: 1,
          contentKey: 'image-content',
          attachmentSequence: 3,
        },
      ],
      terminalSelection: { text: 'npm test', terminalName: 'zsh' },
    });
    flushSolid();
    stateModule.enqueueMessage({ id: 'other', sessionId: 'session-2', text: 'other' });
    flushSolid();
    stateModule.enqueueMessage({
      id: 'q2',
      sessionId: 'session-1',
      text: 'second',
      agent: 'build',
      followupTitle: 'Inspect parser failures',
      paused: true,
    });
    flushSolid();

    stateModule.reorderQueuedMessage('q2', 'q1');
    flushSolid();
    stateModule.reorderQueuedMessage('q2', 'other');
    flushSolid();

    expect(stateModule.state.queuedMessages.map((item) => item.id)).toEqual(['q2', 'other', 'q1']);
    expect(
      JSON.parse(window.localStorage.getItem('varro.queuedMessages') || '[]').map(
        (item: { id: string }) => item.id
      )
    ).toEqual(['q2', 'other']);

    vi.resetModules();
    flushSolid();
    stateModule = await loadState();

    expect(stateModule.state.queuedMessages.map((item) => item.id)).toEqual(['q2', 'other']);
    expect(stateModule.state.queuedMessages[0]?.agent).toBe('build');
    expect(stateModule.state.queuedMessages[0]?.followupTitle).toBe('Inspect parser failures');
    expect(stateModule.state.queuedMessages[0]?.paused).toBe(true);

    stateModule.removeQueuedMessage('q2');
    flushSolid();
    stateModule.clearQueuedMessagesForSession('session-1');
    flushSolid();
    expect(stateModule.state.queuedMessages.map((item) => item.id)).toEqual(['other']);
    expect(JSON.parse(window.localStorage.getItem('varro.queuedMessages') || '[]')).toEqual([
      {
        id: 'other',
        sessionId: 'session-2',
        text: 'other',
        droppedFiles: [],
        clipboardImages: [],
        terminalSelection: null,
      },
    ]);
  });

  it('restores the host queue ahead of the legacy browser mirror', async () => {
    window.localStorage.setItem(
      'varro.queuedMessages',
      JSON.stringify([{ id: 'legacy', sessionId: 'session-1', text: 'legacy' }])
    );
    flushSolid();
    // SAFETY: The fixture provides the unknown fields read by this statement.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      queuedMessages: [
        {
          id: 'host',
          messageId: 'msg_host',
          sessionId: 'session-1',
          text: 'host snapshot',
          agent: 'plan',
          paused: true,
          droppedFiles: [],
          clipboardImages: [
            {
              id: 'image-1',
              url: 'data:image/png;base64,AA==',
              mime: 'image/png',
              filename: 'image.png',
              size: 1,
            },
          ],
          terminalSelection: null,
          queuedContext: {
            currentDocumentEnabled: true,
            autoAttachedFilePath: '/repo/src/app.ts',
            issuesEnabled: false,
            editorContext: {
              workspacePath: '/repo',
              workspaceFolders: [{ name: 'repo', path: '/repo' }],
              activeFile: {
                path: '/repo/src/app.ts',
                relativePath: 'src/app.ts',
                language: 'typescript',
              },
              selection: { startLine: 2, endLine: 3 },
              editorText: {
                kind: 'selection',
                path: '/repo/src/app.ts',
                relativePath: 'src/app.ts',
                language: 'typescript',
                range: { startLine: 2, endLine: 3 },
                text: 'const value = 1;',
                truncated: false,
              },
              diagnostics: [
                {
                  path: '/repo/src/app.ts',
                  severity: 'warning',
                  message: 'Review value',
                  line: 2,
                },
              ],
              diagnosticsTotal: 1,
            },
          },
        },
      ],
    };

    try {
      const stateModule = await loadState();

      expect(stateModule.state.queuedMessages.map((message) => message.id)).toEqual(['host']);
      expect(stateModule.state.queuedMessages[0]?.messageId).toBe('msg_host');
      expect(stateModule.state.queuedMessages[0]?.paused).toBe(true);
      expect(stateModule.state.queuedMessages[0]?.agent).toBe('plan');
      expect(stateModule.state.queuedMessages[0]?.clipboardImages).toEqual([
        {
          id: 'image-1',
          url: 'data:image/png;base64,AA==',
          mime: 'image/png',
          filename: 'image.png',
          size: 1,
        },
      ]);
      expect(stateModule.state.queuedMessages[0]?.queuedContext).toEqual({
        currentDocumentEnabled: true,
        autoAttachedFilePath: '/repo/src/app.ts',
        issuesEnabled: false,
        editorContext: {
          workspacePath: '/repo',
          workspaceFolders: [{ name: 'repo', path: '/repo' }],
          activeFile: {
            path: '/repo/src/app.ts',
            relativePath: 'src/app.ts',
            language: 'typescript',
          },
          selection: { startLine: 2, endLine: 3 },
          editorText: {
            kind: 'selection',
            path: '/repo/src/app.ts',
            relativePath: 'src/app.ts',
            language: 'typescript',
            range: { startLine: 2, endLine: 3 },
            text: 'const value = 1;',
            truncated: false,
          },
          diagnostics: [
            {
              path: '/repo/src/app.ts',
              severity: 'warning',
              message: 'Review value',
              line: 2,
            },
          ],
          diagnosticsTotal: 1,
        },
      });
      expect(JSON.parse(window.localStorage.getItem('varro.queuedMessages') || '[]')).toEqual([]);
    } finally {
      // SAFETY: The fixture provides the unknown fields read by this statement.
      delete (window as { __initialWebviewState?: unknown }).__initialWebviewState;
    }
  });

  it('restores queued per-problem inline links independently of bulb attachments', async () => {
    const reference = {
      id: 'one',
      diagnostic: { path: '/repo/a.ts', line: 4, severity: 'error', message: 'Inline problem' },
    };
    const attachedDiagnostics = {
      total: 1,
      diagnostics: [
        {
          path: '/repo/b.ts',
          line: 9,
          column: 4,
          endLine: 9,
          endColumn: 8,
          source: 'ts',
          code: 2307,
          severity: 'warning',
          message: 'Bulb problem',
        },
      ],
    };
    window.localStorage.setItem(
      'varro.queuedMessages',
      JSON.stringify([
        {
          id: 'problems',
          sessionId: 'session-1',
          text: 'Explain [Problem one]',
          inlineProblems: [reference],
          attachedDiagnostics,
        },
      ])
    );
    flushSolid();
    const stateModule = await loadState();
    expect(stateModule.state.queuedMessages[0]?.inlineProblems).toEqual([reference]);
    expect(stateModule.state.queuedMessages[0]?.attachedDiagnostics).toEqual(attachedDiagnostics);
  });

  it('restores all explicitly attached workspace problems beyond the automatic file limit', async () => {
    const diagnostics = Array.from({ length: 30 }, (_, index) => ({
      path: `/repo/file-${index}.ts`,
      line: 1,
      severity: 'error',
      message: `Problem ${index}`,
    }));
    window.localStorage.setItem(
      'varro.queuedMessages',
      JSON.stringify([
        {
          id: 'all-problems',
          sessionId: 'session-1',
          text: 'Explain [Problems]',
          attachedDiagnostics: { total: 30, diagnostics, inline: true },
        },
      ])
    );
    flushSolid();
    const stateModule = await loadState();
    expect(stateModule.state.queuedMessages[0]?.attachedDiagnostics?.diagnostics).toHaveLength(30);
    expect(stateModule.state.queuedMessages[0]?.attachedDiagnostics?.inline).toBe(true);
  });

  it('keeps queued images live without serializing them', async () => {
    const stateModule = await loadState();
    const imageMessage = {
      id: 'image-message',
      sessionId: 'session-1',
      text: 'inspect image',
      clipboardImages: [
        {
          id: 'img-1',
          url: 'data:image/png;base64,AA==',
          mime: 'image/png',
          filename: 'img.png',
          size: 1,
          contentKey: 'data:image/png;base64,AA==',
        },
      ],
    };

    stateModule.enqueueMessage(imageMessage);
    flushSolid();

    expect(stateModule.state.queuedMessages).toEqual([imageMessage]);
    expect(window.localStorage.getItem('varro.queuedMessages')).not.toContain('base64');

    expect(
      stateModule.replaceQueuedMessage('image-message', {
        id: 'image-message',
        sessionId: 'session-1',
        text: 'inspect image later',
      })
    ).toBe(true);
    flushSolid();
    expect(JSON.parse(window.localStorage.getItem('varro.queuedMessages') || '[]')).toEqual([
      { id: 'image-message', sessionId: 'session-1', text: 'inspect image later' },
    ]);

    expect(stateModule.replaceQueuedMessage('image-message', imageMessage)).toBe(true);
    flushSolid();
    expect(JSON.parse(window.localStorage.getItem('varro.queuedMessages') || '[]')).toEqual([]);
  });

  it('discards malformed persisted queued messages', async () => {
    window.localStorage.setItem(
      'varro.queuedMessages',
      JSON.stringify([
        {
          id: 'legacy-image',
          sessionId: 'session-1',
          text: 'drop atomically',
          clipboardImages: [
            {
              id: 'img-1',
              url: 'data:image/png;base64,AA==',
              mime: 'image/png',
              filename: 'img.png',
              size: 1,
            },
          ],
        },
        {
          id: 'valid',
          sessionId: 'session-1',
          text: 'keep',
          droppedFiles: [
            { path: '/repo/a.ts', relativePath: 'a.ts', type: 'file' },
            { path: '/repo/b.ts', relativePath: 'b.ts', type: 'other' },
          ],
          queuedContext: { currentDocumentEnabled: 'yes', editorContext: {} },
        },
        { id: 'valid', sessionId: 'session-1', text: 'duplicate' },
        { id: '', sessionId: 'session-1', text: 'missing id' },
        { id: 'empty', sessionId: 'session-1', text: '' },
      ])
    );
    flushSolid();

    const stateModule = await loadState();

    expect(stateModule.state.queuedMessages).toEqual([
      {
        id: 'legacy-image',
        sessionId: 'session-1',
        text: 'drop atomically',
        droppedFiles: [],
        clipboardImages: [
          {
            id: 'img-1',
            url: 'data:image/png;base64,AA==',
            mime: 'image/png',
            filename: 'img.png',
            size: 1,
          },
        ],
        terminalSelection: null,
      },
      {
        id: 'valid',
        sessionId: 'session-1',
        text: 'keep',
        droppedFiles: [{ path: '/repo/a.ts', relativePath: 'a.ts', type: 'file' }],
        clipboardImages: [],
        terminalSelection: null,
      },
    ]);
    expect(window.localStorage.getItem('varro.queuedMessages')).not.toContain('base64');
  });

  it('persists active session state and unread markers', async () => {
    const stateModule = await loadState();
    const sent: unknown[] = [];
    const bridgeWindow = getTestBridgeWindow();
    bridgeWindow.__sendToExtension = (message) => sent.push(message);
    vi.spyOn(Date, 'now').mockReturnValue(1_000);

    stateModule.persistActiveSessionId('session-1');
    expect(stateModule.getPersistedActiveSessionId()).toBe('session-1');

    stateModule.persistLastOpenedView({ type: 'session', sessionId: 'session-1' });
    expect(stateModule.getPersistedLastOpenedView()).toEqual({
      type: 'session',
      sessionId: 'session-1',
      timestamp: 1_000,
    });

    stateModule.markSessionSeen('session-1');
    flushSolid();
    stateModule.markSessionSeen('session-2');
    flushSolid();
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();

    expect(stateModule.state.lastSeenSessions).toEqual({ 'session-1': 1_000, 'session-2': 1_000 });
    expect(sent).toEqual([
      { type: 'session-read-state/update', payload: { sessionId: 'session-1', seenAt: 1_000 } },
      { type: 'session-read-state/update', payload: { sessionId: 'session-2', seenAt: 1_000 } },
    ]);
    expect(stateModule.isSessionUnread('session-1', 1_000)).toBe(false);
    expect(stateModule.isSessionUnread('session-1', 1_001)).toBe(true);
    expect(stateModule.isSessionUnread('session-2', 999)).toBe(false);
    expect(stateModule.isSessionUnread('session-2', 1_001)).toBe(true);

    sent.length = 0;
    for (let index = 0; index < 100; index += 1) {
      stateModule.markSessionSeen('session-1', 1_500);
      flushSolid();
    }
    expect(stateModule.state.lastSeenSessions['session-1']).toBe(1_500);
    expect(sent).toEqual([
      { type: 'session-read-state/update', payload: { sessionId: 'session-1', seenAt: 1_500 } },
    ]);
    expect(stateModule.isSessionUnread('session-1', 1_500)).toBe(false);
    expect(window.localStorage.getItem('varro.lastSeenSessions')).toBe(
      JSON.stringify({
        '__varro.no-workspace__': { 'session-1': 1_500, 'session-2': 1_000 },
      })
    );
    delete bridgeWindow.__sendToExtension;

    stateModule.setSessionCompacting('session-4', true);
    flushSolid();
    expect(stateModule.state.compactingSessionIds).toEqual(['session-4']);
    expect(stateModule.isSessionCompacting('session-4')).toBe(true);
    expect(stateModule.isSessionCompacting()).toBe(false);

    stateModule.setSessionCompacting('session-4', false);
    flushSolid();
    expect(stateModule.state.compactingSessionIds).toEqual([]);
    expect(stateModule.isSessionCompacting('session-4')).toBe(false);
  });

  it('persists skipped plan sessions by session update time', async () => {
    const stateModule = await loadState();
    const sent: unknown[] = [];
    const bridgeWindow = getTestBridgeWindow();
    bridgeWindow.__sendToExtension = (message) => sent.push(message);

    stateModule.setSessions([sessionRecord('session-1', '/repo', { created: 100, updated: 200 })]);
    flushSolid();

    stateModule.skipPlanSession('session-1');
    flushSolid();

    expect(stateModule.state.skippedPlanSessions).toEqual({ 'session-1': 200 });
    expect(stateModule.isSkippedPlanSession('session-1', 200)).toBe(true);
    expect(stateModule.isSkippedPlanSession('session-1', 201)).toBe(false);
    expect(window.localStorage.getItem('varro.skippedPlanSessions')).toBe(
      JSON.stringify({ '/repo': { 'session-1': 200 } })
    );
    expect(sent).toContainEqual({
      type: 'session-plan-state/update',
      payload: { sessionId: 'session-1', skippedAt: 200 },
    });

    stateModule.clearSkippedPlanSession('session-1');
    flushSolid();

    expect(stateModule.state.skippedPlanSessions).toEqual({});
    expect(window.localStorage.getItem('varro.skippedPlanSessions')).toBe(JSON.stringify({}));
    expect(sent).toContainEqual({
      type: 'session-plan-state/update',
      payload: { sessionId: 'session-1', skippedAt: null },
    });
    delete bridgeWindow.__sendToExtension;

    stateModule.setState(storePath('lastSeenSessions', { 'session-1': 100, 'session-2': 200 }));
    flushSolid();
    stateModule.clearSessionSeen('session-1');
    flushSolid();
    expect(stateModule.state.lastSeenSessions).toEqual({ 'session-2': 200 });
    expect(window.localStorage.getItem('varro.lastSeenSessions')).toBe(JSON.stringify({}));
  });

  it('prunes stale skipped session markers on a complete refresh', async () => {
    const stateModule = await loadState();

    stateModule.setState(storePath('skippedPlanSessions', { stale: 3, 'session-1': 4 }));
    flushSolid();

    stateModule.setSessions(
      [sessionRecord('session-1', '/repo', { created: 100, updated: 200 })],
      true
    );
    flushSolid();

    expect(stateModule.state.skippedPlanSessions).toEqual({ 'session-1': 4 });
  });

  it('keeps session markers scoped per workspace', async () => {
    const stateModule = await loadState();
    vi.spyOn(Date, 'now').mockReturnValue(1_000);

    stateModule.syncSessionMarkersForWorkspace('/repo-a');
    flushSolid();
    stateModule.setSessions([
      sessionRecord(
        'session-a',
        '/repo-a',
        { created: 100, updated: 200 },
        { projectID: 'project-a' }
      ),
    ]);
    flushSolid();
    stateModule.markSessionSeen('session-a');
    flushSolid();
    stateModule.skipPlanSession('session-a');
    flushSolid();

    expect(stateModule.state.lastSeenSessions).toEqual({ 'session-a': 1_000 });
    expect(stateModule.state.skippedPlanSessions).toEqual({ 'session-a': 200 });

    stateModule.syncSessionMarkersForWorkspace('/repo-b');
    flushSolid();
    stateModule.setSessions([
      sessionRecord(
        'session-b',
        '/repo-b',
        { created: 300, updated: 400 },
        { projectID: 'project-b' }
      ),
    ]);
    flushSolid();

    expect(stateModule.state.lastSeenSessions).toEqual({});
    expect(stateModule.state.skippedPlanSessions).toEqual({});

    stateModule.markSessionSeen('session-b', 2_000);
    flushSolid();
    stateModule.skipPlanSession('session-b');
    flushSolid();

    expect(JSON.parse(window.localStorage.getItem('varro.lastSeenSessions') || '{}')).toEqual({
      '/repo-a': { 'session-a': 1_000 },
      '/repo-b': { 'session-b': 2_000 },
    });
    expect(JSON.parse(window.localStorage.getItem('varro.skippedPlanSessions') || '{}')).toEqual({
      '/repo-a': { 'session-a': 200 },
      '/repo-b': { 'session-b': 400 },
    });

    stateModule.syncSessionMarkersForWorkspace('/repo-a');
    flushSolid();
    expect(stateModule.state.lastSeenSessions).toEqual({ 'session-a': 1_000 });
    expect(stateModule.state.skippedPlanSessions).toEqual({ 'session-a': 200 });
  });

  it('migrates legacy flat session marker storage into the current workspace scope', async () => {
    window.localStorage.setItem('varro.lastSeenSessions', JSON.stringify({ legacy: 123 }));
    flushSolid();
    window.localStorage.setItem('varro.skippedPlanSessions', JSON.stringify({ legacy: 456 }));
    flushSolid();
    // SAFETY: The fixture provides the unknown fields read by this statement.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      editorContext: {
        workspacePath: '/repo',
        activeFile: null,
        selection: null,
        diagnostics: [],
      },
    };

    const stateModule = await loadState();

    expect(stateModule.state.lastSeenSessions).toEqual({ legacy: 123 });
    expect(stateModule.state.skippedPlanSessions).toEqual({ legacy: 456 });
    expect(JSON.parse(window.localStorage.getItem('varro.lastSeenSessions') || '{}')).toEqual({
      '/repo': { legacy: 123 },
    });
    expect(JSON.parse(window.localStorage.getItem('varro.skippedPlanSessions') || '{}')).toEqual({
      '/repo': { legacy: 456 },
    });
  });

  it('tracks draft and per-session permission modes by workspace', async () => {
    const stateModule = await loadState();

    stateModule.syncDraftPermissionForWorkspace('/repo');
    flushSolid();
    expect(stateModule.draftPermissionMode()).toBe('default');

    stateModule.setPermissionModeForSession(null, 'full');
    flushSolid();
    expect(stateModule.getPermissionModeForSession(null)).toBe('full');
    expect(window.localStorage.getItem('varro.draftPermissionMode')).toBe(JSON.stringify('full'));
    expect(JSON.parse(window.localStorage.getItem('varro.projectPermissionModes') || '{}')).toEqual(
      {
        '/repo': 'full',
      }
    );

    stateModule.setPermissionModeForSession('session-1', 'full');
    flushSolid();
    expect(stateModule.getPermissionModeForSession('session-1')).toBe('full');

    stateModule.removePermissionModeForSession('session-1');
    flushSolid();
    expect(stateModule.state.sessionPermissionModes).toEqual({});
    expect(window.localStorage.getItem('varro.sessionPermissionModes')).toBe(JSON.stringify({}));

    stateModule.syncDraftPermissionForWorkspace('/other');
    flushSolid();
    expect(stateModule.draftPermissionMode()).toBe('default');

    stateModule.syncDraftPermissionForWorkspace('/repo');
    flushSolid();
    stateModule.resetDraftPermissionMode();
    flushSolid();
    expect(stateModule.draftPermissionMode()).toBe('full');
    expect(window.localStorage.getItem('varro.draftPermissionMode')).toBeNull();
  });

  it('uses configured default permission mode only without a persisted selection', async () => {
    // SAFETY: The fixture provides the unknown fields read by this statement.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      defaultPermissionMode: 'full',
    };

    const stateModule = await loadState();

    expect(stateModule.draftPermissionMode()).toBe('full');

    stateModule.setPermissionModeForSession(null, 'default');
    flushSolid();
    expect(stateModule.draftPermissionMode()).toBe('default');
    expect(window.localStorage.getItem('varro.draftPermissionMode')).toBe(
      JSON.stringify('default')
    );

    stateModule.setDefaultPermissionModePreference('full');
    flushSolid();

    expect(stateModule.draftPermissionMode()).toBe('default');
  });

  it('preserves a pending permission mode over an older host snapshot', async () => {
    const stateModule = await loadState();

    stateModule.setPermissionModeForSession('session-1', 'full');
    flushSolid();
    stateModule.setPendingSessionPermissionMode('session-1', 'full');
    flushSolid();
    stateModule.applySessionPermissionModesSnapshot({ 'session-1': 'auto' });
    flushSolid();

    expect(stateModule.getPermissionModeForSession('session-1')).toBe('full');

    stateModule.setPendingSessionPermissionMode('session-1', null);
    flushSolid();

    expect(stateModule.getPermissionModeForSession('session-1')).toBe('auto');
  });

  it('does not let an old permission-mode acknowledgement clear a newer selection', async () => {
    const stateModule = await loadState();

    const firstGeneration = stateModule.setPendingSessionPermissionMode('session-1', 'auto');
    flushSolid();
    stateModule.setPermissionModeForSession('session-1', 'auto');
    flushSolid();
    const secondGeneration = stateModule.setPendingSessionPermissionMode('session-1', 'full');
    flushSolid();
    stateModule.setPermissionModeForSession('session-1', 'full');
    flushSolid();

    expect(
      stateModule.setPendingSessionPermissionMode(
        'session-1',
        null,
        firstGeneration ?? undefined,
        'confirmed'
      )
    ).toBeNull();
    flushSolid();
    expect(stateModule.getPermissionModeForSession('session-1')).toBe('full');
    expect(stateModule.isSessionPermissionModePending('session-1')).toBe(true);

    expect(
      stateModule.setPendingSessionPermissionMode(
        'session-1',
        null,
        secondGeneration ?? undefined,
        'confirmed'
      )
    ).toBe(secondGeneration);
    flushSolid();
    expect(stateModule.isSessionPermissionModePending('session-1')).toBe(false);
    expect(stateModule.getPermissionModeForSession('session-1')).toBe('full');
  });

  it('treats a pending ancestor permission mode as pending for descendants', async () => {
    const stateModule = await loadState();
    stateModule.setSessions([
      sessionRecord('session-1', '/repo', { created: 0, updated: 0 }, { title: 'Parent' }),
      sessionRecord(
        'child-1',
        '/repo',
        { created: 0, updated: 0 },
        { title: 'Child', parentID: 'session-1' }
      ),
    ]);
    flushSolid();

    stateModule.setPendingSessionPermissionMode('session-1', 'full');
    flushSolid();

    expect(stateModule.isSessionPermissionModePending('session-1')).toBe(true);
    expect(stateModule.isSessionPermissionModePending('child-1')).toBe(true);
    expect(stateModule.isSessionPermissionModePending('session-2')).toBe(false);
  });

  it('inherits a parent session permission mode for child sessions', async () => {
    const stateModule = await loadState();

    stateModule.setSessions([
      sessionRecord('session-1', '/repo', { created: 0, updated: 0 }, { title: 'Parent' }),
      sessionRecord(
        'child-1',
        '/repo',
        { created: 1, updated: 1 },
        { title: 'Child', parentID: 'session-1' }
      ),
    ]);
    flushSolid();

    stateModule.setPermissionModeForSession('session-1', 'full');
    flushSolid();

    expect(stateModule.getPermissionModeForSession('child-1')).toBe('full');
  });

  it('prefers an explicit child permission mode over the parent mode', async () => {
    const stateModule = await loadState();

    stateModule.setSessions([
      sessionRecord('session-1', '/repo', { created: 0, updated: 0 }, { title: 'Parent' }),
      sessionRecord(
        'child-1',
        '/repo',
        { created: 1, updated: 1 },
        { title: 'Child', parentID: 'session-1' }
      ),
    ]);
    flushSolid();

    stateModule.setPermissionModeForSession('session-1', 'full');
    flushSolid();
    stateModule.setPermissionModeForSession('child-1', 'default');
    flushSolid();

    expect(stateModule.getPermissionModeForSession('child-1')).toBe('default');
  });

  it('falls back to default when session ancestry is cyclic', async () => {
    const stateModule = await loadState();

    stateModule.setSessions([
      sessionRecord(
        'session-a',
        '/repo',
        { created: 0, updated: 0 },
        { title: 'Session A', parentID: 'session-b' }
      ),
      sessionRecord(
        'session-b',
        '/repo',
        { created: 1, updated: 1 },
        { title: 'Session B', parentID: 'session-a' }
      ),
    ]);
    flushSolid();

    expect(stateModule.getPermissionModeForSession('session-a')).toBe('default');
    expect(stateModule.getPermissionModeForSession('session-b')).toBe('default');
  });

  it('persists problem context independently by project and restores it after reload', async () => {
    let stateModule = await loadState();
    stateModule.setState(storePath('editorContext', 'workspacePath', '/repo/'));
    flushSolid();
    stateModule.syncCurrentDocumentForWorkspace('/repo/');
    flushSolid();
    expect(stateModule.state.issuesEnabled).toBe(true);
    stateModule.toggleIssuesEnabled();
    flushSolid();
    expect(stateModule.state.issuesEnabled).toBe(false);
    expect(stateModule.getCurrentDocumentEnabled()).toBe(true);
    stateModule.syncCurrentDocumentForWorkspace('/other');
    flushSolid();
    expect(stateModule.state.issuesEnabled).toBe(true);
    stateModule.syncCurrentDocumentForWorkspace('/repo');
    flushSolid();
    expect(stateModule.state.issuesEnabled).toBe(false);
    vi.resetModules();
    flushSolid();
    stateModule = await loadState();
    stateModule.syncCurrentDocumentForWorkspace('/repo');
    flushSolid();
    expect(stateModule.state.issuesEnabled).toBe(false);
  });

  it('persists current document auto-context by project', async () => {
    // SAFETY: The fixture provides the unknown fields read by this statement.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      editorContext: {
        workspacePath: '/repo/',
        activeFile: null,
        selection: null,
        diagnostics: [],
      },
    };
    let stateModule = await loadState();

    stateModule.setState(storePath('activeSessionId', null));
    flushSolid();
    stateModule.rememberCurrentDocumentNavigation(null, '/repo/a.ts');
    flushSolid();
    expect(stateModule.getCurrentDocumentEnabled()).toBe(true);

    stateModule.toggleCurrentDocumentEnabled();
    flushSolid();
    expect(stateModule.getCurrentDocumentEnabled()).toBe(false);
    expect(
      JSON.parse(window.localStorage.getItem('varro.projectCurrentDocumentEnabled') || '{}')
    ).toEqual({ '/repo': false });

    stateModule.rememberCurrentDocumentNavigation('/repo/a.ts', '/repo/b.ts');
    flushSolid();
    expect(stateModule.getCurrentDocumentEnabled()).toBe(false);

    stateModule.adoptDraftCurrentDocumentState('session-1');
    expect(stateModule.getCurrentDocumentEnabled('session-1')).toBe(false);
    expect(stateModule.getCurrentDocumentEnabled()).toBe(false);

    stateModule.setCurrentDocumentEnabled(true, 'session-1');
    flushSolid();
    stateModule.rememberCurrentDocumentNavigation('/repo/a.ts', '/repo/b.ts', 'session-1');
    flushSolid();
    expect(stateModule.getCurrentDocumentEnabled('session-1')).toBe(true);
    expect(stateModule.getCurrentDocumentEnabled()).toBe(true);

    stateModule.setCurrentDocumentEnabled(false, 'session-1');
    flushSolid();
    stateModule.rememberCurrentDocumentNavigation('/repo/b.ts', '/repo/c.ts', 'session-1');
    flushSolid();
    expect(stateModule.getCurrentDocumentEnabled('session-1')).toBe(false);

    stateModule.clearCurrentDocumentStateForSession('session-1');
    flushSolid();
    expect(stateModule.getCurrentDocumentEnabled('session-1')).toBe(false);

    stateModule.syncCurrentDocumentForWorkspace('/other');
    flushSolid();
    expect(stateModule.getCurrentDocumentEnabled('session-1')).toBe(true);

    stateModule.syncCurrentDocumentForWorkspace('/repo');
    flushSolid();
    expect(stateModule.getCurrentDocumentEnabled()).toBe(false);

    vi.resetModules();
    flushSolid();
    stateModule = await loadState();
    expect(stateModule.getCurrentDocumentEnabled()).toBe(false);

    stateModule.toggleCurrentDocumentEnabled();
    flushSolid();
    vi.resetModules();
    flushSolid();
    stateModule = await loadState();
    expect(stateModule.getCurrentDocumentEnabled()).toBe(true);
  });

  it('deduplicates context files and manages clipboard image placeholders', async () => {
    window.localStorage.clear();
    flushSolid();
    let stateModule = await loadState();

    stateModule.addContextFile({ path: '/repo/a.ts', relativePath: 'a.ts', type: 'file' });
    flushSolid();
    stateModule.addContextFile({ path: '/repo/a.ts', relativePath: 'a.ts', type: 'file' });
    flushSolid();
    stateModule.addContextFile({
      path: '/repo/a.ts',
      relativePath: 'a.ts',
      type: 'file',
      lineRanges: [{ startLine: 2, endLine: 4 }],
    });
    flushSolid();
    stateModule.addContextFile({
      path: '/repo/a.ts',
      relativePath: 'a.ts',
      type: 'file',
      lineRanges: [{ startLine: 8, endLine: 9 }],
    });
    flushSolid();
    stateModule.addContextFile({ path: '/repo/b.ts', relativePath: 'b.ts', type: 'file' });
    flushSolid();
    expect(stateModule.state.droppedFiles.map((file) => file.relativePath)).toEqual([
      'a.ts',
      'b.ts',
    ]);
    expect(stateModule.state.droppedFiles[0]?.lineRanges).toBeUndefined();

    stateModule.clearContextFiles();
    flushSolid();
    stateModule.addContextFile({
      path: '/repo/a.ts',
      relativePath: 'a.ts',
      type: 'file',
      lineRanges: [{ startLine: 2, endLine: 4 }],
    });
    flushSolid();
    stateModule.addContextFile({
      path: '/repo/a.ts',
      relativePath: 'a.ts',
      type: 'file',
      lineRanges: [{ startLine: 8, endLine: 9 }],
    });
    flushSolid();
    expect(stateModule.state.droppedFiles).toEqual([
      expect.objectContaining({
        path: '/repo/a.ts',
        relativePath: 'a.ts',
        type: 'file',
        attachmentSequence: expect.any(Number),
        lineRanges: [
          { startLine: 2, endLine: 4 },
          { startLine: 8, endLine: 9 },
        ],
      }),
    ]);

    stateModule.removeContextFile('/repo/a.ts');
    flushSolid();
    expect(stateModule.state.droppedFiles).toEqual([]);

    stateModule.addContextFile({ path: '/repo/b.ts', relativePath: 'b.ts', type: 'file' });
    flushSolid();
    expect(stateModule.state.droppedFiles.map((file) => file.relativePath)).toEqual(['b.ts']);

    stateModule.clearContextFiles();
    flushSolid();
    stateModule.addContextFiles([
      { path: 'C:\\Repo\\File.ts', relativePath: 'File.ts', type: 'file' },
      {
        path: 'c:/repo/file.ts',
        relativePath: 'File.ts',
        type: 'file',
        lineRanges: [{ startLine: 2, endLine: 4 }],
      },
    ]);
    flushSolid();
    expect(stateModule.state.droppedFiles).toEqual([
      expect.objectContaining({
        path: 'c:/repo/file.ts',
        lineRanges: undefined,
      }),
    ]);
    stateModule.removeContextFile('C:/REPO/FILE.ts');
    flushSolid();
    expect(stateModule.state.droppedFiles).toEqual([]);

    stateModule.clearContextFiles();
    flushSolid();
    stateModule.addContextFiles([
      { path: '/repo/a.ts', relativePath: 'a.ts', type: 'file' },
      {
        path: '/repo/a.ts',
        relativePath: 'a.ts',
        type: 'file',
        lineRanges: [{ startLine: 2, endLine: 4 }],
      },
    ]);
    flushSolid();
    expect(stateModule.state.droppedFiles).toEqual([
      expect.objectContaining({
        path: '/repo/a.ts',
        relativePath: 'a.ts',
        type: 'file',
        attachmentSequence: expect.any(Number),
      }),
    ]);

    vi.resetModules();
    flushSolid();
    stateModule = await loadState();
    expect(stateModule.state.droppedFiles).toEqual([
      expect.objectContaining({
        path: '/repo/a.ts',
        relativePath: 'a.ts',
        type: 'file',
        attachmentSequence: expect.any(Number),
      }),
    ]);

    stateModule.clearContextFiles();
    flushSolid();
    expect(stateModule.state.droppedFiles).toEqual([]);
    expect(window.localStorage.getItem('varro.inputDraftFiles')).toBeNull();

    stateModule.setInputText('See [img-2.png] later');
    flushSolid();
    for (let i = 1; i <= stateModule.MAX_CLIPBOARD_IMAGES + 1; i++) {
      stateModule.addClipboardImage({
        id: `img-${i}`,
        url: `blob:${i}`,
        mime: 'image/png',
        filename: `img-${i}.png`,
        size: 10,
      });
      flushSolid();
    }
    stateModule.addClipboardImage({
      id: 'too-big',
      url: 'blob:big',
      mime: 'image/png',
      filename: 'too-big.png',
      size: 6 * 1024 * 1024,
    });
    flushSolid();

    expect(stateModule.state.clipboardImages.map((image) => image.id)).toEqual(
      Array.from({ length: stateModule.MAX_CLIPBOARD_IMAGES }, (_, index) => `img-${index + 2}`)
    );

    stateModule.removeClipboardImage('img-2');
    flushSolid();
    expect(stateModule.inputText()).toBe('See _____ later');

    stateModule.setInputText('   ');
    flushSolid();
    stateModule.setNextPastedImageIndex(4);
    flushSolid();
    stateModule.clearClipboardImages();
    flushSolid();

    expect(stateModule.state.clipboardImages).toEqual([]);
    expect(stateModule.nextPastedImageIndex()).toBe(1);
  });

  it('caps clipboard images when a draft is restored over the limit', async () => {
    const stateModule = await loadState();

    const restored = Array.from({ length: stateModule.MAX_CLIPBOARD_IMAGES + 3 }, (_, index) => ({
      id: `restored-${index + 1}`,
      url: `blob:restored-${index + 1}`,
      mime: 'image/png',
      filename: `restored-${index + 1}.png`,
      size: 10,
    }));

    const dropped = stateModule.replaceClipboardImages(restored);
    flushSolid();

    expect(dropped.map((image) => image.id)).toEqual(['restored-1', 'restored-2', 'restored-3']);
    expect(stateModule.state.clipboardImages).toHaveLength(stateModule.MAX_CLIPBOARD_IMAGES);
    // Keeps the most recent entries rather than truncating to the oldest.
    expect(stateModule.state.clipboardImages.at(-1)?.id).toBe(
      `restored-${stateModule.MAX_CLIPBOARD_IMAGES + 3}`
    );

    // Markers for the images the cap discarded are blanked, not left dangling.
    const restoredText = restored.map((image) => `[${image.filename}]`).join(' ');
    const reconciled = stateModule.stripClipboardImagePlaceholders(
      restoredText,
      restored.slice(0, 3)
    );
    expect(reconciled).not.toContain('[restored-1.png]');
    expect(reconciled).not.toContain('[restored-3.png]');
    expect(reconciled).toContain('[restored-4.png]');

    // A restored-at-cap list still accepts a new image by evicting the oldest.
    const added = stateModule.addClipboardImage({
      id: 'fresh',
      url: 'blob:fresh',
      mime: 'image/png',
      filename: 'fresh.png',
      size: 10,
    });
    flushSolid();

    expect(added).toBe(true);
    expect(stateModule.state.clipboardImages).toHaveLength(stateModule.MAX_CLIPBOARD_IMAGES);
    expect(stateModule.state.clipboardImages.at(-1)?.id).toBe('fresh');

    stateModule.clearClipboardImages();
    flushSolid();
  });

  it('tracks global and per-session selected models independently', async () => {
    const stateModule = await loadState();

    stateModule.setSelectedModel({ providerID: 'openai', modelID: 'gpt-5' });
    flushSolid();
    stateModule.setSelectedModel(
      { providerID: 'openai', modelID: 'gpt-4o' },
      { sessionId: 'session-1', persistGlobal: false }
    );
    flushSolid();

    expect(stateModule.state.selectedModel).toEqual({ providerID: 'openai', modelID: 'gpt-4o' });
    expect(stateModule.getSelectedModelForSession('session-1')).toEqual({
      providerID: 'openai',
      modelID: 'gpt-4o',
    });
    expect(stateModule.getPersistedSelectedModel()).toEqual({
      providerID: 'openai',
      modelID: 'gpt-5',
    });
    expect(stateModule.getModelPreferencesSnapshot().lastSelectedModel).toEqual({
      providerID: 'openai',
      modelID: 'gpt-5',
    });

    stateModule.clearSelectedModelForSession('session-1');
    flushSolid();
    expect(stateModule.getSelectedModelForSession('session-1')).toBeNull();
  });

  it('persists selected models independently per project', async () => {
    window.localStorage.clear();
    flushSolid();
    const stateModule = await loadState();
    const repoAModel = { providerID: 'openai', modelID: 'repo-a-model' };
    const repoBModel = { providerID: 'anthropic', modelID: 'repo-b-model' };

    stateModule.setState(storePath('editorContext', 'workspacePath', '/repo-a'));
    flushSolid();
    stateModule.setSelectedModel({ ...repoAModel });
    flushSolid();
    stateModule.setState(storePath('editorContext', 'workspacePath', '/repo-b'));
    flushSolid();

    expect(stateModule.getPersistedSelectedModel()).toBeNull();

    stateModule.setSelectedModel({ ...repoBModel });
    flushSolid();
    stateModule.setState(storePath('editorContext', 'workspacePath', '/repo-a'));
    flushSolid();

    expect(stateModule.getPersistedSelectedModel()).toEqual(repoAModel);
    expect(JSON.parse(window.localStorage.getItem('varro.selectedModel:/repo-a')!)).toEqual(
      repoAModel
    );
    expect(JSON.parse(window.localStorage.getItem('varro.selectedModel:/repo-b')!)).toEqual(
      repoBModel
    );
    expect(window.localStorage.getItem('varro.selectedModel')).toBeNull();
    expect(stateModule.getModelPreferencesSnapshot().lastSelectedModel).toEqual(repoBModel);
  });

  it('syncs the last choice from another view without changing the active composer', async () => {
    const stateModule = await loadState();
    const selected = { providerID: 'openai', modelID: 'current' };
    const lastSelectedModel = { providerID: 'openai', modelID: 'other-view', variant: 'high' };
    stateModule.setSelectedModel(selected);
    flushSolid();
    stateModule.applyModelPreferencesSnapshot({
      ...stateModule.getModelPreferencesSnapshot(),
      lastSelectedModel,
    });
    flushSolid();
    expect(stateModule.state.selectedModel).toEqual(selected);
    expect(stateModule.state.lastSelectedModel).toEqual(lastSelectedModel);
  });

  it('does not promote a temporary session model or reasoning to global defaults', async () => {
    const stateModule = await loadState();
    const defaultModel = {
      providerID: 'openai',
      modelID: 'gpt-5',
      variant: 'medium',
    };
    const sessionModel = {
      providerID: 'openai',
      modelID: 'gpt-4o',
      variant: 'high',
    };

    stateModule.setSelectedModel({ ...defaultModel });
    flushSolid();
    stateModule.setSelectedModel(
      { ...sessionModel },
      {
        sessionId: 'session-1',
        persistGlobal: false,
      }
    );
    flushSolid();

    expect(stateModule.state.selectedModel).toEqual(sessionModel);
    expect(stateModule.getSelectedModelForSession('session-1')).toEqual(sessionModel);
    expect(stateModule.getPersistedSelectedModel()).toEqual(defaultModel);
    expect(stateModule.getStoredVariantForModel('openai', 'gpt-5')).toBe('medium');
    expect(stateModule.getStoredVariantForModel('openai', 'gpt-4o')).toBeUndefined();
  });

  it('switches between global defaults and active-session routing with the session picker', async () => {
    const stateModule = await loadState();
    const defaultModel = {
      providerID: 'openai',
      modelID: 'gpt-5',
      variant: 'medium',
    };
    const sessionModel = {
      providerID: 'openai',
      modelID: 'gpt-4o',
      variant: 'high',
    };

    stateModule.setSelectedModel({ ...defaultModel });
    flushSolid();
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setSelectedModel(
      { ...sessionModel },
      {
        sessionId: 'session-1',
        persistGlobal: false,
      }
    );
    flushSolid();

    stateModule.setPersistentShowSessionPicker(true);
    flushSolid();
    expect(stateModule.state.selectedModel).toEqual(defaultModel);
    expect(stateModule.getSelectedModelForSession('session-1')).toEqual(sessionModel);

    stateModule.setPersistentShowSessionPicker(false);
    flushSolid();
    expect(stateModule.state.selectedModel).toEqual(sessionModel);
    expect(stateModule.getPersistedSelectedModel()).toEqual(defaultModel);
    expect(stateModule.getStoredVariantForModel('openai', 'gpt-4o')).toBeUndefined();
  });

  it('normalizes persisted routing state while preserving valid entries', async () => {
    window.localStorage.setItem('varro.hiddenProviders', JSON.stringify(['openai', 42, '', null]));
    flushSolid();
    window.localStorage.setItem('varro.hiddenModels', JSON.stringify(['openai:gpt-4o', false, '']));
    flushSolid();
    window.localStorage.setItem('varro.pinnedModels', JSON.stringify(['openai:gpt-5', false, '']));
    flushSolid();
    window.localStorage.setItem('varro.selectedAgent', JSON.stringify({ name: 'build' }));
    flushSolid();
    window.localStorage.setItem(
      'varro.selectedModel',
      JSON.stringify({ providerID: 'openai', modelID: 'gpt-5', variant: 42 })
    );
    flushSolid();
    window.localStorage.setItem(
      'varro.sessionSelectedAgents',
      JSON.stringify({ 'session-1': 'build', 'session-2': 42, '': 'plan' })
    );
    flushSolid();
    window.localStorage.setItem(
      'varro.sessionSelectedModels',
      JSON.stringify({
        'session-1': { providerID: 'openai', modelID: 'gpt-4o', variant: 'high' },
        'session-2': { providerID: 'openai' },
      })
    );
    flushSolid();
    window.localStorage.setItem(
      'varro.modelVariantSelections',
      JSON.stringify({ 'openai:gpt-5': 'medium', 'openai:gpt-5.5': null, invalid: false })
    );
    flushSolid();
    window.localStorage.setItem(
      'varro.sessionSelectedMcps',
      JSON.stringify({ 'session-1': ['docs', 42, '', 'browser-bridge'], 'session-2': 'docs' })
    );
    flushSolid();
    window.localStorage.setItem(
      'varro.sessionPermissionModes',
      JSON.stringify({ 'session-1': 'full', 'session-2': 'invalid' })
    );
    flushSolid();
    window.localStorage.setItem('varro.lastActiveSessionId', JSON.stringify(42));
    flushSolid();

    const stateModule = await loadState();

    expect(stateModule.state.hiddenProviders).toEqual(['openai']);
    expect(stateModule.state.hiddenModels).toEqual(['openai:gpt-4o']);
    expect(stateModule.state.pinnedModels).toEqual(['openai:gpt-5']);
    expect(stateModule.isProviderVisible('openai')).toBe(false);
    expect(stateModule.state.selectedAgent).toBeNull();
    expect(stateModule.state.selectedModel).toEqual({ providerID: 'openai', modelID: 'gpt-5' });
    expect(stateModule.state.sessionSelectedAgents).toEqual({ 'session-1': 'build' });
    expect(stateModule.state.sessionSelectedModels).toEqual({
      'session-1': { providerID: 'openai', modelID: 'gpt-4o', variant: 'high' },
    });
    expect(stateModule.state.modelVariantSelections).toEqual({
      'openai:gpt-5': 'medium',
      'openai:gpt-5.5': null,
    });
    expect(stateModule.state.sessionSelectedMcps).toEqual({
      'session-1': ['docs', 'browser-bridge'],
    });
    expect(stateModule.state.sessionPermissionModes).toEqual({});
    expect(stateModule.getPersistedSelectedAgent()).toBeNull();
    expect(stateModule.getPersistedSelectedModel()).toEqual({
      providerID: 'openai',
      modelID: 'gpt-5',
    });
    expect(stateModule.getPersistedActiveSessionId()).toBeNull();
  });

  it('rejects malformed routing values from VS Code webview state', async () => {
    const persisted = {
      'varro.hiddenProviders': { openai: true },
      'varro.hiddenModels': ['openai:gpt-4o', null],
      'varro.pinnedModels': ['openai:gpt-5', null],
      'varro.selectedAgent': ['build'],
      'varro.selectedModel': 'openai/gpt-5',
      'varro.sessionSelectedAgents': ['build'],
      'varro.sessionSelectedModels': null,
      'varro.modelVariantSelections': 42,
      'varro.sessionSelectedMcps': { 'session-1': null },
    };
    // SAFETY: The fixture provides the unknown fields read by this statement.
    (window as { __vscodeWebviewState?: unknown }).__vscodeWebviewState = {
      getState: () => persisted,
      setState: vi.fn(),
    };

    try {
      const stateModule = await loadState();

      expect(stateModule.state.hiddenProviders).toEqual([]);
      expect(stateModule.state.hiddenModels).toEqual(['openai:gpt-4o']);
      expect(stateModule.state.pinnedModels).toEqual(['openai:gpt-5']);
      expect(stateModule.state.selectedAgent).toBeNull();
      expect(stateModule.state.selectedModel).toBeNull();
      expect(stateModule.state.sessionSelectedAgents).toEqual({});
      expect(stateModule.state.sessionSelectedModels).toEqual({});
      expect(stateModule.state.modelVariantSelections).toEqual({});
      expect(stateModule.state.sessionSelectedMcps).toEqual({});
      expect(stateModule.isModelVisible('openai', 'gpt-4o')).toBe(false);
    } finally {
      // SAFETY: The fixture provides the unknown fields read by this statement.
      delete (window as { __vscodeWebviewState?: unknown }).__vscodeWebviewState;
    }
  });

  it('remembers reasoning variants independently per model', async () => {
    const stateModule = await loadState();

    stateModule.setSelectedModel({ providerID: 'openai', modelID: 'gpt-5.4', variant: 'medium' });
    flushSolid();
    stateModule.setSelectedModel({ providerID: 'openai', modelID: 'gpt-5.5', variant: 'low' });
    flushSolid();

    expect(stateModule.getStoredVariantForModel('openai', 'gpt-5.4')).toBe('medium');
    expect(stateModule.getStoredVariantForModel('openai', 'gpt-5.5')).toBe('low');
  });

  it('applies a host model snapshot to the active session composer', async () => {
    const stateModule = await loadState();
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setSelectedModel(
      { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'medium' },
      { sessionId: 'session-1', persistGlobal: false }
    );
    flushSolid();

    stateModule.applySessionSelectedModelsSnapshot({
      'session-1': { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'xhigh' },
    });
    flushSolid();

    expect(stateModule.state.selectedModel).toEqual({
      providerID: 'openai',
      modelID: 'gpt-5.6-sol',
      variant: 'xhigh',
    });
    expect(stateModule.getSelectedModelForSession('session-1')).toEqual({
      providerID: 'openai',
      modelID: 'gpt-5.6-sol',
      variant: 'xhigh',
    });
  });

  it('tells a saved model choice from the model applied while opening a chat', async () => {
    const stateModule = await loadState();
    const chosen = { providerID: 'openai', modelID: 'chosen' };
    const lastRun = { providerID: 'openai', modelID: 'last-run' };
    stateModule.setSelectedModel(lastRun, { sessionId: 'session-1', persistGlobal: false });
    flushSolid();
    expect(stateModule.getSavedModelForSession('session-1')).toBeNull();
    stateModule.setSelectedModel(chosen, { sessionId: 'session-1', selectionId: 'pick' });
    stateModule.setSelectedModel(lastRun, { sessionId: 'session-1', persistGlobal: false });
    flushSolid();
    expect(stateModule.getSavedModelForSession('session-1')).toEqual(chosen);
    stateModule.applySessionSelectedModelsSnapshot(
      { 'session-1': lastRun, 'session-2': chosen },
      { sessionId: 'session-1', selectionId: 'pick' }
    );
    flushSolid();
    expect(stateModule.getSavedModelForSession('session-1')).toEqual(lastRun);
    expect(stateModule.getSavedModelForSession('session-2')).toEqual(chosen);
    stateModule.clearSelectedModelForSession('session-1');
    expect(stateModule.getSavedModelForSession('session-1')).toBeNull();
  });

  it('opens a chat with its saved agent instead of the agent that last ran', async () => {
    const stateModule = await loadState();
    const setChosenAgent = (agent: string | null) =>
      stateModule.setState(
        storePath('sessions', [
          {
            id: 'session-1',
            projectID: 'project-1',
            directory: '/workspace',
            title: 'Session 1',
            version: '1',
            time: { created: 1, updated: 1 },
            agent: 'build',
            metadata: agent ? { varro: { agent } } : undefined,
          },
        ])
      );
    setChosenAgent('plan');
    stateModule.applySessionSelectedAgentUpdate('session-1', 'plan');
    flushSolid();
    stateModule.hydrateSessionSelectedAgents({ 'session-1': 'build' });
    flushSolid();
    expect(stateModule.getSelectedAgentForSession('session-1')).toBe('build');
    expect(stateModule.getOpeningAgentForSession('session-1')).toBe('plan');

    stateModule.applySessionSelectedAgentUpdate('session-1', 'ask', 'another-webview');
    flushSolid();
    expect(stateModule.getOpeningAgentForSession('session-1')).toBe('ask');

    // Without a choice stored on the session, loading keeps the agent that last ran.
    stateModule.hydrateSessionSelectedAgents({ 'session-1': 'build' });
    setChosenAgent(null);
    flushSolid();
    expect(stateModule.getOpeningAgentForSession('session-1')).toBe('build');

    setChosenAgent('ask');
    stateModule.clearSelectedAgentForSession('session-1');
    flushSolid();
    expect(stateModule.getOpeningAgentForSession('session-1')).toBeNull();
  });

  it('keeps local model choices until the latest selection is acknowledged', async () => {
    const stateModule = await loadState();
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    const model = { providerID: 'openai', modelID: 'gpt-6.1-sol', variant: 'high' };
    const older = { ...model, variant: 'medium' };
    stateModule.setSelectedModel(model, { sessionId: 'session-1', selectionId: 'first' });
    flushSolid();
    stateModule.setSelectedModel(older, { sessionId: 'session-1', selectionId: 'second' });
    flushSolid();
    stateModule.setSelectedModel(model, { sessionId: 'session-1', selectionId: 'latest' });
    flushSolid();
    stateModule.applySessionSelectedModelsSnapshot({ 'session-1': older, 'session-2': older });
    flushSolid();
    expect(stateModule.state.selectedModel).toEqual(model);
    expect(stateModule.getSelectedModelForSession('session-2')).toEqual(older);
    stateModule.applySessionSelectedModelsSnapshot(
      { 'session-1': older },
      { sessionId: 'session-1', selectionId: 'first' }
    );
    flushSolid();
    expect(stateModule.state.selectedModel).toEqual(model);
    stateModule.applySessionSelectedModelsSnapshot(
      { 'session-1': model },
      { sessionId: 'session-1', selectionId: 'latest' }
    );
    flushSolid();
    stateModule.applySessionSelectedModelsSnapshot({ 'session-1': older });
    flushSolid();
    expect(stateModule.state.selectedModel).toEqual(older);
  });

  it('preserves acknowledged composer selections through active-turn snapshots and hydration', async () => {
    const stateModule = await loadState();
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(storePath('sessionStatus', 'session-1', { type: 'busy' }));
    flushSolid();
    const selected = { providerID: 'openai', modelID: 'gpt-6.1-sol', variant: 'xhigh' };
    const running = { ...selected, variant: 'high' };
    stateModule.setSelectedModel({ ...selected }, { sessionId: 'session-1', selectionId: 'local' });
    flushSolid();
    stateModule.applySessionSelectedModelsSnapshot(
      { 'session-1': selected },
      { sessionId: 'session-1', selectionId: 'local' }
    );
    flushSolid();
    stateModule.applySessionSelectedModelsSnapshot({ 'session-1': running });
    flushSolid();
    expect(stateModule.state.selectedModel).toEqual(selected);
    expect(stateModule.getSelectedModelForSession('session-1')).toEqual(selected);
    stateModule.setSelectedModel(running, { sessionId: 'session-1', persistGlobal: false });
    flushSolid();
    expect(stateModule.state.selectedModel).toEqual(selected);
    stateModule.setSelectedModel(running, { persistGlobal: false });
    flushSolid();
    expect(stateModule.state.selectedModel).toEqual(selected);
    stateModule.setState(storePath('sessionStatus', 'session-1', { type: 'idle' }));
    flushSolid();
    stateModule.applySessionSelectedModelsSnapshot({ 'session-1': running });
    flushSolid();
    expect(stateModule.state.selectedModel).toEqual(running);
  });

  it('does not apply a session model snapshot to the new-chat composer', async () => {
    const stateModule = await loadState();
    const draftModel = { providerID: 'openai', modelID: 'gpt-5.6-sol' };
    stateModule.setSelectedModel(draftModel);
    flushSolid();
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setShowSessionPicker(true);
    flushSolid();

    stateModule.applySessionSelectedModelsSnapshot({
      'session-1': { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'xhigh' },
    });
    flushSolid();

    expect(stateModule.state.selectedModel).toEqual(draftModel);
    expect(stateModule.getSelectedModelForSession('session-1')).toEqual({
      providerID: 'openai',
      modelID: 'gpt-5.6-sol',
      variant: 'xhigh',
    });
  });

  it('protects the sent model across routing and releases it after the turn settles', async () => {
    const stateModule = await loadState();
    const selected = { providerID: 'openai', modelID: 'gpt-6.1-sol', variant: 'high' };
    const previous = { providerID: 'openai', modelID: 'gpt-6-luna-fast' };
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(storePath('sessionStatus', 'session-1', { type: 'busy' }));
    flushSolid();
    stateModule.setSelectedModel(
      { ...selected },
      {
        sessionId: 'session-1',
        persistGlobal: false,
        protectDuringTurn: true,
      }
    );
    flushSolid();
    stateModule.applySessionSelectedModelsSnapshot({ 'session-1': { ...previous } });
    flushSolid();
    stateModule.setSelectedModel({ ...previous }, { persistGlobal: false });
    flushSolid();
    expect(stateModule.state.selectedModel).toEqual(selected);

    stateModule.setState(storePath('activeSessionId', 'session-2'));
    flushSolid();
    stateModule.applySessionSelectedModelsSnapshot({ 'session-1': { ...previous } });
    flushSolid();
    expect(stateModule.getSelectedModelForSession('session-1')).toEqual(selected);

    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(storePath('sessionStatus', 'session-1', { type: 'idle' }));
    flushSolid();
    stateModule.applySessionSelectedModelsSnapshot({ 'session-1': { ...previous } });
    flushSolid();
    expect(stateModule.getSelectedModelForSession('session-1')).toEqual(previous);
    expect(stateModule.state.selectedModel).toEqual(previous);
  });

  it('does not replace a newer busy composer choice when protecting a queued send model', async () => {
    const stateModule = await loadState();
    const queued = { providerID: 'openai', modelID: 'gpt-6-luna-fast' };
    const next = { providerID: 'openai', modelID: 'gpt-6.1-sol', variant: 'high' };
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(storePath('sessionStatus', 'session-1', { type: 'busy' }));
    flushSolid();
    stateModule.setSelectedModel({ ...next }, { sessionId: 'session-1', selectionId: 'next' });
    flushSolid();
    stateModule.applySessionSelectedModelsSnapshot(
      { 'session-1': { ...next } },
      { sessionId: 'session-1', selectionId: 'next' }
    );
    flushSolid();
    stateModule.setSelectedModel(
      { ...queued },
      {
        sessionId: 'session-1',
        persistGlobal: false,
        protectDuringTurn: true,
      }
    );
    flushSolid();
    stateModule.applySessionSelectedModelsSnapshot({ 'session-1': { ...queued } });
    flushSolid();
    expect(stateModule.state.selectedModel).toEqual(next);
    expect(stateModule.getSelectedModelForSession('session-1')).toEqual(next);
  });

  it('remembers an explicit default reasoning selection', async () => {
    const stateModule = await loadState();

    stateModule.setSelectedModel(
      { providerID: 'openai', modelID: 'gpt-5', variant: 'max' },
      { sessionId: 'session-1' }
    );
    flushSolid();
    stateModule.setSelectedModel(
      { providerID: 'openai', modelID: 'gpt-5' },
      { sessionId: 'session-1', rememberVariant: null }
    );
    flushSolid();

    expect(stateModule.state.selectedModel).toEqual({ providerID: 'openai', modelID: 'gpt-5' });
    expect(stateModule.getSelectedModelForSession('session-1')).toEqual({
      providerID: 'openai',
      modelID: 'gpt-5',
    });
    expect(stateModule.getStoredVariantForModel('openai', 'gpt-5')).toBeNull();
    expect(JSON.parse(window.localStorage.getItem('varro.modelVariantSelections')!)).toEqual({
      'openai:gpt-5': null,
    });
    expect(JSON.parse(window.localStorage.getItem('varro.sessionSelectedModels')!)).toEqual({
      'session-1': { providerID: 'openai', modelID: 'gpt-5' },
    });
  });

  it('tracks global and per-session selected agents independently', async () => {
    const stateModule = await loadState();
    const sent: unknown[] = [];
    const bridgeWindow = getTestBridgeWindow();
    bridgeWindow.__sendToExtension = (message) => sent.push(message);

    stateModule.setSelectedAgent('build');
    flushSolid();
    stateModule.setSelectedAgent('plan', { sessionId: 'session-1', persistGlobal: false });
    flushSolid();

    expect(stateModule.state.selectedAgent).toBe('plan');
    expect(stateModule.getSelectedAgentForSession('session-1')).toBe('plan');
    expect(stateModule.getPersistedSelectedAgent()).toBe('build');
    expect(sent).toContainEqual({
      type: 'session-plan-state/update',
      payload: { sessionId: 'session-1', agent: 'plan', selectionId: expect.any(String) },
    });

    sent.length = 0;
    stateModule.setSelectedAgent('plan', { sessionId: 'session-1', publishHost: false });
    flushSolid();
    expect(sent).toEqual([]);
    stateModule.setSelectedAgent('plan', { sessionId: 'session-1' });
    flushSolid();
    expect(sent).toEqual([
      {
        type: 'session-plan-state/update',
        payload: { sessionId: 'session-1', agent: 'plan', selectionId: expect.any(String) },
      },
    ]);

    stateModule.clearSelectedAgentForSession('session-1');
    flushSolid();
    expect(stateModule.getSelectedAgentForSession('session-1')).toBeNull();
    delete bridgeWindow.__sendToExtension;
  });

  it('updates session agent metadata without changing the visible selection', async () => {
    const stateModule = await loadState();

    stateModule.setSelectedAgent('build');
    flushSolid();
    stateModule.setSelectedAgent('explore', {
      sessionId: 'child-session',
      persistGlobal: false,
      updateSelection: false,
    });
    flushSolid();

    expect(stateModule.state.selectedAgent).toBe('build');
    expect(stateModule.getSelectedAgentForSession('child-session')).toBe('explore');
    expect(stateModule.getPersistedSelectedAgent()).toBe('build');
  });

  it('skips no-op local writes while publishing an explicit agent selection', async () => {
    const stateModule = await loadState();
    const sent: unknown[] = [];
    const bridgeWindow = getTestBridgeWindow();
    bridgeWindow.__sendToExtension = (message) => sent.push(message);
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const model = { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'high' };

    stateModule.setSelectedAgent('build', { sessionId: 'session-1', persistGlobal: false });
    flushSolid();
    stateModule.setSelectedModel(model, { sessionId: 'session-1', persistGlobal: false });
    flushSolid();
    stateModule.setSelectedMcpsForSession('session-1', ['browser-bridge', 'docs']);
    flushSolid();
    setItem.mockClear();
    sent.length = 0;

    stateModule.setSelectedAgent('build', { sessionId: 'session-1', persistGlobal: false });
    flushSolid();
    stateModule.setSelectedModel({ ...model }, { sessionId: 'session-1', persistGlobal: false });
    flushSolid();
    stateModule.setSelectedMcpsForSession('session-1', ['docs', 'browser-bridge', 'docs']);
    flushSolid();
    stateModule.applySessionSelectedModelsSnapshot({ 'session-1': { ...model } });
    flushSolid();

    expect(setItem).not.toHaveBeenCalled();
    expect(sent).toEqual([
      {
        type: 'session-plan-state/update',
        payload: { sessionId: 'session-1', agent: 'build', selectionId: expect.any(String) },
      },
    ]);
    delete bridgeWindow.__sendToExtension;
  });

  it('hydrates a session agent catalog with one persisted full-map write', async () => {
    window.localStorage.removeItem('varro.sessionSelectedAgents');
    flushSolid();
    const stateModule = await loadState();
    const setItem = vi.spyOn(Storage.prototype, 'setItem');

    stateModule.hydrateSessionSelectedAgents({
      'session-1': 'build',
      'session-2': 'plan',
      'session-3': 'build',
    });
    flushSolid();

    expect(
      setItem.mock.calls.filter(([key]) => key === 'varro.sessionSelectedAgents')
    ).toHaveLength(1);
    expect(stateModule.state.sessionSelectedAgents).toEqual({
      'session-1': 'build',
      'session-2': 'plan',
      'session-3': 'build',
    });

    setItem.mockClear();
    stateModule.hydrateSessionSelectedAgents({
      'session-1': 'build',
      'session-2': 'plan',
      'session-3': 'build',
    });
    flushSolid();
    expect(setItem).not.toHaveBeenCalled();
  });

  it('applies host agent updates to the active session selection', async () => {
    const stateModule = await loadState();
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setSelectedAgent('plan');
    flushSolid();

    stateModule.applySessionSelectedAgentUpdate('session-1', 'build');
    flushSolid();

    expect(stateModule.state.selectedAgent).toBe('build');
    expect(stateModule.getSelectedAgentForSession('session-1')).toBe('build');
    expect(JSON.parse(window.localStorage.getItem('varro.sessionSelectedAgents')!)).toEqual({
      'session-1': 'build',
    });
  });

  it('ignores stale agent echoes and snapshots until the latest selection is acknowledged', async () => {
    const stateModule = await loadState();
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    const sent: unknown[] = [];
    const bridgeWindow = getTestBridgeWindow();
    bridgeWindow.__sendToExtension = (message) => sent.push(message);
    try {
      for (const agent of ['ask', 'build', 'ask', 'build']) {
        stateModule.setSelectedAgent(agent, { sessionId: 'session-1' });
        flushSolid();
      }
      const selections = sent.flatMap((message) => {
        const parsed = parseExtensionMessage(message);
        return parsed?.type === 'session-plan-state/update' && parsed.payload.selectionId
          ? [parsed.payload.selectionId]
          : [];
      });
      for (const [index, selectionId] of selections.slice(0, -1).entries()) {
        stateModule.applySessionSelectedAgentUpdate(
          'session-1',
          index % 2 === 0 ? 'ask' : 'build',
          selectionId
        );
        flushSolid();
        expect(stateModule.state.selectedAgent).toBe('build');
      }
      stateModule.hydrateSessionSelectedAgents({ 'session-1': 'ask' });
      flushSolid();
      stateModule.applySessionSelectedAgentUpdate('session-1', 'ask');
      flushSolid();
      expect(stateModule.getSelectedAgentForSession('session-1')).toBe('build');
      const latest = selections.at(-1)!;
      stateModule.applySessionSelectedAgentUpdate('session-1', 'build', latest);
      flushSolid();

      // Once settled, changes from another webview must still synchronize.
      stateModule.applySessionSelectedAgentUpdate('session-1', 'ask', 'another-webview');
      flushSolid();
      expect(stateModule.state.selectedAgent).toBe('ask');
    } finally {
      delete bridgeWindow.__sendToExtension;
    }
  });

  it('keeps a pending agent choice when session loading applies older metadata', async () => {
    const stateModule = await loadState();
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setSelectedAgent('build', { sessionId: 'session-1' });
    flushSolid();

    stateModule.setSelectedAgent('ask', {
      sessionId: 'session-1',
      persistGlobal: false,
      publishHost: false,
    });
    flushSolid();

    expect(stateModule.state.selectedAgent).toBe('build');
    expect(stateModule.getSelectedAgentForSession('session-1')).toBe('build');
  });

  it('preserves an acknowledged composer agent through active-turn metadata updates', async () => {
    const stateModule = await loadState();
    const { syncSessionAgent } = await import('../hooks/session/session-event-utils');
    flushSolid();
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(storePath('sessionStatus', 'session-1', { type: 'busy' }));
    flushSolid();
    const sent: unknown[] = [];
    const bridgeWindow = getTestBridgeWindow();
    bridgeWindow.__sendToExtension = (message) => sent.push(message);
    try {
      stateModule.setSelectedAgent('build', { sessionId: 'session-1' });
      flushSolid();
      const selection = sent
        .map(parseExtensionMessage)
        .find((message) => message?.type === 'session-plan-state/update');
      const selectionId = selection?.payload.selectionId;
      if (!selectionId) throw new Error('Missing selection acknowledgement id');
      stateModule.applySessionSelectedAgentUpdate('session-1', 'build', selectionId);
      flushSolid();

      syncSessionAgent({ id: 'session-1', agent: 'ask' });
      flushSolid();
      stateModule.hydrateSessionSelectedAgents({ 'session-1': 'ask', 'session-2': 'plan' });
      flushSolid();
      stateModule.applySessionSelectedAgentUpdate('session-1', 'ask');
      flushSolid();
      stateModule.setSelectedAgent('ask', {
        sessionId: 'session-1',
        persistGlobal: false,
        publishHost: false,
      });
      flushSolid();
      expect(stateModule.state.selectedAgent).toBe('build');
      expect(stateModule.getSelectedAgentForSession('session-1')).toBe('build');
      expect(stateModule.getSelectedAgentForSession('session-2')).toBe('plan');

      stateModule.applySessionSelectedAgentUpdate('session-1', 'plan', 'another-webview');
      flushSolid();
      expect(stateModule.state.selectedAgent).toBe('plan');
      stateModule.hydrateSessionSelectedAgents({ 'session-1': 'ask' });
      flushSolid();
      expect(stateModule.getSelectedAgentForSession('session-1')).toBe('plan');

      stateModule.setState(storePath('sessionStatus', 'session-1', { type: 'idle' }));
      flushSolid();
      stateModule.applySessionSelectedAgentUpdate('session-1', 'ask');
      flushSolid();
      expect(stateModule.state.selectedAgent).toBe('ask');
    } finally {
      delete bridgeWindow.__sendToExtension;
    }
  });

  it('releases agent synchronization after a failed selection write', async () => {
    const stateModule = await loadState();
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    const sent: unknown[] = [];
    const bridgeWindow = getTestBridgeWindow();
    bridgeWindow.__sendToExtension = (message) => sent.push(message);
    try {
      stateModule.setSelectedAgent('build', { sessionId: 'session-1' });
      flushSolid();
      const selection = sent
        .map(parseExtensionMessage)
        .find((message) => message?.type === 'session-plan-state/update');
      const selectionId = selection?.payload.selectionId;
      if (!selectionId) throw new Error('Missing selection acknowledgement id');
      stateModule.applySessionSelectedAgentUpdate('session-1', undefined, selectionId);
      flushSolid();
      expect(stateModule.state.selectedAgent).toBe('build');
      stateModule.applySessionSelectedAgentUpdate('session-1', 'ask');
      flushSolid();
      expect(stateModule.state.selectedAgent).toBe('ask');
    } finally {
      delete bridgeWindow.__sendToExtension;
    }
  });

  it('keeps the visible agent when a host update targets another session', async () => {
    const stateModule = await loadState();
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setSelectedAgent('plan');
    flushSolid();

    stateModule.applySessionSelectedAgentUpdate('session-2', 'build');
    flushSolid();

    expect(stateModule.state.selectedAgent).toBe('plan');
    expect(stateModule.getSelectedAgentForSession('session-2')).toBe('build');
  });

  it('tracks per-session selected mcps independently', async () => {
    const stateModule = await loadState();

    stateModule.setSelectedMcpsForSession('session-1', ['browser-bridge', 'docs']);
    flushSolid();
    expect(stateModule.getSelectedMcpsForSession('session-1')).toEqual(['browser-bridge', 'docs']);

    stateModule.clearSelectedMcpsForSession('session-1');
    flushSolid();
    expect(stateModule.getSelectedMcpsForSession('session-1')).toBeNull();
  });

  it('updates questions and model visibility state', async () => {
    const stateModule = await loadState();
    const providers = [
      provider('openai', ['gpt-4.1', 'gpt-4o']),
      provider('anthropic', ['claude']),
    ];

    stateModule.setQuestions([{ id: 'q1', sessionID: 'session-1', questions: [] }]);
    flushSolid();
    const question = stateModule.state.questions[0];

    stateModule.setQuestions([{ id: 'q1', sessionID: 'session-1', questions: [] }]);
    flushSolid();

    expect(stateModule.state.questions[0]).toBe(question);

    stateModule.upsertQuestion({
      id: 'q1',
      sessionID: 'session-1',
      questions: [{ question: 'Q', header: 'H', options: [] }],
    });
    flushSolid();
    stateModule.upsertQuestion({ id: 'q2', sessionID: 'session-2', questions: [] });
    flushSolid();
    stateModule.removeQuestion('q2');
    flushSolid();

    expect(stateModule.state.questions).toHaveLength(1);
    expect(stateModule.state.questions[0]?.questions).toHaveLength(1);

    stateModule.setState(storePath('providers', providers));
    flushSolid();
    stateModule.setModelPinned('openai', 'gpt-4.1', true);
    flushSolid();
    expect(stateModule.isModelPinned('openai', 'gpt-4.1')).toBe(true);
    expect(JSON.parse(window.localStorage.getItem('varro.pinnedModels')!)).toEqual([
      'openai:gpt-4.1',
    ]);
    stateModule.setModelPinned('openai', 'gpt-4.1', false);
    flushSolid();
    expect(stateModule.isModelPinned('openai', 'gpt-4.1')).toBe(false);
    stateModule.setSelectedModel({ providerID: 'openai', modelID: 'gpt-4.1' });
    flushSolid();
    stateModule.setProviderVisible('openai', false);
    flushSolid();
    expect(stateModule.state.hiddenProviders).toEqual(['openai']);
    expect(stateModule.state.selectedModel).toBeNull();

    stateModule.setModelVisible('openai', 'gpt-4.1', true);
    flushSolid();
    expect(stateModule.state.hiddenProviders).toEqual(['openai']);
    expect(stateModule.state.hiddenModels).toEqual([]);
    stateModule.setProviderVisible('openai', true);
    flushSolid();

    stateModule.setSelectedModel({ providerID: 'anthropic', modelID: 'claude' });
    flushSolid();
    stateModule.setModelVisible('anthropic', 'claude', false);
    flushSolid();
    expect(stateModule.state.hiddenModels).toContain('anthropic:claude');
    expect(stateModule.state.selectedModel).toBeNull();
    expect(
      stateModule.resolveSelectedModel(
        { providerID: 'anthropic', modelID: 'claude' },
        providers,
        {},
        { allowHidden: true }
      )
    ).toEqual({ providerID: 'anthropic', modelID: 'claude' });
    flushSolid();

    expect(stateModule.getVisibleProviders(providers).map((item) => item.id)).toEqual(['openai']);
    expect(
      stateModule.resolveSelectedModel(
        { providerID: 'openai', modelID: 'gpt-4.1', variant: 'missing' },
        providers,
        {}
      )
    ).toEqual({ providerID: 'openai', modelID: 'gpt-4.1' });
    flushSolid();

    stateModule.resetModelVisibility();
    flushSolid();
    expect(stateModule.isModelVisible('anthropic', 'claude')).toBe(true);
  });

  it('keeps an answered question resolved until a new ask event arrives', async () => {
    const stateModule = await loadState();
    const question = { id: 'answered', sessionID: 'session-1', questions: [] };
    stateModule.resetQuestionResolutionState();
    flushSolid();
    stateModule.upsertQuestion(question);
    flushSolid();

    stateModule.removeResolvedQuestion(question.id);
    flushSolid();

    expect(stateModule.state.questions).toEqual([]);
    expect(stateModule.state.questionResponsePendingSessionIds).toEqual(['session-1']);

    stateModule.setQuestions([question]);
    flushSolid();
    stateModule.setQuestions([]);
    flushSolid();
    stateModule.setQuestions([question]);
    flushSolid();

    expect(stateModule.state.questions).toEqual([]);

    stateModule.upsertQuestion(question);
    flushSolid();

    expect(stateModule.state.questions).toEqual([question]);
    expect(stateModule.state.questionResponsePendingSessionIds).toEqual([]);

    stateModule.removeQuestion(question.id);
    flushSolid();
    stateModule.removeResolvedQuestion(question.id);
    flushSolid();

    expect(stateModule.state.questionResponsePendingSessionIds).toEqual(['session-1']);
    stateModule.resetQuestionResolutionState();
    flushSolid();
  });

  it('treats a question omitted by an authoritative snapshot as resolved', async () => {
    const stateModule = await loadState();
    const question = { id: 'snapshot-resolved', sessionID: 'session-1', questions: [] };
    stateModule.resetQuestionResolutionState();
    flushSolid();
    stateModule.upsertQuestion(question);
    flushSolid();

    stateModule.setQuestions([]);
    flushSolid();

    expect(stateModule.state.questions).toEqual([]);
    expect(stateModule.state.questionResponsePendingSessionIds).toEqual(['session-1']);

    stateModule.setQuestions([question]);
    flushSolid();
    expect(stateModule.state.questions).toEqual([]);
    stateModule.resetQuestionResolutionState();
    flushSolid();
  });

  it('does not reopen a cleared transition for duplicate resolution evidence', async () => {
    const stateModule = await loadState();
    const question = { id: 'duplicate', sessionID: 'session-1', questions: [] };
    stateModule.resetQuestionResolutionState();
    flushSolid();
    stateModule.upsertQuestion(question);
    flushSolid();
    stateModule.removeResolvedQuestion(question.id);
    flushSolid();
    stateModule.clearQuestionResponsePending(question.sessionID);
    flushSolid();

    stateModule.removeResolvedQuestion(question.id);
    flushSolid();

    expect(stateModule.state.questionResponsePendingSessionIds).toEqual([]);
    stateModule.resetQuestionResolutionState();
    flushSolid();
  });

  it('keeps status evidence that arrives while a question response is in flight', async () => {
    const stateModule = await loadState();
    const question = { id: 'in-flight', sessionID: 'session-1', questions: [] };
    stateModule.resetQuestionResolutionState();
    flushSolid();
    stateModule.upsertQuestion(question);
    flushSolid();

    stateModule.beginQuestionResponse(question.id);
    flushSolid();
    expect(stateModule.state.questionResponsePendingSessionIds).toEqual(['session-1']);

    stateModule.clearQuestionResponsePending(question.sessionID);
    flushSolid();
    stateModule.removeResolvedQuestion(question.id);
    flushSolid();

    expect(stateModule.state.questions).toEqual([]);
    expect(stateModule.state.questionResponsePendingSessionIds).toEqual([]);
    stateModule.resetQuestionResolutionState();
    flushSolid();
  });

  it('rolls back the transition when a question response fails', async () => {
    const stateModule = await loadState();
    const question = { id: 'failed-response', sessionID: 'session-1', questions: [] };
    stateModule.resetQuestionResolutionState();
    flushSolid();
    stateModule.upsertQuestion(question);
    flushSolid();

    stateModule.beginQuestionResponse(question.id);
    // A synchronous transport rejection can roll back before publication.
    stateModule.cancelQuestionResponse(question.id);
    flushSolid();

    expect(stateModule.state.questions).toEqual([question]);
    expect(stateModule.state.questionResponsePendingSessionIds).toEqual([]);
    stateModule.resetQuestionResolutionState();
    flushSolid();
  });

  it('ignores late response callbacks after an explicit ask reuses the request ID', async () => {
    const stateModule = await loadState();
    const first = { id: 'reused', sessionID: 'session-1', questions: [] };
    const second = {
      ...first,
      questions: [{ question: 'Again?', header: 'Retry', options: [] }],
    };
    stateModule.resetQuestionResolutionState();
    flushSolid();
    stateModule.upsertQuestion(first);
    flushSolid();
    const firstGeneration = stateModule.beginQuestionResponse(first.id);
    flushSolid();
    stateModule.removeResolvedQuestion(first.id);
    flushSolid();
    stateModule.clearQuestionResponsePending(first.sessionID);
    flushSolid();

    stateModule.upsertQuestion(second);
    flushSolid();
    const secondGeneration = stateModule.beginQuestionResponse(second.id);
    flushSolid();

    expect(stateModule.removeResolvedQuestion(first.id, firstGeneration)).toBe(false);
    flushSolid();
    expect(stateModule.cancelQuestionResponse(first.id, firstGeneration)).toBe(false);
    expect(secondGeneration).not.toBe(firstGeneration);
    expect(stateModule.state.questions).toEqual([second]);
    expect(stateModule.state.questionResponsePendingSessionIds).toEqual(['session-1']);
    stateModule.resetQuestionResolutionState();
    flushSolid();
  });

  it('keeps the response generation stable for a duplicate ask delivery', async () => {
    const stateModule = await loadState();
    const question = { id: 'duplicate-ask', sessionID: 'session-1', questions: [] };
    stateModule.resetQuestionResolutionState();
    flushSolid();
    stateModule.upsertQuestion(question);
    flushSolid();
    const generation = stateModule.beginQuestionResponse(question.id);
    flushSolid();

    stateModule.upsertQuestion(question);
    flushSolid();

    expect(stateModule.beginQuestionResponse(question.id)).toBe(generation);
    flushSolid();
    expect(stateModule.removeResolvedQuestion(question.id, generation)).toBe(true);
    flushSolid();
    expect(stateModule.state.questions).toEqual([]);
    stateModule.resetQuestionResolutionState();
    flushSolid();
  });

  it('lists only explicitly added models from large provider catalogs', async () => {
    const stateModule = await loadState();
    const openRouter = provider(
      'openrouter',
      Array.from({ length: 101 }, (_, index) => `model-${index}`)
    );
    stateModule.setState(storePath('providers', [openRouter]));
    flushSolid();

    expect(stateModule.isLargeModelCatalog(openRouter)).toBe(true);
    expect(stateModule.getVisibleProviders([openRouter])).toEqual([]);

    stateModule.setModelAdded('openrouter', 'model-42', true);
    flushSolid();

    expect(Object.keys(stateModule.getVisibleProviders([openRouter])[0]?.models ?? {})).toEqual([
      'model-42',
    ]);
    expect(JSON.parse(window.localStorage.getItem('varro.addedModels')!)).toEqual([
      'openrouter:model-42',
    ]);

    const refreshed = provider(
      'openrouter',
      Array.from({ length: 102 }, (_, index) => `model-${index}`)
    );
    stateModule.setState(storePath('providers', [refreshed]));
    flushSolid();
    expect(Object.keys(stateModule.getVisibleProviders([refreshed])[0]?.models ?? {})).toEqual([
      'model-42',
    ]);

    stateModule.setModelAdded('openrouter', 'model-42', false);
    flushSolid();
    expect(stateModule.getVisibleProviders([refreshed])).toEqual([]);
  });

  it('replaces a quota failure with an older retained snapshot', async () => {
    const stateModule = await import('./state');
    const failure = {
      providerID: 'zai',
      modelID: 'glm-5.3',
      status: 'error' as const,
      source: 'opencode' as const,
      checkedAt: 2,
      note: 'Catalog unavailable',
    };
    const retained = {
      providerID: 'zai',
      modelID: 'glm-5.3',
      status: 'available' as const,
      source: 'provider' as const,
      checkedAt: 1,
      stale: true,
      windows: [],
    };
    stateModule.setProviderLimit('zai', 'glm-5.3', failure);
    flushSolid();
    stateModule.setProviderLimit('zai', 'glm-5.3', retained);
    flushSolid();
    expect(stateModule.getProviderLimit('zai', 'glm-5.3')).toEqual(retained);
  });

  it('tracks provider limits independently per provider and model', async () => {
    const stateModule = await loadState();

    const gpt4oLimit = {
      providerID: 'openai',
      modelID: 'gpt-4o',
      status: 'available' as const,
      source: 'provider' as const,
      checkedAt: 1,
      windows: [
        {
          id: 'requests',
          label: 'Requests',
          unit: 'requests' as const,
          remaining: 10,
          limit: 100,
          resetAt: null,
        },
      ],
    };
    const gpt41Limit = {
      providerID: 'openai',
      modelID: 'gpt-4.1',
      status: 'available' as const,
      source: 'provider' as const,
      checkedAt: 2,
      windows: [
        {
          id: 'requests',
          label: 'Requests',
          unit: 'requests' as const,
          remaining: 4,
          limit: 20,
          resetAt: null,
        },
      ],
    };

    stateModule.setProviderLimit('openai', 'gpt-4o', gpt4oLimit);
    flushSolid();
    stateModule.setProviderLimit('openai', 'gpt-4.1', gpt41Limit);
    flushSolid();

    expect(stateModule.getProviderLimit('openai', 'gpt-4o')).toEqual(gpt4oLimit);
    expect(stateModule.getProviderLimit('openai', 'gpt-4.1')).toEqual(gpt41Limit);
    expect(stateModule.getProviderLimit('openai', 'missing')).toBeNull();

    stateModule.setProviderLimit('openai', 'gpt-4.1', { ...gpt41Limit, checkedAt: 1 });
    flushSolid();
    expect(stateModule.getProviderLimit('openai', 'gpt-4.1')).toEqual(gpt41Limit);
    const stale = { ...gpt41Limit, note: 'Refresh failed; showing last known limits.' };
    stateModule.setProviderLimit('openai', 'gpt-4.1', stale);
    flushSolid();
    expect(stateModule.getProviderLimit('openai', 'gpt-4.1')).toEqual(stale);
    stateModule.setProviderLimit('openai', 'gpt-4.1', gpt41Limit);
    flushSolid();

    stateModule.setProviderLimit('openai', 'gpt-4o', null);
    flushSolid();
    expect(stateModule.getProviderLimit('openai', 'gpt-4o')).toBeNull();
    expect(stateModule.getProviderLimit('openai', 'gpt-4.1')).toEqual(gpt41Limit);
  });

  it('treats permission and question state as awaiting input', async () => {
    const stateModule = await loadState();

    stateModule.setState(
      storePath('permissions', [
        {
          id: 'perm-1',
          type: 'write',
          sessionID: 'session-1',
          messageID: 'message-1',
          title: 'Write file',
          metadata: {},
          time: { created: 0 },
        },
      ])
    );
    flushSolid();
    expect(stateModule.isSessionAwaitingInput('session-1')).toBe(true);

    stateModule.setState(storePath('permissions', []));
    flushSolid();
    stateModule.setState(
      storePath('questions', [{ id: 'q1', sessionID: 'session-2', questions: [] }])
    );
    flushSolid();
    expect(stateModule.isSessionAwaitingInput('session-2')).toBe(true);

    stateModule.setState(storePath('questions', []));
    flushSolid();
    expect(stateModule.isSessionAwaitingInput('session-3')).toBe(false);
  });

  it('treats root-session prompts as awaiting input on child sessions', async () => {
    const stateModule = await loadState();

    stateModule.setState(
      storePath('sessions', [
        sessionRecord('session-1', '/', { created: 0, updated: 10 }, { title: 'Session 1' }),
        sessionRecord(
          'child-1',
          '/',
          { created: 0, updated: 20 },
          { title: 'Child 1', parentID: 'session-1' }
        ),
      ])
    );
    flushSolid();
    stateModule.setState(
      storePath('permissions', [
        {
          id: 'perm-1',
          type: 'write',
          sessionID: 'session-1',
          messageID: 'message-1',
          title: 'Write file',
          metadata: {},
          time: { created: 0 },
        },
      ])
    );
    flushSolid();

    expect(stateModule.isSessionAwaitingInput('child-1')).toBe(true);
  });

  it('handles incremental message updates and subagent grouping', async () => {
    const stateModule = await loadState();

    stateModule.clearMessages();
    flushSolid();
    const initialVersion = stateModule.messageStructureVersion();
    stateModule.upsertMessageInfo(userMessage('message-1'));
    flushSolid();
    expect(stateModule.messageStructureVersion()).toBe(initialVersion + 1);

    const afterMessageInsert = stateModule.messageStructureVersion();
    stateModule.upsertMessageInfo(userMessage('message-1', 'session-1', 1));
    flushSolid();
    expect(stateModule.messageStructureVersion()).toBe(afterMessageInsert + 1);

    const afterMessageInfoUpdate = stateModule.messageStructureVersion();
    stateModule.upsertMessage({
      info: userMessage('message-1', 'session-1', 1),
      parts: [],
    });
    flushSolid();
    expect(stateModule.messageStructureVersion()).toBe(afterMessageInfoUpdate);

    stateModule.applyMessagePartDelta('message-1', 'part-1', 'Hello', 'session-1');
    flushSolid();
    await nextFrame();
    flushSolid();

    expect(stateModule.state.messages[0]?.parts[0]).toMatchObject({
      id: 'part-1',
      type: 'text',
      text: 'Hello',
    });

    const afterPartInsert = stateModule.messageStructureVersion();

    stateModule.upsertPart({
      id: 'part-1',
      sessionID: 'session-1',
      messageID: 'message-1',
      type: 'text',
      text: 'Hello world',
    });
    flushSolid();

    expect(stateModule.messageStructureVersion()).toBe(afterPartInsert);
    expect(stateModule.state.streamingPartId).toBeNull();
    expect(stateModule.state.streamingText).toBe('');

    stateModule.updateMessagePart({
      id: 'part-1',
      sessionID: 'session-1',
      messageID: 'message-1',
      type: 'text',
      text: 'Updated text',
    });
    flushSolid();
    expect(stateModule.getMessageById('message-1')?.parts[0]).toMatchObject({
      id: 'part-1',
      text: 'Updated text',
    });

    stateModule.applyMessagePartDelta('message-1', 'part-2', 'Bye', 'session-1');
    flushSolid();
    await nextFrame();
    flushSolid();
    const afterSecondPartInsert = stateModule.messageStructureVersion();
    stateModule.removeMessagePart('session-1', 'message-1', 'missing-part');
    flushSolid();
    expect(stateModule.messageStructureVersion()).toBe(afterSecondPartInsert);

    stateModule.removeMessagePart('session-1', 'message-1', 'part-2');
    flushSolid();
    expect(stateModule.messageStructureVersion()).toBe(afterSecondPartInsert + 1);
    expect(stateModule.state.messages[0]?.parts).toHaveLength(1);

    stateModule.setMessagesIncremental([
      { info: assistantMessage('message-1', 'session-1', 10), parts: [] },
      { info: assistantMessage('message-2', 'session-1', 20), parts: [] },
    ]);
    flushSolid();
    stateModule.setMessagesIncremental([
      { info: assistantMessage('message-2', 'session-1', 20), parts: [] },
      { info: assistantMessage('message-3', 'session-1', 30), parts: [] },
    ]);
    flushSolid();

    expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
      'message-2',
      'message-3',
    ]);

    const afterNoOpSync = stateModule.messageStructureVersion();
    const sameEntries = stateModule.state.messages;
    stateModule.setMessagesIncremental(sameEntries);
    flushSolid();
    expect(stateModule.messageStructureVersion()).toBe(afterNoOpSync);

    const children = stateModule.getChildRunsByParentId([
      { info: assistantMessage('child-2', 'session-1', 20, 'subagent', 'parent-1'), parts: [] },
      { info: assistantMessage('normal', 'session-1', 5, 'default', 'parent-1'), parts: [] },
      { info: assistantMessage('child-1', 'session-1', 10, 'subagent', 'parent-1'), parts: [] },
    ]);

    expect(children.get('parent-1')?.map((entry) => entry.info.id)).toEqual(['child-1', 'child-2']);

    stateModule.replaceMessages([
      { info: assistantMessage('child-2', 'session-1', 20, 'subagent', 'parent-1'), parts: [] },
      { info: assistantMessage('child-1', 'session-1', 10, 'subagent', 'parent-1'), parts: [] },
    ]);
    flushSolid();

    const cachedChildren = stateModule.getChildRunsByParentId(stateModule.state.messages);
    expect(stateModule.getChildRunsByParentId(stateModule.state.messages)).toBe(cachedChildren);
    expect(cachedChildren.get('parent-1')?.map((entry) => entry.info.id)).toEqual([
      'child-1',
      'child-2',
    ]);

    stateModule.setMessagesIncremental([
      { info: assistantMessage('child-3', 'session-1', 5, 'subagent', 'parent-1'), parts: [] },
      { info: assistantMessage('child-2', 'session-1', 20, 'subagent', 'parent-1'), parts: [] },
      { info: assistantMessage('child-1', 'session-1', 10, 'subagent', 'parent-1'), parts: [] },
    ]);
    flushSolid();

    const updatedChildren = stateModule.getChildRunsByParentId(stateModule.state.messages);
    expect(updatedChildren).not.toBe(cachedChildren);
    expect(updatedChildren.get('parent-1')?.map((entry) => entry.info.id)).toEqual([
      'child-3',
      'child-1',
      'child-2',
    ]);
  });

  it('reconciles optimistic user messages when the server user message arrives', async () => {
    const stateModule = await loadState();
    const optimisticParts: Part[] = [
      {
        id: 'message-1-part-0',
        sessionID: 'session-1',
        messageID: 'message-1',
        type: 'text',
        text: 'Test message',
        synthetic: true,
      },
      {
        id: 'message-1-part-1',
        sessionID: 'session-1',
        messageID: 'message-1',
        type: 'text',
        text: '[Working directory: /repo]',
        synthetic: true,
      },
    ];

    stateModule.upsertMessage({
      info: userMessage('message-1'),
      parts: optimisticParts,
    });
    flushSolid();

    stateModule.upsertMessageInfo(userMessage('message-1'));
    flushSolid();

    expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual(['message-1']);
  });

  it('preserves optimistic user image parts when server metadata arrives first', async () => {
    const stateModule = await loadState();
    const optimisticParts: Part[] = [
      {
        id: 'message-1-part-0',
        sessionID: 'session-1',
        messageID: 'message-1',
        type: 'text',
        text: 'Review [image.png]',
        synthetic: true,
      },
      {
        id: 'message-1-part-1',
        sessionID: 'session-1',
        messageID: 'message-1',
        type: 'file',
        mime: 'image/png',
        filename: 'image.png',
        url: 'blob:image-1',
      },
    ];

    stateModule.upsertMessage({
      info: userMessage('message-1'),
      parts: optimisticParts,
    });
    flushSolid();

    stateModule.upsertMessageInfo(userMessage('message-1'));
    flushSolid();

    expect(stateModule.state.messages).toHaveLength(1);
    expect(stateModule.state.messages[0]?.info.id).toBe('message-1');
    expect(stateModule.state.messages[0]?.parts).toEqual([
      {
        id: 'message-1-part-0',
        sessionID: 'session-1',
        messageID: 'message-1',
        type: 'text',
        text: 'Review [image.png]',
        synthetic: true,
      },
      {
        id: 'message-1-optimistic-file-1',
        sessionID: 'session-1',
        messageID: 'message-1',
        type: 'file',
        mime: 'image/png',
        filename: 'image.png',
        url: 'blob:image-1',
      },
    ]);
  });

  it('replaces an optimistic user image part when the server file part arrives', async () => {
    const stateModule = await loadState();
    stateModule.upsertMessage({
      info: userMessage('message-1'),
      parts: [
        {
          id: 'message-1-part-0',
          sessionID: 'session-1',
          messageID: 'message-1',
          type: 'file',
          mime: 'image/png',
          filename: 'image.png',
          url: 'blob:image-1',
        },
      ],
    });
    flushSolid();
    stateModule.upsertMessageInfo(userMessage('message-1'));
    flushSolid();

    stateModule.upsertPart({
      id: 'server-file-1',
      sessionID: 'session-1',
      messageID: 'message-1',
      type: 'file',
      mime: 'image/png',
      filename: 'image.png',
      url: 'blob:image-1',
    });
    flushSolid();

    expect(stateModule.state.messages[0]?.parts).toEqual([
      {
        id: 'server-file-1',
        sessionID: 'session-1',
        messageID: 'message-1',
        type: 'file',
        mime: 'image/png',
        filename: 'image.png',
        url: 'blob:image-1',
      },
    ]);
  });

  it('does not preserve optimistic user text when an incremental sync replaces it', async () => {
    const stateModule = await loadState();
    const optimisticParts: Part[] = [
      {
        id: 'optimistic-user-1-part-0',
        sessionID: 'session-1',
        messageID: 'optimistic-user-1',
        type: 'text',
        text: 'Follow-up prompt',
        synthetic: true,
      },
    ];

    stateModule.setMessagesIncremental([
      { info: userMessage('user-1', 'session-1', 1), parts: [] },
      { info: assistantMessage('assistant-1', 'session-1', 2), parts: [] },
      { info: userMessage('optimistic-user-1', 'session-1', 3), parts: optimisticParts },
    ]);
    flushSolid();

    stateModule.setMessagesIncremental(
      [
        { info: userMessage('user-1', 'session-1', 1), parts: [] },
        { info: assistantMessage('assistant-1', 'session-1', 2), parts: [] },
        {
          info: userMessage('message-1', 'session-1', 4),
          parts: [
            {
              id: 'message-1-part-0',
              sessionID: 'session-1',
              messageID: 'message-1',
              type: 'text',
              text: 'Follow-up prompt',
            },
          ],
        },
      ],
      { preserveExtraParts: true }
    );
    flushSolid();

    expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
      'user-1',
      'assistant-1',
      'message-1',
    ]);
    expect(stateModule.state.messages[2]?.parts).toEqual([
      {
        id: 'message-1-part-0',
        sessionID: 'session-1',
        messageID: 'message-1',
        type: 'text',
        text: 'Follow-up prompt',
      },
    ]);
  });

  it('prunes and restores only one session subsequence across interleaved child rows', async () => {
    const stateModule = await loadState();
    const childBefore = { info: userMessage('child-before', 'child-1', 2), parts: [] };
    const childAfter = { info: userMessage('child-after', 'child-1', 4), parts: [] };
    const childBetween = { info: userMessage('child-between', 'child-1', 4), parts: [] };
    const messages = [
      { info: userMessage('user-1', 'session-1', 1), parts: [] },
      childBefore,
      { info: assistantMessage('assistant-1', 'session-1', 3, 'default', 'user-1'), parts: [] },
      childAfter,
      { info: userMessage('user-2', 'session-1', 3), parts: [] },
      childBetween,
      { info: assistantMessage('assistant-2', 'session-1', 5, 'default', 'user-2'), parts: [] },
    ];
    stateModule.setMessagesIncremental(messages);
    flushSolid();
    const retainedEntries = new Map(
      stateModule.state.messages.map((entry) => [entry.info.id, entry] as const)
    );

    const restore = stateModule.pruneMessagesFrom('session-1', 'user-2');
    flushSolid();

    expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
      'user-1',
      'child-before',
      'assistant-1',
      'child-after',
      'child-between',
    ]);
    expect(stateModule.state.messages[1]).toBe(retainedEntries.get('child-before'));
    expect(stateModule.state.messages[3]).toBe(retainedEntries.get('child-after'));
    expect(stateModule.state.messages[4]).toBe(retainedEntries.get('child-between'));

    const updatedChildBetween = {
      ...stateModule.state.messages[4]!,
      parts: [
        {
          id: 'child-live-part',
          sessionID: 'child-1',
          messageID: 'child-between',
          type: 'text' as const,
          text: 'Still live',
        },
      ],
    };
    stateModule.upsertMessage(updatedChildBetween);
    flushSolid();
    const liveChildBetween = stateModule.state.messages[4];
    stateModule.removeMessage('session-1', 'user-1');
    flushSolid();

    restore?.();
    flushSolid();

    expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
      'child-before',
      'assistant-1',
      'child-after',
      'user-2',
      'child-between',
      'assistant-2',
    ]);
    expect(stateModule.state.messages[4]).toBe(liveChildBetween);
  });

  it('removes one recycled child tree without disturbing unrelated rows or streaming', async () => {
    const stateModule = await loadState();
    const unrelatedPart: Part = {
      id: 'unrelated-stream',
      sessionID: 'child-keep',
      messageID: 'child-keep-message',
      type: 'text',
      text: '',
    };
    stateModule.setMessagesIncremental([
      { info: userMessage('parent-message', 'session-1', 1), parts: [] },
      { info: userMessage('child-remove-message', 'child-remove', 2), parts: [] },
      { info: userMessage('child-keep-message', 'child-keep', 3), parts: [unrelatedPart] },
      { info: userMessage('grandchild-remove-message', 'grandchild-remove', 4), parts: [] },
    ]);
    flushSolid();
    const retained = new Map(
      stateModule.state.messages.map((entry) => [entry.info.id, entry] as const)
    );
    stateModule.setState(storePath('streamingPartId', unrelatedPart.id));
    flushSolid();
    stateModule.setState(storePath('streamingText', 'Unrelated child is still streaming'));
    flushSolid();

    stateModule.removeMessagesForSessions(['child-remove', 'grandchild-remove']);
    flushSolid();

    expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
      'parent-message',
      'child-keep-message',
    ]);
    expect(stateModule.state.messages[0]).toBe(retained.get('parent-message'));
    expect(stateModule.state.messages[1]).toBe(retained.get('child-keep-message'));
    expect(stateModule.state.streamingPartId).toBe('unrelated-stream');
    expect(stateModule.state.streamingText).toBe('Unrelated child is still streaming');
  });

  it('toggles local ui helpers and persists ui display preferences', async () => {
    const stateModule = await loadState();

    expect(stateModule.composerFocusKey()).toBe(0);
    expect(stateModule.pendingSessionFilter()).toBeNull();
    flushSolid();
    expect(stateModule.messageListScrollRequestKey()).toBe(0);
    expect(stateModule.showThinking()).toBe(true);
    expect(stateModule.showChangedFiles()).toBe(false);
    expect(stateModule.state.showAutoApproveDots).toBe(false);

    stateModule.requestComposerFocus();
    stateModule.requestOpenAttentionSessions();
    flushSolid();
    expect(stateModule.pendingSessionFilter()).toBe('attention');
    stateModule.requestOpenCompletedSessions();
    stateModule.requestMessageListScrollToBottom('message-new-turn');
    stateModule.toggleThinking();
    flushSolid();
    stateModule.resetPastedImageIndex();
    flushSolid();

    expect(stateModule.composerFocusKey()).toBe(1);
    expect(stateModule.pendingSessionFilter()).toBe('completed');
    flushSolid();
    expect(stateModule.messageListScrollRequestKey()).toBe(1);
    expect(stateModule.messageListScrollTargetMessageId()).toBe('message-new-turn');
    stateModule.requestMessageListScrollToBottom();
    flushSolid();
    expect(stateModule.messageListScrollRequestKey()).toBe(2);
    expect(stateModule.messageListScrollTargetMessageId()).toBeNull();
    expect(stateModule.showThinking()).toBe(false);
    expect(stateModule.nextPastedImageIndex()).toBe(1);
    expect(window.localStorage.getItem('varro.showThinking')).toBe(JSON.stringify(false));
  });

  it('updates incremental message entries when only metadata changes', async () => {
    const stateModule = await loadState();

    stateModule.setMessagesIncremental([
      {
        info: assistantMessage('message-1', 'session-1', 10),
        parts: [
          {
            id: 'tool-1',
            sessionID: 'session-1',
            messageID: 'message-1',
            type: 'tool',
            callID: 'call-1',
            tool: 'bash',
            state: {
              status: 'running',
              input: { command: 'pwd' },
              title: 'Run pwd',
              time: { start: 1 },
            },
          },
        ],
      },
    ]);
    flushSolid();

    const beforeVersion = stateModule.messageStructureVersion();

    stateModule.setMessagesIncremental([
      {
        info: {
          ...assistantMessage('message-1', 'session-1', 10),
          providerID: 'provider-2',
          modelID: 'model-2',
          variant: 'high',
          cost: 42,
          summary: true,
        },
        parts: [
          {
            id: 'tool-1',
            sessionID: 'session-1',
            messageID: 'message-1',
            type: 'tool',
            callID: 'call-1',
            tool: 'bash',
            metadata: { cwd: '/repo' },
            state: {
              status: 'completed',
              input: { command: 'pwd' },
              output: '/repo',
              title: 'Run pwd',
              metadata: { exitCode: 0 },
              time: { start: 1, end: 2 },
            },
          },
        ],
      },
    ]);
    flushSolid();

    expect(stateModule.messageStructureVersion()).toBe(beforeVersion + 1);
    expect(stateModule.state.messages[0]?.info).toMatchObject({
      providerID: 'provider-2',
      modelID: 'model-2',
      variant: 'high',
      cost: 42,
      summary: true,
    });
    expect(stateModule.state.messages[0]?.parts[0]).toMatchObject({
      metadata: { cwd: '/repo' },
      state: expect.objectContaining({
        status: 'completed',
        output: '/repo',
        metadata: { exitCode: 0 },
      }),
    });
  });

  it('preserves newer local parts during incremental snapshot refreshes', async () => {
    const stateModule = await loadState();

    stateModule.setMessagesIncremental([
      {
        info: assistantMessage('message-1', 'session-1', 10),
        parts: [],
      },
    ]);
    flushSolid();

    stateModule.upsertPart({
      id: 'tool-1',
      sessionID: 'session-1',
      messageID: 'message-1',
      type: 'tool',
      callID: 'call-1',
      tool: 'todowrite',
      state: {
        status: 'running',
        input: { todos: [{ content: 'Keep me', status: 'pending', priority: 'medium' }] },
        time: { start: 1 },
      },
    });
    flushSolid();

    stateModule.setMessagesIncremental(
      [
        {
          info: assistantMessage('message-1', 'session-1', 10),
          parts: [],
        },
      ],
      { preserveExtraParts: true }
    );
    flushSolid();

    expect(stateModule.state.messages[0]?.parts).toHaveLength(1);
    expect(stateModule.state.messages[0]?.parts[0]).toMatchObject({ id: 'tool-1' });
  });

  it('reads desktop session pane side from initial webview state', async () => {
    // SAFETY: The fixture provides the unknown fields read by this statement.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      theme: 'dark',
      serverStatus: { state: 'stopped' },
      editorContext: {
        workspacePath: '/repo',
        activeFile: null,
        selection: null,
        diagnostics: [],
      },
      terminalSelection: null,
      droppedFiles: [],
      emptyStateLogoUri: '',
      desktopSessionPaneSide: 'right',
    };

    const stateModule = await loadState();

    expect(stateModule.desktopSessionPaneSide()).toBe('right');
  });
});
