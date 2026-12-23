import { describe, expect, it } from 'vitest';
import {
  attachTestView,
  createServer,
  createSidebarProviderInstance,
  getVscodeMock,
} from './sidebar-provider.test-support';
import { getOpenCodeConfigPaths } from './open-code-process';
import type { SessionStateManager } from './session-state-manager';

const vscodeMock = getVscodeMock();
const endpoint = '/varro/mcp-defaults';

function mockConfigFiles(files: Map<string, string>) {
  vscodeMock.workspace.fs.readFile.mockImplementation(async (uri: { fsPath: string }) => {
    const raw = files.get(uri.fsPath);
    if (raw === undefined) throw { code: 'FileNotFound' };
    return new TextEncoder().encode(raw);
  });
  vscodeMock.workspace.fs.writeFile.mockImplementation(async (...args: unknown[]) => {
    // SAFETY: The configuration service writes a file URI and UTF-8 bytes.
    const [uri, bytes] = args as [{ fsPath: string }, Uint8Array];
    files.set(uri.fsPath, new TextDecoder().decode(bytes));
  });
}

describe('MCP defaults configuration', () => {
  it('refreshes the workspace inventory when the VS Code integration setting changes', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    const listener = vscodeMock.workspace.onDidChangeConfiguration.mock.calls.at(-1)?.[0];
    listener?.({
      affectsConfiguration: (key: string) => key === 'varro.vscodeMcp.enableIntegration',
    });
    expect(posted).toContainEqual({
      type: 'server/event',
      payload: { type: 'mcp.tools.changed', properties: {} },
    });
  });

  it.each([1, 2] as const)(
    'identifies OAuth servers without exposing local or header-only credentials on API %s',
    async (apiVersion) => {
      const servers = {
        oauth: { type: 'remote', url: 'https://example.com/mcp' },
        disabled: { type: 'remote', url: 'https://disabled.example/mcp', disabled: true },
        header: {
          type: 'remote',
          url: 'https://header.example/mcp',
          oauth: false,
          headers: { Authorization: 'secret' },
        },
        local: { type: 'local', command: ['browser'] },
      };
      mockConfigFiles(
        new Map([
          [
            '/repo/opencode.json',
            JSON.stringify({ mcp: apiVersion === 2 ? { servers } : servers }),
          ],
        ])
      );
      const { provider } = await createSidebarProviderInstance({
        server: createServer({ apiVersion }),
      });
      const { posted } = attachTestView(provider);
      await provider.handleMessage({
        type: 'api/request',
        payload: { id: 90, method: 'GET', path: endpoint },
      });
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: { id: 90, data: expect.objectContaining({ oauthServers: ['oauth', 'disabled'] }) },
      });
      expect(JSON.stringify(posted)).not.toContain('secret');
    }
  );

  it('reads global and project defaults without using runtime connection state', async () => {
    const globalPath = getOpenCodeConfigPaths()[1]!;
    mockConfigFiles(
      new Map([
        [
          globalPath,
          JSON.stringify({
            mcp: {
              servers: {
                docs: { type: 'remote', url: 'https://docs.example/mcp', disabled: true },
                browser: { type: 'local', command: ['browser'] },
              },
            },
          }),
        ],
        [
          '/repo/opencode.json',
          JSON.stringify({
            mcp: {
              timeout: { startup: 1000 },
              servers: { docs: { type: 'remote', url: 'https://project.example/mcp' } },
            },
          }),
        ],
      ])
    );
    const server = createServer({ apiVersion: 2 });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 1, method: 'GET', path: endpoint },
    });
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 1,
        data: {
          global: { docs: false, browser: true },
          oauthServers: ['docs'],
          project: { docs: true },
          effective: { docs: true, browser: true },
          editable: true,
        },
      },
    });
    expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
  });

  // Product decision: MCP defaults stay configurable at any time. Running, retrying, or
  // waiting sessions here or in other projects must never block or defer this write.
  it('writes MCP defaults while sessions run here and in other locations', async () => {
    const path = '/repo/opencode.json';
    const contents = '{"mcp":{"servers":{"docs":{"type":"local","command":["docs"]}}}}';
    const files = new Map([[path, contents]]);
    mockConfigFiles(files);
    const server = createServer({ apiVersion: 2 });
    server.readRestartBlockers.mockResolvedValue({
      totalSessionCount: 2,
      directories: [
        { directory: '/repo', sessionCount: 1 },
        { directory: '/other', sessionCount: 1 },
      ],
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);
    // SAFETY: The provider fixture owns this private SessionStateManager; the test drives it
    // directly to create running and retrying sessions without a webview round trip.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions
    const sessionState = (provider as unknown as { sessionState: SessionStateManager })
      .sessionState;
    sessionState.markSessionBusy('running-here');
    sessionState.handleServerEvent({
      type: 'session.status',
      properties: {
        sessionID: 'retrying-here',
        status: { type: 'retry', attempt: 1, message: 'Retrying', next: 8_000 },
      },
    });

    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 91,
        method: 'POST',
        path: endpoint,
        body: { name: 'docs', scope: 'project', enabled: false },
      },
    });

    expect(posted).toContainEqual({
      type: 'api/response',
      payload: { id: 91, data: expect.objectContaining({ effective: { docs: false } }) },
    });
    expect(vscodeMock.workspace.fs.writeFile).toHaveBeenCalledOnce();
    expect(files.get(path)).not.toBe(contents);
    expect(server.readRestartBlockers).not.toHaveBeenCalled();
    expect(sessionState.busy.has('running-here')).toBe(true);
  });

  it('persists global on-demand mode while preserving comments and project overrides', async () => {
    const globalPath = getOpenCodeConfigPaths()[1]!;
    const files = new Map([
      [
        globalPath,
        '{ "mcp": { "servers": { "docs": { /* keep connection */ "type": "remote", "url": "https://docs.example/mcp", "headers": { "X-Key": "{env:DOCS_KEY}" } } } } }',
      ],
      [
        '/repo/opencode.json',
        JSON.stringify({
          mcp: { servers: { docs: { type: 'remote', url: 'https://project.example/mcp' } } },
        }),
      ],
    ]);
    mockConfigFiles(files);
    const { provider } = await createSidebarProviderInstance({
      server: createServer({ apiVersion: 2 }),
    });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 2,
        method: 'POST',
        path: endpoint,
        body: { name: 'docs', scope: 'global', enabled: false },
      },
    });
    expect(files.get(globalPath)).toContain('/* keep connection */');
    expect(files.get(globalPath)).toContain('"disabled": true');
    expect(files.get(globalPath)).toContain('{env:DOCS_KEY}');
    expect(vscodeMock.workspace.fs.writeFile).toHaveBeenCalledTimes(1);
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 2,
        data: {
          global: { docs: false },
          project: { docs: true },
          effective: { docs: true },
          editable: true,
          oauthServers: ['docs'],
        },
      },
    });
  });

  it('copies the full inherited server when opting a project into an on-demand global MCP', async () => {
    const globalPath = getOpenCodeConfigPaths()[1]!;
    const server = {
      type: 'local',
      command: ['node', 'docs.js'],
      environment: { KEY: '{env:DOCS_KEY}' },
      cwd: '/shared',
      disabled: true,
      codemode: false,
    };
    const files = new Map([[globalPath, JSON.stringify({ mcp: { servers: { docs: server } } })]]);
    mockConfigFiles(files);
    vscodeMock.workspace.fs.stat.mockRejectedValue({ code: 'FileNotFound' });
    const { provider } = await createSidebarProviderInstance({
      server: createServer({ apiVersion: 2 }),
    });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 3,
        method: 'POST',
        path: endpoint,
        body: { name: 'docs', scope: 'project', enabled: true },
      },
    });
    expect(JSON.parse(files.get('/repo/opencode.json')!)).toEqual({
      $schema: 'https://opencode.ai/config.json',
      mcp: { servers: { docs: { ...server, disabled: false } } },
    });
    expect(JSON.parse(files.get(globalPath)!)).toEqual({ mcp: { servers: { docs: server } } });
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 3,
        data: {
          global: { docs: false },
          project: { docs: true },
          effective: { docs: true },
          editable: true,
        },
      },
    });
  });

  describe('project overrides', () => {
    const docs = { type: 'local', command: ['docs'] };

    async function postUpdate(
      files: Map<string, string>,
      body: { name: string; scope: string; enabled: boolean | null },
      apiVersion: 1 | 2 = 2
    ) {
      mockConfigFiles(files);
      const { provider } = await createSidebarProviderInstance({
        server: createServer({ apiVersion }),
      });
      const { posted } = attachTestView(provider);
      await provider.handleMessage({
        type: 'api/request',
        payload: { id: 20, method: 'POST', path: endpoint, body },
      });
      return posted;
    }

    it('removes a copied override when using the global setting and keeps file comments', async () => {
      const globalPath = getOpenCodeConfigPaths()[1]!;
      const files = new Map([
        [globalPath, JSON.stringify({ mcp: { servers: { docs: { ...docs, disabled: true } } } })],
        [
          '/repo/opencode.jsonc',
          `{ // keep me
  "mcp": { "servers": { "docs": { "type": "local", "command": ["docs"], "disabled": false } } } }`,
        ],
      ]);
      const posted = await postUpdate(files, { name: 'docs', scope: 'project', enabled: null });
      expect(files.get('/repo/opencode.jsonc')).toContain('// keep me');
      expect(files.get('/repo/opencode.jsonc')).not.toContain('"docs"');
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: {
          id: 20,
          data: {
            global: { docs: false },
            project: {},
            effective: { docs: false },
            editable: true,
          },
        },
      });
    });

    it('lets a later global change apply after the override is removed', async () => {
      const globalPath = getOpenCodeConfigPaths()[1]!;
      const files = new Map([
        [globalPath, JSON.stringify({ mcp: { servers: { docs } } })],
        ['/repo/opencode.json', JSON.stringify({ mcp: { servers: { docs } } })],
      ]);
      await postUpdate(files, { name: 'docs', scope: 'project', enabled: null });
      const posted = await postUpdate(files, { name: 'docs', scope: 'global', enabled: false });
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: {
          id: 20,
          data: {
            global: { docs: false },
            project: {},
            effective: { docs: false },
            editable: true,
          },
        },
      });
    });

    it('writes nothing when a project chooses the value it already inherits', async () => {
      const globalPath = getOpenCodeConfigPaths()[1]!;
      const files = new Map([[globalPath, JSON.stringify({ mcp: { servers: { docs } } })]]);
      await postUpdate(files, { name: 'docs', scope: 'project', enabled: true });
      expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
      expect(files.has('/repo/opencode.json')).toBe(false);
    });

    it('removes a copied override when a project chooses the global value', async () => {
      const globalPath = getOpenCodeConfigPaths()[1]!;
      const files = new Map([
        [globalPath, JSON.stringify({ mcp: { servers: { docs } } })],
        [
          '/repo/opencode.json',
          JSON.stringify({ mcp: { servers: { docs: { ...docs, disabled: true } } } }),
        ],
      ]);
      await postUpdate(files, { name: 'docs', scope: 'project', enabled: true });
      expect(files.get('/repo/opencode.json')).not.toContain('docs');
    });

    it('keeps a project entry with its own connection settings', async () => {
      const globalPath = getOpenCodeConfigPaths()[1]!;
      const own = JSON.stringify({
        mcp: { servers: { docs: { type: 'local', command: ['project-docs'] } } },
      });
      const files = new Map([
        [globalPath, JSON.stringify({ mcp: { servers: { docs } } })],
        ['/repo/opencode.json', own],
      ]);
      const posted = await postUpdate(files, { name: 'docs', scope: 'project', enabled: null });
      expect(files.get('/repo/opencode.json')).toBe(own);
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: { id: 20, error: expect.stringContaining('own connection settings') },
      });
      await postUpdate(files, { name: 'docs', scope: 'project', enabled: true });
      expect(files.get('/repo/opencode.json')).toContain('project-docs');
    });

    it('refuses to clear a project-only server', async () => {
      const own = JSON.stringify({ mcp: { servers: { docs } } });
      const files = new Map([['/repo/opencode.json', own]]);
      const posted = await postUpdate(files, { name: 'docs', scope: 'project', enabled: null });
      expect(files.get('/repo/opencode.json')).toBe(own);
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: { id: 20, error: expect.stringContaining('no global configuration') },
      });
    });

    it('rejects clearing a global setting', async () => {
      const globalPath = getOpenCodeConfigPaths()[1]!;
      const global = JSON.stringify({ mcp: { servers: { docs } } });
      const files = new Map([[globalPath, global]]);
      const posted = await postUpdate(files, { name: 'docs', scope: 'global', enabled: null });
      expect(files.get(globalPath)).toBe(global);
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: { id: 20, error: expect.stringContaining('Invalid MCP default update') },
      });
    });

    it('removes a legacy partial override', async () => {
      const globalPath = getOpenCodeConfigPaths()[1]!;
      const files = new Map([
        [globalPath, JSON.stringify({ mcp: { docs: { ...docs, enabled: true } } })],
        ['/repo/opencode.json', JSON.stringify({ mcp: { docs: { enabled: false } } })],
      ]);
      await postUpdate(files, { name: 'docs', scope: 'project', enabled: null }, 1);
      expect(files.get('/repo/opencode.json')).not.toContain('docs');
    });
  });

  it('keeps legacy servers compatible when changing their default', async () => {
    const globalPath = getOpenCodeConfigPaths()[1]!;
    const files = new Map([
      [
        globalPath,
        JSON.stringify({ mcp: { docs: { type: 'local', command: ['docs'], enabled: true } } }),
      ],
    ]);
    mockConfigFiles(files);
    const { provider } = await createSidebarProviderInstance({
      server: createServer({ apiVersion: 1 }),
    });
    attachTestView(provider);
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 4,
        method: 'POST',
        path: endpoint,
        body: { name: 'docs', scope: 'global', enabled: false },
      },
    });
    expect(JSON.parse(files.get(globalPath)!)).toMatchObject({
      mcp: { docs: { type: 'local', command: ['docs'], enabled: false } },
    });
  });

  it('does not promote a project-only connection into global configuration', async () => {
    mockConfigFiles(
      new Map([
        [
          '/repo/opencode.json',
          JSON.stringify({
            mcp: { servers: { docs: { type: 'remote', url: 'https://project.example/mcp' } } },
          }),
        ],
      ])
    );
    const { provider } = await createSidebarProviderInstance({
      server: createServer({ apiVersion: 2 }),
    });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 8,
        method: 'POST',
        path: endpoint,
        body: { name: 'docs', scope: 'global', enabled: false },
      },
    });
    expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: { id: 8, error: expect.stringContaining('only configured in the project') },
    });
  });

  it('removes a conflicting legacy flag when enabling a native V2 server', async () => {
    const globalPath = getOpenCodeConfigPaths()[1]!;
    const files = new Map([
      [
        globalPath,
        JSON.stringify({
          mcp: { servers: { docs: { type: 'local', command: ['docs'], enabled: false } } },
        }),
      ],
    ]);
    mockConfigFiles(files);
    const { provider } = await createSidebarProviderInstance({
      server: createServer({ apiVersion: 2 }),
    });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 10,
        method: 'POST',
        path: endpoint,
        body: { name: 'docs', scope: 'global', enabled: true },
      },
    });
    expect(JSON.parse(files.get(globalPath)!)).toMatchObject({
      mcp: { servers: { docs: { disabled: false } } },
    });
    expect(files.get(globalPath)).not.toContain('enabled');
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 10,
        data: { global: { docs: true }, project: {}, effective: { docs: true }, editable: true },
      },
    });
  });

  it('refuses to overwrite a concurrent external configuration edit', async () => {
    const globalPath = getOpenCodeConfigPaths()[1]!;
    mockConfigFiles(
      new Map([
        [
          globalPath,
          JSON.stringify({ mcp: { servers: { docs: { type: 'local', command: ['docs'] } } } }),
        ],
      ])
    );
    vscodeMock.workspace.fs.stat
      .mockResolvedValueOnce({ mtime: 1, size: 10 })
      .mockResolvedValueOnce({ mtime: 2, size: 20 });
    const { provider } = await createSidebarProviderInstance({
      server: createServer({ apiVersion: 2 }),
    });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 9,
        method: 'POST',
        path: endpoint,
        body: { name: 'docs', scope: 'global', enabled: false },
      },
    });
    expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: { id: 9, error: expect.stringContaining('changed while updating MCP defaults') },
    });
  });

  it('refuses to overwrite an unsaved MCP configuration', async () => {
    const globalPath = getOpenCodeConfigPaths()[1]!;
    mockConfigFiles(
      new Map([
        [
          globalPath,
          JSON.stringify({ mcp: { servers: { docs: { type: 'local', command: ['docs'] } } } }),
        ],
      ])
    );
    vscodeMock.workspace.textDocuments = [
      { isDirty: true, uri: { fsPath: globalPath, toString: () => globalPath } },
    ];
    const { provider } = await createSidebarProviderInstance({
      server: createServer({ apiVersion: 2 }),
    });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 5,
        method: 'POST',
        path: endpoint,
        body: { name: 'docs', scope: 'global', enabled: false },
      },
    });
    expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: { id: 5, error: expect.stringContaining('unsaved changes') },
    });
  });

  it('reads attached-server defaults but never edits local configuration for that server', async () => {
    const server = createServer({ apiVersion: 2, isAttachOnly: true });
    server.request.mockResolvedValue({
      mcp: {
        servers: { docs: { type: 'remote', url: 'https://docs.example/mcp', disabled: true } },
      },
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 6, method: 'GET', path: endpoint },
    });
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 6,
        data: {
          global: {},
          project: {},
          effective: { docs: false },
          editable: false,
          oauthServers: ['docs'],
        },
      },
    });
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 7,
        method: 'POST',
        path: endpoint,
        body: { name: 'docs', scope: 'project', enabled: true },
      },
    });
    expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: { id: 7, error: expect.stringContaining('attach-only') },
    });
  });
});

