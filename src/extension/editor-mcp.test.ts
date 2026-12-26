/* oxlint-disable anti-slop/no-module-mocking -- The extension host, native lock and VS Code providers are external boundaries. */
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LanguageModelDataPart, LanguageModelTextPart } from 'vscode';
import { asRecord } from '../shared/type-utils';
import { EditorMcp } from './editor-mcp';
import { editorResult } from './editor-tools';

const host = vi.hoisted(() => ({
  workspace: {
    isTrusted: true,
    workspaceFolders: [{ uri: { scheme: 'file', fsPath: '' } }],
    getConfiguration: () => ({
      get: (key: string) =>
        (key === 'vscodeMcp.enableIntegration' && host.enabled) ||
        (key === 'vscodeMcp.enableBrowser' && host.browser),
    }),
  },
  enabled: true,
  browser: false,
  lm: {
    tools: new Array<{ name: string }>(),
    invokeTool: vi.fn(),
  },
  execute: vi.fn(),
  diagnostics: vi.fn(),
  release: vi.fn(async () => {}),
}));
vi.mock('./logger', () => ({ logger: { warn: vi.fn() } }));
vi.mock('vscode', () => ({
  workspace: host.workspace,
  lm: host.lm,
  LanguageModelTextPart: class {
    constructor(readonly value: string) {}
  },
  LanguageModelDataPart: class {
    constructor(
      readonly data: Uint8Array,
      readonly mimeType: string
    ) {}
  },
  CancellationTokenSource: class {
    token = { isCancellationRequested: false };
    cancel() {
      this.token.isCancellationRequested = true;
    }
    dispose() {}
  },
  commands: { executeCommand: host.execute },
  languages: { getDiagnostics: host.diagnostics },
  Uri: { file: (fsPath: string) => ({ scheme: 'file', fsPath }) },
  Position: class {
    constructor(
      readonly line: number,
      readonly character: number
    ) {}
  },
  DiagnosticSeverity: { Error: 0, Warning: 1 },
}));
vi.mock('./file-lock', () => ({ acquireFileLock: async () => host.release }));
vi.mock('./varro-state-paths', () => ({ getVarroStateDirectory: () => '/test' }));

let temp: string;
let root: string;
const range = { start: { line: 1, character: 2 } };
const location = (path: string) => ({ uri: { scheme: 'file', fsPath: join(root, path) }, range });
const position = { path: 'file.ts', line: 3, character: 4 };
const sockets: Socket[] = [];
class Socket extends EventTarget {
  readonly OPEN = 1;
  readyState = 1;
  replies: string[] = [];
  constructor(readonly url: URL) {
    super();
    sockets.push(this);
    queueMicrotask(() => this.receive('tools/list', {}));
  }
  receive<T>(method: string, params: T) {
    this.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
    );
  }
  send(data: string) {
    this.replies.push(data);
  }
  close() {
    if (this.readyState === 1) {
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
  }
}

beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), 'varro-editor-'));
  root = join(temp, 'workspace');
  await mkdir(root);
  await writeFile(join(root, 'file.ts'), 'const x = 1;\n\n// example');
  await writeFile(join(temp, 'other.ts'), '');
  host.workspace.workspaceFolders[0]!.uri.fsPath = root;
  host.workspace.isTrusted = true;
  host.enabled = true;
  host.browser = false;
  host.lm.tools = [];
  vi.stubGlobal('WebSocket', Socket);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
  sockets.length = 0;
  await rm(temp, { recursive: true, force: true });
});

