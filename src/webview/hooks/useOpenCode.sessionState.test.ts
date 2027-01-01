import { flush as flushSolid, createEffect, createRoot } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { describe, expect, it, vi } from 'vitest';
import type { ServerEventPropertiesByName } from '../../shared/opencode-types';
import { SESSION_RESUME_PROMPT } from '../../shared/session-pauses';
import type { MessageEntry, Part, Session, UserMessage } from '../types';
import {
  assistantMessage,
  captureBridgeHandler,
  captureServerEventHandlers,
  getBridgeMocks,
  getClientMocks,
  loadAndMountUseOpenCode,
  loadModules,
  mountUseOpenCode,
  session,
  userMessage,
  waitFor,
} from './useOpenCode.test-support';
import { deferred, fixture } from '../test-fixtures';
import { PLAN_IMPLEMENTATION_PROMPT } from '../lib/plan-implementation';

const clientMocks = getClientMocks();

function userEntry(id: string, sessionId = 'session-1') {
  const info = userMessage(id);
  info.sessionID = sessionId;
  return { info, parts: [] };
}

function taskAnchorEntry(
  childSessionId: string,
  ownerSessionId = 'session-1',
  messageId = 'parent-task',
  parentMessageId = 'parent-user'
): MessageEntry {
  const info = assistantMessage(messageId, parentMessageId);
  info.sessionID = ownerSessionId;
  info.time = { created: 2, completed: 3 };
  const part: Part = {
    id: `${messageId}-part`,
    sessionID: ownerSessionId,
    messageID: info.id,
    type: 'tool',
    callID: `${messageId}-call`,
    tool: 'task',
    state: {
      status: 'completed',
      input: { description: 'Inspect the repo' },
      output: 'Done',
      title: 'Inspect the repo',
      metadata: { sessionId: childSessionId },
      time: { start: 2, end: 3 },
    },
  };
  return { info, parts: [part] };
}

function mockRuntimeBootstrap() {
  clientMocks.health.mockResolvedValue({ healthy: true, version: '1.0.0' });
  clientMocks.sessionList.mockResolvedValue([]);
  clientMocks.agentList.mockResolvedValue([]);
  clientMocks.providerList.mockResolvedValue({ providers: [], default: {} });
  clientMocks.questionList.mockResolvedValue([]);
  clientMocks.sessionStatus.mockResolvedValue({});
}

/** Loads fresh modules, then the message-window store from the same module reset. */
async function loadModulesWithMessageWindow() {
  const modules = await loadModules();
  flushSolid();
  const messageWindow = await import('../lib/message-window');
  flushSolid();
  return { ...modules, messageWindow };
}

