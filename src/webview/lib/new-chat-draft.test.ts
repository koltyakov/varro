import { createMemo, createRoot, flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { editingMessage, resetMessageEditState, startEditingMessage } from './message-edit-state';
import {
  adoptFirstSend,
  beginFirstSend,
  firstSendPending,
  listSendPending,
  getComposerWorkspacePath,
  setNewChatDraftSetup,
  startNewChatDraft,
  takeNewChatDraftSetup,
} from './new-chat-draft';
import { getPersistedLastOpenedView } from './state-view-persistence';
import {
  getPersistedSelectedAgent,
  getPersistedSelectedModel,
  getSelectedAgentForSession,
  getSelectedModelForSession,
  composerFocusKey,
  inputText,
  resetDefaultAppState,
  setInputText,
  setSelectedModel,
  setSelectedAgent,
  setState,
  state,
} from './state';

type TestRuntimeValue =
  | string
  | number
  | boolean
  | bigint
  | symbol
  | null
  | undefined
  | TestRuntimeObject
  | readonly TestRuntimeValue[];
interface TestRuntimeObject {
  readonly [key: string]: TestRuntimeValue;
  readonly type?: string;
  readonly id?: string | number;
  readonly message?: string;
}

declare global {
  interface Window {
    __sendToExtension?: (message: TestRuntimeValue) => void;
  }
}

describe('startNewChatDraft', () => {
  beforeEach(() => {
    resetDefaultAppState();
    flushSolid();
    resetMessageEditState();
    flushSolid();
    window.__sendToExtension = vi.fn();
  });

  afterEach(() => {
    resetMessageEditState();
    flushSolid();
    delete window.__sendToExtension;
  });

  it('hands a setup guide only to a session created from the same draft', () => {
    startNewChatDraft();
    flushSolid();
    setNewChatDraftSetup({ kind: 'mcp', scope: 'global' });
    expect(takeNewChatDraftSetup()).toEqual({ kind: 'mcp', scope: 'global' });
    expect(takeNewChatDraftSetup()).toBeNull();

    setNewChatDraftSetup({ kind: 'skill', scope: 'project' });
    startNewChatDraft();
    flushSolid();
    expect(takeNewChatDraftSetup()).toBeNull();
  });

  it('keeps the first send scoped to its draft and the session that adopted it', () => {
    startNewChatDraft();
    flushSolid();
    const finish = beginFirstSend(null);
    flushSolid();
    expect(firstSendPending()).toBe(true);
    setState(storePath('activeSessionId', 'created'));
    adoptFirstSend('created');
    flushSolid();
    expect(firstSendPending()).toBe(true);
    setState(storePath('activeSessionId', 'other'));
    flushSolid();
    expect(firstSendPending()).toBe(false);
    startNewChatDraft();
    flushSolid();
    expect(firstSendPending()).toBe(false);
    const finishNext = beginFirstSend(null);
    finish?.();
    flushSolid();
    expect(firstSendPending()).toBe(true);
    finishNext?.();
    flushSolid();
    expect(firstSendPending()).toBe(false);
  });

  it('tracks only first sends started from the session list as list sends', () => {
    startNewChatDraft();
    flushSolid();
    const finishChatSend = beginFirstSend(null);
    flushSolid();
    expect(listSendPending()).toBe(false);
    finishChatSend?.();

    const finishListSend = beginFirstSend(null, true);
    flushSolid();
    expect(listSendPending()).toBe(true);
    setState(storePath('activeSessionId', 'created'));
    adoptFirstSend('created');
    flushSolid();
    expect(listSendPending()).toBe(true);
    finishListSend?.();
    flushSolid();
    expect(listSendPending()).toBe(false);
  });

  it('remembers the new chat instead of the session it just left', () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();

    startNewChatDraft();
    flushSolid();

    expect(state.activeSessionId).toBeNull();
    expect(getPersistedLastOpenedView()?.type).toBe('new-session');
  });

  it('preserves the complete composer draft', () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(
      storePath('sessions', [
        {
          id: 'session-1',
          projectID: 'project-1',
          directory: '/repo',
          title: 'Existing session',
          version: '1',
          time: { created: 1, updated: 2 },
        },
      ])
    );
    flushSolid();
    setInputText('Use this history prompt [image.png]');
    flushSolid();
    setState(
      storePath('droppedFiles', [
        { path: '/repo/src/app.ts', relativePath: 'src/app.ts', type: 'file' },
      ])
    );
    flushSolid();
    setState(
      storePath('clipboardImages', [
        { id: 'image-1', url: 'blob:image', mime: 'image/png', filename: 'image.png', size: 10 },
        {
          id: 'image-2',
          url: 'blob:image-2',
          mime: 'image/png',
          filename: 'image-2.png',
          size: 20,
        },
      ])
    );
    flushSolid();
    setState(storePath('terminalSelection', { text: 'npm test', terminalName: 'zsh' }));
    flushSolid();

    startNewChatDraft();
    flushSolid();

    expect(inputText()).toBe('Use this history prompt [image.png]');
    expect(state.activeSessionId).toBeNull();
    expect(state.droppedFiles).toEqual([
      { path: '/repo/src/app.ts', relativePath: 'src/app.ts', type: 'file' },
    ]);
    expect(state.clipboardImages).toEqual([
      { id: 'image-1', url: 'blob:image', mime: 'image/png', filename: 'image.png', size: 10 },
      {
        id: 'image-2',
        url: 'blob:image-2',
        mime: 'image/png',
        filename: 'image-2.png',
        size: 20,
      },
    ]);
    expect(state.terminalSelection).toEqual({ text: 'npm test', terminalName: 'zsh' });
    expect(window.__sendToExtension).not.toHaveBeenCalledWith({ type: 'files/clear' });
    expect(window.__sendToExtension).not.toHaveBeenCalledWith({
      type: 'terminal-selection/clear',
    });
  });

  it('exits message edit mode without replacing the crafted text', () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setInputText('Start a separate conversation');
    flushSolid();
    startEditingMessage('message-1', 'session-1', 'Edit old message');
    flushSolid();

    startNewChatDraft();
    flushSolid();

    expect(inputText()).toBe('Start a separate conversation');
    expect(editingMessage()).toBeNull();
  });

  it.each([
    ['ask', 'build'],
    ['plan', 'build'],
    ['build', 'build'],
    ['custom', 'custom'],
  ])('after using %s starts in %s without changing the previous session', (agent, expected) => {
    setState(
      storePath('agents', [
        { name: 'ask', mode: 'primary', builtIn: false, permission: {}, tools: {} },
        { name: 'plan', mode: 'primary', builtIn: true, permission: {}, tools: {} },
        { name: 'custom', mode: 'primary', builtIn: false, permission: {}, tools: {} },
        { name: 'build', mode: 'primary', builtIn: true, permission: {}, tools: {} },
      ])
    );
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setSelectedAgent(agent, { sessionId: 'session-1' });
    flushSolid();

    startNewChatDraft();
    flushSolid();

    expect(state.activeSessionId).toBeNull();
    expect(state.selectedAgent).toBe(expected);
    expect(getSelectedAgentForSession('session-1')).toBe(agent);
  });

  it.each(['ask', 'plan'])('keeps a remembered custom agent after using %s', (agent) => {
    setState(
      storePath('agents', [
        { name: agent, mode: 'primary', builtIn: false, permission: {}, tools: {} },
        { name: 'build', mode: 'primary', builtIn: true, permission: {}, tools: {} },
        { name: 'custom', mode: 'primary', builtIn: false, permission: {}, tools: {} },
      ])
    );
    setSelectedAgent('custom');
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setSelectedAgent(agent, { sessionId: 'session-1' });
    flushSolid();

    startNewChatDraft();
    flushSolid();

    expect(state.selectedAgent).toBe('custom');
    expect(getSelectedAgentForSession('session-1')).toBe(agent);
  });

  it('does not carry the Plan model into a new Build chat', () => {
    const buildModel = { providerID: 'openai', modelID: 'gpt-5' };
    const planModel = { providerID: 'openai', modelID: 'gpt-4o' };
    const capabilities = { toolcall: true };
    const cost = { input: 0, output: 0 };
    setState(
      storePath('providers', [
        {
          id: 'openai',
          name: 'OpenAI',
          source: 'api',
          models: {
            'gpt-5': { id: 'gpt-5', name: 'GPT-5', capabilities, cost },
            'gpt-4o': { id: 'gpt-4o', name: 'GPT-4o', capabilities, cost },
          },
        },
      ])
    );
    setState(
      storePath('agents', [
        { name: 'build', mode: 'primary', builtIn: true, permission: {}, tools: {} },
        {
          name: 'plan',
          mode: 'primary',
          builtIn: true,
          permission: {},
          tools: {},
          model: planModel,
        },
      ])
    );
    setSelectedModel({ ...buildModel });
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setSelectedAgent('plan', { sessionId: 'session-1' });
    setSelectedModel({ ...planModel }, { sessionId: 'session-1', persistGlobal: false });
    flushSolid();

    startNewChatDraft();
    flushSolid();

    expect(state.selectedAgent).toBe('build');
    expect(state.selectedModel).toEqual(buildModel);
  });

  it('restores the last explicit choice instead of a loaded session agent', () => {
    setState(
      storePath('agents', [
        { name: 'custom', mode: 'primary', builtIn: false, permission: {}, tools: {} },
        { name: 'build', mode: 'primary', builtIn: true, permission: {}, tools: {} },
      ])
    );
    flushSolid();
    setSelectedAgent('custom');
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setSelectedAgent('build', { sessionId: 'session-1', persistGlobal: false });
    flushSolid();

    startNewChatDraft();
    flushSolid();

    expect(state.selectedAgent).toBe('custom');
    expect(getSelectedAgentForSession('session-1')).toBe('build');
    expect(getPersistedSelectedAgent()).toBe('custom');
  });

  it('falls back without overwriting an unavailable saved agent', () => {
    setState(
      storePath('agents', [
        { name: 'build', mode: 'primary', builtIn: true, permission: {}, tools: {} },
      ])
    );
    flushSolid();
    setSelectedAgent('custom');
    flushSolid();

    startNewChatDraft();
    flushSolid();

    expect(state.selectedAgent).toBe('build');
    expect(getPersistedSelectedAgent()).toBe('custom');
  });

  it('clears message loading immediately when a slow session load is abandoned', () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(storePath('messagesLoading', true));
    flushSolid();

    startNewChatDraft();
    flushSolid();

    expect(state.activeSessionId).toBeNull();
    expect(state.messagesLoading).toBe(false);
  });

  it('detaches an active transcript before clearing it after the next paint', () => {
    vi.useFakeTimers();
    const frameCallbacks: FrameRequestCallback[] = [];
    const requestAnimationFrameSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback) => {
        frameCallbacks.push(callback);
        return frameCallbacks.length;
      });
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(
      storePath('messages', [
        {
          info: {
            id: 'message-1',
            sessionID: 'session-1',
            role: 'user',
            time: { created: 1 },
            agent: 'build',
            model: { providerID: 'openai', modelID: 'gpt-5' },
          },
          parts: [],
        },
      ])
    );
    flushSolid();

    try {
      startNewChatDraft();
      flushSolid();

      expect(state.activeSessionId).toBeNull();
      expect(state.messages).toHaveLength(1);
      expect(frameCallbacks).toHaveLength(1);

      frameCallbacks[0]!(0);
      vi.runAllTimers();
      flushSolid();

      expect(state.messages).toEqual([]);
    } finally {
      requestAnimationFrameSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('does not clear a session selected before deferred draft cleanup', () => {
    vi.useFakeTimers();
    const frameCallbacks: FrameRequestCallback[] = [];
    const requestAnimationFrameSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback) => {
        frameCallbacks.push(callback);
        return frameCallbacks.length;
      });
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(
      storePath('messages', [
        {
          info: {
            id: 'message-1',
            sessionID: 'session-1',
            role: 'user',
            time: { created: 1 },
            agent: 'build',
            model: { providerID: 'openai', modelID: 'gpt-5' },
          },
          parts: [],
        },
      ])
    );
    flushSolid();

    try {
      startNewChatDraft();
      flushSolid();
      setState(storePath('activeSessionId', 'session-2'));
      flushSolid();
      setState(
        storePath('messages', [
          {
            info: {
              id: 'message-2',
              sessionID: 'session-2',
              role: 'user',
              time: { created: 2 },
              agent: 'build',
              model: { providerID: 'openai', modelID: 'gpt-5' },
            },
            parts: [],
          },
        ])
      );
      flushSolid();

      frameCallbacks[0]!(0);
      vi.runAllTimers();
      flushSolid();

      expect(state.messages.map((message) => message.info.id)).toEqual(['message-2']);
    } finally {
      requestAnimationFrameSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('does not reuse a blank-looking session while its messages are loading', () => {
    setState(
      storePath('sessions', [
        {
          id: 'session-1',
          projectID: 'project-1',
          directory: '/repo',
          title: 'New session',
          version: '1',
          time: { created: 1, updated: 1 },
        },
      ])
    );
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(storePath('messagesLoading', true));
    flushSolid();

    startNewChatDraft();
    flushSolid();

    expect(state.activeSessionId).toBeNull();
    expect(state.messagesLoading).toBe(false);
  });

  it('updates the mounted composer when switching between worktree drafts', () => {
    startNewChatDraft('/worktrees/first');
    flushSolid();
    const composer = createRoot((dispose) => ({
      directory: createMemo(() => getComposerWorkspacePath()),
      dispose,
    }));
    try {
      expect(composer.directory()).toBe('/worktrees/first');
      startNewChatDraft('/worktrees/second');
      flushSolid();
      expect(composer.directory()).toBe('/worktrees/second');

      startNewChatDraft();
      flushSolid();
      expect(composer.directory()).toBeNull();
    } finally {
      composer.dispose();
    }
  });

  it('scopes a new chat draft to the requested directory until a plain new chat', () => {
    startNewChatDraft('/worktrees/feature');
    flushSolid();

    expect(getComposerWorkspacePath()).toBe('/worktrees/feature');

    startNewChatDraft();
    flushSolid();

    expect(getComposerWorkspacePath()).toBeNull();
  });

  it('detaches an untouched blank session in another directory for a scoped draft', () => {
    setState(
      storePath('sessions', [
        {
          id: 'session-1',
          projectID: 'project-1',
          directory: '/repo',
          title: 'New session',
          version: '1',
          time: { created: 1, updated: 1 },
        },
      ])
    );
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();

    startNewChatDraft('/worktrees/feature');
    flushSolid();

    expect(state.activeSessionId).toBeNull();
    expect(getComposerWorkspacePath()).toBe('/worktrees/feature');
  });

  it('focuses the composer and resets Ask when reusing an untouched blank session', () => {
    setState(
      storePath('agents', [
        { name: 'ask', mode: 'primary', builtIn: false, permission: {}, tools: {} },
        { name: 'build', mode: 'primary', builtIn: true, permission: {}, tools: {} },
      ])
    );
    flushSolid();
    setState(
      storePath('sessions', [
        {
          id: 'session-1',
          projectID: 'project-1',
          directory: '/repo',
          title: 'New session',
          version: '1',
          time: { created: 1, updated: 1 },
        },
      ])
    );
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    const previousFocusKey = composerFocusKey();

    setSelectedAgent('ask', { sessionId: 'session-1' });
    flushSolid();

    startNewChatDraft();
    flushSolid();

    expect(state.activeSessionId).toBe('session-1');
    expect(state.selectedAgent).toBe('build');
    expect(getSelectedAgentForSession('session-1')).toBe('build');
    expect(composerFocusKey()).toBe(previousFocusKey + 1);
  });

  it('restores global model and reasoning defaults for a new chat', () => {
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
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(
      storePath('sessions', [
        {
          id: 'session-1',
          projectID: 'project-1',
          directory: '/repo',
          title: 'Existing session',
          version: '1',
          time: { created: 1, updated: 2 },
        },
      ])
    );
    flushSolid();
    setSelectedModel({ ...defaultModel });
    flushSolid();
    setSelectedModel({ ...sessionModel }, { sessionId: 'session-1', persistGlobal: false });
    flushSolid();

    startNewChatDraft();
    flushSolid();

    expect(state.activeSessionId).toBeNull();
    expect(state.selectedModel).toEqual(defaultModel);
    expect(getPersistedSelectedModel()).toEqual(defaultModel);
    expect(getSelectedModelForSession('session-1')).toEqual(sessionModel);
  });
});
