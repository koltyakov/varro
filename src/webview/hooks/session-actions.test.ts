import { describe, expect, it, vi } from 'vitest';
import type { Message, MessageEntry } from '../types';
import { HELD_BEFORE_ADMISSION } from '../../shared/opencode-endpoints';
import {
  implementPlanWithDependencies,
  INIT_PROMPT,
  initSessionWithDependencies,
  openPlanWithDependencies,
  runSlashCommandWithDependencies,
} from './session/session-actions';

function userMessage(id: string): Message {
  return {
    id,
    sessionID: 'session-1',
    role: 'user',
    time: { created: 0 },
    agent: 'build',
    model: { providerID: 'openai', modelID: 'gpt-4o' },
  };
}

describe('session-actions helpers', () => {
  it('switches to the build agent before sending plan implementation prompts', async () => {
    const applySelectedAgent = vi.fn();
    const sendMessage = vi.fn(async () => {});

    await implementPlanWithDependencies(
      {
        getActiveSessionId: () => 'session-1',
        getBuildAgent: () => 'build',
        setError: vi.fn(),
        clearSkippedPlanSession: vi.fn(),
        applySelectedAgent,
        sendMessage,
      },
      'Implement it',
      'session-1'
    );

    expect(applySelectedAgent).toHaveBeenCalledWith('build', 'session-1');
    expect(sendMessage).toHaveBeenCalledWith('Implement it', {
      agent: 'build',
      queuedAttachments: {
        droppedFiles: [],
        clipboardImages: [],
        nativePdfs: [],
        terminalSelection: null,
        attachedDiagnostics: null,
      },
      preserveComposer: true,
    });
  });

  it('implements with the build agent model resolved before the agent switch', async () => {
    const calls: string[] = [];
    const sendMessage = vi.fn(async () => {});

    await implementPlanWithDependencies(
      {
        getActiveSessionId: () => 'session-1',
        getBuildAgent: () => 'build',
        setError: vi.fn(),
        clearSkippedPlanSession: vi.fn(),
        resolveAgentModel: (agent, sessionId) => {
          calls.push(`resolve:${agent}:${sessionId}`);
          return { providerID: 'openai', modelID: 'gpt-6-sol' };
        },
        applySelectedAgent: (agent) => calls.push(`apply:${agent}`),
        sendMessage,
      },
      'Implement it',
      'session-1'
    );

    expect(calls).toEqual(['resolve:build:session-1', 'apply:build']);
    expect(sendMessage).toHaveBeenCalledWith(
      'Implement it',
      expect.objectContaining({
        agent: 'build',
        selectedModel: { providerID: 'openai', modelID: 'gpt-6-sol' },
      })
    );
  });

  it('keeps the current model when the build agent has none', async () => {
    const sendMessage = vi.fn(
      async (_prompt: string, _options?: { selectedModel?: unknown }) => {}
    );

    await implementPlanWithDependencies(
      {
        getActiveSessionId: () => 'session-1',
        getBuildAgent: () => 'build',
        setError: vi.fn(),
        clearSkippedPlanSession: vi.fn(),
        resolveAgentModel: () => null,
        applySelectedAgent: vi.fn(),
        sendMessage,
      },
      'Implement it',
      'session-1'
    );

    expect(sendMessage.mock.calls[0]?.[1]).not.toHaveProperty('selectedModel');
  });

  it('rejects empty plan content before opening the plan', async () => {
    const setError = vi.fn();
    const openPlan = vi.fn(async () => {});

    await openPlanWithDependencies(
      {
        getActiveSessionId: () => 'session-1',
        setError,
        openPlan,
      },
      '   ',
      'session-1'
    );

    expect(openPlan).not.toHaveBeenCalled();
    expect(setError).toHaveBeenCalledWith('Plan content is empty');
  });

  it('initializes blank sessions by sending the AGENTS prompt', async () => {
    const sendMessage = vi.fn(async () => {});

    await initSessionWithDependencies({
      getActiveSessionId: () => 'session-1',
      createSession: vi.fn(async () => 'session-2'),
      getMessageCount: () => 0,
      setError: vi.fn(),
      sendMessage,
    });

    expect(sendMessage).toHaveBeenCalledWith(INIT_PROMPT, {
      targetSessionId: 'session-1',
      messageId: expect.stringMatching(/^msg_/),
    });
  });

  it('sends init to the created session when selection changes before creation settles', async () => {
    let activeSessionId: string | null = null;
    let resolveCreate: ((sessionId: string) => void) | undefined;
    const sendTargets: Array<string | null> = [];
    const initializing = initSessionWithDependencies({
      getActiveSessionId: () => activeSessionId,
      createSession: () =>
        new Promise<string>((resolve) => {
          resolveCreate = resolve;
        }),
      getMessageCount: () => 0,
      setError: vi.fn(),
      sendMessage: vi.fn(async (_prompt, options?: { targetSessionId?: string }) => {
        sendTargets.push(options?.targetSessionId ?? activeSessionId);
      }),
    });

    resolveCreate?.('session-created');
    activeSessionId = 'session-selected';
    await initializing;

    expect(sendTargets).toEqual(['session-created']);
  });

  it('refuses to initialize non-blank sessions', async () => {
    const setError = vi.fn();

    await initSessionWithDependencies({
      getActiveSessionId: () => 'session-1',
      createSession: vi.fn(async () => 'session-2'),
      getMessageCount: () => 1,
      setError,
      sendMessage: vi.fn(async () => {}),
    });

    expect(setError).toHaveBeenCalledWith('Init is only available for blank sessions');
  });

  it('sends a held slash command again under a newer ID', async () => {
    const sent: string[] = [];
    const setError = vi.fn();
    const result = await runSlashCommandWithDependencies(
      {
        getCommandRouting: () => ({ agent: 'ask' }),
        hasCommand: () => true,
        getActiveSessionId: () => 'session-1',
        createSession: vi.fn(async () => null),
        startLoading: vi.fn(),
        runSessionCommand: async (_sessionId, input) => {
          sent.push(String(input.messageID));
          if (sent.length === 1) throw new Error(HELD_BEFORE_ADMISSION);
        },
        shouldApplyToActiveSession: () => true,
        upsertMessageInfo: vi.fn(),
        upsertPart: vi.fn(),
        syncTodosFromMessages: vi.fn(),
        requestMessageListScrollToBottom: vi.fn(),
        syncSession: vi.fn(async () => {}),
        recheckSessionStatus: vi.fn(async () => {}),
        isSessionRunning: vi.fn(async () => false),
        stopLoading: vi.fn(),
        setError,
      },
      'test',
      ''
    );
    expect(result).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent[1]! > sent[0]!).toBe(true);
    expect(setError).not.toHaveBeenCalled();
  });

  it('runs slash commands and updates the active session state', async () => {
    const upsertMessageInfo = vi.fn();
    const upsertPart = vi.fn();
    const syncTodosFromMessages = vi.fn();
    const requestMessageListScrollToBottom = vi.fn();
    const startLoading = vi.fn();
    const stopLoading = vi.fn();

    const result = await runSlashCommandWithDependencies(
      {
        getCommandRouting: () => ({}),
        hasCommand: (name) => name === 'test',
        getActiveSessionId: () => 'session-1',
        createSession: vi.fn(async () => 'session-2'),
        startLoading,
        runSessionCommand: vi.fn<
          (
            sessionId: string,
            input: { command: string; arguments: string }
          ) => Promise<MessageEntry>
        >(async () => ({
          info: userMessage('user-2'),
          parts: [
            {
              id: 'part-1',
              sessionID: 'session-1',
              messageID: 'user-2',
              type: 'text',
              text: 'Run tests',
            },
          ],
        })),
        shouldApplyToActiveSession: () => true,
        upsertMessageInfo,
        upsertPart,
        syncTodosFromMessages,
        requestMessageListScrollToBottom,
        syncSession: vi.fn(async () => {}),
        recheckSessionStatus: vi.fn(async () => {}),
        isSessionRunning: vi.fn(async () => false),
        stopLoading,
        setError: vi.fn(),
      },
      'test',
      '--watch'
    );

    expect(result).toBe(true);
    expect(startLoading).toHaveBeenCalledTimes(1);
    expect(upsertMessageInfo).toHaveBeenCalledWith(userMessage('user-2'));
    expect(upsertPart).toHaveBeenCalledWith({
      id: 'part-1',
      sessionID: 'session-1',
      messageID: 'user-2',
      type: 'text',
      text: 'Run tests',
    });
    expect(syncTodosFromMessages).toHaveBeenCalledTimes(1);
    expect(requestMessageListScrollToBottom).toHaveBeenCalledTimes(1);
    expect(stopLoading).toHaveBeenCalledTimes(1);
  });

  it('does not let a stale slash command clear loading or report an error', async () => {
    let activeSessionId = 'session-1';
    let rejectCommand: ((error: Error) => void) | undefined;
    const stopLoading = vi.fn();
    const setError = vi.fn();
    const command = runSlashCommandWithDependencies(
      {
        getCommandRouting: () => ({}),
        hasCommand: () => true,
        getActiveSessionId: () => activeSessionId,
        createSession: vi.fn(async () => 'session-created'),
        startLoading: vi.fn(),
        runSessionCommand: vi.fn(
          () =>
            new Promise<MessageEntry>((_resolve, reject) => {
              rejectCommand = reject;
            })
        ),
        shouldApplyToActiveSession: (sessionId) => sessionId === activeSessionId,
        upsertMessageInfo: vi.fn(),
        upsertPart: vi.fn(),
        syncTodosFromMessages: vi.fn(),
        requestMessageListScrollToBottom: vi.fn(),
        syncSession: vi.fn(async () => {}),
        recheckSessionStatus: vi.fn(async () => {}),
        isSessionRunning: vi.fn(async () => false),
        stopLoading,
        setError,
      },
      'test',
      ''
    );

    activeSessionId = 'session-2';
    rejectCommand?.(new Error('command failed'));
    await command;

    expect(stopLoading).not.toHaveBeenCalled();
    expect(setError).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'keeps loading after a failed command only while another turn runs (running: %s)',
    async (running) => {
      const log: string[] = [];
      const result = await runSlashCommandWithDependencies(
        {
          getCommandRouting: () => ({}),
          hasCommand: () => true,
          getActiveSessionId: () => 'session-1',
          createSession: vi.fn(async () => 'session-2'),
          startLoading: () => log.push('start'),
          runSessionCommand: vi.fn(async () => {
            throw new Error('command failed');
          }),
          shouldApplyToActiveSession: () => true,
          upsertMessageInfo: vi.fn(),
          upsertPart: vi.fn(),
          syncTodosFromMessages: vi.fn(),
          requestMessageListScrollToBottom: vi.fn(),
          syncSession: vi.fn(async () => {}),
          // A shared snapshot can predate the other turn.
          recheckSessionStatus: vi.fn(async () => {
            log.push('stop');
          }),
          isSessionRunning: vi.fn(async () => running),
          stopLoading: () => log.push('stop'),
          setError: (error) => log.push(error),
        },
        'test',
        ''
      );

      expect(result).toBe(false);
      expect(log).toEqual(['start', 'stop', running ? 'start' : 'stop', 'command failed']);
    }
  );

  it('rejects unknown slash commands', async () => {
    const setError = vi.fn();

    const result = await runSlashCommandWithDependencies(
      {
        getCommandRouting: () => ({}),
        hasCommand: () => false,
        getActiveSessionId: () => 'session-1',
        createSession: vi.fn(async () => 'session-2'),
        startLoading: vi.fn(),
        runSessionCommand: vi.fn(async () => ({ info: userMessage('user-2'), parts: [] })),
        shouldApplyToActiveSession: () => true,
        upsertMessageInfo: vi.fn(),
        upsertPart: vi.fn(),
        syncTodosFromMessages: vi.fn(),
        requestMessageListScrollToBottom: vi.fn(),
        syncSession: vi.fn(async () => {}),
        recheckSessionStatus: vi.fn(async () => {}),
        isSessionRunning: vi.fn(async () => false),
        stopLoading: vi.fn(),
        setError,
      },
      'missing',
      ''
    );

    expect(result).toBe(false);
    expect(setError).toHaveBeenCalledWith('Unknown command: /missing');
  });
});
