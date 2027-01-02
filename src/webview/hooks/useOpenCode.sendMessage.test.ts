import { flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PermissionRule } from '../../shared/opencode-types';
import { HELD_BEFORE_ADMISSION } from '../../shared/opencode-endpoints';
import type { DroppedFile } from '../../shared/protocol';
import {
  assistantMessage,
  captureBridgeHandler,
  getBridgeMocks,
  getClientMocks,
  gpt4oProvider,
  loadAndMountUseOpenCode,
  loadModules,
  mountUseOpenCode,
  primaryAgent,
  provider,
  session,
  todoPart,
  userMessage,
  waitFor,
} from './useOpenCode.test-support';
import { deferred } from '../test-fixtures';

const clientMocks = getClientMocks();
const bridgeMocks = getBridgeMocks();
const OPEN_CODE_MESSAGE_ID = /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/;

function sessionInWorkspace(id: string) {
  return {
    ...session(id),
    directory: id === 'session-old' ? '/repo-old' : '/repo-new',
  };
}

/**
 * Serves every accepted prompt back from history, as OpenCode does once it persists a send.
 * An empty post-send history would make the runtime wait out its real 250 + 750 ms sync retries.
 */
function serveAcceptedPrompts() {
  clientMocks.sessionMessages.mockImplementation(async (sessionId: string) =>
    clientMocks.sessionSendAsync.mock.calls
      .filter(([id]) => id === sessionId)
      .map((_call, index) => ({
        info: { ...userMessage(`user-accepted-${index}`), sessionID: sessionId },
        parts: [],
      }))
  );
}

/**
 * Runs a send whose post-send history stays empty, as before OpenCode persists the prompt, and
 * steps fake time through both delayed history retries (250 ms, then 750 ms more).
 * Returns the send result and the session IDs of the history reads at each checkpoint.
 */
async function sendThroughEmptyHistoryRetries(
  send: () => Promise<boolean>,
  onDispatched?: () => void
) {
  clientMocks.sessionMessages.mockResolvedValue([]);
  const readTargets = () => clientMocks.sessionMessages.mock.calls.map(([id]) => String(id));
  vi.useFakeTimers();
  try {
    const sending = send();
    await vi.advanceTimersByTimeAsync(0);
    expect(clientMocks.sessionSendAsync).toHaveBeenCalledOnce();
    onDispatched?.();
    const atDispatch = readTargets();
    await vi.advanceTimersByTimeAsync(249);
    const before250 = readTargets();
    await vi.advanceTimersByTimeAsync(1);
    const at250 = readTargets();
    await vi.advanceTimersByTimeAsync(749);
    const before1000 = readTargets();
    await vi.advanceTimersByTimeAsync(1);
    const at1000 = readTargets();
    return { result: await sending, atDispatch, before250, at250, before1000, at1000 };
  } finally {
    vi.useRealTimers();
  }
}

/** OpenAI with a vision-capable GPT-4o and a text-only GPT-5. */
function visionGpt4oAndGpt5Provider() {
  return provider('openai', {
    'gpt-4o': {
      id: 'gpt-4o',
      name: 'GPT-4o',
      capabilities: { toolcall: true, vision: true },
      cost: { input: 0, output: 0 },
    },
    'gpt-5': {
      id: 'gpt-5',
      name: 'GPT-5',
      capabilities: { toolcall: true },
      cost: { input: 0, output: 0 },
    },
  });
}

/** Loads fresh modules with session-1 active and a vision-capable GPT-4o selected. */
async function loadWithVisionGpt4oSelected() {
  const { stateModule, hookModule } = await loadModules();
  flushSolid();

  stateModule.setState(storePath('activeSessionId', 'session-1'));
  flushSolid();
  stateModule.setState(storePath('sessions', [session()]));
  flushSolid();
  stateModule.setState(storePath('providers', [gpt4oProvider({ toolcall: true, vision: true })]));
  flushSolid();
  stateModule.setState(storePath('providerDefaults', { openai: 'gpt-4o' }));
  flushSolid();
  stateModule.setSelectedModel({ providerID: 'openai', modelID: 'gpt-4o' });
  flushSolid();
  return { stateModule, hookModule };
}

