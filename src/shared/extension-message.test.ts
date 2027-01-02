import { describe, expect, it } from 'vitest';
import { isEditorContext, parseExtensionMessage } from './extension-message';

/**
 * Asserts that the parser accepts the message unchanged. The expected value is cloned first, so a
 * parser that mutates its input cannot rewrite the expectation.
 */
function expectAccepted<Message>(message: Message) {
  const expected = structuredClone(message);
  expect(parseExtensionMessage(message)).toEqual(expected);
}

function expectRejected<Message>(message: Message) {
  expect(parseExtensionMessage(message)).toBeNull();
}

describe('parseExtensionMessage', () => {
  it('validates authoritative pinned-session snapshots', () => {
    for (const sessionIds of [[], ['session-1', 'session-2']]) {
      const message = { type: 'pinned-sessions/sync', payload: { sessionIds } };
      expectAccepted(message);
    }
    for (const sessionIds of [null, 'session-1', [1], [''], ['session-1', null]]) {
      expectRejected({ type: 'pinned-sessions/sync', payload: { sessionIds } });
    }
  });
  it('validates dictation results and provider names', () => {
    const message = {
      type: 'dictation/result',
      payload: { requestId: '1', available: true, running: true, state: 'idle' },
    };
    expectAccepted(message);
    expectAccepted({ ...message, payload: { ...message.payload, recordingId: 'start' } });
    for (const provider of ['handy', 'hex', 'wispr']) {
      const withProvider = { ...message, payload: { ...message.payload, provider } };
      expectAccepted(withProvider);
    }
    expectAccepted({ ...message, payload: { ...message.payload, error: 'Start Handy' } });
    expectAccepted({
      ...message,
      payload: { ...message.payload, running: false, disabledReason: 'Finish setup in Hex.' },
    });
    for (const payload of [
      {},
      { ...message.payload, running: 'true' },
      { ...message.payload, state: undefined },
      { ...message.payload, state: 'guessed' },
      { ...message.payload, revision: -1 },
      { ...message.payload, revision: '1' },
      { ...message.payload, revision: Infinity },
      { ...message.payload, revision: 1.5 },
      { ...message.payload, error: 1 },
      { ...message.payload, disabledReason: true },
      { ...message.payload, recordingId: 1 },
      { ...message.payload, provider: 'other' },
      { ...message.payload, requestId: '' },
    ]) {
      expectRejected({ ...message, payload });
    }
  });
  it('validates each phrase and its originating recording', () => {
    const payload = { recordingId: 'start', text: 'Hello' };
    expectAccepted({ type: 'dictation/phrase', payload });
    for (const invalid of [
      { recordingId: '' },
      { recordingId: 1 },
      { text: false },
      { text: ' ' },
      { text: 'x'.repeat(32769) },
    ]) {
      expectRejected({ type: 'dictation/phrase', payload: { ...payload, ...invalid } });
    }
  });
  it('validates session transfer notices without accepting malformed destinations', () => {
    const message = {
      type: 'session/transferred',
      payload: { sessionId: 'session-1', directory: '/outside', available: false },
    };
    expectAccepted(message);
    for (const directory of ['', ' ', '/bad\npath', 'x'.repeat(4097), 42]) {
      expectRejected({ ...message, payload: { ...message.payload, directory } });
    }
    expectRejected({ ...message, payload: { ...message.payload, available: 'true' } });
  });
  it('preserves successful and failed agent selection acknowledgements', () => {
    for (const agent of ['build', undefined]) {
      const message = {
        type: 'session-plan-state/update',
        payload: { sessionId: 'session-1', agent, selectionId: 'selection-4' },
      };
      expectAccepted(message);
      for (const selectionId of ['', 'x'.repeat(129), 4, null]) {
        expectRejected({ ...message, payload: { ...message.payload, selectionId } });
      }
    }
  });
  it('validates problem-context commands', () => {
    const message = {
      type: 'command/attach-problems',
      payload: {
        diagnostics: [
          { path: '/repo/a.ts', line: 2, column: 3, severity: 'error', message: 'Invalid type' },
        ],
      },
    };
    expectAccepted(message);
    expectRejected({ type: message.type, payload: { diagnostics: [] } });
    expectRejected({
      type: message.type,
      payload: { diagnostics: [{ message: 'Incomplete' }] },
    });
  });
  it('validates rich editor diagnostics and full-file counts', () => {
    const diagnostic = {
      path: '/repo/app.ts',
      severity: 'error',
      line: 1,
      column: 2,
      endLine: 1,
      endColumn: 4,
      message: 'Invalid type',
      source: 'ts',
      code: 2322,
      intersectsSelection: true,
      relatedInformation: [
        { path: '/repo/types.ts', line: 3, column: 1, message: 'Declared here' },
      ],
    };
    const context = {
      workspacePath: '/repo',
      activeFile: null,
      selection: null,
      diagnostics: [diagnostic],
      diagnosticCounts: { errors: 30, warnings: 1 },
    };
    expect(isEditorContext(context)).toBe(true);
    expect(isEditorContext({ ...context, diagnosticCounts: { errors: -1, warnings: 0 } })).toBe(
      false
    );
    for (const invalid of [
      { column: 0 },
      { intersectsSelection: 'true' },
      { source: {} },
      { relatedInformation: [{}] },
      { code: {} },
    ]) {
      expect(isEditorContext({ ...context, diagnostics: [{ ...diagnostic, ...invalid }] })).toBe(
        false
      );
    }
  });

  it('parses workspace-scoped provider quota snapshots', () => {
    const message = {
      type: 'provider-limit/updated',
      payload: {
        directory: '/repo',
        status: {
          providerID: 'openai',
          modelID: 'gpt',
          source: 'provider',
          status: 'available',
          checkedAt: 10,
          creditBalance: 62_500,
          windows: [
            {
              id: 'five_hour',
              label: '5-Hour Limit',
              unit: 'requests',
              remaining: 5,
              limit: 10,
              resetAt: null,
            },
          ],
          usageLimitResets: {
            availableCount: 1,
            credits: [{ title: 'Full reset', expiresAt: null }],
          },
        },
      },
    };
    expectAccepted(message);
    expect(
      parseExtensionMessage({ ...message, payload: { ...message.payload, directory: null } })
    ).not.toBeNull();
    for (const directory of [undefined, 42, {}]) {
      expectRejected({ ...message, payload: { ...message.payload, directory } });
    }
    for (const invalid of [
      { providerID: null },
      { modelID: 1 },
      { source: 'unknown' },
      { status: 'unknown' },
      { checkedAt: NaN },
      { windows: [null] },
      { windows: [{ id: 'bad' }] },
      { creditBalance: '62500' },
      { creditBalance: null },
      { creditBalance: NaN },
      { creditBalance: Infinity },
      { creditBalance: -1 },
      { usageLimitResets: { credits: [null] } },
    ]) {
      expectRejected({
        ...message,
        payload: { ...message.payload, status: { ...message.payload.status, ...invalid } },
      });
    }
  });

  it('validates the explicit Codex-login warning without accepting it on unrelated statuses', () => {
    const message = {
      type: 'provider-limit/updated',
      payload: {
        directory: '/repo',
        status: {
          providerID: 'openai',
          status: 'unsupported',
          source: 'provider',
          checkedAt: 1,
          note: 'Token sharing cannot read quotas',
          codexLoginRequired: { connectionID: 'connection' },
        },
      },
    };
    expectAccepted(message);
    for (const invalid of [
      { codexLoginRequired: null },
      { codexLoginRequired: {} },
      { codexLoginRequired: { connectionID: 42 } },
      { codexLoginRequired: { connectionID: ' ' } },
      { status: 'error' },
      { status: 'available', windows: [] },
      { providerID: 'anthropic' },
      { source: 'opencode' },
    ]) {
      expectRejected({
        ...message,
        payload: { ...message.payload, status: { ...message.payload.status, ...invalid } },
      });
    }
  });

  it.each([0, 7, Number.MAX_SAFE_INTEGER])(
    'parses workspace selection failure with requestId %s',
    (requestId) => {
      const message = {
        type: 'workspace/select-failed',
        payload: { requestId, path: '/repo-b', error: 'Persistence failed' },
      };
      expectAccepted(message);
    }
  );

  it.each([undefined, null, '7', -1, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects workspace selection failure with invalid requestId %s',
    (requestId) => {
      expectRejected({
        type: 'workspace/select-failed',
        payload: { requestId, path: '/repo-b', error: 'Persistence failed' },
      });
    }
  );

  it.each([
    undefined,
    null,
    [],
    'failure',
    {},
    { requestId: 7, error: 'Persistence failed' },
    { requestId: 7, path: '/repo-b' },
    { requestId: 7, path: null, error: 'Persistence failed' },
    { requestId: 7, path: 42, error: 'Persistence failed' },
    { requestId: 7, path: '/repo-b', error: null },
    { requestId: 7, path: '/repo-b', error: 42 },
    { requestId: 7, path: '/repo-b', error: { message: 'Persistence failed' } },
  ])('rejects malformed workspace selection failure payloads', (payload) => {
    expectRejected({ type: 'workspace/select-failed', payload });
  });

  it('accepts only safe session IDs and valid timestamps for shared reads', () => {
    const type = 'session-read-state/sync';
    expectAccepted({ type, payload: { state: { chat: 0, other: 200 } } });
    for (const state of [
      null,
      [],
      { constructor: 1 },
      { chat: -1 },
      { chat: Infinity },
      { chat: '2' },
    ]) {
      expectRejected({ type, payload: { state } });
    }
  });

  it('validates view attention updates', () => {
    const type = 'view-attention/update';
    expectAccepted({ type, payload: { present: true, active: false } });
    expectAccepted({ type, payload: { present: false, active: false, visible: false } });
    expectRejected({ type, payload: { present: true, active: false, visible: 'no' } });
    expectRejected({ type, payload: { present: true } });
    expectRejected({ type, payload: { present: 1, active: false } });
  });

  it('parses persisted session plan and agent state', () => {
    expectAccepted({
      type: 'session-plan-state/sync',
      payload: { state: { 'session-1': 200 }, agents: { 'session-1': 'build' } },
    });
  });

  it('rejects non-objects and unknown types', () => {
    expectRejected(null);
    expectRejected(undefined);
    expectRejected(42);
    expectRejected({ type: 'totally/unknown' });
  });

  it('parses command messages', () => {
    expectAccepted({ type: 'command/new-session' });
    expectAccepted({
      type: 'command/new-session',
      payload: { prefill: '/init' },
    });
    expectRejected({ type: 'command/new-session', payload: { prefill: 1 } });
    expectAccepted({ type: 'command/open-session', payload: { sessionId: 'session-1' } });
    expectRejected({ type: 'command/open-session', payload: { sessionId: 1 } });
    expectAccepted({ type: 'command/focus-input' });
    expectAccepted({ type: 'command/toggle-dictation' });
    expectAccepted({ type: 'command/search-sessions' });
    expectAccepted({ type: 'command/open-attention-sessions' });
    expectAccepted({ type: 'command/open-completed-sessions' });
    expectAccepted({ type: 'command/open-skill-settings' });
    expectAccepted({ type: 'command/open-mcp-settings' });
    expectAccepted({
      type: 'command/switch-session',
      payload: { direction: 'previous' },
    });
    expectRejected({ type: 'command/switch-session', payload: { direction: 'sideways' } });
    expectAccepted({ type: 'command/navigate-history', payload: { direction: 'back' } });
    expectRejected({ type: 'command/navigate-history', payload: { direction: 'up' } });
    expectAccepted({ type: 'command/abort' });
  });

  it('parses provider refresh re-validation requests', () => {
    expectAccepted({ type: 'providers/refresh' });
    expectAccepted({
      type: 'providers/refresh',
      payload: { revalidateAuth: true },
    });
    expectRejected({
      type: 'providers/refresh',
      payload: { revalidateAuth: false },
    });
  });

  it('parses provider refresh status', () => {
    expectAccepted({ type: 'providers/status', payload: { pending: true } });
    expectAccepted({ type: 'providers/status', payload: { pending: false } });
    expectRejected({ type: 'providers/status', payload: { pending: 'yes' } });
  });

  it('parses VS Code open results', () => {
    expectAccepted({
      type: 'vscode/open-result',
      payload: { requestId: 7, status: 'unavailable' },
    });
    expectRejected({
      type: 'vscode/open-result',
      payload: { requestId: '7', status: 'missing' },
    });
  });

  it('parses server/status and rejects malformed variants', () => {
    expectAccepted({
      type: 'server/status',
      payload: { state: 'running', url: 'http://localhost:4096' },
    });

    expectRejected({ type: 'server/status', payload: { state: 'running' } });
    expectAccepted({ type: 'server/status', payload: { state: 'starting' } });
    expectAccepted({
      type: 'server/status',
      payload: { state: 'starting', waitingForWindow: true },
    });
    expectRejected({
      type: 'server/status',
      payload: { state: 'starting', waitingForWindow: 'yes' },
    });
    expectAccepted({ type: 'server/status', payload: { state: 'stopped' } });
    expectAccepted({
      type: 'server/status',
      payload: { state: 'error', message: 'failed to bind port' },
    });
    expectRejected({ type: 'server/status', payload: { state: 'unknown' } });
  });

  it('parses restart blockers only when directory counts match the total', () => {
    const message = {
      type: 'server/restart-blocked',
      payload: {
        totalSessionCount: 3,
        directories: [
          { directory: '/repo-a', sessionCount: 2 },
          { directory: null, sessionCount: 1 },
        ],
      },
    };

    expectAccepted(message);
    expectRejected({
      ...message,
      payload: { ...message.payload, totalSessionCount: 4 },
    });
  });

  it('parses api/response with data or error', () => {
    expectAccepted({ type: 'api/response', payload: { id: 1, data: { ok: true } } });

    expectAccepted({ type: 'api/response', payload: { id: 2, error: 'bad' } });

    expectRejected({ type: 'api/response', payload: { id: 'x' } });
  });

  it('restores encoded api/response data and rejects undecodable bytes', () => {
    const data = [{ info: { id: 'message-1' }, parts: [{ type: 'text', text: 'é ✓' }] }];
    const bytes = new TextEncoder().encode(JSON.stringify(data));
    const view = new Uint8Array(bytes.length + 4);
    view.set(bytes, 2);

    expect(
      parseExtensionMessage({
        type: 'api/response',
        payload: { id: 1, encodedData: view.subarray(2, 2 + bytes.length) },
      })
    ).toEqual({ type: 'api/response', payload: { id: 1, data } });
    expect(
      parseExtensionMessage({
        type: 'api/response',
        payload: { id: 2, encodedData: new TextEncoder().encode('{"truncated":') },
      })
    ).toEqual({ type: 'api/response', payload: { id: 2, error: 'Invalid encoded API response' } });
    expect(
      parseExtensionMessage({ type: 'api/response', payload: { id: 3, encodedData: '[]' } })
    ).toEqual({ type: 'api/response', payload: { id: 3, error: 'Invalid encoded API response' } });
  });

  it('parses host clipboard image snapshots without decoding their data URLs', () => {
    const message = {
      type: 'composer/images-sync',
      payload: {
        images: [
          {
            id: 'image-1',
            url: 'data:image/png;base64,AA==',
            mime: 'image/png',
            filename: 'image.png',
            size: 1,
          },
        ],
      },
    } as const;

    expectAccepted(message);
    expectRejected({
      type: 'composer/images-sync',
      payload: { images: [{ ...message.payload.images[0], size: '1' }] },
    });
  });

  it('parses host queue synchronization snapshots', () => {
    const message = {
      type: 'queued-messages/sync',
      payload: {
        messages: [
          {
            id: 'queue-1',
            ownerViewId: 'sidebar',
            sessionId: 'session-1',
            text: 'Continue',
            droppedFiles: [],
            clipboardImages: [],
            terminalSelection: null,
          },
        ],
      },
    } as const;

    expectAccepted(message);

    const withContext = <Context>(queuedContext: Context) => ({
      ...message,
      payload: { messages: [{ ...message.payload.messages[0], queuedContext }] },
    });
    const queuedContext = {
      editorContext: {
        workspacePath: '/repo',
        activeFile: null,
        selection: null,
        diagnostics: [],
      },
      currentDocumentEnabled: true,
      issuesEnabled: true,
      visionDelegationAvailable: false,
    };
    expectAccepted(withContext(queuedContext));
    expectRejected(withContext({ ...queuedContext, issuesEnabled: 'yes' }));
    expectRejected(withContext({ ...queuedContext, visionDelegationAvailable: 'yes' }));
    expectRejected(withContext('context'));
  });

  it('parses host permission mode snapshots', () => {
    const message = {
      type: 'permission-modes/sync',
      payload: { modes: { 'session-1': 'full' } },
    } as const;

    expectAccepted(message);
    expectAccepted({
      type: 'permission-modes/sync',
      payload: {
        modes: { 'session-1': 'default' },
        recoveringSessionIds: ['session-1'],
      },
    });
    expectRejected({
      type: 'permission-modes/sync',
      payload: { modes: { 'session-1': 'edits' } },
    });
    expectRejected({
      type: 'permission-modes/sync',
      payload: { modes: { 'session-1': 'invalid' } },
    });
    expectRejected({
      type: 'permission-modes/sync',
      payload: { modes: {}, recoveringSessionIds: ['constructor'] },
    });
  });

  it('parses host session model snapshots with reasoning variants', () => {
    const message = {
      type: 'session-models/sync',
      payload: {
        models: {
          'session-1': { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'xhigh' },
        },
      },
    } as const;

    expectAccepted(message);
    expectRejected({
      type: 'session-models/sync',
      payload: { models: { 'session-1': { providerID: 'openai', modelID: 1 } } },
    });
  });

  it.each(['__proto__', 'constructor', 'prototype', 'x'.repeat(513)])(
    'rejects unsafe persisted session ID %s in host snapshots',
    (sessionId) => {
      expectRejected({
        type: 'permission-modes/sync',
        payload: { modes: { [sessionId]: 'full' } },
      });
      expectRejected({
        type: 'session-models/sync',
        payload: {
          models: { [sessionId]: { providerID: 'openai', modelID: 'gpt-5.6-sol' } },
        },
      });
    }
  );

  it('parses editor-tab lifecycle state', () => {
    const type = 'editor-tabs/state';
    const payload = {
      open: true,
      sessionIds: ['session-1'],
      openSessionIds: ['session-1', 'session-2'],
    };
    expectAccepted({ type, payload });
    expectAccepted({ type, payload: { ...payload, activeSessionId: 'session-1' } });
    expectRejected({ type, payload: { ...payload, activeSessionId: 'session-2' } });
    expectRejected({ type, payload: { ...payload, activeSessionId: true } });
    expectRejected({ type: 'editor-tabs/state', payload: { open: 'yes' } });
  });

  it('parses sibling workspace alert updates', () => {
    expectAccepted({
      type: 'sibling-workspace-alerts/update',
      payload: [
        {
          name: 'Repo B',
          path: '/repo-b',
          kinds: ['attention', 'completed', 'error', 'plan-ready'],
          count: 2,
        },
      ],
    });
    expectRejected({
      type: 'sibling-workspace-alerts/update',
      payload: [{ name: 'Repo B', path: '/repo-b', kinds: ['unknown'], count: 1 }],
    });
  });

  it('parses connection notices with a bounded request list', () => {
    const type = 'connection-notices/update';
    const request = { method: 'GET', path: '/session/status', startedAt: 1 };
    const payload = {
      shownInSidebar: true,
      reconnecting: false,
      slowRequests: [request],
      dismissed: ['slow'],
    };
    expectAccepted({ type, payload });
    expectRejected({ type, payload: { ...payload, dismissed: ['other'] } });
    expectRejected({ type, payload: { ...payload, dismissed: undefined } });
    expectRejected({ type, payload: { ...payload, shownInSidebar: 'yes' } });
    expectRejected({ type, payload: { ...payload, reconnecting: undefined } });
    expectRejected({ type, payload: { ...payload, slowRequests: undefined } });
    expectRejected({
      type,
      payload: { ...payload, slowRequests: [{ ...request, startedAt: null }] },
    });
    expectRejected({
      type,
      payload: { ...payload, slowRequests: Array.from({ length: 101 }, () => request) },
    });
  });

  it('parses permission ownership and recovery updates', () => {
    for (const payload of [
      { owner: true, lease: 3 },
      { owner: false, lease: 4 },
    ])
      expectAccepted({ type: 'permission-automation/update', payload });
    for (const payload of [
      { owner: 'yes', lease: 3 },
      { owner: true, lease: -1 },
      { owner: true, lease: 1.5 },
      { owner: true },
    ])
      expectRejected({ type: 'permission-automation/update', payload });
    expectAccepted({
      type: 'permission/actionable',
      payload: { permissionId: 'perm-1' },
    });
    expect(
      parseExtensionMessage({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 3, sessionIds: ['session-1', 'session-2', 'session-1'] },
      })
    ).toEqual({
      type: 'recovery/interrupted-sessions',
      payload: { claimId: 3, sessionIds: ['session-1', 'session-2'] },
    });
  });

  it('parses schedule summaries', () => {
    expectAccepted({ type: 'schedules/summary', payload: { count: 2, running: 1 } });
    expectAccepted({ type: 'schedules/summary', payload: null });
    for (const payload of [{ count: -1, running: 0 }, { count: 1.5, running: 0 }, { count: 1 }])
      expectRejected({ type: 'schedules/summary', payload });
  });

  it('parses Ralph migration acknowledgements and rejects malformed markers', () => {
    const run = {
      config: {
        managerSessionId: 'manager-1',
        workspaceDirectory: '/workspace',
        planDocPath: 'RALPH.md',
        iterations: 1,
        promptTemplate: 'Prompt',
        permissionMode: 'full',
        model: null,
        agent: null,
        createdAt: 1,
      },
      status: 'paused',
      currentIteration: 0,
      iterations: [],
      updatedAt: 1,
    } as const;

    expectAccepted({
      type: 'ralph/state',
      payload: {
        runs: { 'manager-1': { ...run, legacyMigrationAcknowledged: true } },
        activeIds: [],
      },
    });
    expectRejected({
      type: 'ralph/state',
      payload: {
        runs: { 'manager-1': { ...run, legacyMigrationAcknowledged: 'yes' } },
        activeIds: [],
      },
    });
  });

  it('parses promptCache/learned and rejects malformed lifetimes', () => {
    const payload = { learned: { 'claude-agent/opus': { ms: 3_600_000, bounded: true } } };
    expectAccepted({ type: 'promptCache/learned', payload });
    expectRejected({
      type: 'promptCache/learned',
      payload: { learned: { 'openai/*': { ms: 0, bounded: true } } },
    });
    expectRejected({ type: 'promptCache/learned', payload: {} });
    expectRejected({ type: 'warming/state', payload });
  });

  it('parses server/event requiring a type', () => {
    expectAccepted({
      type: 'server/event',
      payload: { type: 'session.created', properties: { a: 1 } },
    });

    expectRejected({ type: 'server/event', payload: {} });

    expectAccepted({
      type: 'server/event',
      payload: { type: 'session.updated' },
    });

    expectAccepted({
      type: 'server/event',
      payload: { type: 'mcp.tools.changed', properties: { name: 'browser-bridge' } },
    });

    expectAccepted({
      type: 'server/event',
      payload: {
        type: 'workspace.status',
        properties: { workspaceID: 'ws-1', status: 'connected' },
      },
    });

    expectRejected({
      type: 'server/event',
      payload: { type: 'totally.unknown', properties: { a: 1 } },
    });
  });

  it('parses terminal-selection/update null and object payloads', () => {
    expectAccepted({ type: 'terminal-selection/update', payload: null });

    expectAccepted({
      type: 'terminal-selection/update',
      payload: { text: 'ls', terminalName: 'zsh' },
    });

    expectRejected({ type: 'terminal-selection/update', payload: { text: 'ls' } });
  });

  it('rejects malformed context/update payloads', () => {
    expectAccepted({
      type: 'context/update',
      payload: {
        workspacePath: '/repo',
        activeFile: { path: '/repo/src/app.ts', relativePath: 'src/app.ts', language: 'ts' },
        selection: { startLine: 1, endLine: 3 },
        diagnostics: [{ path: '/repo/src/app.ts', severity: 'error', message: 'bad', line: 1 }],
      },
    });

    expectRejected({
      type: 'context/update',
      payload: { workspacePath: '/repo', activeFile: { path: '/repo/src/app.ts' } },
    });

    expectAccepted({
      type: 'context/update',
      payload: {
        workspacePath: null,
        activeFile: null,
        selection: null,
        diagnostics: [],
      },
    });

    expectRejected({
      type: 'context/update',
      payload: {
        workspacePath: '/repo',
        activeWorkspacePath: 42,
        activeFile: null,
        selection: null,
        diagnostics: [],
      },
    });
  });

  it('rejects malformed dropped file payloads', () => {
    expectAccepted({
      type: 'files/dropped',
      payload: [
        { path: '/repo/src/app.ts', relativePath: 'src/app.ts', type: 'file' },
        {
          path: '/repo/src/lib.ts',
          relativePath: 'src/lib.ts',
          type: 'file',
          lineRanges: [{ startLine: 3, endLine: 8 }],
        },
      ],
    });

    expectRejected({
      type: 'files/dropped',
      payload: [{ path: '/repo/src/app.ts', type: 'file' }],
    });

    expectAccepted({
      type: 'files/dropped',
      payload: [{ path: '/repo/src', relativePath: 'src', type: 'directory' }],
    });
  });

  it('parses valid picked PDFs and rejects malformed payloads', () => {
    const pdf = {
      id: 'pdf-1',
      url: 'data:application/pdf;base64,JVBERi0xCg==',
      mime: 'application/pdf',
      filename: 'spec.pdf',
      size: 7,
    };

    expectAccepted({ type: 'pdfs/picked', payload: [pdf] });
    expectRejected({
      type: 'pdfs/picked',
      payload: [{ ...pdf, url: 'data:application/pdf;base64,bm90IGEgcGRm' }],
    });
    expectRejected({ type: 'pdfs/picked', payload: {} });

    expectAccepted({
      type: 'pdfs/stored',
      payload: {
        id: 'pdf-1',
        contextFile: { path: '/tmp/spec.pdf', relativePath: 'spec.pdf', type: 'file' },
      },
    });

    expectAccepted({
      type: 'images/stored',
      payload: {
        id: 'image-1',
        contextFile: { path: '/tmp/image.png', relativePath: 'image.png', type: 'file' },
      },
    });
  });

  it('parses files/removed with a path and rejects malformed payloads', () => {
    expectAccepted({ type: 'files/removed', payload: { path: '/repo/src/app.ts' } });

    expectRejected({ type: 'files/removed', payload: {} });
  });

  it('rejects malformed files/search-results payloads', () => {
    expectAccepted({
      type: 'files/search-results',
      payload: {
        requestId: 1,
        query: 'app',
        files: [{ path: '/repo/src/app.ts', relativePath: 'src/app.ts', type: 'file' }],
      },
    });

    expectRejected({
      type: 'files/search-results',
      payload: {
        requestId: 1,
        query: 'app',
        files: [{ path: '/repo/src/app.ts', relativePath: 'src/app.ts', type: 'weird' }],
      },
    });

    expectAccepted({
      type: 'files/search-results',
      payload: {
        requestId: 2,
        query: 'src',
        files: [{ path: '/repo/src', relativePath: 'src', type: 'directory' }],
      },
    });
  });

  it('preserves table search results and validates attachment replies', () => {
    const table = { id: 'table-1', name: 'main.users', dataSource: 'Demo SQLite' };
    const message = {
      type: 'files/search-results',
      payload: { requestId: 1, query: 'users', files: [], tables: [table] },
    };
    expectAccepted(message);
    expectRejected({
      ...message,
      payload: { ...message.payload, tables: [{ ...table, id: 42 }] },
    });
    expectAccepted({
      type: 'database/attached',
      payload: { requestId: 'pick-1', error: 'Table removed' },
    });
    const file = { path: '/snapshots/users.json', relativePath: 'users.json', type: 'file' };
    expectAccepted({ type: 'database/attached', payload: { requestId: 'pick-1', file } });
    expectRejected({
      type: 'database/attached',
      payload: { requestId: 'pick-1', file: { path: 'users' } },
    });
  });

  it('rejects malformed theme/update payloads', () => {
    const windowChatTheme = {
      source: 'Dark Modern',
      reversed: true,
      counterpart: {
        name: 'Light Modern',
        kind: 'light',
        colors: { 'editor.background': '#ffffff' },
      },
    };
    expectAccepted({ type: 'theme/update', payload: { theme: 'dark', windowChatTheme } });
    expectRejected({
      type: 'theme/update',
      payload: {
        theme: 'dark',
        windowChatTheme: {
          ...windowChatTheme,
          counterpart: { ...windowChatTheme.counterpart, colors: { 'editor.background': 123 } },
        },
      },
    });
    expectAccepted({ type: 'theme/update', payload: { theme: 'dark' } });
    expectAccepted({ type: 'theme/update', payload: { theme: 'high-contrast-light' } });

    expectRejected({ type: 'theme/update', payload: { theme: 'neon-future' } });
  });

  it.each([true, false, 'false', undefined])(
    'accepts only boolean follow-up enablement values: %s',
    (followupsEnabled) => {
      const parsed = parseExtensionMessage({
        type: 'config/update',
        payload: {
          followupsEnabled,
          desktopSessionPaneSide: 'left',
          defaultPermissionMode: 'default',
          chatFontSize: 13,
          chatEditorFontSize: 12,
          chatFontFamily: 'default',
        },
      });
      if (parsed?.type !== 'config/update') throw new Error('Expected a config update');
      if (followupsEnabled === true || followupsEnabled === false) {
        expect(parsed.payload.followupsEnabled).toBe(followupsEnabled);
      } else {
        expect(parsed.payload).not.toHaveProperty('followupsEnabled');
      }
    }
  );

  it.each([
    [100_000, true],
    [0, true],
    [-1, false],
    [Infinity, false],
    ['100000', false],
  ])('accepts only non-negative finite cache warning thresholds: %s', (value, accepted) => {
    const parsed = parseExtensionMessage({
      type: 'config/update',
      payload: {
        promptCacheWarningTokens: value,
        desktopSessionPaneSide: 'left',
        defaultPermissionMode: 'default',
        chatFontSize: 13,
        chatEditorFontSize: 12,
        chatFontFamily: 'default',
      },
    });
    if (parsed?.type !== 'config/update') throw new Error('Expected a config update');
    if (accepted) expect(parsed.payload.promptCacheWarningTokens).toBe(value);
    else expect(parsed.payload).not.toHaveProperty('promptCacheWarningTokens');
  });

  it.each([
    ['queue', true],
    ['steer', true],
    ['interrupt', false],
    [true, false],
  ])('accepts only known busy send modes: %s', (value, accepted) => {
    const parsed = parseExtensionMessage({
      type: 'config/update',
      payload: {
        busySendMode: value,
        desktopSessionPaneSide: 'left',
        defaultPermissionMode: 'default',
        chatFontSize: 13,
        chatEditorFontSize: 12,
        chatFontFamily: 'default',
      },
    });
    if (parsed?.type !== 'config/update') throw new Error('Expected a config update');
    if (accepted) expect(parsed.payload.busySendMode).toBe(value);
    else expect(parsed.payload).not.toHaveProperty('busySendMode');
  });

  it.each([
    ['sidebar', true],
    ['editor', true],
    ['window', false],
    ['terminal', false],
    [true, false],
  ])('accepts only known default open modes: %s', (value, accepted) => {
    const parsed = parseExtensionMessage({
      type: 'config/update',
      payload: {
        defaultOpenMode: value,
        desktopSessionPaneSide: 'left',
        defaultPermissionMode: 'default',
        chatFontSize: 13,
        chatEditorFontSize: 12,
        chatFontFamily: 'default',
      },
    });
    if (parsed?.type !== 'config/update') throw new Error('Expected a config update');
    if (accepted) expect(parsed.payload.defaultOpenMode).toBe(value);
    else expect(parsed.payload).not.toHaveProperty('defaultOpenMode');
  });

  it('parses config/update with strict payload', () => {
    expectAccepted({
      type: 'config/update',
      payload: {
        showFileDiffs: true,
        expandThinking: true,
        groupActiveEdits: true,
        showChangedFiles: true,
        showAutoApproveDots: true,
        remoteImages: 'ask',
        debugShowQuotaWarning: true,
        autoAttachProblems: false,
        autoAttachActiveFile: false,
        desktopSessionPaneSide: 'hidden',
        defaultPermissionMode: 'full',
        chatFontSize: 13,
        chatEditorFontSize: 12,
        chatFontFamily: 'default',
      },
    });

    expectRejected({
      type: 'config/update',
      payload: { desktopSessionPaneSide: 'left' },
    });
    expectRejected({
      type: 'config/update',
      payload: {
        desktopSessionPaneSide: 'bottom',
        defaultPermissionMode: 'full',
        chatFontSize: 13,
        chatEditorFontSize: 12,
        chatFontFamily: 'default',
      },
    });
    expectRejected({
      type: 'config/update',
      payload: {
        desktopSessionPaneSide: 'left',
        defaultPermissionMode: 'invalid',
        chatFontSize: 13,
        chatEditorFontSize: 12,
        chatFontFamily: 'default',
      },
    });
    for (const chatFontSize of [5, 101, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectRejected({
        type: 'config/update',
        payload: {
          desktopSessionPaneSide: 'left',
          defaultPermissionMode: 'full',
          chatFontSize,
          chatEditorFontSize: 12,
          chatFontFamily: 'default',
        },
      });
    }
    for (const chatEditorFontSize of [5, 101, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectRejected({
        type: 'config/update',
        payload: {
          desktopSessionPaneSide: 'left',
          defaultPermissionMode: 'full',
          chatFontSize: 13,
          chatEditorFontSize,
          chatFontFamily: 'default',
        },
      });
    }
  });

  it('parses auto permission mode in config/update', () => {
    expectAccepted({
      type: 'config/update',
      payload: {
        desktopSessionPaneSide: 'left',
        defaultPermissionMode: 'auto',
        chatFontSize: 13,
        chatEditorFontSize: 12,
        chatFontFamily: 'default',
      },
    });
  });

  it('parses session catalog invalidation', () => {
    expectAccepted({ type: 'session/catalog-invalidated' });
    expectAccepted({ type: 'view/shown' });
  });
});

describe('parseExtensionMessage queued message claim results', () => {
  const base = { requestId: 1, itemId: 'queued-1', sessionId: 'session-1' };

  it.each([
    ['a granted claim carrying its lease', { granted: true, lease: 9 }],
    ['a refused claim with no lease', { granted: false }],
    [
      'a refused claim for an item missing from the host queue',
      { granted: false, deniedReason: 'missing' },
    ],
  ])('parses %s', (_label, result) => {
    expectAccepted({ type: 'queued-messages/claim-result', payload: { ...base, ...result } });
  });

  it('rejects a granted claim without a lease', () => {
    // A grant is the mutual-exclusion token for dispatching a queued message.
    // Accepting one without a lease would let two windows both believe they own it.
    expectRejected({
      type: 'queued-messages/claim-result',
      payload: { ...base, granted: true },
    });
  });

  it('rejects a refused claim that still carries a lease', () => {
    expectRejected({
      type: 'queued-messages/claim-result',
      payload: { ...base, granted: false, lease: 9 },
    });
  });

  it('rejects invalid claim denial reasons', () => {
    expectRejected({
      type: 'queued-messages/claim-result',
      payload: { ...base, granted: false, deniedReason: 'busy' },
    });
    expectRejected({
      type: 'queued-messages/claim-result',
      payload: { ...base, granted: true, lease: 9, deniedReason: 'missing' },
    });
  });

  it('rejects malformed leases on a granted claim', () => {
    for (const lease of [0, -1, 1.5, '9', null, Number.NaN]) {
      expectRejected({
        type: 'queued-messages/claim-result',
        payload: { ...base, granted: true, lease },
      });
    }
  });

  it('rejects malformed identity and request fields', () => {
    expectRejected({
      type: 'queued-messages/claim-result',
      payload: { ...base, requestId: -1, granted: false },
    });
    expectRejected({
      type: 'queued-messages/claim-result',
      payload: { ...base, requestId: 1.5, granted: false },
    });
    expectRejected({
      type: 'queued-messages/claim-result',
      payload: { ...base, itemId: 7, granted: false },
    });
    expectRejected({
      type: 'queued-messages/claim-result',
      payload: { ...base, sessionId: null, granted: false },
    });
    expectRejected({
      type: 'queued-messages/claim-result',
      payload: { ...base, granted: 'yes' },
    });
    expectRejected({ type: 'queued-messages/claim-result' });
  });

  it('accepts requestId 0 as the first request of a session', () => {
    expect(
      parseExtensionMessage({
        type: 'queued-messages/claim-result',
        payload: { ...base, requestId: 0, granted: false },
      })
    ).toMatchObject({ payload: { requestId: 0 } });
  });
});

describe('parseExtensionMessage queued session status', () => {
  it('parses busy and idle queue lifecycle updates', () => {
    for (const status of ['busy', 'idle'] as const) {
      expectAccepted({
        type: 'queued-messages/session-status',
        payload: { sessionId: 'session-1', status },
      });
    }
  });

  it('rejects malformed queue lifecycle updates', () => {
    expectRejected({
      type: 'queued-messages/session-status',
      payload: { sessionId: 'session-1', status: 'retry' },
    });
  });
});

describe('parseExtensionMessage plan state and model preference syncs', () => {
  it('parses a plan-state update carrying a skip time', () => {
    expectAccepted({
      type: 'session-plan-state/update',
      payload: { sessionId: 'session-1', skippedAt: 200 },
    });
  });

  it('parses a plan-state update carrying only an agent', () => {
    expectAccepted({
      type: 'session-plan-state/update',
      payload: { sessionId: 'session-1', agent: 'plan' },
    });
  });

  it('preserves an explicit null skip time that clears the skip', () => {
    expectAccepted({
      type: 'session-plan-state/update',
      payload: { sessionId: 'session-1', skippedAt: null },
    });
  });

  it('rejects a plan-state update that changes nothing', () => {
    expectRejected({
      type: 'session-plan-state/update',
      payload: { sessionId: 'session-1' },
    });
  });

  it('rejects malformed plan-state updates', () => {
    expectRejected({
      type: 'session-plan-state/update',
      payload: { sessionId: '', skippedAt: 1 },
    });
    expectRejected({
      type: 'session-plan-state/update',
      payload: { sessionId: '__proto__', skippedAt: 1 },
    });
    expectRejected({
      type: 'session-plan-state/update',
      payload: { sessionId: 'session-1', skippedAt: Number.NaN },
    });
    expectRejected({
      type: 'session-plan-state/update',
      payload: { sessionId: 'session-1', agent: '  ' },
    });
  });

  it('parses a model preference sync and rejects a non-object payload', () => {
    const preferences = {
      modelVariantSelections: { 'anthropic/claude-opus-5': 'thinking' },
      providerOrder: ['anthropic', 'openai'],
      modelOrder: ['anthropic:claude-opus-5'],
      hiddenProviders: ['openai'],
      hiddenModels: [],
      removedModels: [],
      addedModels: [],
      pinnedModels: [],
      modelDisplayNames: {},
    };

    expectAccepted({ type: 'model-preferences/sync', payload: preferences });
    expectRejected({ type: 'model-preferences/sync' });
    expectRejected({ type: 'model-preferences/sync', payload: [] });
  });
});