describe('VS Code providers', () => {
  const signal = new AbortController().signal;
  it('filters provider URIs, uses one-based UTF-16 locations and accepts definition links', async () => {
    const local = location('file.ts'),
      foreign = location('../other.ts');
    host.execute.mockResolvedValueOnce([foreign, local]);
    expect(await editorResult(root, 'find_references', position, signal)).toBe('file.ts:2:3');
    expect(host.execute).toHaveBeenCalledWith(
      'vscode.executeReferenceProvider',
      local.uri,
      expect.objectContaining({ line: 2, character: 3 })
    );
    host.execute.mockResolvedValueOnce([{ targetUri: local.uri, targetRange: range }]);
    expect(await editorResult(root, 'definition', position, signal)).toBe('file.ts:2:3');
    host.execute.mockResolvedValueOnce([
      { name: 'X', location: local },
      { name: 'Y', location: foreign },
    ]);
    expect(await editorResult(root, 'workspace_symbols', { query: 'X' }, signal)).toBe(
      'file.ts:2:3 X'
    );
    host.execute.mockResolvedValueOnce([{ name: 'X', selectionRange: range, children: [] }]);
    expect(await editorResult(root, 'document_symbols', { path: 'file.ts' }, signal)).toBe('2:3 X');
    const problem = { severity: 0, range, message: 'broken' };
    host.diagnostics.mockReturnValue([
      [foreign.uri, [problem]],
      [local.uri, [problem]],
    ]);
    expect(await editorResult(root, 'diagnostics', {}, signal)).toBe('file.ts:2:3 error broken');
    host.execute.mockResolvedValueOnce([
      { contents: Array.from({ length: 100 }, () => ({ value: '文'.repeat(9000) })) },
    ]);
    const hover = await editorResult(root, 'hover', position, signal);
    expect(hover).toContain('truncated');
    expect(Buffer.byteLength(hover)).toBeLessThanOrEqual(32768);
  });
  it('rejects traversal, symlink escapes and invalid positions before calling providers', async () => {
    await symlink(temp, join(root, 'escape'), 'junction');
    for (const args of [
      { ...position, path: '../other.ts' },
      { ...position, path: 'escape/other.ts' },
      { ...position, line: 0 },
      { ...position, character: 1.5 },
    ]) {
      await expect(editorResult(root, 'hover', args, signal)).rejects.toThrow();
    }
    expect(host.execute).not.toHaveBeenCalled();
  });
});

function memory() {
  const values = new Map<string, unknown>();
  return {
    // SAFETY: Each key is written and read with the same type.
    get: <T>(key: string) => values.get(key) as T | undefined,
    set: <T>(key: string, value: T) => void values.set(key, value),
    remove: (key: string) => void values.delete(key),
  };
}

function fixture(persistence = memory()) {
  let tickets = 0;
  const ask = {
    id: 'per_id',
    sessionID: 'ses_child',
    permission: 'vscode_hover',
    patterns: ['*'],
    metadata: { required: false },
  };
  const server = {
    url: 'http://localhost:1234',
    status: { state: 'running' as const, url: 'http://localhost:1234' },
    supportsEditorMcp: true,
    connectionGeneration: 1,
    editorDirectory: (directory: string) => directory,
    request: vi.fn(async (method: string, path: string) => {
      if (method === 'POST' && path.startsWith('/api/experimental/client-mcp/token?'))
        return { data: { ticket: `ticket-${++tickets}` } };
      if (path === '/permission') return [ask];
      if (path === '/mcp') return {};
      if (path.startsWith('/session/')) {
        const id = path.slice('/session/'.length);
        return {
          id,
          parentID: id === 'ses_child' ? 'ses_root' : undefined,
          directory: id === 'ses_foreign' ? temp : root,
        };
      }
      throw new Error('Unexpected request');
    }),
  };
  const changed = vi.fn();
  return { server, ask, changed, bridge: new EditorMcp(server, changed, persistence) };
}

