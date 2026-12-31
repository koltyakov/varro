import {
  mocks,
  deferred,
  settle,
  createProxy,
  expectLastApiResponse,
  makePayload,
  FOLLOWUP_SOURCE,
  defaultConfiguration,
} from '../../rest-proxy.test-support';
import { describe, expect, it, vi } from 'vitest';

import { PromptCompletionService } from '../../prompt-completion-service';
import { FollowupService } from '../../followup-service';
describe('RestProxy configuration', () => {
  it.each([true, false])(
    'notifies completion test results without changing model assignment, success=%s',
    async (success) => {
      const testResult = success
        ? { success: true, elapsedMs: 1234 }
        : { success: false, elapsedMs: 1234, error: 'Prompt completion API returned HTTP 403' };
      const spy = vi.spyOn(PromptCompletionService.prototype, 'test').mockResolvedValue(testResult);
      mocks.vscode.window.showInformationMessage.mockClear();
      mocks.vscode.window.showErrorMessage.mockClear();
      try {
        const { proxy, callbacks } = createProxy();
        await proxy.handleRequest(
          makePayload(504, 'POST', '/varro/prompt-completion/test', {
            providerID: 'openrouter',
            modelID: 'openai/gpt-6-luna',
          })
        );
        expect(spy).toHaveBeenCalledWith(
          { providerID: 'openrouter', modelID: 'openai/gpt-6-luna' },
          '/repo',
          expect.any(AbortSignal)
        );
        expectLastApiResponse(callbacks, { id: 504, data: testResult });
        expect(callbacks.server.request).not.toHaveBeenCalled();
        if (success) {
          expect(mocks.vscode.window.showInformationMessage).toHaveBeenCalledWith(
            'Prompt completion test succeeded for openrouter/openai/gpt-6-luna in 1.23 s.'
          );
          expect(mocks.vscode.window.showErrorMessage).not.toHaveBeenCalled();
        } else {
          expect(mocks.vscode.window.showErrorMessage).toHaveBeenCalledWith(
            'Prompt completion test failed for openrouter/openai/gpt-6-luna after 1.23 s: Prompt completion API returned HTTP 403'
          );
          expect(mocks.vscode.window.showInformationMessage).not.toHaveBeenCalled();
        }
      } finally {
        spy.mockRestore();
      }
    }
  );

  it('polishes only valid dictation, in the workspace of the view', async () => {
    const { proxy, callbacks } = createProxy();
    const chatModel = { providerID: 'claude-agent', modelID: 'opus' };
    const body = { text: 'um fix the parser', before: '', after: '', chatModel };
    await proxy.handleRequest(makePayload(520, 'POST', '/varro/dictation-polish', body));
    expect(callbacks.dictationPolish.polish).toHaveBeenCalledWith(
      body,
      '/repo',
      expect.any(AbortSignal)
    );
    expectLastApiResponse(callbacks, { id: 520, data: { text: 'Polished.' } });
    await proxy.handleRequest(
      makePayload(521, 'POST', '/varro/dictation-polish', { ...body, text: ' ' })
    );
    expectLastApiResponse(callbacks, { id: 521, error: 'Invalid dictation polish request' });
    await proxy.handleRequest(
      makePayload(524, 'POST', '/varro/dictation-polish', { ...body, chatModel: 'opus' })
    );
    expectLastApiResponse(callbacks, { id: 524, error: 'Invalid chat model' });
    expect(callbacks.dictationPolish.polish).toHaveBeenCalledOnce();
  });

  it('describes only valid shell commands, in the workspace of the view', async () => {
    const { proxy, callbacks } = createProxy();
    const chatModel = { providerID: 'claude-agent', modelID: 'opus' };
    const body = { command: 'npm test', sessionID: 'ses_one', chatModel };
    await proxy.handleRequest(makePayload(522, 'POST', '/varro/shell-title', body));
    expect(callbacks.shellTitles.generate).toHaveBeenCalledWith(body, '/repo');
    expectLastApiResponse(callbacks, { id: 522, data: { title: 'Running tests' } });
    await proxy.handleRequest(
      makePayload(523, 'POST', '/varro/shell-title', { ...body, command: 'x'.repeat(4_001) })
    );
    expectLastApiResponse(callbacks, { id: 523, error: 'Invalid shell title request' });
    await proxy.handleRequest(
      makePayload(525, 'POST', '/varro/shell-title', { ...body, chatModel: { modelID: 'opus' } })
    );
    expectLastApiResponse(callbacks, { id: 525, error: 'Invalid chat model' });
    expect(callbacks.shellTitles.generate).toHaveBeenCalledOnce();
  });

  it('rejects malformed test requests before inference', async () => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(
      makePayload(505, 'POST', '/varro/prompt-completion/test', { modelID: 'missing-provider' })
    );
    expectLastApiResponse(callbacks, { id: 505, error: 'Invalid prompt completion test model' });
    expect(callbacks.server.request).not.toHaveBeenCalled();
  });

  it('honors the user follow-up opt-out even with a model and repository opt-in', async () => {
    const { proxy, callbacks } = createProxy();
    const configuration = mocks.vscode.workspace.getConfiguration.mockReturnValue({
      get: vi.fn(() => 'openai/repository-model'),
      inspect: vi.fn((key?: string) => ({
        globalValue: key === 'followups.enabled' ? false : 'openai/user-model',
      })),
    });
    try {
      await proxy.handleRequest(
        makePayload(508, 'POST', '/varro/session/session-1/followups', {
          assistantMessageId: 'a',
          userMessageId: 'u',
          userPrompt: 'Fix the parser',
          answer: 'One issue remains.',
          model: { providerID: 'openai', modelID: 'session', variant: 'high' },
          allowGenerate: true,
        })
      );
      expectLastApiResponse(callbacks, { id: 508, data: { summary: '', actions: [] } });
      expect(callbacks.server.request).not.toHaveBeenCalled();
    } finally {
      configuration.mockReturnValue(defaultConfiguration());
    }
  });

  it.each([undefined, false, true, 'true'])(
    'does not forward client-controlled trace fields to follow-up generation: %s',
    async (trace) => {
      const { proxy, callbacks } = createProxy();
      const configuration = mocks.vscode.workspace.getConfiguration.mockReturnValue({
        get: vi.fn(() => 'true'),
        inspect: vi.fn((key?: string) => ({
          globalValue: key === 'promptTracing.enabled' ? trace : undefined,
        })),
      });
      const suggest = vi
        .spyOn(FollowupService.forServer(callbacks.server), 'suggest')
        .mockResolvedValue({ summary: '', actions: [] });
      try {
        await proxy.handleRequest(
          makePayload(513, 'POST', '/varro/session/session-1/followups', {
            ...FOLLOWUP_SOURCE,
            model: { providerID: 'openai', modelID: 'session' },
            allowGenerate: true,
            trace: true,
            rootSessionID: 'forged-root',
          })
        );
        expect(suggest).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session-1' }));
        expect(suggest.mock.calls[0]?.[0]).not.toHaveProperty('trace');
        expect(suggest.mock.calls[0]?.[0]).not.toHaveProperty('rootSessionID');
      } finally {
        suggest.mockRestore();
        configuration.mockReturnValue(defaultConfiguration());
        proxy.dispose();
      }
    }
  );

  it.each([undefined, 'openai/small'])(
    'uses the session model and reasoning unless an override is set: %s',
    async (override) => {
      const { proxy, callbacks } = createProxy();
      let enabled = true;
      const configuration = mocks.vscode.workspace.getConfiguration.mockReturnValue({
        get: vi.fn(() => 'openai/repository-model'),
        inspect: vi.fn((key?: string) => ({
          globalValue: key === 'followups.enabled' ? enabled : override,
        })),
      });
      const suggest = vi
        .spyOn(FollowupService.forServer(callbacks.server), 'suggest')
        .mockResolvedValue({ summary: '', actions: [] });
      const model = { providerID: 'openai', modelID: 'session', variant: 'high' };
      try {
        await proxy.handleRequest(
          makePayload(511, 'POST', '/varro/session/session-1/followups', {
            ...FOLLOWUP_SOURCE,
            model,
            allowGenerate: true,
          })
        );
        expect(suggest).toHaveBeenCalledWith(
          expect.objectContaining({
            model: override ? { providerID: 'openai', modelID: 'small' } : model,
            allowGenerate: true,
          })
        );
        const isModelCurrent = suggest.mock.calls[0]![0].isModelCurrent;
        expect(isModelCurrent()).toBe(true);
        enabled = false;
        expect(isModelCurrent()).toBe(false);
      } finally {
        suggest.mockRestore();
        configuration.mockReturnValue(defaultConfiguration());
        proxy.dispose();
      }
    }
  );

  it.each([
    undefined,
    { providerID: '', modelID: 'session' },
    { providerID: 'openai', modelID: 'session', variant: 42 },
  ])('does not infer without a valid session fallback: %j', async (model) => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(
      makePayload(512, 'POST', '/varro/session/session-1/followups', {
        ...FOLLOWUP_SOURCE,
        model,
        allowGenerate: true,
      })
    );
    expectLastApiResponse(callbacks, { id: 512, data: { summary: '', actions: [] } });
    expect(callbacks.server.request).not.toHaveBeenCalled();
    proxy.dispose();
  });

  it.each([
    { allowGenerate: false, cacheOnly: false },
    { allowGenerate: true, cacheOnly: false },
    { allowGenerate: false, cacheOnly: true },
  ])(
    'forwards explicit follow-up admission $allowGenerate and cache-only $cacheOnly to the host service',
    async ({ allowGenerate, cacheOnly }) => {
      const { proxy, callbacks } = createProxy();
      const configuration = mocks.vscode.workspace.getConfiguration.mockReturnValue({
        get: vi.fn(() => 'openai/small'),
        inspect: vi.fn(() => ({ globalValue: 'openai/small' })),
      });
      const suggest = vi
        .spyOn(FollowupService.forServer(callbacks.server), 'suggest')
        .mockResolvedValue({ summary: '', actions: [] });
      try {
        await proxy.handleRequest(
          makePayload(509, 'POST', '/varro/session/session-1/followups', {
            ...FOLLOWUP_SOURCE,
            allowGenerate,
            cacheOnly,
          })
        );
        expect(suggest).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: 'session-1', allowGenerate, cacheOnly })
        );
      } finally {
        suggest.mockRestore();
        configuration.mockReturnValue(defaultConfiguration());
      }
    }
  );

  it('persists dismissal through the host rather than forwarding it to OpenCode', async () => {
    const { proxy, callbacks } = createProxy();
    const dismiss = vi
      .spyOn(FollowupService.forServer(callbacks.server), 'dismiss')
      .mockResolvedValue();
    try {
      await proxy.handleRequest(
        makePayload(510, 'POST', '/varro/session/session-1/followups/dismiss', {
          ...FOLLOWUP_SOURCE,
        })
      );
      expect(dismiss).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'session-1', directory: '/repo' })
      );
      expectLastApiResponse(callbacks, { id: 510, data: true });
      expect(callbacks.server.request).not.toHaveBeenCalled();
    } finally {
      dismiss.mockRestore();
    }
  });

  it('persists a follow-up action session ID through the host service', async () => {
    const { proxy, callbacks } = createProxy();
    const link = vi
      .spyOn(FollowupService.forServer(callbacks.server), 'linkSession')
      .mockResolvedValue(true);
    const source = {
      ...FOLLOWUP_SOURCE,
    };
    const action = {
      title: 'Fix the bug',
      prompt: 'Fix the reported bug.',
      sessionId: 'ses_fork-1',
    };
    try {
      await proxy.handleRequest(
        makePayload(513, 'POST', '/varro/session/session-1/followups/session', {
          ...source,
          action,
        })
      );
      expect(link).toHaveBeenCalledExactlyOnceWith({
        sessionId: 'session-1',
        directory: '/repo',
        source,
        action,
      });
      expectLastApiResponse(callbacks, { id: 513, data: true });
      expect(callbacks.server.request).not.toHaveBeenCalled();
    } finally {
      link.mockRestore();
    }
  });

  it.each(['', '../other', 'session-1'])(
    'rejects invalid follow-up session links %j',
    async (sessionId) => {
      const { proxy, callbacks } = createProxy();
      const link = vi
        .spyOn(FollowupService.forServer(callbacks.server), 'linkSession')
        .mockResolvedValue(true);
      try {
        await proxy.handleRequest(
          makePayload(514, 'POST', '/varro/session/session-1/followups/session', {
            ...FOLLOWUP_SOURCE,
            action: { title: 'Fix the bug', prompt: 'Fix the reported bug.', sessionId },
          })
        );
        expect(link).not.toHaveBeenCalled();
        expectLastApiResponse(callbacks, { id: 514, error: 'Invalid follow-up session link' });
      } finally {
        link.mockRestore();
      }
    }
  );

  it.each([false, true])(
    'clears the prior follow-up cache only after accepted prompts, rejected=%s',
    async (rejected) => {
      const { proxy, callbacks } = createProxy();
      const clear = vi
        .spyOn(FollowupService.forServer(callbacks.server), 'clearPreviousTurn')
        .mockResolvedValue();
      if (rejected)
        vi.mocked(callbacks.server.request).mockRejectedValue(new Error('Rejected prompt'));
      try {
        await proxy.handleRequest(
          makePayload(511, 'POST', '/session/session-1/prompt_async', {
            messageID: 'next-user',
            parts: [],
          })
        );
        if (rejected) expect(clear).not.toHaveBeenCalled();
        else
          expect(clear).toHaveBeenCalledWith(
            expect.objectContaining({
              sessionId: 'session-1',
              userMessageId: 'next-user',
              directory: '/repo',
            })
          );
      } finally {
        clear.mockRestore();
      }
    }
  );

  it('does not notify tests after their request generation changes', async () => {
    const { proxy, callbacks } = createProxy();
    const spy = vi
      .spyOn(PromptCompletionService.prototype, 'test')
      .mockImplementationOnce(async () => {
        callbacks.getRequestGeneration = () => 2;
        return { success: true, elapsedMs: 1 };
      });
    mocks.vscode.window.showInformationMessage.mockClear();
    try {
      await proxy.handleRequest(
        makePayload(506, 'POST', '/varro/prompt-completion/test', {
          providerID: 'openai',
          modelID: 'fast',
        })
      );
      expect(mocks.vscode.window.showInformationMessage).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('does not notify a completion test cancelled while inference is pending', async () => {
    const completion = deferred<{ success: boolean; elapsedMs: number }>();
    const spy = vi
      .spyOn(PromptCompletionService.prototype, 'test')
      .mockReturnValueOnce(completion.promise);
    const { proxy } = createProxy();
    mocks.vscode.window.showInformationMessage.mockClear();
    mocks.vscode.window.showErrorMessage.mockClear();
    try {
      const pending = proxy.handleRequest({
        ...makePayload(507, 'POST', '/varro/prompt-completion/test', {
          providerID: 'openai',
          modelID: 'fast',
        }),
        cancelKey: 'completion-test',
      });
      await settle(() => expect(spy).toHaveBeenCalled());
      proxy.cancelRequest({ id: 507, cancelKey: 'completion-test' });
      completion.resolve({ success: true, elapsedMs: 100 });
      await pending;
      expect(mocks.vscode.window.showInformationMessage).not.toHaveBeenCalled();
      expect(mocks.vscode.window.showErrorMessage).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
  it('rejects prompt completion assignment before saving an unsupported connection', async () => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(
      makePayload(500, 'POST', '/varro/opencode-config/model-routing', {
        target: 'prompt_completion',
        providerID: 'openai',
        modelID: 'subscription-model',
      })
    );
    expectLastApiResponse(callbacks, { id: 500, error: expect.stringContaining('V2') });
    expect(callbacks.server.request).not.toHaveBeenCalled();
  });

  it('rejects manually configured unsupported completion without creating chats', async () => {
    mocks.vscode.workspace.getConfiguration.mockReturnValueOnce({
      get: vi.fn(() => 'openai/subscription-model'),
      inspect: vi.fn(() => ({ globalValue: undefined })),
    });
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(
      makePayload(502, 'POST', '/varro/prompt-completion', { draft: 'Add a feature', history: [] })
    );
    expectLastApiResponse(callbacks, { id: 502, error: expect.stringContaining('V2') });
    expect(callbacks.server.request).not.toHaveBeenCalled();
  });

  it('reports direct API eligibility as a host-only check', async () => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(makePayload(503, 'GET', '/varro/prompt-completion/models'));
    expectLastApiResponse(callbacks, { id: 503, data: {} });
    expect(callbacks.server.request).not.toHaveBeenCalled();
  });
  it('does not generate or create helpers when prompt completion is disabled', async () => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(
      makePayload(501, 'POST', '/varro/prompt-completion', {
        draft: 'Add a feature',
        history: [],
      })
    );
    expect(callbacks.server.request).not.toHaveBeenCalled();
    expectLastApiResponse(callbacks, { id: 501, data: { suffix: '' } });
  });
});
