/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- These tests read protocol-shaped replies posted by the provider. */
import type * as FsPromises from 'node:fs/promises';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  attachTestView,
  createContextProvider,
  createServer,
  createSidebarProviderInstance,
  createStoredWorkspaceState,
} from './sidebar-provider.test-support';
import { readSymlinkedSessionDirectories } from './local-session-directories';
import { OpenCodeTransport } from './open-code-transport';
import type { SessionHistoryScope } from '../shared/protocol';

// Issue #92: `/home` links to `/var/home`, and OpenCode matches directories by exact text.
// rest-proxy/saved-directories.test.ts covers the proxy. These tests cover the server access
// that the provider gives each view, which the proxy depends on to recognize the other spelling.
describe.skipIf(process.platform === 'win32')('SidebarProvider symlinked session folders', () => {
  let temp: string;
  let home: string;
  let varHome: string;
  let rows: Array<{ id: string; directory: string }>;
  let lookupFails: boolean;

  beforeEach(async () => {
    // The shared fake only knows exported files. The transport keeps its state in real ones.
    const actual = await vi.importActual<typeof FsPromises>('node:fs/promises');
    const { readFile } = await import('node:fs/promises');
    vi.mocked(readFile).mockImplementation(actual.readFile as never);
    temp = realpathSync(mkdtempSync(join(tmpdir(), 'varro-provider-saved-')));
    varHome = join(temp, 'var', 'home', 'app');
    home = join(temp, 'home', 'app');
    mkdirSync(join(varHome, 'sub'), { recursive: true });
    symlinkSync(join(temp, 'var', 'home'), join(temp, 'home'), 'dir');
    rows = [
      { id: 'ses_old', directory: home },
      { id: 'ses_new', directory: varHome },
      { id: 'ses_outside', directory: join(temp, 'elsewhere') },
    ];
    lookupFails = false;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(temp, { recursive: true, force: true });
  });

  /** Answers like OpenCode V2: directories match exactly and prompts live per location. */
  function respond(url: URL) {
    const location = url.searchParams.get('location[directory]');
    const directory = url.searchParams.get('directory');
    switch (url.pathname) {
      case '/global/health':
      case '/api/info':
        return Response.json({ healthy: true, version: '2.7.0' });
      case '/api/location':
        return Response.json({
          directory: location ?? varHome,
          project: { id: 'project-1', directory: varHome, vcs: 'git' },
        });
      case '/api/session':
        return Response.json({
          data: rows
            .map((row, index) => ({ ...row, updated: 10 - index }))
            .filter((row) => directory === null || row.directory === directory)
            .map((row) => ({
              id: row.id,
              title: row.id,
              projectID: row.id === 'ses_outside' ? 'project-2' : 'project-1',
              location: { directory: row.directory },
              time: { created: row.updated, updated: row.updated },
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            })),
        });
      case '/api/debug/location':
        return Response.json(rows.map((row) => ({ directory: row.directory })));
      case '/api/permission/request':
        return Response.json({
          data: rows
            .filter((row) => row.directory === location)
            .map((row) => ({
              id: `per_${row.id}`,
              sessionID: row.id,
              action: 'shell',
              resources: ['ls'],
              save: ['ls *'],
            })),
        });
      case '/api/form':
      case '/api/config':
        return Response.json({ data: [] });
    }
    return Response.json({ message: `Unexpected ${url.pathname}` }, { status: 404 });
  }

  /** Opens a fresh provider on `root`, as after a window reload. */
  async function open(root: string, scope: SessionHistoryScope) {
    const databasePath = join(temp, 'opencode.db');
    // Never fall back to the user's OpenCode database.
    vi.stubEnv('OPENCODE_DB', databasePath);
    rmSync(databasePath, { force: true });
    const db = new DatabaseSync(databasePath);
    try {
      db.exec(
        'CREATE TABLE session_v2(id TEXT, directory TEXT, project_id TEXT, parent_id TEXT, metadata TEXT)'
      );
      const insert = db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, NULL, '{}')");
      for (const row of rows)
        insert.run(row.id, row.directory, row.id === 'ses_outside' ? 'project-2' : 'project-1');
    } finally {
      db.close();
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => respond(new URL(String(input))))
    );
    const transport = new OpenCodeTransport({
      sessionStateDirectory: join(temp, 'state'),
      getUrl: () => 'http://localhost:4096',
      getWorkspaceCwd: () => root,
      readSymlinkedDirectories: (apiVersion) =>
        lookupFails
          ? Promise.reject(new Error('database is locked'))
          : readSymlinkedSessionDirectories(apiVersion),
      getStatus: () => ({ state: 'running', url: 'http://localhost:4096', eventStream: 'healthy' }),
      isDisposing: () => false,
      updateEventStreamState: vi.fn(),
      emitEvent: vi.fn(),
    });
    expect(await transport.checkHealth()).toBe(true);
    const server = Object.assign(createServer({ apiVersion: 2 }), {
      request: vi.fn(transport.request.bind(transport)),
      editorDirectory: vi.fn(transport.editorDirectory.bind(transport)),
      workspaceDirectory: vi.fn(transport.workspaceDirectory.bind(transport)),
      savedDirectories: vi.fn(transport.savedDirectories.bind(transport)),
      learnLoadedDirectories: vi.fn(transport.learnLoadedDirectories.bind(transport)),
    });
    const contextProvider = createContextProvider();
    contextProvider.context.workspacePath = root;
    contextProvider.context.workspaceFolders = [{ name: 'app', path: root }];
    contextProvider.getOpenWorkspaceRoot = vi.fn((path: string) => (path === root ? root : null));
    const { provider } = await createSidebarProviderInstance({
      contextProvider,
      server,
      workspaceState: createStoredWorkspaceState(
        new Map<string, unknown>([
          ['varro.sessionHistoryScopes', { 'project:project-1': scope }],
          ['varro.sessionHistoryScopeProjects', { [root]: 'project:project-1' }],
        ])
      ) as never,
    });
    const { posted } = attachTestView(provider);
    let id = 0;
    return async (path: string) => {
      id += 1;
      await provider.handleMessage({ type: 'api/request', payload: { id, method: 'GET', path } });
      const reply = (
        posted as Array<{ type: string; payload: { id: number; data?: unknown; error?: string } }>
      ).find((message) => message.type === 'api/response' && message.payload.id === id);
      if (!reply) throw new Error(`No reply to ${path}`);
      if (reply.payload.error) throw new Error(reply.payload.error);
      return reply.payload.data;
    };
  }

  const openedAs = (spelling: string) => (spelling === '/home' ? home : varHome);

  it.each([
    ['/home', 'descendants'],
    ['/var/home', 'descendants'],
    ['/home', 'directory'],
    ['/var/home', 'directory'],
  ] as const)('lists the chats of both paths opened as %s in %s scope', async (opened, scope) => {
    const root = openedAs(opened);
    const get = await open(root, scope);

    expect(await get('/session?limit=30')).toEqual({
      items: [
        expect.objectContaining({ id: 'ses_old', directory: root }),
        expect.objectContaining({ id: 'ses_new', directory: root }),
      ],
      hasMore: false,
    });
  });

  it.each(['/home', '/var/home'])(
    'offers no wider scope for the other path of the folder opened as %s',
    async (opened) => {
      const root = openedAs(opened);
      const get = await open(root, 'directory');
      const query = new URLSearchParams({ directory: root, options: 'true' });

      expect(await get(`/varro/session-history-scope?${query}`)).toEqual({
        nested: false,
        worktree: false,
      });
    }
  );

  it('offers Nested when the only nested chat was saved through the symlink', async () => {
    rows.push({ id: 'ses_sub', directory: join(home, 'sub') });
    const get = await open(varHome, 'directory');
    const query = new URLSearchParams({ directory: varHome, options: 'true' });

    expect(await get(`/varro/session-history-scope?${query}`)).toMatchObject({ nested: true });
  });

  it('restores the prompt of a nested chat saved through the symlink after a failed lookup', async () => {
    lookupFails = true;
    rows.push({ id: 'ses_sub', directory: join(home, 'sub') });
    const get = await open(varHome, 'descendants');

    // An omission here would mark the request as resolved.
    expect(await get('/permission')).toEqual(
      expect.arrayContaining([expect.objectContaining({ sessionID: 'ses_sub' })])
    );
  });
});