describe('sendMessage', () => {
  // Keep cold runtime imports out of the assertion timeout. A timed-out import can
  // otherwise overlap the next test's module reset and mix separate store instances.
  beforeEach(async () => {
    await loadModules();
    flushSolid();
  }, 15_000);

  it.each([
    { kind: 'prompt', server: 'busy' },
    { kind: 'prompt', server: 'idle' },
    { kind: 'command', server: 'busy' },
    { kind: 'command', server: 'idle' },
  ] as const)(
    'shows the server as $server after a failed $kind, even right after another status read',
    async ({ kind, server }) => {
      const { stateModule: app, hookModule } = await loadWithVisionGpt4oSelected();
      app.setState(
        storePath('commands', [{ name: 'goal', template: '', source: 'command' as const }])
      );
      flushSolid();
      clientMocks.sessionGet.mockResolvedValue(session());
      clientMocks.sessionMessages.mockResolvedValue([]);
      clientMocks.sessionStatus.mockResolvedValue({});
      const fail = async () => {
        // A poll reads the status, and then another client starts a turn.
        await hookModule.recheckSessionStatus('session-1');
        clientMocks.sessionStatus.mockResolvedValue({ 'session-1': { type: server } });
        throw new Error('Connection lost');
      };
      clientMocks.sessionSendAsync.mockImplementationOnce(fail);
      clientMocks.sessionCommand.mockImplementationOnce(fail);

      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        await expect(
          kind === 'prompt'
            ? hookModule.sendMessage('hello')
            : hookModule.runSlashCommandByName('goal', '')
        ).resolves.toBe(false);
      } finally {
        vi.useRealTimers();
      }
      flushSolid();

      expect(app.isActiveSessionWorking()).toBe(server === 'busy');
      expect(app.error()).toContain('Connection lost');
    }
  );

  it.each(['prompt', 'steer', 'queue', 'edit'] as const)(
    'withholds a stopped %s across asynchronous preparation',
    async (kind) => {
      const { stateModule: app, hookModule } = await loadWithVisionGpt4oSelected();
      const gate = deferred<boolean>();
      const validate = vi.fn(() => gate.promise);
      clientMocks.sessionAbort.mockResolvedValue(true);
      clientMocks.sessionGet.mockResolvedValue(session());
      clientMocks.sessionMessages.mockResolvedValue([]);
      clientMocks.sessionDeleteMessage.mockImplementation(validate);
      app.replaceMessages([{ info: userMessage('user-1'), parts: [] }]);
      flushSolid();
      const sending =
        kind === 'edit'
          ? hookModule.editMessage('user-1', 'replacement')
          : hookModule.sendMessage('pending', {
              validateBeforeSend: validate,
              delivery: kind === 'steer' ? 'steer' : undefined,
              queuedMessageDispatch: kind === 'queue' ? { itemId: 'q', lease: 1 } : undefined,
            });
      await waitFor(() => expect(validate).toHaveBeenCalledOnce());
      await hookModule.abortSession();
      gate.resolve(true);
      expect(await sending).toBe(false);
      flushSolid();
      expect(clientMocks.sessionSendAsync).not.toHaveBeenCalled();
      expect(app.state.messages.some((entry) => entry.info.id !== 'user-1')).toBe(false);
    }
  );

  it.each(['creation', 'first admission', 'command'] as const)(
    'honors Stop during %s and keeps later sends',
    async (when) => {
      const { stateModule: app, hookModule } = await loadModules();
      const created = deferred<ReturnType<typeof session>>();
      const admitted = deferred<void>();
      const root = session('created-stop');
      clientMocks.sessionCreate.mockReturnValue(created.promise);
      clientMocks.sessionGet.mockResolvedValue(root);
      clientMocks.sessionUpdate.mockResolvedValue(root);
      clientMocks.sessionAbort.mockResolvedValue(true);
      clientMocks.sessionStatus.mockResolvedValue({});
      clientMocks.sessionSendAsync.mockImplementationOnce(() => admitted.promise);
      serveAcceptedPrompts();
      app.setState(storePath('commands', [{ name: 'test', template: '', source: 'command' }]));
      app.setState(storePath('providers', [gpt4oProvider()]));
      app.setSelectedModel({ providerID: 'openai', modelID: 'gpt-4o' });
      flushSolid();
      const p =
        when === 'command'
          ? hookModule.runSlashCommandByName('test', '')
          : hookModule.sendMessage('P');
      await waitFor(() => expect(clientMocks.sessionCreate).toHaveBeenCalledOnce());
      const q = when === 'command' ? undefined : hookModule.sendMessage('Q');
      if (when === 'first admission') {
        created.resolve(root);
        await waitFor(() => expect(clientMocks.sessionSendAsync).toHaveBeenCalledOnce());
      }
      const stop = hookModule.abortSession();
      const later = when === 'command' ? undefined : hookModule.sendMessage('R');
      created.resolve(root);
      admitted.resolve();
      await stop;
      expect(await p).toBe(when === 'first admission');
      if (q) expect(await q).toBe(false);
      expect(clientMocks.sessionCommand).not.toHaveBeenCalled();
      expect(await (later ?? hookModule.sendMessage('R'))).toBe(true);
      expect(clientMocks.sessionSendAsync).toHaveBeenCalledTimes(
        when === 'first admission' ? 2 : 1
      );
      expect(clientMocks.sessionCreate).toHaveBeenCalledOnce();
      expect(clientMocks.sessionSendAsync).toHaveBeenLastCalledWith(
        root.id,
        expect.objectContaining({
          parts: expect.arrayContaining([expect.objectContaining({ text: 'R' })]),
        }),
        { directory: root.directory }
      );
    }
  );

  it('keeps busy through double Stop and gates an immediate later send on acknowledgement', async () => {
    const { stateModule: app, hookModule } = await loadWithVisionGpt4oSelected();
    const ack = deferred<boolean>();
    clientMocks.sessionAbort.mockReturnValue(ack.promise);
    clientMocks.sessionGet.mockResolvedValue(session());
    serveAcceptedPrompts();
    app.setState(storePath('sessionStatus', 'session-1', { type: 'busy' }));
    flushSolid();
    const first = hookModule.abortSession();
    const second = hookModule.abortSession();
    flushSolid();
    expect(app.state.sessionStatus['session-1']?.type).toBe('busy');
    expect(clientMocks.sessionAbort).toHaveBeenCalledOnce();
    const later = hookModule.sendMessage('later');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(clientMocks.sessionSendAsync).not.toHaveBeenCalled();
    ack.resolve(true);
    await Promise.all([first, second]);
    expect(await later).toBe(true);
    expect(clientMocks.sessionSendAsync).toHaveBeenCalledOnce();
  });

  it.each([
    ['/outside', undefined],
    ['/outside', 'queued'],
    ['/worktrees/feature', undefined],
    ['/worktrees/feature', 'queued'],
  ] as const)(
    'sends to a moved session in %s with target=%s despite stale availability metadata',
    async (directory, target) => {
      const { stateModule, hookModule } = await loadModules();
      flushSolid();
      const moved = {
        ...session(),
        directory,
        transfer: { originDirectory: '/repo', available: false },
      };
      stateModule.setState(storePath('activeSessionId', target ? 'other-session' : 'session-1'));
      flushSolid();
      stateModule.setState(storePath('sessions', [moved]));
      flushSolid();
      stateModule.setState(storePath('transferredSessions', { 'session-1': directory }));
      flushSolid();
      stateModule.setInputText('Unsent draft');
      flushSolid();
      clientMocks.sessionSendAsync.mockResolvedValue(undefined);
      clientMocks.sessionGet.mockResolvedValue(moved);
      // History stays empty after the send, so the runtime retries its read twice.
      const run = await sendThroughEmptyHistoryRetries(() =>
        hookModule.sendMessage(
          'Continue here',
          target ? { targetSessionId: 'session-1' } : undefined
        )
      );
      expect(run.result).toBe(true);
      flushSolid();
      expect(clientMocks.sessionSendAsync).toHaveBeenCalledWith('session-1', expect.anything(), {
        directory,
      });
      expect(clientMocks.sessionCreate).not.toHaveBeenCalled();
      // The delayed retries read the target session, not the session that is on screen.
      expect(run.before250).toEqual(run.atDispatch);
      expect(run.at250).toEqual([...run.atDispatch, 'session-1']);
      expect(run.before1000).toEqual(run.at250);
      expect(run.at1000).toEqual([...run.at250, 'session-1']);
    }
  );

  it('clears the old read-only marker after reloading a verified worktree and sends there', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    const directory = '/worktrees/feature';
    const moved = {
      ...session(),
      directory,
      transfer: { originDirectory: '/repo', available: false },
    };
    stateModule.setState(storePath('activeSessionId', moved.id));
    flushSolid();
    stateModule.setState(storePath('sessions', [moved]));
    flushSolid();
    stateModule.setState(storePath('transferredSessions', { [moved.id]: directory }));
    flushSolid();
    stateModule.setInputText('Continue from here');
    flushSolid();
    clientMocks.sessionGet.mockResolvedValue({
      ...moved,
      transfer: { ...moved.transfer, available: true },
    });
    serveAcceptedPrompts();
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.sessionSendAsync.mockResolvedValue(undefined);

    await hookModule.selectSession(moved.id, { directory, preserveTranscript: true });
    flushSolid();

    expect(stateModule.state.transferredSessions[moved.id]).toBeUndefined();
    expect(
      stateModule.state.sessions.find((entry) => entry.id === moved.id)?.transfer?.available
    ).toBe(true);
    expect(stateModule.inputText()).toBe('Continue from here');
    expect(await hookModule.sendMessage('Continue from here')).toBe(true);
    flushSolid();
    expect(clientMocks.sessionSendAsync).toHaveBeenCalledWith(moved.id, expect.anything(), {
      directory,
    });
    expect(clientMocks.sessionCreate).not.toHaveBeenCalled();
  });

  it('keeps the latest Build selection when older Ask confirmations arrive before send', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(storePath('sessions', [session()]));
    flushSolid();
    for (const agent of ['ask', 'build', 'ask', 'build']) {
      stateModule.setSelectedAgent(agent, { sessionId: 'session-1' });
      flushSolid();
    }
    stateModule.applySessionSelectedAgentUpdate('session-1', 'ask');
    flushSolid();
    clientMocks.sessionSendAsync.mockResolvedValue(undefined);
    clientMocks.sessionGet.mockResolvedValue(session());
    serveAcceptedPrompts();

    await hookModule.sendMessage('Implement the change');
    flushSolid();

    expect(clientMocks.sessionSendAsync).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({ agent: 'build' }),
      { directory: '/repo' }
    );
  });

  it('sends the first prompt to the newly created worktree session outside the open folder', async () => {
    const { stateModule, hookModule } = await loadModules();
    const directory = '/worktrees/feature';
    const created = { ...session('session-worktree'), directory };
    stateModule.setState(
      storePath('editorContext', {
        workspacePath: '/repo',
        workspaceFolders: [{ name: 'Repo', path: '/repo' }],
        activeFile: null,
        selection: null,
        diagnostics: [],
      })
    );
    stateModule.setState(storePath('providers', [gpt4oProvider()]));
    flushSolid();
    stateModule.setSelectedModel({ providerID: 'openai', modelID: 'gpt-4o' });
    flushSolid();
    clientMocks.sessionCreate.mockResolvedValue(created);
    clientMocks.sessionGet.mockResolvedValue(created);
    clientMocks.sessionSendAsync.mockResolvedValue(undefined);
    serveAcceptedPrompts();

    expect(
      await hookModule.sendMessage('Review this worktree', {
        newSessionWorkspace: { scope: 'folder', directory },
      })
    ).toBe(true);
    flushSolid();
    expect(clientMocks.sessionCreate).toHaveBeenCalledWith(expect.anything(), { directory });
    expect(stateModule.getPersistedLastOpenedView()).toMatchObject({
      type: 'session',
      sessionId: created.id,
      directory,
    });
    expect(clientMocks.sessionSendAsync).toHaveBeenCalledWith(created.id, expect.anything(), {
      directory,
    });
  });

  it('updates permissions in the new workspace session directory before sending', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.setState(
      storePath('editorContext', {
        workspacePath: '/repo-a',
        workspaceDirectory: '/workspace',
        workspaceFolders: [
          { name: 'Repo A', path: '/repo-a' },
          { name: 'Repo B', path: '/repo-b' },
        ],
        activeFile: null,
        selection: null,
        diagnostics: [],
      })
    );
    flushSolid();
    stateModule.setPermissionModeForSession(null, 'full');
    flushSolid();
    stateModule.setState(storePath('providers', [gpt4oProvider()]));
    flushSolid();
    stateModule.setSelectedModel({ providerID: 'openai', modelID: 'gpt-4o' });
    flushSolid();
    const created = { ...session('session-workspace'), directory: '/workspace' };
    clientMocks.sessionCreate.mockImplementation(
      async (body?: { permission?: PermissionRule[] }) => ({
        ...created,
        // V2 projects both shell aliases back to bash, triggering the pre-send rule update.
        permission: body?.permission?.map((rule) => ({
          ...rule,
          permission: rule.permission === 'shell' ? 'bash' : rule.permission,
        })),
      })
    );
    const rulesSaved = deferred<void>();
    clientMocks.sessionUpdate.mockImplementation(async (_id, body, options) => {
      if (options?.directory !== created.directory) throw new Error('404 Session not found');
      await rulesSaved.promise;
      return { ...created, ...body };
    });
    clientMocks.varroSessionUpdatePermissionMode.mockImplementation(async () => {
      // The host confirms the mode through a snapshot before the update resolves.
      stateModule.applySessionPermissionModesSnapshot({ [created.id]: 'full' });
      return created;
    });
    clientMocks.sessionGet.mockResolvedValue(created);
    clientMocks.sessionSendAsync.mockResolvedValue(undefined);
    serveAcceptedPrompts();

    vi.useFakeTimers();
    try {
      const sending = hookModule.sendMessage('List workspace projects', {
        newSessionWorkspace: { scope: 'workspace', directory: '/workspace' },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(clientMocks.sessionUpdate).toHaveBeenCalledOnce();
      expect(clientMocks.sessionSendAsync).not.toHaveBeenCalled();
      rulesSaved.resolve();
      expect(await sending).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    flushSolid();
    expect(clientMocks.varroSessionUpdatePermissionMode).toHaveBeenCalledWith(created.id, 'full', {
      directory: '/workspace',
      preconfigured: true,
    });
    expect(stateModule.getPermissionModeForSession(created.id)).toBe('full');
    expect(clientMocks.sessionUpdate).toHaveBeenCalledWith(
      created.id,
      expect.objectContaining({
        permission: expect.arrayContaining([{ permission: '*', pattern: '*', action: 'allow' }]),
      }),
      { directory: '/workspace' }
    );
    expect(clientMocks.sessionSendAsync).toHaveBeenCalledWith(
      created.id,
      expect.objectContaining({ parts: [{ type: 'text', text: 'List workspace projects' }] }),
      { directory: '/workspace' }
    );
  });

  it.each([
    { providerID: 'openai', modelID: 'unavailable' },
    { providerID: '', modelID: '' },
  ])('preserves edited history when its model is unavailable: %j', async (model) => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    const original = userMessage('user-1');
    if (original.role !== 'user') throw new Error('Expected a user message');
    original.model = model;
    const messages = [
      { info: original, parts: [] },
      { info: assistantMessage('assistant-1', 'user-1'), parts: [] },
    ];
    stateModule.replaceMessages(messages);
    flushSolid();
    clientMocks.sessionDeleteMessage.mockResolvedValue(undefined);
    clientMocks.sessionMessages.mockResolvedValue([]);
    const onOptimisticPublish = vi.fn();

    expect(await hookModule.editMessage('user-1', 'Revised prompt', { onOptimisticPublish })).toBe(
      false
    );
    flushSolid();

    expect(stateModule.error()).toContain('is unavailable');
    expect(clientMocks.sessionDeleteMessage).not.toHaveBeenCalled();
    expect(clientMocks.sessionAbort).not.toHaveBeenCalled();
    expect(clientMocks.sessionSendAsync).not.toHaveBeenCalled();
    expect(clientMocks.sessionMessages).not.toHaveBeenCalled();
    expect(onOptimisticPublish).not.toHaveBeenCalled();
    expect(stateModule.state.messages).toEqual(messages);
    expect(stateModule.isLoading()).toBe(false);
  });

  it.each([undefined, 'custom'])(
    'resends edits with agent %s or the original agent',
    async (selectedAgent) => {
      const { stateModule, hookModule } = await loadModules();
      flushSolid();
      stateModule.setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      stateModule.setState(storePath('providers', [gpt4oProvider()]));
      flushSolid();
      stateModule.setSelectedAgent('build', { sessionId: 'session-1' });
      flushSolid();
      const original = userMessage('user-1');
      if (original.role !== 'user') throw new Error('Expected a user message');
      original.agent = 'plan';
      stateModule.replaceMessages([{ info: original, parts: [] }]);
      flushSolid();
      clientMocks.sessionDeleteMessage.mockResolvedValue(undefined);
      clientMocks.sessionGet.mockResolvedValue(session());
      clientMocks.sessionMessages.mockResolvedValue([]);
      clientMocks.sessionSendAsync.mockResolvedValue(undefined);

      expect(await hookModule.editMessage('user-1', 'Revised prompt', { selectedAgent })).toBe(
        true
      );
      flushSolid();
      expect(clientMocks.sessionSendAsync).toHaveBeenCalledWith(
        'session-1',
        expect.objectContaining({ agent: selectedAgent ?? 'plan' })
      );
      expect(stateModule.state.messages.at(-1)?.info.agent).toBe(selectedAgent ?? 'plan');
    }
  );

  it('requests bottom follow when an edited replacement is published before send completes', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(storePath('providers', [gpt4oProvider()]));
    flushSolid();
    stateModule.replaceMessages([{ info: userMessage('user-1'), parts: [] }]);
    flushSolid();
    clientMocks.sessionDeleteMessage.mockResolvedValue(undefined);
    clientMocks.sessionGet.mockResolvedValue(session());
    clientMocks.sessionMessages.mockResolvedValue([]);
    const pendingSend = deferred<void>();
    clientMocks.sessionSendAsync.mockReturnValue(pendingSend.promise);
    const onOptimisticPublish = vi.fn();

    const sent = hookModule.editMessage('user-1', 'Revised prompt', { onOptimisticPublish });
    await waitFor(() => expect(clientMocks.sessionSendAsync).toHaveBeenCalledTimes(1));
    flushSolid();

    expect(onOptimisticPublish).toHaveBeenCalledOnce();
    expect(stateModule.messageListScrollRequestKey()).toBe(1);
    expect(stateModule.messageListScrollTargetMessageId()).toBe(
      stateModule.state.messages.at(-1)?.info.id
    );
    pendingSend.resolve();
    flushSolid();
    expect(await sent).toBe(true);
    flushSolid();
  });

  it('requests scrolling to the latest message when sending', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();

    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    clientMocks.sessionSendAsync.mockResolvedValue(undefined);
    clientMocks.sessionGet.mockResolvedValue(session());

    expect(stateModule.messageListScrollRequestKey()).toBe(0);

    let keyAtDispatch: number | undefined;
    const run = await sendThroughEmptyHistoryRetries(
      () => hookModule.sendMessage('Review this'),
      () => {
        flushSolid();
        keyAtDispatch = stateModule.messageListScrollRequestKey();
      }
    );
    flushSolid();

    expect(run.result).toBe(true);
    expect(keyAtDispatch).toBe(1);
    // Both empty-history retries ran, and neither pulled a reader back to the bottom again.
    expect(run.at1000).toEqual([...run.atDispatch, 'session-1', 'session-1']);
    expect(stateModule.messageListScrollRequestKey()).toBe(1);
  });

  it('uses an explicitly captured agent instead of the current selection', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();

    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(storePath('sessions', [session()]));
    flushSolid();
    stateModule.setState(storePath('selectedAgent', 'plan'));
    flushSolid();
    clientMocks.sessionSendAsync.mockResolvedValue(undefined);
    clientMocks.sessionGet.mockResolvedValue(session());
    serveAcceptedPrompts();

    await hookModule.sendMessage('Implement the plan', { agent: 'build' });
    flushSolid();

    expect(clientMocks.sessionSendAsync).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({ agent: 'build' }),
      { directory: '/repo' }
    );
  });

  it('does not promote temporary session routing to global defaults when sending', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();

    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(
      storePath('providers', [
        provider('openai', {
          'gpt-4o': {
            id: 'gpt-4o',
            name: 'GPT-4o',
            capabilities: { toolcall: true },
            cost: { input: 0, output: 0 },
            variants: { high: {} },
          },
          'gpt-5': {
            id: 'gpt-5',
            name: 'GPT-5',
            capabilities: { toolcall: true },
            cost: { input: 0, output: 0 },
            variants: { medium: {} },
          },
        }),
      ])
    );
    flushSolid();
    stateModule.setSelectedModel({
      providerID: 'openai',
      modelID: 'gpt-5',
      variant: 'medium',
    });
    flushSolid();
    stateModule.setSelectedModel(
      { providerID: 'openai', modelID: 'gpt-4o', variant: 'high' },
      { sessionId: 'session-1', persistGlobal: false }
    );
    flushSolid();
    clientMocks.sessionSendAsync.mockResolvedValue(undefined);
    clientMocks.sessionGet.mockResolvedValue(session());
    clientMocks.sessionMessages.mockResolvedValue([]);

    await hookModule.sendMessage('Review this');
    flushSolid();

    expect(stateModule.getPersistedSelectedModel()).toEqual({
      providerID: 'openai',
      modelID: 'gpt-5',
      variant: 'medium',
    });
    expect(stateModule.getStoredVariantForModel('openai', 'gpt-4o')).toBeUndefined();
  });

  it('leaves the title to OpenCode when the prompt is accepted', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();

    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(storePath('sessions', [{ ...session(), title: 'New Chat' }]));
    flushSolid();
    clientMocks.sessionSendAsync.mockResolvedValue(undefined);
    clientMocks.sessionUpdate.mockResolvedValue({ ...session(), title: 'New Chat' });
    clientMocks.sessionGet.mockResolvedValue(session());
    serveAcceptedPrompts();

    await hookModule.sendMessage('Fix the delayed session title');
    flushSolid();

    expect(clientMocks.sessionSendAsync).toHaveBeenCalled();
    expect(clientMocks.varroSessionRenameIfUntitled).not.toHaveBeenCalled();
  });

  it('sends a valid OpenCode ID for exact optimistic reconciliation', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();

    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(storePath('sessions', [session()]));
    flushSolid();
    stateModule.setState(storePath('providers', [gpt4oProvider()]));
    flushSolid();
    stateModule.setState(storePath('selectedModel', { providerID: 'openai', modelID: 'gpt-4o' }));
    flushSolid();
    const sent = deferred<void>();
    clientMocks.sessionSendAsync.mockReturnValue(sent.promise);
    clientMocks.sessionGet.mockResolvedValue(session());
    clientMocks.sessionMessages.mockResolvedValue([]);

    const sending = hookModule.sendMessage('Use the server clock');
    flushSolid();
    await waitFor(() => expect(clientMocks.sessionSendAsync).toHaveBeenCalled());
    flushSolid();

    const optimisticText = stateModule.state.messages
      .flatMap((message) => message.parts)
      .find((part) => part.type === 'text' && part.text === 'Use the server clock');
    expect(optimisticText?.type).toBe('text');
    expect(optimisticText?.type === 'text' && optimisticText.synthetic).not.toBe(true);

    sent.resolve();
    flushSolid();
    await sending;
    flushSolid();

    expect(clientMocks.sessionSendAsync).toHaveBeenCalledWith(
      'session-1',
      {
        messageID: expect.stringMatching(OPEN_CODE_MESSAGE_ID),
        parts: [{ type: 'text', text: 'Use the server clock' }],
        model: { providerID: 'openai', modelID: 'gpt-4o' },
      },
      { directory: '/repo' }
    );
  });

  it('omits pasted images and placeholder tags for non-vision models', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();

    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(storePath('sessions', [session()]));
    flushSolid();
    stateModule.setState(
      storePath('providers', [
        provider('openrouter', {
          'qwen3-coder-30b': {
            id: 'qwen3-coder-30b',
            name: 'Qwen3 Coder 30B',
            capabilities: { toolcall: true },
            cost: { input: 0, output: 0 },
          },
        }),
      ])
    );
    flushSolid();
    stateModule.setState(storePath('providerDefaults', { openrouter: 'qwen3-coder-30b' }));
    flushSolid();
    stateModule.setSelectedModel({ providerID: 'openrouter', modelID: 'qwen3-coder-30b' });
    flushSolid();
    stateModule.addClipboardImage({
      id: 'img-1',
      url: 'blob:1',
      mime: 'image/png',
      filename: 'img-1.png',
      size: 10,
    });
    flushSolid();

    clientMocks.sessionSendAsync.mockResolvedValue(undefined);
    clientMocks.sessionGet.mockResolvedValue(session());
    clientMocks.sessionMessages.mockResolvedValue([]);

    await hookModule.sendMessage('See [img-1.png] later');
    flushSolid();

    expect(clientMocks.sessionSendAsync).toHaveBeenCalledWith(
      'session-1',
      {
        messageID: expect.stringMatching(OPEN_CODE_MESSAGE_ID),
        parts: [{ type: 'text', text: 'See later' }],
        model: { providerID: 'openrouter', modelID: 'qwen3-coder-30b' },
      },
      { directory: '/repo' }
    );
  });

  it('keeps pasted images for vision-capable models', async () => {
    const { stateModule, hookModule } = await loadWithVisionGpt4oSelected();
    stateModule.addClipboardImage({
      id: 'img-1',
      url: 'blob:1',
      mime: 'image/png',
      filename: 'img-1.png',
      size: 10,
    });
    flushSolid();

    clientMocks.sessionSendAsync.mockResolvedValue(undefined);
    clientMocks.sessionGet.mockResolvedValue(session());
    clientMocks.sessionMessages.mockResolvedValue([]);

    await hookModule.sendMessage('Review this [img-1.png]');
    flushSolid();

    expect(clientMocks.sessionSendAsync).toHaveBeenCalledWith(
      'session-1',
      {
        messageID: expect.stringMatching(OPEN_CODE_MESSAGE_ID),
        parts: [
          { type: 'text', text: 'Review this [img-1.png]' },
          { type: 'file', mime: 'image/png', filename: 'img-1.png', url: 'blob:1' },
        ],
        model: { providerID: 'openai', modelID: 'gpt-4o' },
      },
      { directory: '/repo' }
    );
  });

  it('clears sent attachments while keeping current document context', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();

    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(storePath('providers', [gpt4oProvider({ toolcall: true, vision: true })]));
    flushSolid();
    stateModule.setState(storePath('providerDefaults', { openai: 'gpt-4o' }));
    flushSolid();
    stateModule.setSelectedModel({ providerID: 'openai', modelID: 'gpt-4o' });
    flushSolid();
    stateModule.setState(
      storePath('editorContext', {
        workspacePath: '/repo',
        activeFile: {
          path: '/repo/src/app.ts',
          relativePath: 'src/app.ts',
          language: 'typescript',
        },
        selection: { startLine: 1, endLine: 2 },
        diagnostics: [],
      })
    );
    flushSolid();
    stateModule.addContextFile({
      path: '/repo/src/extra.ts',
      relativePath: 'src/extra.ts',
      type: 'file',
    });
    flushSolid();
    stateModule.addClipboardImage({
      id: 'img-1',
      url: 'blob:1',
      mime: 'image/png',
      filename: 'img-1.png',
      size: 10,
    });
    flushSolid();
    stateModule.setState(storePath('terminalSelection', { text: 'npm test', terminalName: 'zsh' }));
    flushSolid();

    clientMocks.sessionSendAsync.mockResolvedValue(undefined);
    clientMocks.sessionGet.mockResolvedValue(session());
    clientMocks.sessionMessages.mockResolvedValue([]);

    await hookModule.sendMessage('Send context');
    flushSolid();

    expect(stateModule.state.droppedFiles).toEqual([]);
    expect(stateModule.state.clipboardImages).toEqual([]);
    expect(stateModule.state.terminalSelection).toBeNull();
    expect(stateModule.getCurrentDocumentEnabled('session-1')).toBe(true);
  });

  it('keeps completed todos visible when sending a new turn', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();

    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(storePath('providers', [gpt4oProvider({ toolcall: true, vision: true })]));
    flushSolid();
    stateModule.setState(storePath('providerDefaults', { openai: 'gpt-4o' }));
    flushSolid();
    stateModule.setSelectedModel({ providerID: 'openai', modelID: 'gpt-4o' });
    flushSolid();

    const oldTurnMessages = [
      { info: userMessage('user-1'), parts: [] },
      {
        info: assistantMessage('assistant-1', 'user-1'),
        parts: [todoPart('todo-part-1', 'assistant-1', 'Old completed task')],
      },
    ];

    stateModule.setState(storePath('messages', oldTurnMessages));
    flushSolid();
    stateModule.setState(
      storePath('todos', [
        { id: 'old-todo', content: 'Old completed task', status: 'completed', priority: 'medium' },
      ])
    );
    flushSolid();

    clientMocks.sessionSendAsync.mockResolvedValue(undefined);
    clientMocks.sessionGet.mockResolvedValue(session());
    clientMocks.sessionMessages.mockResolvedValue([
      ...oldTurnMessages,
      { info: userMessage('user-2'), parts: [] },
    ]);

    await hookModule.sendMessage('Start something new');
    flushSolid();

    expect(stateModule.state.todos).toEqual([
      { id: 'old-todo', content: 'Old completed task', status: 'completed', priority: 'medium' },
    ]);
  });

  it.each([
    {
      title: 'sends merged explicit selections as a single document attachment',
      text: 'Review this',
      activeFileOpen: false,
      liveSelection: null,
      addedRanges: [[{ startLine: 3, endLine: 4 }], [{ startLine: 8, endLine: 10 }]],
      attachments: ['[Selection from src/a.ts lines 3-4, 8-10]'],
    },
    {
      title: 'includes only unique live-selection lines alongside explicit same-file context',
      text: 'Review active file',
      activeFileOpen: true,
      liveSelection: { startLine: 20, endLine: 24 },
      addedRanges: [[{ startLine: 3, endLine: 4 }], [{ startLine: 8, endLine: 10 }]],
      attachments: [
        '[Selection from src/a.ts lines 20-24]',
        '[Selection from src/a.ts lines 3-4, 8-10]',
      ],
    },
    {
      title: 'subtracts overlapping explicit ranges from the live same-file selection payload',
      text: 'Review overlap',
      activeFileOpen: true,
      liveSelection: { startLine: 2, endLine: 12 },
      addedRanges: [
        [{ startLine: 1, endLine: 4 }],
        [{ startLine: 8, endLine: 10 }],
        [{ startLine: 12, endLine: 20 }],
      ],
      attachments: [
        '[Selection from src/a.ts lines 5-7, 11]',
        '[Selection from src/a.ts lines 1-4, 8-10, 12-20]',
      ],
    },
    {
      title:
        'hides the duplicate active file payload when the file is explicitly added without a live selection',
      text: 'Review active file',
      activeFileOpen: true,
      liveSelection: null,
      addedRanges: [undefined],
      attachments: ['[Attached file: src/a.ts]'],
    },
  ])('$title', async ({ text, activeFileOpen, liveSelection, addedRanges, attachments }) => {
    const { stateModule, hookModule } = await loadWithVisionGpt4oSelected();
    stateModule.setState(
      storePath('editorContext', {
        workspacePath: '/repo',
        activeFile: activeFileOpen
          ? { path: '/repo/src/a.ts', relativePath: 'src/a.ts', language: 'typescript' }
          : null,
        selection: liveSelection,
        diagnostics: [],
      })
    );
    flushSolid();
    for (const lineRanges of addedRanges) {
      const contextFile: DroppedFile = {
        path: '/repo/src/a.ts',
        relativePath: 'src/a.ts',
        type: 'file',
      };
      if (lineRanges) contextFile.lineRanges = lineRanges;
      stateModule.addContextFile(contextFile);
      flushSolid();
    }

    clientMocks.sessionSendAsync.mockResolvedValue(undefined);
    clientMocks.sessionGet.mockResolvedValue(session());
    clientMocks.sessionMessages.mockResolvedValue([]);

    await hookModule.sendMessage(text);
    flushSolid();

    expect(clientMocks.sessionSendAsync).toHaveBeenCalledWith(
      'session-1',
      {
        messageID: expect.stringMatching(OPEN_CODE_MESSAGE_ID),
        parts: [
          { type: 'text', text },
          ...attachments.map((attachment) => ({ type: 'text', text: attachment })),
        ],
        model: { providerID: 'openai', modelID: 'gpt-4o' },
      },
      { directory: '/repo' }
    );
  });

  it('omits a disabled current document while keeping other context attachments', async () => {
    const { stateModule, hookModule } = await loadWithVisionGpt4oSelected();
    stateModule.setState(
      storePath('editorContext', {
        workspacePath: '/repo',
        activeFile: { path: '/repo/src/a.ts', relativePath: 'src/a.ts', language: 'typescript' },
        selection: { startLine: 4, endLine: 8 },
        diagnostics: [],
      })
    );
    flushSolid();
    stateModule.addClipboardImage({
      id: 'img-1',
      url: 'blob:1',
      mime: 'image/png',
      filename: 'img-1.png',
      size: 10,
    });
    flushSolid();
    stateModule.addContextFile({
      path: '/repo/src/extra.ts',
      relativePath: 'src/extra.ts',
      type: 'file',
    });
    flushSolid();
    stateModule.setCurrentDocumentEnabled(false, 'session-1');
    flushSolid();

    clientMocks.sessionSendAsync.mockResolvedValue(undefined);
    clientMocks.sessionGet.mockResolvedValue(session());
    clientMocks.sessionMessages.mockResolvedValue([]);

    await hookModule.sendMessage('Review this image');
    flushSolid();

    expect(clientMocks.sessionSendAsync).toHaveBeenCalledWith(
      'session-1',
      {
        messageID: expect.stringMatching(OPEN_CODE_MESSAGE_ID),
        parts: [
          { type: 'text', text: 'Review this image' },
          { type: 'file', mime: 'image/png', filename: 'img-1.png', url: 'blob:1' },
          { type: 'text', text: '[Attached file: src/extra.ts]' },
        ],
        model: { providerID: 'openai', modelID: 'gpt-4o' },
      },
      { directory: '/repo' }
    );
  });

  it('uses global defaults instead of temporary session routing for a new session', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();

    stateModule.setState(storePath('providers', [visionGpt4oAndGpt5Provider()]));
    flushSolid();
    stateModule.setState(storePath('providerDefaults', { openai: 'gpt-4o' }));
    flushSolid();
    stateModule.setSelectedModel({ providerID: 'openai', modelID: 'gpt-5' });
    flushSolid();
    stateModule.setSelectedModel(
      { providerID: 'openai', modelID: 'gpt-4o' },
      { sessionId: 'session-1', persistGlobal: false }
    );
    flushSolid();

    clientMocks.sessionCreate.mockResolvedValue(session('session-2'));

    await hookModule.createSession();
    flushSolid();

    expect(stateModule.state.activeSessionId).toBe('session-2');
    expect(stateModule.state.selectedModel).toEqual({ providerID: 'openai', modelID: 'gpt-5' });
    expect(stateModule.getSelectedModelForSession('session-2')).toEqual({
      providerID: 'openai',
      modelID: 'gpt-5',
    });
  });

  it('publishes the draft model when the first send creates a session', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    const draftModel = { providerID: 'openai', modelID: 'draft-model' };
    stateModule.setState(
      storePath('providers', [
        provider('openai', {
          'draft-model': {
            id: 'draft-model',
            name: 'Draft model',
            capabilities: { toolcall: true },
            cost: { input: 0, output: 0 },
          },
        }),
      ])
    );
    flushSolid();
    stateModule.setSelectedModel({ providerID: 'openai', modelID: 'saved-default' });
    flushSolid();
    stateModule.setSelectedModel(draftModel, { persistGlobal: false });
    flushSolid();
    clientMocks.sessionCreate.mockResolvedValue(session('session-2'));
    clientMocks.sessionSendAsync.mockResolvedValue(undefined);
    clientMocks.sessionGet.mockResolvedValue(session('session-2'));
    clientMocks.sessionMessages.mockResolvedValue([]);
    clientMocks.sessionStatus.mockResolvedValue({});

    await hookModule.sendMessage('Keep this model');
    flushSolid();

    expect(clientMocks.sessionSendAsync).toHaveBeenCalledWith(
      'session-2',
      expect.objectContaining({ model: draftModel }),
      { directory: '/repo' }
    );
    expect(bridgeMocks.postMessage).toHaveBeenCalledWith({
      type: 'session-model/update',
      payload: { sessionId: 'session-2', model: draftModel },
    });
    expect(stateModule.state.selectedModel).toEqual(draftModel);
  });

  it.each([
    ['ask', 'ask'],
    ['plan', 'plan'],
    ['missing', 'build'],
  ])('creates new sessions from composer agent %s as %s', async (composerAgent, expectedAgent) => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();

    stateModule.setState(
      storePath('agents', [primaryAgent('build'), primaryAgent('ask'), primaryAgent('plan')])
    );
    flushSolid();
    stateModule.setSelectedAgent(composerAgent);
    flushSolid();

    clientMocks.sessionCreate.mockResolvedValue(session('session-2'));

    await hookModule.createSession();
    flushSolid();

    expect(stateModule.state.activeSessionId).toBe('session-2');
    expect(stateModule.state.selectedAgent).toBe(expectedAgent);
    expect(stateModule.getSelectedAgentForSession('session-2')).toBe(expectedAgent);
  });

  it('sends the first message of a new chat with the selected agent', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();

    stateModule.setState(storePath('agents', [primaryAgent('build'), primaryAgent('plan')]));
    flushSolid();
    stateModule.setSelectedAgent('plan');
    flushSolid();

    clientMocks.sessionCreate.mockResolvedValue(session('session-2'));
    clientMocks.sessionSendAsync.mockResolvedValue(undefined);
    clientMocks.sessionGet.mockResolvedValue(session('session-2'));
    serveAcceptedPrompts();

    await hookModule.sendMessage('Make a plan');
    flushSolid();

    expect(stateModule.state.activeSessionId).toBe('session-2');
    expect(stateModule.state.selectedAgent).toBe('plan');
    expect(stateModule.getSelectedAgentForSession('session-2')).toBe('plan');
    expect(clientMocks.sessionSendAsync).toHaveBeenCalledWith(
      'session-2',
      expect.objectContaining({ agent: 'plan' }),
      { directory: '/repo' }
    );
  });

  it('creates the first session in the manually selected workspace folder', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    let publishedState:
      | {
          activeSessionId: string | null;
          messages: typeof stateModule.state.messages;
        }
      | undefined;

    stateModule.setState(
      storePath('editorContext', {
        workspacePath: '/repo-b',
        workspaceDirectory: '/workspace',
        workspaceFolders: [
          { name: 'Repo A', path: '/repo-a' },
          { name: 'Repo B', path: '/repo-b' },
        ],
        activeFile: null,
        selection: null,
        diagnostics: [],
      })
    );
    flushSolid();
    stateModule.setState(storePath('providers', [gpt4oProvider()]));
    flushSolid();
    stateModule.setState(storePath('providerDefaults', { openai: 'gpt-4o' }));
    flushSolid();
    stateModule.setSelectedModel({ providerID: 'openai', modelID: 'gpt-4o' });
    flushSolid();
    stateModule.setManualWorkspaceSelection(false);
    flushSolid();
    clientMocks.sessionCreate.mockResolvedValue({
      ...session('session-2'),
      directory: '/repo-b',
    });
    clientMocks.sessionSendAsync.mockResolvedValue(undefined);
    clientMocks.sessionGet.mockResolvedValue({
      ...session('session-2'),
      directory: '/repo-b',
    });
    clientMocks.sessionMessages.mockResolvedValue([]);

    await hookModule.sendMessage('Work in Repo B', {
      newSessionWorkspace: { scope: 'folder', directory: '/repo-b' },
      onOptimisticPublish: () => {
        publishedState = {
          activeSessionId: stateModule.state.activeSessionId,
          messages: [...stateModule.state.messages],
        };
      },
    });
    flushSolid();

    expect(clientMocks.sessionCreate).toHaveBeenCalledWith(
      {
        metadata: {
          varro: { workspaceScope: 'folder', schemaVersion: 1 },
        },
        permission: undefined,
        title: undefined,
      },
      { directory: '/repo-b' }
    );
    expect(clientMocks.sessionSendAsync).toHaveBeenCalledWith(
      'session-2',
      expect.objectContaining({ parts: [{ type: 'text', text: 'Work in Repo B' }] }),
      { directory: '/repo-b' }
    );
    expect(publishedState?.activeSessionId).toBe('session-2');
    expect(publishedState?.messages).toEqual([]);
    expect(stateModule.state.messages).toEqual([
      expect.objectContaining({
        info: expect.objectContaining({ sessionID: 'session-2', role: 'user' }),
        parts: [expect.objectContaining({ type: 'text', text: 'Work in Repo B' })],
      }),
    ]);
  });

  it.each([
    'rejected',
    'typing',
    'navigated',
    'edited before rejection',
    'erased',
    'blank chat',
  ] as const)('hands off a per-session draft on creation: %s', async (scenario) => {
    const { stateModule: app, hookModule } = await loadModules();
    const drafts = await import('../lib/new-chat-draft');
    const root = session(`created-${scenario.replaceAll(' ', '-')}`);
    const created = deferred<ReturnType<typeof session>>();
    const admission = deferred<void>();
    clientMocks.sessionCreate.mockReturnValueOnce(created.promise);
    clientMocks.sessionSendAsync.mockReturnValueOnce(admission.promise);
    clientMocks.sessionGet.mockResolvedValue(root);
    clientMocks.sessionUpdate.mockResolvedValue(root);
    clientMocks.sessionStatus.mockResolvedValue({});
    serveAcceptedPrompts();
    app.setState(storePath('draftScope', 'perSession'));
    app.setState(storePath('providers', [gpt4oProvider()]));
    app.setSelectedModel({ providerID: 'openai', modelID: 'gpt-4o' });
    const fromList = scenario !== 'blank chat';
    app.setShowSessionPicker(true);
    if (!fromList) drafts.startNewChatDraft();
    expect(app.draftSessionId()).toBeNull();
    app.setInputText('First');
    app.addContextFile({ path: '/repo/a.ts', relativePath: 'a.ts', type: 'file' });
    flushSolid();
    const finish = drafts.beginFirstSend(null, fromList);
    const restore = app.clearDraftForSend(app.currentDraftKey());
    if (fromList) drafts.openNewChatForListSend();
    const sending = hookModule.sendMessage(
      'First',
      fromList ? { targetSessionId: null, detachComposer: true } : undefined
    );
    await waitFor(() => expect(clientMocks.sessionCreate).toHaveBeenCalledOnce());
    if (scenario === 'typing') {
      app.setInputText('Second');
      app.addContextFile({ path: '/repo/b.ts', relativePath: 'b.ts', type: 'file' });
    }
    if (scenario === 'erased') {
      app.setInputText('Changed my mind');
      app.setInputText('');
    }
    flushSolid();
    created.resolve(root);
    await waitFor(() => expect(clientMocks.sessionSendAsync).toHaveBeenCalledOnce());
    flushSolid();
    if (scenario === 'edited before rejection') app.setInputText('Second');
    if (scenario === 'navigated') {
      app.setState(storePath('activeSessionId', 'other'));
      app.setInputText('Other draft');
      flushSolid();
    }
    if (scenario === 'typing') admission.resolve();
    else admission.reject(new Error('Admission cancelled'));
    const sent = await sending;
    finish?.();
    restore(sent ? undefined : 'First');
    flushSolid();
    expect(sent).toBe(scenario === 'typing');
    if (scenario === 'navigated') {
      expect(app.inputText()).toBe('Other draft');
      expect(app.state.droppedFiles).toEqual([]);
      app.setState(storePath('activeSessionId', root.id));
      flushSolid();
    }
    expect(app.draftSessionId()).toBe(root.id);
    const expected = sent || scenario === 'edited before rejection' ? 'Second' : 'First';
    expect(app.inputText()).toBe(scenario === 'erased' ? '' : expected);
    expect(app.state.droppedFiles.map((file) => file.path)).toEqual(
      sent ? ['/repo/b.ts'] : ['/repo/a.ts']
    );
    app.setShowSessionPicker(true);
    flushSolid();
    expect(app.inputText()).toBe('');
    expect(app.state.droppedFiles).toEqual([]);
  });

  it.each([false, true])(
    'keeps a newer draft directory and route when creation finishes late, worktree: %s',
    async (isWorktree) => {
      const { hookModule, stateModule } = await loadModules();
      const drafts = await import('../lib/new-chat-draft');
      const created = deferred<ReturnType<typeof session>>();
      clientMocks.sessionCreate.mockReturnValueOnce(created.promise);
      const pending = hookModule.createSession();
      await waitFor(() => expect(clientMocks.sessionCreate).toHaveBeenCalledOnce());
      drafts.startNewChatDraft('/repo/folder-b', isWorktree);
      flushSolid();
      const route = stateModule.getPersistedLastOpenedView();
      created.resolve(session('late'));
      expect(await pending).toBe('late');
      flushSolid();
      expect(drafts.getComposerWorkspacePath(true)).toBe('/repo/folder-b');
      expect(drafts.getNewChatDraftWorktree()).toBe(isWorktree ? '/repo/folder-b' : null);
      expect(stateModule.getPersistedLastOpenedView()).toEqual(route);
    }
  );

  it('keeps a newer selection while sending the captured draft to a delayed new session', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    const created = deferred<ReturnType<typeof session>>();

    stateModule.setState(storePath('agents', [primaryAgent('build'), primaryAgent('plan')]));
    flushSolid();
    stateModule.setState(
      storePath('providers', [
        provider('openai', {
          'draft-model': {
            id: 'draft-model',
            name: 'Draft model',
            capabilities: { toolcall: true },
            cost: { input: 0, output: 0 },
          },
          'selected-model': {
            id: 'selected-model',
            name: 'Selected model',
            capabilities: { toolcall: true },
            cost: { input: 0, output: 0 },
          },
        }),
      ])
    );
    flushSolid();
    stateModule.setState(storePath('providerDefaults', { openai: 'draft-model' }));
    flushSolid();
    stateModule.setSelectedAgent('plan');
    flushSolid();
    stateModule.setSelectedModel({ providerID: 'openai', modelID: 'draft-model' });
    flushSolid();
    clientMocks.sessionCreate.mockReturnValue(created.promise);
    clientMocks.sessionSendAsync.mockResolvedValue(undefined);
    // SAFETY: The fixture provides the complete domain shape read by this statement.
    clientMocks.sessionUpdate.mockImplementation(async (id, body) => ({
      ...session(id as string),
      ...(body as object),
    }));
    // SAFETY: The fixture provides the string fields read by this statement.
    clientMocks.sessionGet.mockImplementation(async (id) => session(id as string));
    serveAcceptedPrompts();
    clientMocks.sessionStatus.mockResolvedValue({});
    stateModule.setState(storePath('sessionMessageCounts', { 'session-created': 1 }));
    flushSolid();

    const pendingSend = hookModule.sendMessage('Captured draft');
    flushSolid();
    await waitFor(() => expect(clientMocks.sessionCreate).toHaveBeenCalledTimes(1));
    flushSolid();

    stateModule.setState(storePath('sessions', [session('session-selected')]));
    flushSolid();
    stateModule.setState(storePath('activeSessionId', 'session-selected'));
    stateModule.persistLastOpenedView({ type: 'session', sessionId: 'session-selected' });
    flushSolid();
    stateModule.setSelectedAgent('build', {
      sessionId: 'session-selected',
      persistGlobal: false,
    });
    flushSolid();
    stateModule.setSelectedModel(
      { providerID: 'openai', modelID: 'selected-model' },
      { sessionId: 'session-selected', persistGlobal: false }
    );
    flushSolid();
    created.resolve(session('session-created'));
    flushSolid();

    await expect(pendingSend).resolves.toBe(true);
    flushSolid();
    expect(stateModule.state.activeSessionId).toBe('session-selected');
    expect(stateModule.getPersistedLastOpenedView()).toMatchObject({
      sessionId: 'session-selected',
    });
    expect(stateModule.state.selectedAgent).toBe('build');
    expect(stateModule.state.selectedModel).toEqual({
      providerID: 'openai',
      modelID: 'selected-model',
    });
    expect(clientMocks.sessionSendAsync).toHaveBeenCalledWith(
      'session-created',
      {
        agent: 'plan',
        messageID: expect.stringMatching(OPEN_CODE_MESSAGE_ID),
        model: { providerID: 'openai', modelID: 'draft-model' },
        parts: [{ type: 'text', text: 'Captured draft' }],
      },
      { directory: '/repo' }
    );
  });

  it('detaches pending lazy creation when the production workspace resets', async () => {
    const bridge = captureBridgeHandler();
    const oldCreation = deferred<ReturnType<typeof session>>();
    const newCreation = deferred<ReturnType<typeof session>>();
    clientMocks.sessionCreate
      .mockReturnValueOnce(oldCreation.promise)
      .mockReturnValueOnce(newCreation.promise);
    clientMocks.sessionSendAsync.mockResolvedValue(undefined);
    // SAFETY: The fixture provides the complete domain shape read by this statement.
    clientMocks.sessionUpdate.mockImplementation(async (id, body) => ({
      ...sessionInWorkspace(id as string),
      ...(body as object),
    }));
    // SAFETY: The fixture provides the string fields read by this statement.
    clientMocks.sessionGet.mockImplementation(async (id) => sessionInWorkspace(id as string));
    clientMocks.sessionMessages.mockImplementation(async (id) => [
      {
        info: {
          ...userMessage(`user-${String(id)}`),
          sessionID: String(id),
        },
        parts: [],
      },
    ]);
    clientMocks.sessionStatus.mockResolvedValue({});

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    const providers = [gpt4oProvider()];
    const applyDraftRouting = () => {
      stateModule.setState(storePath('providers', providers));
      stateModule.setState(storePath('providerDefaults', { openai: 'gpt-4o' }));
      stateModule.setSelectedModel({ providerID: 'openai', modelID: 'gpt-4o' });
    };
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      bridge.send({
        type: 'context/update',
        payload: {
          workspacePath: '/repo-old',
          activeFile: null,
          selection: null,
          diagnostics: [],
        },
      });
      flushSolid();
      applyDraftRouting();
      flushSolid();

      const oldSend = hookModule.sendMessage('old workspace draft');
      flushSolid();
      await waitFor(() => expect(clientMocks.sessionCreate).toHaveBeenCalledTimes(1));
      flushSolid();

      bridge.send({
        type: 'context/update',
        payload: {
          workspacePath: '/repo-new',
          activeFile: null,
          selection: null,
          diagnostics: [],
        },
      });
      flushSolid();
      applyDraftRouting();
      flushSolid();
      const newSend = hookModule.sendMessage('new workspace draft');
      flushSolid();

      oldCreation.resolve(sessionInWorkspace('session-old'));
      flushSolid();
      newCreation.resolve(sessionInWorkspace('session-new'));
      flushSolid();
      const results = await Promise.all([oldSend, newSend]);
      flushSolid();

      expect(clientMocks.sessionCreate).toHaveBeenCalledTimes(2);
      expect(results).toEqual([false, true]);
      expect(stateModule.state.activeSessionId).toBe('session-new');
      expect(clientMocks.sessionSendAsync.mock.calls.map(([id]) => id)).toEqual(['session-new']);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('restores the previously used model when switching back to an existing session', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();

    stateModule.setState(storePath('providers', [visionGpt4oAndGpt5Provider()]));
    flushSolid();
    stateModule.setState(storePath('providerDefaults', { openai: 'gpt-4o' }));
    flushSolid();
    stateModule.setSelectedModel({ providerID: 'openai', modelID: 'gpt-5' });
    flushSolid();

    clientMocks.sessionGet.mockResolvedValue(session('session-1'));
    clientMocks.sessionMessages.mockResolvedValue([
      {
        info: {
          id: 'user-1',
          sessionID: 'session-1',
          role: 'user',
          time: { created: 0 },
          agent: 'build',
          model: { providerID: 'openai', modelID: 'gpt-4o' },
        },
        parts: [],
      },
    ]);

    await hookModule.selectSession('session-1');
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
  });

  it('falls back to the persisted global model for blank sessions', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();

    stateModule.setState(storePath('providers', [visionGpt4oAndGpt5Provider()]));
    flushSolid();
    stateModule.setState(storePath('providerDefaults', { openai: 'gpt-4o' }));
    flushSolid();
    stateModule.setSelectedModel({ providerID: 'openai', modelID: 'gpt-5' });
    flushSolid();
    stateModule.setSelectedModel(
      { providerID: 'openai', modelID: 'gpt-4o' },
      { sessionId: 'session-1', persistGlobal: false }
    );
    flushSolid();

    clientMocks.sessionGet.mockResolvedValue(session('session-2'));
    clientMocks.sessionMessages.mockResolvedValue([]);
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.questionList.mockResolvedValue([]);

    await hookModule.selectSession('session-2');
    flushSolid();

    expect(stateModule.state.selectedModel).toEqual({ providerID: 'openai', modelID: 'gpt-5' });
    expect(stateModule.getSelectedModelForSession('session-2')).toBeNull();
  });

  it.each([
    { selection: 'persisted', publishHost: false, expectedAgent: 'build' },
    { selection: 'pending', publishHost: true, expectedAgent: 'plan' },
  ])(
    'reconciles the $selection agent choice when switching back to a busy session',
    async ({ publishHost, expectedAgent }) => {
      const { stateModule, hookModule } = await loadModules();
      flushSolid();

      stateModule.setState(storePath('agents', [primaryAgent('build'), primaryAgent('plan')]));
      flushSolid();
      stateModule.setSelectedAgent('build');
      flushSolid();
      stateModule.setSelectedAgent('plan', {
        sessionId: 'session-1',
        persistGlobal: false,
        publishHost,
      });
      flushSolid();

      clientMocks.sessionGet.mockResolvedValue(session('session-1'));
      clientMocks.sessionMessages.mockResolvedValue([
        {
          info: {
            id: 'user-1',
            sessionID: 'session-1',
            role: 'user',
            time: { created: 0 },
            agent: 'build',
            model: { providerID: 'openai', modelID: 'gpt-4o' },
          },
          parts: [],
        },
      ]);
      clientMocks.sessionStatus.mockResolvedValue({ 'session-1': { type: 'busy' } });

      await hookModule.selectSession('session-1');
      flushSolid();

      expect(stateModule.state.selectedAgent).toBe(expectedAgent);
      expect(stateModule.getSelectedAgentForSession('session-1')).toBe(expectedAgent);
      expect(stateModule.getPersistedSelectedAgent()).toBe('build');
    }
  );

  it('preserves the next-turn agent after the previous turn has settled', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();

    stateModule.setState(storePath('agents', [primaryAgent('build'), primaryAgent('plan')]));
    flushSolid();
    stateModule.setSelectedAgent('build');
    flushSolid();
    stateModule.setSelectedAgent('plan', { sessionId: 'session-1', persistGlobal: false });
    flushSolid();

    clientMocks.sessionGet.mockResolvedValue(session('session-1'));
    clientMocks.sessionMessages.mockResolvedValue([
      { info: userMessage('user-1'), parts: [] },
      {
        info: {
          ...assistantMessage('assistant-1', 'user-1'),
          time: { created: 0, completed: 1 },
        },
        parts: [],
      },
    ]);
    clientMocks.sessionStatus.mockResolvedValue({ 'session-1': { type: 'idle' } });

    await hookModule.selectSession('session-1');
    flushSolid();

    expect(stateModule.state.selectedAgent).toBe('plan');
    expect(stateModule.getSelectedAgentForSession('session-1')).toBe('plan');
    expect(stateModule.getPersistedSelectedAgent()).toBe('build');
  });

  it('clears remembered tool expansion state when switching sessions', async () => {
    const expansionStateModule = await import('../lib/tool-call-expansion-state');
    flushSolid();
    const { hookModule } = await loadModules();
    flushSolid();

    const expansionKey = 'session-1\u0000message-1\u0000call-1';
    expansionStateModule.setToolCallExpanded(expansionKey, true);
    flushSolid();

    clientMocks.sessionGet.mockResolvedValue(session('session-1'));
    clientMocks.sessionMessages.mockResolvedValue([]);
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.questionList.mockResolvedValue([]);

    await hookModule.selectSession('session-1');
    flushSolid();

    expect(expansionStateModule.getToolCallExpanded(expansionKey)).toBe(false);
  });

  it('requests opening attention sessions when the extension sends that command', async () => {
    const bridge = captureBridgeHandler();

    clientMocks.health.mockResolvedValue({ healthy: true, version: '1.0.0' });
    clientMocks.sessionList.mockResolvedValue([]);
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.agentList.mockResolvedValue([]);
    clientMocks.providerList.mockResolvedValue({ providers: [], default: {} });
    clientMocks.questionList.mockResolvedValue([]);

    const { stateModule, dispose } = await loadAndMountUseOpenCode();

    try {
      expect(stateModule.pendingSessionFilter()).toBeNull();
      flushSolid();

      bridge.send({ type: 'command/open-attention-sessions' });
      flushSolid();

      expect(stateModule.pendingSessionFilter()).toBe('attention');
      flushSolid();
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('switches the active session to build and sends the implementation prompt', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();

    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(storePath('sessions', [session()]));
    flushSolid();
    stateModule.setState(storePath('agents', [primaryAgent('build'), primaryAgent('plan')]));
    flushSolid();
    stateModule.setSelectedAgent('custom');
    flushSolid();
    stateModule.setSelectedAgent('plan', { sessionId: 'session-1', persistGlobal: false });
    flushSolid();
    stateModule.replaceContextFiles([
      { path: '/repo/draft.ts', relativePath: 'draft.ts', type: 'file' },
    ]);
    flushSolid();
    stateModule.replaceClipboardImages([
      {
        id: 'draft-image',
        url: 'data:image/png;base64,aW1hZ2U=',
        mime: 'image/png',
        filename: 'draft.png',
        size: 5,
      },
    ]);
    flushSolid();

    clientMocks.sessionSendAsync.mockResolvedValue(undefined);
    clientMocks.sessionGet.mockResolvedValue(session());
    serveAcceptedPrompts();

    await hookModule.implementPlan('Implement the approved plan.');
    flushSolid();

    expect(stateModule.state.selectedAgent).toBe('build');
    expect(stateModule.getSelectedAgentForSession('session-1')).toBe('build');
    expect(stateModule.getPersistedSelectedAgent()).toBe('custom');
    expect(clientMocks.sessionSendAsync).toHaveBeenCalledWith(
      'session-1',
      {
        messageID: expect.stringMatching(OPEN_CODE_MESSAGE_ID),
        parts: [{ type: 'text', text: 'Implement the approved plan.' }],
        agent: 'build',
      },
      { directory: '/repo' }
    );
    expect(stateModule.state.droppedFiles).toEqual([
      { path: '/repo/draft.ts', relativePath: 'draft.ts', type: 'file' },
    ]);
    expect(stateModule.state.clipboardImages).toEqual([
      {
        id: 'draft-image',
        url: 'data:image/png;base64,aW1hZ2U=',
        mime: 'image/png',
        filename: 'draft.png',
        size: 5,
      },
    ]);
  });

  it('opens the saved plan document for the active session', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();

    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();

    await hookModule.openPlan('# Plan\n\n1. Ship it');
    flushSolid();

    expect(clientMocks.varroOpenPlan).toHaveBeenCalledWith('# Plan\n\n1. Ship it');
  });

  it('does not try to open an empty plan', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();

    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();

    await hookModule.openPlan('   ');
    flushSolid();

    expect(clientMocks.varroOpenPlan).not.toHaveBeenCalled();
    expect(stateModule.error()).toBe('Plan content is empty');
  });

  it.each([undefined, 'Inspect parser failures'])(
    'retries the original request and attachments with attribution %s after an authentication failure',
    async (followupTitle) => {
      const { stateModule, hookModule } = await loadModules();
      flushSolid();
      const failedAssistant = assistantMessage('assistant-1', 'user-1');
      const originalUser = userMessage('user-1');
      if (originalUser.role !== 'user') throw new Error('Expected a user message fixture');
      if (failedAssistant.role !== 'assistant') {
        throw new Error('Expected an assistant message fixture');
      }

      stateModule.setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      stateModule.setState(
        storePath('messages', [
          {
            info: { ...originalUser, followupTitle },
            parts: [
              {
                id: 'text-1',
                sessionID: 'session-1',
                messageID: 'user-1',
                type: 'text',
                text: 'Describe what to build',
              },
              {
                id: 'file-1',
                sessionID: 'session-1',
                messageID: 'user-1',
                type: 'file',
                mime: 'image/png',
                filename: 'image.png',
                url: 'blob:1',
              },
            ],
          },
          {
            info: {
              ...failedAssistant,
              error: {
                name: 'ProviderAuthError',
                data: { providerID: 'openai', message: 'Unauthorized' },
              },
            },
            parts: [],
          },
        ])
      );
      flushSolid();

      // The host held the first request until another turn ended.
      clientMocks.sessionSendAsync
        .mockRejectedValueOnce(new Error(HELD_BEFORE_ADMISSION))
        .mockResolvedValue(undefined);
      clientMocks.sessionGet.mockResolvedValue(session());
      clientMocks.sessionMessages.mockResolvedValue([]);
      clientMocks.sessionStatus.mockResolvedValue({ 'session-1': { type: 'busy' } });

      await hookModule.retryMessage('assistant-1');
      flushSolid();

      const sentIds = clientMocks.sessionSendAsync.mock.calls.map(([, body]) => body.messageID);
      expect(sentIds).toHaveLength(2);
      expect(sentIds[1] > sentIds[0]).toBe(true);
      expect(clientMocks.sessionSendAsync).toHaveBeenLastCalledWith('session-1', {
        messageID: expect.stringMatching(/^msg_/),
        parts: [
          {
            type: 'text',
            text: 'Describe what to build',
          },
          {
            type: 'file',
            mime: 'image/png',
            filename: 'image.png',
            url: 'blob:1',
          },
        ],
        agent: 'build',
        model: { providerID: 'openai', modelID: 'gpt-4o' },
        variant: undefined,
        followupTitle,
      });
    }
  );

  it.each(['answer', 'composer', 'server'] as const)(
    'retries a request loaded without its model using the model of the %s',
    async (source) => {
      const { stateModule, hookModule } = await loadModules();
      flushSolid();
      const originalUser = userMessage('user-1');
      const failedAssistant = assistantMessage('assistant-1', 'user-1');
      if (originalUser.role !== 'user' || failedAssistant.role !== 'assistant')
        throw new Error('Expected a user message and an answer');
      const blank = { providerID: '', modelID: '' };
      const answered = { providerID: 'claude-agent', modelID: 'opus', variant: 'high' };
      stateModule.setState(storePath('activeSessionId', 'session-1'));
      stateModule.setState(storePath('providers', [gpt4oProvider()]));
      flushSolid();
      stateModule.setSelectedModel(
        source === 'server' ? null : { providerID: 'openai', modelID: 'gpt-4o' },
        { sessionId: 'session-1' }
      );
      stateModule.replaceMessages([
        { info: { ...originalUser, model: blank }, parts: [] },
        {
          info: {
            ...failedAssistant,
            ...(source === 'answer' ? answered : blank),
            error: { name: 'UnknownError', data: { message: 'Failed to authenticate' } },
          },
          parts: [],
        },
      ]);
      flushSolid();
      clientMocks.sessionSendAsync.mockResolvedValue(undefined);
      clientMocks.sessionGet.mockResolvedValue(session());
      clientMocks.sessionStatus.mockResolvedValue({ 'session-1': { type: 'busy' } });

      await hookModule.retryMessage('assistant-1');
      flushSolid();

      const expected = {
        answer: answered,
        composer: { providerID: 'openai', modelID: 'gpt-4o' },
        server: undefined,
      }[source];
      expect(clientMocks.sessionSendAsync).toHaveBeenCalledOnce();
      const body = clientMocks.sessionSendAsync.mock.calls[0]![1];
      expect(body.model).toEqual(expected);
      expect(body.variant).toBe(source === 'answer' ? 'high' : undefined);
    }
  );

  it('reports a missing original request instead of sending a recovery prompt', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    stateModule.setState(
      storePath('messages', [{ info: assistantMessage('assistant-1', 'unloaded-user'), parts: [] }])
    );
    flushSolid();

    await hookModule.retryMessage('assistant-1');
    flushSolid();

    expect(clientMocks.sessionSendAsync).not.toHaveBeenCalled();
    expect(stateModule.error()).toBe(
      'The original request is not loaded. Reopen the session and retry.'
    );
    expect(stateModule.isLoading()).toBe(false);
  });
});
