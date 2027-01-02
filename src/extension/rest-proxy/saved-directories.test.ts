import { chmod, mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionHistoryScope } from '../../shared/protocol';
import {
  callbackPart,
  createProxy,
  createSessionStateManager,
  makePayload,
  workspaceContext,
} from '../rest-proxy.test-support';
import { readSymlinkedSessionDirectories } from '../local-session-directories';
import { OpenCodeTransport } from '../open-code-transport';

// Issue #92: `/home` links to `/var/home`, and OpenCode matches directories by exact text.
describe.skipIf(process.platform === 'win32')('sessions saved under a symlinked path', () => {
  let temp: string;
  let home: string;
  let varHome: string;
  let loaded: string[];
  let requests: string[];
  let pendingFailure: Response | undefined;
  let locationsFailure: Response | undefined;
  let shells: string[];
  let lookupFails: boolean;
  let version: string;

  beforeEach(async () => {
    temp = await realpath(await mkdtemp(join(tmpdir(), 'varro-saved-directory-')));
    varHome = join(temp, 'var', 'home', 'app');
    home = join(temp, 'home', 'app');
    await mkdir(varHome, { recursive: true });
    await symlink(join(temp, 'var', 'home'), join(temp, 'home'), 'dir');
    // Never fall back to the user's OpenCode database.
    vi.stubEnv('OPENCODE_DB', join(temp, 'opencode.db'));
    const db = new DatabaseSync(join(temp, 'opencode.db'));
    try {
      db.exec(
        'CREATE TABLE session_v2(id TEXT, directory TEXT, project_id TEXT, parent_id TEXT, metadata TEXT)'
      );
      const insert = db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, NULL, NULL)');
      insert.run('ses_old', home, 'global');
      insert.run('ses_new', varHome, 'global');
      db.exec('CREATE TABLE session AS SELECT * FROM session_v2');
    } finally {
      db.close();
    }
    loaded = [home, varHome];
    requests = [];
    pendingFailure = undefined;
    locationsFailure = undefined;
    shells = [];
    lookupFails = false;
    version = '2.6.7';
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(temp, { recursive: true, force: true });
  });

  const session = (id: string, directory: string, updated: number) => ({
    id,
    title: id,
    projectID: 'global',
    location: { directory },
    time: { created: updated, updated },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  });
  const permission = (id: string, sessionID: string) => ({
    id,
    sessionID,
    action: 'shell',
    resources: ['ls'],
    save: ['ls *'],
  });
  const shell = (id: string) => ({
    id,
    status: 'running',
    command: 'npm run dev',
    cwd: home,
    shell: '/bin/sh',
    metadata: { sessionID: 'ses_old' },
    time: { started: 1 },
  });
  const form = (id: string, sessionID: string) => ({
    id,
    sessionID,
    title: 'Continue?',
    fields: [
      {
        key: 'answer',
        type: 'string',
        title: 'Continue?',
        options: [{ value: 'y', label: 'Yes' }],
      },
    ],
  });

  /** Answers like OpenCode: directories match exactly and pending requests live per location. */
  function respond(url: URL, method: string): Response {
    if (version.startsWith('1.')) return respondV1(url, method);
    const location = url.searchParams.get('location[directory]');
    const old = location === home;
    switch (url.pathname) {
      case '/global/health':
      case '/api/info':
        return Response.json({ healthy: true, version });
      case '/api/location':
        return Response.json({
          directory: varHome,
          project: { id: 'global', directory: '/', vcs: 'none' },
        });
      case '/api/session': {
        const directory = url.searchParams.get('directory');
        // The nested session exists only in the test that loads its folder.
        const nested = loaded.includes(join(home, 'sub'))
          ? [session('ses_sub', join(home, 'sub'), 3)]
          : [];
        const rows = [...nested, session('ses_new', varHome, 1), session('ses_old', home, 2)]
          .filter((row) => directory === null || row.location.directory === directory)
          .slice(0, Number(url.searchParams.get('limit') ?? 100));
        return Response.json({ data: rows });
      }
      case '/api/debug/location':
        if (locationsFailure) return locationsFailure;
        return Response.json(loaded.map((directory) => ({ directory })));
      case '/api/permission/request':
        if (old && pendingFailure) return pendingFailure;
        return Response.json({
          location: { directory: location },
          data: [
            location === join(home, 'sub')
              ? permission('per_sub', 'ses_sub')
              : old
                ? permission('per_old', 'ses_old')
                : permission('per_new', 'ses_new'),
          ],
        });
      case '/api/form':
        return Response.json({
          location: { directory: location },
          data: old ? [form('frm_old', 'ses_old')] : [],
        });
      case '/api/session/active':
        return Response.json({ data: {} });
      case '/api/experimental/job':
        return Response.json({ data: [] });
      case '/api/shell':
        return Response.json({ data: old ? shells.map(shell) : [] });
      case '/api/shell/sh_old':
        if (!old) return Response.json({ message: 'Shell not found' }, { status: 404 });
        if (method === 'DELETE') {
          shells = [];
          return new Response(null, { status: 204 });
        }
        return Response.json({ data: shell('sh_old') });
      case '/api/config':
        return Response.json([]);
      case '/api/session/ses_old':
        return Response.json({ data: session('ses_old', home, 2) });
      case '/api/session/ses_old/permission/per_old/reply':
        if (method === 'POST') return new Response(null, { status: 204 });
    }
    return Response.json({ message: `Unexpected ${method} ${url.pathname}` }, { status: 500 });
  }

  /** V1 resolves symlinks before filtering, so `directory` only ever matches real paths. */
  function respondV1(url: URL, method: string): Response {
    const row = (id: string, directory: string, updated: number) => ({
      id,
      title: id,
      directory,
      time: { created: updated, updated },
    });
    // The first two share a time that falls on a page boundary.
    const rows = [
      row('ses_other', '/elsewhere', 2),
      row('ses_old', home, 2),
      row('ses_new', varHome, 1),
    ];
    switch (url.pathname) {
      case '/global/health':
        return Response.json({ healthy: true, version });
      case '/session':
        return Response.json(rows.filter((item) => item.directory === varHome));
      case '/experimental/session': {
        if (url.searchParams.has('directory')) break;
        const cursor = url.searchParams.get('cursor');
        const page = cursor
          ? rows.filter((item) => item.time.updated < Number(cursor))
          : rows.slice(0, 1);
        return Response.json(page, { headers: cursor ? {} : { 'x-next-cursor': '2' } });
      }
    }
    return Response.json({ message: `Unexpected ${method} ${url.pathname}` }, { status: 500 });
  }

  /** A fresh extension host: no cached rows, permission IDs or observed directories. */
  async function reload(root: string, scope: SessionHistoryScope = 'directory') {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const directory =
          url.searchParams.get('location[directory]') ?? url.searchParams.get('directory');
        requests.push(`${url.pathname} ${directory?.replace(temp, '') ?? '*'}`);
        return respond(url, init?.method ?? 'GET');
      })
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
    requests = [];
    const sessionState = createSessionStateManager();
    const { proxy, callbacks } = createProxy({
      server: {
        apiVersion: transport.version,
        isAttachOnly: false,
        sessionListRevision: undefined,
        getWorkspaceCwd: () => root,
        editorDirectory: (directory: string) => transport.editorDirectory(directory),
        workspaceDirectory: (directory: string) => transport.workspaceDirectory(directory),
        savedDirectories: (directory: string) => transport.savedDirectories(directory),
        learnLoadedDirectories: (signal) => transport.learnLoadedDirectories(signal),
        request: transport.request.bind(transport),
      },
      sessionState,
      getSessionHistoryScope: () => scope,
      contextProvider: callbackPart('contextProvider', {
        context: workspaceContext({
          workspacePath: root,
          workspaceFolders: [{ name: 'app', path: root }],
        }),
        getOpenWorkspaceRoot: (path: string) => (path === root ? root : null),
      }),
    });
    const get = async (path: string) => {
      await proxy.handleRequest(makePayload(1, 'GET', path));
      const response = vi.mocked(callbacks.postApiResponse).mock.lastCall![1];
      if ('error' in response && response.error) throw new Error(response.error);
      return response.data;
    };
    return { transport, get };
  }

  const roots = () =>
    [
      ['/home', home],
      ['/var/home', varHome],
    ] as const;

  it.each(['/home', '/var/home'])(
    'lists both sessions in a folder opened as %s',
    async (opened) => {
      const root = new Map<string, string>(roots()).get(opened)!;
      const { get } = await reload(root);

      // The limit applies after merging, so the newest session wins whichever path it has.
      expect(await get('/session?limit=1')).toEqual({
        items: [expect.objectContaining({ id: 'ses_old', directory: root })],
        hasMore: true,
      });
      expect(await get('/session?limit=30')).toEqual({
        items: [
          expect.objectContaining({ id: 'ses_old', directory: root }),
          expect.objectContaining({ id: 'ses_new', directory: root }),
        ],
        hasMore: false,
      });
    }
  );

  it.each(['/home', '/var/home'])('lists both sessions in Nested opened as %s', async (opened) => {
    const root = new Map<string, string>(roots()).get(opened)!;
    const { get } = await reload(root, 'descendants');

    expect(await get('/session?limit=30')).toMatchObject({
      items: [
        { id: 'ses_old', directory: root },
        { id: 'ses_new', directory: root },
      ],
    });
  });

  it.each(['/home', '/var/home'])(
    'restores prompts of both sessions after a reload opened as %s',
    async (opened) => {
      const root = new Map<string, string>(roots()).get(opened)!;
      const { get } = await reload(root);

      // No session list has loaded yet, so the snapshot has to find the saved path itself.
      expect(await get('/permission')).toMatchObject([
        { id: 'per_new', sessionID: 'ses_new' },
        { id: 'per_old', sessionID: 'ses_old' },
      ]);
      expect(await get('/question')).toMatchObject([{ id: 'frm_old', sessionID: 'ses_old' }]);
      expect(requests).toEqual(
        expect.arrayContaining([
          '/api/permission/request /home/app',
          '/api/permission/request /var/home/app',
          '/api/form /home/app',
          '/api/form /var/home/app',
        ])
      );
    }
  );

  it('answers a prompt from the saved path before any snapshot has loaded', async () => {
    const { transport } = await reload(varHome);

    await transport.request(
      'POST',
      '/permission/per_old/reply',
      { reply: 'once' },
      { directory: varHome }
    );

    expect(requests).toContain('/api/session/ses_old/permission/per_old/reply *');
  });

  it('rejects the snapshot when the saved path fails instead of dropping its prompts', async () => {
    pendingFailure = Response.json({ message: 'Database is busy' }, { status: 500 });
    const { get } = await reload(varHome);

    await expect(get('/permission')).rejects.toThrow('Database is busy');
  });

  it('restores and answers prompts when the database lookup fails', async () => {
    lookupFails = true;
    const { transport, get } = await reload(varHome);

    expect(await get('/permission')).toMatchObject([{ id: 'per_new' }, { id: 'per_old' }]);
    expect(await get('/question')).toMatchObject([{ id: 'frm_old' }]);
    // The snapshot also taught this host that the folder belongs to the workspace.
    expect(await transport.request('GET', '/session/ses_old')).toMatchObject({
      directory: varHome,
    });
    const fresh = await reload(varHome);
    await fresh.transport.request(
      'POST',
      '/permission/per_old/reply',
      { reply: 'once' },
      { directory: varHome }
    );
    expect(requests).toContain('/api/session/ses_old/permission/per_old/reply *');
  });

  it('includes a prompt from a saved subfolder in the first Nested snapshot', async () => {
    lookupFails = true;
    loaded = [varHome, join(home, 'sub')];
    await mkdir(join(varHome, 'sub'));
    const { get } = await reload(varHome, 'descendants');

    // An omission here would already mark the request as resolved.
    expect(await get('/permission')).toMatchObject([{ id: 'per_new' }, { id: 'per_sub' }]);
  });

  it('keeps the prompts of a saved path that can no longer be resolved', async () => {
    await rm(join(temp, 'home'));
    await mkdir(join(temp, 'links'));
    await symlink(join(temp, 'var', 'home'), join(temp, 'links', 'home'), 'dir');
    home = join(temp, 'links', 'home', 'app');
    loaded = [home, varHome];
    const { get } = await reload(varHome);
    expect(await get('/permission')).toHaveLength(2);

    await chmod(join(temp, 'links'), 0o000);
    try {
      expect(await get('/permission')).toMatchObject([{ id: 'per_new' }, { id: 'per_old' }]);
    } finally {
      await chmod(join(temp, 'links'), 0o700);
    }
  });

  it.each(['/home', '/var/home'])('lists both V1 sessions opened as %s', async (opened) => {
    version = '1.19.6';
    const root = new Map<string, string>(roots()).get(opened)!;
    const { transport } = await reload(root);

    expect(
      await transport.request('GET', '/session?limit=30', undefined, { directory: root })
    ).toMatchObject([
      { id: 'ses_old', directory: root },
      { id: 'ses_new', directory: root },
    ]);
  });

  it.each([
    ['fails', () => Response.json({ message: 'Unavailable' }, { status: 500 }), 'Unavailable'],
    ['is malformed', () => Response.json([{}]), 'invalid loaded location list'],
  ])('rejects the snapshot when the loaded location list %s', async (_case, reply, message) => {
    locationsFailure = reply();
    const { get } = await reload(varHome);

    await expect(get('/permission')).rejects.toThrow(message);
    expect(requests).not.toContain('/api/permission/request /home/app');
  });

  it('shows and stops a background shell of a saved-path session', async () => {
    shells = ['sh_old'];
    const { transport } = await reload(varHome);
    const options = { directory: varHome };

    expect(
      await transport.request('GET', '/session/ses_old/background-process', undefined, options)
    ).toMatchObject([{ id: 'sh_old', status: 'running' }]);
    const fresh = await reload(varHome);
    await fresh.transport.request(
      'DELETE',
      '/session/ses_old/background-process/sh_old',
      undefined,
      options
    );
    expect(shells).toEqual([]);
  });

  it('keeps shell status of other folders independent of a saved-path shell', async () => {
    shells = ['sh_old'];
    const { transport } = await reload(varHome);
    const list = (directory: string) =>
      transport.request('GET', '/session/ses_old/background-process', undefined, { directory });
    expect(await list(varHome)).toHaveLength(1);

    locationsFailure = Response.json({ message: 'Unavailable' }, { status: 500 });
    expect(await list(join(temp, 'unrelated'))).toEqual([]);
  });

  it('reads configuration from the location that owns the session', async () => {
    const { transport } = await reload(varHome);

    await transport.request('GET', '/config', undefined, {
      directory: varHome,
      sessionLocation: 'ses_old',
    });
    expect(requests).toContain('/api/config /home/app');
    expect(requests).not.toContain('/api/config /var/home/app');
  });

  it('does not start OpenCode services for a saved path that is not loaded', async () => {
    loaded = [varHome];
    const { get } = await reload(varHome);

    expect(await get('/permission')).toMatchObject([{ id: 'per_new' }]);
    expect(requests).not.toContain('/api/permission/request /home/app');
  });

  it('reports loaded locations by saved path so cleanup can check each one for shells', async () => {
    const { transport } = await reload(varHome);
    await transport.savedDirectories(varHome);

    expect(await transport.request('GET', '/api/debug/location')).toEqual([
      { directory: home },
      { directory: varHome },
    ]);
    requests = [];
    await transport.request(
      'GET',
      `/session/status?directory=${encodeURIComponent(home)}`,
      undefined,
      { unscoped: true, exactDirectory: true }
    );
    expect(requests).toContain('/api/shell /home/app');
  });

  it('includes saved-path sessions in the full list that recycle bin actions read', async () => {
    const { transport } = await reload(varHome);

    expect(
      await transport.request('GET', '/session?limit=1000000', undefined, { directory: varHome })
    ).toMatchObject([
      { id: 'ses_old', directory: varHome },
      { id: 'ses_new', directory: varHome },
    ]);
  });
});
