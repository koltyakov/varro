/* oxlint-disable anti-slop/no-module-mocking, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/require-safety-comment-for-type-assertion -- These provider tests verify VS Code URI integration with minimal document and content-provider fixtures. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Uri } from 'vscode';

type ExecuteCommandMock = (
  command: string,
  beforeUri: unknown,
  afterUri: unknown,
  title: string,
  options: { preview: boolean }
) => Promise<unknown>;

const vscodeMock = vi.hoisted(() => ({
  provider: undefined as { provideTextDocumentContent(uri: unknown): string } | undefined,
  workspace: {
    registerTextDocumentContentProvider: vi.fn(
      (_scheme: string, provider: { provideTextDocumentContent(uri: unknown): string }) => {
        vscodeMock.provider = provider;
        return { dispose: vi.fn() };
      }
    ),
    textDocuments: [] as Array<{ uri: Uri }>,
    onDidCloseTextDocument: vi.fn((_listener: (document: { uri: Uri }) => void) => ({
      dispose: vi.fn(),
    })),
  },
  commands: {
    executeCommand: vi.fn<ExecuteCommandMock>(() => Promise.resolve(undefined)),
  },
  Uri: {
    from: vi.fn((value: { scheme: string; path: string }) => ({
      ...value,
      toString: () => `${value.scheme}:${value.path}`,
    })),
  },
}));

vi.mock('vscode', () => vscodeMock);

import { SessionDiffDocumentProvider } from './session-diff-document-provider';

const CHANGE = { file: 'src/app.ts', before: 'old', after: 'new', additions: 1, deletions: 1 };

/** OpenCode answering a session's metadata request with `session` and any other request with `diff`. */
function serveDiff(session: { id: string; directory: string }, diff: object[] | Promise<object[]>) {
  return vi.fn(async (_method: string, path: string, _body?: unknown, _options?: unknown) =>
    path === `/session/${encodeURIComponent(session.id)}` ? session : diff
  );
}

function createProvider(request: ReturnType<typeof serveDiff>, workspace = () => '/repo') {
  return new SessionDiffDocumentProvider({ getWorkspaceCwd: workspace, request } as never);
}

