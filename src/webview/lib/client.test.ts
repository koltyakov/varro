import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionMessage } from '../../shared/protocol';
import { fixture } from '../test-fixtures';

interface TestServerEventEnvelope {
  type: 'server/event';
  payload: {
    id?: string;
    type: string;
    seq?: number;
    sequenceOnly?: true;
    properties?: object;
  };
}

type TestInboundMessage = ExtensionMessage | TestServerEventEnvelope;

const bridgeMocks = vi.hoisted(() => {
  const apiCall = vi.fn();
  const postMessage = vi.fn();
  const messageHandlers: Array<(msg: ExtensionMessage) => void> = [];
  const onMessage = vi.fn((handler: (msg: ExtensionMessage) => void) => {
    messageHandlers.push(handler);
    return () => {
      const index = messageHandlers.indexOf(handler);
      if (index >= 0) messageHandlers.splice(index, 1);
    };
  });

  return { apiCall, postMessage, messageHandlers, onMessage };
});

/* oxlint-disable anti-slop/no-module-mocking -- These tests exercise client transport integration through the bridge module. */
vi.mock('./bridge', () => ({
  apiCall: bridgeMocks.apiCall,
  onMessage: bridgeMocks.onMessage,
  postMessage: bridgeMocks.postMessage,
}));

async function loadClient() {
  return import('./client');
}

type ClientApi = Awaited<ReturnType<typeof loadClient>>['client'];

it('keeps the selected Git project when reading and changing the history scope', async () => {
  const { client } = await loadClient();
  const folder = { scope: 'directory', git: true, projectID: 'project-a' };
  const worktree = { ...folder, scope: 'project' };
  bridgeMocks.apiCall.mockResolvedValueOnce(folder).mockResolvedValueOnce(worktree);
  await expect(client.varro.sessionHistoryScope.get('/a')).resolves.toEqual(folder);
  await expect(client.varro.sessionHistoryScope.set('/a', 'project')).resolves.toEqual(worktree);
});

it('reads scope availability separately from the saved selection', async () => {
  const { client } = await loadClient();
  const options = { nested: false, worktree: true, worktrees: ['/worktrees/feature'] };
  bridgeMocks.apiCall
    .mockResolvedValueOnce(options)
    .mockResolvedValueOnce({ nested: 'false' })
    .mockResolvedValueOnce({ nested: false, worktree: false, worktrees: 'feature' });
  await expect(client.varro.sessionHistoryScope.options('/repo')).resolves.toEqual(options);
  expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
    'GET',
    '/varro/session-history-scope?directory=%2Frepo&options=true'
  );
  await expect(client.varro.sessionHistoryScope.options('/repo')).rejects.toThrow(
    'Malformed response'
  );
  await expect(client.varro.sessionHistoryScope.options('/repo')).rejects.toThrow(
    'Malformed response'
  );
});

it('round trips unknown scopes and scoped search continuations without accepting backend cursors', async () => {
  const { client } = await loadClient();
  const signal = new AbortController().signal;
  const page = { items: [], hasMore: false, continuation: 42 };
  bridgeMocks.apiCall
    .mockResolvedValueOnce({ nested: null, worktree: true })
    .mockResolvedValueOnce(page)
    .mockResolvedValueOnce({ ...page, continuation: 'opaque' });
  await expect(
    client.varro.sessionHistoryScope.options('/repo', { older: true, signal })
  ).resolves.toEqual({ nested: null, worktree: true });
  expect(bridgeMocks.apiCall).toHaveBeenLastCalledWith(
    'GET',
    '/varro/session-history-scope?directory=%2Frepo&options=true&older=true',
    undefined,
    { signal }
  );
  const query = {
    limit: 30,
    search: '*',
    roots: true,
    directory: '/repo',
    continuation: 41,
    signal,
  };
  await expect(client.session.list(query)).resolves.toEqual(page);
  expect(bridgeMocks.apiCall).toHaveBeenLastCalledWith(
    'GET',
    '/session?limit=30&search=*&roots=true&directory=%2Frepo&continuation=41',
    undefined,
    { signal }
  );
  await expect(client.session.list(query)).rejects.toThrow('continuation');
});

it('normalizes V1 and V2 skills and only exposes file paths that can be opened', async () => {
  const { client } = await loadClient();
  bridgeMocks.apiCall.mockResolvedValueOnce([
    { id: 'review', name: 'Review', description: 'Review code', path: '/skills/review/SKILL.md' },
    { id: 'browser', name: 'Browser', path: 'skill://browser/SKILL.md' },
    { id: 'team:deploy', name: 'team:deploy', path: 'skill://team:deploy/SKILL.md' },
    { id: 'local:notes', name: 'Notes', path: '/skills/local:notes/SKILL.md' },
    { name: 'pdf', description: 'PDFs', location: 'C:\\skills\\pdf\\SKILL.md' },
    { name: 'customize-opencode', location: '<built-in>' },
    { description: 'missing ID' },
  ]);

  await expect(client.skill.list()).resolves.toEqual([
    { id: 'review', name: 'Review', description: 'Review code', path: '/skills/review/SKILL.md' },
    { id: 'browser', name: 'Browser', description: '' },
    { id: 'team:deploy', name: 'deploy', description: '', mcpServer: 'team' },
    { id: 'local:notes', name: 'Notes', description: '', path: '/skills/local:notes/SKILL.md' },
    { id: 'pdf', name: 'pdf', description: 'PDFs', path: 'C:\\skills\\pdf\\SKILL.md' },
    { id: 'customize-opencode', name: 'customize-opencode', description: '' },
  ]);
  expect(bridgeMocks.apiCall).toHaveBeenCalledWith('GET', '/skill');
});

it('reads and validates session-scoped goals', async () => {
  const { client } = await loadClient();
  const goal = {
    id: 'goal-1',
    objective: 'Wait for 1 minute',
    status: 'paused',
    rounds: 1,
    maxRounds: 50,
    updatedAt: 100,
  };
  bridgeMocks.apiCall.mockResolvedValueOnce(goal);
  await expect(client.session.goal('session/1', { directory: '/repo' })).resolves.toEqual(goal);
  expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
    'GET',
    '/session/session%2F1/goal?directory=%2Frepo',
    undefined,
    { signal: undefined }
  );
  bridgeMocks.apiCall.mockResolvedValueOnce(null);
  await expect(client.session.goal('session-1')).resolves.toBeNull();
  bridgeMocks.apiCall.mockResolvedValueOnce({ ...goal, status: 'unknown' });
  await expect(client.session.goal('session-1')).rejects.toThrow('Malformed response');
});

it('looks up session metadata by exact ID and opens references without trusting a client path', async () => {
  const { client } = await loadClient();
  const reference = { id: 'ses_other', title: 'Other', directory: '/other', external: true };
  bridgeMocks.apiCall.mockResolvedValueOnce(reference);
  await expect(client.varro.session.reference('ses_other')).resolves.toEqual(reference);
  expect(bridgeMocks.apiCall).toHaveBeenCalledWith('GET', '/varro/session/ses_other/reference');
  await client.varro.session.openReference('ses_other');
  expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
    'POST',
    '/varro/session/ses_other/reference',
    undefined
  );
  await client.varro.session.openReference('ses_other', { reveal: true });
  expect(bridgeMocks.apiCall).toHaveBeenLastCalledWith(
    'POST',
    '/varro/session/ses_other/reference',
    { reveal: true }
  );
  bridgeMocks.apiCall.mockResolvedValueOnce({ ...reference, id: 'ses_wrong' });
  await expect(client.varro.session.reference('ses_other')).rejects.toThrow('Malformed response');
});

it('reads and validates the session location for the header indicator', async () => {
  const { client } = await loadClient();
  const location = { directory: '/worktrees/feature', isGitWorktree: true };
  bridgeMocks.apiCall.mockResolvedValueOnce(location);
  await expect(
    client.varro.session.location('session-1', { directory: '/worktrees/feature' })
  ).resolves.toEqual(location);
  expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
    'GET',
    '/varro/session/session-1/location?directory=%2Fworktrees%2Ffeature'
  );
  bridgeMocks.apiCall.mockResolvedValueOnce({ directory: '/repo', isGitWorktree: 'yes' });
  await expect(client.varro.session.location('session-1')).rejects.toThrow('Malformed response');
});

it('opens a terminal in a verified session folder', async () => {
  const { client } = await loadClient();
  bridgeMocks.apiCall.mockResolvedValueOnce(true);
  await expect(
    client.varro.session.openTerminal('session-1', { directory: '/worktrees/feature' })
  ).resolves.toBe(true);
  expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
    'POST',
    '/varro/session/session-1/terminal?directory=%2Fworktrees%2Ffeature'
  );
});

it('shows the files of a verified session folder', async () => {
  const { client } = await loadClient();
  bridgeMocks.apiCall.mockResolvedValueOnce(true);
  await expect(
    client.varro.session.showFiles('session-1', { directory: '/worktrees/feature' })
  ).resolves.toBe(true);
  expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
    'POST',
    '/varro/session/session-1/files?directory=%2Fworktrees%2Ffeature'
  );
});

it('shows the changes of a verified session folder', async () => {
  const { client } = await loadClient();
  bridgeMocks.apiCall.mockResolvedValueOnce(true);
  await expect(
    client.varro.session.showChanges('session-1', { directory: '/worktrees/feature' })
  ).resolves.toBe(true);
  expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
    'POST',
    '/varro/session/session-1/changes?directory=%2Fworktrees%2Ffeature'
  );
});

it('sends reviewed patterns and keeps global config routes separate from saved approvals', async () => {
  const { client } = await loadClient();
  const patterns = ['git diff *'];
  await client.session.persistProjectPermissionAllow('session-1', 'perm-1', {
    directory: '/repo',
    patterns,
  });
  await client.session.allowPermissionForSession('session-1', 'perm-1', {
    directory: '/repo',
    patterns,
  });
  await client.session.persistGlobalPermissionAllow('session-1', 'perm-1', {
    directory: '/repo',
    patterns,
  });
  for (const scope of ['project', 'session', 'global']) {
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
      'POST',
      `/varro/permission/${scope}-allow?directory=%2Frepo`,
      { sessionId: 'session-1', permissionId: 'perm-1', patterns }
    );
  }
  await client.varro.openCodeGlobalPermissionConfig();
  await client.varro.saveOpenCodeGlobalPermissionConfig([]);
  expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
    'GET',
    '/varro/opencode-config/global-permissions'
  );
  expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
    'POST',
    '/varro/opencode-config/global-permissions',
    { rules: [] }
  );
});