describe('MCP configuration import and editor access', () => {
  const remote = { type: 'remote', url: 'https://example.com/mcp' };

  function mockFiles(files: Map<string, string>) {
    mockConfigFiles(files);
    vscodeMock.workspace.fs.stat.mockImplementation(async (uri: { fsPath: string }) => {
      const raw = files.get(uri.fsPath);
      if (raw === undefined) throw { code: 'FileNotFound' };
      return { type: 1, ctime: 0, mtime: 1, size: raw.length };
    });
  }

  async function request(
    body: { scope: string; json?: string; name?: string },
    apiVersion: 1 | 2 = 2,
    open = false,
    attached = false
  ) {
    const server = createServer({ apiVersion, isAttachOnly: attached });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 40,
        method: 'POST',
        path: open ? '/varro/mcp-config/open' : '/varro/mcp-config',
        body,
      },
    });
    return posted;
  }

  it.each([1, 2] as const)(
    'writes a project import using API %s configuration nesting',
    async (version) => {
      const files = new Map<string, string>();
      mockFiles(files);
      const posted = await request(
        {
          scope: 'project',
          json: JSON.stringify({ mcpServers: { docs: { ...remote, disabled: true } } }),
        },
        version
      );
      const docs = version === 2 ? { ...remote, disabled: true } : { ...remote, enabled: false };
      expect(JSON.parse(files.get('/repo/opencode.json')!)).toEqual({
        $schema: 'https://opencode.ai/config.json',
        mcp: version === 2 ? { servers: { docs } } : { docs },
      });
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: {
          id: 40,
          data: {
            global: {},
            project: { docs: false },
            effective: { docs: false },
            editable: true,
            oauthServers: ['docs'],
          },
        },
      });
    }
  );

  it('preserves comments, existing servers, project overrides, and unrelated settings', async () => {
    const globalPath = getOpenCodeConfigPaths()[2]!;
    const files = new Map([
      [
        globalPath,
        '{ // preserve me\n "model": "keep/model", "mcp": { "servers": { "old": { "type": "local", "command": ["old"] } } } }',
      ],
      ['/repo/opencode.json', '{"mcp":{"servers":{"old":{"type":"local","command":["project"]}}}}'],
    ]);
    const projectRaw = files.get('/repo/opencode.json');
    mockFiles(files);
    const posted = await request({
      scope: 'global',
      json: JSON.stringify({ mcp: { servers: { docs: remote } }, model: 'do/not/import' }),
    });
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: { id: 40, data: expect.objectContaining({ global: { old: true, docs: true } }) },
    });
    expect(files.get(globalPath)).toContain('// preserve me');
    expect(files.get(globalPath)).toContain('keep/model');
    expect(files.get(globalPath)).not.toContain('do/not/import');
    expect(files.get(globalPath)).toContain('"old"');
    expect(files.get('/repo/opencode.json')).toBe(projectRaw);
  });

  it('keeps an existing legacy file in its original format on API 2', async () => {
    const files = new Map([
      ['/repo/opencode.json', '{"mcp":{"old":{"type":"local","command":["old"]}}}'],
    ]);
    mockFiles(files);
    await request({
      scope: 'project',
      json: JSON.stringify({ docs: { ...remote, disabled: true } }),
    });
    expect(JSON.parse(files.get('/repo/opencode.json')!).mcp).toEqual({
      old: { type: 'local', command: ['old'] },
      docs: { ...remote, enabled: false },
    });
  });

  it('requires a name for a bare server and accepts it when supplied', async () => {
    const files = new Map<string, string>();
    mockFiles(files);
    expect(await request({ scope: 'project', json: JSON.stringify(remote) })).toContainEqual({
      type: 'api/response',
      payload: { id: 40, error: expect.stringContaining('Enter a name') },
    });
    expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
    await request({ scope: 'project', json: JSON.stringify(remote), name: 'docs' });
    expect(files.get('/repo/opencode.json')).toContain('"docs"');
  });

  it('rejects an entire batch if a name is already configured', async () => {
    const raw = JSON.stringify({ mcp: { servers: { docs: remote } } });
    const files = new Map([['/repo/opencode.json', raw]]);
    mockFiles(files);
    expect(
      await request({ scope: 'project', json: JSON.stringify({ new: remote, docs: remote }) })
    ).toContainEqual({
      type: 'api/response',
      payload: { id: 40, error: expect.stringContaining('already configured') },
    });
    expect(files.get('/repo/opencode.json')).toBe(raw);
    expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
  });

  it('does not overwrite unsaved or concurrently changed configuration', async () => {
    const files = new Map([['/repo/opencode.json', '{}']]);
    mockFiles(files);
    vscodeMock.workspace.textDocuments = [
      {
        isDirty: true,
        uri: { fsPath: '/repo/opencode.json', toString: () => '/repo/opencode.json' },
      },
    ];
    expect(
      await request({ scope: 'project', json: JSON.stringify({ docs: remote }) })
    ).toContainEqual({
      type: 'api/response',
      payload: { id: 40, error: expect.stringContaining('unsaved changes') },
    });
    vscodeMock.workspace.textDocuments = [];
    vscodeMock.workspace.fs.stat
      .mockResolvedValueOnce({ mtime: 1, size: 2 })
      .mockResolvedValueOnce({ mtime: 2, size: 5 });
    expect(
      await request({ scope: 'project', json: JSON.stringify({ docs: remote }) })
    ).toContainEqual({
      type: 'api/response',
      payload: { id: 40, error: expect.stringContaining('changed while adding') },
    });
    expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
  });

  it('opens existing invalid JSON in the editor without attempting to parse or overwrite it', async () => {
    const path = getOpenCodeConfigPaths()[2]!;
    const files = new Map([[path, '{ broken JSON']]);
    mockFiles(files);
    expect(await request({ scope: 'global' }, 2, true)).toContainEqual({
      type: 'api/response',
      payload: { id: 40, data: true },
    });
    expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith(
      expect.objectContaining({ fsPath: path })
    );
    expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
  });

  it('creates a schema-only project config when opening it for the first time', async () => {
    const files = new Map<string, string>();
    mockFiles(files);
    await request({ scope: 'project' }, 2, true);
    expect(JSON.parse(files.get('/repo/opencode.json')!)).toEqual({
      $schema: 'https://opencode.ai/config.json',
    });
    expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith(
      expect.objectContaining({ fsPath: '/repo/opencode.json' })
    );
  });

  it.each([false, true])(
    'does not edit or open local config for an attached server, open=%s',
    async (open) => {
      mockFiles(new Map());
      expect(
        await request({ scope: 'global', json: JSON.stringify({ docs: remote }) }, 2, open, true)
      ).toContainEqual({ type: 'api/response', payload: { id: 40, error: expect.any(String) } });
      expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
      expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
    }
  );
});

