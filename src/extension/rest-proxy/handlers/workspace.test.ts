/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- These proxy tests deliberately exercise malformed HTTP payloads and partial VS Code and service boundaries. */
import {
  mocks,
  createCallbacks,
  callbackPart,
  createProxy,
  expectApiResponse,
  makePayload,
} from '../../rest-proxy.test-support';
import { describe, expect, it, vi } from 'vitest';

import { RestProxy } from '../../rest-proxy';
import * as workspaceProblems from '../../workspace-problems';

describe('RestProxy workspace', () => {
  it('reads problems from the endpoint workspace without contacting OpenCode', async () => {
    const snapshot = {
      total: 1,
      diagnostics: [
        { path: '/repo/a.ts', line: 1, severity: 'error' as const, message: 'Bad type' },
      ],
    };
    const collect = vi.spyOn(workspaceProblems, 'getWorkspaceProblems').mockReturnValue(snapshot);
    try {
      const callbacks = createCallbacks();
      const proxy = new RestProxy(callbacks);
      await proxy.handleRequest(makePayload(990, 'GET', '/varro/workspace-problems'));
      expect(collect).toHaveBeenCalledWith('/repo');
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(expect.any(Number), {
        id: 990,
        data: snapshot,
      });
      expect(callbacks.server.request).not.toHaveBeenCalled();
    } finally {
      collect.mockRestore();
    }
  });
  it('opens plans in Markdown preview', async () => {
    mocks.vscode.commands.executeCommand.mockClear();
    mocks.vscode.workspace.openTextDocument.mockClear();
    mocks.vscode.window.showTextDocument.mockClear();
    const { proxy } = createProxy();

    await proxy.handleRequest(
      makePayload(1, 'POST', '/varro/plan/open', { content: '# Plan\n\n1. Ship it' })
    );

    expect(mocks.vscode.commands.executeCommand).toHaveBeenCalledWith(
      'vscode.openWith',
      expect.objectContaining({ fsPath: expect.stringMatching(/\/plan-[a-f0-9]{16}\.md$/) }),
      'vscode.markdown.preview.editor'
    );
    expect(mocks.vscode.workspace.openTextDocument).not.toHaveBeenCalled();
    expect(mocks.vscode.window.showTextDocument).not.toHaveBeenCalled();
  });

  it('routes workspace file read request', async () => {
    const fileContent = 'file content here';
    const { proxy, callbacks } = createProxy({
      contextProvider: callbackPart('contextProvider', {
        readFile: vi.fn(() => Promise.resolve(fileContent)),
      }),
    });
    await proxy.handleRequest(makePayload(6, 'GET', '/varro/workspace-file?path=src/foo.ts'));
    expect(callbacks.contextProvider.readFile).toHaveBeenCalledWith('src/foo.ts', {
      restrictToWorkspace: true,
      workspaceDirectory: '/repo',
    });
    expectApiResponse(callbacks, { id: 6, data: fileContent });
  });

  it('routes workspace path resolve request', async () => {
    const resolved = {
      path: '/repo/src/foo.ts',
      relativePath: 'src/foo.ts',
      type: 'file' as const,
    };
    const { proxy, callbacks } = createProxy({
      contextProvider: callbackPart('contextProvider', {
        resolvePath: vi.fn(() => Promise.resolve(resolved)),
      }),
    });

    await proxy.handleRequest(
      makePayload(61, 'GET', '/varro/workspace-path/resolve?path=src/foo.ts')
    );

    expect(callbacks.contextProvider.resolvePath).toHaveBeenCalledWith('src/foo.ts', {
      allowSiblingWorkspaceFolders: true,
      restrictToWorkspace: true,
      workspaceDirectory: '/repo',
    });
    expectApiResponse(callbacks, { id: 61, data: resolved });
  });

  it('validates citation paths locally without reading file contents or forwarding to OpenCode', async () => {
    const { proxy, callbacks } = createProxy();
    vi.mocked(callbacks.contextProvider.validateCitationPaths).mockResolvedValue([
      '/repo/src/app.ts',
      '/outside/app.ts',
      null,
    ]);
    await proxy.handleRequest(
      makePayload(62, 'POST', '/varro/citation-paths', {
        paths: ['src/app.ts', '/outside/app.ts', 'missing.ts'],
        directory: '/repo',
      })
    );
    expect(callbacks.contextProvider.validateCitationPaths).toHaveBeenCalledWith(
      ['src/app.ts', '/outside/app.ts', 'missing.ts'],
      '/repo',
      undefined
    );
    expectApiResponse(callbacks, { id: 62, data: ['/repo/src/app.ts', '/outside/app.ts', null] });
    expect(callbacks.contextProvider.readFile).not.toHaveBeenCalled();
    expect(callbacks.server.request).not.toHaveBeenCalled();
  });

  it('resolves symbol citations locally without forwarding to OpenCode', async () => {
    const { proxy, callbacks } = createProxy();
    const targets = [{ path: '/repo/loss.py', line: 12 }, null];
    vi.mocked(callbacks.contextProvider.resolveCitationSymbols).mockResolvedValue(targets);
    await proxy.handleRequest(
      makePayload(62, 'POST', '/varro/citation-symbols', {
        symbols: ['loss_weights()', 'CustomMultiTaskRLBenchEnv'],
        directory: '/repo',
      })
    );
    expect(callbacks.contextProvider.resolveCitationSymbols).toHaveBeenCalledWith(
      ['loss_weights()', 'CustomMultiTaskRLBenchEnv'],
      '/repo',
      undefined
    );
    expectApiResponse(callbacks, { id: 62, data: targets });
    expect(callbacks.server.request).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'authorizes the owning symbol session directory, authorized=%s',
    async (authorized) => {
      const { proxy, callbacks } = createProxy();
      const authorize = vi.spyOn(proxy, 'authorizeSessionDirectory').mockResolvedValue(authorized);
      await proxy.handleRequest(
        makePayload(63, 'POST', '/varro/citation-symbols', {
          symbols: ['loss_weights()'],
          directory: '/repo/packages/app',
          sessionID: 'session-1',
        })
      );
      expect(authorize).toHaveBeenCalledWith('session-1', '/repo/packages/app');
      if (authorized) expect(callbacks.contextProvider.resolveCitationSymbols).toHaveBeenCalled();
      else expect(callbacks.contextProvider.resolveCitationSymbols).not.toHaveBeenCalled();
    }
  );

  it.each([
    undefined,
    ['loss_weights()', 1],
    ['x'.repeat(129)],
    Array.from({ length: 33 }, () => 'f()'),
  ])('rejects malformed or oversized symbol batches', async (symbols) => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(makePayload(64, 'POST', '/varro/citation-symbols', { symbols }));
    expect(callbacks.contextProvider.resolveCitationSymbols).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 64, error: 'Invalid citation symbols' });
  });

  it.each([true, false])(
    'authorizes the owning citation session directory, authorized=%s',
    async (authorized) => {
      const { proxy, callbacks } = createProxy();
      const authorize = vi.spyOn(proxy, 'authorizeSessionDirectory').mockResolvedValue(authorized);
      await proxy.handleRequest(
        makePayload(63, 'POST', '/varro/citation-paths', {
          paths: ['src/app.ts'],
          directory: '/repo/packages/app',
          sessionID: 'session-1',
        })
      );
      expect(authorize).toHaveBeenCalledWith('session-1', '/repo/packages/app');
      if (authorized)
        expect(callbacks.contextProvider.validateCitationPaths).toHaveBeenCalledWith(
          ['src/app.ts'],
          '/repo/packages/app',
          undefined
        );
      else {
        expect(callbacks.contextProvider.validateCitationPaths).not.toHaveBeenCalled();
        expectApiResponse(callbacks, { id: 63, error: 'Session workspace folder is not open' });
      }
    }
  );

  it.each([undefined, ['valid.ts', 1], Array.from({ length: 65 }, () => 'file.ts')])(
    'rejects malformed or oversized citation batches',
    async (paths) => {
      const { proxy, callbacks } = createProxy();
      await proxy.handleRequest(makePayload(64, 'POST', '/varro/citation-paths', { paths }));
      expect(callbacks.contextProvider.validateCitationPaths).not.toHaveBeenCalled();
      expectApiResponse(callbacks, { id: 64, error: 'Invalid citation paths' });
    }
  );

  function setActiveEditorSelection(
    start: { line: number; character: number },
    end: { line: number; character: number },
    isDirty = false
  ) {
    mocks.vscode.window.activeTextEditor = {
      selection: { isEmpty: false, start, end },
      document: {
        isUntitled: false,
        isDirty,
        uri: { fsPath: '/repo/src/foo.ts' },
        getText: vi.fn(() => 'selected code'),
      },
    };
  }

  it('matches copied editor text to its selected file lines', async () => {
    setActiveEditorSelection({ line: 2, character: 2 }, { line: 4, character: 3 });
    mocks.vscode.workspace.getWorkspaceFolder.mockReturnValueOnce({
      uri: { fsPath: '/repo' },
    } as never);
    const { proxy, callbacks } = createProxy();
    try {
      await proxy.handleRequest(
        makePayload(62, 'POST', '/varro/copied-selection/match', { text: 'selected code' })
      );
      expectApiResponse(callbacks, {
        id: 62,
        data: {
          type: 'file',
          file: expect.objectContaining({
            path: '/repo/src/foo.ts',
            lineRanges: [{ startLine: 3, endLine: 5 }],
          }),
        },
      });
    } finally {
      mocks.vscode.window.activeTextEditor = undefined;
    }
  });

  it('keeps copied dirty editor text as plain text even if terminal output also matches', async () => {
    setActiveEditorSelection({ line: 2, character: 2 }, { line: 4, character: 3 }, true);
    mocks.vscode.workspace.getWorkspaceFolder.mockReturnValueOnce({
      uri: { fsPath: '/repo' },
    } as never);
    const findTerminalText = vi.fn(() => ({ text: 'selected code', terminalName: 'zsh' }));
    const { proxy, callbacks } = createProxy({
      contextProvider: callbackPart('contextProvider', { findTerminalText }),
    });
    try {
      await proxy.handleRequest(
        makePayload(62, 'POST', '/varro/copied-selection/match', {
          text: 'selected code',
          plainTextOnly: true,
        })
      );
      expectApiResponse(callbacks, { id: 62, data: null });
      expect(findTerminalText).not.toHaveBeenCalled();
    } finally {
      mocks.vscode.window.activeTextEditor = undefined;
    }
  });

  it('matches CRLF editor text pasted with LF line endings', async () => {
    setActiveEditorSelection({ line: 0, character: 6 }, { line: 1, character: 3 });
    const editor = mocks.vscode.window.activeTextEditor as {
      document: { getText: ReturnType<typeof vi.fn> };
    };
    editor.document.getText.mockReturnValue('fooBar = 1;\r\nend');
    mocks.vscode.workspace.getWorkspaceFolder.mockReturnValueOnce({
      uri: { fsPath: '/repo' },
    } as never);
    const { proxy, callbacks } = createProxy();
    try {
      await proxy.handleRequest(
        makePayload(63, 'POST', '/varro/copied-selection/match', { text: 'fooBar = 1;\nend' })
      );
      expectApiResponse(callbacks, {
        id: 63,
        data: {
          type: 'file',
          file: expect.objectContaining({ lineRanges: [{ startLine: 1, endLine: 2 }] }),
        },
      });
    } finally {
      mocks.vscode.window.activeTextEditor = undefined;
    }
  });

  it('matches plain-text pastes against recent terminal output without touching the terminal', async () => {
    const findTerminalText = vi.fn((text: string) =>
      text === 'terminal output' ? { text, terminalName: 'zsh' } : null
    );
    const { proxy, callbacks } = createProxy({
      contextProvider: callbackPart('contextProvider', { findTerminalText }),
    });
    await proxy.handleRequest(
      makePayload(64, 'POST', '/varro/copied-selection/match', {
        text: 'terminal output',
        plainTextOnly: true,
      })
    );
    await proxy.handleRequest(
      makePayload(65, 'POST', '/varro/copied-selection/match', {
        text: 'different output',
        plainTextOnly: true,
      })
    );
    await proxy.handleRequest(
      makePayload(66, 'POST', '/varro/copied-selection/match', {
        text: 'terminal output',
        plainTextOnly: false,
      })
    );

    expectApiResponse(callbacks, {
      id: 64,
      data: { type: 'terminal', selection: { text: 'terminal output', terminalName: 'zsh' } },
    });
    expectApiResponse(callbacks, { id: 65, data: null });
    expectApiResponse(callbacks, { id: 66, data: null });
    expect(findTerminalText).toHaveBeenCalledTimes(2);
    expect(mocks.vscode.commands.executeCommand).not.toHaveBeenCalled();
  });

  it('returns the selected plan path with its multi-root workspace directory', async () => {
    const selected = { fsPath: '/repo-b/docs/RALPH.md' };
    const workspaceFolder = { name: 'repo-b', uri: { fsPath: '/repo-b' } };
    mocks.vscode.window.showOpenDialog.mockResolvedValueOnce([selected] as never);
    mocks.vscode.workspace.getWorkspaceFolder.mockReturnValueOnce(workspaceFolder as never);
    mocks.vscode.workspace.asRelativePath.mockReturnValueOnce('docs/RALPH.md');
    const { proxy, callbacks } = createProxy();

    await proxy.handleRequest(makePayload(62, 'GET', '/varro/workspace-file/pick'));

    expectApiResponse(callbacks, {
      id: 62,
      data: { path: 'docs/RALPH.md', workspaceDirectory: '/repo-b' },
    });
  });

  it('rejects a selected plan outside all open workspace roots', async () => {
    const selected = { fsPath: '/outside/RALPH.md' };
    mocks.vscode.window.showOpenDialog.mockResolvedValueOnce([selected] as never);
    mocks.vscode.workspace.getWorkspaceFolder.mockReturnValueOnce(undefined);
    const { proxy, callbacks } = createProxy();

    await proxy.handleRequest(makePayload(63, 'GET', '/varro/workspace-file/pick'));

    expectApiResponse(callbacks, {
      id: 63,
      error: 'Selected file is outside the open workspace folders',
    });
  });

  it('returns error for workspace file request without path', async () => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(makePayload(7, 'GET', '/varro/workspace-file'));
    expectApiResponse(callbacks, { id: 7, error: 'Unsupported API request' });
  });
});