describe('client-hosted editor MCP', () => {
  it('authorizes only prepared chat trees and revokes deleted roots', async () => {
    const { bridge, ask } = fixture();
    const permission = { ...ask, type: ask.permission };
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_other');
      expect(await bridge.verify(permission, root)).toBe(false);
      await bridge.prepare(root, 'ses_root');
      expect(await bridge.verify(permission, root)).toBe(true);
      bridge.forget('ses_root');
      expect(await bridge.verify(permission, root)).toBe(false);
      expect(sockets).toHaveLength(1);
      expect(sockets[0]?.readyState).toBe(1);
    } finally {
      bridge.dispose();
    }
  });
  it('stops reconnecting when the integration is turned off', async () => {
    const { bridge, server } = fixture();
    server.request.mockRejectedValue(new Error('Ticket unavailable'));
    vi.useFakeTimers();
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_root');
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(server.request).toHaveBeenCalledTimes(2));
      host.enabled = false;
      bridge.configurationChanged();
      await vi.advanceTimersByTimeAsync(5000);
      expect(server.request).toHaveBeenCalledTimes(2);
    } finally {
      bridge.dispose();
    }
  });
  it('disconnects and hides the built-in bridge while disabled, preserving configured names', async () => {
    const { bridge, server, ask, changed } = fixture();
    const configured = { vscode: { status: 'connected' } };
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_root');
      host.enabled = false;
      changed.mockClear();
      bridge.configurationChanged();
      expect(changed).toHaveBeenCalledOnce();
      expect(sockets[0]?.readyState).toBe(3);
      expect(await bridge.verify({ ...ask, type: ask.permission }, root)).toBe(false);
      await bridge.prepare(root, 'ses_root');
      expect(sockets).toHaveLength(1);
      bridge.inventory(root, configured);
      expect(configured).toEqual({ vscode: { status: 'connected' } });
      host.enabled = true;
      bridge.configurationChanged();
      bridge.inventory(root, configured);
      await bridge.prepare(root, 'ses_root');
      expect(server.request).toHaveBeenLastCalledWith(
        'POST',
        '/api/experimental/client-mcp/token?name=varro-vscode',
        undefined,
        expect.anything()
      );
      expect(await bridge.verify({ ...ask, type: ask.permission }, root)).toBe(false);
      ask.permission = 'varro-vscode_hover';
      expect(await bridge.verify({ ...ask, type: ask.permission }, root)).toBe(true);
      // Another spelling of this folder can have its own server with the same tool names.
      expect(server.request).toHaveBeenCalledWith(
        'GET',
        '/permission',
        undefined,
        expect.objectContaining({ directory: root, exactDirectory: true })
      );
      expect(sockets).toHaveLength(2);
    } finally {
      bridge.dispose();
    }
  });
  it('requires trust and a managed endpoint and preserves configured names', () => {
    const { server, bridge } = fixture();
    try {
      const statuses = { vscode: { status: 'connected', editorBridge: true } };
      host.workspace.isTrusted = false;
      bridge.inventory(root, statuses);
      expect(statuses).toEqual({ vscode: { status: 'connected' } });
      host.workspace.isTrusted = true;
      server.supportsEditorMcp = false;
      bridge.inventory(root, statuses);
      expect(Object.keys(statuses)).toEqual(['vscode']);
      server.supportsEditorMcp = true;
      bridge.inventory(root, statuses);
      expect(statuses).toMatchObject({ 'varro-vscode': { editorBridge: true } });
    } finally {
      bridge.dispose();
    }
  });
  it('uses the SDK session metadata and drops results revoked during a child lookup', async () => {
    const { ask, bridge } = fixture();
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_root');
      await bridge.prepare(root, 'ses_other');
      expect(sockets).toHaveLength(1);
      const socket = sockets[0]!;
      const permission = { ...ask, type: 'vscode_hover' };
      expect(await bridge.verify(permission, root)).toBe(true);
      expect(await bridge.verify({ ...permission, type: 'vscode_hover_write' }, root)).toBe(false);
      ask.metadata.required = true;
      expect(await bridge.verify(permission, root)).toBe(false);
      let resolve!: (value: object[]) => void;
      host.execute.mockReturnValueOnce(
        new Promise<object[]>((done) => {
          resolve = done;
        })
      );
      const lookup = (sessionID?: string) =>
        socket.receive('tools/call', {
          name: 'hover',
          arguments: position,
          _meta: { 'ai.opencode/sessionID': sessionID },
        });
      lookup();
      lookup('ses_foreign');
      lookup('ses_child');
      await vi.waitFor(() => expect(host.execute).toHaveBeenCalledTimes(1));
      bridge.forget('ses_root');
      resolve([{ contents: ['sensitive'] }]);
      await vi.waitFor(() => expect(socket.replies).toHaveLength(4));
      for (const reply of socket.replies.slice(1))
        expect(JSON.parse(reply)).toMatchObject({ result: { isError: true } });
      expect(socket.replies.join('')).not.toContain('sensitive');
      expect(socket.readyState).toBe(1);
      host.execute.mockResolvedValueOnce([{ contents: ['available'] }]);
      lookup('ses_other');
      await vi.waitFor(() => expect(socket.replies.at(-1)).toContain('available'));
    } finally {
      bridge.dispose();
    }
  });
  it('renews single-use tickets on socket loss and closes on endpoint change', async () => {
    const { server, bridge } = fixture();
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_root');
      vi.useFakeTimers();
      sockets[0]!.close();
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(sockets).toHaveLength(2));
      expect(sockets.map((socket) => socket.url.searchParams.get('ticket'))).toEqual([
        'ticket-1',
        'ticket-2',
      ]);
      server.connectionGeneration++;
      bridge.prune();
      expect(sockets[1]!.readyState).toBe(3);
    } finally {
      bridge.dispose();
    }
  });
});