describe('SessionDiffDocumentProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vscodeMock.provider = undefined;
    vscodeMock.workspace.textDocuments = [];
  });

  it('opens exact session snapshots in the native VS Code diff editor', async () => {
    const server = {
      request: serveDiff({ id: 'session/1', directory: '/repo' }, [
        { ...CHANGE, before: 'const value = 1;\n', after: 'const value = 2;\n' },
      ]),
    };
    const provider = createProvider(server.request);

    try {
      await expect(provider.open('session/1', '/repo/src/app.ts')).resolves.toBe('opened');
      expect(server.request).toHaveBeenCalledWith('GET', '/session/session%2F1', undefined, {
        directory: '/repo',
      });
      expect(server.request).toHaveBeenCalledWith('GET', '/session/session%2F1/diff');
      expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
        'vscode.diff',
        expect.objectContaining({ scheme: 'varro-session-diff' }),
        expect.objectContaining({ scheme: 'varro-session-diff' }),
        'app.ts (Varro session)',
        { preview: true }
      );
      const [, beforeUri, afterUri] = vscodeMock.commands.executeCommand.mock.calls[0]!;
      expect(vscodeMock.provider?.provideTextDocumentContent(beforeUri)).toBe('const value = 1;\n');
      expect(vscodeMock.provider?.provideTextDocumentContent(afterUri)).toBe('const value = 2;\n');
    } finally {
      provider.dispose();
    }
  });

  it('keeps a snapshot across a same-URI reopen and releases it after a real close', async () => {
    const provider = createProvider(
      serveDiff({ id: 'session-1', directory: '/repo' }, [
        { file: 'src/app.ts', before: 'old', after: 'new' },
      ])
    );

    try {
      await provider.open('session-1', 'src/app.ts');
      const [, beforeUri, afterUri] = vscodeMock.commands.executeCommand.mock.calls[0] as [
        string,
        Uri,
        Uri,
        string,
        { preview: boolean },
      ];
      const original = { uri: beforeUri };
      const reopened = { uri: beforeUri };
      vscodeMock.workspace.textDocuments = [original, { uri: afterUri }];
      const onClose = vscodeMock.workspace.onDidCloseTextDocument.mock.calls.at(-1)![0];

      vscodeMock.workspace.textDocuments = [reopened, { uri: afterUri }];
      onClose(original);
      await Promise.resolve();
      expect(provider.provideTextDocumentContent(beforeUri)).toBe('old');

      vscodeMock.workspace.textDocuments = [{ uri: afterUri }];
      onClose(reopened);
      await Promise.resolve();
      expect(provider.provideTextDocumentContent(beforeUri)).toBe('');
      expect(provider.provideTextDocumentContent(afterUri)).toBe('new');
    } finally {
      provider.dispose();
    }
  });

  it('loads a nested session diff from its exact requested directory', async () => {
    const nestedDirectory = '/repo/packages/app';
    const request = vi.fn(
      async (_method: string, path: string, _body?: unknown, options?: { directory?: string }) => {
        if (options?.directory !== nestedDirectory) throw new Error('Wrong OpenCode instance');
        return path === '/session/nested-session'
          ? { id: 'nested-session', directory: nestedDirectory }
          : [
              {
                file: 'src/app.ts',
                before: 'old',
                after: 'new',
                additions: 1,
                deletions: 1,
              },
            ];
      }
    );
    const server = {
      getWorkspaceCwd: () => '/repo',
      request,
    };
    const authorizeDirectory = vi.fn(() => Promise.resolve(true));
    const provider = new SessionDiffDocumentProvider(server as never);

    try {
      await expect(
        provider.open(
          'nested-session',
          `${nestedDirectory}/src/app.ts`,
          nestedDirectory,
          server as never,
          authorizeDirectory
        )
      ).resolves.toBe('opened');
      expect(authorizeDirectory).toHaveBeenCalledWith('nested-session', nestedDirectory);
      expect(request).toHaveBeenCalledWith('GET', '/session/nested-session', undefined, {
        directory: nestedDirectory,
      });
      expect(request).toHaveBeenCalledWith('GET', '/session/nested-session/diff', undefined, {
        directory: nestedDirectory,
      });
    } finally {
      provider.dispose();
    }
  });

  it('falls back when OpenCode does not provide both sides', async () => {
    const provider = createProvider(
      serveDiff({ id: 'session-1', directory: '/repo' }, [
        { file: 'src/app.ts', after: 'new', additions: 1, deletions: 0 },
      ])
    );

    try {
      await expect(provider.open('session-1', 'src/app.ts')).resolves.toBe('unavailable');
      expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it.each([
    ['case-distinct path', '/repo/src/Foo.ts', 'src/foo.ts'],
    ['common suffix', '/repo/src/app.ts', 'archive/src/app.ts'],
    ['outside workspace', '/other/src/app.ts', 'src/app.ts'],
  ])('does not conflate a %s', async (_case, requestedPath, diffPath) => {
    const provider = createProvider(
      serveDiff({ id: 'session-1', directory: '/repo' }, [{ ...CHANGE, file: diffPath }])
    );

    try {
      await expect(provider.open('session-1', requestedPath)).resolves.toBe('unavailable');
      expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it('matches Windows paths case-insensitively within the workspace', async () => {
    const provider = createProvider(
      serveDiff({ id: 'session-1', directory: 'C:\\repo' }, [{ ...CHANGE, file: 'SRC\\App.ts' }]),
      () => 'C:\\repo'
    );

    try {
      await expect(provider.open('session-1', 'c:\\REPO\\src\\app.ts')).resolves.toBe('opened');
    } finally {
      provider.dispose();
    }
  });

  it('refuses to open snapshots from a session in another workspace', async () => {
    const request = serveDiff({ id: 'session-foreign', directory: '/other-repo' }, [CHANGE]);
    const provider = createProvider(request);

    try {
      await expect(provider.open('session-foreign', 'src/app.ts')).resolves.toBe('forbidden');
      expect(request).toHaveBeenCalledWith('GET', '/session/session-foreign', undefined, {
        directory: '/repo',
      });
      expect(request).not.toHaveBeenCalledWith('GET', '/session/session-foreign/diff');
      expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it('refuses an explicitly scoped diff outside the current workspace without catalog authorization', async () => {
    const request = serveDiff({ id: 'session-foreign', directory: '/other-repo' }, [CHANGE]);
    const provider = createProvider(request);

    try {
      await expect(provider.open('session-foreign', 'src/app.ts', '/other-repo')).resolves.toBe(
        'forbidden'
      );
      expect(request).not.toHaveBeenCalledWith('GET', '/session/session-foreign/diff', undefined, {
        directory: '/other-repo',
      });
      expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it('refuses a snapshot when the workspace changes while the diff is loading', async () => {
    let workspacePath = '/repo';
    let resolveDiff: ((value: object[]) => void) | undefined;
    const diff = new Promise<object[]>((resolve) => {
      resolveDiff = resolve;
    });
    const request = serveDiff({ id: 'session-1', directory: '/repo' }, diff);
    const provider = createProvider(request, () => workspacePath);

    try {
      const opening = provider.open('session-1', 'src/app.ts');
      await vi.waitFor(() =>
        expect(request).toHaveBeenCalledWith('GET', '/session/session-1/diff')
      );
      workspacePath = '/other-repo';
      resolveDiff?.([CHANGE]);

      await expect(opening).resolves.toBe('forbidden');
      expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it('does not fall back after a diff request rejects during a workspace switch', async () => {
    let workspacePath = '/repo';
    let rejectDiff: ((error: Error) => void) | undefined;
    const diff = new Promise<object[]>((_resolve, reject) => {
      rejectDiff = reject;
    });
    const request = serveDiff({ id: 'session-1', directory: '/repo' }, diff);
    const provider = createProvider(request, () => workspacePath);

    try {
      const opening = provider.open('session-1', 'src/app.ts');
      await vi.waitFor(() =>
        expect(request).toHaveBeenCalledWith('GET', '/session/session-1/diff')
      );
      workspacePath = '/other-repo';
      rejectDiff?.(new Error('request invalidated'));

      await expect(opening).resolves.toBe('forbidden');
      expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });
});