describe('useOpenCode session state flows', () => {
  it('follows an active worktree chat back to the project without reopening it manually', async () => {
    const bridge = captureBridgeHandler();
    mockRuntimeBootstrap();
    const moved = {
      ...session(),
      version: '2',
      directory: '/worktrees/feature',
      transfer: { originDirectory: '/repo', available: true },
    };
    const returned = { ...moved, directory: '/repo' };
    const messages = [userEntry('retained-prompt')];
    clientMocks.sessionList.mockResolvedValue([moved]);
    clientMocks.sessionActivate.mockResolvedValue(moved);
    clientMocks.sessionGet.mockResolvedValue(moved);
    clientMocks.sessionMessages.mockResolvedValue(messages);
    // SAFETY: The fixture supplies the project's context, not the worktree execution directory.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      editorContext: {
        workspacePath: '/repo',
        workspaceFolders: [{ name: 'Repo', path: '/repo' }],
        activeFile: null,
        selection: null,
        diagnostics: [],
      },
    };
    const { stateModule, dispose } = await loadAndMountUseOpenCode();
    try {
      stateModule.setState(storePath('sessions', [moved]));
      flushSolid();
      stateModule.setState(storePath('activeSessionId', moved.id));
      flushSolid();
      stateModule.setState(storePath('messages', messages));
      flushSolid();
      expect(stateModule.state.activeSessionId).toBe(moved.id);
      expect(stateModule.state.sessions.find((entry) => entry.id === moved.id)?.directory).toBe(
        moved.directory
      );
      stateModule.setInputText('Keep this draft');
      flushSolid();
      clientMocks.sessionGet.mockClear().mockImplementation(async (_id, options) => {
        if (options?.directory !== '/repo') throw new Error('404 Session not found');
        return returned;
      });
      clientMocks.sessionMessages.mockClear().mockImplementation(async (_id, options) => {
        if (options?.directory !== '/repo') throw new Error('404 Session not found');
        return messages;
      });
      clientMocks.sessionList.mockResolvedValue([returned]);
      bridge.send({
        type: 'session/transferred',
        payload: { sessionId: moved.id, directory: '/repo', available: true },
      });
      flushSolid();
      await waitFor(() => {
        flushSolid();
        expect(stateModule.state.messagesLoading).toBe(false);
        expect(clientMocks.sessionGet).toHaveBeenCalledWith(moved.id, { directory: '/repo' });
      });
      expect(clientMocks.sessionMessages).toHaveBeenCalledWith(
        moved.id,
        expect.objectContaining({ directory: '/repo' })
      );
      expect(stateModule.error()).toBeNull();
      expect(stateModule.state.activeSessionId).toBe(moved.id);
      expect(stateModule.state.messages).toEqual(messages);
      expect(stateModule.inputText()).toBe('Keep this draft');
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('shows a recovery message when activating a session in a deleted worktree fails startup', async () => {
    mockRuntimeBootstrap();
    const stale = { ...session('stale'), directory: '/worktrees/deleted' };
    clientMocks.sessionList.mockResolvedValue([stale]);
    clientMocks.sessionActivate.mockRejectedValue(new Error('404 Location not found'));
    // SAFETY: The fixture supplies the project's context, not the deleted worktree directory.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      editorContext: {
        workspacePath: '/repo',
        workspaceFolders: [{ name: 'Repo', path: '/repo' }],
        activeFile: null,
        selection: null,
        diagnostics: [],
      },
    };
    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    try {
      stateModule.setState(storePath('sessions', [stale]));
      flushSolid();
      await hookModule.selectSession(stale.id, {
        directory: stale.directory,
        reportActivationError: false,
        throwOnLoadFailure: true,
      });
      flushSolid();
      expect(clientMocks.sessionActivate).toHaveBeenCalledWith(
        stale.id,
        stale.directory,
        expect.anything()
      );
      expect(stateModule.error()).toContain('Workspace folder unavailable: /worktrees/deleted');
      expect(stateModule.state.messagesLoading).toBe(false);
      expect(clientMocks.sessionMessages).not.toHaveBeenCalled();
    } finally {
      flushSolid();
    }
  });

  it('keeps an active chat moved to a closed worktree read-only', async () => {
    const bridge = captureBridgeHandler();
    mockRuntimeBootstrap();
    const current = { ...session(), version: '2', directory: '/repo' };
    const moved = {
      ...current,
      directory: '/worktrees/feature',
      transfer: { originDirectory: '/repo', available: false },
    };
    const messages = [userEntry('retained-prompt')];
    clientMocks.sessionList.mockResolvedValue([current]);
    clientMocks.sessionGet.mockResolvedValue(moved);
    clientMocks.sessionMessages.mockResolvedValue(messages);
    // SAFETY: The fixture supplies the project's context; the worktree is not open in any window.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      editorContext: {
        workspacePath: '/repo',
        workspaceFolders: [{ name: 'Repo', path: '/repo' }],
        activeFile: null,
        selection: null,
        diagnostics: [],
      },
    };
    const { stateModule, dispose } = await loadAndMountUseOpenCode();
    try {
      stateModule.setState(storePath('sessions', [current]));
      stateModule.setState(storePath('activeSessionId', current.id));
      stateModule.setState(storePath('messages', messages));
      flushSolid();
      clientMocks.sessionActivate.mockClear();
      clientMocks.sessionList.mockResolvedValue([moved]);
      bridge.send({
        type: 'session/transferred',
        payload: { sessionId: current.id, directory: '/worktrees/feature', available: false },
      });
      flushSolid();
      await waitFor(() => {
        flushSolid();
        expect(stateModule.state.messagesLoading).toBe(false);
        expect(clientMocks.sessionGet).toHaveBeenCalledWith(current.id, {
          directory: '/worktrees/feature',
        });
      });
      expect(clientMocks.sessionActivate).not.toHaveBeenCalled();
      expect(stateModule.state.activeSessionId).toBe(current.id);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('reopens a persisted transferred session read-only without activating its closed folder', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    const moved = {
      ...session('moved'),
      directory: '/outside',
      transfer: { originDirectory: '/repo', available: false },
    };
    stateModule.setState(storePath('sessions', [moved]));
    flushSolid();
    clientMocks.sessionGet.mockResolvedValue(moved);
    clientMocks.sessionMessages.mockResolvedValue([userEntry('old-prompt', 'moved')]);
    await hookModule.selectSession('moved', { directory: '/outside' });
    flushSolid();
    expect(clientMocks.sessionActivate).not.toHaveBeenCalled();
    expect(stateModule.state.activeSessionId).toBe('moved');
    expect(stateModule.state.messages[0]?.info.id).toBe('old-prompt');
  });

  it('does not open a replacement chat when deleting the active session in the sessions list', async () => {
    const { stateModule, hookModule } = await loadModules();
    const remaining = session('session-2');
    stateModule.setState(storePath('sessions', [session(), remaining]));
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    stateModule.setPersistentShowSessionPicker(true);
    flushSolid();

    await hookModule.deleteSession('session-1');
    flushSolid();

    expect(stateModule.state.sessions.map((item) => item.id)).toEqual([remaining.id]);
    expect(stateModule.state.activeSessionId).toBeNull();
    expect(stateModule.showSessionPicker()).toBe(true);
    expect(clientMocks.sessionActivate).not.toHaveBeenCalled();
    expect(clientMocks.sessionMessages).not.toHaveBeenCalled();
  });

  it('closes the session picker and settings panels when the host opens a session', async () => {
    const bridge = captureBridgeHandler();
    mockRuntimeBootstrap();
    clientMocks.sessionGet.mockResolvedValue(session('session-1'));
    clientMocks.sessionMessages.mockResolvedValue([]);

    const { stateModule, dispose } = await loadAndMountUseOpenCode();

    try {
      stateModule.setShowSessionPicker(true);
      stateModule.setShowPermissionSettings(true);
      stateModule.setShowMcpSettings(true);
      flushSolid();

      bridge.send({
        type: 'command/open-session',
        payload: { sessionId: 'session-1' },
      });
      flushSolid();

      expect(stateModule.showSessionPicker()).toBe(false);
      expect(stateModule.showPermissionSettings()).toBe(false);
      expect(stateModule.showMcpSettings()).toBe(false);
      expect(stateModule.state.activeSessionId).toBe('session-1');
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('reopens the loaded active chat in place and lands at its bottom immediately', async () => {
    const bridge = captureBridgeHandler();
    mockRuntimeBootstrap();
    clientMocks.sessionGet.mockResolvedValue(session('session-1'));
    clientMocks.sessionMessages.mockResolvedValue([userEntry('prompt')]);

    const { stateModule, hookModule, dispose } = await loadAndMountUseOpenCode();
    const requests: Array<{ targetMessageId?: string; immediate?: boolean }> = [];
    const stopListening = stateModule.onBeforeMessageListScrollToBottom(
      (targetMessageId, options) =>
        requests.push({ targetMessageId, immediate: options?.immediate })
    );

    try {
      await hookModule.selectSession('session-1');
      flushSolid();
      expect(stateModule.state.messages[0]?.info.id).toBe('prompt');
      const loads = clientMocks.sessionMessages.mock.calls.length;
      requests.length = 0;
      stateModule.setShowSessionPicker(true);
      flushSolid();

      bridge.send({ type: 'command/open-session', payload: { sessionId: 'session-1' } });
      flushSolid();

      expect(stateModule.showSessionPicker()).toBe(false);
      expect(stateModule.state.messagesLoading).toBe(false);
      expect(stateModule.state.messages[0]?.info.id).toBe('prompt');
      expect(clientMocks.sessionMessages).toHaveBeenCalledTimes(loads);
      expect(requests).toEqual([{ targetMessageId: undefined, immediate: true }]);
    } finally {
      stopListening();
      dispose();
      flushSolid();
    }
  });

  it.each([
    ['its own directory', '/worktrees/feature'],
    ['the workspace folder', '/repo'],
  ])('reopens the loaded active worktree chat in place from %s', async (_label, directory) => {
    const bridge = captureBridgeHandler();
    mockRuntimeBootstrap();
    const worktree = { ...session('session-1'), directory: '/worktrees/feature' };
    clientMocks.sessionActivate.mockResolvedValue(worktree);
    clientMocks.sessionGet.mockResolvedValue(worktree);
    clientMocks.sessionMessages.mockResolvedValue([userEntry('prompt')]);
    // SAFETY: The fixture supplies the project context, not the worktree directory.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      editorContext: {
        workspacePath: '/repo',
        workspaceFolders: [{ name: 'Repo', path: '/repo' }],
        activeFile: null,
        selection: null,
        diagnostics: [],
      },
    };

    const { stateModule, hookModule, dispose } = await loadAndMountUseOpenCode();
    const requests: Array<{ targetMessageId?: string; immediate?: boolean }> = [];
    const stopListening = stateModule.onBeforeMessageListScrollToBottom(
      (targetMessageId, options) =>
        requests.push({ targetMessageId, immediate: options?.immediate })
    );

    try {
      // A worktree outside the open folders reaches the view through the session catalog.
      stateModule.setState(storePath('sessions', [worktree]));
      flushSolid();
      await hookModule.selectSession('session-1', { directory: '/worktrees/feature' });
      flushSolid();
      const loads = clientMocks.sessionMessages.mock.calls.length;
      clientMocks.sessionActivate.mockClear();
      requests.length = 0;
      stateModule.setShowSessionPicker(true);
      flushSolid();

      bridge.send({
        type: 'command/open-session',
        payload: { sessionId: 'session-1', directory },
      });
      flushSolid();

      expect(stateModule.showSessionPicker()).toBe(false);
      expect(stateModule.state.messages[0]?.info.id).toBe('prompt');
      expect(clientMocks.sessionMessages).toHaveBeenCalledTimes(loads);
      expect(clientMocks.sessionActivate).not.toHaveBeenCalled();
      expect(requests).toEqual([{ targetMessageId: undefined, immediate: true }]);
    } finally {
      stopListening();
      dispose();
      flushSolid();
    }
  });

  it('keeps a cross-root selection alive through its activation context update', async () => {
    const bridge = captureBridgeHandler();
    mockRuntimeBootstrap();
    const siblingSession = { ...session('session-b'), directory: '/repo-b' };
    const siblingMessage = userEntry('message-b', 'session-b');
    clientMocks.sessionGet.mockResolvedValue(siblingSession);
    clientMocks.sessionMessages.mockResolvedValue([siblingMessage]);
    clientMocks.sessionActivate.mockImplementation(async () => {
      bridge.send({
        type: 'context/update',
        payload: {
          workspacePath: '/repo-b',
          workspaceFolders: [
            { name: 'Repo A', path: '/repo-a' },
            { name: 'Repo B', path: '/repo-b' },
          ],
          activeFile: null,
          selection: null,
          diagnostics: [],
        },
      });
      return siblingSession;
    });
    // SAFETY: The fixture provides the initial context snapshot read by the runtime.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      editorContext: {
        workspacePath: '/repo-a',
        workspaceFolders: [
          { name: 'Repo A', path: '/repo-a' },
          { name: 'Repo B', path: '/repo-b' },
        ],
        activeFile: null,
        selection: null,
        diagnostics: [],
      },
    };

    const { stateModule, hookModule, dispose } = await loadAndMountUseOpenCode();

    try {
      stateModule.setState(storePath('sessions', [siblingSession]));
      flushSolid();

      await hookModule.selectSession('session-b', { directory: '/repo-b' });
      flushSolid();

      expect(clientMocks.sessionActivate).toHaveBeenCalledWith(
        'session-b',
        '/repo-b',
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      );
      expect(stateModule.state.editorContext.workspacePath).toBe('/repo-b');
      expect(stateModule.state.activeSessionId).toBe('session-b');
      expect(stateModule.state.messages).toEqual([siblingMessage]);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('keeps a new-chat draft when a pending cross-root activation finishes', async () => {
    mockRuntimeBootstrap();
    const siblingSession = { ...session('session-b'), directory: '/repo-b' };
    const activation = deferred<typeof siblingSession>();
    clientMocks.sessionActivate.mockReturnValue(activation.promise);
    clientMocks.sessionGet.mockResolvedValue(siblingSession);
    clientMocks.sessionMessages.mockResolvedValue([userEntry('message-b', 'session-b')]);
    // SAFETY: The fixture provides the initial context snapshot read by the runtime.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      editorContext: {
        workspacePath: '/repo-a',
        workspaceFolders: [
          { name: 'Repo A', path: '/repo-a' },
          { name: 'Repo B', path: '/repo-b' },
        ],
        activeFile: null,
        selection: null,
        diagnostics: [],
      },
    };

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    const { startNewChatDraft } = await import('../lib/new-chat-draft');
    flushSolid();
    stateModule.setState(storePath('sessions', [siblingSession]));
    flushSolid();

    const selection = hookModule.selectSession('session-b', { directory: '/repo-b' });
    await waitFor(() => expect(clientMocks.sessionActivate).toHaveBeenCalledOnce());
    flushSolid();

    expect(stateModule.state.pendingSessionSelectionId).toBe('session-b');
    expect(stateModule.state.messagesLoading).toBe(true);

    startNewChatDraft();
    flushSolid();
    expect(stateModule.state.pendingSessionSelectionId).toBeNull();
    activation.resolve(siblingSession);
    flushSolid();
    await selection;
    flushSolid();

    expect(stateModule.state.activeSessionId).toBeNull();
    expect(stateModule.state.messages).toEqual([]);
    expect(clientMocks.sessionGet).not.toHaveBeenCalled();
  });

  it('does not surface a best-effort restoration activation failure', async () => {
    const siblingSession = { ...session('session-b'), directory: '/repo-b' };
    clientMocks.sessionActivate.mockRejectedValue(
      new Error('Workspace directory is not an open workspace folder')
    );
    // SAFETY: The fixture provides the initial context snapshot read by the runtime.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      editorContext: {
        workspacePath: '/repo-a',
        workspaceFolders: [{ name: 'Repo A', path: '/repo-a' }],
        activeFile: null,
        selection: null,
        diagnostics: [],
      },
    };

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.setState(storePath('sessions', [siblingSession]));
    flushSolid();

    await hookModule.selectSession('session-b', {
      directory: '/repo-b',
      reportActivationError: false,
    });
    flushSolid();

    expect(clientMocks.sessionActivate).toHaveBeenCalledOnce();
    expect(stateModule.error()).toBeNull();
    expect(stateModule.state.activeSessionId).toBeNull();
  });

  it('does not reactivate an explicitly scoped session in the current workspace', async () => {
    const localSession = { ...session('session-a'), directory: '/repo-a' };
    clientMocks.sessionGet.mockResolvedValue(localSession);
    clientMocks.sessionMessages.mockResolvedValue([]);
    // SAFETY: The fixture provides the initial context snapshot read by the runtime.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      editorContext: {
        workspacePath: '/repo-a',
        workspaceFolders: [{ name: 'Repo A', path: '/repo-a' }],
        activeFile: null,
        selection: null,
        diagnostics: [],
      },
    };

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.setState(storePath('sessions', [localSession]));
    flushSolid();

    await hookModule.selectSession('session-a', { directory: '/repo-a' });
    flushSolid();

    expect(clientMocks.sessionActivate).not.toHaveBeenCalled();
    expect(stateModule.state.activeSessionId).toBe('session-a');
  });

  it('preserves the active chat when only workspace folder membership changes', async () => {
    const bridge = captureBridgeHandler();
    mockRuntimeBootstrap();
    const siblingSession = { ...session('session-b'), directory: '/repo-b' };
    const siblingMessage = userEntry('message-b', 'session-b');
    clientMocks.sessionGet.mockResolvedValue(siblingSession);
    clientMocks.sessionMessages.mockResolvedValue([siblingMessage]);
    clientMocks.sessionActivate.mockResolvedValue(siblingSession);
    // SAFETY: The fixture provides the initial context snapshot read by the runtime.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      editorContext: {
        workspacePath: '/repo-a',
        workspaceFolders: [
          { name: 'Repo A', path: '/repo-a' },
          { name: 'Repo B', path: '/repo-b' },
        ],
        activeFile: null,
        selection: null,
        diagnostics: [],
      },
    };

    const { stateModule, hookModule, dispose } = await loadAndMountUseOpenCode();

    try {
      stateModule.setState(storePath('sessions', [siblingSession]));
      flushSolid();
      await hookModule.selectSession('session-b', { directory: '/repo-b' });
      flushSolid();
      clientMocks.sessionList.mockResolvedValue([siblingSession]);
      bridge.send({
        type: 'context/update',
        payload: {
          workspacePath: '/repo-a',
          workspaceFolders: [
            { name: 'Repo A', path: '/repo-a' },
            { name: 'Repo B', path: '/repo-b' },
            { name: 'Repo C', path: '/repo-c' },
          ],
          activeFile: null,
          selection: null,
          diagnostics: [],
        },
      });
      flushSolid();

      expect(stateModule.state.activeSessionId).toBe('session-b');
      expect(stateModule.state.messages).toEqual([siblingMessage]);
    } finally {
      dispose();
      flushSolid();
    }
  });

  // Issue #87: the aborted activation no longer owned its loading state, so nothing cleared it.
  it('stops loading when a folder change cancels a cross-folder session switch', async () => {
    const bridge = captureBridgeHandler();
    mockRuntimeBootstrap();
    const folders = [
      { name: 'Repo A', path: '/repo-a' },
      { name: 'Repo B', path: '/repo-b' },
    ];
    const siblingSession = { ...session('session-b'), directory: '/repo-b' };
    const activation = deferred<typeof siblingSession>();
    clientMocks.sessionActivate.mockReturnValue(activation.promise);
    // SAFETY: The fixture provides the initial context snapshot read by the runtime.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      editorContext: {
        workspacePath: '/repo-a',
        workspaceFolders: folders,
        activeFile: null,
        selection: null,
        diagnostics: [],
      },
    };

    const { stateModule, hookModule, dispose } = await loadAndMountUseOpenCode();

    try {
      stateModule.setState(storePath('sessions', [siblingSession]));
      flushSolid();
      const selection = hookModule.selectSession('session-b', { directory: '/repo-b' });
      flushSolid();
      expect(stateModule.state.pendingSessionSelectionId).toBe('session-b');
      expect(stateModule.state.messagesLoading).toBe(true);

      bridge.send({
        type: 'context/update',
        payload: {
          workspacePath: '/repo-a',
          workspaceFolders: [...folders, { name: 'Repo C', path: '/repo-c' }],
          activeFile: null,
          selection: null,
          diagnostics: [],
        },
      });
      activation.resolve(siblingSession);
      await selection;
      flushSolid();

      expect(stateModule.state.pendingSessionSelectionId).toBeNull();
      expect(stateModule.state.messagesLoading).toBe(false);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('keeps the chat connected when the event stream is degraded', async () => {
    const bridge = captureBridgeHandler();

    clientMocks.health.mockResolvedValue({ healthy: true, version: '1.0.0' });
    clientMocks.sessionList.mockResolvedValue([]);
    clientMocks.agentList.mockResolvedValue([]);
    clientMocks.providerList.mockResolvedValue({ providers: [], default: {} });
    clientMocks.questionList.mockResolvedValue([]);

    const { stateModule, dispose } = await loadAndMountUseOpenCode();

    try {
      bridge.send({
        type: 'server/status',
        payload: { state: 'running', url: 'http://127.0.0.1:4096', eventStream: 'degraded' },
      });
      flushSolid();
      await Promise.resolve();
      flushSolid();
      await Promise.resolve();
      flushSolid();

      expect(stateModule.state.serverStatus).toMatchObject({
        state: 'running',
        eventStream: 'degraded',
      });
      expect(clientMocks.health).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('recovers V2 completion when idle overtakes the first history read for the assistant', async () => {
    const handlers = captureServerEventHandlers();
    mockRuntimeBootstrap();
    const prompt = userEntry('prompt');
    const info = assistantMessage('answer', prompt.info.id);
    const sessionID = info.sessionID;
    const part: Part = {
      id: 'answer-text',
      type: 'text',
      sessionID,
      messageID: info.id,
      text: 'Checks passed.',
    };
    const firstRead = deferred<MessageEntry[]>();
    clientMocks.sessionGet.mockResolvedValue(session(sessionID));
    clientMocks.sessionMessages
      .mockReturnValueOnce(firstRead.promise)
      .mockResolvedValue([
        prompt,
        { info: { ...info, time: { created: 2, completed: 8 }, finish: 'stop' }, parts: [part] },
      ]);
    const { stateModule, dispose } = await loadAndMountUseOpenCode();
    try {
      await waitFor(() => expect(handlers.has('session.status')).toBe(true));
      stateModule.setState(storePath('sessions', [session(sessionID)]));
      stateModule.setState(storePath('activeSessionId', sessionID));
      stateModule.replaceMessages([prompt]);
      flushSolid();
      const step = { sessionID, assistantMessageID: info.id, executionContinues: true };
      const text = { sessionID, assistantMessageID: info.id, textID: part.id };
      let seq = 0;
      const emit = <T extends keyof ServerEventPropertiesByName>(
        type: T,
        properties: ServerEventPropertiesByName[T]
      ) => {
        const event = {
          seq: type.endsWith('.delta') || type === 'session.status' ? undefined : ++seq,
          properties,
        };
        handlers.get(type)!(event);
        flushSolid();
      };
      emit('session.next.step.started', step);
      await waitFor(() => expect(clientMocks.sessionMessages).toHaveBeenCalledTimes(1));
      emit('session.next.text.started', text);
      emit('session.next.text.delta', { ...text, delta: part.text });
      emit('session.next.text.ended', { ...text, text: part.text });
      emit('session.next.step.ended', { ...step, finish: 'stop' });
      emit('session.status', { sessionID, status: { type: 'idle' }, timestamp: 9 });
      expect(stateModule.state.messages).toHaveLength(1);
      firstRead.resolve([prompt, { info: { ...info, time: { created: 2 } }, parts: [part] }]);
      await waitFor(() => {
        expect(stateModule.state.messages[1]?.parts[0]).toMatchObject({ text: part.text });
        expect(stateModule.state.messages[1]?.info.time).toMatchObject({ completed: 8 });
      });
      expect(clientMocks.sessionMessages).toHaveBeenCalledTimes(2);
      emit('session.next.text.delta', { ...text, delta: ' passed.' });
      await new Promise((resolve) => requestAnimationFrame(resolve));
      flushSolid();
      expect(stateModule.state.messages[1]?.parts[0]).toMatchObject({ text: part.text });
      expect(stateModule.state.sessionStatus[sessionID]?.type).toBe('idle');
      expect(stateModule.state.streamingPartId).toBeNull();
    } finally {
      dispose();
      flushSolid();
    }
  });

  it.each([
    { name: 'loads only the newest messages for a new V2 step', connected: true },
    { name: 'loads the whole window when the newest messages leave a gap', connected: false },
  ])('$name', async ({ connected }) => {
    const handlers = captureServerEventHandlers();
    mockRuntimeBootstrap();
    const prompt = userEntry('prompt');
    const sessionID = prompt.info.sessionID;
    const finished = (id: string): MessageEntry => ({
      info: Object.assign(assistantMessage(id, prompt.info.id), {
        time: { created: 2, completed: 3 },
        finish: 'tool-calls',
      }),
      parts: [],
    });
    const next: MessageEntry = {
      info: { ...assistantMessage('step-3', prompt.info.id), time: { created: 4 } },
      parts: [],
    };
    const transcript = [prompt, finished('step-1'), finished('step-2'), next];
    clientMocks.sessionGet.mockResolvedValue(session(sessionID));
    const { stateModule, dispose } = await loadAndMountUseOpenCode();
    try {
      await waitFor(() => expect(handlers.has('session.next.step.started')).toBe(true));
      stateModule.setState(storePath('sessions', [session(sessionID)]));
      stateModule.setState(storePath('activeSessionId', sessionID));
      stateModule.replaceMessages(connected ? transcript.slice(0, 3) : transcript.slice(0, 2));
      flushSolid();
      clientMocks.sessionMessages.mockReset();
      clientMocks.sessionMessages.mockImplementation(
        async (_sessionId: string, options?: { limit?: number }) =>
          options?.limit === 200 ? transcript : transcript.slice(-2)
      );
      const step = { sessionID, assistantMessageID: 'step-3', executionContinues: true };
      const events = {
        'session.next.step.started': step,
        'session.next.reasoning.started': { ...step, reasoningID: 'thought' },
      };
      Object.entries(events).forEach(([type, properties], index) => {
        const event = { seq: index + 1, properties };
        handlers.get(type)!(event);
      });
      await waitFor(() =>
        expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
          'prompt',
          'step-1',
          'step-2',
          'step-3',
        ])
      );
      await waitFor(() =>
        expect(stateModule.state.messages[3]?.parts).toMatchObject([{ id: 'thought' }])
      );
      const limits: Array<number | undefined> = [];
      for (const [, options] of clientMocks.sessionMessages.mock.calls) limits.push(options?.limit);
      expect(limits.filter((limit) => limit === 200)).toHaveLength(connected ? 0 : 1);
      expect(limits.filter((limit) => limit === 10).length).toBeGreaterThan(0);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it.each([
    { name: 'a V2 step that fails before it loads', failedID: 'step-2', stepped: true },
    { name: 'a V2 turn that fails between steps', failedID: 'turn-end', stepped: false },
  ])('shows one error for $name', async ({ failedID, stepped }) => {
    const handlers = captureServerEventHandlers();
    mockRuntimeBootstrap();
    const prompt = userEntry('prompt');
    const sessionID = prompt.info.sessionID;
    const message = 'Request refused';
    const healthy: MessageEntry = {
      info: Object.assign(assistantMessage('step-1', prompt.info.id), {
        time: { created: 2, completed: 3 },
        finish: 'tool-calls',
      }),
      parts: [],
    };
    const failed: MessageEntry = {
      info: Object.assign(assistantMessage(failedID, prompt.info.id), {
        time: { created: 4, completed: 5 },
        error: { name: 'provider.unknown', data: { message } },
      }),
      parts: [],
    };
    clientMocks.sessionGet.mockResolvedValue(session(sessionID));
    clientMocks.sessionMessages.mockResolvedValue([prompt, healthy, failed]);
    const { stateModule, dispose } = await loadAndMountUseOpenCode();
    try {
      await waitFor(() => expect(handlers.has('session.error')).toBe(true));
      stateModule.setState(storePath('sessions', [session(sessionID)]));
      stateModule.setState(storePath('activeSessionId', sessionID));
      stateModule.replaceMessages([prompt, healthy]);
      flushSolid();
      const shownErrors = () =>
        stateModule.state.messages.flatMap(({ info }) =>
          info.role === 'assistant' && info.error ? [info.id] : []
        );

      // OpenCode announces a step at its first output, so a refusal reports all of this at once.
      if (stepped) {
        const step = { sessionID, assistantMessageID: failedID, executionContinues: true };
        handlers.get('session.next.step.started')!({ properties: step });
        handlers.get('session.next.step.failed')!({ properties: step });
      }
      handlers.get('session.error')!({
        properties: {
          sessionID,
          failedMessageID: failedID,
          error: { name: 'APIError', data: { message } },
        },
      });
      handlers.get('session.status')!({ properties: { sessionID, status: { type: 'idle' } } });
      flushSolid();
      expect(shownErrors()).toEqual([]);

      await waitFor(() => expect(stateModule.state.messages).toHaveLength(3));
      expect(shownErrors()).toEqual([failedID]);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('shows text once when history introduces it before its V2 deltas arrive', async () => {
    const handlers = captureServerEventHandlers();
    mockRuntimeBootstrap();
    const prompt = userEntry('prompt');
    const info = assistantMessage('answer', prompt.info.id);
    info.time = { created: 2 };
    const sessionID = info.sessionID;
    const part: Part = {
      id: 'answer-text',
      type: 'text',
      sessionID,
      messageID: info.id,
      text: 'All checks passed.',
    };
    clientMocks.sessionGet.mockResolvedValue(session(sessionID));
    clientMocks.sessionStatus.mockResolvedValue({ [sessionID]: { type: 'busy' } });
    clientMocks.sessionMessages.mockResolvedValue([prompt, { info, parts: [part] }]);
    const { stateModule, hookModule, dispose } = await loadAndMountUseOpenCode();
    try {
      await waitFor(() => expect(handlers.has('session.next.text.delta')).toBe(true));
      stateModule.setState(storePath('sessions', [session(sessionID)]));
      stateModule.setState(storePath('activeSessionId', sessionID));
      stateModule.setState(storePath('sessionStatus', { [sessionID]: { type: 'busy' } }));
      stateModule.replaceMessages([prompt, { info, parts: [] }]);
      flushSolid();

      await hookModule.recheckSessionStatus(sessionID);
      flushSolid();
      const shown = () => {
        const shownPart = stateModule.state.messages[1]?.parts[0];
        if (stateModule.state.streamingPartId === part.id) return stateModule.state.streamingText;
        return shownPart?.type === 'text' ? shownPart.text : undefined;
      };
      expect(shown()).toBe(part.text);

      const text = { sessionID, assistantMessageID: info.id, textID: part.id };
      handlers.get('session.next.text.started')!({ properties: text });
      for (const delta of ['All ', 'checks ', 'passed.']) {
        handlers.get('session.next.text.delta')!({ properties: { ...text, delta } });
        await new Promise((resolve) => requestAnimationFrame(resolve));
        flushSolid();
        expect(shown()).toBe(part.text);
      }
      handlers.get('session.next.text.ended')!({ properties: { ...text, text: part.text } });
      flushSolid();
      expect(shown()).toBe(part.text);
      expect(stateModule.state.messages[1]?.parts).toHaveLength(1);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('does not resync active session messages on idle when local messages already look settled', async () => {
    const handlers = captureServerEventHandlers();

    clientMocks.health.mockResolvedValue({ healthy: true, version: '1.0.0' });
    clientMocks.sessionList.mockResolvedValue([]);
    clientMocks.agentList.mockResolvedValue([]);
    clientMocks.providerList.mockResolvedValue({ providers: [], default: {} });
    clientMocks.questionList.mockResolvedValue([]);
    clientMocks.sessionGet.mockResolvedValue(session('session-1'));
    clientMocks.sessionMessages.mockResolvedValue([
      { info: userMessage('user-1'), parts: [] },
      { info: assistantMessage('assistant-1', 'user-1'), parts: [] },
    ]);

    const { stateModule, dispose } = await loadAndMountUseOpenCode();

    try {
      await Promise.resolve();
      flushSolid();
      const settledAssistant = assistantMessage('assistant-1', 'user-1');
      if (settledAssistant.role !== 'assistant') {
        throw new Error('Expected an assistant message fixture');
      }
      settledAssistant.time.completed = 1;

      stateModule.setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      stateModule.setState(
        storePath('messages', [
          { info: userMessage('user-1'), parts: [] },
          {
            info: settledAssistant,
            parts: [],
          },
        ])
      );
      flushSolid();

      handlers.get('session.idle')?.({ properties: { sessionID: 'session-1' } });
      flushSolid();

      await waitFor(() => {
        expect(clientMocks.sessionGet).toHaveBeenCalledWith('session-1', {
          directory: undefined,
        });
      });
      flushSolid();

      expect(clientMocks.sessionMessages).not.toHaveBeenCalled();
    } finally {
      dispose();
      flushSolid();
    }
  });

  it.each(['New Chat', 'Empty message', 'Check this'])(
    'applies a fallback title for "%s" on idle when refetching fails',
    async (title) => {
      const handlers = captureServerEventHandlers();

      clientMocks.health.mockResolvedValue({ healthy: true, version: '1.0.0' });
      clientMocks.sessionList.mockResolvedValue([]);
      clientMocks.agentList.mockResolvedValue([]);
      clientMocks.providerList.mockResolvedValue({ providers: [], default: {} });
      clientMocks.questionList.mockResolvedValue([]);
      clientMocks.sessionGet.mockRejectedValue(new Error('404 Session not found'));
      clientMocks.varroSessionRenameIfUntitled.mockResolvedValue({
        id: 'session-1',
        title: 'Test Message',
      });

      const { stateModule, dispose } = await loadAndMountUseOpenCode();

      try {
        await Promise.resolve();
        flushSolid();
        stateModule.setState(storePath('sessions', [{ ...session('session-1'), title }]));
        flushSolid();

        handlers.get('session.idle')?.({ properties: { sessionID: 'session-1' } });
        flushSolid();

        await waitFor(() => {
          expect(stateModule.state.sessions[0]?.title).toBe('Test Message');
        });
        flushSolid();
        expect(clientMocks.varroSessionRenameIfUntitled).toHaveBeenCalledWith('session-1', {
          directory: '/repo',
        });
      } finally {
        dispose();
        flushSolid();
      }
    }
  );

  it('shares an already open chat read with a workspace that receives V2 idle later', async () => {
    mockRuntimeBootstrap();
    clientMocks.sessionGet.mockResolvedValue(session());
    clientMocks.sessionMessages.mockResolvedValue([]);
    const folderEvents = captureServerEventHandlers();
    const folder = await loadAndMountUseOpenCode();
    vi.resetModules();
    const workspaceEvents = captureServerEventHandlers();
    const workspaceBridge = captureBridgeHandler();
    const workspace = await loadAndMountUseOpenCode();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const id = 'session-1';
      folder.stateModule.setSessions([session()]);
      folder.stateModule.setState(storePath('activeSessionId', id));
      workspace.stateModule.syncSessionMarkersForWorkspace('/other', ['/other', '/repo']);
      workspace.stateModule.setSessions([session()]);
      workspace.stateModule.setShowSessionPicker(true);
      flushSolid();
      const busy = { properties: { sessionID: id, status: { type: 'busy' } } };
      const idle = { properties: { sessionID: id, status: { type: 'idle' }, timestamp: 1_100 } };
      folderEvents.get('session.status')!(busy);
      workspaceEvents.get('session.status')!(busy);
      flushSolid();
      now.mockReturnValue(1_120);
      folderEvents.get('session.status')!(idle);
      flushSolid();
      const seenAt = folder.stateModule.state.lastSeenSessions[id]!;
      expect(seenAt).toBe(idle.properties.timestamp);
      expect(getBridgeMocks().postMessage).toHaveBeenCalledWith({
        type: 'session-read-state/update',
        payload: { sessionId: id, seenAt },
      });
      workspaceBridge.send({
        type: 'session-read-state/sync',
        payload: { state: { [id]: seenAt } },
      });
      flushSolid();
      now.mockReturnValue(4_000);
      workspaceEvents.get('session.status')!(idle);
      flushSolid();
      expect(workspace.stateModule.isSessionCompletedResponseUnread(id)).toBe(false);
      expect(workspace.stateModule.state.completedSessionResponses[id]).toBe(1_100);

      // Reverse the delivery order for the next reply without leaving the chat.
      folderEvents.get('session.status')!(busy);
      workspaceEvents.get('session.status')!(busy);
      flushSolid();
      const nextIdle = { properties: { ...idle.properties, timestamp: 5_000 } };
      workspaceEvents.get('session.status')!(nextIdle);
      flushSolid();
      expect(workspace.stateModule.isSessionCompletedResponseUnread(id)).toBe(true);
      folderEvents.get('session.status')!(nextIdle);
      flushSolid();
      expect(getBridgeMocks().postMessage).toHaveBeenCalledWith({
        type: 'session-read-state/update',
        payload: { sessionId: id, seenAt: 5_000 },
      });
      workspaceBridge.send({
        type: 'session-read-state/sync',
        payload: { state: { [id]: 5_000 } },
      });
      flushSolid();
      expect(workspace.stateModule.isSessionCompletedResponseUnread(id)).toBe(false);
      expect(folder.stateModule.state.activeSessionId).toBe(id);
    } finally {
      now.mockRestore();
      workspace.dispose();
      folder.dispose();
      flushSolid();
    }
  });

  it('leaves a reply in the open chat unread until the user returns to the window', async () => {
    mockRuntimeBootstrap();
    clientMocks.sessionGet.mockResolvedValue(session());
    clientMocks.sessionMessages.mockResolvedValue([]);
    const events = captureServerEventHandlers();
    const bridge = captureBridgeHandler();
    const { stateModule, dispose } = await loadAndMountUseOpenCode();
    try {
      const id = 'session-1';
      stateModule.setSessions([session()]);
      stateModule.setState(storePath('activeSessionId', id));
      flushSolid();
      bridge.send({ type: 'view-attention/update', payload: { present: true, active: false } });
      getBridgeMocks().postMessage.mockClear();
      // SAFETY: Every message sent through the bridge has a string type.
      const reads = () =>
        getBridgeMocks().postMessage.mock.calls.filter(
          ([message]) => (message as { type: string }).type === 'session-read-state/update'
        );
      const complete = (timestamp: number) => {
        events.get('session.status')!({ properties: { sessionID: id, status: { type: 'busy' } } });
        flushSolid();
        events.get('session.status')!({
          properties: { sessionID: id, status: { type: 'idle' }, timestamp },
        });
        flushSolid();
      };

      complete(5_000);
      expect(stateModule.isSessionCompletedResponseUnread(id)).toBe(true);
      expect(reads()).toEqual([]);

      bridge.send({ type: 'view-attention/update', payload: { present: true, active: true } });
      flushSolid();
      expect(stateModule.isSessionCompletedResponseUnread(id)).toBe(false);
      expect(reads()).toEqual([
        [{ type: 'session-read-state/update', payload: { sessionId: id, seenAt: 5_000 } }],
      ]);

      complete(6_000);
      expect(stateModule.isSessionCompletedResponseUnread(id)).toBe(false);

      bridge.send({ type: 'view-attention/update', payload: { present: false, active: true } });
      stateModule.setShowSessionPicker(true);
      flushSolid();
      complete(7_000);
      bridge.send({ type: 'view-attention/update', payload: { present: true, active: true } });
      flushSolid();
      expect(stateModule.isSessionCompletedResponseUnread(id)).toBe(true);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('marks a run unread when it finishes after the user read one of its steps and left', async () => {
    mockRuntimeBootstrap();
    clientMocks.sessionGet.mockResolvedValue(session());
    clientMocks.sessionMessages.mockResolvedValue([]);
    const events = captureServerEventHandlers();
    const bridge = captureBridgeHandler();
    const { stateModule, dispose } = await loadAndMountUseOpenCode();
    try {
      const id = 'session-1';
      stateModule.setSessions([session()]);
      stateModule.setState(storePath('activeSessionId', id));
      flushSolid();
      const emit = <T extends keyof ServerEventPropertiesByName>(
        type: T,
        properties: ServerEventPropertiesByName[T]
      ) => {
        events.get(type)!({ properties });
        flushSolid();
      };
      const attend = (attended: boolean) => {
        bridge.send({
          type: 'view-attention/update',
          payload: { present: attended, active: attended },
        });
        flushSolid();
      };

      attend(false);
      emit('session.status', { sessionID: id, status: { type: 'busy' } });
      const step = assistantMessage('step', 'prompt');
      emit('message.updated', { info: { ...step, time: { created: 2_000, completed: 3_000 } } });
      expect(stateModule.state.completedSessionResponses[id]).toBe(3_000);

      attend(true);
      expect(stateModule.state.lastSeenSessions[id]).toBe(3_000);
      stateModule.setShowSessionPicker(true);
      flushSolid();
      expect(stateModule.isSessionCompletedResponseUnread(id)).toBe(false);

      emit('session.status', { sessionID: id, status: { type: 'idle' }, timestamp: 9_000 });
      expect(stateModule.state.completedSessionResponses[id]).toBe(9_000);
      expect(stateModule.isSessionCompletedResponseUnread(id)).toBe(true);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('keeps the active session marked seen when a later session update arrives', async () => {
    const handlers = captureServerEventHandlers();

    clientMocks.health.mockResolvedValue({ healthy: true, version: '1.0.0' });
    clientMocks.sessionList.mockResolvedValue([]);
    clientMocks.agentList.mockResolvedValue([]);
    clientMocks.providerList.mockResolvedValue({ providers: [], default: {} });
    clientMocks.questionList.mockResolvedValue([]);

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      await Promise.resolve();
      flushSolid();

      stateModule.setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      stateModule.setState(storePath('lastSeenSessions', { 'session-1': 1_000 }));
      flushSolid();

      handlers.get('session.updated')?.({
        properties: {
          info: {
            ...session('session-1'),
            time: { created: 0, updated: 2_000 },
          },
        },
      });
      flushSolid();

      expect(stateModule.state.lastSeenSessions['session-1']).toBe(2_000);
      expect(stateModule.isSessionUnread('session-1', 2_000)).toBe(false);
    } finally {
      nowSpy.mockRestore();
      dispose();
      flushSolid();
    }
  });

  it('keeps an active completion unread when session metadata updates with the list open', async () => {
    const handlers = captureServerEventHandlers();

    clientMocks.health.mockResolvedValue({ healthy: true, version: '1.0.0' });
    clientMocks.sessionList.mockResolvedValue([]);
    clientMocks.agentList.mockResolvedValue([]);
    clientMocks.providerList.mockResolvedValue({ providers: [], default: {} });
    clientMocks.questionList.mockResolvedValue([]);

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      await Promise.resolve();
      flushSolid();

      stateModule.setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      stateModule.setState(storePath('lastSeenSessions', { 'session-1': 1_000 }));
      flushSolid();
      stateModule.setState(storePath('completedSessionResponses', { 'session-1': 1_500 }));
      flushSolid();
      stateModule.setShowSessionPicker(true);
      flushSolid();

      handlers.get('session.updated')?.({
        properties: {
          info: {
            ...session('session-1'),
            time: { created: 0, updated: 2_000 },
          },
        },
      });
      flushSolid();

      expect(stateModule.state.lastSeenSessions['session-1']).toBe(1_000);
      expect(stateModule.isSessionCompletedResponseUnread('session-1')).toBe(true);
    } finally {
      nowSpy.mockRestore();
      dispose();
      flushSolid();
    }
  });

  it('ignores stale session selection results after switching sessions quickly', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();

    const slowSession = Promise.resolve({ ...session('session-1'), title: 'Slow session' });
    flushSolid();
    const fastSession = Promise.resolve({ ...session('session-2'), title: 'Fast session' });
    flushSolid();
    const slowMessages = Promise.resolve([userEntry('user-1', 'session-1')]);
    flushSolid();
    const fastMessages = Promise.resolve([userEntry('user-2', 'session-2')]);
    flushSolid();

    clientMocks.sessionGet.mockImplementation(async (id: string) =>
      id === 'session-1' ? slowSession : fastSession
    );
    clientMocks.sessionMessages.mockImplementation(async (id: string) =>
      id === 'session-1' ? slowMessages : fastMessages
    );
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.questionList.mockResolvedValue([]);

    await Promise.all([
      hookModule.selectSession('session-1'),
      hookModule.selectSession('session-2'),
    ]);
    flushSolid();

    expect(stateModule.state.activeSessionId).toBe('session-2');
    expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual(['user-2']);
  });

  it('loads older session messages through cursor pages', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    // SAFETY: The fixture provides the complete domain shape read by this statement.
    const latest = [{ info: userMessage('user-3'), parts: [] }] as Array<{
      info: ReturnType<typeof userMessage>;
      parts: [];
    }> & { nextCursor?: string };
    latest.nextCursor = 'cursor-2';
    // SAFETY: The fixture provides the typeof latest fields read by this statement.
    const older = [
      { info: userMessage('user-1'), parts: [] },
      { info: userMessage('user-2'), parts: [] },
    ] as typeof latest;

    clientMocks.sessionGet.mockResolvedValue(session('session-1'));
    clientMocks.sessionMessages.mockResolvedValueOnce(latest).mockResolvedValueOnce(older);
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.questionList.mockResolvedValue([]);

    await hookModule.selectSession('session-1');
    flushSolid();
    await hookModule.loadFullSessionHistory('session-1');
    flushSolid();

    expect(clientMocks.sessionMessages).toHaveBeenNthCalledWith(1, 'session-1', { limit: 200 });
    expect(clientMocks.sessionMessages).toHaveBeenNthCalledWith(2, 'session-1', {
      limit: 200,
      before: 'cursor-2',
    });
    expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
      'user-1',
      'user-2',
      'user-3',
    ]);
  });

  it('stops full history loading when cursors form a multi-page cycle', async () => {
    // SAFETY: The test installs the typed mock implementation before this statement.
    const latest = [{ info: userMessage('user-3'), parts: [] }] as Awaited<
      ReturnType<typeof clientMocks.sessionMessages>
    >;
    latest.nextCursor = 'cursor-a';
    // SAFETY: The test installs the typed mock implementation before this statement.
    const pageA = [{ info: userMessage('user-2'), parts: [] }] as Awaited<
      ReturnType<typeof clientMocks.sessionMessages>
    >;
    pageA.nextCursor = 'cursor-b';
    // SAFETY: The test installs the typed mock implementation before this statement.
    const pageB = [
      { info: userMessage('user-1'), parts: [] },
      { info: userMessage('user-2'), parts: [] },
    ] as Awaited<ReturnType<typeof clientMocks.sessionMessages>>;
    pageB.nextCursor = 'cursor-a';
    clientMocks.sessionGet.mockResolvedValue(session('session-1'));
    clientMocks.sessionMessages.mockImplementation(async (_id, options) => {
      if (!options?.before) return latest;
      if (options.before === 'cursor-a') return pageA;
      if (options.before === 'cursor-b') return pageB;
      throw new Error(`Unexpected cursor ${options.before}`);
    });
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.questionList.mockResolvedValue([]);

    const { stateModule, hookModule, messageWindow } = await loadModulesWithMessageWindow();
    await hookModule.selectSession('session-1');
    flushSolid();
    await hookModule.loadFullSessionHistory('session-1');
    flushSolid();

    expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
      'user-1',
      'user-2',
      'user-3',
    ]);
    expect(messageWindow.getSessionHistoryCursor('session-1')).toBeUndefined();
  });

  it('loads one older history page at a time for scroll pagination', async () => {
    // SAFETY: The test installs the typed mock implementation before this statement.
    const latest = [{ info: userMessage('user-3'), parts: [] }] as Awaited<
      ReturnType<typeof clientMocks.sessionMessages>
    >;
    latest.nextCursor = 'cursor-2';
    // SAFETY: The test installs the typed mock implementation before this statement.
    const older = [
      { info: userMessage('user-1'), parts: [] },
      { info: userMessage('user-2'), parts: [] },
    ] as Awaited<ReturnType<typeof clientMocks.sessionMessages>>;
    older.nextCursor = 'cursor-1';
    clientMocks.sessionGet.mockResolvedValue(session('session-1'));
    clientMocks.sessionMessages.mockResolvedValueOnce(latest).mockResolvedValueOnce(older);
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.questionList.mockResolvedValue([]);

    const { stateModule, hookModule, messageWindow } = await loadModulesWithMessageWindow();
    await hookModule.selectSession('session-1');
    flushSolid();

    await expect(hookModule.loadOlderSessionHistoryPage('session-1')).resolves.toBe(true);
    flushSolid();
    expect(clientMocks.sessionMessages).toHaveBeenNthCalledWith(2, 'session-1', {
      limit: 200,
      before: 'cursor-2',
    });
    expect(clientMocks.sessionMessages).toHaveBeenNthCalledWith(3, 'session-1', {
      limit: 200,
      before: 'cursor-1',
    });
    expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
      'user-1',
      'user-2',
      'user-3',
    ]);
    expect(messageWindow.getSessionHistoryCursor('session-1')).toBe('cursor-1');
  });

  it('sizes retained transcript records from their current values on each older page', async () => {
    const textEntry = (id: string): MessageEntry => ({
      info: userMessage(id),
      parts: [{ id: `${id}-text`, sessionID: 'session-1', messageID: id, type: 'text', text: id }],
    });
    const pages = new Map<string | undefined, MessageEntry[] & { nextCursor?: string }>([
      [undefined, Object.assign([textEntry('user-3')], { nextCursor: 'cursor-2' })],
      ['cursor-2', Object.assign([textEntry('user-2')], { nextCursor: 'cursor-1' })],
      ['cursor-1', [textEntry('user-1')]],
    ]);
    clientMocks.sessionGet.mockResolvedValue(session('session-1'));
    clientMocks.sessionMessages.mockImplementation(async (_id, options) =>
      structuredClone(pages.get(options?.before) ?? [])
    );
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.questionList.mockResolvedValue([]);

    const { stateModule, hookModule, messageWindow } = await loadModulesWithMessageWindow();
    await hookModule.selectSession('session-1');
    flushSolid();
    await hookModule.loadOlderSessionHistoryPage('session-1', { prefetchBoundaryPrompts: false });
    flushSolid();
    const cached = messageWindow.getCachedSessionMessages('session-1');
    expect(cached.map((entry) => entry.info.id)).toEqual(['user-2', 'user-3']);
    expect(cached[1]).toBe(stateModule.state.messages[1]);

    // Grow the retained latest record in place, as streamed text does, past the 24 MiB budget.
    stateModule.setState((draft) => {
      const part = draft.messages.find((entry) => entry.info.id === 'user-3')!.parts[0]!;
      if (part.type !== 'text') throw new Error('Expected text fixture');
      part.text += 'x'.repeat(13 * 1024 * 1024);
    });
    flushSolid();
    await hookModule.loadOlderSessionHistoryPage('session-1', { prefetchBoundaryPrompts: false });
    flushSolid();

    expect(messageWindow.getCachedSessionMessages('session-1')).toEqual([]);
    expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
      'user-1',
      'user-2',
      'user-3',
    ]);
    expect(messageWindow.getSessionHistoryCursor('session-1')).toBeUndefined();
  });

  it('does not size a discarded duplicate in an older history page', async () => {
    const textEntry = (id: string, text: string): MessageEntry => ({
      info: userMessage(id),
      parts: [{ id: `${id}-text`, sessionID: 'session-1', messageID: id, type: 'text', text }],
    });
    const older = Object.assign(
      [textEntry('user-1', 'older'), textEntry('user-2', 'x'.repeat(13 * 1024 * 1024))],
      { nextCursor: 'cursor-oldest' }
    );
    clientMocks.sessionMessages.mockResolvedValue(older);
    const { stateModule, hookModule, messageWindow } = await loadModulesWithMessageWindow();
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(storePath('messages', [textEntry('user-2', 'current')]));
    flushSolid();
    messageWindow.setSessionHistoryCursor('session-1', 'cursor-older');
    flushSolid();

    await hookModule.loadOlderSessionHistoryPage('session-1', { prefetchBoundaryPrompts: false });
    flushSolid();

    // The overlapping record keeps its current value; the page's 26 MiB copy is never stored.
    expect(stateModule.state.messages[1]!.parts[0]).toHaveProperty('text', 'current');
    expect(
      messageWindow.getCachedSessionMessages('session-1').map((entry) => entry.info.id)
    ).toEqual(['user-1', 'user-2']);
    expect(messageWindow.getSessionHistoryCursor('session-1')).toBe('cursor-oldest');
  });

  it('retains a live append that arrives while an older history page is in flight', async () => {
    const olderPage = deferred<Awaited<ReturnType<typeof clientMocks.sessionMessages>>>();
    clientMocks.sessionGet.mockResolvedValue(session('session-1'));
    clientMocks.sessionMessages.mockResolvedValueOnce([{ info: userMessage('user-3'), parts: [] }]);
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.questionList.mockResolvedValue([]);

    const { stateModule, hookModule, messageWindow } = await loadModulesWithMessageWindow();
    await hookModule.selectSession('session-1');
    flushSolid();
    messageWindow.setSessionHistoryCursor('session-1', 'cursor-older');
    flushSolid();
    clientMocks.sessionMessages.mockReturnValueOnce(olderPage.promise);

    const load = hookModule.loadOlderSessionHistoryPage('session-1');
    await waitFor(() => {
      expect(clientMocks.sessionMessages).toHaveBeenLastCalledWith('session-1', {
        limit: 200,
        before: 'cursor-older',
        directory: '/repo',
      });
    });
    flushSolid();
    stateModule.upsertMessage({ info: userMessage('user-4'), parts: [] });
    flushSolid();

    olderPage.resolve([
      { info: userMessage('user-1'), parts: [] },
      { info: userMessage('user-2'), parts: [] },
    ]);
    flushSolid();

    await expect(load).resolves.toBe(true);
    flushSolid();
    expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
      'user-1',
      'user-2',
      'user-3',
      'user-4',
    ]);
  });

  it('preserves child-session messages and streaming state while loading older parent history', async () => {
    const { stateModule, hookModule, messageWindow } = await loadModulesWithMessageWindow();
    const childInfo = assistantMessage('child-assistant', 'child-user');
    childInfo.sessionID = 'child-1';
    const childPart: Part = {
      id: 'child-text',
      sessionID: 'child-1',
      messageID: 'child-assistant',
      type: 'text',
      text: '',
    };
    clientMocks.sessionMessages.mockResolvedValue([userEntry('parent-old')]);
    stateModule.setState(
      storePath('sessions', [
        session('session-1'),
        { ...session('child-1'), parentID: 'session-1' },
      ])
    );
    flushSolid();
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(
      storePath('messages', [userEntry('parent-latest'), { info: childInfo, parts: [childPart] }])
    );
    flushSolid();
    stateModule.setState(storePath('streamingPartId', childPart.id));
    flushSolid();
    stateModule.setState(storePath('streamingText', 'Child response in progress'));
    flushSolid();
    messageWindow.setSessionHistoryCursor('session-1', 'cursor-older');
    flushSolid();

    await hookModule.loadOlderSessionHistoryPage('session-1');
    flushSolid();

    expect({
      messageIds: stateModule.state.messages.map((entry) => entry.info.id),
      streamingPartId: stateModule.state.streamingPartId,
      streamingText: stateModule.state.streamingText,
    }).toEqual({
      messageIds: ['parent-old', 'parent-latest', 'child-assistant'],
      streamingPartId: 'child-text',
      streamingText: 'Child response in progress',
    });
  });

  it('preserves interleaved child entry identities while loading older parent history', async () => {
    const { stateModule, hookModule, messageWindow } = await loadModulesWithMessageWindow();
    const childBefore = userEntry('child-before', 'child-1');
    const parentCurrent = userEntry('parent-current');
    const childAfter = userEntry('child-after', 'child-1');
    clientMocks.sessionMessages.mockResolvedValue([userEntry('parent-older')]);
    stateModule.setState(
      storePath('sessions', [
        session('session-1'),
        { ...session('child-1'), parentID: 'session-1' },
      ])
    );
    flushSolid();
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(storePath('messages', [childBefore, parentCurrent, childAfter]));
    flushSolid();
    const retained = new Map(
      stateModule.state.messages.map((entry) => [entry.info.id, entry] as const)
    );
    messageWindow.setSessionHistoryCursor('session-1', 'cursor-older');
    flushSolid();

    await hookModule.loadOlderSessionHistoryPage('session-1');
    flushSolid();

    expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
      'child-before',
      'parent-older',
      'parent-current',
      'child-after',
    ]);
    expect(stateModule.state.messages[0]).toBe(retained.get('child-before'));
    expect(stateModule.state.messages[2]).toBe(retained.get('parent-current'));
    expect(stateModule.state.messages[3]).toBe(retained.get('child-after'));
  });

  it('preserves active-session streaming state while prepending older history', async () => {
    const { stateModule, hookModule, messageWindow } = await loadModulesWithMessageWindow();
    const currentInfo = assistantMessage('parent-assistant', 'parent-user');
    currentInfo.time = { created: 1 };
    const currentPart: Part = {
      id: 'parent-text',
      sessionID: 'session-1',
      messageID: 'parent-assistant',
      type: 'text',
      text: '',
    };
    clientMocks.sessionMessages.mockResolvedValue([userEntry('parent-old')]);
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(storePath('messages', [{ info: currentInfo, parts: [currentPart] }]));
    flushSolid();
    stateModule.setState(storePath('streamingPartId', currentPart.id));
    flushSolid();
    stateModule.setState(storePath('streamingText', 'Parent response in progress'));
    flushSolid();
    messageWindow.setSessionHistoryCursor('session-1', 'cursor-older');
    flushSolid();

    const observedStreamingState: Array<[string | null, string]> = [];
    const dispose = createRoot((cleanup) => {
      createEffect(
        (): [string | null, string] => [
          stateModule.state.streamingPartId,
          stateModule.state.streamingText,
        ],
        (state) => {
          observedStreamingState.push(state);
        }
      );
      return cleanup;
    });
    flushSolid();

    try {
      await hookModule.loadOlderSessionHistoryPage('session-1');
      flushSolid();
    } finally {
      dispose();
      flushSolid();
    }

    expect({
      messageIds: stateModule.state.messages.map((entry) => entry.info.id),
      streamingPartId: stateModule.state.streamingPartId,
      streamingText: stateModule.state.streamingText,
    }).toEqual({
      messageIds: ['parent-old', 'parent-assistant'],
      streamingPartId: 'parent-text',
      streamingText: 'Parent response in progress',
    });
    expect(observedStreamingState).not.toContainEqual([null, '']);
  });

  it.each([
    { scenario: 'ended part', expected: 'Final wording.' },
    { scenario: 'pending history', expected: 'Checks passed.' },
    { scenario: 'history ahead of events', expected: 'Checks all passed.' },
    { scenario: 'finishing history ahead of events', expected: 'Checks all passed.' },
  ])('reconciles a late V1 delta with $scenario', async ({ scenario, expected }) => {
    const handlers = captureServerEventHandlers();
    mockRuntimeBootstrap();
    const info = assistantMessage('assistant-1', 'user-1');
    if (info.role !== 'assistant') throw new Error('Expected assistant fixture');
    info.time = { created: 1, completed: 5 };
    const finishing = scenario === 'finishing history ahead of events';
    if (finishing) {
      // A completion newer than this read is accepted as final, so it closes the live reply.
      info.time.completed = Date.now() + 1000;
      info.finish = 'stop';
    }
    const ended = scenario === 'ended part';
    const part = {
      id: 'text-1',
      messageID: info.id,
      sessionID: info.sessionID,
      type: 'text' as const,
      text: ended ? 'Final wording.' : 'Checks',
      time: ended ? { start: 2, end: 4 } : undefined,
    };
    clientMocks.sessionGet.mockResolvedValue(session(info.sessionID));
    const read = deferred<MessageEntry[]>();
    clientMocks.sessionMessages.mockReturnValueOnce(read.promise);
    const { stateModule, hookModule, dispose } = await loadAndMountUseOpenCode();
    try {
      await waitFor(() => expect(handlers.has('message.updated')).toBe(true));
      stateModule.setState(storePath('activeSessionId', info.sessionID));
      stateModule.setState(storePath('sessions', [session(info.sessionID)]));
      stateModule.replaceMessages([
        { info: { ...info, time: { created: 1 }, finish: undefined }, parts: [part] },
      ]);
      flushSolid();
      const delta = (text: string) =>
        handlers.get('message.part.delta')!({
          properties: {
            sessionID: info.sessionID,
            messageID: info.id,
            partID: part.id,
            field: 'text',
            delta: text,
          },
        });
      if (finishing || scenario === 'history ahead of events') {
        delta(' all');
        flushSolid();
        const refresh = hookModule.recheckSessionStatus(info.sessionID);
        await waitFor(() => expect(clientMocks.sessionMessages).toHaveBeenCalledTimes(1));
        read.resolve([{ info, parts: [{ ...part, text: expected }] }]);
        await refresh;
        flushSolid();
        expect(stateModule.state.messages[0]?.parts[0]).toMatchObject({ text: expected });
        delta(' passed.');
      } else {
        handlers.get('message.updated')!({ properties: { info } });
        flushSolid();
        await waitFor(() => expect(clientMocks.sessionMessages).toHaveBeenCalledTimes(1));
        delta(' passed.');
        read.resolve([{ info: { ...info, finish: 'stop' }, parts: [part] }]);
      }
      flushSolid();
      await new Promise((resolve) => requestAnimationFrame(resolve));
      flushSolid();
      expect(stateModule.state.messages[0]?.parts[0]).toMatchObject({ text: expected });
      if (ended) expect(stateModule.state.messages[0]?.info).toMatchObject({ finish: 'stop' });
      expect(stateModule.state.streamingPartId).toBeNull();
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('materializes live streaming text before a stale busy-status message sync clears it', async () => {
    mockRuntimeBootstrap();
    const info = assistantMessage('assistant-1', 'user-1');
    info.time = { created: 1 };
    const stalePart: Part = {
      id: 'text-1',
      sessionID: 'session-1',
      messageID: 'assistant-1',
      type: 'text',
      text: '',
    };
    clientMocks.sessionStatus.mockResolvedValue({ 'session-1': { type: 'busy' } });
    clientMocks.sessionMessages.mockResolvedValue([{ info, parts: [stalePart] }]);

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(storePath('sessions', [session('session-1')]));
    flushSolid();
    stateModule.setState(storePath('messages', [{ info, parts: [stalePart] }]));
    flushSolid();
    stateModule.setState(storePath('streamingPartId', stalePart.id));
    flushSolid();
    stateModule.setState(storePath('streamingText', 'Partial answer from the live SSE stream'));
    flushSolid();

    await hookModule.recheckSessionStatus('session-1');
    flushSolid();

    expect(stateModule.state.messages[0]?.parts[0]).toMatchObject({
      id: 'text-1',
      text: 'Partial answer from the live SSE stream',
    });
    expect(stateModule.state.streamingPartId).toBeNull();
    expect(stateModule.state.streamingText).toBe('');
  });

  it.each([
    ['caches', 'Small optimistic prompt', ['assistant-1', 'optimistic-user']],
    ['rejects', 'x'.repeat(13 * 1024 * 1024), []],
  ])(
    '%s a preserved optimistic prompt by its stored size when a sync response omits it',
    async (_label, text, cachedIds) => {
      mockRuntimeBootstrap();
      const info = assistantMessage('assistant-1', 'user-0');
      info.time = { created: 1 };
      const optimisticInfo = userMessage('optimistic-user');
      optimisticInfo.time = { created: 2 };
      const optimistic: MessageEntry = {
        info: optimisticInfo,
        parts: [
          {
            id: 'optimistic-user-part-1',
            sessionID: 'session-1',
            messageID: 'optimistic-user',
            type: 'text',
            text,
          },
        ],
      };
      clientMocks.sessionStatus.mockResolvedValue({ 'session-1': { type: 'busy' } });
      clientMocks.sessionMessages.mockResolvedValue([{ info, parts: [] }]);

      const { stateModule, hookModule, messageWindow } = await loadModulesWithMessageWindow();
      stateModule.setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      stateModule.setState(storePath('sessions', [session('session-1')]));
      flushSolid();
      stateModule.setState(storePath('messages', [{ info, parts: [] }, optimistic]));
      flushSolid();
      // Start from a warm cache that predates the optimistic send.
      messageWindow.setCachedSessionMessages('session-1', [stateModule.state.messages[0]!]);

      await hookModule.recheckSessionStatus('session-1');
      flushSolid();

      // The response lacks the optimistic prompt, so only the stored rows carry its size.
      expect(clientMocks.sessionMessages).toHaveBeenCalledTimes(1);
      expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
        'assistant-1',
        'optimistic-user',
      ]);
      expect(
        messageWindow.getCachedSessionMessages('session-1').map((entry) => entry.info.id)
      ).toEqual(cachedIds);
    }
  );

  it('preserves a queued active-session delta while prepending older history', async () => {
    const originalRequestAnimationFrame = globalThis.requestAnimationFrame;
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      configurable: true,
      writable: true,
      value: vi.fn(() => 1),
    });

    try {
      const { stateModule, hookModule, messageWindow } = await loadModulesWithMessageWindow();
      const currentInfo = assistantMessage('parent-assistant', 'parent-user');
      currentInfo.time = { created: 1 };
      const currentPart: Part = {
        id: 'parent-text',
        sessionID: 'session-1',
        messageID: 'parent-assistant',
        type: 'text',
        text: '',
      };
      clientMocks.sessionMessages.mockResolvedValue([userEntry('parent-old')]);
      stateModule.setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      stateModule.setState(storePath('messages', [{ info: currentInfo, parts: [currentPart] }]));
      flushSolid();
      stateModule.setState(storePath('streamingPartId', currentPart.id));
      flushSolid();
      stateModule.setState(storePath('streamingText', 'Parent response'));
      flushSolid();
      stateModule.applyMessagePartDelta(
        currentInfo.id,
        currentPart.id,
        ' in progress',
        'session-1'
      );
      flushSolid();
      messageWindow.setSessionHistoryCursor('session-1', 'cursor-older');
      flushSolid();

      await hookModule.loadOlderSessionHistoryPage('session-1');
      flushSolid();

      expect({
        streamingPartId: stateModule.state.streamingPartId,
        streamingText: stateModule.state.streamingText,
      }).toEqual({
        streamingPartId: 'parent-text',
        streamingText: 'Parent response in progress',
      });
    } finally {
      if (originalRequestAnimationFrame) {
        Object.defineProperty(globalThis, 'requestAnimationFrame', {
          configurable: true,
          writable: true,
          value: originalRequestAnimationFrame,
        });
      } else {
        // SAFETY: The fixture provides the Partial<typeof globalThis> fields read by this statement.
        delete (globalThis as Partial<typeof globalThis>).requestAnimationFrame;
      }
    }
  });

  it('sizes a queued delta materialized by an older-history prepend from the stored rows', async () => {
    const originalRequestAnimationFrame = globalThis.requestAnimationFrame;
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      configurable: true,
      writable: true,
      value: vi.fn(() => 1),
    });

    try {
      const { stateModule, hookModule, messageWindow } = await loadModulesWithMessageWindow();
      const currentInfo = assistantMessage('parent-assistant', 'parent-user');
      currentInfo.time = { created: 1 };
      const currentPart: Part = {
        id: 'parent-text',
        sessionID: 'session-1',
        messageID: 'parent-assistant',
        type: 'text',
        text: '',
      };
      // SAFETY: The test installs the typed mock implementation before this statement.
      const older = [userEntry('parent-old')] as Awaited<
        ReturnType<typeof clientMocks.sessionMessages>
      >;
      older.nextCursor = 'cursor-oldest';
      clientMocks.sessionMessages.mockResolvedValue(older);
      stateModule.setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      stateModule.setState(storePath('messages', [{ info: currentInfo, parts: [currentPart] }]));
      flushSolid();
      stateModule.setState(storePath('streamingPartId', currentPart.id));
      flushSolid();
      stateModule.setState(storePath('streamingText', 'Parent response'));
      flushSolid();
      // The queued delta is flushed and materialized into the retained part inside the prepend's
      // store transaction, so only the stored rows carry its 26 MiB estimate.
      messageWindow.setCachedSessionMessages('session-1', [...stateModule.state.messages]);
      const delta = 'x'.repeat(13 * 1024 * 1024);
      stateModule.applyMessagePartDelta(currentInfo.id, currentPart.id, delta, 'session-1');
      flushSolid();
      messageWindow.setSessionHistoryCursor('session-1', 'cursor-older');
      flushSolid();

      await hookModule.loadOlderSessionHistoryPage('session-1', { prefetchBoundaryPrompts: false });
      flushSolid();

      const fullText = `Parent response${delta}`;
      expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
        'parent-old',
        'parent-assistant',
      ]);
      expect(stateModule.state.messages[1]!.parts[0]).toHaveProperty('text', fullText);
      expect(stateModule.state.streamingText).toBe(fullText);
      expect(messageWindow.getCachedSessionMessages('session-1')).toEqual([]);
      expect(messageWindow.getSessionHistoryCursor('session-1')).toBe('cursor-oldest');
    } finally {
      if (originalRequestAnimationFrame) {
        Object.defineProperty(globalThis, 'requestAnimationFrame', {
          configurable: true,
          writable: true,
          value: originalRequestAnimationFrame,
        });
      } else {
        // SAFETY: The fixture provides the Partial<typeof globalThis> fields read by this statement.
        delete (globalThis as Partial<typeof globalThis>).requestAnimationFrame;
      }
    }
  });

  it('returns a detached older-history response after A -> B -> A reselection', async () => {
    const stalePage = deferred<Awaited<ReturnType<typeof clientMocks.sessionMessages>>>();
    // SAFETY: The test installs the typed mock implementation before this statement.
    const initialA = [{ info: userMessage('user-a-initial'), parts: [] }] as Awaited<
      ReturnType<typeof clientMocks.sessionMessages>
    >;
    initialA[0]!.info.sessionID = 'session-a';
    initialA.nextCursor = 'cursor-stale';
    // SAFETY: The test installs the typed mock implementation before this statement.
    const reopenedA = [{ info: userMessage('user-a-current'), parts: [] }] as Awaited<
      ReturnType<typeof clientMocks.sessionMessages>
    >;
    reopenedA[0]!.info.sessionID = 'session-a';
    reopenedA.nextCursor = 'cursor-current';
    // SAFETY: The test installs the typed mock implementation before this statement.
    const initialB = [{ info: userMessage('user-b'), parts: [] }] as Awaited<
      ReturnType<typeof clientMocks.sessionMessages>
    >;
    initialB[0]!.info.sessionID = 'session-b';
    // SAFETY: The test installs the typed mock implementation before this statement.
    const staleOlderA = [{ info: userMessage('user-a-stale'), parts: [] }] as Awaited<
      ReturnType<typeof clientMocks.sessionMessages>
    >;
    staleOlderA[0]!.info.sessionID = 'session-a';
    let initialALoads = 0;

    // SAFETY: The fixture provides the string fields read by this statement.
    clientMocks.sessionGet.mockImplementation(async (id) => session(id as string));
    clientMocks.sessionMessages.mockImplementation(async (id, options) => {
      if (id === 'session-a' && options?.before === 'cursor-stale') {
        return stalePage.promise;
      }
      if (id === 'session-a' && options?.before === 'cursor-current') return [];
      if (id === 'session-a') {
        initialALoads += 1;
        return initialALoads === 1 ? initialA : reopenedA;
      }
      return initialB;
    });
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.questionList.mockResolvedValue([]);

    const { stateModule, hookModule, messageWindow } = await loadModulesWithMessageWindow();
    await hookModule.selectSession('session-a');
    flushSolid();
    const staleLoad = hookModule.loadOlderSessionHistoryPage('session-a');
    await waitFor(() => {
      expect(clientMocks.sessionMessages).toHaveBeenCalledWith('session-a', {
        limit: 200,
        before: 'cursor-stale',
      });
    });
    flushSolid();

    await hookModule.selectSession('session-b');
    flushSolid();
    await hookModule.selectSession('session-a');
    flushSolid();
    stalePage.resolve(staleOlderA);
    flushSolid();

    await expect(staleLoad).resolves.toBe(false);
    flushSolid();
    expect(stateModule.state.activeSessionId).toBe('session-a');
    expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual(['user-a-current']);
    expect(messageWindow.getSessionHistoryCursor('session-a')).toBe('cursor-current');
  });

  it('preserves exhausted older history after A -> B -> A reselection', async () => {
    // SAFETY: The test installs the typed mock implementation before this statement.
    const latestA = [
      userEntry('user-a-2', 'session-a'),
      userEntry('user-a-3', 'session-a'),
    ] as Awaited<ReturnType<typeof clientMocks.sessionMessages>>;
    latestA.nextCursor = 'cursor-older';
    // SAFETY: The test installs the typed mock implementation before this statement.
    const olderA = [userEntry('user-a-1', 'session-a')] as Awaited<
      ReturnType<typeof clientMocks.sessionMessages>
    >;
    // SAFETY: The test installs the typed mock implementation before this statement.
    const reopenedA = [
      userEntry('user-a-2', 'session-a'),
      userEntry('user-a-3', 'session-a'),
    ] as Awaited<ReturnType<typeof clientMocks.sessionMessages>>;
    // SAFETY: The test installs the typed mock implementation before this statement.
    const initialB = [userEntry('user-b', 'session-b')] as Awaited<
      ReturnType<typeof clientMocks.sessionMessages>
    >;
    let latestALoads = 0;

    // SAFETY: The fixture provides the string fields read by this statement.
    clientMocks.sessionGet.mockImplementation(async (id) => session(id as string));
    clientMocks.sessionMessages.mockImplementation(async (id, options) => {
      if (id === 'session-a' && options?.before === 'cursor-older') return olderA;
      if (id === 'session-a') {
        latestALoads += 1;
        return latestALoads === 1 ? latestA : reopenedA;
      }
      return initialB;
    });
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.questionList.mockResolvedValue([]);

    const { stateModule, hookModule, messageWindow } = await loadModulesWithMessageWindow();
    await hookModule.selectSession('session-a');
    flushSolid();
    await expect(hookModule.loadOlderSessionHistoryPage('session-a')).resolves.toBe(true);
    flushSolid();
    expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
      'user-a-1',
      'user-a-2',
      'user-a-3',
    ]);
    expect(messageWindow.getSessionHistoryCursor('session-a')).toBeUndefined();

    await hookModule.selectSession('session-b');
    flushSolid();
    await hookModule.selectSession('session-a');
    flushSolid();

    expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
      'user-a-1',
      'user-a-2',
      'user-a-3',
    ]);
    expect(messageWindow.getSessionHistoryCursor('session-a')).toBeUndefined();
  });

  it('prefetches a user prompt behind an assistant-only history boundary', async () => {
    // SAFETY: The test installs the typed mock implementation before this statement.
    const latest = [{ info: assistantMessage('assistant-1', 'user-1'), parts: [] }] as Awaited<
      ReturnType<typeof clientMocks.sessionMessages>
    >;
    latest.nextCursor = 'cursor-1';
    // SAFETY: The test installs the typed mock implementation before this statement.
    const boundary = [
      {
        info: userMessage('user-1'),
        parts: [
          {
            id: 'user-1-text',
            sessionID: 'session-1',
            messageID: 'user-1',
            type: 'text' as const,
            text: 'Boundary prompt',
          },
        ],
      },
    ] as Awaited<ReturnType<typeof clientMocks.sessionMessages>>;
    boundary.nextCursor = 'cursor-2';
    const older = [{ info: userMessage('user-0'), parts: [] }];
    clientMocks.sessionGet.mockResolvedValue(session('session-1'));
    clientMocks.sessionMessages
      .mockResolvedValueOnce(latest)
      .mockResolvedValueOnce(boundary)
      .mockResolvedValueOnce(older);
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.questionList.mockResolvedValue([]);

    const { hookModule, messageWindow } = await loadModulesWithMessageWindow();
    await hookModule.selectSession('session-1');
    flushSolid();

    await waitFor(() => {
      expect(clientMocks.sessionMessages).toHaveBeenNthCalledWith(2, 'session-1', {
        limit: 200,
        before: 'cursor-1',
      });
      expect(
        messageWindow.getSessionHistoryPrompts('session-1').map((entry) => entry.info.id)
      ).toEqual(['user-1']);
    });
    flushSolid();

    await expect(hookModule.loadOlderSessionHistoryPage('session-1')).resolves.toBe(true);
    flushSolid();
    expect(clientMocks.sessionMessages).toHaveBeenNthCalledWith(2, 'session-1', {
      limit: 200,
      before: 'cursor-1',
    });
    expect(clientMocks.sessionMessages).toHaveBeenNthCalledWith(3, 'session-1', {
      limit: 200,
      before: 'cursor-2',
      directory: '/repo',
    });
    expect(messageWindow.getSessionHistoryCursor('session-1')).toBe('cursor-2');

    await waitFor(() => {
      expect(clientMocks.sessionMessages).toHaveBeenNthCalledWith(3, 'session-1', {
        limit: 200,
        before: 'cursor-2',
        directory: '/repo',
      });
      expect(
        messageWindow.getSessionHistoryPrompts('session-1').map((entry) => entry.info.id)
      ).toEqual(['user-0', 'user-1']);
    });
    flushSolid();
  });

  it('preserves an outstanding prompt cursor ahead of transcript pagination', async () => {
    const page = (entries: MessageEntry[], nextCursor?: string) =>
      Object.assign(entries, { nextCursor });
    const prompt: MessageEntry = {
      info: userMessage('user-boundary'),
      parts: [
        {
          id: 'boundary-text',
          sessionID: 'session-1',
          messageID: 'user-boundary',
          type: 'text',
          text: 'The first previewable older prompt',
        },
      ],
    };
    const pages = new Map([
      ['latest', page([userEntry('user-current')], 'A')],
      ['A', page([{ info: assistantMessage('reply-a', 'user-boundary'), parts: [] }], 'B')],
      ['B', page([{ info: assistantMessage('reply-b', 'user-boundary'), parts: [] }], 'C')],
      ['C', page([prompt], 'D')],
    ]);
    clientMocks.sessionGet.mockResolvedValue(session('session-1'));
    clientMocks.sessionMessages.mockImplementation(async (_id, options) => {
      const result = pages.get(options?.before ?? 'latest');
      if (!result) throw new Error(`Unexpected page ${options?.before}`);
      return result;
    });
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.questionList.mockResolvedValue([]);

    const { hookModule } = await loadModules();
    const messageWindow = await import('../lib/message-window');
    flushSolid();
    await hookModule.selectSession('session-1');
    await waitFor(() => {
      expect(messageWindow.getSessionHistoryPromptCursor('session-1')).toBe('D');
    });
    await expect(hookModule.loadOlderSessionHistoryPage('session-1')).resolves.toBe(true);
    expect(messageWindow.getSessionHistoryCursor('session-1')).toBe('B');
    expect(messageWindow.getSessionHistoryPromptCursor('session-1')).toBe('D');
    expect(clientMocks.sessionMessages.mock.calls.map(([, options]) => options?.before)).toEqual([
      undefined,
      'A',
      'B',
      'C',
    ]);
  });

  it('continues prompt discovery after transcript pagination consumes its current page', async () => {
    const page = (entries: MessageEntry[], nextCursor?: string) =>
      Object.assign(entries, { nextCursor });
    const prompt = (id: string, text: string): MessageEntry => ({
      info: userMessage(id),
      parts: [{ id: `${id}-text`, sessionID: 'session-1', messageID: id, type: 'text', text }],
    });
    const pages = new Map([
      ['latest', page([prompt('user-3', 'Current prompt')], 'A')],
      ['A', page([prompt('user-2', 'First older prompt')], 'B')],
      ['B', page([prompt('user-1', 'Second older prompt')], 'C')],
      ['C', page([prompt('user-0', 'Oldest prompt')])],
    ]);
    clientMocks.sessionGet.mockResolvedValue(session('session-1'));
    clientMocks.sessionMessages.mockImplementation(async (_id, options) => {
      const result = pages.get(options?.before ?? 'latest');
      if (!result) throw new Error(`Unexpected page ${options?.before}`);
      return result;
    });
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.questionList.mockResolvedValue([]);

    const { hookModule } = await loadModules();
    const messageWindow = await import('../lib/message-window');
    flushSolid();
    await hookModule.selectSession('session-1');
    await waitFor(() => {
      expect(messageWindow.getSessionHistoryPromptCursor('session-1')).toBe('B');
    });

    await expect(
      hookModule.loadOlderSessionHistoryPage('session-1', { prefetchBoundaryPrompts: false })
    ).resolves.toBe(true);
    expect(messageWindow.getSessionHistoryCursor('session-1')).toBe('B');
    expect(messageWindow.getSessionHistoryPromptCursor('session-1')).toBe('B');
    await expect(hookModule.loadOlderSessionHistoryPage('session-1')).resolves.toBe(true);
    await waitFor(() => {
      expect(messageWindow.getSessionHistoryPromptCursor('session-1')).toBeUndefined();
      expect(
        messageWindow.getSessionHistoryPrompts('session-1').map((entry) => entry.info.id)
      ).toEqual(['user-0', 'user-1', 'user-2']);
    });
    expect(messageWindow.getSessionHistoryCursor('session-1')).toBe('C');
    expect(clientMocks.sessionMessages.mock.calls.map(([, options]) => options?.before)).toEqual([
      undefined,
      'A',
      'B',
      'C',
    ]);
  });

  it.each(['assistant', 'steer', 'inferred-steer', 'notice', 'followup', 'incoming'] as const)(
    'finds the original prompt beyond full %s history pages without loading transcript rows',
    async (kind) => {
      const latest: MessageEntry[] & { nextCursor?: string } = Array.from(
        { length: 200 },
        (_, index) => ({ info: assistantMessage(`latest-${index}`, 'user-root'), parts: [] })
      );
      latest.nextCursor = 'cursor-middle';
      const middle: MessageEntry[] & { nextCursor?: string } = Array.from(
        { length: 200 },
        (_, index) => ({ info: assistantMessage(`middle-${index}`, 'user-root'), parts: [] })
      );
      if (kind !== 'assistant') {
        const info = userMessage('intervening-user');
        if (info.role === 'user' && kind === 'incoming') {
          info.originSessionID = 'ses_sender';
          info.delivery = 'queue';
        }
        if (info.role === 'user' && kind === 'steer') info.delivery = 'steer';
        if (info.role === 'user' && kind === 'followup') {
          info.followupTitle = 'Investigate the stall';
          info.time.created = 2;
          const previous = middle[99]!.info;
          if (previous.role === 'assistant') {
            previous.time.completed = 1;
            previous.finish = 'stop';
          }
        }
        middle[100] = {
          info,
          parts: [
            {
              id: 'intervening-text',
              sessionID: 'session-1',
              messageID: 'intervening-user',
              type: 'text',
              text:
                kind === 'notice' ? 'Background command completed' : 'An additional instruction',
              synthetic: kind === 'notice',
            },
          ],
        };
      }
      middle.nextCursor = 'cursor-root';
      const root: MessageEntry = {
        info: userMessage('user-root'),
        parts: [
          {
            id: 'root-text',
            sessionID: 'session-1',
            messageID: 'user-root',
            type: 'text',
            text: 'The original long-running request',
          },
        ],
      };
      clientMocks.sessionGet.mockResolvedValue(session('session-1'));
      clientMocks.sessionMessages.mockImplementation(async (_id, options) => {
        if (!options?.before) return latest;
        if (options.before === 'cursor-middle') return middle;
        if (options.before === 'cursor-root') return [root];
        throw new Error(`Unexpected cursor ${options.before}`);
      });
      clientMocks.sessionStatus.mockResolvedValue({});
      clientMocks.questionList.mockResolvedValue([]);

      const { stateModule, hookModule, messageWindow } = await loadModulesWithMessageWindow();
      await hookModule.selectSession('session-1');
      flushSolid();

      await waitFor(() => {
        expect(messageWindow.getSessionHistoryPrompts('session-1')).toContainEqual(root);
      });
      flushSolid();
      expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual(
        latest.map((entry) => entry.info.id)
      );
      expect(messageWindow.getSessionHistoryCursor('session-1')).toBe('cursor-middle');
      expect(clientMocks.sessionMessages).toHaveBeenCalledTimes(3);
    }
  );

  /** 1,298 messages with four user rows. Only the newest and the oldest start a turn. */
  function sparsePromptHistory() {
    const text = (messageID: string, value: string) => ({
      id: `${messageID}-text`,
      sessionID: 'session-1',
      messageID,
      type: 'text' as const,
      text: value,
    });
    const users = new Map<number, Partial<UserMessage>>([
      [1295, {}],
      [1222, { delivery: 'steer' }],
      [773, { followupTitle: 'Run the tests' }],
      [23, {}],
    ]);
    return Array.from({ length: 1298 }, (_, index): MessageEntry => {
      const fromEnd = 1298 - index;
      const id = `message-${fromEnd}`;
      const user = users.get(fromEnd);
      if (user) {
        return {
          info: fixture<UserMessage>({ ...userMessage(id), ...user, time: { created: index } }),
          parts: [text(id, `Prompt ${fromEnd} from the end`)],
        };
      }
      const info = assistantMessage(id, 'message-1295');
      info.time = { created: index, completed: index };
      // Both original prompts follow a finished reply. Otherwise they would count as steering.
      const finished = fromEnd === 24 || fromEnd === 1296;
      if (info.role === 'assistant') info.finish = finished ? 'stop' : 'tool-calls';
      return { info, parts: [text(id, 'Output '.repeat(100))] };
    });
  }

  function serveHistory(history: MessageEntry[], firstPageSize: number) {
    const requests: Array<string | undefined> = [];
    const traffic = { requests, bytes: 0 };
    clientMocks.sessionGet.mockResolvedValue(session('session-1'));
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.questionList.mockResolvedValue([]);
    clientMocks.sessionMessages.mockImplementation(async (_id, options) => {
      const end = options?.before ? Number(options.before) : history.length;
      const start = Math.max(0, end - (options?.before ? 200 : firstPageSize));
      const page = history.slice(start, end);
      traffic.requests.push(options?.before);
      traffic.bytes += JSON.stringify(page).length;
      return Object.assign(page, { nextCursor: start > 0 ? String(start) : undefined });
    });
    return traffic;
  }

  it.each([50, 100, 200])(
    'opens a sparse-prompt chat with one page of %i when it holds the latest prompt',
    async (firstPageSize) => {
      const history = sparsePromptHistory();
      const traffic = serveHistory(history, firstPageSize);
      const { stateModule, hookModule, messageWindow } = await loadModulesWithMessageWindow();
      await hookModule.selectSession('session-1');
      flushSolid();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      flushSolid();

      const opened = JSON.stringify(history.slice(-firstPageSize)).length;
      expect(traffic).toEqual({ requests: [undefined], bytes: opened });
      expect(stateModule.state.messages).toHaveLength(firstPageSize);

      // An explicit request still walks to the original prompt without moving the transcript.
      const boundary = String(history.length - firstPageSize);
      await expect(hookModule.loadOlderSessionPrompts('session-1')).resolves.toBe(true);
      flushSolid();
      expect(traffic.requests).toHaveLength(firstPageSize === 50 ? 8 : 7);
      expect(traffic.bytes).toBeGreaterThan(opened * 6);
      expect(
        messageWindow.getSessionHistoryPrompts('session-1').map((entry) => entry.info.id)
      ).toEqual(['message-1295', 'message-1222', 'message-773']);
      expect(messageWindow.getSessionHistoryCursor('session-1')).toBe(boundary);
      expect(stateModule.state.messages).toHaveLength(firstPageSize);
    }
  );

  it.each([
    'steer',
    'inferred-steer',
    'notice',
    'followup',
    'incoming',
    'resume',
    'plan',
    'none',
  ] as const)(
    'stops two pages above a sparse-prompt chat whose opening page only holds %s',
    async (kind) => {
      const handlers = captureServerEventHandlers();
      mockRuntimeBootstrap();
      const history = sparsePromptHistory();
      const newest = history.at(-23)!;
      if (newest.info.role !== 'user' || newest.parts[0]?.type !== 'text') {
        throw new Error('Expected the newest prompt');
      }
      if (kind === 'steer') newest.info.delivery = 'steer';
      if (kind === 'followup') newest.info.followupTitle = 'Review the change';
      if (kind === 'incoming') newest.info.originSessionID = 'session-sender';
      if (kind === 'notice') newest.parts[0].synthetic = true;
      if (kind === 'resume') newest.parts[0].text = SESSION_RESUME_PROMPT;
      if (kind === 'plan') {
        newest.info.agent = 'build';
        newest.parts[0].text = PLAN_IMPLEMENTATION_PROMPT;
      }
      if (kind === 'none') {
        newest.info = assistantMessage('message-23', 'message-1295');
      }
      if (kind === 'inferred-steer') {
        const previous = history.at(-24)!.info;
        if (previous.role === 'assistant') previous.finish = 'tool-calls';
      }
      const traffic = serveHistory(history, 100);
      const { hookModule, messageWindow } = await loadModulesWithMessageWindow();
      const dispose = mountUseOpenCode(hookModule);
      flushSolid();
      try {
        await waitFor(() => expect(handlers.has('session.error')).toBe(true));
        await hookModule.selectSession('session-1');
        await waitFor(() => expect(traffic.requests).toEqual([undefined, '1198', '998']));
        flushSolid();

        // A later sync refreshes the newest page without searching any further.
        handlers.get('session.error')?.({
          properties: { sessionID: 'session-1', error: { name: 'UnexpectedFailure' } },
        });
        await waitFor(() => expect(traffic.requests.length).toBeGreaterThan(3));
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        flushSolid();
        expect(traffic.requests.filter((before) => before !== undefined)).toEqual(['1198', '998']);

        // Scrolling reuses the prefetched page. An explicit lookup finds the original prompt.
        await hookModule.loadOlderSessionHistoryPage('session-1', {
          prefetchBoundaryPrompts: false,
        });
        expect(traffic.requests.filter((before) => before === '1198')).toHaveLength(1);
        await expect(hookModule.loadOlderSessionPrompts('session-1')).resolves.toBe(true);
        flushSolid();
        expect(messageWindow.getSessionHistoryPrompts('session-1')[0]?.info.id).toBe(
          'message-1295'
        );
        expect(traffic.requests.filter((before) => before !== undefined)).toHaveLength(6);
      } finally {
        dispose();
        flushSolid();
      }
    }
  );

  it.each(['plan', 'resume'] as const)(
    'searches past a %s action on an older page to the prompt that owns the turn',
    async (kind) => {
      const history = sparsePromptHistory();
      // Prompts at 23 and 250 from the end are actions. The one at 450 starts the turn.
      const setPrompt = (fromEnd: number, text: string) => {
        const id = `message-${fromEnd}`;
        const info = userMessage(id);
        if (info.role === 'user') info.agent = 'build';
        history[history.length - fromEnd] = {
          info,
          parts: [{ id: `${id}-text`, sessionID: 'session-1', messageID: id, type: 'text', text }],
        };
      };
      const action = kind === 'plan' ? PLAN_IMPLEMENTATION_PROMPT : SESSION_RESUME_PROMPT;
      for (const fromEnd of [23, 250, 450]) {
        const previous = history.at(-fromEnd - 1)!.info;
        if (previous.role === 'assistant') previous.finish = 'stop';
        setPrompt(fromEnd, fromEnd === 450 ? 'Plan the change' : action);
      }
      const traffic = serveHistory(history, 100);
      const { hookModule, messageWindow } = await loadModulesWithMessageWindow();
      await hookModule.selectSession('session-1');
      await waitFor(() =>
        expect(
          messageWindow.getSessionHistoryPrompts('session-1').map((entry) => entry.info.id)
        ).toEqual(['message-450', 'message-250'])
      );
      expect(traffic.requests).toEqual([undefined, '1198', '998']);
    }
  );

  it('lets a manual lookup continue past a limited search that is still loading', async () => {
    const history = sparsePromptHistory();
    const newest = history.at(-23)!.info;
    if (newest.role === 'user') newest.delivery = 'steer';
    const traffic = serveHistory(history, 100);
    const { hookModule, messageWindow } = await loadModulesWithMessageWindow();
    const serve = clientMocks.sessionMessages.getMockImplementation()!;
    const gate = deferred<void>();
    clientMocks.sessionMessages.mockImplementation(async (id, options) => {
      const page = await serve(id, options);
      if (options?.before === '1198') await gate.promise;
      return page;
    });
    await hookModule.selectSession('session-1');
    await waitFor(() => expect(traffic.requests).toEqual([undefined, '1198']));
    const lookup = hookModule.loadOlderSessionPrompts('session-1');
    gate.resolve();
    await expect(lookup).resolves.toBe(true);
    flushSolid();
    expect(messageWindow.getSessionHistoryPrompts('session-1')[0]?.info.id).toBe('message-1295');
    expect(traffic.requests).toHaveLength(7);
    expect(new Set(traffic.requests).size).toBe(7);
  });

  it('joins a page that scrolling already requested instead of fetching it again', async () => {
    const traffic = serveHistory(sparsePromptHistory(), 100);
    const { stateModule, hookModule, messageWindow } = await loadModulesWithMessageWindow();
    await hookModule.selectSession('session-1');
    flushSolid();
    const page = hookModule.loadOlderSessionHistoryPage('session-1', {
      prefetchBoundaryPrompts: false,
    });
    const lookup = hookModule.loadOlderSessionPrompts('session-1');
    await expect(Promise.all([page, lookup])).resolves.toEqual([true, true]);
    flushSolid();
    expect(stateModule.state.messages).toHaveLength(300);
    expect(traffic.requests).toHaveLength(7);
    expect(new Set(traffic.requests).size).toBe(7);
    // The transcript owns the shared page. Only the pages above it stay cached.
    expect(messageWindow.takeCachedSessionHistoryPage('session-1', '1198')).toBeUndefined();
    expect(messageWindow.takeCachedSessionHistoryPage('session-1', '998')).toHaveLength(200);
  });

  it('prefetches when the only prompt is the first row and can be steering', async () => {
    const history = sparsePromptHistory();
    const traffic = serveHistory(history, 23);
    const { hookModule } = await loadModulesWithMessageWindow();
    await hookModule.selectSession('session-1');
    await waitFor(() => expect(traffic.requests.length).toBeGreaterThan(1));
  });

  it('restarts boundary prefetch after an active message invalidates its revision', async () => {
    const handlers = captureServerEventHandlers();
    flushSolid();
    mockRuntimeBootstrap();
    const staleBoundary = deferred<Awaited<ReturnType<typeof clientMocks.sessionMessages>>>();
    // SAFETY: The test installs the typed mock implementation before this statement.
    const latest = [{ info: assistantMessage('assistant-1', 'user-1'), parts: [] }] as Awaited<
      ReturnType<typeof clientMocks.sessionMessages>
    >;
    latest.nextCursor = 'cursor-1';
    const completedAssistant = assistantMessage('assistant-2', 'user-1');
    if (completedAssistant.role !== 'assistant') {
      throw new Error('Expected an assistant message fixture');
    }
    completedAssistant.time.completed = 3;
    // SAFETY: The test installs the typed mock implementation before this statement.
    const resynced = [latest[0]!, { info: completedAssistant, parts: [] }] as Awaited<
      ReturnType<typeof clientMocks.sessionMessages>
    >;
    resynced.nextCursor = 'cursor-1';
    // SAFETY: The test installs the typed mock implementation before this statement.
    const boundary = [
      {
        info: userMessage('user-1'),
        parts: [
          {
            id: 'user-1-text',
            sessionID: 'session-1',
            messageID: 'user-1',
            type: 'text' as const,
            text: 'Boundary prompt',
          },
        ],
      },
    ] as Awaited<ReturnType<typeof clientMocks.sessionMessages>>;
    let latestLoads = 0;
    let boundaryLoads = 0;
    clientMocks.sessionGet.mockResolvedValue(session('session-1'));
    clientMocks.sessionMessages.mockImplementation(async (_id, options) => {
      if (!options?.before) {
        latestLoads += 1;
        return latestLoads === 1 ? latest : resynced;
      }
      boundaryLoads += 1;
      return boundaryLoads === 1 ? staleBoundary.promise : boundary;
    });

    const { hookModule, messageWindow } = await loadModulesWithMessageWindow();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      await waitFor(() => expect(handlers.has('message.updated')).toBe(true));
      flushSolid();
      await hookModule.selectSession('session-1');
      flushSolid();
      await waitFor(() => expect(boundaryLoads).toBe(1));
      flushSolid();

      handlers.get('message.updated')?.({ properties: { info: completedAssistant } });
      flushSolid();

      await waitFor(() => {
        expect(latestLoads).toBeGreaterThanOrEqual(2);
        expect(boundaryLoads).toBe(2);
        expect(
          messageWindow.getSessionHistoryPrompts('session-1').map((entry) => entry.info.id)
        ).toEqual(['user-1']);
      });
      flushSolid();
    } finally {
      staleBoundary.resolve(boundary);
      flushSolid();
      await staleBoundary.promise;
      flushSolid();
      dispose();
      flushSolid();
    }
  });

  it('keeps looking for the original prompt when a reopened turn fills from an in-flight page', async () => {
    const step = (id: string, nextCursor: string) =>
      Object.assign([{ info: assistantMessage(id, 'root'), parts: [] }], { nextCursor });
    const middle = deferred<Awaited<ReturnType<typeof clientMocks.sessionMessages>>>();
    const root: MessageEntry = {
      info: userMessage('root'),
      parts: [
        { type: 'text', id: 'text', messageID: 'root', sessionID: 'session-1', text: 'Start' },
      ],
    };
    clientMocks.sessionGet.mockImplementation(async (id) => session(String(id)));
    clientMocks.sessionMessages.mockImplementation(async (id, options) => {
      if (id === 'session-2') return [userEntry('other', 'session-2')];
      if (!options?.before) return step('latest', 'cursor-middle');
      if (options.before === 'cursor-middle') return middle.promise;
      if (options.before === 'cursor-root') return [root];
      throw new Error(`Unexpected cursor ${options.before}`);
    });
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.questionList.mockResolvedValue([]);

    const { hookModule, messageWindow, stateModule } = await loadModulesWithMessageWindow();
    await hookModule.selectSession('session-1');
    await hookModule.selectSession('session-2');
    await hookModule.selectSession('session-1');
    const fill = hookModule.loadOlderSessionHistoryPage('session-1', {
      prefetchBoundaryPrompts: false,
    });
    middle.resolve(step('middle', 'cursor-root'));
    await expect(fill).resolves.toBe(true);
    await waitFor(() =>
      expect(messageWindow.getSessionHistoryPrompts('session-1')).toEqual([root])
    );
    expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual(['middle', 'latest']);
    expect(messageWindow.getSessionHistoryCursor('session-1')).toBe('cursor-root');
    expect(
      clientMocks.sessionMessages.mock.calls.flatMap(([, opts]) => opts?.before ?? [])
    ).toEqual(['cursor-middle', 'cursor-root']);
  });

  it('does not block scroll pagination on an in-flight prompt prefetch', async () => {
    // SAFETY: The test installs the typed mock implementation before this statement.
    const latest = [userEntry('user-current')] as Awaited<
      ReturnType<typeof clientMocks.sessionMessages>
    >;
    latest.nextCursor = 'cursor-a';
    const firstPromptPage = deferred<Awaited<ReturnType<typeof clientMocks.sessionMessages>>>();
    const laterPromptPage = deferred<Awaited<ReturnType<typeof clientMocks.sessionMessages>>>();
    // SAFETY: The test installs the typed mock implementation before this statement.
    const olderPage = [userEntry('user-older')] as Awaited<
      ReturnType<typeof clientMocks.sessionMessages>
    >;
    olderPage.nextCursor = 'cursor-b';
    clientMocks.sessionGet.mockResolvedValue(session('session-1'));
    clientMocks.sessionMessages.mockImplementation(async (_id, options) => {
      if (!options?.before) return latest;
      if (options.before === 'cursor-a') return firstPromptPage.promise;
      if (options.before === 'cursor-b') return laterPromptPage.promise;
      throw new Error(`Unexpected cursor ${options.before}`);
    });
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.questionList.mockResolvedValue([]);

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    await hookModule.selectSession('session-1');
    flushSolid();
    await waitFor(() => {
      expect(clientMocks.sessionMessages).toHaveBeenCalledWith('session-1', {
        limit: 200,
        before: 'cursor-a',
        directory: undefined,
      });
    });
    flushSolid();

    const pageLoad = hookModule.loadOlderSessionHistoryPage('session-1');
    try {
      firstPromptPage.resolve(olderPage);
      flushSolid();
      await waitFor(() => {
        expect(clientMocks.sessionMessages).toHaveBeenCalledWith('session-1', {
          limit: 200,
          before: 'cursor-b',
          directory: '/repo',
        });
      });
      flushSolid();
      await expect(pageLoad).resolves.toBe(true);
      flushSolid();
      expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
        'user-older',
        'user-current',
      ]);
      expect(
        clientMocks.sessionMessages.mock.calls.filter(
          ([, options]) => options?.before === 'cursor-a'
        )
      ).toHaveLength(1);
    } finally {
      laterPromptPage.resolve([]);
      flushSolid();
      await laterPromptPage.promise;
      flushSolid();
    }
  });

  it('prefetches past an empty boundary prompt to the nearest previewable prompt', async () => {
    // SAFETY: The test installs the typed mock implementation before this statement.
    const latest = [{ info: assistantMessage('assistant-1', 'user-valid'), parts: [] }] as Awaited<
      ReturnType<typeof clientMocks.sessionMessages>
    >;
    latest.nextCursor = 'cursor-empty';
    // SAFETY: The test installs the typed mock implementation before this statement.
    const emptyBoundary = [userEntry('user-empty')] as Awaited<
      ReturnType<typeof clientMocks.sessionMessages>
    >;
    emptyBoundary.nextCursor = 'cursor-valid';
    const validBoundary = [
      {
        info: userMessage('user-valid'),
        parts: [
          {
            id: 'user-valid-text',
            sessionID: 'session-1',
            messageID: 'user-valid',
            type: 'text' as const,
            text: 'Previewable prompt',
          },
        ],
      },
    ];
    clientMocks.sessionGet.mockResolvedValue(session('session-1'));
    clientMocks.sessionMessages
      .mockResolvedValueOnce(latest)
      .mockResolvedValueOnce(emptyBoundary)
      .mockResolvedValueOnce(validBoundary);
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.questionList.mockResolvedValue([]);

    const { hookModule, messageWindow } = await loadModulesWithMessageWindow();
    await hookModule.selectSession('session-1');
    flushSolid();

    await waitFor(() => {
      expect(clientMocks.sessionMessages).toHaveBeenCalledWith('session-1', {
        limit: 200,
        before: 'cursor-valid',
      });
    });
    flushSolid();
    expect(
      messageWindow.getSessionHistoryPrompts('session-1').map((entry) => entry.info.id)
    ).toEqual(['user-valid', 'user-empty']);
  });

  it('prefetches past a working-directory-only boundary prompt', async () => {
    // SAFETY: The test installs the typed mock implementation before this statement.
    const latest = [{ info: assistantMessage('assistant-1', 'user-valid'), parts: [] }] as Awaited<
      ReturnType<typeof clientMocks.sessionMessages>
    >;
    latest.nextCursor = 'cursor-metadata';
    // SAFETY: The test installs the typed mock implementation before this statement.
    const metadataBoundary = [
      {
        info: userMessage('user-metadata'),
        parts: [
          {
            id: 'user-metadata-text',
            sessionID: 'session-1',
            messageID: 'user-metadata',
            type: 'text' as const,
            text: '[Working directory: /repo]',
          },
        ],
      },
    ] as Awaited<ReturnType<typeof clientMocks.sessionMessages>>;
    metadataBoundary.nextCursor = 'cursor-valid';
    const validBoundary = [
      {
        info: userMessage('user-valid'),
        parts: [
          {
            id: 'user-valid-text',
            sessionID: 'session-1',
            messageID: 'user-valid',
            type: 'text' as const,
            text: 'Previewable prompt',
          },
        ],
      },
    ];
    clientMocks.sessionGet.mockResolvedValue(session('session-1'));
    clientMocks.sessionMessages
      .mockResolvedValueOnce(latest)
      .mockResolvedValueOnce(metadataBoundary)
      .mockResolvedValueOnce(validBoundary);
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.questionList.mockResolvedValue([]);

    const { hookModule, messageWindow } = await loadModulesWithMessageWindow();
    await hookModule.selectSession('session-1');
    flushSolid();

    await waitFor(() => {
      expect(clientMocks.sessionMessages).toHaveBeenCalledWith('session-1', {
        limit: 200,
        before: 'cursor-valid',
      });
    });
    flushSolid();
    expect(
      messageWindow.getSessionHistoryPrompts('session-1').map((entry) => entry.info.id)
    ).toEqual(['user-valid', 'user-metadata']);
  });

  it('prefetches past a previewable boundary prompt already in the loaded window', async () => {
    // SAFETY: The test installs the typed mock implementation before this statement.
    const latest = [
      userEntry('user-loaded'),
      { info: assistantMessage('assistant-1', 'user-loaded'), parts: [] },
    ] as Awaited<ReturnType<typeof clientMocks.sessionMessages>>;
    latest.nextCursor = 'cursor-duplicate';
    // SAFETY: The test installs the typed mock implementation before this statement.
    const duplicateBoundary = [
      {
        info: userMessage('user-loaded'),
        parts: [
          {
            id: 'user-loaded-text',
            sessionID: 'session-1',
            messageID: 'user-loaded',
            type: 'text' as const,
            text: 'Loaded prompt from the boundary page',
          },
        ],
      },
    ] as Awaited<ReturnType<typeof clientMocks.sessionMessages>>;
    duplicateBoundary.nextCursor = 'cursor-older';
    const olderBoundary = [
      {
        info: userMessage('user-older'),
        parts: [
          {
            id: 'user-older-text',
            sessionID: 'session-1',
            messageID: 'user-older',
            type: 'text' as const,
            text: 'Older previewable prompt',
          },
        ],
      },
    ];
    clientMocks.sessionGet.mockResolvedValue(session('session-1'));
    clientMocks.sessionMessages
      .mockResolvedValueOnce(latest)
      .mockResolvedValueOnce(duplicateBoundary)
      .mockResolvedValueOnce(olderBoundary);
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.questionList.mockResolvedValue([]);

    const { hookModule } = await loadModules();
    flushSolid();
    await hookModule.selectSession('session-1');
    flushSolid();

    await waitFor(() => {
      expect(clientMocks.sessionMessages).toHaveBeenCalledWith('session-1', {
        limit: 200,
        before: 'cursor-older',
      });
    });
    flushSolid();
  });

  it('preserves append and removal events that beat a stale latest response', async () => {
    const handlers = captureServerEventHandlers();
    flushSolid();
    mockRuntimeBootstrap();
    const staleLatest = deferred<Awaited<ReturnType<typeof clientMocks.sessionMessages>>>();
    const canonical = [userEntry('message-1'), userEntry('message-3')];
    // SAFETY: The fixture provides the string fields read by this statement.
    clientMocks.sessionGet.mockImplementation(async (id) => session(id as string));
    clientMocks.sessionMessages
      .mockReturnValueOnce(staleLatest.promise)
      .mockResolvedValueOnce(canonical);

    const { stateModule, dispose } = await loadAndMountUseOpenCode();

    try {
      await waitFor(() => expect(handlers.has('session.error')).toBe(true));
      flushSolid();
      stateModule.setState(storePath('sessions', [session('session-1')]));
      flushSolid();
      stateModule.setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      stateModule.setState(storePath('messages', [userEntry('message-1'), userEntry('message-2')]));
      flushSolid();

      handlers.get('session.error')?.({
        properties: { sessionID: 'session-1', error: { name: 'UnexpectedFailure' } },
      });
      flushSolid();
      await waitFor(() => expect(clientMocks.sessionMessages).toHaveBeenCalledTimes(1));
      flushSolid();

      handlers.get('message.updated')?.({ properties: { info: userMessage('message-3') } });
      flushSolid();
      handlers.get('message.removed')?.({
        properties: { sessionID: 'session-1', messageID: 'message-2' },
      });
      flushSolid();
      staleLatest.resolve([userEntry('message-1'), userEntry('message-2')]);
      flushSolid();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      flushSolid();

      expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
        'message-1',
        'message-3',
      ]);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('preserves an append without relying on a later removal invalidation', async () => {
    const handlers = captureServerEventHandlers();
    flushSolid();
    mockRuntimeBootstrap();
    const staleLatest = deferred<Awaited<ReturnType<typeof clientMocks.sessionMessages>>>();
    // SAFETY: The fixture provides the string fields read by this statement.
    clientMocks.sessionGet.mockImplementation(async (id) => session(id as string));
    clientMocks.sessionMessages.mockReturnValueOnce(staleLatest.promise);

    const { stateModule, dispose } = await loadAndMountUseOpenCode();

    try {
      await waitFor(() => expect(handlers.has('session.error')).toBe(true));
      flushSolid();
      stateModule.setState(storePath('sessions', [session('session-1')]));
      flushSolid();
      stateModule.setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      stateModule.setState(storePath('messages', [userEntry('message-1'), userEntry('message-2')]));
      flushSolid();

      handlers.get('session.error')?.({
        properties: { sessionID: 'session-1', error: { name: 'UnexpectedFailure' } },
      });
      flushSolid();
      await waitFor(() => expect(clientMocks.sessionMessages).toHaveBeenCalledTimes(1));
      flushSolid();
      handlers.get('message.updated')?.({ properties: { info: userMessage('message-3') } });
      flushSolid();

      staleLatest.resolve([userEntry('message-1'), userEntry('message-2')]);
      flushSolid();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      flushSolid();

      expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
        'message-1',
        'message-2',
        'message-3',
      ]);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('preserves a same-part SSE update that beats a stale latest response', async () => {
    const handlers = captureServerEventHandlers();
    flushSolid();
    mockRuntimeBootstrap();
    const staleLatest = deferred<Awaited<ReturnType<typeof clientMocks.sessionMessages>>>();
    const staleEntry = {
      ...userEntry('message-1'),
      parts: [
        {
          id: 'part-1',
          sessionID: 'session-1',
          messageID: 'message-1',
          type: 'text' as const,
          text: 'old',
        },
      ],
    };
    // SAFETY: The fixture provides the string fields read by this statement.
    clientMocks.sessionGet.mockImplementation(async (id) => session(id as string));
    clientMocks.sessionMessages.mockReturnValueOnce(staleLatest.promise);

    const { stateModule, dispose } = await loadAndMountUseOpenCode();

    try {
      await waitFor(() => expect(handlers.has('session.error')).toBe(true));
      flushSolid();
      stateModule.setState(storePath('sessions', [session('session-1')]));
      flushSolid();
      stateModule.setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      stateModule.setState(storePath('messages', [staleEntry]));
      flushSolid();

      handlers.get('session.error')?.({
        properties: { sessionID: 'session-1', error: { name: 'UnexpectedFailure' } },
      });
      flushSolid();
      await waitFor(() => expect(clientMocks.sessionMessages).toHaveBeenCalledTimes(1));
      flushSolid();
      handlers.get('message.part.updated')?.({
        properties: {
          part: {
            ...staleEntry.parts[0],
            text: 'new',
          },
        },
      });
      flushSolid();
      staleLatest.resolve([staleEntry]);
      flushSolid();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      flushSolid();

      expect(stateModule.state.messages[0]?.parts[0]).toMatchObject({ text: 'new' });
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('hydrates a selected busy session when an unprojectable stream event races the initial snapshot', async () => {
    const handlers = captureServerEventHandlers();
    flushSolid();
    mockRuntimeBootstrap();
    const initialSnapshot = deferred<Awaited<ReturnType<typeof clientMocks.sessionMessages>>>();
    const followUpSnapshot = deferred<Awaited<ReturnType<typeof clientMocks.sessionMessages>>>();
    const canonical = [
      userEntry('user-1'),
      { info: assistantMessage('assistant-1', 'user-1'), parts: [] },
    ];
    clientMocks.sessionGet.mockResolvedValue(session('session-1'));
    clientMocks.sessionMessages
      .mockReturnValueOnce(initialSnapshot.promise)
      .mockReturnValue(followUpSnapshot.promise);

    const { stateModule, hookModule, dispose } = await loadAndMountUseOpenCode();

    try {
      await waitFor(() => expect(handlers.has('session.next.text.delta')).toBe(true));
      flushSolid();
      stateModule.setState(storePath('sessions', [session('session-1')]));
      flushSolid();
      const selection = hookModule.selectSession('session-1');
      await waitFor(() => expect(clientMocks.sessionMessages).toHaveBeenCalledTimes(1));
      flushSolid();

      handlers.get('session.next.text.delta')?.({
        properties: {
          sessionID: 'session-1',
          assistantMessageID: 'assistant-1',
          textID: 'text-1',
          delta: 'streaming response',
        },
      });
      flushSolid();
      handlers.get('session.next.reasoning.delta')?.({
        properties: {
          sessionID: 'session-1',
          assistantMessageID: 'assistant-1',
          reasoningID: 'reasoning-1',
          delta: 'thinking',
        },
      });
      flushSolid();
      handlers.get('message.part.delta')?.({
        properties: {
          sessionID: 'session-1',
          messageID: 'assistant-1',
          partID: 'text-1',
          field: 'text',
          delta: 'streaming response',
        },
      });
      flushSolid();
      handlers.get('message.part.updated')?.({
        properties: {
          part: {
            id: 'text-1',
            sessionID: 'session-1',
            messageID: 'assistant-1',
            type: 'text',
            text: 'streaming response',
          },
        },
      });
      flushSolid();
      handlers.get('message.updated')?.({
        properties: {
          info: {
            id: 'assistant-1',
            sessionID: 'session-1',
            role: 'assistant',
          },
        },
      });
      flushSolid();
      initialSnapshot.resolve(canonical);
      flushSolid();
      await selection;
      flushSolid();

      expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
        'user-1',
        'assistant-1',
      ]);
      expect(stateModule.state.messagesLoading).toBe(false);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('preserves child-session messages during active-parent latest-message resync', async () => {
    const handlers = captureServerEventHandlers();
    flushSolid();
    mockRuntimeBootstrap();
    const parentMessage = userEntry('parent-message');
    // SAFETY: The fixture provides the string fields read by this statement.
    clientMocks.sessionGet.mockImplementation(async (id) => session(id as string));
    clientMocks.sessionMessages.mockResolvedValue([parentMessage]);

    const { stateModule, dispose } = await loadAndMountUseOpenCode();

    try {
      await waitFor(() => expect(handlers.has('session.error')).toBe(true));
      flushSolid();
      stateModule.setState(
        storePath('sessions', [
          session('session-1'),
          { ...session('child-1'), parentID: 'session-1' },
        ])
      );
      flushSolid();
      stateModule.setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      stateModule.setState(
        storePath('messages', [parentMessage, userEntry('child-message', 'child-1')])
      );
      flushSolid();

      handlers.get('session.error')?.({
        properties: { sessionID: 'session-1', error: { name: 'UnexpectedFailure' } },
      });
      flushSolid();
      await waitFor(() => expect(clientMocks.sessionMessages).toHaveBeenCalledTimes(1));
      flushSolid();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      flushSolid();

      expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
        'parent-message',
        'child-message',
      ]);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('reconciles repeated native child result events through history without selecting the child or duplicating results', async () => {
    const handlers = captureServerEventHandlers();
    flushSolid();
    mockRuntimeBootstrap();
    const parent = session('session-1');
    const child = { ...session('native-child'), parentID: parent.id };
    const result: MessageEntry = {
      info: { ...userMessage('native-result'), time: { created: 3 } },
      parts: [
        {
          id: 'native-result:content:0',
          messageID: 'native-result',
          sessionID: parent.id,
          type: 'text',
          synthetic: true,
          text: '<subagent sessionID="native-child">\nAudit complete\n</subagent>',
          subagentResult: { sessionID: child.id, state: 'completed', description: 'Audit auth' },
        },
      ],
    };
    clientMocks.sessionGet.mockImplementation(async (id) => (id === child.id ? child : parent));
    clientMocks.sessionMessages.mockResolvedValue([result]);
    vi.useFakeTimers();
    const { stateModule, dispose } = await loadAndMountUseOpenCode();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(handlers.has('session.next.synthetic')).toBe(true);
      flushSolid();
      stateModule.setState(storePath('sessions', [parent]));
      flushSolid();
      stateModule.setState(storePath('activeSessionId', parent.id));
      flushSolid();
      stateModule.setState(storePath('selectedAgent', 'build'));
      flushSolid();
      stateModule.setState(
        storePath('selectedModel', { providerID: 'fixture', modelID: 'parent-model' })
      );
      flushSolid();
      handlers.get('session.created')?.({ properties: { info: child } });
      flushSolid();
      handlers.get('session.next.synthetic')?.({ properties: { sessionID: parent.id } });
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual(['native-result']);
      const retained = stateModule.state.messages[0];
      handlers.get('session.next.synthetic')?.({ properties: { sessionID: parent.id } });
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      // Each synthetic event costs exactly one history read, with no delayed re-read before the
      // next 1 s loading-status poll.
      expect(clientMocks.sessionMessages).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(999);
      flushSolid();
      expect(clientMocks.sessionMessages).toHaveBeenCalledTimes(2);
      expect(stateModule.state.messages).toHaveLength(1);
      expect(stateModule.state.messages[0]).toBe(retained);
      expect(stateModule.state.messages[0]?.parts[0]).toMatchObject({
        subagentResult: { sessionID: child.id, state: 'completed' },
      });
      expect(stateModule.state.sessions.find((entry) => entry.id === child.id)?.parentID).toBe(
        parent.id
      );
      expect(stateModule.state.activeSessionId).toBe(parent.id);
      expect(stateModule.state.selectedAgent).toBe('build');
      expect(stateModule.state.selectedModel).toEqual({
        providerID: 'fixture',
        modelID: 'parent-model',
      });
      expect(clientMocks.sessionCommand).not.toHaveBeenCalled();
      expect(clientMocks.sessionSendAsync).not.toHaveBeenCalled();
    } finally {
      dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it('inserts a child idle sync after its parent task anchor', async () => {
    const handlers = captureServerEventHandlers();
    flushSolid();
    mockRuntimeBootstrap();
    const childMessage = userEntry('child-message', 'child-1');
    clientMocks.sessionGet.mockImplementation(async (id) =>
      id === 'child-1'
        ? { ...session('child-1'), parentID: 'session-1', time: { created: 2, updated: 2 } }
        : session(String(id))
    );
    clientMocks.sessionMessages.mockResolvedValue([childMessage]);

    const { stateModule, dispose } = await loadAndMountUseOpenCode();

    try {
      await waitFor(() => expect(handlers.has('session.idle')).toBe(true));
      flushSolid();
      stateModule.setState(
        storePath('sessions', [
          session('session-1'),
          { ...session('child-1'), parentID: 'session-1', time: { created: 2, updated: 2 } },
        ])
      );
      flushSolid();
      stateModule.setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      const parentAnchor = taskAnchorEntry('child-1');
      parentAnchor.parts.push({
        id: 'parent-stream',
        sessionID: 'session-1',
        messageID: 'parent-task',
        type: 'text',
        text: '',
      });
      stateModule.setState(
        storePath('messages', [userEntry('parent-before'), parentAnchor, userEntry('parent-after')])
      );
      flushSolid();
      stateModule.setState(storePath('streamingPartId', 'parent-stream'));
      flushSolid();
      stateModule.setState(storePath('streamingText', 'Parent still streaming'));
      flushSolid();

      handlers.get('session.idle')?.({ properties: { sessionID: 'child-1' } });
      flushSolid();

      await waitFor(() => {
        expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
          'parent-before',
          'parent-task',
          'child-message',
          'parent-after',
        ]);
      });
      flushSolid();
      expect(stateModule.state.streamingPartId).toBe('parent-stream');
      expect(stateModule.state.streamingText).toBe('Parent still streaming');
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('clears child streaming state when the child snapshot completes that stream', async () => {
    const handlers = captureServerEventHandlers();
    flushSolid();
    mockRuntimeBootstrap();
    const childInfo = assistantMessage('child-assistant', 'child-user');
    childInfo.sessionID = 'child-1';
    childInfo.time = { created: 2, completed: 4 };
    const childPart: Part = {
      id: 'child-text',
      sessionID: 'child-1',
      messageID: childInfo.id,
      type: 'text',
      text: 'Final child response',
    };
    clientMocks.sessionGet.mockImplementation(async (id) =>
      id === 'child-1'
        ? { ...session('child-1'), parentID: 'session-1', time: { created: 2, updated: 4 } }
        : session(String(id))
    );
    clientMocks.sessionMessages.mockResolvedValue([{ info: childInfo, parts: [childPart] }]);

    const { stateModule, dispose } = await loadAndMountUseOpenCode();

    try {
      await waitFor(() => expect(handlers.has('session.idle')).toBe(true));
      flushSolid();
      stateModule.setState(
        storePath('sessions', [
          session('session-1'),
          { ...session('child-1'), parentID: 'session-1', time: { created: 2, updated: 4 } },
        ])
      );
      flushSolid();
      stateModule.setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      stateModule.setState(
        storePath('messages', [
          taskAnchorEntry('child-1'),
          {
            info: { ...childInfo, time: { created: 2 } },
            parts: [{ ...childPart, text: '' }],
          },
        ])
      );
      flushSolid();
      stateModule.setState(storePath('streamingPartId', childPart.id));
      flushSolid();
      stateModule.setState(storePath('streamingText', 'Stale child stream'));
      flushSolid();

      handlers.get('session.idle')?.({ properties: { sessionID: 'child-1' } });
      flushSolid();

      await waitFor(() => {
        expect(stateModule.state.streamingPartId).toBeNull();
        expect(stateModule.state.streamingText).toBe('');
        const child = stateModule.state.messages.find((entry) => entry.info.id === childInfo.id);
        expect(child?.parts[0]).toMatchObject({ text: 'Final child response' });
      });
      flushSolid();
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('reorders an early child recovery after its anchor when the parent snapshot arrives', async () => {
    const handlers = captureServerEventHandlers();
    flushSolid();
    mockRuntimeBootstrap();
    const parentSnapshot = deferred<Awaited<ReturnType<typeof clientMocks.sessionMessages>>>();
    const childMessage = userEntry('child-message', 'child-1');
    clientMocks.sessionGet.mockImplementation(async (id) =>
      id === 'child-1'
        ? { ...session('child-1'), parentID: 'session-1', time: { created: 2, updated: 2 } }
        : session(String(id))
    );
    clientMocks.sessionMessages.mockImplementation(async (id) =>
      id === 'session-1' ? parentSnapshot.promise : [childMessage]
    );

    const { stateModule, hookModule, dispose } = await loadAndMountUseOpenCode();

    try {
      await waitFor(() => expect(handlers.has('session.idle')).toBe(true));
      flushSolid();
      stateModule.setState(
        storePath('sessions', [
          session('session-1'),
          { ...session('child-1'), parentID: 'session-1', time: { created: 2, updated: 2 } },
        ])
      );
      flushSolid();
      const selection = hookModule.selectSession('session-1');
      await waitFor(() => expect(stateModule.state.activeSessionId).toBe('session-1'));
      flushSolid();

      handlers.get('session.idle')?.({ properties: { sessionID: 'child-1' } });
      flushSolid();
      await waitFor(() => {
        expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual(['child-message']);
      });
      flushSolid();
      const recoveredChild = stateModule.state.messages[0];

      parentSnapshot.resolve([
        userEntry('parent-before'),
        taskAnchorEntry('child-1'),
        userEntry('parent-after'),
      ]);
      flushSolid();
      await selection;
      flushSolid();

      expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
        'parent-before',
        'parent-task',
        'child-message',
        'parent-after',
      ]);
      expect(stateModule.state.messages[2]).toBe(recoveredChild);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('orders a grandchild recovered before its child when the parent snapshot arrives', async () => {
    const handlers = captureServerEventHandlers();
    flushSolid();
    mockRuntimeBootstrap();
    const parentSnapshot = deferred<Awaited<ReturnType<typeof clientMocks.sessionMessages>>>();
    const grandchildMessage = userEntry('grandchild-message', 'grandchild-1');
    const childMessages = [
      userEntry('child-before', 'child-1'),
      taskAnchorEntry('grandchild-1', 'child-1', 'child-task', 'child-before'),
      userEntry('child-after', 'child-1'),
    ];
    clientMocks.sessionGet.mockImplementation(async (id) => {
      if (id === 'child-1') {
        return { ...session('child-1'), parentID: 'session-1', time: { created: 2, updated: 2 } };
      }
      if (id === 'grandchild-1') {
        return {
          ...session('grandchild-1'),
          parentID: 'child-1',
          time: { created: 3, updated: 3 },
        };
      }
      return session(String(id));
    });
    clientMocks.sessionMessages.mockImplementation(async (id) => {
      if (id === 'session-1') return parentSnapshot.promise;
      if (id === 'grandchild-1') return [grandchildMessage];
      return childMessages;
    });

    const { stateModule, hookModule, dispose } = await loadAndMountUseOpenCode();

    try {
      await waitFor(() => expect(handlers.has('session.idle')).toBe(true));
      flushSolid();
      stateModule.setState(
        storePath('sessions', [
          session('session-1'),
          { ...session('child-1'), parentID: 'session-1', time: { created: 2, updated: 2 } },
          {
            ...session('grandchild-1'),
            parentID: 'child-1',
            time: { created: 3, updated: 3 },
          },
        ])
      );
      flushSolid();
      const selection = hookModule.selectSession('session-1');
      await waitFor(() => expect(stateModule.state.activeSessionId).toBe('session-1'));
      flushSolid();

      handlers.get('session.idle')?.({ properties: { sessionID: 'grandchild-1' } });
      flushSolid();
      await waitFor(() => {
        expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
          'grandchild-message',
        ]);
      });
      flushSolid();
      const recoveredGrandchild = stateModule.state.messages[0];

      handlers.get('session.idle')?.({ properties: { sessionID: 'child-1' } });
      flushSolid();
      await waitFor(() => {
        expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
          'grandchild-message',
          'child-before',
          'child-task',
          'child-after',
        ]);
      });
      flushSolid();
      const recoveredChild = stateModule.state.messages.slice(1);

      parentSnapshot.resolve([
        userEntry('parent-before'),
        taskAnchorEntry('child-1'),
        userEntry('parent-after'),
      ]);
      flushSolid();
      await selection;
      flushSolid();

      expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
        'parent-before',
        'parent-task',
        'child-before',
        'child-task',
        'grandchild-message',
        'child-after',
        'parent-after',
      ]);
      expect(stateModule.state.messages[2]).toBe(recoveredChild[0]);
      expect(stateModule.state.messages[3]).toBe(recoveredChild[1]);
      expect(stateModule.state.messages[4]).toBe(recoveredGrandchild);
      expect(stateModule.state.messages[5]).toBe(recoveredChild[2]);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('rejects a stale child snapshot after a newer child mutation', async () => {
    const handlers = captureServerEventHandlers();
    flushSolid();
    mockRuntimeBootstrap();
    const childSnapshot = deferred<Awaited<ReturnType<typeof clientMocks.sessionMessages>>>();
    clientMocks.sessionGet.mockImplementation(async (id) =>
      id === 'child-1'
        ? { ...session('child-1'), parentID: 'session-1', time: { created: 2, updated: 2 } }
        : session(String(id))
    );
    clientMocks.sessionMessages.mockReturnValue(childSnapshot.promise);

    const { stateModule, dispose } = await loadAndMountUseOpenCode();

    try {
      await waitFor(() => expect(handlers.has('session.idle')).toBe(true));
      flushSolid();
      const childInfo = assistantMessage('child-assistant', 'child-user');
      childInfo.sessionID = 'child-1';
      const initialPart: Part = {
        id: 'child-text',
        sessionID: 'child-1',
        messageID: 'child-assistant',
        type: 'text',
        text: 'Initial',
      };
      stateModule.setState(
        storePath('sessions', [
          session('session-1'),
          { ...session('child-1'), parentID: 'session-1', time: { created: 2, updated: 2 } },
        ])
      );
      flushSolid();
      stateModule.setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      stateModule.setState(
        storePath('messages', [
          taskAnchorEntry('child-1'),
          { info: childInfo, parts: [initialPart] },
        ])
      );
      flushSolid();
      stateModule.setState(storePath('streamingPartId', 'child-text'));
      flushSolid();
      stateModule.setState(storePath('streamingText', 'Live child text'));
      flushSolid();

      handlers.get('message.part.updated')?.({
        properties: {
          part: {
            id: 'missing-child-part',
            sessionID: 'child-1',
            messageID: 'missing-child-message',
            type: 'text',
            text: 'Starts child recovery',
          },
        },
      });
      flushSolid();
      await waitFor(() =>
        expect(clientMocks.sessionMessages).toHaveBeenCalledWith('child-1', {
          limit: 200,
          directory: '/repo',
          signal: expect.any(AbortSignal),
        })
      );
      flushSolid();
      handlers.get('message.updated')?.({
        properties: {
          info: { ...childInfo, cost: 1 },
        },
      });
      flushSolid();
      childSnapshot.resolve([
        { info: childInfo, parts: [{ ...initialPart, text: 'Stale child text' }] },
      ]);
      flushSolid();

      await waitFor(() => {
        const child = stateModule.state.messages.find(
          (entry) => entry.info.id === 'child-assistant'
        );
        expect(child?.info).toMatchObject({ cost: 1 });
        expect(child?.parts[0]).toMatchObject({ text: 'Initial' });
      });
      flushSolid();
      expect(stateModule.state.streamingPartId).toBe('child-text');
      expect(stateModule.state.streamingText).toBe('Live child text');
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('does not reintroduce a removed message from an in-flight older page', async () => {
    const handlers = captureServerEventHandlers();
    flushSolid();
    mockRuntimeBootstrap();
    const stalePage = deferred<Awaited<ReturnType<typeof clientMocks.sessionMessages>>>();
    let latestLoads = 0;
    // SAFETY: The fixture provides the string fields read by this statement.
    clientMocks.sessionGet.mockImplementation(async (id) => session(id as string));
    clientMocks.sessionMessages.mockImplementation(async (_id, options) => {
      if (options?.before) return stalePage.promise;
      latestLoads += 1;
      return latestLoads === 1
        ? [userEntry('message-2'), userEntry('message-3')]
        : [userEntry('message-3')];
    });

    const { stateModule, hookModule, messageWindow } = await loadModulesWithMessageWindow();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      await waitFor(() => expect(handlers.has('message.removed')).toBe(true));
      flushSolid();
      await hookModule.selectSession('session-1');
      flushSolid();
      messageWindow.setSessionHistoryCursor('session-1', 'cursor-older');
      flushSolid();

      const pageLoad = hookModule.loadOlderSessionHistoryPage('session-1');
      await waitFor(() => {
        expect(clientMocks.sessionMessages).toHaveBeenCalledWith('session-1', {
          limit: 200,
          before: 'cursor-older',
          directory: '/repo',
        });
      });
      flushSolid();
      handlers.get('message.removed')?.({
        properties: { sessionID: 'session-1', messageID: 'message-2' },
      });
      flushSolid();
      stalePage.resolve([userEntry('message-1'), userEntry('message-2')]);
      flushSolid();

      await pageLoad;
      flushSolid();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      flushSolid();
      expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual(['message-3']);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('keeps a newer selection load when an inactive sync resolves late', async () => {
    const handlers = captureServerEventHandlers();
    flushSolid();
    mockRuntimeBootstrap();
    const staleBackground = deferred<Awaited<ReturnType<typeof clientMocks.sessionMessages>>>();
    // SAFETY: The test installs the typed mock implementation before this statement.
    const freshSelection = [userEntry('session-b-fresh', 'session-b')] as Awaited<
      ReturnType<typeof clientMocks.sessionMessages>
    >;
    freshSelection.nextCursor = 'cursor-fresh';
    // SAFETY: The test installs the typed mock implementation before this statement.
    const staleMessages = [
      userEntry('session-b-stale-1', 'session-b'),
      userEntry('session-b-stale-2', 'session-b'),
    ] as Awaited<ReturnType<typeof clientMocks.sessionMessages>>;
    staleMessages.nextCursor = 'cursor-stale';
    // SAFETY: The fixture provides the string fields read by this statement.
    clientMocks.sessionGet.mockImplementation(async (id) => session(id as string));
    clientMocks.sessionMessages
      .mockReturnValueOnce(staleBackground.promise)
      .mockResolvedValueOnce(freshSelection);

    const { stateModule, hookModule, messageWindow } = await loadModulesWithMessageWindow();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      await waitFor(() => expect(handlers.has('session.error')).toBe(true));
      flushSolid();
      stateModule.setState(storePath('sessions', [session('session-a'), session('session-b')]));
      flushSolid();
      stateModule.setState(storePath('activeSessionId', 'session-a'));
      flushSolid();
      stateModule.setState(storePath('messages', [userEntry('session-a-message', 'session-a')]));
      flushSolid();

      handlers.get('session.error')?.({
        properties: { sessionID: 'session-b', error: { name: 'UnexpectedFailure' } },
      });
      flushSolid();
      await waitFor(() => expect(clientMocks.sessionMessages).toHaveBeenCalledTimes(1));
      flushSolid();

      await hookModule.selectSession('session-b');
      flushSolid();
      expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual(['session-b-fresh']);
      staleBackground.resolve(staleMessages);
      flushSolid();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      flushSolid();

      expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual(['session-b-fresh']);
      expect(stateModule.state.sessionMessageCounts['session-b']).toBe(1);
      expect(messageWindow.getSessionHistoryCursor('session-b')).toBe('cursor-fresh');
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('clears every old history store after empty and disjoint resyncs', async () => {
    const handlers = captureServerEventHandlers();
    flushSolid();
    mockRuntimeBootstrap();
    // SAFETY: The fixture provides the string fields read by this statement.
    clientMocks.sessionGet.mockImplementation(async (id) => session(id as string));
    clientMocks.sessionMessages
      .mockResolvedValueOnce([userEntry('message-old')])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([userEntry('message-new')]);

    const { stateModule, hookModule, messageWindow } = await loadModulesWithMessageWindow();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();
    const seedOldHistory = (suffix: string) => {
      messageWindow.setSessionHistoryCursor('session-1', `history-${suffix}`);
      messageWindow.setSessionHistoryPromptCursor('session-1', `prompt-${suffix}`);
      messageWindow.setSessionHistoryPrompts('session-1', [userEntry(`old-prompt-${suffix}`)]);
      messageWindow.cacheSessionHistoryPage('session-1', `page-${suffix}`, [
        userEntry(`old-page-${suffix}`),
      ]);
    };

    try {
      await waitFor(() => expect(handlers.has('session.error')).toBe(true));
      flushSolid();
      await hookModule.selectSession('session-1');
      flushSolid();
      seedOldHistory('empty');
      flushSolid();

      handlers.get('session.error')?.({
        properties: { sessionID: 'session-1', error: { name: 'UnexpectedFailure' } },
      });
      flushSolid();
      await waitFor(() => expect(stateModule.state.messages).toEqual([]));
      flushSolid();
      expect(messageWindow.getSessionHistoryCursor('session-1')).toBeUndefined();
      expect(messageWindow.getSessionHistoryPromptCursor('session-1')).toBeUndefined();
      expect(messageWindow.getSessionHistoryPrompts('session-1')).toEqual([]);
      expect(messageWindow.takeCachedSessionHistoryPage('session-1', 'page-empty')).toBeUndefined();

      stateModule.setState(storePath('messages', [userEntry('message-old-again')]));
      flushSolid();
      seedOldHistory('disjoint');
      flushSolid();
      handlers.get('session.error')?.({
        properties: { sessionID: 'session-1', error: { name: 'UnexpectedFailure' } },
      });
      flushSolid();
      await waitFor(() => {
        expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual(['message-new']);
      });
      flushSolid();
      expect(messageWindow.getSessionHistoryCursor('session-1')).toBeUndefined();
      expect(messageWindow.getSessionHistoryPromptCursor('session-1')).toBeUndefined();
      expect(messageWindow.getSessionHistoryPrompts('session-1')).toEqual([]);
      expect(
        messageWindow.takeCachedSessionHistoryPage('session-1', 'page-disjoint')
      ).toBeUndefined();
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('continues full-history loading through an empty continuation page', async () => {
    const { stateModule, hookModule, messageWindow } = await loadModulesWithMessageWindow();
    // SAFETY: The test installs the typed mock implementation before this statement.
    const emptyPage = [] as Awaited<ReturnType<typeof clientMocks.sessionMessages>>;
    emptyPage.nextCursor = 'cursor-b';
    clientMocks.sessionMessages.mockImplementation(async (_id, options) => {
      if (options?.before === 'cursor-a') return emptyPage;
      if (options?.before === 'cursor-b') return [userEntry('message-1')];
      throw new Error(`Unexpected cursor ${options?.before}`);
    });
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(storePath('messages', [userEntry('message-3')]));
    flushSolid();
    messageWindow.setSessionHistoryCursor('session-1', 'cursor-a');
    flushSolid();

    await hookModule.loadFullSessionHistory('session-1');
    flushSolid();

    expect(clientMocks.sessionMessages).toHaveBeenCalledWith('session-1', {
      limit: 200,
      before: 'cursor-b',
    });
    expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual([
      'message-1',
      'message-3',
    ]);
    expect(messageWindow.getSessionHistoryCursor('session-1')).toBeUndefined();
  });

  it('terminates a cursor cycle across separate one-page history loads', async () => {
    const { stateModule, hookModule, messageWindow } = await loadModulesWithMessageWindow();
    // SAFETY: The test installs the typed mock implementation before this statement.
    const pageA = [userEntry('message-2')] as Awaited<
      ReturnType<typeof clientMocks.sessionMessages>
    >;
    pageA.nextCursor = 'cursor-b';
    // SAFETY: The test installs the typed mock implementation before this statement.
    const pageB = [
      {
        info: userMessage('message-1'),
        parts: [
          {
            id: 'message-1-text',
            sessionID: 'session-1',
            messageID: 'message-1',
            type: 'text' as const,
            text: 'Previewable history prompt',
          },
        ],
      },
    ] as Awaited<ReturnType<typeof clientMocks.sessionMessages>>;
    pageB.nextCursor = 'cursor-a';
    clientMocks.sessionMessages.mockImplementation(async (_id, options) => {
      if (options?.before === 'cursor-a') return pageA;
      if (options?.before === 'cursor-b') return pageB;
      throw new Error(`Unexpected cursor ${options?.before}`);
    });
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(storePath('messages', [userEntry('message-3')]));
    flushSolid();
    messageWindow.setSessionHistoryCursor('session-1', 'cursor-a');
    flushSolid();

    await hookModule.loadOlderSessionHistoryPage('session-1');
    flushSolid();
    await hookModule.loadOlderSessionHistoryPage('session-1');
    flushSolid();

    expect(messageWindow.getSessionHistoryCursor('session-1')).toBeUndefined();
    expect(clientMocks.sessionMessages).toHaveBeenCalledTimes(2);
  });

  it('terminates a prompt cursor cycle across separate history requests', async () => {
    const { hookModule, messageWindow } = await loadModulesWithMessageWindow();
    // SAFETY: The test installs the typed mock implementation before this statement.
    const pageA = [userEntry('prompt-a')] as Awaited<
      ReturnType<typeof clientMocks.sessionMessages>
    >;
    pageA.nextCursor = 'cursor-b';
    // SAFETY: The test installs the typed mock implementation before this statement.
    const pageB = [userEntry('prompt-b')] as Awaited<
      ReturnType<typeof clientMocks.sessionMessages>
    >;
    pageB.nextCursor = 'cursor-a';
    clientMocks.sessionMessages.mockImplementation(async (_id, options) => {
      if (options?.before === 'cursor-a') return pageA;
      if (options?.before === 'cursor-b') return pageB;
      throw new Error(`Unexpected cursor ${options?.before}`);
    });
    messageWindow.setSessionHistoryPromptCursor('session-1', 'cursor-a');
    flushSolid();

    await hookModule.loadOlderSessionPrompts('session-1');
    flushSolid();
    await hookModule.loadOlderSessionPrompts('session-1');
    flushSolid();

    expect(messageWindow.getSessionHistoryPromptCursor('session-1')).toBeUndefined();
    expect(clientMocks.sessionMessages).toHaveBeenCalledTimes(2);
  });

  it('canonically resyncs and resets history after a committed revert', async () => {
    const handlers = captureServerEventHandlers();
    flushSolid();
    mockRuntimeBootstrap();
    // SAFETY: The fixture provides the string fields read by this statement.
    clientMocks.sessionGet.mockImplementation(async (id) => session(id as string));
    clientMocks.sessionMessages.mockResolvedValue([userEntry('message-kept')]);

    const { stateModule, hookModule, messageWindow } = await loadModulesWithMessageWindow();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      await waitFor(() => expect(handlers.has('session.next.revert.committed')).toBe(true));
      flushSolid();
      stateModule.setState(storePath('sessions', [session('session-1')]));
      flushSolid();
      stateModule.setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      stateModule.setState(
        storePath('messages', [userEntry('message-kept'), userEntry('message-reverted')])
      );
      flushSolid();
      messageWindow.setSessionHistoryCursor('session-1', 'cursor-old');
      flushSolid();
      messageWindow.setSessionHistoryPrompts('session-1', [userEntry('prompt-old')]);
      flushSolid();
      messageWindow.cacheSessionHistoryPage('session-1', 'page-old', [
        userEntry('message-reverted'),
      ]);

      handlers.get('session.next.revert.committed')?.({
        properties: { sessionID: 'session-1', messageID: 'message-reverted' },
      });
      flushSolid();

      await waitFor(() => {
        expect(stateModule.state.messages.map((entry) => entry.info.id)).toEqual(['message-kept']);
      });
      flushSolid();
      expect(messageWindow.getSessionHistoryCursor('session-1')).toBeUndefined();
      expect(messageWindow.getSessionHistoryPrompts('session-1')).toEqual([]);
      expect(messageWindow.takeCachedSessionHistoryPage('session-1', 'page-old')).toBeUndefined();
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('refreshes the session revert boundary when another client stages or clears a rewind', async () => {
    const handlers = captureServerEventHandlers();
    flushSolid();
    mockRuntimeBootstrap();
    let staged = true;
    let updated = 1;
    // OpenCode advances `time.updated` whenever it stages, clears, or commits a rewind.
    clientMocks.sessionGet.mockImplementation(async (id) => {
      // SAFETY: The fixture provides the string fields read by this statement.
      const info: Session = { ...session(id as string), time: { created: 0, updated: updated++ } };
      if (staged) info.revert = { messageID: 'message-reverted' };
      return info;
    });

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      await waitFor(() => expect(handlers.has('session.next.revert.staged')).toBe(true));
      stateModule.setState(storePath('sessions', [session('session-1')]));
      stateModule.setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      clientMocks.sessionGet.mockClear();

      handlers.get('session.next.revert.staged')?.({
        properties: { sessionID: 'session-1', revert: { messageID: 'message-reverted' } },
      });
      await waitFor(() => {
        flushSolid();
        expect(stateModule.state.sessions[0]?.revert?.messageID).toBe('message-reverted');
      });

      staged = false;
      handlers.get('session.next.revert.cleared')?.({ properties: { sessionID: 'session-1' } });
      await waitFor(() => {
        flushSolid();
        expect(stateModule.state.sessions[0]?.revert).toBeUndefined();
      });
      expect(clientMocks.sessionGet).toHaveBeenCalledTimes(2);

      handlers.get('session.next.revert.staged')?.({
        properties: { sessionID: 'other-session', revert: { messageID: 'message-other' } },
      });
      flushSolid();
      expect(clientMocks.sessionGet).toHaveBeenCalledTimes(2);
    } finally {
      dispose();
      flushSolid();
    }
  });
});