const VSCODE_BROWSER_TOOLS = [
  'open_browser_page',
  'list_browser_pages',
  'read_page',
  'click_element',
  'type_in_page',
  'navigate_page',
  'screenshot_page',
  'run_playwright_code',
  'handle_dialog',
].map((name) => ({ name }));

type InvokeOptions = { input: Record<string, string> };

/** VS Code's browser: one page list for the whole window, whichever chat is calling. */
function browserHost() {
  const shared = new Map<string, string>();
  host.browser = true;
  host.lm.tools = VSCODE_BROWSER_TOOLS;
  host.lm.invokeTool.mockImplementation(async (name: string, options: InvokeOptions) => {
    const { input } = options;
    if (name === 'open_browser_page') {
      const id = `page-${shared.size + 1}`;
      shared.set(id, `Title (${input.url})`);
      return { content: [new LanguageModelTextPart(`Page ID: ${id}\n\nSummary:\n`)] };
    }
    if (name === 'list_browser_pages') {
      const rows = [...shared].map(([id, label]) => `- [${id}] ${label} (visible)`);
      const text = rows.length
        ? `The following browser pages are currently shared with you:\n${rows.join('\n')}`
        : 'No browser pages are currently shared with you.';
      return {
        content: [new LanguageModelTextPart(`${text}\n\n1 page is open but not shared.`)],
      };
    }
    if (name === 'screenshot_page')
      return { content: [new LanguageModelDataPart(new Uint8Array([1, 2, 3]), 'image/jpeg')] };
    return { content: [new LanguageModelTextPart(`${name} ${input.pageId}`)] };
  });
  const invoked = (name: string) =>
    host.lm.invokeTool.mock.calls.filter(([source]) => source === name);
  return { shared, invoked };
}

function toolNames(socket: Socket) {
  const reply = socket.replies
    .map((text) => asRecord(asRecord(JSON.parse(text))?.result)?.tools)
    .find(Array.isArray);
  return reply?.map((tool) => asRecord(tool)?.name);
}

let calls = 100;
async function call(socket: Socket, sessionID: string, name: string, args = {}) {
  const id = ++calls;
  socket.dispatchEvent(
    new MessageEvent('message', {
      data: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args, _meta: { 'ai.opencode/sessionID': sessionID } },
      }),
    })
  );
  return vi.waitFor(() => {
    const reply = socket.replies.map((text) => JSON.parse(text)).find((value) => value.id === id);
    expect(reply).toBeDefined();
    return {
      text: String(reply.result.content[0].text),
      content: reply.result.content,
      isError: reply.result.isError === true,
    };
  });
}

