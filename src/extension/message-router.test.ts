/* oxlint-disable anti-slop/no-module-mocking, anti-slop/require-safety-comment-for-type-assertion -- These tests verify router dispatch across its imported command handlers and inspect registered callbacks. */
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('vscode', () => ({
  window: { createOutputChannel: vi.fn(() => ({ appendLine: vi.fn(), dispose: vi.fn() })) },
}));
vi.mock('./logger', () => ({ logger: mocks.logger }));

import type { WebviewMessage } from '../shared/protocol';
import type { MessageRouterCallbacks } from './message-router';
import { MessageRouter } from './message-router';
import { parseWebviewMessage } from './webview-host/message-decoder';
import { WEBVIEW_MESSAGE_TYPES } from './webview-host/message-types';
import { VALID_WEBVIEW_MESSAGES } from './webview-host/message-decoder.test-support';

function createCallbacks(): MessageRouterCallbacks {
  return {
    requestDictation: vi.fn(() => Promise.resolve()),
    ready: vi.fn(() => Promise.resolve()),
    updateCommandState: vi.fn(),
    acknowledgeSessionSeen: vi.fn(),
    updateSessionReadState: vi.fn(),
    setWebviewFocus: vi.fn(),
    revealPermission: vi.fn(),
    migrateSessionModels: vi.fn(() => Promise.resolve()),
    updateSessionPlanState: vi.fn(() => Promise.resolve()),
    updateSessionUnreadState: vi.fn(),
    updateModelPreferences: vi.fn(() => Promise.resolve()),
    migrateModelPreferences: vi.fn(() => Promise.resolve()),
    setProviderWatchActive: vi.fn(),
    requestContext: vi.fn(),
    selectWorkspace: vi.fn(() => Promise.resolve()),
    refreshProviders: vi.fn(() => Promise.resolve()),
    providerAuthChanged: vi.fn(() => Promise.resolve()),
    clearTerminalSelection: vi.fn(),
    runInTerminal: vi.fn(),
    openSessionInOpenCode: vi.fn(),
    openSessionInEditor: vi.fn(),
    openSessionInSidebar: vi.fn(),
    importLegacySession: vi.fn(() => Promise.resolve()),
    openNewEditor: vi.fn(),
    openNewWindow: vi.fn(),
    editorRouteChanged: vi.fn(),
    reportConnection: vi.fn(),
    dismissConnectionNotice: vi.fn(),
    exportSession: vi.fn(() => Promise.resolve()),
    generateUsageReport: vi.fn(() => Promise.resolve()),
    generateSessionUsageReport: vi.fn(() => Promise.resolve()),
    reloadWebview: vi.fn(() => Promise.resolve()),
    openFolder: vi.fn(() => Promise.resolve()),
    openTransferredSession: vi.fn(() => Promise.resolve()),
    openSettings: vi.fn(() => Promise.resolve()),
    showOutput: vi.fn(),
    openSchedules: vi.fn(() => Promise.resolve()),
    updateQuotaContinuation: vi.fn(() => Promise.resolve()),
    setMermaidPreviewOpen: vi.fn(),
    restartServer: vi.fn(() => Promise.resolve()),
    setupServer: vi.fn(() => Promise.resolve()),
    checkServerRestart: vi.fn(() => Promise.resolve()),
    handleDroppedPaths: vi.fn(() => Promise.resolve()),
    handleDroppedContent: vi.fn(() => Promise.resolve()),
    storePdf: vi.fn(() => Promise.resolve()),
    storeImage: vi.fn(() => Promise.resolve()),
    releaseImages: vi.fn(() => Promise.resolve()),
    removeContextFile: vi.fn(),
    clearContextFiles: vi.fn(),
    notifyContextFilesChanged: vi.fn(),
    pickFiles: vi.fn(() => Promise.resolve()),
    searchFiles: vi.fn(),
    readContextFile: vi.fn(() => Promise.resolve()),
    openPath: vi.fn(() => Promise.resolve()),
    openText: vi.fn(() => Promise.resolve()),
    openExternal: vi.fn(() => Promise.resolve()),
    updateConfig: vi.fn(() => Promise.resolve()),
    handleApiRequest: vi.fn(() => Promise.resolve()),
    cancelApiRequest: vi.fn(),
    trackPrompt: vi.fn(),
    handleRalphMessage: vi.fn(),
    handlePromptCacheMessage: vi.fn(),
    updateQueuedMessages: vi.fn(() => Promise.resolve()),
    claimQueuedMessage: vi.fn(),
    releaseQueuedMessage: vi.fn(),
    acknowledgeInterruptedSessions: vi.fn(() => Promise.resolve()),
    updatePermissionMode: vi.fn(() => Promise.resolve()),
    migratePermissionModes: vi.fn(() => Promise.resolve()),
    updateSessionModel: vi.fn(() => Promise.resolve()),
    updateDraftImages: vi.fn(() => Promise.resolve()),
    handleDraftMessage: vi.fn(),
    log: vi.fn(),
  };
}

