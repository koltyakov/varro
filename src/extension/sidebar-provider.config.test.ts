/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- SAFETY: These tests inspect controlled private configuration state on the provider fixture. */
import { basename, dirname } from 'node:path';
import { parse } from 'jsonc-parser';
import { describe, expect, it, vi } from 'vitest';
import {
  attachTestView,
  createServer,
  createSidebarProviderInstance,
  getConfigurationValue,
  getVscodeMock,
} from './sidebar-provider.test-support';
import { getOpenCodeConfigPaths } from './open-code-process';

const vscodeMock = getVscodeMock();

/** Serves an empty global config that is dirty in an editor or whose stat changes between reads. */
function mockGlobalConfigConflict(conflict: 'dirty' | 'concurrent') {
  const globalPath = getOpenCodeConfigPaths()[1]!;
  vscodeMock.workspace.fs.readFile.mockImplementation(async (uri: { fsPath: string }) => {
    if (uri.fsPath === globalPath) return new TextEncoder().encode('{}');
    throw { code: 'FileNotFound' };
  });
  if (conflict === 'dirty')
    vscodeMock.workspace.textDocuments = [
      { isDirty: true, uri: { fsPath: globalPath, toString: () => globalPath } },
    ];
  else {
    vscodeMock.workspace.fs.stat.mockResolvedValueOnce({ mtime: 1, size: 2, type: 0, ctime: 0 });
    vscodeMock.workspace.fs.stat.mockResolvedValueOnce({ mtime: 2, size: 2, type: 0, ctime: 0 });
  }
}