describe('VS Code browser tools', () => {
  const url = 'http://localhost:3000/';

  it('stays off by default, even when VS Code has browser tools', async () => {
    browserHost();
    host.browser = false;
    const { bridge } = fixture();
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_root');
      expect(toolNames(sockets[0]!)).toEqual([
        'diagnostics',
        'workspace_symbols',
        'document_symbols',
        'definition',
        'find_references',
        'hover',
      ]);
    } finally {
      bridge.dispose();
    }
  });

  it('works without the lookup setting and never offers Playwright', async () => {
    browserHost();
    host.enabled = false;
    const { bridge } = fixture();
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_root');
      expect(toolNames(sockets[0]!)).toEqual([
        'browser_open',
        'browser_list',
        'browser_read',
        'browser_click',
        'browser_type',
        'browser_navigate',
        'browser_screenshot',
      ]);
    } finally {
      bridge.dispose();
    }
  });

  it.each([
    { reason: 'a host without browser tools', tools: ['run_in_terminal'] },
    // VS Code keeps this one when workbench.browser.enableChatTools is off.
    { reason: 'agent access turned off in VS Code', tools: ['open_browser_page'] },
  ])('does not connect for $reason', async ({ tools }) => {
    browserHost();
    host.enabled = false;
    host.lm.tools = tools.map((name) => ({ name }));
    const { bridge, server } = fixture();
    try {
      const statuses = {};
      bridge.inventory(root, statuses);
      await bridge.prepare(root, 'ses_root');
      expect(statuses).toMatchObject({ vscode: { status: 'disabled' } });
      expect(server.request).not.toHaveBeenCalled();
      expect(sockets).toHaveLength(0);
    } finally {
      bridge.dispose();
    }
  });

  it('offers only the tools this VS Code version has', async () => {
    const { shared, invoked } = browserHost();
    host.enabled = false;
    host.lm.tools = ['open_browser_page', 'read_page'].map((name) => ({ name }));
    shared.set('page-user', 'Inbox');
    const { bridge } = fixture();
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_root');
      expect(toolNames(sockets[0]!)).toEqual(['browser_open', 'browser_read']);
      // Without a page list, a shared tab cannot be told from another chat's page.
      const read = await call(sockets[0]!, 'ses_root', 'browser_read', { pageId: 'page-user' });
      expect(read.isError).toBe(true);
      expect(invoked('read_page')).toHaveLength(0);
    } finally {
      bridge.dispose();
    }
  });

  it('reconnects with the new tools when the setting or VS Code changes', async () => {
    browserHost();
    host.browser = false;
    const { bridge } = fixture();
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_root');
      host.browser = true;
      bridge.configurationChanged();
      await vi.waitFor(() => expect(toolNames(sockets[1]!)).toContain('browser_open'));
      expect(sockets[0]!.readyState).toBe(3);
      await bridge.prepare(root, 'ses_root');
      expect(sockets).toHaveLength(2);

      host.lm.tools = [];
      const revoked = await call(sockets[1]!, 'ses_root', 'browser_open', { url });
      expect(revoked.isError).toBe(true);
      expect(host.lm.invokeTool).not.toHaveBeenCalled();
      await bridge.prepare(root, 'ses_root');
      expect(toolNames(sockets[2]!)).not.toContain('browser_open');
      expect(toolNames(sockets[2]!)).toContain('hover');
    } finally {
      bridge.dispose();
    }
  });

  it('never verifies a browser action for approval without a prompt', async () => {
    browserHost();
    const { bridge, ask } = fixture();
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_root');
      expect(await bridge.verify({ ...ask, type: ask.permission }, root)).toBe(true);
      for (const name of toolNames(sockets[0]!)!.filter((tool) =>
        String(tool).startsWith('browser_')
      )) {
        ask.permission = `vscode_${String(name)}`;
        expect(await bridge.verify({ ...ask, type: ask.permission }, root)).toBe(false);
      }
    } finally {
      bridge.dispose();
    }
  });

  it('honours session denials and leaves the VS Code confirmation in place', async () => {
    const { invoked } = browserHost();
    const { bridge, server } = fixture();
    const respond = server.request.getMockImplementation()!;
    let effect = 'deny';
    server.request.mockImplementation(async (method: string, path: string) => {
      const value = await respond(method, path);
      return path === '/session/ses_root'
        ? { ...value, permissions: [{ action: 'vscode_browser_*', resource: '*', effect }] }
        : value;
    });
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_root');
      const socket = sockets[0]!;
      expect((await call(socket, 'ses_root', 'browser_open', { url })).isError).toBe(true);
      // A subagent inherits its root's denial.
      expect((await call(socket, 'ses_child', 'browser_open', { url })).isError).toBe(true);
      expect(invoked('open_browser_page')).toHaveLength(0);

      effect = 'ask';
      expect((await call(socket, 'ses_root', 'browser_open', { url })).isError).toBe(false);
      expect(invoked('open_browser_page')[0]?.[1]).toEqual({
        input: { url, forceNew: true },
        toolInvocationToken: undefined,
      });

      const answer = host.lm.invokeTool.getMockImplementation()!;
      host.lm.invokeTool.mockImplementation(async (name: string, options: InvokeOptions) => {
        if (name === 'open_browser_page') throw new Error('Canceled');
        return answer(name, options);
      });
      const declined = await call(socket, 'ses_root', 'browser_open', { url });
      expect(declined).toMatchObject({ isError: true, text: expect.stringContaining('declined') });
    } finally {
      bridge.dispose();
    }
  });

  it('rejects unsupported URLs and arguments before calling VS Code', async () => {
    browserHost();
    const { bridge } = fixture();
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_root');
      const cases: [string, object][] = [
        ['browser_open', { url: 'file:///etc/passwd' }],
        ['browser_open', { url: 'javascript:alert(1)' }],
        ['browser_open', { url: 'localhost:3000' }],
        ['browser_open', {}],
        ['browser_open', { url, forceNew: false }],
        ['browser_click', { pageId: 'page-1', element: 'Save', button: 'back' }],
        ['browser_type', { pageId: 'page-1', text: 1 }],
      ];
      for (const [name, args] of cases)
        expect((await call(sockets[0]!, 'ses_root', name, args)).isError).toBe(true);
      expect(host.lm.invokeTool).not.toHaveBeenCalled();
    } finally {
      bridge.dispose();
    }
  });

  it('keeps pages in the chat that opened them, including its subagents', async () => {
    const { invoked } = browserHost();
    const { bridge } = fixture();
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_root');
      await bridge.prepare(root, 'ses_other');
      const socket = sockets[0]!;
      await call(socket, 'ses_child', 'browser_open', { url });
      const page = { pageId: 'page-1' };
      expect((await call(socket, 'ses_root', 'browser_read', page)).text).toBe('read_page page-1');
      expect((await call(socket, 'ses_root', 'browser_list')).text).toContain('[page-1]');
      const shot = await call(socket, 'ses_child', 'browser_screenshot', page);
      expect(shot.content).toEqual([{ type: 'image', data: 'AQID', mimeType: 'image/jpeg' }]);

      const before = invoked('read_page').length;
      for (const [name, args] of [
        ['browser_read', page],
        ['browser_click', { ...page, element: 'Save', ref: 'e1' }],
        ['browser_type', { ...page, text: 'x' }],
        ['browser_navigate', { ...page, url }],
        ['browser_screenshot', page],
      ] as const)
        expect((await call(socket, 'ses_other', name, args)).isError).toBe(true);
      const listed = await call(socket, 'ses_other', 'browser_list');
      expect(listed.text).not.toContain('page-1');
      expect(listed.text).not.toContain(url);
      expect(listed.text).toContain('Share with Agent');
      expect(invoked('read_page')).toHaveLength(before);
      expect(invoked('click_element')).toHaveLength(0);
      expect(invoked('type_in_page')).toHaveLength(0);
      expect(invoked('navigate_page')).toHaveLength(0);
      expect(invoked('screenshot_page')).toHaveLength(1);
    } finally {
      bridge.dispose();
    }
  });

  it('gives a tab the user shared to the first chat that uses it, until it is closed', async () => {
    const { shared } = browserHost();
    const { bridge } = fixture();
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_root');
      await bridge.prepare(root, 'ses_other');
      const socket = sockets[0]!;
      const page = { pageId: 'page-user' };
      expect((await call(socket, 'ses_root', 'browser_read', page)).isError).toBe(true);
      shared.set('page-user', 'Inbox');
      for (const id of ['ses_root', 'ses_other'])
        expect((await call(socket, id, 'browser_list')).text).toContain('not used by a chat yet');
      expect((await call(socket, 'ses_other', 'browser_read', page)).isError).toBe(false);
      expect((await call(socket, 'ses_root', 'browser_read', page)).isError).toBe(true);
      expect((await call(socket, 'ses_root', 'browser_list')).text).not.toContain('Inbox');

      shared.delete('page-user');
      await call(socket, 'ses_root', 'browser_list');
      shared.set('page-user', 'Inbox');
      expect((await call(socket, 'ses_root', 'browser_read', page)).isError).toBe(false);
    } finally {
      bridge.dispose();
    }
  });

  it('does not expose a page to other chats while it is still opening', async () => {
    const { shared } = browserHost();
    const { bridge } = fixture();
    const respond = host.lm.invokeTool.getMockImplementation()!;
    let finish!: () => void;
    const loaded = new Promise<void>((resolve) => {
      finish = resolve;
    });
    host.lm.invokeTool.mockImplementation(async (name: string, options: InvokeOptions) => {
      const result = await respond(name, options);
      if (name === 'open_browser_page') await loaded;
      return result;
    });
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_root');
      await bridge.prepare(root, 'ses_other');
      const socket = sockets[0]!;
      const opening = call(socket, 'ses_root', 'browser_open', { url });
      await vi.waitFor(() => expect(shared.has('page-1')).toBe(true));
      expect((await call(socket, 'ses_other', 'browser_list')).text).not.toContain('page-1');
      const page = { pageId: 'page-1' };
      expect((await call(socket, 'ses_other', 'browser_read', page)).isError).toBe(true);
      finish();
      expect((await opening).isError).toBe(false);
      expect((await call(socket, 'ses_other', 'browser_read', page)).isError).toBe(true);
      expect((await call(socket, 'ses_root', 'browser_read', page)).isError).toBe(false);
    } finally {
      bridge.dispose();
    }
  });

  it.each([
    {
      open: 'follows a note about a forwarded port',
      finish: (id: string) => ({
        content: [
          new LanguageModelTextPart('Note: `http://localhost:3000/` was rewritten.'),
          new LanguageModelTextPart(`Page ID: ${id}\n\nSummary:\n`),
        ],
      }),
      isError: false,
    },
    {
      open: 'times out while the page loads',
      finish: (id: string) => {
        throw new Error(
          `Timed out waiting for browser page "${id}" to navigate to "${url}". The page is open and can be reused.`
        );
      },
      isError: true,
    },
    {
      open: 'times out during navigation',
      finish: (id: string) => {
        throw new Error(
          `Navigation to ${url} timed out after 30000 ms. The page (ID: ${id}) is open and can be reused.`
        );
      },
      isError: true,
    },
  ])('keeps a page in its chat when the open $open', async ({ finish, isError }) => {
    const { shared } = browserHost();
    const { bridge } = fixture();
    const respond = host.lm.invokeTool.getMockImplementation()!;
    host.lm.invokeTool.mockImplementation(async (name: string, options: InvokeOptions) => {
      const result = await respond(name, options);
      return name === 'open_browser_page' ? finish('page-1') : result;
    });
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_root');
      await bridge.prepare(root, 'ses_other');
      const socket = sockets[0]!;
      expect((await call(socket, 'ses_root', 'browser_open', { url })).isError).toBe(isError);
      expect(shared.has('page-1')).toBe(true);
      const page = { pageId: 'page-1' };
      expect((await call(socket, 'ses_other', 'browser_list')).text).not.toContain('page-1');
      expect((await call(socket, 'ses_other', 'browser_read', page)).isError).toBe(true);
      expect((await call(socket, 'ses_root', 'browser_list')).text).toContain('[page-1]');
      expect((await call(socket, 'ses_root', 'browser_read', page)).isError).toBe(false);
    } finally {
      bridge.dispose();
    }
  });

  it('takes the page of a slow navigation from VS Code, not from the URL', async () => {
    const { shared } = browserHost();
    const { bridge } = fixture();
    const respond = host.lm.invokeTool.getMockImplementation()!;
    host.lm.invokeTool.mockImplementation(async (name: string, options: InvokeOptions) => {
      const result = await respond(name, options);
      if (name !== 'open_browser_page') return result;
      // Another tab that the user shared while this one was loading.
      shared.set('page-user', 'Inbox');
      throw new Error(
        `Navigation to ${options.input.url} timed out after 30000 ms. The page (ID: page-1) is open and can be reused.`
      );
    });
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_root');
      await bridge.prepare(root, 'ses_other');
      const socket = sockets[0]!;
      const imitation = `${url}? timed out after 1 ms. The page (ID: page-user) is open and can be reused.`;
      await call(socket, 'ses_root', 'browser_open', { url: imitation });
      const own = await call(socket, 'ses_root', 'browser_read', { pageId: 'page-1' });
      expect(own.isError).toBe(false);
      // The user's tab went to no chat, so another one can still claim it.
      const claimed = await call(socket, 'ses_other', 'browser_read', { pageId: 'page-user' });
      expect(claimed.isError).toBe(false);
    } finally {
      bridge.dispose();
    }
  });

  it('withholds an unidentified page from every chat, but not the tabs shared before', async () => {
    const { shared } = browserHost();
    const { bridge } = fixture();
    const respond = host.lm.invokeTool.getMockImplementation()!;
    host.lm.invokeTool.mockImplementation(async (name: string, options: InvokeOptions) => {
      const result = await respond(name, options);
      if (name === 'open_browser_page') throw new Error('Connection lost');
      return result;
    });
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_root');
      await bridge.prepare(root, 'ses_other');
      const socket = sockets[0]!;
      shared.set('page-user', 'Inbox');
      expect((await call(socket, 'ses_root', 'browser_open', { url })).isError).toBe(true);
      expect(shared.has('page-2')).toBe(true);
      for (const id of ['ses_root', 'ses_other']) {
        const listed = await call(socket, id, 'browser_list');
        expect(listed.text).toContain('[page-user]');
        expect(listed.text).not.toContain('page-2');
        const read = await call(socket, id, 'browser_read', { pageId: 'page-2' });
        expect(read.isError).toBe(true);
      }

      // Sharing it again makes it an ordinary shared tab.
      shared.delete('page-2');
      await call(socket, 'ses_root', 'browser_list');
      shared.set('page-2', 'App');
      const read = await call(socket, 'ses_other', 'browser_read', { pageId: 'page-2' });
      expect(read.isError).toBe(false);
    } finally {
      bridge.dispose();
    }
  });

  it('reports an action that VS Code marks as failed', async () => {
    browserHost();
    const { bridge } = fixture();
    const respond = host.lm.invokeTool.getMockImplementation()!;
    host.lm.invokeTool.mockImplementation(async (name: string, options: InvokeOptions) =>
      name === 'click_element'
        ? { content: [new LanguageModelTextPart('No element matches e9')], hasError: true }
        : respond(name, options)
    );
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_root');
      const socket = sockets[0]!;
      await call(socket, 'ses_root', 'browser_open', { url });
      const click = { pageId: 'page-1', element: 'Save', ref: 'e9' };
      expect(await call(socket, 'ses_root', 'browser_click', click)).toMatchObject({
        isError: true,
        text: 'No element matches e9',
      });
      const read = await call(socket, 'ses_root', 'browser_read', { pageId: 'page-1' });
      expect(read.isError).toBe(false);
    } finally {
      bridge.dispose();
    }
  });

  it('remembers page owners across extension host restarts and deleted chats', async () => {
    browserHost();
    const persistence = memory();
    const first = fixture(persistence);
    first.bridge.inventory(root, {});
    await first.bridge.prepare(root, 'ses_root');
    await call(sockets[0]!, 'ses_root', 'browser_open', { url });
    first.bridge.forget('ses_root');
    first.bridge.dispose();
    const { bridge } = fixture(persistence);
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_other');
      const socket = sockets[1]!;
      expect((await call(socket, 'ses_other', 'browser_list')).text).not.toContain('page-1');
      const read = await call(socket, 'ses_other', 'browser_read', { pageId: 'page-1' });
      expect(read.isError).toBe(true);
    } finally {
      bridge.dispose();
    }
  });
});