describe('MCP and skill definitions', () => {
  const docs = { type: 'local', command: ['docs'] };
  const other = { type: 'local', command: ['other'] };
  const projectPath = '/repo/opencode.json';
  const globalPath = getOpenCodeConfigPaths()[1]!;

  function config(
    apiVersion: 1 | 2,
    servers: Record<string, { command?: readonly string[]; enabled?: boolean; disabled?: boolean }>
  ) {
    return JSON.stringify({ mcp: apiVersion === 2 ? { servers } : servers }, null, 2);
  }

  async function send(
    method: string,
    path: string,
    body: { scope?: string; name?: string; id?: string; path?: string },
    options: Parameters<typeof createServer>[0] = { apiVersion: 2 },
    skills: unknown[] = []
  ) {
    const server = createServer(options);
    server.request.mockImplementation(async (_method: string, requestPath: string) =>
      requestPath.startsWith('/skill') ? skills : undefined
    );
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 70, method, path, body },
    });
    return posted;
  }

  function deleteServer(
    scope: string,
    name = 'docs',
    options?: Parameters<typeof createServer>[0]
  ) {
    return send('DELETE', '/varro/mcp-config', { scope, name }, options);
  }

  function response(value: { data: unknown } | { error: unknown }) {
    return { type: 'api/response', payload: { id: 70, ...value } };
  }

  function confirmation() {
    return vscodeMock.window.showWarningMessage.mock.calls[0];
  }

  it.each([
    [1, 'global', globalPath],
    [2, 'global', globalPath],
    [2, 'project', projectPath],
  ] as const)(
    'opens a server definition on API %s from %s at its entry',
    async (apiVersion, scope, path) => {
      const raw = config(apiVersion, { other, docs });
      mockConfigFiles(
        new Map([
          [globalPath, raw],
          [projectPath, raw],
        ])
      );
      const document = { getText: () => raw, positionAt: (offset: number) => offset };
      vscodeMock.workspace.openTextDocument.mockResolvedValue(document);
      expect(
        await send('POST', '/varro/mcp-config/open', { scope, name: 'docs' }, { apiVersion })
      ).toContainEqual(response({ data: true }));
      expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith(
        expect.objectContaining({ fsPath: path })
      );
      const start = raw.indexOf('"docs": {');
      expect(vscodeMock.window.showTextDocument).toHaveBeenCalledWith(document, {
        preview: false,
        selection: { start, end: start },
      });
    }
  );

  it('opens the project definition when the server is not global, and reports a missing one', async () => {
    const raw = config(2, { docs });
    mockConfigFiles(new Map([[projectPath, raw]]));
    vscodeMock.workspace.openTextDocument.mockResolvedValue({
      getText: () => raw,
      positionAt: (offset: number) => offset,
    });
    await send('POST', '/varro/mcp-config/open', { scope: 'global', name: 'docs' });
    expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith(
      expect.objectContaining({ fsPath: projectPath })
    );
    expect(
      await send('POST', '/varro/mcp-config/open', { scope: 'global', name: 'plugin' })
    ).toContainEqual(response({ error: expect.stringContaining('is not defined') }));
  });

  it('changes nothing until the deletion is confirmed', async () => {
    mockConfigFiles(new Map([[globalPath, config(2, { docs })]]));
    expect(await deleteServer('global')).toContainEqual(response({ data: null }));
    expect(confirmation()?.[0]).toContain('from your global configuration');
    expect(confirmation()?.[1]).toEqual({
      modal: true,
      detail: expect.stringContaining(globalPath),
    });
    expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
  });

  it.each([
    [1, { enabled: false }],
    [2, { ...docs, disabled: true }],
  ] as const)(
    'deletes a global server and its on/off project override on API %s',
    async (apiVersion, override) => {
      const files = new Map([
        [
          globalPath,
          `{ // keep me\n "mcp": ${JSON.stringify(apiVersion === 2 ? { servers: { docs, other } } : { docs, other })} }`,
        ],
        [projectPath, config(apiVersion, { docs: override })],
      ]);
      mockConfigFiles(files);
      vscodeMock.window.showWarningMessage.mockResolvedValue('Delete');
      expect(await deleteServer('global', 'docs', { apiVersion })).toContainEqual(
        response({
          data: {
            global: { other: true },
            project: {},
            effective: { other: true },
            editable: true,
          },
        })
      );
      expect(files.get(globalPath)).toContain('// keep me');
      expect(files.get(projectPath)).not.toContain('docs');
    }
  );

  it('keeps a project server with its own connection when its global one is deleted', async () => {
    const project = config(2, { docs: { ...docs, command: ['project-docs'] } });
    const files = new Map([
      [globalPath, config(2, { docs })],
      [projectPath, project],
    ]);
    mockConfigFiles(files);
    vscodeMock.window.showWarningMessage.mockResolvedValue('Delete');
    await deleteServer('global');
    expect(files.get(globalPath)).not.toContain('docs');
    expect(files.get(projectPath)).toBe(project);
    expect(confirmation()?.[1]).toEqual(
      expect.objectContaining({
        detail: expect.stringContaining('This project keeps its own configuration'),
      })
    );
  });

  it('deletes only the project entry when a global server exists', async () => {
    const global = config(2, { docs });
    const files = new Map([
      [globalPath, global],
      [projectPath, config(2, { docs: { ...docs, disabled: true } })],
    ]);
    mockConfigFiles(files);
    vscodeMock.window.showWarningMessage.mockResolvedValue('Delete');
    await deleteServer('project');
    expect(files.get(globalPath)).toBe(global);
    expect(files.get(projectPath)).not.toContain('docs');
  });

  it('refuses to delete from unsaved, changed, or attached configuration', async () => {
    const files = new Map([[projectPath, config(2, { docs })]]);
    mockConfigFiles(files);
    vscodeMock.workspace.textDocuments = [
      { isDirty: true, uri: { fsPath: projectPath, toString: () => projectPath } },
    ];
    expect(await deleteServer('project')).toContainEqual(
      response({ error: expect.stringContaining('unsaved changes') })
    );
    expect(vscodeMock.window.showWarningMessage).not.toHaveBeenCalled();
    vscodeMock.workspace.textDocuments = [];
    vscodeMock.window.showWarningMessage.mockImplementation(async () => {
      files.set(projectPath, config(2, { docs: other }));
      return 'Delete';
    });
    expect(await deleteServer('project')).toContainEqual(
      response({ error: expect.stringContaining('changed while deleting') })
    );
    expect(
      await deleteServer('project', 'docs', { apiVersion: 2, isAttachOnly: true })
    ).toContainEqual(response({ error: expect.stringContaining('attach-only') }));
    expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
  });

  const review = { id: 'review', name: 'Review', path: '/skills/review/SKILL.md' };

  function deleteSkill(
    id: string,
    skills: unknown[],
    options?: Parameters<typeof createServer>[0]
  ) {
    return send('DELETE', '/varro/skill', { id, path: '/etc' }, options, skills);
  }

  it.each([
    ['a skill folder', 2, review, '/skills/review'],
    ['a V1 skill', 1, { name: 'review', location: review.path }, '/skills/review'],
    ['a flat skill file', 2, { id: 'review', path: '/skills/review.md' }, '/skills/review.md'],
    ['a skills root', 2, { id: 'review', path: '/my/skills/SKILL.md' }, '/my/skills/SKILL.md'],
    ['a project root', 2, { id: 'review', path: '/repo/SKILL.md' }, '/repo/SKILL.md'],
  ] as const)('moves %s to the Trash', async (_label, apiVersion, skill, target) => {
    vscodeMock.window.showWarningMessage.mockResolvedValue('Move to Trash');
    expect(await deleteSkill('review', [skill], { apiVersion })).toContainEqual(
      response({ data: true })
    );
    expect(confirmation()?.[1]).toEqual({
      modal: true,
      detail: expect.stringContaining(`:\n${target}`),
    });
    expect(vscodeMock.workspace.fs.delete).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ fsPath: target }),
      { recursive: target === '/skills/review', useTrash: true }
    );
  });

  it('never deletes a folder that also contains another skill', async () => {
    vscodeMock.window.showWarningMessage.mockResolvedValue('Move to Trash');
    await deleteSkill('review', [review, { id: 'nested', path: '/skills/review/nested/SKILL.md' }]);
    expect(vscodeMock.workspace.fs.delete).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ fsPath: review.path }),
      { recursive: false, useTrash: true }
    );
  });

  it('keeps the skill when the user cancels', async () => {
    expect(await deleteSkill('review', [review])).toContainEqual(response({ data: false }));
    expect(vscodeMock.workspace.fs.delete).not.toHaveBeenCalled();
  });

  it('asks again before deleting permanently when there is no Trash', async () => {
    vscodeMock.workspace.fs.delete.mockRejectedValueOnce(new Error('No Trash'));
    vscodeMock.window.showWarningMessage.mockResolvedValueOnce('Move to Trash');
    expect(await deleteSkill('review', [review])).toContainEqual(response({ data: false }));
    expect(vscodeMock.workspace.fs.delete).toHaveBeenCalledTimes(1);

    vscodeMock.workspace.fs.delete.mockRejectedValueOnce(new Error('No Trash'));
    vscodeMock.window.showWarningMessage
      .mockResolvedValueOnce('Move to Trash')
      .mockResolvedValueOnce('Delete Permanently');
    expect(await deleteSkill('review', [review])).toContainEqual(response({ data: true }));
    expect(vscodeMock.workspace.fs.delete).toHaveBeenLastCalledWith(
      expect.objectContaining({ fsPath: '/skills/review' }),
      { recursive: true, useTrash: false }
    );
  });

  it.each([
    ['built-in', { id: 'review', path: 'skill://opencode/SKILL.md' }, 'no local file'],
    [
      'downloaded',
      { id: 'review', path: '/home/me/.cache/opencode/skills/abc/review/SKILL.md' },
      'downloads skill',
    ],
    ['unknown', { id: 'different', path: review.path }, 'no longer available'],
  ])('refuses to delete a %s skill', async (_label, skill, message) => {
    expect(await deleteSkill('review', [skill])).toContainEqual(
      response({ error: expect.stringContaining(message) })
    );
    expect(vscodeMock.window.showWarningMessage).not.toHaveBeenCalled();
    expect(vscodeMock.workspace.fs.delete).not.toHaveBeenCalled();
  });

  it('refuses to delete a skill for an attached server', async () => {
    expect(
      await deleteSkill('review', [review], { apiVersion: 2, isAttachOnly: true })
    ).toContainEqual(response({ error: expect.stringContaining('managed elsewhere') }));
    expect(vscodeMock.workspace.fs.delete).not.toHaveBeenCalled();
  });
});
