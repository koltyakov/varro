/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion -- These proxy tests deliberately exercise malformed HTTP payloads and partial VS Code and service boundaries. */
import {
  deferred,
  settle,
  withSignal,
  workspaceContext,
  createCallbacks,
  serverWith,
  callbackPart,
  openSiblingRoots,
  siblingRootsContextProvider,
  createProxy,
  expectApiResponse,
  expectLastApiResponse,
  makePayload,
  mocks,
  transferredToOutside,
} from '../rest-proxy.test-support';
import { describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve as resolvePath } from 'node:path';

import type { RestProxyCallbacks } from './types';
import { OpenCodeV2Adapter } from '../opencode/v2/adapter';
import { OpenCodeV2SessionState } from '../opencode/v2/session-state';
import type { Session } from '../../shared/opencode-types';
import { asRecord } from '../../shared/type-utils';
describe('cross-project session references', () => {
  it.each([1, 2] as const)(
    'reads only metadata on API V%s without granting workspace access',
    async (apiVersion) => {
      const source = {
        id: 'ses_other',
        title: 'Other project',
        directory: '/other',
        permission: ['secret'],
        metadata: { secret: true },
      };
      const server = {
        ...createCallbacks().server,
        apiVersion,
        request: vi.fn(async () => source),
      };
      const { proxy, callbacks } = createProxy({ server });
      await proxy.handleRequest(makePayload(1, 'GET', '/varro/session/ses_other/reference'));
      expectApiResponse(callbacks, {
        id: 1,
        data: { id: source.id, title: source.title, directory: source.directory, external: true },
      });
      expect(server.request).toHaveBeenCalledExactlyOnceWith(
        'GET',
        '/session/ses_other',
        undefined,
        {
          directory: '/repo',
          signal: expect.any(AbortSignal),
        }
      );
      expect(proxy.isSessionCatalogInventoryAuthorized(source.id, source.directory)).toBe(false);
      expect(callbacks.sessionState.handleServerEvent).not.toHaveBeenCalled();
    }
  );

  it('keeps references to an open workspace folder local', async () => {
    const { proxy, callbacks } = createProxy();
    vi.mocked(callbacks.server.request).mockResolvedValue({
      id: 'ses_here',
      title: 'Here',
      directory: '/repo',
    });
    await proxy.handleRequest(makePayload(1, 'GET', '/varro/session/ses_here/reference'));
    expectApiResponse(callbacks, {
      id: 1,
      data: { id: 'ses_here', title: 'Here', directory: '/repo', external: false },
    });
  });

  it('rechecks the current server directory on explicit open instead of trusting a client path', async () => {
    const openReferencedSession = vi.fn(async () => {});
    const { proxy, callbacks } = createProxy({ openReferencedSession });
    vi.mocked(callbacks.server.request).mockResolvedValue({
      id: 'ses_other',
      title: 'Moved',
      directory: '/new-location',
    });
    await proxy.handleRequest(
      makePayload(1, 'POST', '/varro/session/ses_other/reference', { directory: '/stale' })
    );
    expect(openReferencedSession).toHaveBeenCalledExactlyOnceWith({
      id: 'ses_other',
      title: 'Moved',
      directory: '/new-location',
      external: true,
    });
  });

  it.each([
    { id: 'ses_wrong', title: 'Wrong', directory: '/other' },
    { id: 'ses_other', title: null, directory: '/other' },
    { id: 'ses_other', title: 'Other', directory: '' },
  ])('does not link malformed metadata %j', async (value) => {
    const { proxy, callbacks } = createProxy();
    vi.mocked(callbacks.server.request).mockResolvedValue(value);
    await proxy.handleRequest(makePayload(1, 'GET', '/varro/session/ses_other/reference'));
    expectApiResponse(callbacks, { id: 1, error: '404 Session not found' });
  });

  it('keeps hidden sessions unavailable', async () => {
    const { proxy, callbacks } = createProxy();
    vi.mocked(callbacks.sessionTrash.isHidden).mockReturnValue(true);
    await proxy.handleRequest(makePayload(1, 'GET', '/varro/session/ses_hidden/reference'));
    expect(callbacks.server.request).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 1, error: '404 Session not found' });
  });
});
describe('transferred session authorization', () => {
  type WorktreeAuthorizationState = {
    canonical: Session;
    projectID: string;
    projects: unknown;
    worktrees: unknown;
    roots: string[];
    known: boolean;
  };

  function createWorktreeProxy(apiVersion: 1 | 2 = 2) {
    const moved: Session = {
      id: 'moved',
      projectID: 'project-1',
      directory: '/worktrees/feature',
      title: 'Moved conversation',
      version: '2',
      time: { created: 1, updated: 2 },
      transfer: { originDirectory: '/repo', available: false },
    };
    const state: WorktreeAuthorizationState = {
      canonical: { ...moved },
      projectID: 'project-1',
      projects: [{ id: 'project-1', vcs: 'git' }],
      worktrees:
        apiVersion === 1 ? [moved.directory] : [{ directory: moved.directory, strategy: 'git' }],
      roots: ['/repo'],
      known: true,
    };
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(
      async (method, path, body) => {
        const url = new URL(path, 'http://localhost');
        if (url.pathname === '/project/current')
          return { id: state.projectID, worktree: '/repo', vcs: 'git' };
        if (url.pathname === '/project') return state.projects;
        if (url.pathname === '/experimental/worktree/refresh' && method === 'POST') return true;
        if (url.pathname === '/experimental/worktree')
          return method === 'DELETE' ? true : state.worktrees;
        if (url.pathname === '/session/moved') return { ...state.canonical, ...asRecord(body) };
        if (url.pathname === '/session/moved/prompt_async' && method === 'POST') return true;
        if (url.pathname === '/session') return [];
        throw new Error(`Unexpected request: ${method} ${path}`);
      }
    );
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion, request: serverRequest }),
      getSessionHistoryScope: () => 'directory',
      getTransferredSessions: (): Session[] =>
        state.known
          ? [
              {
                ...moved,
                transfer: {
                  originDirectory: '/repo',
                  available: proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory),
                },
              },
            ]
          : [],
    });
    vi.mocked(callbacks.contextProvider.getOpenWorkspaceRoot).mockImplementation((path) =>
      state.roots.includes(path) ? path : null
    );
    return { proxy, callbacks, serverRequest, state, moved };
  }

  it.each([1, 2] as const)(
    'sends to a moved non-Git folder on v%s without opening or listing that folder',
    async (apiVersion) => {
      const { proxy, callbacks, serverRequest, state, moved } = createWorktreeProxy(apiVersion);
      moved.directory = '/outside';
      state.canonical = { ...moved };
      state.worktrees = [];
      await proxy.handleRequest(
        makePayload(9044, 'POST', '/session/moved/prompt_async?directory=%2Foutside', {
          parts: [],
        })
      );
      expectApiResponse(callbacks, { id: 9044, data: true });
      expect(serverRequest).toHaveBeenCalledWith(
        'POST',
        expect.stringContaining('/session/moved/prompt_async'),
        expect.objectContaining({ parts: [] }),
        expect.objectContaining({ directory: '/outside' })
      );
      expect(serverRequest.mock.calls.some(([, path]) => path.startsWith('/session?'))).toBe(false);
      expect(proxy.isSessionCatalogEventAuthorized('foreign', '/outside')).toBe(false);
    }
  );

  it.each([1, 2] as const)(
    'follows only the known session into a saved Git worktree on v%s without widening history',
    async (apiVersion) => {
      const { proxy, callbacks, serverRequest, moved } = createWorktreeProxy(apiVersion);
      await expect(proxy.authorizeSessionDirectory(moved.id, moved.directory)).resolves.toBe(true);
      expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(true);
      expect(proxy.isSessionCatalogEventAuthorized('foreign', moved.directory)).toBe(false);
      expect(proxy.isSessionCatalogEventAuthorized(moved.id, '/worktrees/other')).toBe(false);
      expect(
        serverRequest.mock.calls.every(
          ([method, , , options]) => method === 'GET' && options?.directory === '/repo'
        )
      ).toBe(true);

      // An ordinary directory-only catalog refresh must not drop this session's verified grant.
      await proxy.handleRequest(makePayload(9030, 'GET', '/session?limit=20&directory=%2Frepo'));
      expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(true);
      await proxy.handleRequest(
        makePayload(9031, 'POST', '/varro/session/moved/activate', {
          directory: moved.directory,
        })
      );
      expect(callbacks.activateSession).toHaveBeenCalledWith(
        moved.id,
        moved.directory,
        '/repo',
        expect.any(AbortSignal)
      );
      await proxy.handleRequest(
        makePayload(9032, 'POST', '/session/moved/prompt_async?directory=%2Fworktrees%2Ffeature', {
          parts: [],
        })
      );
      expectApiResponse(callbacks, { id: 9032, data: true });
      expect(serverRequest).toHaveBeenCalledWith(
        'POST',
        expect.stringContaining('/session/moved/prompt_async'),
        expect.anything(),
        expect.objectContaining({ directory: moved.directory })
      );
      expect(callbacks.updatePermissionMode).not.toHaveBeenCalled();
    }
  );

  it('authorizes a retained link through the actual v2 adapter response shapes and admits a prompt', async () => {
    const { proxy, callbacks, serverRequest, state, moved } = createWorktreeProxy();
    const parent = resolvePath('artifacts/ai-test-data');
    await mkdir(parent, { recursive: true });
    const directory = await mkdtemp(join(parent, 'worktree-wire-'));
    const nativeSession = {
      id: moved.id,
      projectID: moved.projectID,
      title: moved.title,
      time: moved.time,
      location: { directory: moved.directory },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    const wire = vi.fn<ConstructorParameters<typeof OpenCodeV2Adapter>[0]>(async (method, path) => {
      const url = new URL(path, 'http://localhost');
      if (url.pathname === '/api/location') {
        expect(url.searchParams.get('location[directory]')).toBe('/repo');
        return {
          directory: '/repo',
          project: { id: moved.projectID, directory: '/repo', canonical: '/repo' },
        };
      }
      if (url.pathname === '/api/project') return state.projects;
      if (url.pathname === '/api/worktree') {
        expect(url.searchParams.get('projectID')).toBe(moved.projectID);
        expect(url.searchParams.has('location[directory]')).toBe(false);
        return state.worktrees;
      }
      if (url.pathname === '/api/session/moved') return { data: nativeSession };
      if (method === 'PUT' && url.pathname.endsWith('/instructions/entries/varro.system')) return;
      if (method === 'POST' && url.pathname === '/api/session/moved/prompt')
        return { id: 'msg_fixture' };
      throw new Error(`Unexpected native request: ${method} ${path}`);
    });
    const adapter = new OpenCodeV2Adapter(wire, new OpenCodeV2SessionState(directory));
    serverRequest.mockImplementation((method, path, body, options) =>
      adapter.request(method, path, body, options)
    );
    try {
      await proxy.handleRequest(
        makePayload(9037, 'GET', '/session/moved?directory=%2Fworktrees%2Ffeature')
      );
      expectApiResponse(callbacks, {
        id: 9037,
        data: expect.objectContaining({
          directory: moved.directory,
          transfer: expect.objectContaining({ available: true }),
        }),
      });
      await proxy.handleRequest(
        makePayload(9038, 'POST', '/session/moved/prompt_async?directory=%2Fworktrees%2Ffeature', {
          parts: [{ type: 'text', text: 'Continue from here' }],
        })
      );
      expectApiResponse(callbacks, { id: 9038, data: { id: 'msg_fixture' } });
      expect(wire).toHaveBeenCalledWith(
        'POST',
        '/api/session/moved/prompt',
        expect.objectContaining({ text: 'Continue from here' }),
        expect.anything()
      );
    } finally {
      proxy.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('lets a subagent inherit only its verified conversation grant in the same directory', async () => {
    const { proxy, callbacks, state, moved } = createWorktreeProxy();
    // `unplaced` has a known parent but no recorded location of its own.
    const directories = new Map<string, string | undefined>([
      ['child', moved.directory],
      ['grandchild', moved.directory],
      ['stray', '/worktrees/other'],
      ['unplaced', undefined],
    ]);
    vi.mocked(callbacks.sessionState.sessionLineageFor).mockImplementation((sessionID) =>
      sessionID === 'grandchild'
        ? ['grandchild', 'child', moved.id]
        : directories.has(sessionID)
          ? [sessionID, moved.id]
          : [sessionID]
    );
    vi.mocked(callbacks.sessionState.getSessionWorkspaceMatch).mockImplementation(
      (sessionID, workspacePath) => {
        if (!directories.has(sessionID)) return true;
        const directory = directories.get(sessionID);
        return directory === undefined ? undefined : directory === workspacePath;
      }
    );
    expect(proxy.isSessionCatalogEventAuthorized('child', moved.directory)).toBe(false);

    await proxy.authorizeSessionDirectory(moved.id, moved.directory);
    expect(proxy.isSessionCatalogInventoryAuthorized('child', moved.directory)).toBe(true);
    expect(proxy.isSessionCatalogInventoryAuthorized('grandchild', moved.directory)).toBe(true);
    expect(proxy.getAuthorizedSessionOwningRoot('child')).toBe('/repo');
    expect(proxy.isSessionCatalogInventoryAuthorized('stray', '/worktrees/other')).toBe(false);
    expect(proxy.isSessionCatalogInventoryAuthorized('child', '/worktrees/other')).toBe(false);
    expect(proxy.isSessionCatalogInventoryAuthorized('unplaced')).toBe(false);

    // Closing the conversation's origin folder revokes its subagents' inherited grant.
    callbacks.contextProvider.context.workspaceFolders = [
      { name: 'repo', path: '/repo' },
      { name: 'other', path: '/other' },
    ];
    state.roots = ['/other'];
    expect(proxy.isSessionCatalogInventoryAuthorized('child', moved.directory)).toBe(false);
    state.roots = ['/repo'];
    expect(proxy.isSessionCatalogInventoryAuthorized('child', moved.directory)).toBe(true);

    // Revoking the conversation revokes its subagents with it.
    proxy.invalidateSessionCatalog();
    expect(proxy.isSessionCatalogInventoryAuthorized('child', moved.directory)).toBe(false);
  });

  it.each([
    'unrelated project',
    'not Git',
    'missing inventory',
    'path prefix',
    'custom strategy',
    'malformed inventory',
    'global project',
  ])('allows a known moved session despite %s', async (condition) => {
    const { proxy, state, moved } = createWorktreeProxy();
    if (condition === 'unrelated project') state.projectID = 'project-2';
    if (condition === 'not Git') state.projects = [{ id: 'project-1' }];
    if (condition === 'missing inventory') state.worktrees = [];
    if (condition === 'path prefix') state.worktrees = [{ directory: `${moved.directory}-other` }];
    if (condition === 'custom strategy')
      state.worktrees = [{ directory: moved.directory, strategy: 'copy' }];
    if (condition === 'malformed inventory') state.worktrees = [{ directory: 42 }];
    if (condition === 'global project') {
      moved.projectID = 'global';
      state.canonical.projectID = 'global';
    }
    await expect(proxy.authorizeSessionDirectory(moved.id, moved.directory)).resolves.toBe(true);
    expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(true);
    expect(proxy.isSessionCatalogEventAuthorized('foreign', moved.directory)).toBe(false);
  });

  it.each(['wrong session', 'stale destination', 'canonical project mismatch', 'unknown transfer'])(
    'keeps %s unapproved',
    async (failure) => {
      const { proxy, callbacks, serverRequest, state, moved } = createWorktreeProxy();
      if (failure === 'wrong session') state.canonical.id = 'foreign';
      if (failure === 'stale destination') state.canonical.directory = '/outside';
      if (failure === 'canonical project mismatch') state.canonical.projectID = 'project-2';
      if (failure === 'unknown transfer') state.known = false;
      await expect(proxy.authorizeSessionDirectory(moved.id, moved.directory)).resolves.toBe(false);
      expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(false);
      if (state.known) {
        await proxy.handleRequest(
          makePayload(
            9033,
            'POST',
            '/session/moved/prompt_async?directory=%2Fworktrees%2Ffeature',
            {
              parts: [],
            }
          )
        );
        expectApiResponse(callbacks, {
          id: 9033,
          error:
            'Could not verify the current location of this conversation. Refresh and try again.',
        });
      }
      expect(serverRequest.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    }
  );

  it('rechecks a saved link after invalidation and admits a rename in its verified worktree', async () => {
    const { proxy, callbacks, serverRequest, moved } = createWorktreeProxy();
    await proxy.authorizeSessionDirectory(moved.id, moved.directory);
    proxy.invalidateSessionCatalog();
    expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(false);
    await proxy.handleRequest(
      makePayload(9034, 'PATCH', '/session/moved?directory=%2Fworktrees%2Ffeature', {
        title: 'Renamed',
      })
    );
    expect(serverRequest).toHaveBeenCalledWith(
      'PATCH',
      expect.stringContaining('/session/moved'),
      { title: 'Renamed' },
      expect.objectContaining({ directory: moved.directory })
    );
    expectApiResponse(callbacks, {
      id: 9034,
      data: expect.objectContaining({
        title: 'Renamed',
        transfer: expect.objectContaining({ available: true }),
      }),
    });
  });

  it('reports the project folder of a worktree chat when the project list cannot be read', async () => {
    const { proxy, callbacks, serverRequest, moved } = createWorktreeProxy();
    const answer = serverRequest.getMockImplementation()!;
    serverRequest.mockImplementation(async (method, path, body, options) => {
      if (path === '/project/current') return { id: 'project-1', worktree: '/repo' };
      if (path === '/project') throw new Error('OpenCode request timed out');
      return answer(method, path, body, options);
    });
    await proxy.handleRequest(
      makePayload(9042, 'GET', '/varro/session/moved/location?directory=%2Fworktrees%2Ffeature')
    );
    expectApiResponse(callbacks, {
      id: 9042,
      data: { directory: moved.directory, isGitWorktree: true, projectDirectory: '/repo' },
    });
  });

  it.each([false, true])(
    'reports session worktree metadata with a registered Git strategy=%s',
    async (registered) => {
      const { proxy, callbacks, state, moved } = createWorktreeProxy();
      state.worktrees = [{ directory: moved.directory, strategy: registered ? 'git' : 'copy' }];
      await proxy.handleRequest(
        makePayload(9040, 'GET', '/varro/session/moved/location?directory=%2Fworktrees%2Ffeature')
      );
      expectApiResponse(callbacks, {
        id: 9040,
        data: registered
          ? { directory: moved.directory, isGitWorktree: true, projectDirectory: '/repo' }
          : { directory: moved.directory, isGitWorktree: false },
      });
    }
  );

  it('deletes a verified Git worktree through OpenCode without forcing', async () => {
    const { proxy, callbacks, serverRequest, moved } = createWorktreeProxy();
    await proxy.handleRequest(
      makePayload(9045, 'DELETE', '/varro/session/moved/worktree?directory=%2Fworktrees%2Ffeature')
    );
    expectApiResponse(callbacks, { id: 9045, data: true });
    expect(serverRequest).toHaveBeenCalledWith(
      'DELETE',
      '/experimental/worktree?projectID=project-1',
      { directory: moved.directory },
      { directory: '/repo', signal: expect.any(AbortSignal) }
    );
    const removal = serverRequest.mock.calls.findIndex(([method]) => method === 'DELETE');
    expect(callbacks.closeWorktreeFiles).toHaveBeenCalledExactlyOnceWith(moved.directory);
    expect(vi.mocked(callbacks.closeWorktreeFiles).mock.invocationCallOrder[0]).toBeLessThan(
      serverRequest.mock.invocationCallOrder[removal]!
    );
  });

  it('refuses to delete worktrees on v1, which force-removes them and deletes their branch', async () => {
    const { proxy, callbacks, serverRequest } = createWorktreeProxy(1);
    await proxy.handleRequest(
      makePayload(9048, 'DELETE', '/varro/session/moved/worktree?directory=%2Fworktrees%2Ffeature')
    );
    expectApiResponse(callbacks, { id: 9048, error: 'Removing worktrees requires OpenCode V2' });
    expect(
      serverRequest.mock.calls.filter(([, path]) => path.startsWith('/experimental/worktree'))
    ).toHaveLength(0);
  });

  it('refuses to delete a worktree that is open in VS Code', async () => {
    const { proxy, callbacks, serverRequest, state, moved } = createWorktreeProxy();
    callbacks.contextProvider.context.workspaceFolders = [
      { name: 'repo', path: '/repo' },
      { name: 'feature', path: moved.directory },
    ];
    state.roots = ['/repo', moved.directory];
    await proxy.handleRequest(
      makePayload(9049, 'DELETE', '/varro/session/moved/worktree?directory=%2Fworktrees%2Ffeature')
    );
    expectApiResponse(callbacks, {
      id: 9049,
      error: 'This worktree is open in VS Code. Close it before removing it.',
    });
    expect(serverRequest.mock.calls.filter(([method]) => method !== 'GET')).toHaveLength(0);
  });

  it('refreshes saved worktrees before verifying a removal', async () => {
    const { proxy, callbacks, serverRequest, state } = createWorktreeProxy();
    const original = serverRequest.getMockImplementation()!;
    let refreshed = false;
    serverRequest.mockImplementation((method, path, body, options) => {
      const url = new URL(path, 'http://localhost');
      if (method === 'POST' && url.pathname === '/experimental/worktree/refresh') {
        refreshed = true;
        state.worktrees = [];
        return Promise.resolve(true);
      }
      if (method === 'GET' && url.pathname === '/experimental/worktree') {
        expect(refreshed).toBe(true);
        return Promise.resolve(state.worktrees);
      }
      return original(method, path, body, options);
    });
    await proxy.handleRequest(
      makePayload(9047, 'DELETE', '/varro/session/moved/worktree?directory=%2Fworktrees%2Ffeature')
    );
    expectApiResponse(callbacks, {
      id: 9047,
      error: 'The worktree could not be verified. Refresh before removing it.',
    });
    expect(serverRequest.mock.calls.filter(([method]) => method === 'DELETE')).toHaveLength(0);
  });

  it('refuses to delete a directory that is not a verified Git worktree', async () => {
    const { proxy, callbacks, serverRequest, state } = createWorktreeProxy();
    state.worktrees = [{ directory: '/worktrees/feature', strategy: 'copy' }];
    await proxy.handleRequest(
      makePayload(9046, 'DELETE', '/varro/session/moved/worktree?directory=%2Fworktrees%2Ffeature')
    );
    expectApiResponse(callbacks, {
      id: 9046,
      error: 'The worktree could not be verified. Refresh before removing it.',
    });
    expect(serverRequest.mock.calls.filter(([method]) => method === 'DELETE')).toHaveLength(0);
  });

  it('opens a terminal in a verified Git worktree', async () => {
    const { proxy, callbacks } = createWorktreeProxy();
    mocks.vscode.window.createTerminal.mockClear();
    await proxy.handleRequest(
      makePayload(9050, 'POST', '/varro/session/moved/terminal?directory=%2Fworktrees%2Ffeature')
    );
    expectApiResponse(callbacks, { id: 9050, data: true });
    expect(mocks.vscode.window.createTerminal).toHaveBeenCalledWith({
      name: 'feature',
      cwd: '/worktrees/feature',
    });
    expect(mocks.vscode.window.createTerminal.mock.results[0]?.value.show).toHaveBeenCalledWith(
      false
    );
  });

  it('opens a terminal in a verified session folder outside Git worktrees', async () => {
    const { proxy, callbacks, state, moved } = createWorktreeProxy();
    moved.directory = '/outside';
    state.canonical = { ...moved };
    state.worktrees = [];
    mocks.vscode.window.createTerminal.mockClear();
    await proxy.handleRequest(
      makePayload(9051, 'POST', '/varro/session/moved/terminal?directory=%2Foutside')
    );
    expectApiResponse(callbacks, { id: 9051, data: true });
    expect(mocks.vscode.window.createTerminal).toHaveBeenCalledWith({
      name: 'outside',
      cwd: '/outside',
    });
  });

  it('refuses to open a terminal without a verified session directory', async () => {
    const { proxy, callbacks } = createWorktreeProxy();
    mocks.vscode.window.createTerminal.mockClear();
    await proxy.handleRequest(makePayload(9052, 'POST', '/varro/session/moved/terminal'));
    expectApiResponse(callbacks, { id: 9052, error: 'Session folder is unavailable' });
    expect(mocks.vscode.window.createTerminal).not.toHaveBeenCalled();
  });

  it('shows files only for the verified folder of a known session', async () => {
    const { proxy, callbacks } = createWorktreeProxy();
    await proxy.handleRequest(
      makePayload(9053, 'POST', '/varro/session/moved/files?directory=%2Fworktrees%2Ffeature')
    );
    expectApiResponse(callbacks, { id: 9053, data: true });
    expect(callbacks.showWorktreeFiles).toHaveBeenCalledExactlyOnceWith('/worktrees/feature');

    vi.mocked(callbacks.showWorktreeFiles).mockClear();
    await proxy.handleRequest(makePayload(9054, 'POST', '/varro/session/moved/files'));
    expectApiResponse(callbacks, { id: 9054, error: 'Session folder is unavailable' });
    await proxy.handleRequest(
      makePayload(9055, 'POST', '/varro/session/moved/files?directory=%2Funrelated')
    );
    expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
      id: 9055,
      error: expect.any(String),
    });
    expect(callbacks.showWorktreeFiles).not.toHaveBeenCalled();
  });

  it('reports why worktree files could not be shown', async () => {
    const { proxy, callbacks } = createWorktreeProxy();
    vi.mocked(callbacks.showWorktreeFiles).mockRejectedValue(
      new Error('The worktree folder no longer exists')
    );
    await proxy.handleRequest(
      makePayload(9056, 'POST', '/varro/session/moved/files?directory=%2Fworktrees%2Ffeature')
    );
    expectApiResponse(callbacks, { id: 9056, error: 'The worktree folder no longer exists' });
  });

  it('shows changes only for the verified folder of a known session', async () => {
    const { proxy, callbacks } = createWorktreeProxy();
    await proxy.handleRequest(
      makePayload(9057, 'POST', '/varro/session/moved/changes?directory=%2Fworktrees%2Ffeature')
    );
    expectApiResponse(callbacks, { id: 9057, data: true });
    expect(callbacks.showWorktreeChanges).toHaveBeenCalledExactlyOnceWith('/worktrees/feature');

    await proxy.handleRequest(makePayload(9058, 'POST', '/varro/session/moved/changes'));
    expectApiResponse(callbacks, { id: 9058, error: 'Session folder is unavailable' });
    expect(callbacks.showWorktreeChanges).toHaveBeenCalledTimes(1);
  });

  it('does not read metadata for an unrelated transfer directory', async () => {
    const { proxy, callbacks, serverRequest } = createWorktreeProxy();
    await proxy.handleRequest(
      makePayload(9041, 'GET', '/varro/session/moved/location?directory=%2Funrelated')
    );
    expectApiResponse(callbacks, { id: 9041, error: '404 Session not found' });
    expect(serverRequest).not.toHaveBeenCalled();
  });

  it('annotates an entire session list with one cached worktree inventory read per project', async () => {
    const { proxy, callbacks, serverRequest, moved } = createWorktreeProxy();
    const sessions = Array.from({ length: 222 }, (_, index) => ({
      ...moved,
      id: `session-${index}`,
      directory: '/repo',
      transfer: undefined,
    }));
    const original = serverRequest.getMockImplementation()!;
    serverRequest.mockImplementation((method, path, body, options) =>
      new URL(path, 'http://localhost').pathname === '/session'
        ? Promise.resolve(sessions)
        : original(method, path, body, options)
    );
    for (const id of [9042, 9043]) {
      await proxy.handleRequest(makePayload(id, 'GET', '/session?limit=300'));
      expectApiResponse(callbacks, {
        id,
        data: expect.objectContaining({
          items: expect.arrayContaining([
            expect.objectContaining({ id: moved.id, isGitWorktree: true }),
            expect.objectContaining({ id: 'session-1', isGitWorktree: false }),
          ]),
        }),
      });
    }
    expect(
      serverRequest.mock.calls.filter(([, path]) => path.startsWith('/experimental/worktree'))
    ).toHaveLength(1);
    expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(false);
  });

  it('relabels a worktree removed outside OpenCode after its inventory changes', async () => {
    const { proxy, callbacks, serverRequest, state, moved } = createWorktreeProxy();
    const original = serverRequest.getMockImplementation()!;
    serverRequest.mockImplementation((method, path, body, options) =>
      new URL(path, 'http://localhost').pathname === '/session'
        ? Promise.resolve([])
        : original(method, path, body, options)
    );
    const readLabel = async (id: number, isGitWorktree: boolean) => {
      await proxy.handleRequest(makePayload(id, 'GET', '/session?limit=300'));
      expectApiResponse(callbacks, {
        id,
        data: expect.objectContaining({
          items: [expect.objectContaining({ id: moved.id, isGitWorktree })],
        }),
      });
    };
    await readLabel(9050, true);
    // OpenCode pruned the deleted worktree; the cached inventory still lists it.
    state.worktrees = [];
    await readLabel(9051, true);
    expect(proxy.invalidateProjectWorktreeLabels('project-other')).toBe(false);
    expect(proxy.invalidateProjectWorktreeLabels('project-1')).toBe(true);
    await readLabel(9052, false);
    expect(serverRequest.mock.calls.filter(([method]) => method !== 'GET')).toHaveLength(0);
  });

  it('refreshes open project worktrees outside list reads at most once per interval', async () => {
    const { proxy, serverRequest } = createWorktreeProxy();
    const refreshes = () =>
      serverRequest.mock.calls.filter(
        ([method, path]) => method === 'POST' && path.startsWith('/experimental/worktree/refresh')
      );
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      await proxy.refreshOpenProjectWorktrees();
      await proxy.refreshOpenProjectWorktrees();
      expect(refreshes()).toEqual([
        [
          'POST',
          '/experimental/worktree/refresh?projectID=project-1',
          { projectID: 'project-1' },
          { directory: '/repo', signal: expect.any(AbortSignal) },
        ],
      ]);
      now.mockReturnValue(1_030_000);
      await proxy.refreshOpenProjectWorktrees();
      expect(refreshes()).toHaveLength(2);
    } finally {
      now.mockRestore();
    }
  });

  it('skips worktree refreshes on v1 and tolerates servers that cannot refresh', async () => {
    const legacy = createWorktreeProxy(1);
    await legacy.proxy.refreshOpenProjectWorktrees();
    expect(legacy.serverRequest).not.toHaveBeenCalled();

    const { proxy, serverRequest } = createWorktreeProxy();
    const original = serverRequest.getMockImplementation()!;
    serverRequest.mockImplementation((method, path, body, options) =>
      path.startsWith('/experimental/worktree/refresh')
        ? Promise.reject(new Error('Worktrees require a local environment'))
        : original(method, path, body, options)
    );
    await expect(proxy.refreshOpenProjectWorktrees()).resolves.toBeUndefined();
  });

  it.each(['invalidation', 'closed root', 'unavailable session'])(
    'fails closed during %s',
    async (failure) => {
      const { proxy, serverRequest, state, moved } = createWorktreeProxy();
      const canonical = deferred<unknown>();
      const original = serverRequest.getMockImplementation()!;
      serverRequest.mockImplementation((method, path, body, options) =>
        new URL(path, 'http://localhost').pathname === '/session/moved'
          ? canonical.promise
          : original(method, path, body, options)
      );
      const pending = proxy.authorizeSessionDirectory(moved.id, moved.directory);
      await settle(() =>
        expect(serverRequest).toHaveBeenCalledWith(
          'GET',
          '/session/moved',
          undefined,
          expect.anything()
        )
      );
      if (failure === 'invalidation') proxy.invalidateSessionCatalog();
      if (failure === 'closed root') {
        state.roots = [];
        state.known = false;
      }
      canonical.resolve(failure === 'unavailable session' ? undefined : state.canonical);
      await expect(pending).resolves.toBe(false);
      expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(false);
    }
  );

  it('revokes a worktree grant when the canonical session has moved again', async () => {
    const { proxy, state, moved } = createWorktreeProxy();
    await proxy.authorizeSessionDirectory(moved.id, moved.directory);
    state.canonical.directory = '/outside';
    await expect(proxy.authorizeSessionDirectory(moved.id, moved.directory)).resolves.toBe(false);
    expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(false);
  });

  it('revokes worktree access before routing events from an unrelated destination', async () => {
    const { proxy, moved } = createWorktreeProxy();
    await proxy.authorizeSessionDirectory(moved.id, moved.directory);
    await expect(
      proxy.refreshSessionCatalogEventAuthorization([moved.id], '/outside')
    ).resolves.toBe(false);
    expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(false);
    expect(proxy.isSessionCatalogEventAuthorized(moved.id, '/outside')).toBe(false);
  });

  it('keeps a verified moved session writable when optional worktree metadata is unavailable', async () => {
    const { proxy, callbacks, serverRequest, moved } = createWorktreeProxy();
    const original = serverRequest.getMockImplementation()!;
    serverRequest.mockImplementation((method, path, body, options) => {
      if (path.startsWith('/experimental/worktree')) throw new Error('Inventory unavailable');
      return original(method, path, body, options);
    });
    await proxy.handleRequest(
      makePayload(9035, 'GET', '/session/moved?directory=%2Fworktrees%2Ffeature')
    );
    expectApiResponse(callbacks, {
      id: 9035,
      data: expect.objectContaining({
        id: moved.id,
        transfer: expect.objectContaining({ available: true }),
      }),
    });
    await proxy.handleRequest(
      makePayload(9036, 'PATCH', '/session/moved?directory=%2Fworktrees%2Ffeature', {
        title: 'Renamed',
      })
    );
    expectApiResponse(callbacks, {
      id: 9036,
      data: expect.objectContaining({ id: moved.id, title: 'Renamed' }),
    });
    expect(serverRequest).toHaveBeenCalledWith(
      'PATCH',
      expect.stringContaining('/session/moved'),
      { title: 'Renamed' },
      expect.objectContaining({ directory: moved.directory })
    );
  });

  it('creates a session in a verified project worktree and authorizes its follow-up requests', async () => {
    const created = {
      id: 'created',
      projectID: 'project-1',
      directory: '/worktrees/feature',
      title: 'New session',
      time: { created: 1, updated: 1 },
    };
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async (method, path) => {
      const url = new URL(path, 'http://localhost');
      if (url.pathname === '/project/current')
        return { id: 'project-1', worktree: '/repo', vcs: 'git' };
      if (url.pathname === '/experimental/worktree')
        return [{ directory: created.directory, strategy: 'git' }];
      if (method === 'POST' && url.pathname === '/session') return created;
      if (method === 'POST' && url.pathname === '/session/created/prompt_async') return true;
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const { proxy, callbacks } = createProxy({
      getSessionHistoryScope: () => 'project',
      server: callbackPart('server', { apiVersion: 2, request: serverRequest }),
    });
    vi.mocked(callbacks.contextProvider.getOpenWorkspaceRoot).mockImplementation((path) =>
      path === '/repo' ? path : null
    );

    await proxy.handleRequest(
      makePayload(9060, 'POST', `/session?directory=${encodeURIComponent(created.directory)}`, {})
    );
    expectApiResponse(callbacks, { id: 9060, data: created });

    await proxy.handleRequest(
      makePayload(
        9061,
        'POST',
        `/session/created/prompt_async?directory=${encodeURIComponent(created.directory)}`,
        { parts: [] }
      )
    );
    expectApiResponse(callbacks, { id: 9061, data: true });
    expect(proxy.isSessionCatalogEventAuthorized('created', created.directory)).toBe(true);
  });

  it('keeps a session created in a worktree authorized when an older session list arrives late', async () => {
    const created = { id: 'created', projectID: 'project-1', directory: '/worktrees/feature' };
    let lists = 0;
    let finishOld!: (rows: object[]) => void;
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async (method, path) => {
      const url = new URL(path, 'http://localhost');
      if (url.pathname === '/project/current')
        return { id: 'project-1', worktree: '/repo', vcs: 'git' };
      if (url.pathname === '/experimental/worktree')
        return [{ directory: created.directory, strategy: 'git' }];
      if (url.pathname === '/session/status') return {};
      if (method === 'POST') return created;
      lists += 1;
      if (lists > 1) return [];
      return new Promise<object[]>((resolve) => {
        finishOld = resolve;
      });
    });
    const { proxy, callbacks } = createProxy({
      getSessionHistoryScope: () => 'project',
      server: callbackPart('server', { apiVersion: 2, request: serverRequest }),
    });
    vi.mocked(callbacks.contextProvider.getOpenWorkspaceRoot).mockImplementation((path) =>
      path === '/repo' ? '/repo' : null
    );
    const isAuthorized = () =>
      proxy.isSessionCatalogInventoryAuthorized(created.id, created.directory);

    const slow = proxy.handleRequest(makePayload(9063, 'GET', '/session/status'));
    await vi.waitFor(() => expect(lists).toBe(1));
    await proxy.handleRequest(
      makePayload(9064, 'POST', `/session?directory=${encodeURIComponent(created.directory)}`, {})
    );
    expect(isAuthorized()).toBe(true);
    finishOld([]);
    await slow;
    expect(isAuthorized()).toBe(true);

    // A complete list that started after the creation is authoritative again.
    await proxy.handleRequest(makePayload(9065, 'GET', '/session/status'));
    expect(lists).toBe(2);
    expect(isAuthorized()).toBe(false);
  });

  it('rejects session creation in an unverified worktree directory', async () => {
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async (_method, path) => {
      const url = new URL(path, 'http://localhost');
      if (url.pathname === '/project/current')
        return { id: 'project-1', worktree: '/repo', vcs: 'git' };
      if (url.pathname === '/experimental/worktree')
        return [{ directory: '/worktrees/feature', strategy: 'git' }];
      throw new Error(`Unexpected request: ${path}`);
    });
    const { proxy, callbacks } = createProxy({
      getSessionHistoryScope: () => 'project',
      server: callbackPart('server', { apiVersion: 2, request: serverRequest }),
    });
    vi.mocked(callbacks.contextProvider.getOpenWorkspaceRoot).mockImplementation((path) =>
      path === '/repo' ? path : null
    );

    await proxy.handleRequest(
      makePayload(9062, 'POST', '/session?directory=%2Fworktrees%2Fother', {})
    );

    expectApiResponse(callbacks, {
      id: 9062,
      error: 'Workspace directory is not an open workspace folder',
    });
    expect(serverRequest).not.toHaveBeenCalledWith(
      'POST',
      expect.stringContaining('/session?'),
      expect.anything(),
      expect.anything()
    );
  });
});
describe('RestProxy session-authorization', () => {
  it('keeps a transferred session link in the originating folder catalog without authorizing execution', async () => {
    const moved = transferredToOutside();
    const { proxy, callbacks } = createProxy({
      getTransferredSessions: () => [moved],
      server: callbackPart('server', { request: vi.fn(async () => []) }),
    });
    await proxy.handleRequest(makePayload(9010, 'GET', '/session?limit=20&directory=%2Frepo'));
    expectApiResponse(callbacks, { id: 9010, data: { items: [moved], hasMore: false } });
    expect(proxy.isSessionCatalogEventAuthorized('moved', '/outside')).toBe(false);
  });

  it('admits session-scoped reads and sends for a verified retained transfer but rejects unrelated directories', async () => {
    const moved = transferredToOutside();
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async () => moved);
    const { proxy, callbacks } = createProxy({
      getTransferredSessions: () => [moved],
      server: callbackPart('server', { request: serverRequest }),
    });
    await proxy.handleRequest(makePayload(9011, 'GET', '/session/moved?directory=%2Foutside'));
    expectApiResponse(callbacks, { id: 9011, data: moved });
    expect(serverRequest).toHaveBeenCalledWith(
      'GET',
      expect.stringContaining('/session/moved'),
      undefined,
      expect.objectContaining({ directory: '/outside' })
    );
    serverRequest.mockClear();
    await proxy.handleRequest(
      makePayload(9012, 'POST', '/session/moved/prompt_async?directory=%2Foutside', { parts: [] })
    );
    expect(serverRequest).toHaveBeenCalledWith(
      'POST',
      expect.stringContaining('/session/moved/prompt_async'),
      expect.objectContaining({ parts: [] }),
      expect.objectContaining({ directory: '/outside' })
    );
    serverRequest.mockClear();
    await proxy.handleRequest(makePayload(9013, 'GET', '/session/moved?directory=%2Funrelated'));
    expect(serverRequest).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 9012, data: moved });
    expectApiResponse(callbacks, { id: 9013, error: '404 Session not found' });
  });
  it.each([
    { type: 'busy' },
    { type: 'busy', background: true, backgroundStartedAt: 10, backgroundCommand: 'npm test' },
    { type: 'retry', attempt: 1, next: 20, message: 'Retrying provider' },
  ])('retains moved-session status in folder snapshots: %j', async (status) => {
    const moved = transferredToOutside();
    let retained = false;
    let completed = false;
    let destinationUnavailable = false;
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(
      async (_method, path, _body, options) => {
        if (path === '/session/status') {
          if (options?.directory !== moved.directory) return {};
          if (destinationUnavailable) throw new Error('Destination status unavailable');
          if (completed) return {};
          return { moved: status, unrelated: { type: 'busy' } };
        }
        return [];
      }
    );
    const { proxy, callbacks } = createProxy({
      getTransferredSessions: () => (retained ? [moved] : []),
      server: callbackPart('server', { request: serverRequest }),
    });

    await proxy.handleRequest(makePayload(9029, 'GET', '/session/status'));
    expectLastApiResponse(callbacks, { id: 9029, data: {} });
    retained = true;
    await proxy.handleRequest(makePayload(9030, 'GET', '/session/status'));

    expectLastApiResponse(callbacks, { id: 9030, data: { moved: status } });
    expect(serverRequest).toHaveBeenCalledWith('GET', '/session/status', undefined, {
      directory: moved.directory,
    });
    expect(proxy.isSessionCatalogEventAuthorized('moved', moved.directory)).toBe(false);

    destinationUnavailable = true;
    await proxy.handleRequest(makePayload(9031, 'GET', '/session/status'));
    expectLastApiResponse(callbacks, {
      id: 9031,
      error: 'Could not load session statuses from: /repo',
    });

    destinationUnavailable = false;
    completed = true;
    await proxy.handleRequest(makePayload(9032, 'GET', '/session/status'));
    expectLastApiResponse(callbacks, { id: 9032, data: {} });
    proxy.dispose();
  });

  it.each([undefined, '/repo'])(
    'hides a transferred link locally with scope %s, without mutating the server',
    async (directory) => {
      const hideTransferredSession = vi.fn(async () => true);
      const { proxy, callbacks } = createProxy({ hideTransferredSession });
      const path = '/varro/session-transfer/hide' + (directory ? '?directory=%2Frepo' : '');
      await proxy.handleRequest(makePayload(9020, 'POST', path, { sessionID: 'moved' }));
      expect(hideTransferredSession).toHaveBeenCalledExactlyOnceWith('moved', ['/repo']);
      expectApiResponse(callbacks, { id: 9020, data: true });
      expect(callbacks.server.request).not.toHaveBeenCalled();
      expect(callbacks.sessionTrash.moveToTrash).not.toHaveBeenCalled();
      expect(callbacks.hiddenSessions.hide).not.toHaveBeenCalled();
    }
  );

  it('rejects malformed IDs, closed folders, and missing transfer links', async () => {
    const hideTransferredSession = vi.fn(async () => false);
    const { proxy, callbacks } = createProxy({ hideTransferredSession });
    vi.mocked(callbacks.contextProvider.getOpenWorkspaceRoot).mockImplementation((path) =>
      path === '/repo' ? path : null
    );
    await proxy.handleRequest(
      makePayload(9021, 'POST', '/varro/session-transfer/hide', { sessionID: '' })
    );
    await proxy.handleRequest(
      makePayload(9022, 'POST', '/varro/session-transfer/hide?directory=%2Foutside', {
        sessionID: 'moved',
      })
    );
    expect(hideTransferredSession).not.toHaveBeenCalled();
    await proxy.handleRequest(
      makePayload(9023, 'POST', '/varro/session-transfer/hide', { sessionID: 'unknown' })
    );
    expectApiResponse(callbacks, { id: 9021, error: 'Invalid session ID' });
    expectApiResponse(callbacks, { id: 9022, error: expect.any(String) });
    expectApiResponse(callbacks, { id: 9023, error: '404 Transferred session not found' });
    expect(callbacks.server.request).not.toHaveBeenCalled();
  });

  it('retains hidden transfer metadata in paginated snapshots and history reads', async () => {
    const moved = {
      id: 'moved',
      projectID: 'project-1',
      directory: '/outside',
      title: 'Moved chat',
      version: '2',
      time: { created: 1, updated: 2 },
      transfer: { originDirectory: '/repo', available: false, hidden: true },
    };
    const getTransferredSessions = vi.fn(
      (_roots: readonly string[], options?: { includeHidden?: boolean }) =>
        options?.includeHidden ? [moved] : []
    );
    const { proxy, callbacks } = createProxy({
      getTransferredSessions,
      server: callbackPart('server', {
        request: vi.fn(async (_method: string, path: string) =>
          path.startsWith('/session/moved') ? moved : []
        ),
      }),
    });
    await proxy.handleRequest(makePayload(9024, 'GET', '/session?limit=20&directory=%2Frepo'));
    expectApiResponse(callbacks, { id: 9024, data: { items: [moved], hasMore: false } });
    await proxy.handleRequest(makePayload(9025, 'GET', '/session/moved?directory=%2Foutside'));
    expectApiResponse(callbacks, { id: 9025, data: moved });
    expect(proxy.isSessionCatalogEventAuthorized('moved', '/outside')).toBe(true);
    expect(proxy.isSessionCatalogEventAuthorized('foreign', '/outside')).toBe(false);
  });
  it('detects a missed transfer when a session read returns a different directory', async () => {
    const sessionTransferred = vi.fn(async () => {});
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async () => ({
      id: 'session-1',
      directory: '/outside',
    }));
    const { proxy, callbacks } = createProxy({
      sessionTransferred,
      server: callbackPart('server', { request: serverRequest }),
    });
    await proxy.handleRequest(makePayload(9001, 'GET', '/session/session-1'));
    expect(sessionTransferred).toHaveBeenCalledExactlyOnceWith('session-1', '/outside', '/repo');
    expectApiResponse(callbacks, { id: 9001, error: 'Conversation moved to /outside. Try again.' });
    expect(serverRequest.mock.calls.every(([method]) => method === 'GET')).toBe(true);
  });

  it('does not reveal a foreign session destination as a transfer', async () => {
    const sessionTransferred = vi.fn(async () => {});
    const callbacks = createCallbacks();
    callbacks.sessionState.isSessionInWorkspace = vi.fn(() => false);
    callbacks.server.request = vi.fn(async () => ({ id: 'foreign', directory: '/outside' }));
    const { proxy } = createProxy({ ...callbacks, sessionTransferred });
    await proxy.handleRequest(makePayload(9002, 'GET', '/session/foreign'));
    expect(sessionTransferred).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 9002, error: '404 Session not found' });
  });

  it('rejects direct session requests owned by another workspace', async () => {
    const serverRequest = vi.fn(async (method: string, path: string) => {
      if (method === 'GET' && path === '/session/foreign?directory=%2Frepo') {
        return { id: 'foreign', directory: '/other' };
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: callbackPart('sessionState', { isSessionInWorkspace: vi.fn(() => false) }),
    });

    await proxy.handleRequest(makePayload(91, 'GET', '/session/foreign/message'));

    expect(serverRequest).toHaveBeenCalledTimes(1);
    expectApiResponse(callbacks, { id: 91, error: '404 Session not found' });
  });

  it('rejects foreign sessions before local Varro actions run', async () => {
    const setPinned = vi.fn(() => Promise.resolve(['foreign']));
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', {
        request: vi.fn(() => Promise.resolve([{ id: 'foreign', directory: '/other' }])),
      }),
      sessionState: callbackPart('sessionState', { isSessionInWorkspace: vi.fn(() => false) }),
      pinnedSessions: callbackPart('pinnedSessions', { setPinned }),
    });

    await proxy.handleRequest(
      makePayload(92, 'POST', '/varro/session/foreign/pin', { pinned: true })
    );

    expect(setPinned).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 92, error: '404 Session not found' });
  });

  it('allows normalized Windows workspace matches from an authoritative lookup', async () => {
    const serverRequest = vi.fn(async (method: string, path: string) => {
      if (
        method === 'GET' &&
        path === '/session/session%20one?directory=C%3A%5CUsers%5CAndrew%5CProjects%5CVarro'
      ) {
        return { id: 'session one', directory: 'c:/users/andrew/projects/VARRO/' };
      }
      if (method === 'GET' && path === '/session/session%20one/message') return [];
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const { proxy, callbacks } = createProxy({
      contextProvider: callbackPart('contextProvider', {
        context: workspaceContext({ workspacePath: 'C:\\Users\\Andrew\\Projects\\Varro' }),
      }),
      server: serverWith(serverRequest),
      sessionState: callbackPart('sessionState', { isSessionInWorkspace: vi.fn(() => false) }),
    });

    await proxy.handleRequest(makePayload(93, 'GET', '/session/session%20one/message'));

    expect(serverRequest.mock.calls).toEqual([
      ['GET', '/session/session%20one?directory=C%3A%5CUsers%5CAndrew%5CProjects%5CVarro'],
      ['GET', '/session/session%20one/message', undefined, withSignal()],
    ]);
    expectApiResponse(callbacks, { id: 93, data: [] });
  });

  it('uses the endpoint workspace when validating an explicitly scoped session request', async () => {
    const serverRequest = vi.fn(() => Promise.resolve([]));
    const { proxy, callbacks } = createProxy({
      getWorkspacePath: () => '/repo-b',
      contextProvider: callbackPart('contextProvider', {
        context: workspaceContext({ workspacePath: '/repo-a' }),
      }),
      server: serverWith(serverRequest),
    });

    await proxy.handleRequest(
      makePayload(931, 'POST', '/session/session-b/prompt_async?directory=%2Frepo-b', {
        parts: [],
      })
    );

    expectApiResponse(callbacks, { id: 931, data: [] });
    expect(serverRequest).toHaveBeenCalledWith(
      'POST',
      '/session/session-b/prompt_async?directory=%2Frepo-b',
      {
        parts: [],
        system: expect.stringContaining('folder selected for this session'),
      },
      withSignal({ directory: '/repo-b' })
    );
  });

  it('serves decision provider status and updates', async () => {
    const status = { jev: { connected: true, autoApprove: true } };
    const decisionProviders = {
      status: vi.fn(async () => status),
      handle: vi.fn(async () => status),
    };
    const { proxy, callbacks } = createProxy({ decisionProviders: decisionProviders as never });

    await proxy.handleRequest(makePayload(935, 'GET', '/varro/decision-providers'));
    await proxy.handleRequest(
      makePayload(936, 'POST', '/varro/decision-providers', {
        action: 'update',
        autoApprove: true,
        ignored: 'x',
      })
    );

    expect(decisionProviders.handle).toHaveBeenCalledWith({
      action: 'update',
      autoApprove: true,
    });
    expectApiResponse(callbacks, { id: 935, data: status });
    expectApiResponse(callbacks, { id: 936, data: status });
    await proxy.handleRequest(
      makePayload(937, 'POST', '/varro/decision-providers', {
        action: 'native',
        model: 'typesafe-ai/jev',
        ignored: true,
      })
    );
    expect(decisionProviders.handle).toHaveBeenLastCalledWith({
      action: 'native',
      model: 'typesafe-ai/jev',
    });
    decisionProviders.handle.mockClear();
    for (const model of [null, 42, 'x'.repeat(501)]) {
      await proxy.handleRequest(
        makePayload(938, 'POST', '/varro/decision-providers', {
          action: 'native',
          model,
        })
      );
    }
    expect(decisionProviders.handle).not.toHaveBeenCalled();
    expectApiResponse(callbacks, {
      id: 938,
      error: expect.stringContaining('Invalid decision model'),
    });
  });

  it('allows a leased queued prompt to target another open workspace', async () => {
    const serverRequest = vi.fn(() => Promise.resolve({ ok: true }));
    const { proxy, callbacks } = createProxy({
      getWorkspacePath: () => '/repo-b',
      contextProvider: siblingRootsContextProvider('/repo-b'),
      server: serverWith(serverRequest),
    });

    await proxy.handleRequest(
      {
        ...makePayload(932, 'POST', '/session/session-a/prompt_async?directory=%2Frepo-a', {
          messageID: 'message-932',
          parts: [],
        }),
        queuedMessageDispatch: { itemId: 'queue-1', lease: 4 },
      },
      '/repo-b'
    );

    expect(serverRequest).toHaveBeenCalledWith(
      'POST',
      '/session/session-a/prompt_async?directory=%2Frepo-a',
      {
        messageID: 'message-932',
        parts: [],
        system: expect.stringContaining('folder selected for this session'),
      },
      withSignal({ directory: '/repo-a' })
    );
    expectApiResponse(callbacks, { id: 932, data: { ok: true } });
  });

  it('cancels a sibling-root request when that workspace folder closes', async () => {
    const promptStarted = deferred<void>();
    const serverRequest = vi.fn(
      (_method: string, path: string, _body: unknown, options?: { signal?: AbortSignal }) => {
        if (path !== '/session/session-b/prompt_async?directory=%2Frepo-b') {
          throw new Error(`Unexpected path: ${path}`);
        }
        promptStarted.resolve();
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
            once: true,
          });
        });
      }
    );
    const { proxy, callbacks } = createProxy({
      getWorkspacePath: () => '/repo-a',
      contextProvider: siblingRootsContextProvider('/repo-a'),
      server: serverWith(serverRequest),
    });

    const request = proxy.handleRequest(
      makePayload(933, 'POST', '/session/session-b/prompt_async?directory=%2Frepo-b', {
        parts: [],
      })
    );
    await promptStarted.promise;
    proxy.cancelRequestsOutsideDirectories(['/repo-a']);
    await request;

    expectApiResponse(callbacks, { id: 933, error: 'Workspace folder was removed' });
  });

  it.each([
    { name: 'keeps', open: ['/repo-a', '/repo-b'], response: { id: 934, data: { text: 'Done' } } },
    {
      name: 'cancels',
      open: ['/repo-b'],
      response: { id: 934, error: 'Workspace folder was removed' },
    },
  ])(
    '$name a nested-directory request according to whether its owning folder stays open',
    async ({ open, response }) => {
      const started = deferred<void>();
      let complete!: () => void;
      const serverRequest = vi.fn(
        (_method: string, path: string, _body: unknown, options?: { signal?: AbortSignal }) => {
          if (!path.startsWith('/session/session-nested/side-question')) return Promise.resolve([]);
          started.resolve();
          return new Promise((resolve, reject) => {
            complete = () => resolve({ text: 'Done' });
            options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
              once: true,
            });
          });
        }
      );
      const { proxy, callbacks } = createProxy({
        getWorkspacePath: () => '/repo-a',
        getSessionHistoryScope: () => 'descendants',
        contextProvider: siblingRootsContextProvider('/repo-a'),
        server: callbackPart('server', { apiVersion: 2, request: serverRequest }),
      });
      expect(proxy.isSessionCatalogEventAuthorized('session-nested', '/repo-a/nested')).toBe(true);

      const request = proxy.handleRequest(
        makePayload(
          934,
          'POST',
          '/session/session-nested/side-question?directory=%2Frepo-a%2Fnested',
          {
            question: 'Why?',
          }
        )
      );
      await started.promise;
      // Switching the selected folder reports the open folders again without closing any.
      proxy.cancelRequestsOutsideDirectories(open);
      complete();
      await request;

      expectApiResponse(callbacks, response);
    }
  );

  it('rejects sibling-root overrides for non-session snapshots before forwarding', async () => {
    const serverRequest = vi.fn();
    const { proxy, callbacks } = createProxy({
      getWorkspacePath: () => '/repo-a',
      contextProvider: siblingRootsContextProvider('/repo-a'),
      server: serverWith(serverRequest),
    });

    await proxy.handleRequest(
      makePayload(934, 'GET', '/varro/workspace-file?path=README.md&directory=%2Frepo-b')
    );

    expect(serverRequest).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 934, error: 'Unsupported API request' });
  });

  it('rejects an explicit directory outside open roots before server startup', async () => {
    const { proxy, callbacks } = createProxy({
      contextProvider: callbackPart('contextProvider', { getOpenWorkspaceRoot: vi.fn(() => null) }),
      getStatus: vi.fn(() => ({ state: 'stopped' as const })),
    });

    await proxy.handleRequest(makePayload(94, 'POST', '/session?directory=%2Foutside', {}));

    expect(callbacks.ensureServerStarted).not.toHaveBeenCalled();
    expect(callbacks.server.request).not.toHaveBeenCalled();
    expectApiResponse(callbacks, {
      id: 94,
      error: 'Workspace directory is not an open workspace folder',
    });
  });

  it('forwards the canonical matched root instead of explicit renderer spelling', async () => {
    const serverRequest = vi.fn(() => Promise.resolve({ id: 'created' }));
    const { proxy, callbacks } = createProxy({
      contextProvider: callbackPart('contextProvider', {
        getOpenWorkspaceRoot: vi.fn(() => 'C:\\Projects\\Varro'),
      }),
      server: serverWith(serverRequest),
    });

    await proxy.handleRequest(
      makePayload(941, 'POST', '/session?directory=c%3A%2Fprojects%2FVARRO%2F', {})
    );

    expect(serverRequest).toHaveBeenCalledWith(
      'POST',
      '/session?directory=C%3A%5CProjects%5CVarro',
      {},
      withSignal({ directory: 'C:\\Projects\\Varro' })
    );
    expectApiResponse(callbacks, { id: 941, data: { id: 'created' } });
  });

  it('accepts a direct session when its explicit directory matches the selected root', async () => {
    const serverRequest = vi.fn(async (method: string, path: string) => {
      if (method === 'GET' && path === '/session/session-a?directory=%2Frepo') {
        return { id: 'session-a', directory: '/repo' };
      }
      if (method === 'POST' && path === '/session/session-a/prompt_async?directory=%2Frepo') {
        return { ok: true };
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: callbackPart('sessionState', { isSessionInWorkspace: vi.fn(() => false) }),
    });

    await proxy.handleRequest(
      makePayload(95, 'POST', '/session/session-a/prompt_async?directory=%2Frepo', { parts: [] })
    );

    expect(serverRequest.mock.calls).toEqual([
      ['GET', '/session/session-a?directory=%2Frepo', undefined, { directory: '/repo' }],
      [
        'POST',
        '/session/session-a/prompt_async?directory=%2Frepo',
        {
          parts: [],
          system: expect.stringContaining('folder selected for this session'),
        },
        withSignal({ directory: '/repo' }),
      ],
    ]);
    expectApiResponse(callbacks, { id: 95, data: { ok: true } });
  });

  it('rejects an explicit root that does not match the cataloged session directory', async () => {
    const serverRequest = vi.fn(async (method: string, path: string) => {
      if (method === 'GET' && path === '/session?limit=1000000&directory=%2Frepo-b') {
        return [{ id: 'session-b', directory: '/repo-b' }];
      }
      if (method === 'GET' && path === '/session/session-b?directory=%2Frepo-a') {
        return { id: 'session-b', directory: '/repo-b' };
      }
      if (method === 'GET' && path === '/session/session-b/message?directory=%2Frepo-a') return [];
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const callbacks = createCallbacks({
      server: serverWith(serverRequest),
      sessionState: callbackPart('sessionState', { isSessionInWorkspace: vi.fn(() => false) }),
    });
    openSiblingRoots(callbacks);
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(951, 'GET', '/session?directory=%2Frepo-b'));
    vi.mocked(callbacks.postApiResponse).mockClear();
    await proxy.handleRequest(
      makePayload(952, 'GET', '/session/session-b/message?directory=%2Frepo-a')
    );

    expectApiResponse(callbacks, { id: 952, error: '404 Session not found' });
    expect(serverRequest).not.toHaveBeenCalledWith(
      'GET',
      '/session/session-b/message?directory=%2Frepo-a',
      undefined,
      expect.anything()
    );
  });

  it.each(['prompt_async', 'share'])(
    'rejects a direct %s request when the session does not belong to its explicit open root',
    async (route) => {
      const serverRequest = vi.fn(() => Promise.resolve({ id: 'session-a', directory: '/repo-a' }));
      const { proxy, callbacks } = createProxy({
        server: serverWith(serverRequest),
        sessionState: callbackPart('sessionState', { isSessionInWorkspace: vi.fn(() => false) }),
      });

      await proxy.handleRequest(
        makePayload(96, 'POST', `/session/session-a/${route}?directory=%2Frepo-b`)
      );

      expect(serverRequest).toHaveBeenCalledWith(
        'GET',
        '/session/session-a?directory=%2Frepo-b',
        undefined,
        { directory: '/repo-b' }
      );
      expectApiResponse(callbacks, { id: 96, error: '404 Session not found' });
    }
  );

  it('activates a session in another open root before changing endpoint scope', async () => {
    const activateSession = vi.fn(() => Promise.resolve({ id: 'session-b', directory: '/repo-b' }));
    const { proxy, callbacks } = createProxy({ activateSession });

    await proxy.handleRequest(
      makePayload(97, 'POST', '/varro/session/session-b/activate', {
        directory: '/repo-b',
      })
    );

    expect(activateSession).toHaveBeenCalledWith(
      'session-b',
      '/repo-b',
      '/repo-b',
      expect.any(AbortSignal)
    );
    expectApiResponse(callbacks, { id: 97, data: { id: 'session-b', directory: '/repo-b' } });
  });

  it('remembers workspace scope from an activated session', async () => {
    const metadata = { varro: { workspaceScope: 'workspace', schemaVersion: 1 } };
    const activateSession = vi.fn(() =>
      Promise.resolve({ id: 'session-workspace', directory: '/workspace', metadata })
    );
    const callbacks = createCallbacks({ activateSession });
    callbacks.contextProvider.context.workspaceDirectory = '/workspace';
    callbacks.contextProvider.getOpenWorkspaceRoot = vi.fn(() => null);
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(
      makePayload(98, 'POST', '/varro/session/session-workspace/activate', {
        directory: '/workspace',
      })
    );

    expectApiResponse(callbacks, {
      id: 98,
      data: {
        id: 'session-workspace',
        directory: '/workspace',
        metadata,
        workspaceScope: 'workspace',
      },
    });
  });
});
describe('RestProxy session owning root', () => {
  it('assigns a nested open root to itself even when a parent catalog contains it', () => {
    const roots = ['/repo', '/repo/sub'];
    const base = createCallbacks().contextProvider;
    const { proxy } = createProxy({
      getSessionHistoryScope: () => 'descendants',
      contextProvider: {
        ...base,
        context: {
          ...base.context,
          workspaceFolders: roots.map((path) => ({ name: path, path })),
        },
        getOpenWorkspaceRoot: vi.fn((path: string) => (roots.includes(path) ? path : null)),
      },
    });

    // `/repo`'s descendants catalog admits both sessions.
    expect(proxy.isSessionCatalogEventAuthorized('nested-root', '/repo/sub')).toBe(true);
    expect(proxy.isSessionCatalogEventAuthorized('nested-folder', '/repo/other')).toBe(true);

    expect(proxy.getAuthorizedSessionOwningRoot('nested-root')).toBe('/repo/sub');
    expect(proxy.getAuthorizedSessionOwningRoot('nested-folder')).toBe('/repo');
    proxy.dispose();
  });
});
