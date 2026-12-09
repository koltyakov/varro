/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Posted messages are inspected only after their type field is checked. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  attachTestView,
  createServer,
  createSidebarProviderInstance,
  getVscodeMock,
  loadSidebarProvider,
} from './sidebar-provider.test-support';

function automation(id: string, directory: string, status = 'active') {
  return {
    id,
    name: id,
    directory,
    trigger: { type: 'every', every: '1 hour' },
    tz: 'UTC',
    action: { type: 'shell', command: 'npm test' },
    status,
    runCount: 0,
    time: { created: 1, updated: 1 },
  };
}

function summaries(posted: unknown[]) {
  return posted.filter(
    (message): message is { type: 'schedules/summary'; payload: unknown } =>
      (message as { type?: string }).type === 'schedules/summary'
  );
}

describe('SidebarProvider schedules', () => {
  beforeEach(async () => {
    // The shared hook resets modules; keep cold imports outside each test's deadline.
    await loadSidebarProvider();
  }, 30_000);

  it('posts the folder schedule count to a ready view on V2', async () => {
    const server = createServer({
      apiVersion: 2,
      request: vi.fn(async (_method: string, path: string) =>
        path === '/api/experimental/automation'
          ? {
              data: [
                automation('here', '/repo'),
                automation('finished', '/repo', 'done'),
                automation('elsewhere', '/other'),
              ],
            }
          : []
      ),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    try {
      const { posted } = attachTestView(provider);
      await provider.handleMessage({ type: 'ready' });

      await vi.waitFor(() =>
        expect(summaries(posted).at(-1)?.payload).toEqual({ count: 1, running: 0 })
      );
      expect(getVscodeMock().commands.executeCommand).toHaveBeenCalledWith(
        'setContext',
        'varro:schedulesUnsupported',
        false
      );
    } finally {
      await provider.dispose();
    }
  });

  it('acknowledges a scheduled quota continuation and its cancellation without sending a prompt', async () => {
    const request = vi.fn(async () => []);
    const { provider } = await createSidebarProviderInstance({ server: createServer({ request }) });
    try {
      const { posted } = attachTestView(provider);
      await provider.handleMessage({ type: 'ready' });
      const entry = {
        sessionId: 'session-1',
        messageId: 'failed',
        directory: '/repo',
        model: { providerID: 'anthropic', modelID: 'model' },
        agent: 'build',
        resetAt: Date.now() + 60_000,
      };
      await provider.handleMessage({ type: 'quota-continuation/update', payload: entry });
      expect(posted).toContainEqual({ type: 'quota-continuations/sync', payload: [entry] });
      posted.length = 0;
      await provider.handleMessage({
        type: 'quota-continuation/update',
        payload: {
          sessionId: entry.sessionId,
          messageId: entry.messageId,
          resetAt: null,
        },
      });
      expect(posted).toContainEqual({ type: 'quota-continuations/sync', payload: [] });
      expect(request).not.toHaveBeenCalledWith(
        'POST',
        expect.stringContaining('/prompt_async'),
        expect.anything(),
        expect.anything()
      );
    } finally {
      await provider.dispose();
    }
  });

  it('keeps the count hidden and the tab closed on V1', async () => {
    const server = createServer({ request: vi.fn(async () => []) });
    const { provider } = await createSidebarProviderInstance({ server });
    try {
      const { posted } = attachTestView(provider);
      await provider.handleMessage({ type: 'ready' });

      await vi.waitFor(() =>
        expect(getVscodeMock().commands.executeCommand).toHaveBeenCalledWith(
          'setContext',
          'varro:schedulesUnsupported',
          true
        )
      );
      expect(summaries(posted).every((message) => message.payload === null)).toBe(true);
      expect(server.request).not.toHaveBeenCalledWith(
        'GET',
        '/api/experimental/automation',
        undefined,
        expect.anything()
      );

      await provider.openSchedules();

      expect(getVscodeMock().window.showInformationMessage).toHaveBeenCalledWith(
        expect.stringContaining('OpenCode V2')
      );
      expect(getVscodeMock().window.createWebviewPanel).not.toHaveBeenCalled();
    } finally {
      await provider.dispose();
    }
  });
});