/**
 * Payload variants beyond the representative messages in `DISPATCH_EXPECTATIONS` below:
 * absent optional fields, extra routing fields, and other enum values.
 */
const DISPATCH_VARIANTS: Array<{
  title: string;
  message: WebviewMessage;
  callback: keyof MessageRouterCallbacks;
  args: unknown[];
}> = [
  {
    title: 'persists a session permission mode update',
    message: {
      type: 'permission-mode/update',
      payload: { sessionId: 'session-1', mode: 'full' },
    },
    callback: 'updatePermissionMode',
    args: [{ sessionId: 'session-1', mode: 'full' }],
  },
  {
    title: 'dispatches legacy permission modes through the migration operation',
    message: { type: 'permission-modes/migrate', payload: { modes: { 'session-1': 'auto' } } },
    callback: 'migratePermissionModes',
    args: [{ modes: { 'session-1': 'auto' } }],
  },
  {
    title: 'persists composer image snapshots',
    message: {
      type: 'composer/images-update',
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
    },
    callback: 'updateDraftImages',
    args: [
      {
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
    ],
  },
  {
    title: 'dispatches command state with the active chat model',
    message: {
      type: 'commands/state',
      payload: {
        canAbort: true,
        canSwitchSessions: false,
        model: { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'high' },
      },
    },
    callback: 'updateCommandState',
    args: [
      true,
      false,
      { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'high' },
      undefined,
      undefined,
      { canNavigateBack: false, canNavigateForward: false },
    ],
  },
  {
    title: 'dispatches session history availability with command state',
    message: {
      type: 'commands/state',
      payload: {
        canAbort: false,
        canSwitchSessions: true,
        canNavigateBack: true,
        canNavigateForward: false,
        model: null,
      },
    },
    callback: 'updateCommandState',
    args: [
      false,
      true,
      null,
      undefined,
      undefined,
      { canNavigateBack: true, canNavigateForward: false },
    ],
  },
  {
    title: 'dispatches terminal/run without title',
    message: { type: 'terminal/run', payload: { command: 'npm test' } },
    callback: 'runInTerminal',
    args: ['npm test', undefined],
  },
  {
    title: 'dispatches a session-scoped folder opening without discarding its target',
    message: {
      type: 'vscode/open-folder',
      payload: { sessionId: 'session-1', directory: '/repo' },
    },
    callback: 'openFolder',
    args: [{ sessionId: 'session-1', directory: '/repo' }],
  },
  {
    title: 'dispatches vscode/open-settings without query',
    message: { type: 'vscode/open-settings', payload: {} },
    callback: 'openSettings',
    args: [undefined],
  },
  {
    title: 'preserves copied folder metadata when dispatching dropped content',
    message: {
      type: 'files/drop-content',
      payload: {
        files: [{ name: 'nested/a.ts', content: 'QQ==', size: 1 }],
        directory: { name: 'external', directories: ['nested', 'empty'] },
      },
    },
    callback: 'handleDroppedContent',
    args: [
      [{ name: 'nested/a.ts', content: 'QQ==', size: 1 }],
      { name: 'external', directories: ['nested', 'empty'] },
    ],
  },
  {
    title: 'dispatches files/search without limit',
    message: { type: 'files/search', payload: { requestId: 2, query: 'bar' } },
    callback: 'searchFiles',
    args: [2, 'bar', undefined],
  },
  {
    title: 'dispatches vscode/open',
    message: {
      type: 'vscode/open',
      payload: { path: '/a.ts', line: 10, kind: 'file', view: 'diff' },
    },
    callback: 'openPath',
    args: [{ path: '/a.ts', line: 10, kind: 'file', view: 'diff' }],
  },
  {
    title: 'dispatches config/update',
    message: {
      type: 'config/update',
      payload: { desktopSessionPaneSide: 'right', defaultPermissionMode: 'full' },
    },
    callback: 'updateConfig',
    args: [{ desktopSessionPaneSide: 'right', defaultPermissionMode: 'full' }],
  },
  {
    title: 'dispatches log',
    message: { type: 'log', payload: { msg: 'hello', level: 'info' } },
    callback: 'log',
    args: [{ msg: 'hello', level: 'info' }],
  },
  // The original inputs of standalone tests the table rows below now represent. Each keeps a
  // literal the representative message does not: several ordered paths, a bare settings query,
  // a small limit, and correlation IDs other than the representative 1.
  {
    title: 'dispatches files/drop',
    message: { type: 'files/drop', payload: { paths: ['/a.ts', '/b.ts'] } },
    callback: 'handleDroppedPaths',
    args: [['/a.ts', '/b.ts']],
  },
  {
    title: 'dispatches vscode/open-settings with query',
    message: { type: 'vscode/open-settings', payload: { query: 'varro' } },
    callback: 'openSettings',
    args: ['varro'],
  },
  {
    title: 'dispatches files/search with optional limit',
    message: { type: 'files/search', payload: { requestId: 1, query: 'foo', limit: 5 } },
    callback: 'searchFiles',
    args: [1, 'foo', 5],
  },
  {
    title: 'dispatches api/request',
    message: { type: 'api/request', payload: { id: 42, method: 'GET', path: '/sessions' } },
    callback: 'handleApiRequest',
    args: [{ id: 42, method: 'GET', path: '/sessions' }],
  },
  {
    title: 'dispatches api/cancel',
    message: { type: 'api/cancel', payload: { id: 42, cancelKey: 'request-token' } },
    callback: 'cancelApiRequest',
    args: [{ id: 42, cancelKey: 'request-token' }],
  },
  {
    title: 'dispatches permission reveal',
    message: { type: 'permission/reveal', payload: { permissionId: 'perm-1' } },
    callback: 'revealPermission',
    args: ['perm-1'],
  },
  {
    title: 'dispatches terminal/run with title',
    message: { type: 'terminal/run', payload: { command: 'npm test', title: 'Test' } },
    callback: 'runInTerminal',
    args: ['npm test', 'Test'],
  },
  {
    title: 'dispatches session/export',
    message: { type: 'session/export', payload: { sessionId: 's1' } },
    callback: 'exportSession',
    args: ['s1'],
  },
  {
    title: 'dispatches files/drop-content',
    message: {
      type: 'files/drop-content',
      payload: { files: [{ name: 'a.ts', content: 'hi', size: 2 }] },
    },
    callback: 'handleDroppedContent',
    args: [[{ name: 'a.ts', content: 'hi', size: 2 }]],
  },
  {
    title: 'dispatches files/remove',
    message: { type: 'files/remove', payload: { path: '/x.ts' } },
    callback: 'removeContextFile',
    args: ['/x.ts', undefined],
  },
  {
    title: 'dispatches file/read',
    message: { type: 'file/read', payload: { path: '/a.ts' } },
    callback: 'readContextFile',
    args: ['/a.ts'],
  },
];

/** Callbacks other than `expected` that received any call. */
function otherCalledCallbacks(cb: MessageRouterCallbacks, expected: readonly string[]) {
  const expectedNames = new Set(expected);
  return Object.entries(cb)
    .filter(([name]) => !expectedNames.has(name))
    .filter(([, fn]) => (fn as ReturnType<typeof vi.fn>).mock.calls.length > 0)
    .map(([name]) => name);
}

describe('MessageRouter', () => {
  // A plain loop keeps each full title selectable; `it.each` truncates long `$title` names.
  for (const { title, message, callback, args } of DISPATCH_VARIANTS) {
    it(title, async () => {
      const cb = createCallbacks();
      const router = new MessageRouter(cb);

      await router.handleMessage(message);

      expect(cb[callback]).toHaveBeenCalledExactlyOnceWith(...args);
      expect(otherCalledCallbacks(cb, [callback])).toEqual([]);
    });
  }

  it('dispatches regular, forced, and status-check restart messages', async () => {
    const cb = createCallbacks();
    const router = new MessageRouter(cb);

    await router.handleMessage({ type: 'server/restart' });
    await router.handleMessage({ type: 'server/restart', payload: { force: true } });
    await router.handleMessage({ type: 'server/restart/check', payload: { checkId: 7 } });

    expect(cb.restartServer).toHaveBeenNthCalledWith(1, false);
    expect(cb.restartServer).toHaveBeenNthCalledWith(2, true);
    expect(cb.checkServerRestart).toHaveBeenCalledWith(7);
  });

  it('preserves sent attachment ownership through parsing and dispatch', async () => {
    const cb = createCallbacks();
    const router = new MessageRouter(cb);
    const clear = parseWebviewMessage({
      type: 'files/clear',
      payload: { sentSessionId: 'session-1' },
    });
    const remove = parseWebviewMessage({
      type: 'files/remove',
      payload: { path: '/tmp/health.har', sentSessionId: 'session-1' },
    });
    expect(clear).not.toBeNull();
    expect(remove).not.toBeNull();
    await router.handleMessage(clear!);
    await router.handleMessage(remove!);
    expect(cb.clearContextFiles).toHaveBeenCalledWith('session-1');
    expect(cb.removeContextFile).toHaveBeenCalledWith('/tmp/health.har', 'session-1');
  });

  it('logs error when callback throws', async () => {
    const cb = createCallbacks();
    (cb.ready as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('boom'));
    const router = new MessageRouter(cb);
    await router.handleMessage({ type: 'ready' });
    expect(mocks.logger.error).toHaveBeenCalledWith(
      expect.stringContaining('handleMessage(ready) failed: boom')
    );
  });
});

type DispatchExpectation = {
  callback: keyof MessageRouterCallbacks;
  args: unknown[];
};

/**
 * The callback each protocol type must reach, with the exact arguments it must
 * forward. Keyed by message type so the `Record` fails to typecheck until a
 * newly added type is routed here too. Two handlers with the same signature
 * would still typecheck if their cases were swapped, so each case also asserts
 * that no other callback fired.
 */
const DISPATCH_EXPECTATIONS = {
  'dictation/request': [
    { callback: 'requestDictation', args: [{ requestId: 'dictation-1', action: 'start' }] },
  ],
  ready: [{ callback: 'ready', args: [undefined] }],
  'context/request': [{ callback: 'requestContext', args: [] }],
  'providers/refresh': [{ callback: 'refreshProviders', args: [] }],
  'providers/auth-changed': [{ callback: 'providerAuthChanged', args: [] }],
  'terminal-selection/clear': [{ callback: 'clearTerminalSelection', args: [] }],
  'files/clear': [
    { callback: 'clearContextFiles', args: [undefined] },
    { callback: 'notifyContextFilesChanged', args: [] },
  ],
  'files/pick': [{ callback: 'pickFiles', args: [] }],
  'webview/reload': [{ callback: 'reloadWebview', args: [] }],
  'vscode/open-folder': [{ callback: 'openFolder', args: [] }],
  'vscode/show-output': [{ callback: 'showOutput', args: [] }],
  'schedules/open': [{ callback: 'openSchedules', args: [] }],
  'quota-continuation/update': [
    {
      callback: 'updateQuotaContinuation',
      args: [{ sessionId: 'session-1', messageId: 'msg-1', resetAt: null }],
    },
  ],
  'chat/new-editor': [{ callback: 'openNewEditor', args: [] }],
  'chat/new-window': [{ callback: 'openNewWindow', args: [] }],
  'window-chat-theme/set-reversed': [], // Consumed by the owning WebviewSession.
  'starters/watch': [], // Bound to the owning WebviewSession's document.
  'workspace/select': [
    { callback: 'selectWorkspace', args: [{ path: '/workspace', requestId: 7 }] },
  ],
  'commands/state': [
    {
      callback: 'updateCommandState',
      args: [
        true,
        false,
        { providerID: 'anthropic', modelID: 'claude-opus-5' },
        'session-1',
        undefined,
        { canNavigateBack: false, canNavigateForward: false },
      ],
    },
  ],
  'session/seen': [{ callback: 'acknowledgeSessionSeen', args: ['session-1'] }],
  'session/open-transferred': [{ callback: 'openTransferredSession', args: ['session-1'] }],
  'session-read-state/update': [{ callback: 'updateSessionReadState', args: ['session-1', 100] }],
  'webview/focus': [{ callback: 'setWebviewFocus', args: [true] }],
  'permission/reveal': [{ callback: 'revealPermission', args: ['permission-1'] }],
  'providers/watch': [{ callback: 'setProviderWatchActive', args: [true] }],
  'terminal/run': [{ callback: 'runInTerminal', args: ['opencode auth login', 'OpenCode'] }],
  'session/open-in-editor': [
    {
      callback: 'openSessionInEditor',
      args: [
        'session-1',
        'Session',
        { providerID: 'anthropic', modelID: 'claude-opus-5' },
        'root-1',
      ],
    },
  ],
  'session/open-in-sidebar': [{ callback: 'openSessionInSidebar', args: ['session-1'] }],
  'session/open-in-opencode': [{ callback: 'openSessionInOpenCode', args: ['session-1'] }],
  'session/import-v1': [{ callback: 'importLegacySession', args: ['session-1', '/workspace'] }],
  'editor/route-changed': [
    { callback: 'editorRouteChanged', args: [{ type: 'session', sessionId: 'session-1' }] },
  ],
  'connection-notices/dismiss': [{ callback: 'dismissConnectionNotice', args: ['slow'] }],
  'connection-notices/report': [
    {
      callback: 'reportConnection',
      args: [
        {
          canShow: true,
          reconnecting: false,
          slowRequests: [{ method: 'GET', path: '/session/status', startedAt: 1_700_000_000_000 }],
        },
      ],
    },
  ],
  'session-model/update': [
    {
      callback: 'updateSessionModel',
      args: [
        { sessionId: 'session-1', model: { providerID: 'anthropic', modelID: 'claude-opus-5' } },
      ],
    },
  ],
  'session-models/migrate': [
    {
      callback: 'migrateSessionModels',
      args: [{ models: { 'session-1': { providerID: 'anthropic', modelID: 'claude-opus-5' } } }],
    },
  ],
  'session-plan-state/update': [
    {
      callback: 'updateSessionPlanState',
      args: [{ sessionId: 'session-1', skippedAt: 1_700_000_000_000, agent: 'plan' }],
    },
  ],
  'session-unread-state/update': [
    {
      callback: 'updateSessionUnreadState',
      args: [{ sessionId: 'session-1', kind: 'completed', unread: true }],
    },
  ],
  'model-preferences/update': [
    {
      callback: 'updateModelPreferences',
      args: [VALID_WEBVIEW_MESSAGES['model-preferences/update'].payload],
    },
  ],
  'model-preferences/migrate': [
    {
      callback: 'migrateModelPreferences',
      args: [VALID_WEBVIEW_MESSAGES['model-preferences/migrate'].payload],
    },
  ],
  'session/export': [{ callback: 'exportSession', args: ['session-1'] }],
  'usage/report': [{ callback: 'generateUsageReport', args: [true] }],
  'usage/session-report': [{ callback: 'generateSessionUsageReport', args: ['session-1'] }],
  'vscode/open-settings': [{ callback: 'openSettings', args: ['varro.server'] }],
  'vscode/mermaid-preview': [{ callback: 'setMermaidPreviewOpen', args: [true] }],
  'server/restart': [{ callback: 'restartServer', args: [true] }],
  'server/setup': [{ callback: 'setupServer', args: ['choose'] }],
  'server/restart/check': [{ callback: 'checkServerRestart', args: [3] }],
  'files/drop': [{ callback: 'handleDroppedPaths', args: [['/workspace/a.ts']] }],
  'files/drop-content': [
    { callback: 'handleDroppedContent', args: [[{ name: 'a.txt', content: 'YQ==', size: 1 }]] },
  ],
  'pdfs/store': [{ callback: 'storePdf', args: [VALID_WEBVIEW_MESSAGES['pdfs/store'].payload] }],
  'images/store': [
    { callback: 'storeImage', args: [{ id: 'image-1', name: 'a.png', content: 'YQ==', size: 1 }] },
  ],
  'images/release': [
    {
      callback: 'releaseImages',
      args: [{ paths: ['/tmp/a.png'], deferred: false, sessionId: 'session-1' }],
    },
  ],
  'composer/images-update': [{ callback: 'updateDraftImages', args: [{ images: [] }] }],
  'composer/draft-select': [
    { callback: 'handleDraftMessage', args: [VALID_WEBVIEW_MESSAGES['composer/draft-select']] },
  ],
  'composer/draft-commit': [
    { callback: 'handleDraftMessage', args: [VALID_WEBVIEW_MESSAGES['composer/draft-commit']] },
  ],
  'files/remove': [{ callback: 'removeContextFile', args: ['/workspace/a.ts', undefined] }],
  'queued-messages/update': [
    {
      callback: 'updateQueuedMessages',
      args: [VALID_WEBVIEW_MESSAGES['queued-messages/update'].payload],
    },
  ],
  'queued-messages/claim': [
    {
      callback: 'claimQueuedMessage',
      args: [{ requestId: 7, itemId: 'queued-1', sessionId: 'session-1', mode: 'steer' }],
    },
  ],
  'queued-messages/release': [
    {
      callback: 'releaseQueuedMessage',
      args: [{ itemId: 'queued-1', sessionId: 'session-1', lease: 4 }],
    },
  ],
  'recovery/interrupted-sessions-ack': [
    {
      callback: 'acknowledgeInterruptedSessions',
      args: [{ claimId: 2, consumedSessionIds: ['session-1'] }],
    },
  ],
  'permission-mode/update': [
    { callback: 'updatePermissionMode', args: [{ sessionId: 'session-1', mode: 'auto' }] },
  ],
  'permission-modes/migrate': [
    { callback: 'migratePermissionModes', args: [{ modes: { 'session-1': 'full' } }] },
  ],
  'files/search': [{ callback: 'searchFiles', args: [5, 'src', 20] }],
  'database/attach': [],
  'file/read': [{ callback: 'readContextFile', args: ['/workspace/a.ts'] }],
  'vscode/open': [{ callback: 'openPath', args: [{ path: '/workspace/a.ts', line: 12 }] }],
  'vscode/open-text': [
    {
      callback: 'openText',
      args: [{ content: 'output', title: 'Tool output', language: 'plaintext' }],
    },
  ],
  'vscode/open-external': [{ callback: 'openExternal', args: ['https://example.com'] }],
  'config/update': [
    {
      callback: 'updateConfig',
      args: [{ desktopSessionPaneSide: 'right', defaultPermissionMode: 'auto' }],
    },
  ],
  'api/request': [
    { callback: 'handleApiRequest', args: [{ id: 1, method: 'GET', path: '/session' }] },
  ],
  'api/cancel': [{ callback: 'cancelApiRequest', args: [{ id: 1, cancelKey: 'session-1' }] }],
  'session/send-pending': [{ callback: 'trackPrompt', args: ['msg_one', true, 'msg_previous'] }],
  'ralph/start': [
    { callback: 'handleRalphMessage', args: [VALID_WEBVIEW_MESSAGES['ralph/start']] },
  ],
  'ralph/stop': [{ callback: 'handleRalphMessage', args: [VALID_WEBVIEW_MESSAGES['ralph/stop']] }],
  'ralph/pause': [
    { callback: 'handleRalphMessage', args: [VALID_WEBVIEW_MESSAGES['ralph/pause']] },
  ],
  'ralph/resume': [
    { callback: 'handleRalphMessage', args: [VALID_WEBVIEW_MESSAGES['ralph/resume']] },
  ],
  'ralph/update-model': [
    { callback: 'handleRalphMessage', args: [VALID_WEBVIEW_MESSAGES['ralph/update-model']] },
  ],
  'ralph/sync': [{ callback: 'handleRalphMessage', args: [VALID_WEBVIEW_MESSAGES['ralph/sync']] }],
  'promptCache/sync': [
    { callback: 'handlePromptCacheMessage', args: [VALID_WEBVIEW_MESSAGES['promptCache/sync']] },
  ],
  'promptCache/samples': [
    { callback: 'handlePromptCacheMessage', args: [VALID_WEBVIEW_MESSAGES['promptCache/samples']] },
  ],
  log: [{ callback: 'log', args: [{ msg: 'hello', level: 'warn' }] }],
} as const satisfies Record<WebviewMessage['type'], readonly DispatchExpectation[]>;

describe('MessageRouter dispatch table', () => {
  const entries = Object.entries(DISPATCH_EXPECTATIONS) as Array<
    [WebviewMessage['type'], readonly DispatchExpectation[]]
  >;

  it('routes every accepted webview message type', () => {
    expect(entries.map(([type]) => type).toSorted()).toEqual(
      Object.keys(WEBVIEW_MESSAGE_TYPES).toSorted()
    );
  });

  for (const [type, expected] of entries) {
    it(`routes ${type} to ${expected.map((entry) => entry.callback).join(' and ')}`, async () => {
      const cb = createCallbacks();
      const router = new MessageRouter(cb);

      await router.handleMessage(VALID_WEBVIEW_MESSAGES[type]);

      for (const { callback, args } of expected) {
        expect(cb[callback]).toHaveBeenCalledTimes(1);
        expect(cb[callback]).toHaveBeenCalledWith(...args);
      }
      // A swapped case still typechecks whenever two handlers share a
      // signature, so assert the negative side too.
      expect(
        otherCalledCallbacks(
          cb,
          expected.map((entry) => entry.callback)
        )
      ).toEqual([]);
    });
  }
});
