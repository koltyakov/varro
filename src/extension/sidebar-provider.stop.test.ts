/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- SAFETY: These tests read private stores of the provider to observe what a Stop leaves behind. */
import { describe, expect, it, vi } from 'vitest';
import type { ContinuationPool } from './continuation-pool';
import type { QueuedMessageStore } from './queued-message-store';
import type { SessionStateManager } from './session-state-manager';
import type { ExtensionMessage } from '../shared/protocol';
import { createWorkspacePersistence } from './shared-marks.test-support';
import {
  attachTestView,
  createServer,
  createSidebarProviderInstance,
  waitFor,
} from './sidebar-provider.test-support';

const scheduled = {
  sessionId: 'ses_one',
  messageId: 'msg_failed',
  resetAt: 9_000_000_000_000,
  directory: '/repo',
  agent: 'build',
  model: { providerID: 'openai', modelID: 'gpt' },
};

function queued(id: string, sessionId: string) {
  return {
    id,
    sessionId,
    text: id,
    droppedFiles: [],
    clipboardImages: [],
    terminalSelection: null,
  };
}

type Reply = boolean | { id: string; directory: string };

/** `GET /session/:id` finds every chat in the open project. */
const reply = (method: string, path: string): Reply =>
  method === 'GET' ? { id: path.split(/[/?]/)[2]!, directory: '/repo' } : true;

async function setup(
  request = vi.fn(async (method: string, path: string): Promise<Reply> => reply(method, path))
) {
  const { provider } = await createSidebarProviderInstance({ server: createServer({ request }) });
  const view = attachTestView(provider);
  const { queuedMessages, sessionState } = provider as unknown as {
    queuedMessages: QueuedMessageStore;
    sessionState: SessionStateManager;
  };
  await queuedMessages.update([queued('queue-1', 'ses_one'), queued('queue-2', 'ses_two')]);
  // Another Varro app of the same person. Loaded after the provider's mocks are in place.
  const pool = await import('./continuation-pool');
  const otherApp = new pool.ContinuationPool({
    persistence: createWorkspacePersistence({}).persistence,
    onChange: () => undefined,
  });
  const paused = () =>
    (queuedMessages.list() ?? []).filter((item) => item.paused).map((item) => item.id);
  return { provider, request, sessionState, otherApp, paused, ...view };
}

const aborted = (request: Awaited<ReturnType<typeof setup>>['request']) =>
  request.mock.calls.filter(([, path]) => path.endsWith('/abort')).map(([, path]) => path);

describe('Stop in SidebarProvider', () => {
  it('holds queued prompts and cancels automatic work of only the stopped chat', async () => {
    const { provider, request, otherApp, paused } = await setup();
    await otherApp.schedule(scheduled);
    await otherApp.schedule({ ...scheduled, sessionId: 'ses_two' });
    await provider.stopSession('ses_one', '/repo');
    expect(aborted(request)).toEqual(['/session/ses_one/abort']);
    expect(paused()).toEqual(['queue-1']);
    await otherApp.refresh();
    expect(otherApp.scheduled().map(({ sessionId }) => sessionId)).toEqual(['ses_two']);
    expect(await otherApp.reserveRetry('ses_one', 'msg_failed')).toEqual({ state: 'stopped' });
    expect(await otherApp.reserveRetry('ses_two', 'msg_failed')).toMatchObject({ attempt: 1 });
    await otherApp.dispose();
    await provider.dispose();
  });

  it('holds queued prompts when another Varro app stops the chat', async () => {
    const { provider, otherApp, paused, posted } = await setup();
    await provider.handleMessage({ type: 'ready' });
    const claim = async (requestId: number, sessionId: string, itemId: string) => {
      await provider.handleMessage({
        type: 'queued-messages/claim',
        payload: { requestId, sessionId, itemId },
      });
      return waitFor(() => {
        const result = (posted as ExtensionMessage[]).find(
          (message) =>
            message.type === 'queued-messages/claim-result' &&
            message.payload.requestId === requestId
        );
        if (result?.type !== 'queued-messages/claim-result') throw new Error('No claim result');
        return result.payload.granted;
      });
    };
    await otherApp.stop('ses_one', true);
    // Without waiting for the file watcher: a chat becomes idle right after its Stop.
    expect(await claim(1, 'ses_one', 'queue-1')).toBe(false);
    expect(await claim(2, 'ses_two', 'queue-2')).toBe(true);
    expect(paused()).toEqual(['queue-1']);
    await otherApp.dispose();
    await provider.dispose();
  });

  it('revokes a queued prompt that was claimed before another app stopped the chat', async () => {
    const { provider, otherApp } = await setup();
    const { queuedMessages } = provider as unknown as { queuedMessages: QueuedMessageStore };
    const claim = queuedMessages.claimDispatch('sidebar', 'ses_one', 'queue-1', () => true);
    expect(claim).not.toBeNull();
    expect(queuedMessages.isDispatchRevoked('ses_one')).toBe(false);
    await otherApp.stop('ses_one', true);
    const { continuations } = provider as unknown as { continuations: ContinuationPool };
    continuations.sync();
    expect(queuedMessages.isDispatchRevoked('ses_one')).toBe(true);
    // A view that has not heard of the Stop yet saves its queue.
    await queuedMessages.updateOwned('sidebar', [queued('queue-1', 'ses_one')]);
    expect(queuedMessages.list()?.[0]?.paused).toBe(true);
    // A person resumes it after the Stop. The same Stop does not hold it again.
    await queuedMessages.updateOwned('sidebar', [
      { ...queuedMessages.list()![0]!, paused: undefined },
    ]);
    await queuedMessages.pauseSessions(continuations.held());
    expect(queuedMessages.list()?.[0]?.paused).toBeUndefined();
    await otherApp.dispose();
    await provider.dispose();
  });

  it('does not stop a chat of a project that is not open', async () => {
    const request = vi.fn(async (method: string, path: string): Promise<Reply> => {
      if (method === 'GET') return { id: 'ses_one', directory: '/elsewhere' };
      return reply(method, path);
    });
    const { provider, otherApp, paused } = await setup(request);
    await expect(provider.stopSession('ses_one', '/repo')).rejects.toThrow();
    expect(aborted(request)).toEqual([]);
    expect(paused()).toEqual([]);
    await otherApp.dispose();
    await provider.dispose();
  });

  it('stops running subagents and reports the one that did not stop', async () => {
    const request = vi.fn(async (method: string, path: string): Promise<Reply> => {
      if (path === '/session/ses_child/abort') throw new Error('still running: npm test');
      return reply(method, path);
    });
    const { provider, sessionState, otherApp } = await setup(request);
    vi.spyOn(sessionState, 'runningTree').mockReturnValue(['ses_one', 'ses_child']);
    await expect(provider.stopSession('ses_one')).rejects.toThrow('still running: npm test');
    expect(aborted(request)).toEqual(['/session/ses_one/abort', '/session/ses_child/abort']);
    await otherApp.dispose();
    await provider.dispose();
  });

  it('interrupts the agent even when the shared file cannot be written', async () => {
    const { provider, request, otherApp } = await setup();
    const { continuations } = provider as unknown as { continuations: ContinuationPool };
    vi.spyOn(continuations, 'stop').mockReturnValue(new Promise(() => undefined));
    await provider.stopSession('ses_one');
    expect(aborted(request)).toEqual(['/session/ses_one/abort']);
    await otherApp.dispose();
    await provider.dispose();
  });
});