it('sends native form replies without a positional answers wrapper', async () => {
  const { client } = await loadClient();
  const reply = {
    kind: 'native-form',
    sessionID: 'ses_child',
    answer: { enabled: false, count: 0, selected: ['b'] },
  } as const;
  await client.question.reply('frm_one', {
    ...reply,
    answer: { ...reply.answer, selected: ['b'] },
  });
  expect(bridgeMocks.apiCall).toHaveBeenCalledWith('POST', '/question/frm_one/reply', reply);
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function emitMessage(message: TestInboundMessage) {
  for (const handler of bridgeMocks.messageHandlers) handler(fixture<ExtensionMessage>(message));
}

beforeEach(() => {
  vi.resetModules();
  bridgeMocks.apiCall.mockReset();
  bridgeMocks.postMessage.mockReset();
  bridgeMocks.onMessage.mockClear();
  bridgeMocks.messageHandlers.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('client', () => {
  it.each(['low', undefined])(
    'forwards command effort %s without adding a default variant',
    async (variant) => {
      const { client } = await loadClient();
      const body: Parameters<ClientApi['session']['command']>[1] = {
        command: 'find-skills',
        arguments: 'first\n\nsecond',
        model: 'openai/gpt-5.5',
      };
      if (variant) body.variant = variant;

      await client.session.command('session-1', body, { directory: '/repo' });

      expect(bridgeMocks.apiCall).toHaveBeenCalledExactlyOnceWith(
        'POST',
        '/session/session-1/command?directory=%2Frepo',
        body
      );
      if (!variant) expect(bridgeMocks.apiCall.mock.calls[0]?.[2]).not.toHaveProperty('variant');
    }
  );

  it('hides moved links through a host-owned endpoint scoped to the list folder', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue(true);
    expect(await client.varro.session.hideTransfer('moved', { directory: '/old repo' })).toBe(true);
    expect(bridgeMocks.apiCall).toHaveBeenCalledExactlyOnceWith(
      'POST',
      '/varro/session-transfer/hide?directory=%2Fold+repo',
      { sessionID: 'moved' }
    );
  });
  it('routes saved-permission edits through the scoped host-owned endpoint', async () => {
    const { client } = await loadClient();
    await client.varro.updateServerMemoryPermission(
      'session-1',
      'saved-1',
      {
        permission: 'bash',
        pattern: 'git diff *',
      },
      { directory: '/repo one' }
    );
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
      'PATCH',
      '/varro/permission/server-memory?directory=%2Frepo+one',
      {
        sessionId: 'session-1',
        id: 'saved-1',
        permission: 'bash',
        pattern: 'git diff *',
      }
    );
  });

  it('keeps archive changes in the common session update contract', async () => {
    const { client } = await loadClient();
    await client.session.update(
      'session one',
      { time: { archived: null } },
      { directory: '/repo' }
    );
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
      'PATCH',
      '/session/session%20one?directory=%2Frepo',
      { time: { archived: null } }
    );
  });

  it('encodes and scopes service choices and stops to a specific session process', async () => {
    const { client } = await loadClient();
    const controller = new AbortController();
    const options = { directory: '/repo', signal: controller.signal };
    bridgeMocks.apiCall.mockResolvedValue(true);
    await client.session.setBackgroundProcessService('ses own', 'shell/1', true, options);
    await client.session.stopBackgroundProcess('ses own', 'shell/1', options);
    expect(bridgeMocks.apiCall).toHaveBeenNthCalledWith(
      1,
      'PATCH',
      '/session/ses%20own/background-process/shell%2F1?directory=%2Frepo',
      { service: true },
      { signal: controller.signal }
    );
    expect(bridgeMocks.apiCall).toHaveBeenNthCalledWith(
      2,
      'DELETE',
      '/session/ses%20own/background-process/shell%2F1?directory=%2Frepo',
      undefined,
      { signal: controller.signal }
    );
  });
  it('scopes process reads to the session directory and validates byte-cursor output', async () => {
    const { client } = await loadClient();
    const controller = new AbortController();
    bridgeMocks.apiCall
      .mockResolvedValueOnce([
        {
          id: 'shell-1',
          status: 'running',
          command: 'npm test',
          cwd: '/repo',
          time: { started: 100 },
        },
      ])
      .mockResolvedValueOnce({ output: 'ok', cursor: 2, size: 2, truncated: false });
    expect(
      await client.session.backgroundProcesses('ses_own', {
        directory: '/repo',
        signal: controller.signal,
      })
    ).toHaveLength(1);
    expect(
      await client.session.backgroundProcessOutput('ses_own', 'shell-1', {
        directory: '/repo',
        cursor: 0,
        signal: controller.signal,
      })
    ).toEqual({ output: 'ok', cursor: 2, size: 2, truncated: false });
    expect(bridgeMocks.apiCall).toHaveBeenNthCalledWith(
      1,
      'GET',
      '/session/ses_own/background-process?directory=%2Frepo',
      undefined,
      { signal: controller.signal }
    );
    expect(bridgeMocks.apiCall).toHaveBeenNthCalledWith(
      2,
      'GET',
      '/session/ses_own/background-process/shell-1/output?directory=%2Frepo&cursor=0',
      undefined,
      { signal: controller.signal }
    );
    bridgeMocks.apiCall
      .mockResolvedValueOnce([{ id: 'invalid' }])
      .mockResolvedValueOnce({ output: 'ok', cursor: -1 });
    await expect(client.session.backgroundProcesses('ses_own')).rejects.toThrow();
    await expect(client.session.backgroundProcessOutput('ses_own', 'shell-1')).rejects.toThrow();
  });
  it('marks only interrupted recovery prompts for host admission checks', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue(undefined);

    await client.session.sendAsync(
      'session-1',
      { messageID: 'msg_recovery', parts: [{ type: 'text', text: 'Continue' }] },
      { directory: '/repo', interruptedRecovery: true }
    );

    expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
      'POST',
      '/session/session-1/prompt_async?directory=%2Frepo',
      { messageID: 'msg_recovery', parts: [{ type: 'text', text: 'Continue' }] },
      { interruptedRecovery: true }
    );
  });

  it('adds the owning session only to automatic permission reply metadata', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue(true);

    await client.session.respondPermission('session-auto', 'permission-auto', 'once', {
      permissionAutomationLease: 7,
    });
    await client.session.respondPermission('session-manual', 'permission-manual', 'reject');

    expect(bridgeMocks.apiCall.mock.calls).toEqual([
      [
        'POST',
        '/permission/permission-auto/reply',
        { reply: 'once' },
        {
          permissionAutomationLease: 7,
          permissionAutomationSessionID: 'session-auto',
        },
      ],
      ['POST', '/permission/permission-manual/reply', { reply: 'reject' }],
    ]);
  });

  it('sends trimmed rejection instructions only with reject replies', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue(true);

    await client.session.respondPermission('session-1', 'permission-reject', 'reject', {
      message: '  Use pnpm instead.  ',
    });
    await client.session.respondPermission('session-1', 'permission-blank', 'reject', {
      message: '   ',
    });
    await client.session.respondPermission('session-1', 'permission-once', 'once', {
      message: 'ignored',
    });

    expect(bridgeMocks.apiCall.mock.calls).toEqual([
      [
        'POST',
        '/permission/permission-reject/reply',
        { reply: 'reject', message: 'Use pnpm instead.' },
      ],
      ['POST', '/permission/permission-blank/reply', { reply: 'reject' }],
      ['POST', '/permission/permission-once/reply', { reply: 'once' }],
    ]);
  });

  it('loads a bounded session page with continuation metadata', async () => {
    const { client } = await loadClient();
    const sessions = [{ id: 'session-1' }];
    bridgeMocks.apiCall.mockResolvedValue({ items: sessions, hasMore: true });

    await expect(client.session.list({ limit: 100 })).resolves.toEqual({
      items: sessions,
      hasMore: true,
    });
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith('GET', '/session?limit=100');
  });

  it('preserves incomplete session-page metadata', async () => {
    const { client } = await loadClient();
    const sessions = [{ id: 'session-1' }];
    bridgeMocks.apiCall.mockResolvedValue({
      items: sessions,
      hasMore: false,
      incomplete: true,
      unavailableDirectories: ['/repo-b'],
    });

    await expect(client.session.list({ limit: 100 })).resolves.toEqual({
      items: sessions,
      hasMore: false,
      incomplete: true,
      unavailableDirectories: ['/repo-b'],
    });
  });

  it('uses OpenCode native session search with encoded query parameters', async () => {
    const { client } = await loadClient();
    const controller = new AbortController();
    const sessions = [{ id: 'session-1' }];
    bridgeMocks.apiCall.mockResolvedValue({ items: sessions, hasMore: false });

    await expect(
      client.session.list({
        limit: 30,
        search: 'dark mode & contrast',
        roots: true,
        signal: controller.signal,
      })
    ).resolves.toEqual({ items: sessions, hasMore: false });
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
      'GET',
      '/session?limit=30&search=dark+mode+%26+contrast&roots=true',
      undefined,
      { signal: controller.signal }
    );
  });

  it('rejects malformed session page metadata', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue({ items: [], hasMore: 'yes' });

    await expect(client.session.list({ limit: 100 })).rejects.toThrow(
      'a session page with a boolean hasMore value'
    );

    bridgeMocks.apiCall.mockResolvedValue({ items: [], hasMore: false, incomplete: 'yes' });
    await expect(client.session.list({ limit: 100 })).rejects.toThrow(
      'a session page with a boolean incomplete value'
    );

    bridgeMocks.apiCall.mockResolvedValue({
      items: [],
      hasMore: false,
      unavailableDirectories: [1],
    });
    await expect(client.session.list({ limit: 100 })).rejects.toThrow(
      'a session page with string unavailableDirectories'
    );
  });

  it('forwards health, session, config, agent, and question requests to the api bridge', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockImplementation((_method: string, path: string) => {
      if (path === '/global/health') return Promise.resolve({ healthy: true, version: '1.0.0' });
      if (path === '/session/status') return Promise.resolve({});
      if (path === '/config/providers') return Promise.resolve({ providers: [], default: {} });
      if (path === '/model/default') return Promise.resolve(null);
      if (path === '/provider') return Promise.resolve({ all: [], default: {}, connected: [] });
      if (path === '/provider/auth') return Promise.resolve({});
      if (path === '/mcp/browser%20server/auth') {
        return Promise.resolve({
          authorizationUrl: 'https://mcp.example.com/authorize',
          oauthState: 'state-1',
        });
      }
      return Promise.resolve([]);
    });

    await client.health();
    await client.command.list();
    await client.session.list();
    await client.session.get('session-1');
    await client.session.update('session-1', { title: 'Renamed' });
    await client.session.fork('session-1');
    await client.session.fork('session-1', 'message-1');
    await client.session.delete('session-1');
    await client.session.abort('session-1');
    await client.session.share('session-1');
    await client.session.unshare('session-1');
    await client.session.init('session-1', {
      messageID: 'message-1',
      providerID: 'openai',
      modelID: 'gpt-4.1',
    });
    await client.session.diff('session-1');
    await client.session.diff('session-1', 'message-1');
    await client.session.status();
    await client.session.messages('session-1');
    await client.session.messages('session-1', { limit: 200 });
    await client.session.deleteMessage('session-1', 'message-1');
    await client.session.todos('session-1');
    await client.session.sendAsync('session-1', {
      messageID: 'msg-1',
      parts: [{ type: 'text', text: 'Hello' }],
      model: { providerID: 'openai', modelID: 'gpt-4.1' },
      agent: 'build',
      noReply: true,
      variant: 'high',
    });
    await client.session.sendAsync('session-1', {
      parts: [
        { type: 'text', text: 'Steer now' },
        { type: 'text', text: '[Working directory: /repo]' },
        { type: 'file', url: 'blob:image-1', mime: 'image/png', filename: 'image.png' },
      ],
      delivery: 'steer',
    });
    await client.session.respondPermission('session-1', 'perm-1', 'always');
    await client.session.persistProjectPermissionAllow('session-1', 'perm-1', {
      directory: '/repo',
    });
    await client.session.allowPermissionForSession('session-1', 'perm-1', {
      directory: '/repo',
    });
    await client.session.revert('session-1', 'message-1');
    await client.session.unrevert('session-1');
    await client.session.compact('session-1', { providerID: 'openai', modelID: 'gpt-4.1' });
    await client.session.command('session-1', {
      command: 'test',
      arguments: '--watch',
      agent: 'build',
      model: 'openai/gpt-4.1',
      messageID: 'message-1',
    });
    await client.config.providers();
    await client.config.providerCatalog();
    await client.config.providerAuth();
    await client.config.authorizeProvider({ providerID: 'openai', method: 0 });
    await client.config.completeProviderAuth({ providerID: 'openai', method: 0, code: 'code-1' });
    await client.config.connectApiProvider({ providerID: 'anthropic', key: 'key-1' });
    await client.config.disconnectProvider('openai');
    await client.config.workspaceStatus();
    await client.mcp.authenticate('browser server');
    await client.mcp.startAuth('browser server');
    await client.mcp.completeAuth('browser server', 'oauth-code');
    await client.mcp.completeAuth('browser server', 'oauth-code', 'attempt-1');
    await client.mcp.removeAuth('browser server');
    await client.agent.list();
    await client.question.list();
    await client.permission.list();
    await client.question.reply('question-1', [['Yes'], ['No']]);
    await client.question.reject('question-1');
    await client.varro.resolveWorkspacePath('package.json');
    await client.varro.pickWorkspaceFile();

    expect(bridgeMocks.apiCall.mock.calls).toEqual([
      ['GET', '/global/health'],
      ['GET', '/command'],
      ['GET', '/session'],
      ['GET', '/session/session-1'],
      ['PATCH', '/session/session-1', { title: 'Renamed' }],
      ['POST', '/session/session-1/fork', undefined],
      ['POST', '/session/session-1/fork', { messageID: 'message-1' }],
      ['DELETE', '/session/session-1'],
      ['POST', '/session/session-1/abort', undefined, { retries: 0 }],
      ['POST', '/session/session-1/share'],
      ['DELETE', '/session/session-1/share'],
      [
        'POST',
        '/session/session-1/init',
        { messageID: 'message-1', providerID: 'openai', modelID: 'gpt-4.1' },
      ],
      ['GET', '/session/session-1/diff'],
      ['GET', '/session/session-1/diff?messageID=message-1'],
      ['GET', '/session/status'],
      ['GET', '/session/session-1/message'],
      ['GET', '/session/session-1/message?limit=200'],
      ['DELETE', '/session/session-1/message/message-1'],
      ['GET', '/session/session-1/todo'],
      [
        'POST',
        '/session/session-1/prompt_async',
        {
          messageID: 'msg-1',
          parts: [{ type: 'text', text: 'Hello' }],
          model: { providerID: 'openai', modelID: 'gpt-4.1' },
          agent: 'build',
          noReply: true,
          variant: 'high',
        },
      ],
      [
        'POST',
        '/session/session-1/prompt_async',
        {
          parts: [
            { type: 'text', text: 'Steer now' },
            { type: 'text', text: '[Working directory: /repo]' },
            { type: 'file', url: 'blob:image-1', mime: 'image/png', filename: 'image.png' },
          ],
        },
      ],
      ['POST', '/permission/perm-1/reply', { reply: 'always' }],
      [
        'POST',
        '/varro/permission/project-allow?directory=%2Frepo',
        { sessionId: 'session-1', permissionId: 'perm-1' },
      ],
      [
        'POST',
        '/varro/permission/session-allow?directory=%2Frepo',
        { sessionId: 'session-1', permissionId: 'perm-1' },
      ],
      ['POST', '/session/session-1/revert', { messageID: 'message-1' }],
      ['POST', '/session/session-1/unrevert'],
      ['POST', '/session/session-1/summarize', { providerID: 'openai', modelID: 'gpt-4.1' }],
      [
        'POST',
        '/session/session-1/command',
        {
          command: 'test',
          arguments: '--watch',
          agent: 'build',
          model: 'openai/gpt-4.1',
          messageID: 'message-1',
        },
      ],
      ['GET', '/config/providers'],
      ['GET', '/model/default', undefined, { signal: expect.any(AbortSignal), retries: 0 }],
      ['GET', '/provider'],
      ['GET', '/provider/auth'],
      ['POST', '/provider/openai/oauth/authorize', { method: 0 }],
      [
        'POST',
        '/provider/openai/oauth/callback',
        { method: 0, code: 'code-1' },
        { timeoutMs: 315_000, retries: 0 },
      ],
      ['PUT', '/auth/anthropic', { type: 'api', key: 'key-1' }],
      ['DELETE', '/auth/openai'],
      ['GET', '/experimental/workspace/status'],
      ['POST', '/mcp/browser%20server/auth/authenticate'],
      ['POST', '/mcp/browser%20server/auth'],
      ['POST', '/mcp/browser%20server/auth/callback', { code: 'oauth-code' }],
      [
        'POST',
        '/mcp/browser%20server/auth/callback',
        { code: 'oauth-code', attemptID: 'attempt-1' },
      ],
      ['DELETE', '/mcp/browser%20server/auth'],
      ['GET', '/agent'],
      ['GET', '/question'],
      ['GET', '/permission'],
      ['POST', '/question/question-1/reply', { answers: [['Yes'], ['No']] }],
      ['POST', '/question/question-1/reject'],
      ['GET', '/varro/workspace-path/resolve?path=package.json'],
      ['GET', '/varro/workspace-file/pick'],
    ]);
  });

  it.each([null, {}, { healthy: 'true', version: '1.0.0' }, { healthy: true, version: 1 }])(
    'rejects malformed health payload %#',
    async (response) => {
      const { client } = await loadClient();
      bridgeMocks.apiCall.mockResolvedValue(response);

      await expect(client.health()).rejects.toThrow('/global/health');
    }
  );

  it.each(['question', 'permission'] as const)('validates partial %s coverage', async (kind) => {
    const { client } = await loadClient();
    const partial = {
      items: [{ id: 'q', sessionID: 'local' }],
      unavailableSessionIDs: ['missing'],
    };
    bridgeMocks.apiCall.mockResolvedValueOnce(partial);
    await expect(client[kind].list()).resolves.toEqual(partial);
    bridgeMocks.apiCall.mockResolvedValueOnce({ items: [], unavailableSessionIDs: [null] });
    await expect(client[kind].list()).rejects.toThrow(`/${kind}`);
  });

  it('rejects malformed collection payloads with the endpoint in the error', async () => {
    const { client } = await loadClient();
    const requests = [
      { path: '/session', load: () => client.session.list() },
      { path: '/session/status', load: () => client.session.status() },
      { path: '/session/session-1/message', load: () => client.session.messages('session-1') },
      { path: '/config/providers', load: () => client.config.providers() },
      { path: '/agent', load: () => client.agent.list() },
      { path: '/command', load: () => client.command.list() },
      { path: '/mcp', load: () => client.mcp.status() },
      { path: '/lsp', load: () => client.lsp.status() },
      { path: '/question', load: () => client.question.list() },
      { path: '/permission', load: () => client.permission.list() },
      { path: '/vcs/status', load: () => client.file.status() },
    ];

    for (const request of requests) {
      bridgeMocks.apiCall.mockResolvedValueOnce(null);
      if (request.path === '/config/providers') bridgeMocks.apiCall.mockResolvedValueOnce(null);
      await expect(request.load()).rejects.toThrow(request.path);
    }
  });

  it.each([
    { providers: {}, default: {} },
    { providers: [], default: [] },
  ])('rejects malformed provider containers %#', async (response) => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue(response);

    await expect(client.config.providers()).rejects.toThrow('/config/providers');
  });

  it('loads the exact server default model with provider metadata', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockImplementation((_method: string, path: string) => {
      if (path === '/config/providers') {
        return Promise.resolve({ providers: [], default: { openai: 'gpt-provider' } });
      }
      return Promise.resolve({ providerID: 'anthropic', modelID: 'claude-current' });
    });

    await expect(client.config.providers()).resolves.toEqual({
      providers: [],
      default: { openai: 'gpt-provider' },
      defaultModel: { providerID: 'anthropic', modelID: 'claude-current' },
    });
    expect(bridgeMocks.apiCall.mock.calls).toEqual([
      ['GET', '/config/providers'],
      ['GET', '/model/default', undefined, { signal: expect.any(AbortSignal), retries: 0 }],
    ]);
  });

  it('validates the optional startup failure inventory and passes cancellation', async () => {
    const { client } = await loadClient();
    const signal = new AbortController().signal;
    bridgeMocks.apiCall.mockResolvedValue([
      { kind: 'mcp', name: 'atlassian', timedOut: true },
      { kind: 'plugin', name: 'invalid', timedOut: 'yes' },
      { kind: 'unknown', name: 'invalid', timedOut: false },
    ]);
    await expect(client.config.startupDiagnostics(signal)).resolves.toEqual([
      { kind: 'mcp', name: 'atlassian', timedOut: true },
    ]);
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
      'GET',
      '/varro/startup-diagnostics',
      undefined,
      { signal, retries: 0 }
    );
  });

  it('bounds and cancels an optional default lookup without losing provider metadata', async () => {
    vi.useFakeTimers();
    try {
      const { client } = await loadClient();
      const late = createDeferred<{ providerID: string; modelID: string }>();
      let signal: AbortSignal | undefined;
      bridgeMocks.apiCall.mockImplementation(
        (_method: string, path: string, _body: undefined, options?: { signal?: AbortSignal }) => {
          if (path === '/config/providers')
            return Promise.resolve({ providers: [], default: { openai: 'fallback' } });
          signal = options?.signal;
          return late.promise;
        }
      );
      const loading = client.config.providers();
      await vi.advanceTimersByTimeAsync(1_000);
      const providers = await loading;
      expect(providers).toEqual({
        providers: [],
        default: { openai: 'fallback' },
        defaultModel: undefined,
      });
      expect(signal?.aborted).toBe(true);
      late.resolve({ providerID: 'other', modelID: 'late' });
      await Promise.resolve();
      expect(providers.defaultModel).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('propagates startup cancellation to provider and optional default reads', async () => {
    const { client } = await loadClient();
    const controller = new AbortController();
    const signals = new Map<string, AbortSignal>();
    bridgeMocks.apiCall.mockImplementation(
      (_method: string, path: string, _body: undefined, options?: { signal?: AbortSignal }) => {
        const signal = options?.signal;
        if (!signal) throw new Error('Expected a cancellable catalog read');
        signals.set(path, signal);
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
    );
    const loading = client.config.providers(controller.signal);
    await Promise.resolve();
    expect(signals.get('/config/providers')).toBe(controller.signal);
    expect(signals.get('/model/default')).toBeInstanceOf(AbortSignal);
    const rejected = expect(loading).rejects.toThrow('catalog cancelled');
    controller.abort(new Error('catalog cancelled'));
    await rejected;
    expect(signals.get('/model/default')?.aborted).toBe(true);
  });

  it('preserves explicit null and falls back when the optional default endpoint is unavailable', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockImplementation((_method: string, path: string) => {
      if (path === '/config/providers') return Promise.resolve({ providers: [], default: {} });
      return Promise.resolve(null);
    });
    await expect(client.config.providers()).resolves.toMatchObject({ defaultModel: null });

    bridgeMocks.apiCall.mockImplementation((_method: string, path: string) => {
      if (path === '/config/providers') return Promise.resolve({ providers: [], default: {} });
      return Promise.reject(new Error('404 Not Found'));
    });
    await expect(client.config.providers()).resolves.toMatchObject({ defaultModel: undefined });

    bridgeMocks.apiCall.mockImplementation((_method: string, path: string) => {
      if (path === '/config/providers') return Promise.resolve({ providers: [], default: {} });
      return Promise.reject(new Error('500 Server Error'));
    });
    await expect(client.config.providers()).resolves.toMatchObject({ defaultModel: undefined });

    bridgeMocks.apiCall.mockImplementation((_method: string, path: string) => {
      if (path === '/config/providers') {
        return Promise.resolve({ providers: [{ id: 'openai', models: {} }], default: {} });
      }
      return Promise.resolve('<!doctype html><title>OpenCode</title>');
    });
    await expect(client.config.providers()).resolves.toEqual({
      providers: [{ id: 'openai', models: {} }],
      default: {},
      defaultModel: undefined,
    });
  });

  it('shows the Claude Agent provider as Claude without overriding custom names', async () => {
    const { client } = await loadClient();
    const providers = [
      { id: 'claude-agent', name: 'Claude Agent', models: {} },
      { id: 'anthropic', name: 'Claude Agent', models: {} },
    ];
    bridgeMocks.apiCall.mockImplementation((_method: string, path: string) => {
      if (path === '/config/providers') return Promise.resolve({ providers, default: {} });
      if (path === '/provider')
        return Promise.resolve({ all: providers, default: {}, connected: ['claude-agent'] });
      return Promise.reject(new Error('404 Not Found'));
    });

    const expected = [
      { id: 'claude-agent', name: 'Claude', models: {} },
      { id: 'anthropic', name: 'Claude Agent', models: {} },
    ];
    await expect(client.config.providers()).resolves.toMatchObject({ providers: expected });
    await expect(client.config.providerCatalog()).resolves.toMatchObject({ all: expected });

    bridgeMocks.apiCall.mockImplementation((_method: string, path: string) =>
      path === '/config/providers'
        ? Promise.resolve({
            providers: [{ id: 'claude-agent', name: 'Work Claude', models: {} }],
            default: {},
          })
        : Promise.reject(new Error('404 Not Found'))
    );
    await expect(client.config.providers()).resolves.toMatchObject({
      providers: [{ id: 'claude-agent', name: 'Work Claude' }],
    });
  });

  it.each([
    {
      path: '/provider/auth',
      response: [],
      load: (client: ClientApi) => client.config.providerAuth(),
    },
    {
      path: '/experimental/workspace/status',
      response: {},
      load: (client: ClientApi) => client.config.workspaceStatus(),
    },
  ])('rejects a malformed $path response', async ({ path, response, load }) => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue(response);

    await expect(load(client)).rejects.toThrow(path);
  });

  it('unwraps cursor-paginated message responses', async () => {
    const { client } = await loadClient();
    const items = [{ info: { id: 'message-1' }, parts: [] }];
    bridgeMocks.apiCall.mockResolvedValue({ items, nextCursor: 'cursor with spaces' });

    const result = await client.session.messages('session-1', {
      limit: 200,
      before: 'previous/cursor',
    });

    expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
      'GET',
      '/session/session-1/message?limit=200&before=previous%2Fcursor'
    );
    expect(result).toBe(items);
    expect(result.nextCursor).toBe('cursor with spaces');
  });

  it('preserves direct message page responses', async () => {
    const { client } = await loadClient();
    const items = [{ info: { id: 'message-1' }, parts: [] }];
    bridgeMocks.apiCall.mockResolvedValue(items);

    const result = await client.session.messages('session-1');

    expect(result).toBe(items);
  });

  it.each([{ items: {} }, { items: [], nextCursor: 42 }])(
    'rejects malformed wrapped message page %#',
    async (response) => {
      const { client } = await loadClient();
      bridgeMocks.apiCall.mockResolvedValue(response);

      await expect(client.session.messages('session-1')).rejects.toThrow(
        '/session/session-1/message'
      );
    }
  );

  it('suppresses OpenCode share URLs after a confirmed local unshare', async () => {
    const { client } = await loadClient();
    const { markSessionShared, markSessionUnshared } = await import('./session-share-overrides');
    const sharedSession = {
      id: 'session-1',
      projectID: 'project-1',
      directory: '/repo',
      title: 'Shared session',
      version: '1',
      share: { url: 'https://share.test/session-1' },
      time: { created: 1, updated: 2 },
    };
    bridgeMocks.apiCall
      .mockResolvedValueOnce([sharedSession])
      .mockResolvedValueOnce(sharedSession)
      .mockResolvedValueOnce(sharedSession);

    markSessionUnshared('session-1');

    await expect(client.session.list()).resolves.toEqual([{ ...sharedSession, share: undefined }]);
    await expect(client.session.get('session-1')).resolves.toEqual({
      ...sharedSession,
      share: undefined,
    });

    markSessionShared('session-1');
    await expect(client.session.get('session-1')).resolves.toEqual(sharedSession);
  });

  it('creates sessions with an empty body when none is provided', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue({ id: 'session-1' });

    await client.session.create();

    expect(bridgeMocks.apiCall).toHaveBeenCalledWith('POST', '/session', {});
  });

  it('scopes session creation, prompts, and sharing to an explicit workspace directory', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue({ id: 'session-1' });

    await client.session.create({ title: 'Ralph' }, { directory: '/workspace with spaces' });
    await client.session.sendAsync(
      'session-1',
      { parts: [{ type: 'text', text: 'Anchor' }], noReply: true },
      { directory: '/workspace with spaces' }
    );
    await client.session.share('session-1', { directory: '/workspace with spaces' });
    await client.session.unshare('session-1', { directory: '/workspace with spaces' });

    expect(bridgeMocks.apiCall).toHaveBeenNthCalledWith(
      1,
      'POST',
      '/session?directory=%2Fworkspace+with+spaces',
      { title: 'Ralph' }
    );
    expect(bridgeMocks.apiCall).toHaveBeenNthCalledWith(
      2,
      'POST',
      '/session/session-1/prompt_async?directory=%2Fworkspace+with+spaces',
      { parts: [{ type: 'text', text: 'Anchor' }], noReply: true }
    );
    expect(bridgeMocks.apiCall).toHaveBeenNthCalledWith(
      3,
      'POST',
      '/session/session-1/share?directory=%2Fworkspace+with+spaces'
    );
    expect(bridgeMocks.apiCall).toHaveBeenNthCalledWith(
      4,
      'DELETE',
      '/session/session-1/share?directory=%2Fworkspace+with+spaces'
    );
  });

  it.each([
    {
      name: 'session get',
      method: 'GET',
      path: '/session/segment%20%2F%5C%3F%23%25%26%3D',
      request: (client: ClientApi, value: string) => client.session.get(value),
    },
    {
      name: 'session update',
      method: 'PATCH',
      path: '/session/segment%20%2F%5C%3F%23%25%26%3D',
      request: (client: ClientApi, value: string) => client.session.update(value, {}),
    },
    {
      name: 'session fork',
      method: 'POST',
      path: '/session/segment%20%2F%5C%3F%23%25%26%3D/fork',
      request: (client: ClientApi, value: string) => client.session.fork(value),
    },
    {
      name: 'session delete',
      method: 'DELETE',
      path: '/session/segment%20%2F%5C%3F%23%25%26%3D',
      request: (client: ClientApi, value: string) => client.session.delete(value),
    },
    {
      name: 'session abort',
      method: 'POST',
      path: '/session/segment%20%2F%5C%3F%23%25%26%3D/abort',
      request: (client: ClientApi, value: string) => client.session.abort(value),
    },
    {
      name: 'session share',
      method: 'POST',
      path: '/session/segment%20%2F%5C%3F%23%25%26%3D/share',
      request: (client: ClientApi, value: string) => client.session.share(value),
    },
    {
      name: 'session unshare',
      method: 'DELETE',
      path: '/session/segment%20%2F%5C%3F%23%25%26%3D/share',
      request: (client: ClientApi, value: string) => client.session.unshare(value),
    },
    {
      name: 'session init',
      method: 'POST',
      path: '/session/segment%20%2F%5C%3F%23%25%26%3D/init',
      request: (client: ClientApi, value: string) =>
        client.session.init(value, {
          messageID: 'message-1',
          providerID: 'openai',
          modelID: 'gpt',
        }),
    },
    {
      name: 'session diff',
      method: 'GET',
      path: '/session/segment%20%2F%5C%3F%23%25%26%3D/diff',
      request: (client: ClientApi, value: string) => client.session.diff(value),
    },
    {
      name: 'session messages',
      method: 'GET',
      path: '/session/segment%20%2F%5C%3F%23%25%26%3D/message',
      request: (client: ClientApi, value: string) => client.session.messages(value),
    },
    {
      name: 'session message delete',
      method: 'DELETE',
      path: '/session/segment%20%2F%5C%3F%23%25%26%3D/message/segment%20%2F%5C%3F%23%25%26%3D',
      request: (client: ClientApi, value: string) => client.session.deleteMessage(value, value),
    },
    {
      name: 'session todos',
      method: 'GET',
      path: '/session/segment%20%2F%5C%3F%23%25%26%3D/todo',
      request: (client: ClientApi, value: string) => client.session.todos(value),
    },
    {
      name: 'session revert',
      method: 'POST',
      path: '/session/segment%20%2F%5C%3F%23%25%26%3D/revert',
      request: (client: ClientApi, value: string) => client.session.revert(value, 'message-1'),
    },
    {
      name: 'session unrevert',
      method: 'POST',
      path: '/session/segment%20%2F%5C%3F%23%25%26%3D/unrevert',
      request: (client: ClientApi, value: string) => client.session.unrevert(value),
    },
    {
      name: 'session compact',
      method: 'POST',
      path: '/session/segment%20%2F%5C%3F%23%25%26%3D/summarize',
      request: (client: ClientApi, value: string) =>
        client.session.compact(value, { providerID: 'openai', modelID: 'gpt' }),
    },
    {
      name: 'session command',
      method: 'POST',
      path: '/session/segment%20%2F%5C%3F%23%25%26%3D/command',
      request: (client: ClientApi, value: string) =>
        client.session.command(value, { command: 'test', arguments: '' }),
    },
    {
      name: 'permission reply',
      method: 'POST',
      path: '/permission/segment%20%2F%5C%3F%23%25%26%3D/reply',
      request: (client: ClientApi, value: string) =>
        client.session.respondPermission('session-1', value, 'once'),
    },
    {
      name: 'question reply',
      method: 'POST',
      path: '/question/segment%20%2F%5C%3F%23%25%26%3D/reply',
      request: (client: ClientApi, value: string) => client.question.reply(value, []),
    },
    {
      name: 'question reject',
      method: 'POST',
      path: '/question/segment%20%2F%5C%3F%23%25%26%3D/reject',
      request: (client: ClientApi, value: string) => client.question.reject(value),
    },
  ])('encodes reserved characters in the $name path', async ({ method, path, request }) => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue([]);

    await request(client, 'segment /\\?#%&=');

    expect(bridgeMocks.apiCall).toHaveBeenCalledOnce();
    expect(bridgeMocks.apiCall.mock.calls[0]?.slice(0, 2)).toEqual([method, path]);
  });

  it('encodes the session diff message ID as a query parameter', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue([]);

    await client.session.diff('session /\\?#%', 'message /\\?#%&=');

    expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
      'GET',
      '/session/session%20%2F%5C%3F%23%25/diff?messageID=message+%2F%5C%3F%23%25%26%3D'
    );
  });

  it('builds provider limit query parameters only when a model is selected', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue({ status: 'available' });

    await client.config.providerLimit('openai');
    await client.config.providerLimit('openai', 'gpt-4.1');
    await client.config.providerLimit('openai', null);

    expect(bridgeMocks.apiCall).toHaveBeenNthCalledWith(
      1,
      'GET',
      '/varro/provider-limit?providerID=openai'
    );
    expect(bridgeMocks.apiCall).toHaveBeenNthCalledWith(
      2,
      'GET',
      '/varro/provider-limit?providerID=openai&modelID=gpt-4.1'
    );
    expect(bridgeMocks.apiCall).toHaveBeenNthCalledWith(
      3,
      'GET',
      '/varro/provider-limit?providerID=openai'
    );
  });

  it('tracks workspace status event summaries from newer servers', async () => {
    const { getWorkspaceStatusEventSummary } = await loadClient();

    emitMessage({
      type: 'server/event',
      payload: {
        type: 'workspace.status',
        properties: { workspaceID: 'ws-1', status: 'connecting' },
      },
    });
    emitMessage({
      type: 'server/event',
      payload: { type: 'workspace.ready', properties: { name: 'Main workspace' } },
    });

    expect(getWorkspaceStatusEventSummary()).toEqual({
      entries: [{ workspaceID: 'ws-1', status: 'connecting' }],
      latest: { type: 'workspace.ready', message: 'Main workspace' },
    });
  });

  it('treats malformed recycle bin payloads as empty', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue('<!doctype html><html></html>');

    await expect(client.varro.recycleBin.list()).resolves.toEqual([]);
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith('GET', '/varro/session-trash');
  });

  it('dedupes concurrent session status requests', async () => {
    const { client } = await loadClient();
    const deferred = Promise.resolve({ 'session-1': { type: 'idle' } });
    bridgeMocks.apiCall.mockReturnValue(deferred);

    const [first, second] = await Promise.all([client.session.status(), client.session.status()]);

    expect(first).toEqual({ 'session-1': { type: 'idle' } });
    expect(second).toEqual({ 'session-1': { type: 'idle' } });
    expect(bridgeMocks.apiCall).toHaveBeenCalledTimes(1);
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith('GET', '/session/status');
  });

  it('bypasses an older shared status read for a process mutation refresh', async () => {
    const { client } = await loadClient();
    const old = createDeferred<unknown>();
    bridgeMocks.apiCall.mockReturnValueOnce(old.promise).mockResolvedValueOnce({
      'session-1': { type: 'idle', backgroundServices: 1 },
    });
    const oldRequest = client.session.status();
    const controller = new AbortController();
    expect(await client.session.status({ fresh: true, signal: controller.signal })).toEqual({
      'session-1': { type: 'idle', backgroundServices: 1 },
    });
    expect(bridgeMocks.apiCall).toHaveBeenCalledTimes(2);
    expect(bridgeMocks.apiCall).toHaveBeenLastCalledWith('GET', '/session/status', undefined, {
      signal: controller.signal,
    });
    old.resolve({});
    await oldRequest;
  });

  it.each(['question', 'permission'] as const)(
    'starts independent %s snapshots across an ask event',
    async (kind) => {
      const { client } = await loadClient();
      const old = createDeferred<unknown>();
      const fresh = createDeferred<unknown>();
      bridgeMocks.apiCall.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
      const first = client[kind].list();
      const ask = { id: 'new-ask', sessionID: 'session-1' };
      emitMessage({ type: 'server/event', payload: { type: `${kind}.asked`, properties: ask } });
      const second = client[kind].list();
      expect(bridgeMocks.apiCall).toHaveBeenCalledTimes(2);
      expect(bridgeMocks.apiCall).toHaveBeenLastCalledWith('GET', `/${kind}`);
      old.resolve([]);
      await expect(first).resolves.toEqual([]);
      fresh.resolve([ask]);
      await expect(second).resolves.toEqual([ask]);
    }
  );

  it.each([
    {
      name: 'session status',
      path: '/session/status',
      load: (client: ClientApi) => client.session.status(),
      oldValue: { old: { type: 'idle' } },
      newValue: { current: { type: 'busy' } },
    },
    {
      name: 'questions',
      path: '/question',
      load: (client: ClientApi) => client.question.list(),
      oldValue: [{ id: 'old-question' }],
      newValue: [{ id: 'current-question' }],
    },
    {
      name: 'permissions',
      path: '/permission',
      load: (client: ClientApi) => client.permission.list(),
      oldValue: [{ id: 'old-permission' }],
      newValue: [{ id: 'current-permission' }],
    },
  ])(
    'detaches an in-flight $name request when workspace caches are invalidated',
    async ({ path, load, oldValue, newValue }) => {
      const { client, invalidateClientWorkspaceCaches } = await loadClient();
      const oldDeferred = createDeferred<unknown>();
      const currentDeferred = createDeferred<unknown>();
      bridgeMocks.apiCall
        .mockReturnValueOnce(oldDeferred.promise)
        .mockReturnValueOnce(currentDeferred.promise);

      const oldRequest = load(client);
      invalidateClientWorkspaceCaches();
      const currentRequest = load(client);

      expect(bridgeMocks.apiCall).toHaveBeenCalledTimes(2);
      expect(bridgeMocks.apiCall).toHaveBeenNthCalledWith(1, 'GET', path);
      expect(bridgeMocks.apiCall).toHaveBeenNthCalledWith(2, 'GET', path);

      oldDeferred.resolve(oldValue);
      await expect(oldRequest).resolves.toBe(oldValue);

      bridgeMocks.apiCall.mockReturnValueOnce(currentDeferred.promise);
      const nextConsumer = load(client);
      expect(bridgeMocks.apiCall).toHaveBeenCalledTimes(path === '/session/status' ? 2 : 3);

      currentDeferred.resolve(newValue);
      await expect(Promise.all([currentRequest, nextConsumer])).resolves.toEqual([
        newValue,
        newValue,
      ]);
    }
  );

  it('keeps a new file-status request cached when the detached request fails', async () => {
    const { client, invalidateClientWorkspaceCaches } = await loadClient();
    const oldDeferred = createDeferred<unknown>();
    const currentDeferred = createDeferred<unknown>();
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    bridgeMocks.apiCall
      .mockReturnValueOnce(oldDeferred.promise)
      .mockReturnValueOnce(currentDeferred.promise);

    const oldRequest = client.file.status();
    const oldRejection = expect(oldRequest).rejects.toThrow('old workspace failed');
    invalidateClientWorkspaceCaches();
    const currentRequest = client.file.status();

    expect(bridgeMocks.apiCall).toHaveBeenCalledTimes(2);

    oldDeferred.reject(new Error('old workspace failed'));
    await oldRejection;

    const nextConsumer = client.file.status();
    expect(bridgeMocks.apiCall).toHaveBeenCalledTimes(2);

    const currentValue = [
      { path: 'src/current.ts', added: 4, removed: 1, status: 'modified' as const },
    ];
    currentDeferred.resolve([
      { file: 'src/current.ts', additions: 4, deletions: 1, status: 'modified' },
    ]);
    await expect(Promise.all([currentRequest, nextConsumer])).resolves.toEqual([
      currentValue,
      currentValue,
    ]);
  });

  it('caches file status requests for two seconds', async () => {
    const { client } = await loadClient();
    const nowSpy = vi.spyOn(Date, 'now');
    const response = [{ file: 'src/app.ts', additions: 2, deletions: 1, status: 'modified' }];
    const expected = [{ path: 'src/app.ts', added: 2, removed: 1, status: 'modified' }];

    nowSpy.mockReturnValueOnce(1_000);
    nowSpy.mockReturnValueOnce(1_500);
    nowSpy.mockReturnValueOnce(3_100);
    bridgeMocks.apiCall.mockResolvedValue(response);

    expect(await client.file.status()).toEqual(expected);
    expect(await client.file.status()).toEqual(expected);
    expect(await client.file.status()).toEqual(expected);

    expect(bridgeMocks.apiCall).toHaveBeenCalledTimes(2);
    expect(bridgeMocks.apiCall).toHaveBeenNthCalledWith(1, 'GET', '/vcs/status');
    expect(bridgeMocks.apiCall).toHaveBeenNthCalledWith(2, 'GET', '/vcs/status');
  });

  it('rejects malformed VCS status entries', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue([
      { file: 'src/app.ts', additions: 2, deletions: '1', status: 'modified' },
    ]);

    await expect(client.file.status()).rejects.toThrow('/vcs/status');
  });

  it('clears the file status cache after a failed request', async () => {
    const { client } = await loadClient();

    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    bridgeMocks.apiCall.mockRejectedValueOnce(new Error('offline'));
    bridgeMocks.apiCall.mockResolvedValueOnce([]);

    await expect(client.file.status()).rejects.toThrow('offline');
    await expect(client.file.status()).resolves.toEqual([]);

    expect(bridgeMocks.apiCall).toHaveBeenCalledTimes(2);
  });

  it('resets the workspace status event summary when workspace caches are invalidated', async () => {
    const { getWorkspaceStatusEventSummary, invalidateClientWorkspaceCaches } = await loadClient();

    emitMessage({
      type: 'server/event',
      payload: {
        type: 'workspace.status',
        properties: { workspaceID: 'old-workspace', status: 'connected' },
      },
    });
    emitMessage({
      type: 'server/event',
      payload: { type: 'workspace.ready', properties: { name: 'Old workspace' } },
    });

    invalidateClientWorkspaceCaches();

    expect(getWorkspaceStatusEventSummary()).toEqual({ entries: [] });
  });

  it('delivers server events to specific and wildcard listeners', async () => {
    const { serverEvents } = await loadClient();
    const specific = vi.fn();
    const wildcard = vi.fn();
    const stopSpecific = serverEvents.on('session.updated', specific);
    serverEvents.on('*', wildcard);

    const message: ExtensionMessage = {
      type: 'server/event',
      payload: { type: 'session.updated' },
    };

    emitMessage(message);
    stopSpecific();
    emitMessage(message);

    expect(specific).toHaveBeenCalledTimes(1);
    expect(specific).toHaveBeenCalledWith(message.payload);
    expect(wildcard).toHaveBeenCalledTimes(2);
    expect(wildcard).toHaveBeenNthCalledWith(1, message.payload);
    expect(wildcard).toHaveBeenNthCalledWith(2, message.payload);
  });

  it.each([
    {
      name: 'delivers a new sequence-only event',
      events: [
        { id: 'sequence-only', type: 'session.updated', seq: 2, sequenceOnly: true },
      ] as const,
      wildcardIndexes: [0],
    },
    {
      name: 'delivers the first sequenced twin as an upgrade',
      events: [
        { id: 'sequence-upgrade', type: 'session.updated' },
        { id: 'sequence-upgrade', type: 'session.updated', seq: 3, sequenceOnly: true },
        { id: 'sequence-upgrade', type: 'session.updated', seq: 2, sequenceOnly: true },
      ] as const,
      wildcardIndexes: [0, 1],
    },
    {
      name: 'suppresses an older duplicate after a sequenced first occurrence',
      events: [
        { id: 'sequenced-first', type: 'session.updated', seq: 3, sequenceOnly: true },
        { id: 'sequenced-first', type: 'session.updated', seq: 2, sequenceOnly: true },
      ] as const,
      wildcardIndexes: [0],
    },
  ])('$name', async ({ events, wildcardIndexes }) => {
    const { serverEvents } = await loadClient();
    const specific = vi.fn();
    const wildcard = vi.fn();
    serverEvents.on('session.updated', specific);
    serverEvents.on('*', wildcard);

    for (const event of events) emitMessage({ type: 'server/event', payload: event });

    expect(specific.mock.calls.map((call) => call[0])).toEqual([events[0]]);
    expect(wildcard.mock.calls.map((call) => call[0])).toEqual(
      wildcardIndexes.map((index) => events[index])
    );
  });

  it('never applies an unseen coalesced sequence range as a mutation', async () => {
    const { serverEvents } = await loadClient();
    const specific = vi.fn();
    const wildcard = vi.fn();
    serverEvents.on('session.next.tool.progress', specific);
    serverEvents.on('*', wildcard);
    const marker = {
      id: 'coalesced-progress',
      type: 'session.next.tool.progress',
      seq: 100,
      sequenceOnly: true,
      sequenceStart: 1,
      properties: { sessionID: 'session-1' },
    } as const;

    emitMessage({ type: 'server/event', payload: marker });

    expect(specific).not.toHaveBeenCalled();
    expect(wildcard).toHaveBeenCalledWith(marker);
  });

  it('reapplies an event after its bounded observation metadata is evicted', async () => {
    const { serverEvents } = await loadClient();
    const specific = vi.fn();
    const wildcard = vi.fn();
    serverEvents.on('session.updated', specific);
    serverEvents.on('*', wildcard);

    emitMessage({
      type: 'server/event',
      payload: { id: 'event-evicted', type: 'session.updated' },
    });
    for (let index = 0; index < 1_024; index += 1) {
      emitMessage({
        type: 'server/event',
        payload: { id: `event-${index}`, type: 'session.updated', seq: index },
      });
    }
    const replay = {
      id: 'event-evicted',
      type: 'session.updated',
      seq: 1_025,
      sequenceOnly: true,
    } as const;
    emitMessage({ type: 'server/event', payload: replay });

    expect(specific).toHaveBeenCalledTimes(1_026);
    expect(specific).toHaveBeenLastCalledWith(replay);
    expect(wildcard).toHaveBeenCalledTimes(1_026);
    expect(wildcard).toHaveBeenLastCalledWith(replay);
  });

  it('logs errors from server event handlers without aborting other listeners', async () => {
    const { serverEvents } = await loadClient();
    const healthy = vi.fn();

    serverEvents.on('session.updated', () => {
      throw new Error('specific boom');
    });
    serverEvents.on('session.updated', healthy);
    serverEvents.on('*', () => {
      throw new Error('wildcard boom');
    });

    emitMessage({
      type: 'server/event',
      payload: { type: 'session.updated' },
    });

    expect(healthy).toHaveBeenCalledTimes(1);
    expect(bridgeMocks.postMessage).toHaveBeenCalledTimes(2);
    expect(bridgeMocks.postMessage).toHaveBeenNthCalledWith(1, {
      type: 'log',
      payload: {
        msg: 'wildcard handler error',
        error: 'Error: wildcard boom',
        level: 'error',
      },
    });
    expect(bridgeMocks.postMessage).toHaveBeenNthCalledWith(2, {
      type: 'log',
      payload: {
        msg: 'event handler error',
        error: 'Error: specific boom',
        level: 'error',
      },
    });
  });

  it('runs wildcard sequence observers before typed event handlers', async () => {
    const { serverEvents } = await loadClient();
    const order: string[] = [];
    serverEvents.on('session.deleted', () => order.push('typed'));
    serverEvents.on('*', () => order.push('wildcard'));

    emitMessage({ type: 'server/event', payload: { type: 'session.deleted' } });

    expect(order).toEqual(['wildcard', 'typed']);
  });

  it('ignores non-server messages for event listeners', async () => {
    const { serverEvents } = await loadClient();
    const listener = vi.fn();

    serverEvents.on('*', listener);
    emitMessage({ type: 'command/abort' });

    expect(listener).not.toHaveBeenCalled();
    expect(bridgeMocks.postMessage).not.toHaveBeenCalled();
  });

  it('normalizes recycle bin entries with parentID, summary, and compacting time', async () => {
    const { client } = await loadClient();
    const session = {
      id: 'sess-1',
      projectID: 'proj-1',
      directory: '/tmp',
      parentID: 'parent-1',
      summary: { additions: 10, deletions: 5, files: 3 },
      title: 'Test',
      version: '1',
      time: { created: 100, updated: 200, compacting: 300 },
    };
    bridgeMocks.apiCall.mockResolvedValue([
      {
        rootID: 'sess-1',
        deletedAt: 1000,
        expiresAt: 2000,
        root: session,
        sessions: [session],
      },
    ]);

    const result = await client.varro.recycleBin.list();

    expect(result).toHaveLength(1);
    const entry = result[0];
    if (!entry) throw new Error('Expected one recycle bin entry');
    expect(entry.root.parentID).toBe('parent-1');
    expect(entry.root.summary).toEqual({ additions: 10, deletions: 5, files: 3 });
    expect(entry.root.time.compacting).toBe(300);
  });

  it('normalizes recycle bin entries without optional fields', async () => {
    const { client } = await loadClient();
    const session = {
      id: 'sess-1',
      projectID: 'proj-1',
      directory: '/tmp',
      title: 'Test',
      version: '1',
      time: { created: 100, updated: 200 },
    };
    bridgeMocks.apiCall.mockResolvedValue([
      {
        rootID: 'sess-1',
        deletedAt: 1000,
        expiresAt: 2000,
        root: session,
        sessions: [session],
      },
    ]);

    const result = await client.varro.recycleBin.list();

    expect(result).toHaveLength(1);
    const entry = result[0];
    if (!entry) throw new Error('Expected one recycle bin entry');
    expect(entry.root.parentID).toBeUndefined();
    expect(entry.root.summary).toBeUndefined();
    expect(entry.root.time.compacting).toBeUndefined();
  });

  const recycledSession = (id: string) => ({
    id,
    projectID: 'proj-1',
    directory: '/tmp',
    title: 'Test',
    version: '1',
    time: { created: 100, updated: 200 },
  });
  const recycledEntry = (session: { id: string }) => ({
    rootID: session.id,
    deletedAt: 1000,
    expiresAt: 2000,
    root: session,
    sessions: [session],
  });

  it('drops recycle bin entries with missing required fields', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue([
      recycledEntry(recycledSession('valid')),
      ...['rootID', 'deletedAt', 'expiresAt', 'root', 'sessions'].map((field) => ({
        ...recycledEntry(recycledSession(`without-${field}`)),
        [field]: undefined,
      })),
      'not-an-object',
      null,
    ]);

    const result = await client.varro.recycleBin.list();
    expect(result.map((entry) => entry.rootID)).toEqual(['valid']);
  });

  it('drops recycle bin sessions with invalid shapes', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue(
      [
        recycledSession('valid'),
        ...['projectID', 'directory', 'title', 'version', 'time'].map((field) => ({
          ...recycledSession(`without-${field}`),
          [field]: undefined,
        })),
        { ...recycledSession('bad-created'), time: { created: 'not-a-number', updated: 200 } },
        { ...recycledSession('bad-updated'), time: { created: 100, updated: 'not-a-number' } },
      ].map(recycledEntry)
    );

    const result = await client.varro.recycleBin.list();
    expect(result.map((entry) => entry.rootID)).toEqual(['valid']);
  });

  it('handles workspace.failed event with missing properties.message', async () => {
    const { getWorkspaceStatusEventSummary } = await loadClient();

    emitMessage({
      type: 'server/event',
      payload: { type: 'workspace.failed', properties: {} },
    });

    expect(getWorkspaceStatusEventSummary().latest).toEqual({
      type: 'workspace.failed',
      message: 'Workspace connection failed',
    });
  });

  it('handles workspace.ready event with missing properties.name', async () => {
    const { getWorkspaceStatusEventSummary } = await loadClient();

    emitMessage({
      type: 'server/event',
      payload: { type: 'workspace.ready', properties: {} },
    });

    expect(getWorkspaceStatusEventSummary().latest).toEqual({
      type: 'workspace.ready',
      message: 'Workspace connected',
    });
  });

  it('ignores workspace.status events with invalid properties', async () => {
    const { getWorkspaceStatusEventSummary } = await loadClient();

    emitMessage({
      type: 'server/event',
      payload: {
        type: 'workspace.status',
        properties: { workspaceID: 'ws-1', status: 'unknown-status' },
      },
    });

    expect(getWorkspaceStatusEventSummary().entries).toEqual([]);
  });

  it('ignores workspace.status events with missing workspaceID', async () => {
    const { getWorkspaceStatusEventSummary } = await loadClient();

    emitMessage({
      type: 'server/event',
      payload: {
        type: 'workspace.status',
        properties: { status: 'connected' },
      },
    });

    expect(getWorkspaceStatusEventSummary().entries).toEqual([]);
  });

  it('forwards authorizeProvider with inputs', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue({});

    await client.config.authorizeProvider({
      providerID: 'openai',
      method: 1,
      inputs: { apiKey: 'sk-test' },
    });

    expect(bridgeMocks.apiCall).toHaveBeenCalledWith('POST', '/provider/openai/oauth/authorize', {
      method: 1,
      inputs: { apiKey: 'sk-test' },
    });
  });

  it('marks sign-ins that replace a failed one', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue({});

    await client.config.authorizeProvider({
      providerID: 'openai',
      method: 0,
      reauthenticate: true,
    });
    await client.config.connectApiProvider({
      providerID: 'openai',
      key: 'sk-test',
      reauthenticate: true,
    });

    expect(bridgeMocks.apiCall).toHaveBeenCalledWith('POST', '/provider/openai/oauth/authorize', {
      method: 0,
      reauthenticate: true,
    });
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith('PUT', '/auth/openai', {
      type: 'api',
      key: 'sk-test',
      reauthenticate: true,
    });
  });

  it.each([true, false, undefined])(
    'preserves optional paste=%s in MCP OAuth responses',
    async (paste) => {
      const { client } = await loadClient();
      const response = {
        authorizationUrl: 'https://example.test/login',
        oauthState: 'attempt-one',
      };
      bridgeMocks.apiCall.mockResolvedValue({ ...response, paste });
      const authorization = await client.mcp.startAuth('fixture');
      expect(authorization.paste).toBe(paste === true ? true : undefined);
      expect(authorization).toStrictEqual(paste === true ? { ...response, paste: true } : response);
    }
  );

  it('retains the optional OAuth paste capability in authorization responses', async () => {
    const { client } = await loadClient();
    const response = {
      url: 'https://example.test/login',
      method: 'auto',
      instructions: 'Sign in',
      attemptID: 'attempt-1',
      paste: true,
    };
    bridgeMocks.apiCall.mockResolvedValue(response);
    const authorization = await client.config.authorizeProvider({
      providerID: 'fixture',
      method: 0,
    });
    expect(authorization.paste).toBe(true);
    expect(authorization).toStrictEqual(response);
  });

  it.each(['code', 'http://127.0.0.1:1455/callback?code=a%2Bb&state=opaque%2Fstate'])(
    'forwards the OAuth attempt identity on completion with %s',
    async (code) => {
      const { client } = await loadClient();
      bridgeMocks.apiCall.mockResolvedValue(true);
      await client.config.completeProviderAuth({
        providerID: 'fixture',
        method: 0,
        code,
        attemptID: 'attempt-1',
      });
      expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
        'POST',
        '/provider/fixture/oauth/callback',
        { method: 0, code, attemptID: 'attempt-1' },
        expect.objectContaining({ retries: 0 })
      );
    }
  );

  it('forwards redirect submission-only requests with their own cancellation signal', async () => {
    const { client } = await loadClient();
    const controller = new AbortController();
    const code = 'http://localhost/callback?code=a%2Bb&state=opaque%2Fstate';
    bridgeMocks.apiCall.mockResolvedValue(true);
    await expect(
      client.config.completeProviderAuth(
        {
          providerID: 'fixture',
          method: 0,
          attemptID: 'attempt-1',
          code,
          submitOnly: true,
        },
        { signal: controller.signal }
      )
    ).resolves.toBe(true);
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
      'POST',
      '/provider/fixture/oauth/callback',
      {
        method: 0,
        attemptID: 'attempt-1',
        code,
        submitOnly: true,
      },
      { signal: controller.signal, timeoutMs: 315_000, retries: 0 }
    );
  });

  it('loads the full provider catalog', async () => {
    const { client } = await loadClient();
    const response = {
      all: [{ id: 'anthropic', name: 'Anthropic' }],
      default: { anthropic: 'claude' },
      connected: ['anthropic'],
    };
    bridgeMocks.apiCall.mockResolvedValue(response);

    await expect(client.config.providerCatalog()).resolves.toEqual(response);
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith('GET', '/provider');
  });

  it('forwards API provider credentials and metadata', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue(true);

    await client.config.connectApiProvider({
      providerID: 'openai',
      key: 'sk-test',
      metadata: { organization: 'org-1' },
    });

    expect(bridgeMocks.apiCall).toHaveBeenCalledWith('PUT', '/auth/openai', {
      type: 'api',
      key: 'sk-test',
      metadata: { organization: 'org-1' },
    });
  });

  it('removes encoded provider credentials', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue(true);

    await expect(client.config.disconnectProvider('custom provider')).resolves.toBe(true);
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith('DELETE', '/auth/custom%20provider');
  });

  it('forwards recycleBin restore, delete, and empty calls', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue(true);
    const root = {
      id: 'root-2',
      projectID: 'project-1',
      directory: '/repo',
      title: 'Chat',
      version: '1',
      time: { created: 1, updated: 2 },
    };
    const entry = { rootID: 'root-2', deletedAt: 5, expiresAt: 6, root, sessions: [root] };

    await client.varro.recycleBin.restore('root-1');
    await client.varro.recycleBin.delete(entry);
    bridgeMocks.apiCall.mockResolvedValue(['root-2']);
    await expect(client.varro.recycleBin.empty([entry])).resolves.toEqual(['root-2']);

    expect(bridgeMocks.apiCall.mock.calls).toEqual([
      ['POST', '/varro/session-trash/root-1/restore'],
      ['DELETE', '/varro/session-trash/root-2/delete', { deletedAt: 5 }],
      ['DELETE', '/varro/session-trash', { deletedAt: { 'root-2': 5 } }],
    ]);
  });

  it('forwards workspace, model routing, and judge calls', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue({});

    await client.varro.readWorkspaceFile('src/app.ts');
    await client.varro.saveModelRouting({
      target: 'small_model',
      providerID: 'openai',
      modelID: 'gpt-4.1',
    });
    await client.varro.openCodeConfig();
    await client.varro.judgePermission({
      permission: { id: 'perm-1', type: 'bash', sessionID: 'session-1' },
      model: { providerID: 'openai', modelID: 'gpt-4.1' },
    });
    await client.varro.resolveJudgeModel({
      providerID: 'openai',
      modelID: 'gpt-4.1',
      variant: 'low',
    });

    expect(bridgeMocks.apiCall.mock.calls).toEqual([
      ['GET', '/varro/workspace-file?path=src%2Fapp.ts'],
      [
        'POST',
        '/varro/opencode-config/model-routing',
        {
          target: 'small_model',
          providerID: 'openai',
          modelID: 'gpt-4.1',
        },
      ],
      ['GET', '/varro/opencode-config'],
      [
        'POST',
        '/varro/permission/judge',
        {
          permission: { id: 'perm-1', type: 'bash', sessionID: 'session-1' },
          model: { providerID: 'openai', modelID: 'gpt-4.1' },
        },
      ],
      ['GET', '/varro/permission/judge/model?providerID=openai&modelID=gpt-4.1&variant=low'],
    ]);
  });

  it('forwards completion reasoning and cancellation without retries', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue({ suffix: ' with tests' });
    const signal = new AbortController().signal;
    const body = {
      draft: 'Add a feature',
      history: [],
      lastAssistantResponse: 'The agent asks which feature to implement',
      variant: 'none',
    };
    await client.varro.completePrompt(body, { signal, directory: '/fixture' });
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
      'POST',
      '/varro/prompt-completion?directory=%2Ffixture',
      body,
      {
        signal,
        timeoutMs: 10_000,
        retries: 0,
      }
    );
  });
  it('keeps the follow-up bridge deadline longer than generation and forwards cancellation without retries', async () => {
    const { client } = await loadClient();
    const signal = new AbortController().signal;
    const source = {
      assistantMessageId: 'answer',
      userMessageId: 'user',
      userPrompt: 'Review the changes',
      answer: 'Found two actionable defects.',
    };
    bridgeMocks.apiCall.mockResolvedValue({ summary: '', actions: [] });
    expect(
      await client.varro.followups('session-1', source, { signal, directory: '/fixture' })
    ).toEqual({ summary: '', actions: [] });
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
      'POST',
      '/varro/session/session-1/followups?directory=%2Ffixture',
      { ...source, allowGenerate: false, model: undefined },
      {
        signal,
        timeoutMs: 35_000,
        retries: 0,
      }
    );
  });
  it('forwards the session follow-up model and reasoning as plain data', async () => {
    const { client } = await loadClient();
    const signal = new AbortController().signal;
    const source = {
      assistantMessageId: 'answer',
      userMessageId: 'user',
      userPrompt: 'Review',
      answer: 'One bug remains.',
    };
    const model = { providerID: 'openai', modelID: 'sol', variant: 'high' };
    await client.varro.followups('s', source, { signal, model, allowGenerate: true });
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
      'POST',
      '/varro/session/s/followups',
      { ...source, allowGenerate: true, model },
      { signal, timeoutMs: 35_000, retries: 0 }
    );
  });
  it('forwards cache-only opening probes without enabling generation', async () => {
    const { client } = await loadClient();
    const signal = new AbortController().signal;
    const source = {
      assistantMessageId: 'answer',
      userMessageId: 'user',
      userPrompt: 'Review',
      answer: 'One bug remains.',
    };
    await client.varro.followups('s', source, { signal, cacheOnly: true });
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
      'POST',
      '/varro/session/s/followups',
      { ...source, cacheOnly: true, allowGenerate: false, model: undefined },
      { signal, timeoutMs: 35_000, retries: 0 }
    );
  });
  it('persists follow-up dismissal through the scoped host route without retries', async () => {
    const { client } = await loadClient();
    const source = {
      assistantMessageId: 'a',
      userMessageId: 'u',
      userPrompt: 'Review',
      answer: 'One bug remains',
    };
    await client.varro.dismissFollowups('s', source, '/fixture');
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
      'POST',
      '/varro/session/s/followups/dismiss?directory=%2Ffixture',
      source,
      { retries: 0 }
    );
  });
  it('stores the follow-up action session ID through the scoped host route', async () => {
    const { client } = await loadClient();
    const source = {
      assistantMessageId: 'a',
      userMessageId: 'u',
      userPrompt: 'Review',
      answer: 'One bug remains',
    };
    const action = {
      title: 'Fix the bug',
      prompt: 'Fix the reported bug.',
      sessionId: 'ses_fork-1',
    };
    await client.varro.linkFollowupSession('s', source, action, '/fixture');
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
      'POST',
      '/varro/session/s/followups/session?directory=%2Ffixture',
      { ...source, action },
      { retries: 0 }
    );
  });
  it('queries prompt completion eligibility without sending any credentials', async () => {
    const { client } = await loadClient();
    const availability = { 'meta/fast': { available: true } };
    bridgeMocks.apiCall.mockResolvedValue(availability);
    expect(await client.varro.promptCompletionModels()).toEqual(availability);
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
      'GET',
      '/varro/prompt-completion/models',
      undefined,
      { timeoutMs: 10_000, retries: 0 }
    );
  });

  it('tests an explicitly selected completion model without retries', async () => {
    const { client } = await loadClient();
    const result = { success: true, elapsedMs: 1234 };
    bridgeMocks.apiCall.mockResolvedValue(result);
    const signal = new AbortController().signal;
    const model = { providerID: 'openrouter', modelID: 'openai/gpt-6-luna' };
    expect(await client.varro.testPromptCompletion(model, { signal })).toEqual(result);
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
      'POST',
      '/varro/prompt-completion/test',
      model,
      { signal, timeoutMs: 10_000, retries: 0 }
    );
  });

  it('forwards mcp connect and disconnect calls', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue(true);

    await client.mcp.connect('my-server');
    await client.mcp.disconnect('my-server');

    expect(bridgeMocks.apiCall.mock.calls).toEqual([
      ['POST', '/mcp/my-server/connect'],
      ['POST', '/mcp/my-server/disconnect'],
    ]);
  });

  it('reads and updates MCP defaults without connecting a server', async () => {
    const { client } = await loadClient();
    const defaults = {
      global: { rare: false },
      project: {},
      effective: { rare: false },
      editable: true,
    };
    bridgeMocks.apiCall.mockResolvedValue(defaults);
    expect(await client.mcp.defaults()).toEqual(defaults);
    expect(await client.mcp.setDefault('rare', 'project', true)).toEqual(defaults);
    expect(await client.mcp.setDefault('rare', 'project', null)).toEqual(defaults);
    expect(bridgeMocks.apiCall.mock.calls).toEqual([
      ['GET', '/varro/mcp-defaults'],
      ['POST', '/varro/mcp-defaults', { name: 'rare', scope: 'project', enabled: true }],
      ['POST', '/varro/mcp-defaults', { name: 'rare', scope: 'project', enabled: null }],
    ]);
  });

  it('preserves OAuth capability names without requiring them from older snapshots', async () => {
    const { client } = await loadClient();
    const defaults = {
      global: { oauth: true },
      project: {},
      effective: { oauth: true },
      editable: true,
      oauthServers: ['oauth'],
    };
    bridgeMocks.apiCall.mockResolvedValue(defaults);
    expect(await client.mcp.defaults()).toEqual(defaults);
    bridgeMocks.apiCall.mockResolvedValue({ ...defaults, oauthServers: [42] });
    await expect(client.mcp.defaults()).rejects.toThrow('MCP OAuth server names');
  });

  it('opens scoped configuration and submits MCP JSON through extension-owned endpoints', async () => {
    const { client } = await loadClient();
    const defaults = {
      global: { docs: true },
      project: {},
      effective: { docs: true },
      editable: true,
    };
    bridgeMocks.apiCall.mockResolvedValue(defaults);
    await client.mcp.openConfig('global');
    const json = '{"url":"https://example.com/mcp"}';
    expect(await client.mcp.addConfig('project', json, 'docs')).toEqual(defaults);
    expect(bridgeMocks.apiCall.mock.calls).toEqual([
      ['POST', '/varro/mcp-config/open', { scope: 'global' }],
      ['POST', '/varro/mcp-config', { scope: 'project', json, name: 'docs' }],
    ]);
  });

  it('opens and deletes definitions without retrying or timing out a host confirmation', async () => {
    const { client } = await loadClient();
    const defaults = { global: {}, project: {}, effective: {}, editable: true };
    const confirmation = { timeoutMs: 315_000, retries: 0, reportSlow: false };
    bridgeMocks.apiCall.mockResolvedValueOnce(true);
    await client.mcp.openConfig('project', 'docs');
    bridgeMocks.apiCall.mockResolvedValueOnce(defaults).mockResolvedValueOnce(null);
    expect(await client.mcp.deleteConfig('global', 'docs')).toEqual(defaults);
    expect(await client.mcp.deleteConfig('global', 'docs')).toBeNull();
    bridgeMocks.apiCall.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await client.skill.delete('review')).toBe(true);
    expect(await client.skill.delete('review')).toBe(false);
    const deletion = [
      'DELETE',
      '/varro/mcp-config',
      { scope: 'global', name: 'docs' },
      confirmation,
    ];
    const skill = ['DELETE', '/varro/skill', { id: 'review' }, confirmation];
    expect(bridgeMocks.apiCall.mock.calls).toEqual([
      ['POST', '/varro/mcp-config/open', { scope: 'project', name: 'docs' }],
      deletion,
      deletion,
      skill,
      skill,
    ]);
  });

  it.each([
    { global: { rare: 'false' }, project: {}, effective: {}, editable: true },
    { global: {}, project: null, effective: {}, editable: true },
    { global: {}, project: {}, effective: { rare: 1 }, editable: true },
    { global: {}, project: {}, effective: {}, editable: 'true' },
  ])('rejects malformed MCP defaults %#', async (defaults) => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue(defaults);
    await expect(client.mcp.defaults()).rejects.toThrow('/varro/mcp-defaults');
  });

  it('forwards varro.session.deleteImmediately call', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue(true);

    await client.varro.session.deleteImmediately('sess-1');

    expect(bridgeMocks.apiCall).toHaveBeenCalledWith('DELETE', '/varro/session/sess-1/delete');
  });

  it('requests the aggregate session diff summary through the canonical encoded route', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue({
      files: 2,
      additions: 6,
      deletions: 4,
      tokens: 12_345,
      durationMs: 65_000,
      activeStartedAt: null,
    });

    await expect(client.varro.session.diffSummary('session with space')).resolves.toEqual({
      files: 2,
      additions: 6,
      deletions: 4,
      tokens: 12_345,
      durationMs: 65_000,
      activeStartedAt: null,
    });
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
      'GET',
      '/varro/session/session%20with%20space/diff-summary'
    );
  });

  it('updates a session pin through the canonical encoded route', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue(['session with space']);

    await expect(client.varro.session.setPinned('session with space', true)).resolves.toEqual([
      'session with space',
    ]);
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
      'POST',
      '/varro/session/session%20with%20space/pin',
      { pinned: true }
    );
  });

  it('reorders pinned sessions through the canonical encoded route', async () => {
    const { client } = await loadClient();
    bridgeMocks.apiCall.mockResolvedValue(['target', 'session with space']);

    await expect(
      client.varro.session.reorderPinned('session with space', 'target', {
        directory: '/repo',
        targetDirectory: '/other-repo',
      })
    ).resolves.toEqual(['target', 'session with space']);
    expect(bridgeMocks.apiCall).toHaveBeenCalledWith(
      'POST',
      '/varro/session/session%20with%20space/reorder-pin?directory=%2Frepo',
      { targetSessionID: 'target', targetDirectory: '/other-repo' }
    );
  });

  it('rejects entries with a malformed partial summary', async () => {
    const { client } = await loadClient();
    const session = {
      id: 'sess-1',
      projectID: 'proj-1',
      directory: '/tmp',
      summary: { additions: 10, deletions: 'not-a-number', files: 3 },
      title: 'Test',
      version: '1',
      time: { created: 100, updated: 200 },
    };
    bridgeMocks.apiCall.mockResolvedValue([
      {
        rootID: 'sess-1',
        deletedAt: 1000,
        expiresAt: 2000,
        root: session,
        sessions: [session],
      },
    ]);

    const result = await client.varro.recycleBin.list();

    expect(result).toEqual([]);
  });
});
