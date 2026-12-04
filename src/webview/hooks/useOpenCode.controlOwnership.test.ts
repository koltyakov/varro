import { flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { describe, expect, it } from 'vitest';
import { deferred } from '../test-fixtures';
import type { MessageEntry } from '../types';
import { assistantMessage, getClientMocks, loadModules, session } from './useOpenCode.test-support';

const clientMocks = getClientMocks();

describe('session control loading ownership', () => {
  it.each(['idle', 'newer loading'] as const)(
    'checks a pending undo after %s while waiting for history',
    async (transition) => {
      const { stateModule, hookModule } = await loadModules();
      const messageWindow = await import('../lib/message-window');
      const chat = { ...session(), revert: { messageID: 'msg_600' } };
      stateModule.setSessions([chat]);
      stateModule.setState(storePath('activeSessionId', chat.id));
      messageWindow.setSessionHistoryCursor(chat.id, 'older');
      flushSolid();

      const page = deferred<MessageEntry[]>();
      clientMocks.sessionMessages.mockResolvedValue([]).mockReturnValueOnce(page.promise);
      clientMocks.sessionGet.mockResolvedValue(chat);
      const undo = hookModule.undoSession();
      expect(clientMocks.sessionMessages).toHaveBeenCalledWith(
        chat.id,
        expect.objectContaining({ before: 'older' })
      );
      stateModule.stopLoading();
      if (transition === 'newer loading') stateModule.startLoading();
      flushSolid();
      page.resolve([{ info: assistantMessage('msg_599', 'msg_598'), parts: [] }]);
      await undo;
      flushSolid();

      if (transition === 'idle') {
        expect(clientMocks.sessionRevert).toHaveBeenCalledExactlyOnceWith(chat.id, 'msg_598', {
          directory: chat.directory,
        });
      } else {
        expect(clientMocks.sessionRevert).not.toHaveBeenCalled();
        expect(stateModule.isLoading()).toBe(true);
      }
    }
  );

  for (const control of ['undo', 'redo', 'compact'] as const) {
    for (const outcome of ['success', 'failure'] as const) {
      it.each(['other session', 'round trip', 'newer loading'] as const)(
        `${control} ${outcome} preserves %s state`,
        async (transition) => {
          const { stateModule, hookModule } = await loadModules();
          flushSolid();
          stateModule.setSessions([session('session-a'), session('session-b')]);
          flushSolid();
          stateModule.setState(storePath('activeSessionId', 'session-a'));
          flushSolid();
          stateModule.setState(
            storePath('providers', [
              {
                id: 'openai',
                name: 'OpenAI',
                source: 'api',
                models: {
                  model: {
                    id: 'model',
                    name: 'Model',
                    capabilities: {},
                    cost: { input: 0, output: 0 },
                  },
                },
              },
            ])
          );
          flushSolid();
          stateModule.setState(
            storePath('selectedModel', { providerID: 'openai', modelID: 'model' })
          );
          flushSolid();
          stateModule.setState(
            storePath('messages', [
              {
                info: { ...assistantMessage('assistant-a', 'user-a'), sessionID: 'session-a' },
                parts: [],
              },
            ])
          );
          flushSolid();
          clientMocks.sessionGet.mockImplementation(async (id: string) => session(id));
          clientMocks.sessionMessages.mockResolvedValue([]);
          clientMocks.sessionStatus.mockResolvedValue({});
          clientMocks.questionList.mockResolvedValue([]);
          let resolve!: (value: ReturnType<typeof session>) => void;
          let reject!: (error: Error) => void;
          const pending = new Promise<ReturnType<typeof session>>((res, rej) => {
            resolve = res;
            reject = rej;
          });
          const remote =
            control === 'undo'
              ? clientMocks.sessionRevert
              : control === 'redo'
                ? clientMocks.sessionUnrevert
                : clientMocks.sessionCompact;
          remote.mockReturnValue(pending);
          const operation =
            control === 'undo'
              ? hookModule.undoSession()
              : control === 'redo'
                ? hookModule.redoSession()
                : hookModule.compactSession();
          expect(remote).toHaveBeenCalledOnce();
          if (transition !== 'newer loading') {
            await hookModule.selectSession('session-b');
            flushSolid();
            if (transition === 'round trip') await hookModule.selectSession('session-a');
            flushSolid();
          }
          flushSolid();
          stateModule.startLoading(200);
          flushSolid();
          stateModule.setError('newer error');
          flushSolid();
          const startedAt = stateModule.loadingStartedAt();
          if (outcome === 'success') resolve(session('session-a'));
          else reject(new Error('old control failed'));
          flushSolid();
          await operation;
          flushSolid();
          expect(stateModule.state.activeSessionId).toBe(
            transition === 'other session' ? 'session-b' : 'session-a'
          );
          expect(stateModule.isLoading()).toBe(true);
          expect(stateModule.loadingStartedAt()).toBe(startedAt);
          expect(stateModule.error()).toBe('newer error');
        }
      );
    }
  }
});
