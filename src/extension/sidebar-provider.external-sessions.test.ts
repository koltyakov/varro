import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  attachTestView,
  createServer,
  createSidebarProviderInstance,
  getServerListener,
  getSessionSequencesMock,
  loadSidebarProvider,
} from './sidebar-provider.test-support';

const sequences = getSessionSequencesMock();
const info = (id: string, directory: string) => ({
  id,
  directory,
  projectID: 'project',
  title: `Title of ${id}`,
  version: '2.7.0',
  time: { created: 1, updated: 2 },
});

beforeEach(async () => {
  await loadSidebarProvider();
  vi.useFakeTimers();
}, 30_000);
afterEach(() => {
  sequences.mockReset().mockResolvedValue([]);
  vi.useRealTimers();
});

it('refreshes only workspace sessions that another OpenCode process changed', async () => {
  const requested: string[] = [];
  const server = {
    ...createServer({
      apiVersion: 2,
      request: vi.fn(async (_method: string, path: string) => {
        if (!path.startsWith('/session/ses_')) return undefined;
        requested.push(path);
        const id = path.slice('/session/'.length);
        return info(id, id === 'ses_far' ? '/far' : '/repo');
      }),
    }),
    workspaceDirectory: (directory: string) => directory,
  };
  const { provider, contextProvider } = await createSidebarProviderInstance({ server });
  contextProvider.getOpenWorkspaceRoot.mockImplementation((path) =>
    path === '/repo' ? path : null
  );
  const { posted } = attachTestView(provider);
  const rows = (seq: number) => [
    { id: 'ses_own', directory: '/repo', updated: 0, seq },
    { id: 'ses_here', directory: '/repo', updated: 0, seq },
    { id: 'ses_far', directory: '/far', updated: 0, seq },
  ];
  sequences.mockResolvedValue(rows(3));
  getServerListener(server, 'status')?.(server.status);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(requested).toEqual([]);

  sequences.mockResolvedValue(rows(5));
  // Varro's own server announces its work, so only the silent change came from elsewhere.
  const own = { type: 'session.next.step.started', properties: { sessionID: 'ses_own' }, seq: 5 };
  for (const [name, listener] of server.on.mock.calls) if (name === 'event') listener(own);
  await vi.advanceTimersByTimeAsync(1_500);

  expect(requested).toEqual(['/session/ses_here']);
  expect(posted).toContainEqual({
    type: 'server/event',
    payload: {
      type: 'session.updated',
      properties: { info: info('ses_here', '/repo') },
      transcriptStale: true,
    },
  });
});