describe('SidebarProvider local config routing', () => {
  it('preserves inline native entries when adding the missing config schema', async () => {
    const baseline = '{ "action": "shell", "resource": "*", "effect": "ask" }';
    let raw = `{"permissions":[${baseline}]}`;
    vscodeMock.workspace.fs.readFile.mockImplementation(async (uri: { fsPath: string }) => {
      if (uri.fsPath !== '/repo/opencode.json') throw { code: 'FileNotFound' };
      return new TextEncoder().encode(raw);
    });
    vscodeMock.workspace.fs.stat.mockRejectedValue({ code: 'FileNotFound' });
    vscodeMock.workspace.fs.writeFile.mockImplementation(async (_uri, bytes) => {
      raw = new TextDecoder().decode(bytes);
    });
    const { provider } = await createSidebarProviderInstance({
      server: createServer({ apiVersion: 2 }),
    });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 997,
        method: 'POST',
        path: '/varro/opencode-config/permissions',
        body: {
          rules: [
            { permission: 'bash', pattern: '*', action: 'ask' },
            { permission: 'webfetch', pattern: 'https://example.com/*', action: 'allow' },
          ],
        },
      },
    });
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 997,
        data: expect.objectContaining({ projectRules: expect.any(Array) }),
      },
    });
    expect(raw).toContain(baseline);
    expect(parse(raw)).toEqual({
      $schema: 'https://opencode.ai/config.json',
      permissions: [
        { action: 'shell', resource: '*', effect: 'ask' },
        { action: 'webfetch', resource: 'https://example.com/*', effect: 'allow' },
      ],
    });
  });

  it.each(['project', 'global'] as const)(
    'preserves compact %s permission entries through approval and panel edits',
    async (scope) => {
      const path =
        scope === 'project'
          ? '/repo/opencode.jsonc'
          : getOpenCodeConfigPaths().find((candidate) => basename(candidate) === 'opencode.json')!;
      const baseline = '    { "action": "shell", "resource": "*", "effect": "ask" }';
      let raw = `{\n  // unrelated settings\n  "model": "fixture/existing",\n  "permissions": [\n    // baseline permission\n${baseline} // keep attached\n  ]\n}\n`;
      vscodeMock.workspace.fs.readFile.mockImplementation(async (uri: { fsPath: string }) => {
        if (uri.fsPath !== path) throw { code: 'FileNotFound' };
        return new TextEncoder().encode(raw);
      });
      vscodeMock.workspace.fs.stat.mockRejectedValue({ code: 'FileNotFound' });
      vscodeMock.workspace.fs.writeFile.mockImplementation(async (_uri, bytes) => {
        raw = new TextDecoder().decode(bytes);
      });
      const request = vi.fn(async (_method: string, route: string) => {
        if (route.startsWith('/session/session-1'))
          return { id: 'session-1', projectID: 'project-1', directory: '/repo' };
        if (route === '/permission')
          return [
            {
              id: 'perm-1',
              sessionID: 'session-1',
              permission: 'webfetch',
              always: ['*'],
            },
          ];
        return undefined;
      });
      const { provider } = await createSidebarProviderInstance({
        server: createServer({ apiVersion: 2, request }),
      });
      const { posted } = attachTestView(provider);
      await provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 994,
          method: 'POST',
          path: `/varro/permission/${scope}-allow`,
          body: {
            sessionId: 'session-1',
            permissionId: 'perm-1',
            patterns: ['https://example.com/*'],
          },
        },
      });
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: {
          id: 994,
          data: { permission: 'webfetch', patterns: ['https://example.com/*'] },
        },
      });
      expect(raw).toContain(`${baseline}, // keep attached`);
      expect(raw).toContain(
        '    { "action": "webfetch", "resource": "https://example.com/*", "effect": "allow" }'
      );

      const panelPath = `/varro/opencode-config/${scope === 'global' ? 'global-permissions' : 'permissions'}`;
      await provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 995,
          method: 'POST',
          path: panelPath,
          body: {
            rules: [
              { permission: 'bash', pattern: '*', action: 'ask' },
              { permission: 'webfetch', pattern: 'https://example.com/exact', action: 'allow' },
            ],
          },
        },
      });
      expect(raw).toContain(`${baseline}, // keep attached`);
      expect(raw).toContain(
        '    { "action": "webfetch", "resource": "https://example.com/exact", "effect": "allow" }'
      );
      await provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 996,
          method: 'POST',
          path: panelPath,
          body: { rules: [{ permission: 'bash', pattern: '*', action: 'ask' }] },
        },
      });
      expect(raw).toContain(baseline);
      expect(raw).toContain('// unrelated settings');
      expect(raw).toContain('// baseline permission');
      expect(parse(raw).permissions).toEqual([{ action: 'shell', resource: '*', effect: 'ask' }]);
      expect(
        vscodeMock.workspace.fs.writeFile.mock.calls.every(([uri]) => uri.fsPath === path)
      ).toBe(true);
      expect(request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    }
  );

  it.each(['dirty', 'concurrent'] as const)(
    'rejects global permission edits when the config is %s',
    async (conflict) => {
      mockGlobalConfigConflict(conflict);
      const { provider } = await createSidebarProviderInstance({
        server: createServer({ apiVersion: 2 }),
      });
      const { posted } = attachTestView(provider);
      await provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 993,
          method: 'POST',
          path: '/varro/opencode-config/global-permissions',
          body: { rules: [] },
        },
      });
      expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: {
          id: 993,
          error: expect.stringContaining(
            conflict === 'dirty' ? 'has unsaved changes' : 'changed while updating'
          ),
        },
      });
    }
  );

  it('saves reviewed global WebFetch patterns without touching project config or replying always', async () => {
    const globalPath = getOpenCodeConfigPaths().find((path) => basename(path) === 'opencode.json')!;
    let raw = '{\n // keep provider settings\n "model": "fixture/existing", "permissions": []\n}';
    vscodeMock.workspace.fs.readFile.mockImplementation(async (uri: { fsPath: string }) => {
      if (uri.fsPath !== globalPath) throw { code: 'FileNotFound' };
      return new TextEncoder().encode(raw);
    });
    vscodeMock.workspace.fs.stat.mockRejectedValue({ code: 'FileNotFound' });
    vscodeMock.workspace.fs.writeFile.mockImplementation(async (_uri, bytes) => {
      raw = new TextDecoder().decode(bytes);
    });
    const request = vi.fn(async (_method: string, path: string) => {
      if (path.startsWith('/session/session-1'))
        return { id: 'session-1', projectID: 'project-1', directory: '/repo' };
      if (path === '/permission')
        return [{ id: 'perm-1', sessionID: 'session-1', permission: 'webfetch', always: ['*'] }];
      return undefined;
    });
    const { provider } = await createSidebarProviderInstance({
      server: createServer({ apiVersion: 2, request }),
    });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 990,
        method: 'POST',
        path: '/varro/permission/global-allow',
        body: {
          sessionId: 'session-1',
          permissionId: 'perm-1',
          patterns: ['https://example.com/*'],
        },
      },
    });
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: { id: 990, data: { permission: 'webfetch', patterns: ['https://example.com/*'] } },
    });
    expect(raw).toContain('// keep provider settings');
    expect(raw).toContain('fixture/existing');
    expect(raw).toContain('https://example.com/*');
    expect(
      vscodeMock.workspace.fs.writeFile.mock.calls.every(([uri]) => uri.fsPath === globalPath)
    ).toBe(true);
    expect(request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 991,
        method: 'POST',
        path: '/varro/opencode-config/global-permissions',
        body: { rules: [] },
      },
    });
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: { id: 991, data: { targetPath: globalPath, rules: [], supportsPatterns: true } },
    });
    expect(raw).not.toContain('https://example.com/*');
    expect(raw).toContain('// keep provider settings');
  });

  it.each([1, 2] as const)(
    'rejects global config writes in attach-only mode on V%s',
    async (apiVersion) => {
      const { provider } = await createSidebarProviderInstance({
        server: createServer({ apiVersion, isAttachOnly: true }),
      });
      const { posted } = attachTestView(provider);
      vscodeMock.workspace.fs.writeFile.mockClear();
      await provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 992,
          method: 'POST',
          path: '/varro/opencode-config/global-permissions',
          body: { rules: [] },
        },
      });
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: { id: 992, error: expect.stringContaining('attach-only') },
      });
      expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
    }
  );

  describe.each([1, 2] as const)('permission config syntax on V%s', (apiVersion) => {
    it.each(['missing', 'empty', 'unrelated', 'legacy', 'native'] as const)(
      'uses the expected syntax for project approval with %s config',
      async (kind) => {
        const existing =
          kind === 'missing'
            ? undefined
            : JSON.stringify(
                kind === 'empty'
                  ? {}
                  : kind === 'legacy'
                    ? { permission: { bash: { '*': 'ask' } } }
                    : kind === 'native'
                      ? { permissions: [{ action: 'shell', resource: '*', effect: 'ask' }] }
                      : { model: 'openai/existing' }
              );
        vscodeMock.workspace.fs.readFile.mockImplementation(async (uri: { fsPath: string }) => {
          if (uri.fsPath !== '/repo/opencode.json' || existing === undefined)
            throw { code: 'FileNotFound' };
          return new TextEncoder().encode(existing);
        });
        vscodeMock.workspace.fs.stat.mockRejectedValue({ code: 'FileNotFound' });
        const { provider } = await createSidebarProviderInstance({
          server: createServer({
            apiVersion,
            request: vi.fn(async (_method: string, path: string) => {
              if (path.startsWith('/session/session-1'))
                return { id: 'session-1', projectID: 'project-1', directory: '/repo' };
              if (path === '/permission')
                return [
                  { id: 'perm-1', sessionID: 'session-1', permission: 'bash', always: ['echo *'] },
                ];
              return undefined;
            }),
          }),
        });
        const { posted } = attachTestView(provider);
        await provider.handleMessage({
          type: 'api/request',
          payload: {
            id: 960,
            method: 'POST',
            path: '/varro/permission/project-allow',
            body: { sessionId: 'session-1', permissionId: 'perm-1' },
          },
        });

        expect(posted).toContainEqual({
          type: 'api/response',
          payload: { id: 960, data: { permission: 'bash', patterns: ['echo *'] } },
        });
        const [uri, bytes] = vscodeMock.workspace.fs.writeFile.mock.lastCall as unknown as [
          { fsPath: string },
          Uint8Array,
        ];
        expect(uri.fsPath).toBe('/repo/opencode.json');
        const native = kind === 'native' || (apiVersion === 2 && kind !== 'legacy');
        expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual({
          ...JSON.parse(existing ?? '{}'),
          $schema: 'https://opencode.ai/config.json',
          ...(native
            ? {
                permissions: [
                  ...(kind === 'native' ? [{ action: 'shell', resource: '*', effect: 'ask' }] : []),
                  { action: 'shell', resource: 'echo *', effect: 'allow' },
                ],
              }
            : {
                permission: {
                  bash:
                    kind === 'legacy' ? { '*': 'ask', 'echo *': 'allow' } : { 'echo *': 'allow' },
                },
              }),
        });
      }
    );

    it.each(['missing', 'empty', 'unrelated', 'legacy', 'native'] as const)(
      'uses the expected syntax for panel writes with %s config',
      async (kind) => {
        const existing =
          kind === 'missing'
            ? undefined
            : JSON.stringify(
                kind === 'empty'
                  ? {}
                  : kind === 'legacy'
                    ? { permission: { bash: 'ask' } }
                    : kind === 'native'
                      ? { permissions: [] }
                      : { model: 'openai/existing' }
              );
        let raw = existing;
        vscodeMock.workspace.fs.readFile.mockImplementation(async (uri: { fsPath: string }) => {
          if (uri.fsPath !== '/repo/opencode.json' || raw === undefined)
            throw { code: 'FileNotFound' };
          return new TextEncoder().encode(raw);
        });
        vscodeMock.workspace.fs.writeFile.mockImplementation(async (_uri, bytes) => {
          raw = new TextDecoder().decode(bytes);
        });
        vscodeMock.workspace.fs.stat.mockRejectedValue({ code: 'FileNotFound' });
        const { provider } = await createSidebarProviderInstance({
          server: createServer({ apiVersion }),
        });
        const { posted } = attachTestView(provider);
        const rules = [
          { permission: 'bash', pattern: '*', action: 'ask' },
          { permission: 'bash', pattern: 'echo *', action: 'allow' },
          { permission: 'task', pattern: 'explore', action: 'deny' },
          { permission: 'webfetch', pattern: '*', action: 'allow' },
        ];
        await provider.handleMessage({
          type: 'api/request',
          payload: {
            id: 961,
            method: 'POST',
            path: '/varro/opencode-config/permissions',
            body: { rules },
          },
        });

        const native = kind === 'native' || (apiVersion === 2 && kind !== 'legacy');
        expect(JSON.parse(raw!)).toEqual({
          ...JSON.parse(existing ?? '{}'),
          $schema: 'https://opencode.ai/config.json',
          ...(native
            ? {
                permissions: [
                  { action: 'shell', resource: '*', effect: 'ask' },
                  { action: 'shell', resource: 'echo *', effect: 'allow' },
                  { action: 'subagent', resource: 'explore', effect: 'deny' },
                  { action: 'webfetch', resource: '*', effect: 'allow' },
                ],
              }
            : {
                permission: {
                  bash: { '*': 'ask', 'echo *': 'allow' },
                  task: { explore: 'deny' },
                  webfetch: 'allow',
                },
              }),
        });
        expect(posted).toContainEqual({
          type: 'api/response',
          payload: { id: 961, data: expect.objectContaining({ projectRules: rules }) },
        });
      }
    );
  });

  it('creates a global vision agent when no OpenCode configuration exists', async () => {
    const globalPath = getOpenCodeConfigPaths()[1]!;
    vscodeMock.workspace.fs.readFile.mockRejectedValue({ code: 'FileNotFound' });
    vscodeMock.workspace.fs.stat.mockRejectedValue({ code: 'FileNotFound' });
    const { provider } = await createSidebarProviderInstance({
      server: createServer({ apiVersion: 2 }),
    });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 955,
        method: 'POST',
        path: '/varro/opencode-config/model-routing',
        body: { target: 'agent', agentName: 'vision', providerID: 'openai', modelID: 'viewer' },
      },
    });
    const [uri, bytes] = vscodeMock.workspace.fs.writeFile.mock.lastCall as unknown as [
      { fsPath: string },
      Uint8Array,
    ];
    expect(uri.fsPath).toBe(globalPath);
    expect(vscodeMock.workspace.fs.createDirectory).toHaveBeenCalledWith(
      expect.objectContaining({ fsPath: dirname(globalPath) })
    );
    expect(JSON.parse(new TextDecoder().decode(bytes))).toMatchObject({
      $schema: 'https://opencode.ai/config.json',
      agents: {
        vision: {
          mode: 'subagent',
          model: 'openai/viewer',
          permissions: [
            { action: 'read', resource: '*', effect: 'allow' },
            { action: 'edit', resource: '*', effect: 'deny' },
            { action: 'shell', resource: '*', effect: 'deny' },
          ],
        },
      },
    });
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 955,
        data: expect.objectContaining({
          globalVisionModel: { providerID: 'openai', modelID: 'viewer' },
        }),
      },
    });
  });

  it('preserves inherited custom vision settings and an explicit project override during a global assignment', async () => {
    const globalPath = getOpenCodeConfigPaths()[1]!;
    const targetPath = getOpenCodeConfigPaths()[2]!;
    const global = {
      agent: {
        vision: {
          description: 'Custom image reviewer',
          mode: 'all',
          prompt: 'Custom instructions',
          permission: { read: 'ask', edit: 'deny', bash: 'deny' },
          model: 'openai/old-viewer',
        },
      },
    };
    const project = {
      agent: { vision: { model: 'openai/project-viewer' } },
      small_model: 'openai/small',
    };
    const files = new Map([
      [globalPath, JSON.stringify(global)],
      [targetPath, JSON.stringify({ theme: 'system' })],
      ['/repo/opencode.json', JSON.stringify(project)],
    ]);
    vscodeMock.workspace.fs.readFile.mockImplementation(async (uri: { fsPath: string }) => {
      const raw = files.get(uri.fsPath);
      if (raw === undefined) throw { code: 'FileNotFound' };
      return new TextEncoder().encode(raw);
    });
    const { provider } = await createSidebarProviderInstance({
      server: createServer({ apiVersion: 2 }),
    });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 956,
        method: 'POST',
        path: '/varro/opencode-config/model-routing',
        body: { target: 'agent', agentName: 'vision', providerID: 'openai', modelID: 'new-viewer' },
      },
    });
    const [uri, bytes] = vscodeMock.workspace.fs.writeFile.mock.lastCall as unknown as [
      { fsPath: string },
      Uint8Array,
    ];
    expect(uri.fsPath).toBe(targetPath);
    expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual({
      $schema: 'https://opencode.ai/config.json',
      theme: 'system',
      agents: { vision: { model: 'openai/new-viewer' } },
    });
    expect(vscodeMock.workspace.fs.writeFile).toHaveBeenCalledTimes(1);
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 956,
        data: expect.objectContaining({
          smallModel: { providerID: 'openai', modelID: 'small' },
          agentModels: { vision: { providerID: 'openai', modelID: 'project-viewer' } },
          globalVisionModel: { providerID: 'openai', modelID: 'new-viewer' },
        }),
      },
    });
  });

  it.each([1, 2] as const)(
    'includes inherited global model tags on v%s while preserving project overrides',
    async (apiVersion) => {
      const globalPath = getOpenCodeConfigPaths()[1]!;
      const files = new Map([
        [
          globalPath,
          JSON.stringify({
            small_model: 'openai/global-small',
            agents: {
              general: { model: 'openai/global-general' },
              vision: { mode: 'subagent', model: 'openai/global-vision' },
            },
          }),
        ],
        [
          '/repo/opencode.json',
          JSON.stringify({
            small_model: 'openai/project-small',
            agent: { general: { model: 'openai/project-general' } },
          }),
        ],
      ]);
      vscodeMock.workspace.fs.readFile.mockImplementation(async (uri: { fsPath: string }) => {
        const raw = files.get(uri.fsPath);
        if (raw === undefined) throw { code: 'FileNotFound' };
        return new TextEncoder().encode(raw);
      });
      const { provider } = await createSidebarProviderInstance({
        server: createServer({ apiVersion }),
      });
      const { posted } = attachTestView(provider);
      await provider.handleMessage({
        type: 'api/request',
        payload: { id: 950, method: 'GET', path: '/varro/opencode-config' },
      });
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: {
          id: 950,
          data: expect.objectContaining({
            smallModel: { providerID: 'openai', modelID: 'project-small' },
            agentModels: {
              general: { providerID: 'openai', modelID: 'project-general' },
              vision: { providerID: 'openai', modelID: 'global-vision' },
            },
          }),
        },
      });
    }
  );

  it.each([1, 2] as const)(
    'saves vision globally on v%s and makes it visible to a sibling workspace',
    async (apiVersion) => {
      const globalPath = getOpenCodeConfigPaths()[1]!;
      const files = new Map([
        [globalPath, '// Keep global settings\n' + JSON.stringify({ model: 'openai/default' })],
        ['/repo/opencode.json', JSON.stringify({ small_model: 'openai/project-small' })],
      ]);
      vscodeMock.workspace.fs.readFile.mockImplementation(async (uri: { fsPath: string }) => {
        const raw = files.get(uri.fsPath);
        if (raw === undefined) throw { code: 'FileNotFound' };
        return new TextEncoder().encode(raw);
      });
      vscodeMock.workspace.fs.writeFile.mockImplementation(async (...args: unknown[]) => {
        const [uri, bytes] = args as [{ fsPath: string }, Uint8Array];
        files.set(uri.fsPath, new TextDecoder().decode(bytes));
      });
      const server = createServer({
        apiVersion,
        request: vi.fn(async (_method: string, path: string) =>
          path === '/session/status' ? {} : []
        ),
      });
      const { provider } = await createSidebarProviderInstance({ server });
      await provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 951,
          method: 'POST',
          path: '/varro/opencode-config/model-routing',
          body: { target: 'agent', agentName: 'vision', providerID: 'openai', modelID: 'viewer' },
        },
      });
      expect(vscodeMock.workspace.fs.writeFile).toHaveBeenCalledTimes(1);
      const writeArgs = vscodeMock.workspace.fs.writeFile.mock.calls[0] as unknown[] | undefined;
      expect(writeArgs?.[0]).toEqual(expect.objectContaining({ fsPath: globalPath }));
      expect(files.get(globalPath)).toContain('// Keep global settings');
      expect(files.get(globalPath)).toContain('"mode": "subagent"');
      expect(files.get(globalPath)).toContain(apiVersion === 2 ? '"system"' : '"prompt"');
      expect(files.get('/repo/opencode.json')).toBe(
        JSON.stringify({ small_model: 'openai/project-small' })
      );
      expect(server.request).toHaveBeenCalledWith('POST', '/global/dispose');

      const { provider: sibling } = await createSidebarProviderInstance({
        contextProvider: {
          context: {
            workspacePath: '/sibling',
            activeFile: null,
            selection: null,
            diagnostics: [],
          },
          getOpenWorkspaceRoot: vi.fn(() => '/sibling'),
          readFile: vi.fn(),
          terminalSelection: null,
          clearTerminalSelection: vi.fn(),
          openPath: vi.fn(),
          selectWorkspace: vi.fn(async () => {}),
        },
        server: createServer({ apiVersion }),
      });
      const { posted } = attachTestView(sibling);
      await sibling.handleMessage({
        type: 'api/request',
        payload: { id: 952, method: 'GET', path: '/varro/opencode-config' },
      });
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: {
          id: 952,
          data: expect.objectContaining({
            smallModel: null,
            agentModels: { vision: { providerID: 'openai', modelID: 'viewer' } },
          }),
        },
      });
    }
  );

  it('unsets only the global vision model and preserves the agent and project configuration', async () => {
    const globalPath = getOpenCodeConfigPaths()[2]!;
    const original = {
      agents: {
        vision: { mode: 'subagent', system: 'Custom instructions', model: 'openai/viewer' },
      },
    };
    vscodeMock.workspace.fs.readFile.mockImplementation(async (uri: { fsPath: string }) => {
      if (uri.fsPath === globalPath) return new TextEncoder().encode(JSON.stringify(original));
      if (uri.fsPath === '/repo/opencode.json')
        return new TextEncoder().encode(JSON.stringify({ small_model: 'openai/small' }));
      throw { code: 'FileNotFound' };
    });
    const { provider } = await createSidebarProviderInstance({
      server: createServer({ apiVersion: 2 }),
    });
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 953,
        method: 'POST',
        path: '/varro/opencode-config/model-routing',
        body: {
          target: 'agent',
          agentName: 'vision',
          providerID: 'openai',
          modelID: 'viewer',
          unset: true,
        },
      },
    });
    const [uri, bytes] = vscodeMock.workspace.fs.writeFile.mock.lastCall as unknown as [
      { fsPath: string },
      Uint8Array,
    ];
    expect(uri.fsPath).toBe(globalPath);
    expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual({
      agents: { vision: { mode: 'subagent', system: 'Custom instructions' } },
    });
  });

  it.each(['dirty', 'concurrent'] as const)(
    'rejects a global vision update when the config is %s',
    async (conflict) => {
      mockGlobalConfigConflict(conflict);
      const { provider } = await createSidebarProviderInstance();
      const { posted } = attachTestView(provider);
      await provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 954,
          method: 'POST',
          path: '/varro/opencode-config/model-routing',
          body: { target: 'agent', agentName: 'vision', providerID: 'openai', modelID: 'viewer' },
        },
      });
      expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: {
          id: 954,
          error: expect.stringContaining(
            conflict === 'dirty' ? 'has unsaved changes' : 'changed while updating'
          ),
        },
      });
    }
  );

  it.each([1, 2] as const)(
    'reads v%s attach-only model routing from the server',
    async (apiVersion) => {
      const server = createServer({
        apiVersion,
        isAttachOnly: true,
        request: vi.fn(async () => ({
          small_model: 'remote/model',
          agent: { build: { model: 'remote/build' } },
        })),
      });
      const { provider } = await createSidebarProviderInstance({ server });
      const { posted } = attachTestView(provider);
      await provider.handleMessage({
        type: 'api/request',
        payload: { id: 901, method: 'GET', path: '/varro/opencode-config' },
      });
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: {
          id: 901,
          data: expect.objectContaining({
            smallModel: { providerID: 'remote', modelID: 'model' },
            agentModels: { build: { providerID: 'remote', modelID: 'build' } },
          }),
        },
      });
      expect(vscodeMock.workspace.fs.readFile).not.toHaveBeenCalled();
    }
  );

  it('returns actionable errors for external file-based settings without reading or writing host config', async () => {
    const server = createServer({ isAttachOnly: true });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);
    const requests = [
      { id: 901, method: 'GET', path: '/varro/opencode-config/permissions' },
      { id: 902, method: 'POST', path: '/varro/opencode-config/permissions', body: { rules: [] } },
      {
        id: 903,
        method: 'POST',
        path: '/varro/opencode-config/model-routing',
        body: { target: 'small_model', providerID: 'remote', modelID: 'model' },
      },
      {
        id: 904,
        method: 'POST',
        path: '/varro/opencode-config/disable-provider',
        body: { providerID: 'ollama' },
      },
    ];
    for (const payload of requests) {
      await expect(
        provider.handleMessage({ type: 'api/request', payload })
      ).resolves.toBeUndefined();
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: {
          id: payload.id,
          error: expect.stringContaining('not supported in attach-only mode'),
        },
      });
    }
    expect(vscodeMock.workspace.fs.readFile).not.toHaveBeenCalled();
    expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
    expect(server.request).not.toHaveBeenCalled();
  });

  it('keeps a project approval pending when external project configuration is unavailable', async () => {
    const server = createServer({
      isAttachOnly: true,
      request: vi.fn(async (_method: string, path: string) => {
        if (path === '/permission')
          return [
            { id: 'permission-1', sessionID: 'session-1', permission: 'edit', always: ['src/*'] },
          ];
        return { id: 'session-1', directory: '/repo' };
      }),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 905,
        method: 'POST',
        path: '/varro/permission/project-allow',
        body: { sessionId: 'session-1', permissionId: 'permission-1' },
      },
    });
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: { id: 905, error: expect.stringContaining('attach-only mode') },
    });
    expect(server.request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
  });

  it.each([
    ['experimental', false],
    ['experimental', true],
    ['native', false],
    ['native', true],
  ] as const)(
    'persists local provider disabling in %s policies and handles concurrent edits, conflict=%s',
    async (format, conflict) => {
      const policies = [{ action: 'provider.use', resource: 'other', effect: 'deny' }];
      const config = {
        model: 'openai/gpt-5',
        providers: { ollama: { settings: { baseURL: 'http://localhost:11434/v1' } } },
        experimental: { policies },
        policies:
          format === 'native'
            ? [...policies, { action: 'provider.use', resource: 'ollama', effect: 'allow' }]
            : undefined,
      };
      const raw = '// Keep this comment\n' + JSON.stringify(config);
      vscodeMock.workspace.fs.readFile.mockImplementation((uri: { fsPath: string }) =>
        uri.fsPath === '/repo/opencode.json'
          ? Promise.resolve(new TextEncoder().encode(raw))
          : Promise.reject({ code: 'FileNotFound' })
      );
      vscodeMock.workspace.fs.stat.mockResolvedValueOnce({
        mtime: 1,
        size: raw.length,
        type: 0,
        ctime: 0,
      });
      vscodeMock.workspace.fs.stat.mockResolvedValueOnce({
        mtime: conflict ? 2 : 1,
        size: raw.length,
        type: 0,
        ctime: 0,
      });
      const server = createServer({
        getWorkspaceCwd: vi.fn(() => '/repo'),
        request: vi.fn(async (_method: string, path: string) =>
          path === '/session/status' ? {} : []
        ),
      });
      const { provider } = await createSidebarProviderInstance({ server });
      const { posted } = attachTestView(provider);
      await provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 301,
          method: 'POST',
          path: '/varro/opencode-config/disable-provider',
          body: { providerID: 'ollama' },
        },
      });
      if (conflict) {
        expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
        expect(posted).toContainEqual(
          expect.objectContaining({
            type: 'api/response',
            payload: expect.objectContaining({
              id: 301,
              error: expect.stringContaining('changed while disabling'),
            }),
          })
        );
      } else {
        const write = vscodeMock.workspace.fs.writeFile.mock.lastCall as unknown[] | undefined;
        expect(write?.[0]).toEqual(expect.objectContaining({ fsPath: '/repo/opencode.json' }));
        const written = new TextDecoder().decode(write?.[1] as Uint8Array);
        expect(written).toContain('// Keep this comment');
        const nextPolicies = [
          ...policies,
          { action: 'provider.use', resource: 'ollama', effect: 'deny' },
        ];
        const expected = { ...config };
        if (format === 'native') expected.policies = nextPolicies;
        else expected.experimental = { policies: nextPolicies };
        expect(JSON.parse(written.slice(written.indexOf('\n') + 1))).toEqual(expected);
        expect(server.request).toHaveBeenCalledWith('POST', '/instance/dispose', undefined, {
          directory: '/repo',
        });
      }
    }
  );
  it.each(['autoAttachProblems', 'autoAttachActiveFile'])(
    'broadcasts the %s opt-out without reloading the webview',
    async (setting) => {
      const { provider } = await createSidebarProviderInstance();
      const { posted } = attachTestView(provider);
      const listener = vscodeMock.workspace.onDidChangeConfiguration.mock.calls.at(-1)?.[0];
      await vscodeMock.workspace.getConfiguration('varro').update(`chat.${setting}`, false);
      listener?.({
        affectsConfiguration: (key: string) => key === `varro.chat.${setting}`,
      });
      expect(posted).toContainEqual({
        type: 'config/update',
        payload: expect.objectContaining({ [setting]: false }),
      });
    }
  );
  it.each(['varro.permissions.decisionModel', 'varro.debug.showDecisionModels'])(
    'notifies the Models view when %s changes externally',
    async (setting) => {
      const { provider } = await createSidebarProviderInstance();
      const { posted } = attachTestView(provider);
      const listener = vscodeMock.workspace.onDidChangeConfiguration.mock.calls.at(-1)?.[0];
      posted.length = 0;
      listener?.({
        affectsConfiguration: (key: string) => key === setting,
      });
      expect(posted).toContainEqual({ type: 'config/update', payload: expect.any(Object) });
    }
  );
  it.each(['varro.chat.fontSize', 'chat.fontSize', 'chat.editor.fontSize', 'chat.fontFamily'])(
    'broadcasts font configuration when %s changes',
    async (changedKey) => {
      const { provider } = await createSidebarProviderInstance();
      const { posted } = attachTestView(provider);
      const listener = vscodeMock.workspace.onDidChangeConfiguration.mock.calls.at(-1)?.[0];
      expect(listener).toBeTypeOf('function');

      await vscodeMock.workspace.getConfiguration('varro').update('chat.fontSize', 15);
      await vscodeMock.workspace.getConfiguration('chat').update('fontSize', 14);
      await vscodeMock.workspace.getConfiguration('chat.editor').update('fontSize', 16);
      await vscodeMock.workspace
        .getConfiguration('chat')
        .update('fontFamily', 'Iosevka, monospace');
      listener?.({ affectsConfiguration: (key: string) => key === changedKey });

      expect(posted).toContainEqual({
        type: 'config/update',
        payload: expect.objectContaining({
          chatFontSize: 15,
          chatEditorFontSize: 16,
          chatFontFamily: 'Iosevka, monospace',
        }),
      });
    }
  );

  it("updates today's usage when its setting changes and forwards server events", async () => {
    const server = createServer();
    await createSidebarProviderInstance({ server });
    const { DailyUsageStatusBar } = await import('./daily-usage-status-bar');
    const update = vi.spyOn(DailyUsageStatusBar.prototype, 'update').mockReturnValue();
    const handle = vi.spyOn(DailyUsageStatusBar.prototype, 'handleServerEvent').mockReturnValue();
    try {
      const listener = vscodeMock.workspace.onDidChangeConfiguration.mock.calls.at(-1)?.[0];
      listener?.({
        affectsConfiguration: (key: string) => key === 'varro.usageReports.statusBar',
      });
      expect(update).toHaveBeenCalledOnce();
      const event = { type: 'session.idle', properties: { sessionID: 'one' } };
      for (const [type, handler] of server.on.mock.calls) if (type === 'event') handler(event);
      expect(handle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(event));
    } finally {
      update.mockRestore();
      handle.mockRestore();
    }
  });

  it.each(['varro.providerLimits.statusBar'])(
    'updates the pinned limit display when %s changes',
    async (setting) => {
      await createSidebarProviderInstance();
      const { ProviderLimitStatusBar } = await import('./provider-limits/status-bar');
      const changed = vi.spyOn(ProviderLimitStatusBar.prototype, 'configurationChanged');
      const listener = vscodeMock.workspace.onDidChangeConfiguration.mock.calls.at(-1)?.[0];
      expect(listener).toBeTypeOf('function');
      await vscodeMock.workspace
        .getConfiguration('varro')
        .update(setting.replace('varro.', ''), 'all');
      listener?.({ affectsConfiguration: (key: string) => key === setting });
      expect(changed).toHaveBeenCalledOnce();
      changed.mockRestore();
    }
  );

  it.each([
    ['chat.expandThinking', true, { expandThinking: true }],
    ['chat.groupActiveEdits', true, { groupActiveEdits: true }],
    ['chat.answerScrollGestures', false, { answerScrollGestures: false }],
    ['chat.autoHideScrollbar', true, { autoHideScrollbar: true }],
    ['chat.sessionsPaneSide', 'left', { desktopSessionPaneSide: 'left' }],
    ['chat.maxWidth', 'wide', { chatMaxWidth: 'wide' }],
    ['chat.inputMaxWidth', 'compact', { composerMaxWidth: 'compact' }],
    ['promptCompletion.model', 'openai/fast', { promptCompletionModel: 'openai/fast' }],
    ['chat.cacheWarningTokens', 1234, { promptCacheWarningTokens: 1234 }],
    ['permissions.showAutoApproveDots', true, { showAutoApproveDots: true }],
    ['chat.busySendMode', 'steer', { busySendMode: 'steer' }],
    ['chat.draftScope', 'perSession', { draftScope: 'perSession' }],
    ['chat.defaultOpenMode', 'editor', { defaultOpenMode: 'editor' }],
    ['permissions.defaultMode', 'full', { defaultPermissionMode: 'full' }],
    ['followups.enabled', false, { followupsEnabled: false }],
    ['shellTitles.enabled', false, { shellTitlesEnabled: false }],
    ['followups.model', 'openai/fast', { followupModel: 'openai/fast' }],
  ] as const)('broadcasts %s changes', async (key, value, expected) => {
    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    const listener = vscodeMock.workspace.onDidChangeConfiguration.mock.calls.at(-1)?.[0];

    await vscodeMock.workspace.getConfiguration('varro').update(key, value);
    listener?.({ affectsConfiguration: (section: string) => section === `varro.${key}` });

    expect(posted).toContainEqual({
      type: 'config/update',
      payload: expect.objectContaining(expected),
    });
  });

  it('broadcasts quota warning configuration changes', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    const listener = vscodeMock.workspace.onDidChangeConfiguration.mock.calls.at(-1)?.[0];
    expect(listener).toBeTypeOf('function');

    await vscodeMock.workspace.getConfiguration('varro').update('debug.showQuotaWarning', true);
    listener?.({
      affectsConfiguration: (key: string) => key === 'varro.debug.showQuotaWarning',
    });
    expect(posted).toContainEqual({
      type: 'config/update',
      payload: expect.objectContaining({ debugShowQuotaWarning: true }),
    });
  });

  it('reads model routing from project opencode.json', async () => {
    vscodeMock.workspace.fs.readFile.mockImplementation((uri: { fsPath: string }) =>
      uri.fsPath === '/repo/opencode.json'
        ? Promise.resolve(
            new TextEncoder().encode(
              JSON.stringify({
                small_model: 'openai/gpt-5-mini',
                agent: {
                  build: { model: 'openai/gpt-5' },
                  review: { model: 'anthropic/claude-sonnet-4' },
                },
                provider: {
                  anthropic: { options: { baseURL: 'http://127.0.0.1:3456' } },
                },
              })
            )
          )
        : Promise.reject({ code: 'FileNotFound' })
    );

    const { provider } = await createSidebarProviderInstance({
      server: createServer({ getWorkspaceCwd: vi.fn(() => '/repo') }),
    });
    const { posted } = attachTestView(provider);

    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 1, method: 'GET', path: '/varro/opencode-config' },
    });

    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 1,
        data: {
          smallModel: { providerID: 'openai', modelID: 'gpt-5-mini' },
          agentModels: {
            build: { providerID: 'openai', modelID: 'gpt-5' },
            review: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
          },
          commitMessageModel: null,
          autoApproveModel: null,
          promptCompletionModel: null,
          reviewModel: null,
          providerConfigPaths: { anthropic: ['/repo/opencode.json'] },
        },
      },
    });
  });

  it('uses the detected API version when reading .opencode model routing', async () => {
    vscodeMock.workspace.fs.readFile.mockImplementation(async (uri: { fsPath: string }) => {
      if (uri.fsPath !== '/repo/.opencode/opencode.json') throw { code: 'FileNotFound' };
      return new TextEncoder().encode(
        JSON.stringify({ agents: { review: { model: 'openai/custom' } } })
      );
    });
    const server = createServer();
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);
    server.apiVersion = 2;
    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 101, method: 'GET', path: '/varro/opencode-config' },
    });
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 101,
        data: expect.objectContaining({
          agentModels: { review: { providerID: 'openai', modelID: 'custom' } },
        }),
      },
    });
  });

  it('handles local config routes without starting the server', async () => {
    vscodeMock.workspace.fs.readFile.mockImplementation((uri: { fsPath: string }) =>
      uri.fsPath === '/repo/opencode.json'
        ? Promise.resolve(
            new TextEncoder().encode(JSON.stringify({ small_model: 'openai/gpt-5-mini' }))
          )
        : Promise.reject({ code: 'FileNotFound' })
    );

    const server = createServer({
      status: { state: 'error', message: 'offline' },
      start: vi.fn(() => Promise.reject(new Error('should not start'))),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);

    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 7, method: 'GET', path: '/varro/opencode-config' },
    });

    expect(server.start).not.toHaveBeenCalled();
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 7,
        data: {
          smallModel: { providerID: 'openai', modelID: 'gpt-5-mini' },
          agentModels: {},
          commitMessageModel: null,
          autoApproveModel: null,
          promptCompletionModel: null,
          reviewModel: null,
        },
      },
    });
  });

  it('writes small_model routing to project opencode.json', async () => {
    vscodeMock.workspace.fs.readFile.mockRejectedValue({ code: 'FileNotFound' });
    vscodeMock.workspace.fs.stat.mockRejectedValueOnce({ code: 'FileNotFound' });
    vscodeMock.workspace.fs.stat.mockRejectedValueOnce({ code: 'FileNotFound' });

    const server = createServer({
      getWorkspaceCwd: vi.fn(() => '/repo'),
      request: vi.fn(async (_method: string, path: string) =>
        path === '/session/status' ? {} : []
      ),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);

    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 2,
        method: 'POST',
        path: '/varro/opencode-config/model-routing',
        body: { target: 'small_model', providerID: 'openai', modelID: 'gpt-5-mini' },
      },
    });

    expect(vscodeMock.workspace.fs.writeFile).toHaveBeenCalledTimes(1);
    const firstWriteCall = vscodeMock.workspace.fs.writeFile.mock.calls[0];
    expect(firstWriteCall).toBeTruthy();
    const firstWriteArgs = firstWriteCall as unknown[] | undefined;
    expect(firstWriteArgs?.[0]).toEqual(expect.objectContaining({ fsPath: '/repo/opencode.json' }));
    const encoded = firstWriteArgs?.[1];
    expect(encoded).toBeTruthy();
    const written = JSON.parse(new TextDecoder().decode(encoded as Uint8Array<ArrayBuffer>));
    expect(written).toEqual({
      $schema: 'https://opencode.ai/config.json',
      small_model: 'openai/gpt-5-mini',
    });
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 2,
        data: {
          smallModel: { providerID: 'openai', modelID: 'gpt-5-mini' },
          agentModels: {},
          commitMessageModel: null,
          autoApproveModel: null,
          promptCompletionModel: null,
          reviewModel: null,
        },
      },
    });
    expect(server.request).toHaveBeenCalledWith('POST', '/instance/dispose', undefined, {
      directory: '/repo',
    });
    expect(server.restart).not.toHaveBeenCalled();
  });

  it('removes small_model routing from project opencode.json', async () => {
    vscodeMock.workspace.fs.readFile.mockImplementation((uri: { fsPath: string }) =>
      uri.fsPath === '/repo/opencode.json'
        ? Promise.resolve(
            new TextEncoder().encode(
              JSON.stringify({ small_model: 'openai/gpt-5-mini', theme: 'system' })
            )
          )
        : Promise.reject({ code: 'FileNotFound' })
    );

    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 21,
        method: 'POST',
        path: '/varro/opencode-config/model-routing',
        body: {
          target: 'small_model',
          providerID: 'openai',
          modelID: 'gpt-5-mini',
          unset: true,
        },
      },
    });

    const writeCall = vscodeMock.workspace.fs.writeFile.mock.lastCall as unknown[] | undefined;
    const encoded = writeCall?.[1] as Uint8Array;
    expect(JSON.parse(new TextDecoder().decode(encoded))).toEqual({ theme: 'system' });
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 21,
        data: expect.objectContaining({ smallModel: null }),
      },
    });
  });

  it.each([
    ['commit_message', 'commitMessage.model', 'commitMessageModel'],
    ['auto_approve', 'permissions.approveModel', 'autoApproveModel'],
    ['prompt_completion', 'promptCompletion.model', 'promptCompletionModel'],
    ['followups', 'followups.model', 'followupModel'],
    ['review', 'walkthrough.model', 'reviewModel'],
  ] as const)('writes %s routing to VS Code user settings', async (target, key, responseKey) => {
    vscodeMock.workspace.fs.readFile.mockRejectedValue({ code: 'FileNotFound' });
    const server = createServer({ apiVersion: 2 });
    server.request.mockImplementation(async (_method: string, path: string) => {
      if (path === '/config/providers')
        return {
          providers: [
            {
              id: 'openai',
              package: '@opencode/ai/providers/openai',
              models: { 'gpt-5-mini': {} },
            },
          ],
        };
      if (path === '/api/credential')
        return {
          data: [
            { active: true, integrationID: 'openai', value: { type: 'key', key: 'test-key' } },
          ],
        };
      return {};
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);

    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 20,
        method: 'POST',
        path: '/varro/opencode-config/model-routing',
        body: { target, providerID: 'openai', modelID: 'gpt-5-mini' },
      },
    });

    expect(getConfigurationValue(key)).toBe('openai/gpt-5-mini');
    expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 20,
        data: expect.objectContaining({
          [responseKey]: { providerID: 'openai', modelID: 'gpt-5-mini' },
        }),
      },
    });
  });

  it.each([
    ['commit_message', 'commitMessage.model', 'commitMessageModel'],
    ['auto_approve', 'permissions.approveModel', 'autoApproveModel'],
    ['prompt_completion', 'promptCompletion.model', 'promptCompletionModel'],
    ['review', 'walkthrough.model', 'reviewModel'],
  ] as const)('clears %s routing from VS Code user settings', async (target, key, responseKey) => {
    const config = vscodeMock.workspace.getConfiguration('varro');
    await config.update(key, 'openai/gpt-5-mini', vscodeMock.ConfigurationTarget.Global);
    vscodeMock.workspace.fs.readFile.mockRejectedValue({ code: 'FileNotFound' });
    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);

    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 22,
        method: 'POST',
        path: '/varro/opencode-config/model-routing',
        body: { target, providerID: 'openai', modelID: 'gpt-5-mini', unset: true },
      },
    });

    expect(getConfigurationValue(key)).toBeUndefined();
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 22,
        data: expect.objectContaining({ [responseKey]: null }),
      },
    });
  });

  it.each([
    ['auto_approve', 'permissions.approveModel', 'chat.autoApproveModel', 'autoApproveModel'],
  ] as const)(
    'reads and clears a %s model saved under the released setting key',
    async (target, key, legacyKey, responseKey) => {
      const config = vscodeMock.workspace.getConfiguration('varro');
      await config.update(legacyKey, 'openai/gpt-5-mini', vscodeMock.ConfigurationTarget.Global);
      vscodeMock.workspace.fs.readFile.mockRejectedValue({ code: 'FileNotFound' });
      const { provider } = await createSidebarProviderInstance();
      const { posted } = attachTestView(provider);

      await provider.handleMessage({
        type: 'api/request',
        payload: { id: 23, method: 'GET', path: '/varro/opencode-config' },
      });
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: {
          id: 23,
          data: expect.objectContaining({
            [responseKey]: { providerID: 'openai', modelID: 'gpt-5-mini' },
          }),
        },
      });

      await provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 24,
          method: 'POST',
          path: '/varro/opencode-config/model-routing',
          body: { target, providerID: 'openai', modelID: 'gpt-5-mini', unset: true },
        },
      });
      expect(getConfigurationValue(legacyKey)).toBeUndefined();
      expect(getConfigurationValue(key)).toBeUndefined();
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: { id: 24, data: expect.objectContaining({ [responseKey]: null }) },
      });
    }
  );

  it('writes agent model routing while preserving existing config keys', async () => {
    vscodeMock.workspace.fs.readFile.mockImplementation((uri: { fsPath: string }) =>
      uri.fsPath === '/repo/opencode.json'
        ? Promise.resolve(
            new TextEncoder().encode(
              JSON.stringify({
                model: 'openai/gpt-5',
                agent: {
                  build: { mode: 'primary', model: 'openai/gpt-5' },
                },
              })
            )
          )
        : Promise.reject({ code: 'FileNotFound' })
    );
    vscodeMock.workspace.fs.stat.mockResolvedValueOnce({ mtime: 1, size: 10, type: 0, ctime: 0 });
    vscodeMock.workspace.fs.stat.mockResolvedValueOnce({ mtime: 1, size: 10, type: 0, ctime: 0 });

    const server = createServer({
      getWorkspaceCwd: vi.fn(() => '/repo'),
      request: vi.fn(async (_method: string, path: string) =>
        path === '/session/status' ? {} : []
      ),
    });
    const { provider } = await createSidebarProviderInstance({ server });

    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 3,
        method: 'POST',
        path: '/varro/opencode-config/model-routing',
        body: {
          target: 'agent',
          agentName: 'review',
          providerID: 'anthropic',
          modelID: 'claude-sonnet-4',
        },
      },
    });

    const lastWriteCall = vscodeMock.workspace.fs.writeFile.mock.calls.at(-1);
    expect(lastWriteCall).toBeTruthy();
    const lastWriteArgs = lastWriteCall as unknown[] | undefined;
    const encoded = lastWriteArgs?.[1];
    expect(encoded).toBeTruthy();
    const written = JSON.parse(new TextDecoder().decode(encoded as Uint8Array<ArrayBuffer>));
    expect(written).toEqual({
      $schema: 'https://opencode.ai/config.json',
      model: 'openai/gpt-5',
      agent: {
        build: { mode: 'primary', model: 'openai/gpt-5' },
        review: { model: 'anthropic/claude-sonnet-4' },
      },
    });
    expect(server.request).toHaveBeenCalledWith('POST', '/instance/dispose', undefined, {
      directory: '/repo',
    });
    expect(server.restart).not.toHaveBeenCalled();
  });

  it('removes an agent model assignment and its empty config objects', async () => {
    vscodeMock.workspace.fs.readFile.mockImplementation((uri: { fsPath: string }) =>
      uri.fsPath === '/repo/opencode.json'
        ? Promise.resolve(
            new TextEncoder().encode(
              JSON.stringify({ agent: { review: { model: 'openai/gpt-5-mini' } } })
            )
          )
        : Promise.reject({ code: 'FileNotFound' })
    );

    const { provider } = await createSidebarProviderInstance();
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 23,
        method: 'POST',
        path: '/varro/opencode-config/model-routing',
        body: {
          target: 'agent',
          agentName: 'review',
          providerID: 'openai',
          modelID: 'gpt-5-mini',
          unset: true,
        },
      },
    });

    const writeCall = vscodeMock.workspace.fs.writeFile.mock.lastCall as unknown[] | undefined;
    const encoded = writeCall?.[1] as Uint8Array;
    expect(JSON.parse(new TextDecoder().decode(encoded))).toEqual({});
  });

  it('rejects config updates when opencode.json changes concurrently', async () => {
    vscodeMock.workspace.fs.readFile.mockImplementation((uri: { fsPath: string }) =>
      uri.fsPath === '/repo/opencode.json'
        ? Promise.resolve(
            new TextEncoder().encode(JSON.stringify({ small_model: 'openai/gpt-5-mini' }))
          )
        : Promise.reject({ code: 'FileNotFound' })
    );
    vscodeMock.workspace.fs.stat.mockResolvedValueOnce({ mtime: 1, size: 10, type: 0, ctime: 0 });
    vscodeMock.workspace.fs.stat.mockResolvedValueOnce({ mtime: 2, size: 12, type: 0, ctime: 0 });

    const { provider } = await createSidebarProviderInstance({
      server: createServer({ getWorkspaceCwd: vi.fn(() => '/repo') }),
    });
    const { posted } = attachTestView(provider);

    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 4,
        method: 'POST',
        path: '/varro/opencode-config/model-routing',
        body: { target: 'small_model', providerID: 'openai', modelID: 'gpt-5' },
      },
    });

    expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 4,
        error: 'Project opencode.json changed while updating model routing; please retry',
      },
    });
  });

  it('rejects config updates while the matching config document has unsaved changes', async () => {
    vscodeMock.workspace.fs.readFile.mockImplementation((uri: { fsPath: string }) =>
      uri.fsPath === '/repo/opencode.json'
        ? Promise.resolve(
            new TextEncoder().encode(JSON.stringify({ small_model: 'openai/gpt-5-mini' }))
          )
        : Promise.reject({ code: 'FileNotFound' })
    );
    vscodeMock.workspace.textDocuments = [
      {
        isDirty: true,
        uri: { fsPath: '/repo/opencode.json', toString: () => '/repo/opencode.json' },
      },
    ];

    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 10,
        method: 'POST',
        path: '/varro/opencode-config/model-routing',
        body: { target: 'small_model', providerID: 'openai', modelID: 'gpt-5' },
      },
    });

    expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 10,
        error:
          'Project opencode.json has unsaved changes; save or revert the document before updating model routing',
      },
    });
  });

  it('reads inherited JSONC routing through the worktree boundary', async () => {
    vscodeMock.workspace.fs.readFile.mockImplementation((uri: { fsPath: string }) => {
      if (uri.fsPath === '/repo/opencode.jsonc') {
        return Promise.resolve(
          new TextEncoder().encode('{\n  // inherited\n  "small_model": "openai/gpt-5-mini",\n}\n')
        );
      }
      if (uri.fsPath === '/repo/packages/app/opencode.json') {
        return Promise.resolve(
          new TextEncoder().encode(JSON.stringify({ agent: { build: { model: 'openai/gpt-5' } } }))
        );
      }
      return Promise.reject({ code: 'FileNotFound' });
    });
    const contextProvider = {
      context: {
        workspacePath: '/repo/packages/app',
        activeFile: null,
        selection: null,
        diagnostics: [],
      },
      getOpenWorkspaceRoot: vi.fn(() => '/repo'),
      readFile: vi.fn(),
      resolvePath: vi.fn(),
      terminalSelection: null,
      clearTerminalSelection: vi.fn(),
      openPath: vi.fn(),
      selectWorkspace: vi.fn(() => Promise.resolve()),
    };

    const { provider } = await createSidebarProviderInstance({ contextProvider });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 8, method: 'GET', path: '/varro/opencode-config' },
    });

    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 8,
        data: {
          smallModel: { providerID: 'openai', modelID: 'gpt-5-mini' },
          agentModels: { build: { providerID: 'openai', modelID: 'gpt-5' } },
          commitMessageModel: null,
          autoApproveModel: null,
          promptCompletionModel: null,
          reviewModel: null,
        },
      },
    });
  });

  it('updates opencode.jsonc without removing comments', async () => {
    vscodeMock.workspace.fs.readFile.mockImplementation((uri: { fsPath: string }) =>
      uri.fsPath === '/repo/opencode.jsonc'
        ? Promise.resolve(
            new TextEncoder().encode(
              '{\n  // Keep this model note.\n  "small_model": "openai/gpt-5-mini",\n}\n'
            )
          )
        : Promise.reject({ code: 'FileNotFound' })
    );
    vscodeMock.workspace.fs.stat.mockResolvedValue({ mtime: 1, size: 10, type: 0, ctime: 0 });

    const { provider } = await createSidebarProviderInstance();
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 9,
        method: 'POST',
        path: '/varro/opencode-config/model-routing',
        body: { target: 'small_model', providerID: 'openai', modelID: 'gpt-5' },
      },
    });

    const [uri, encoded] = vscodeMock.workspace.fs.writeFile.mock.lastCall as unknown as [
      { fsPath: string },
      Uint8Array,
    ];
    const written = new TextDecoder().decode(encoded);
    expect(uri.fsPath).toBe('/repo/opencode.jsonc');
    expect(written).toContain('// Keep this model note.');
    expect(written).toContain('"small_model": "openai/gpt-5"');
  });

  it('updates project permission rules without removing JSONC comments', async () => {
    vscodeMock.workspace.fs.readFile.mockImplementation((uri: { fsPath: string }) =>
      uri.fsPath === '/repo/opencode.jsonc'
        ? Promise.resolve(
            new TextEncoder().encode(
              '{\n  // Keep this permission note.\n  "permission": { "bash": "ask" },\n}\n'
            )
          )
        : Promise.reject({ code: 'FileNotFound' })
    );
    vscodeMock.workspace.fs.stat.mockResolvedValue({ mtime: 1, size: 10, type: 0, ctime: 0 });

    const { provider } = await createSidebarProviderInstance();
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 11,
        method: 'POST',
        path: '/varro/opencode-config/permissions',
        body: {
          rules: [
            { permission: 'bash', pattern: '*', action: 'ask' },
            { permission: 'bash', pattern: 'git status*', action: 'allow' },
          ],
        },
      },
    });

    const [uri, encoded] = vscodeMock.workspace.fs.writeFile.mock.lastCall as unknown as [
      { fsPath: string },
      Uint8Array,
    ];
    const written = new TextDecoder().decode(encoded);
    expect(uri.fsPath).toBe('/repo/opencode.jsonc');
    expect(written).toContain('// Keep this permission note.');
    expect(written).toContain('"git status*": "allow"');
  });

  it('writes scalar-only project permissions as action strings', async () => {
    vscodeMock.workspace.fs.readFile.mockImplementation((uri: { fsPath: string }) =>
      uri.fsPath === '/repo/opencode.json'
        ? Promise.resolve(new TextEncoder().encode('{}'))
        : Promise.reject({ code: 'FileNotFound' })
    );
    vscodeMock.workspace.fs.stat.mockResolvedValue({ mtime: 1, size: 2, type: 0, ctime: 0 });

    const { provider } = await createSidebarProviderInstance();
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 14,
        method: 'POST',
        path: '/varro/opencode-config/permissions',
        body: {
          rules: [
            { permission: 'todowrite', pattern: '*', action: 'allow' },
            { permission: 'question', pattern: '*', action: 'ask' },
            { permission: 'webfetch', pattern: '*', action: 'allow' },
            { permission: 'websearch', pattern: '*', action: 'deny' },
            { permission: 'doom_loop', pattern: '*', action: 'ask' },
            { permission: 'bash', pattern: '*', action: 'deny' },
          ],
        },
      },
    });

    const [, encoded] = vscodeMock.workspace.fs.writeFile.mock.lastCall as unknown as [
      { fsPath: string },
      Uint8Array,
    ];
    expect(JSON.parse(new TextDecoder().decode(encoded))).toMatchObject({
      permission: {
        todowrite: 'allow',
        question: 'ask',
        webfetch: 'allow',
        websearch: 'deny',
        doom_loop: 'ask',
        bash: { '*': 'deny' },
      },
    });
  });

  it('rejects scoped rules for scalar-only project permissions', async () => {
    vscodeMock.workspace.fs.readFile.mockImplementation((uri: { fsPath: string }) =>
      uri.fsPath === '/repo/opencode.json'
        ? Promise.resolve(new TextEncoder().encode('{}'))
        : Promise.reject({ code: 'FileNotFound' })
    );
    vscodeMock.workspace.fs.stat.mockResolvedValue({ mtime: 1, size: 2, type: 0, ctime: 0 });

    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 16,
        method: 'POST',
        path: '/varro/opencode-config/permissions',
        body: {
          rules: [{ permission: 'webfetch', pattern: 'https://example.com/*', action: 'allow' }],
        },
      },
    });

    expect(vscodeMock.workspace.fs.writeFile).not.toHaveBeenCalled();
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 16,
        error: 'Project permission webfetch only supports the wildcard pattern in OpenCode config',
      },
    });
  });

  it('recalculates effective permission rules from the updated project config', async () => {
    const projectConfig = JSON.stringify({
      permission: {
        bash: { 'opencode *': 'allow', 'rtk *': 'allow' },
      },
    });
    vscodeMock.workspace.fs.readFile.mockImplementation((uri: { fsPath: string }) => {
      if (uri.fsPath !== '/repo/opencode.json') return Promise.reject({ code: 'FileNotFound' });
      const written = vscodeMock.workspace.fs.writeFile.mock.lastCall as unknown as
        | [{ fsPath: string }, Uint8Array]
        | undefined;
      return Promise.resolve(written?.[1] ?? new TextEncoder().encode(projectConfig));
    });
    const server = createServer({
      request: vi.fn(async (_method: string, path: string) =>
        path === '/config'
          ? { permission: { bash: { 'opencode *': 'allow', 'rtk *': 'allow' } } }
          : path === '/session/status'
            ? {}
            : []
      ),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);

    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 13,
        method: 'POST',
        path: '/varro/opencode-config/permissions',
        body: { rules: [{ permission: 'bash', pattern: 'npm *', action: 'ask' }] },
      },
    });

    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 13,
        data: expect.objectContaining({
          projectRules: [{ permission: 'bash', pattern: 'npm *', action: 'ask' }],
          effectiveRules: [{ permission: 'bash', pattern: 'npm *', action: 'ask' }],
        }),
      },
    });
  });

  it('attributes global permission config separately from project rules', async () => {
    vi.stubEnv('XDG_CONFIG_HOME', '/global');
    try {
      const globalConfigPath = getOpenCodeConfigPaths().at(-1);
      if (!globalConfigPath) throw new Error('Expected an OpenCode global config path');
      vscodeMock.workspace.fs.readFile.mockImplementation((uri: { fsPath: string }) => {
        if (uri.fsPath === '/repo/opencode.jsonc') {
          return Promise.resolve(new TextEncoder().encode('{ "permission": { "bash": "ask" } }'));
        }
        if (uri.fsPath === globalConfigPath) {
          return Promise.resolve(
            new TextEncoder().encode('{ "permission": { "webfetch": "allow" } }')
          );
        }
        return Promise.reject({ code: 'FileNotFound' });
      });
      const server = createServer({
        request: vi.fn(async (_method: string, path: string) =>
          path === '/config'
            ? { permission: { webfetch: 'allow', bash: 'ask' } }
            : path === '/session/status'
              ? {}
              : []
        ),
      });
      const { provider } = await createSidebarProviderInstance({ server });
      const { posted } = attachTestView(provider);

      await provider.handleMessage({
        type: 'api/request',
        payload: { id: 12, method: 'GET', path: '/varro/opencode-config/permissions' },
      });

      expect(posted).toContainEqual({
        type: 'api/response',
        payload: {
          id: 12,
          data: expect.objectContaining({
            projectRules: [{ permission: 'bash', pattern: '*', action: 'ask' }],
            effectiveRules: [
              { permission: 'webfetch', pattern: '*', action: 'allow' },
              { permission: 'bash', pattern: '*', action: 'ask' },
            ],
            inheritedSources: [
              {
                path: globalConfigPath,
                rules: [{ permission: 'webfetch', pattern: '*', action: 'allow' }],
                scope: 'global',
              },
            ],
          }),
        },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('normalizes a top-level scalar permission policy', async () => {
    vscodeMock.workspace.fs.readFile.mockImplementation((uri: { fsPath: string }) =>
      uri.fsPath === '/repo/opencode.json'
        ? Promise.resolve(new TextEncoder().encode('{ "permission": "deny" }'))
        : Promise.reject({ code: 'FileNotFound' })
    );
    const server = createServer({
      request: vi.fn(async (_method: string, path: string) =>
        path === '/config' ? { permission: 'deny' } : path === '/session/status' ? {} : []
      ),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);

    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 15, method: 'GET', path: '/varro/opencode-config/permissions' },
    });

    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 15,
        data: expect.objectContaining({
          projectRules: [{ permission: '*', pattern: '*', action: 'deny' }],
          effectiveRules: [{ permission: '*', pattern: '*', action: 'deny' }],
        }),
      },
    });
  });
});
