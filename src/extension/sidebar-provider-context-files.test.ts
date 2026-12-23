/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/no-module-mocking, anti-slop/require-safety-comment-for-type-assertion -- These context-file tests verify VS Code imports with partial URI and private provider fixtures. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const vscodeMock = vi.hoisted(() => ({
  window: {
    showOpenDialog: vi.fn(),
    showWarningMessage: vi.fn(),
  },
  workspace: {
    fs: {
      stat: vi.fn(),
      readFile: vi.fn(),
    },
    getWorkspaceFolder: vi.fn(),
  },
  FileType: {
    Directory: 2,
  },
}));

vi.mock('vscode', () => vscodeMock);

import type { DroppedFile, ExtensionMessage } from '../shared/protocol';
import { SidebarProviderContextFiles } from './sidebar-provider-context-files';
import { MAX_NATIVE_PDF_TOTAL_BYTES } from '../shared/native-pdf';

type DroppedFilesServiceLike = {
  fromContent: ReturnType<typeof vi.fn>;
  fromPaths: ReturnType<typeof vi.fn>;
  removeOwnedFile: ReturnType<typeof vi.fn>;
  removeOwnedFiles: ReturnType<typeof vi.fn>;
  retainOwnedFile: ReturnType<typeof vi.fn>;
};

type PostDroppedFileInput = Parameters<SidebarProviderContextFiles['postDroppedFiles']>[0][number];

function createService() {
  const droppedFilesService: DroppedFilesServiceLike = {
    fromContent: vi.fn(),
    fromPaths: vi.fn(),
    removeOwnedFile: vi.fn(),
    removeOwnedFiles: vi.fn(),
    retainOwnedFile: vi.fn(),
  };
  const service = new SidebarProviderContextFiles(droppedFilesService as never);
  const onContextFilesChanged = vi.fn();
  const post = vi.fn<(message: ExtensionMessage) => void>();

  service.setOnContextFilesChanged(onContextFilesChanged);

  return {
    service,
    droppedFilesService,
    onContextFilesChanged,
    post,
  };
}

function asPostDroppedFilesInput(files: DroppedFile[]): PostDroppedFileInput[] {
  return files as unknown as PostDroppedFileInput[];
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('SidebarProviderContextFiles', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('isolates terminal and file context and invalidates drops on draft switches', async () => {
    const { service, droppedFilesService, post } = createService();
    service.selectDraft('first');
    const file = { path: '/repo/a', relativePath: 'a', type: 'file' as const };
    service.postDroppedFiles([file], post);
    service.setTerminalSelection({ text: 'npm test', terminalName: 'zsh' });
    const pending = deferred<DroppedFile[]>();
    droppedFilesService.fromPaths.mockReturnValue(pending.promise);
    const drop = service.handleDroppedPaths(['/repo/b'], post);
    service.selectDraft('second');
    pending.resolve([{ ...file, path: '/repo/b' }]);
    await drop;
    expect(post).toHaveBeenCalledExactlyOnceWith({
      type: 'files/dropped',
      payload: [file],
      draftKey: 'first',
    });
    expect(service.getContextFiles()).toEqual([]);
    expect(service.getTerminalSelection()).toBeNull();
    service.selectDraft('first');
    expect(service.getContextFiles()).toEqual([file]);
    expect(service.getTerminalSelection()?.text).toBe('npm test');
  });

  it('moves the New Chat context to its created session without resurrecting it later', () => {
    const { service, post } = createService();
    service.selectDraft('new');
    const file = { path: '/repo/main.ts', relativePath: 'main.ts', type: 'file' as const };
    service.postDroppedFiles([file], post);
    service.setTerminalSelection({ text: 'npm test', terminalName: 'zsh' });
    service.selectDraft('created', 'new');
    expect(service.getContextFiles()).toEqual([file]);
    expect(service.getTerminalSelection()?.text).toBe('npm test');
    service.selectDraft('new');
    expect(service.getContextFiles()).toEqual([]);
    expect(service.getTerminalSelection()).toBeNull();
  });

  it('commits files and terminal context only for the submitted draft', () => {
    const { service, droppedFilesService, post } = createService();
    const file = { path: '/repo/main.ts', relativePath: 'main.ts', type: 'file' as const };
    for (const key of ['original', 'other']) {
      service.selectDraft(key);
      service.postDroppedFiles([file], post);
      service.setTerminalSelection({ text: key, terminalName: 'zsh' });
    }
    service.commitDraft({ key: 'original', sessionId: 'sent', paths: [file.path], terminal: true });
    expect(droppedFilesService.retainOwnedFile).toHaveBeenCalledWith(file.path, 'sent');
    expect(service.getContextFiles()).toEqual([file]);
    expect(service.getTerminalSelection()?.text).toBe('other');
    service.selectDraft('original');
    expect(service.getContextFiles()).toEqual([]);
    expect(service.getTerminalSelection()).toBeNull();
  });

  it('owns terminal selection independently from file context', () => {
    const { service } = createService();
    const selection = { text: 'npm test', terminalName: 'Terminal 1' };

    service.setTerminalSelection(selection);
    expect(service.getTerminalSelection()).toEqual(selection);

    service.clearContextFiles();
    expect(service.getTerminalSelection()).toEqual(selection);

    service.setTerminalSelection(null);
    expect(service.getTerminalSelection()).toBeNull();
  });

  it('posts dropped content returned by the dropped file service', async () => {
    const { service, droppedFilesService, onContextFilesChanged, post } = createService();
    const droppedFiles: DroppedFile[] = [
      { path: '/repo/a.ts', relativePath: 'a.ts', type: 'file' },
    ];
    droppedFilesService.fromContent.mockResolvedValue(droppedFiles);

    await service.handleDroppedContent([{ name: 'a.ts', content: 'QQ==', size: 1 }], post);

    expect(droppedFilesService.fromContent).toHaveBeenCalledWith([
      { name: 'a.ts', content: 'QQ==', size: 1 },
    ]);
    expect(post).toHaveBeenCalledWith({ type: 'files/dropped', payload: droppedFiles });
    expect(service.getContextFiles()).toEqual(droppedFiles);
    expect(onContextFilesChanged).toHaveBeenCalledOnce();
  });

  it('posts dropped paths returned by the dropped file service', async () => {
    const { service, droppedFilesService, onContextFilesChanged, post } = createService();
    const droppedFiles: DroppedFile[] = [
      { path: '/repo/dir', relativePath: 'dir', type: 'directory' },
    ];
    droppedFilesService.fromPaths.mockResolvedValue(droppedFiles);

    await service.handleDroppedPaths(['/repo/dir'], post);

    expect(droppedFilesService.fromPaths).toHaveBeenCalledWith(['/repo/dir']);
    expect(post).toHaveBeenCalledWith({ type: 'files/dropped', payload: droppedFiles });
    expect(service.getContextFiles()).toEqual(droppedFiles);
    expect(onContextFilesChanged).toHaveBeenCalledOnce();
  });

  it('posts valid PDFs selected through the file picker', async () => {
    const { service, post } = createService();
    const uri = { path: '/repo/spec.pdf', fsPath: '/repo/spec.pdf' };
    const content = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x0a]);
    vscodeMock.window.showOpenDialog.mockResolvedValue([uri]);
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 1, size: content.byteLength });
    vscodeMock.workspace.fs.readFile.mockResolvedValue(content);
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(undefined);

    await service.pickFiles(post);

    expect(post).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledWith({
      type: 'pdfs/picked',
      payload: [
        expect.objectContaining({
          url: 'data:application/pdf;base64,JVBERi0xCg==',
          mime: 'application/pdf',
          filename: 'spec.pdf',
          size: content.byteLength,
          contextFile: {
            path: '/repo/spec.pdf',
            relativePath: 'spec.pdf',
            type: 'file',
          },
        }),
      ],
    });
    expect(service.getContextFiles()).toEqual([]);
  });

  it.each([0, MAX_NATIVE_PDF_TOTAL_BYTES + 1])(
    'rejects PDF size %i without reading or using a path fallback',
    async (size) => {
      const { service, post } = createService();
      vscodeMock.window.showOpenDialog.mockResolvedValue([
        { path: '/repo/large.pdf', fsPath: '/repo/large.pdf' },
      ]);
      vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 1, size });
      await service.pickFiles(post);
      expect(vscodeMock.workspace.fs.readFile).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
      expect(service.getContextFiles()).toEqual([]);
      expect(vscodeMock.window.showWarningMessage).toHaveBeenCalledOnce();
    }
  );

  it('rejects invalid headers and long PDF filenames with visible feedback', async () => {
    const { service, post } = createService();
    vscodeMock.window.showOpenDialog.mockResolvedValue(
      ['bad.pdf', `${'a'.repeat(513)}.pdf`].map((name) => ({
        path: `/repo/${name}`,
        fsPath: `/repo/${name}`,
      }))
    );
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 1, size: 7 });
    vscodeMock.workspace.fs.readFile.mockResolvedValue(new TextEncoder().encode('not PDF'));
    await service.pickFiles(post);
    expect(post).not.toHaveBeenCalled();
    expect(vscodeMock.workspace.fs.readFile).toHaveBeenCalledOnce();
    expect(vscodeMock.window.showWarningMessage).toHaveBeenCalledOnce();
  });

  it('keeps adjacent picker files batched', async () => {
    const { service, post } = createService();
    vscodeMock.window.showOpenDialog.mockResolvedValue(
      ['a.txt', 'b.txt', 'first.pdf', 'second.pdf'].map((name) => ({
        path: `/repo/${name}`,
        fsPath: `/repo/${name}`,
      }))
    );
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 1, size: 7 });
    vscodeMock.workspace.fs.readFile.mockResolvedValue(new TextEncoder().encode('%PDF-1\n'));
    await service.pickFiles(post);
    expect(
      post.mock.calls.map(([message]) => [
        message.type,
        'payload' in message && Array.isArray(message.payload) ? message.payload.length : 0,
      ])
    ).toEqual([
      ['files/dropped', 2],
      ['pdfs/picked', 2],
    ]);
  });

  it('posts mixed picker selections in their original order', async () => {
    const { service, post } = createService();
    vscodeMock.window.showOpenDialog.mockResolvedValue(
      ['a.txt', 'first.pdf', 'b.txt', 'second.pdf'].map((name) => ({
        path: `/repo/${name}`,
        fsPath: `/repo/${name}`,
      }))
    );
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 1, size: 7 });
    vscodeMock.workspace.fs.readFile.mockResolvedValue(new TextEncoder().encode('%PDF-1\n'));
    await service.pickFiles(post);
    expect(post.mock.calls.map(([message]) => message.type)).toEqual([
      'files/dropped',
      'pdfs/picked',
      'files/dropped',
      'pdfs/picked',
    ]);
  });

  it('does not restore an async content drop after context is cleared', async () => {
    const { service, droppedFilesService, post } = createService();
    const pending = deferred<DroppedFile[]>();
    const droppedFiles: DroppedFile[] = [
      { path: '/tmp/drop-a.ts', relativePath: 'a.ts', type: 'file' },
    ];
    droppedFilesService.fromContent.mockReturnValue(pending.promise);

    const dropping = service.handleDroppedContent(
      [{ name: 'a.ts', content: 'QQ==', size: 1 }],
      post
    );
    service.clearContextFiles();
    pending.resolve(droppedFiles);
    await dropping;

    expect(service.getContextFiles()).toEqual([]);
    expect(post).not.toHaveBeenCalled();
    expect(droppedFilesService.removeOwnedFiles).toHaveBeenCalledWith(['/tmp/drop-a.ts']);
  });

  it('does not restore an async path drop after a file is removed', async () => {
    const { service, droppedFilesService, post } = createService();
    const pending = deferred<DroppedFile[]>();
    const droppedFile: DroppedFile = {
      path: '/repo/a.ts',
      relativePath: 'a.ts',
      type: 'file',
    };
    service.postDroppedFiles([droppedFile], post);
    post.mockClear();
    droppedFilesService.fromPaths.mockReturnValue(pending.promise);

    const dropping = service.handleDroppedPaths(['/repo/a.ts'], post);
    service.removeContextFile('/repo/a.ts', post);
    pending.resolve([droppedFile]);
    await dropping;

    expect(service.getContextFiles()).toEqual([]);
    expect(post).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledWith({
      type: 'files/removed',
      payload: { path: '/repo/a.ts' },
    });
  });

  it('keeps unrelated pending additions when an existing file is removed', async () => {
    const { service, droppedFilesService, post } = createService();
    const pending = deferred<DroppedFile[]>();
    service.postDroppedFiles([{ path: '/repo/a.ts', relativePath: 'a.ts', type: 'file' }], post);
    post.mockClear();
    droppedFilesService.fromPaths.mockReturnValue(pending.promise);

    const dropping = service.handleDroppedPaths(['/repo/b.ts'], post);
    service.removeContextFile('/repo/a.ts', post);
    pending.resolve([{ path: '/repo/b.ts', relativePath: 'b.ts', type: 'file' }]);
    await dropping;

    expect(service.getContextFiles()).toEqual([
      { path: '/repo/b.ts', relativePath: 'b.ts', type: 'file' },
    ]);
    expect(post).toHaveBeenLastCalledWith({
      type: 'files/dropped',
      payload: [{ path: '/repo/b.ts', relativePath: 'b.ts', type: 'file' }],
    });
  });

  it('does not cancel a pending addition for a no-op removal', async () => {
    const { service, droppedFilesService, post } = createService();
    const pending = deferred<DroppedFile[]>();
    droppedFilesService.fromPaths.mockReturnValue(pending.promise);

    const dropping = service.handleDroppedPaths(['/repo/b.ts'], post);
    service.removeContextFile('/repo/missing.ts', post);
    pending.resolve([{ path: '/repo/b.ts', relativePath: 'b.ts', type: 'file' }]);
    await dropping;

    expect(service.getContextFiles()).toEqual([
      { path: '/repo/b.ts', relativePath: 'b.ts', type: 'file' },
    ]);
    expect(post).toHaveBeenCalledWith({
      type: 'files/dropped',
      payload: [{ path: '/repo/b.ts', relativePath: 'b.ts', type: 'file' }],
    });
  });

  it('merges line ranges for an existing file and posts only the merged update', () => {
    const { service, onContextFilesChanged, post } = createService();

    service.postDroppedFiles(
      asPostDroppedFilesInput([
        {
          path: '/repo/a.ts',
          relativePath: 'a.ts',
          type: 'file',
          lineRanges: [{ startLine: 1, endLine: 2 }],
        },
      ]),
      post
    );

    post.mockClear();
    onContextFilesChanged.mockClear();

    service.postDroppedFiles(
      asPostDroppedFilesInput([
        {
          path: '/repo/a.ts',
          relativePath: 'a.ts',
          type: 'file',
          lineRanges: [
            { startLine: 4, endLine: 5 },
            { startLine: 2, endLine: 4 },
          ],
        },
      ]),
      post
    );

    expect(service.getContextFiles()).toEqual([
      {
        path: '/repo/a.ts',
        relativePath: 'a.ts',
        type: 'file',
        lineRanges: [{ startLine: 1, endLine: 5 }],
      },
    ]);
    expect(post).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledWith({
      type: 'files/dropped',
      payload: [
        {
          path: '/repo/a.ts',
          relativePath: 'a.ts',
          type: 'file',
          lineRanges: [{ startLine: 1, endLine: 5 }],
        },
      ],
    });
    expect(onContextFilesChanged).toHaveBeenCalledOnce();
  });

  it('deduplicates and removes equivalent Windows context paths', () => {
    const { service, post } = createService();
    service.postDroppedFiles(
      asPostDroppedFilesInput([
        {
          path: 'C:\\Repo\\File.ts',
          relativePath: 'File.ts',
          type: 'file',
          lineRanges: [{ startLine: 1, endLine: 2 }],
        },
      ]),
      post
    );

    service.postDroppedFiles(
      asPostDroppedFilesInput([
        {
          path: 'c:/repo/file.ts',
          relativePath: 'File.ts',
          type: 'file',
          lineRanges: [{ startLine: 4, endLine: 5 }],
        },
      ]),
      post
    );

    expect(service.getContextFiles()).toHaveLength(1);
    expect(service.getContextFiles()[0]?.lineRanges).toEqual([
      { startLine: 1, endLine: 2 },
      { startLine: 4, endLine: 5 },
    ]);

    service.removeContextFile('C:\\REPO\\FILE.ts', post);
    expect(service.getContextFiles()).toEqual([]);
  });

  it('does not restore a pending Windows path alias after removal', async () => {
    const { service, droppedFilesService, post } = createService();
    const pending = deferred<DroppedFile[]>();
    service.postDroppedFiles(
      [{ path: 'C:\\Repo\\File.ts', relativePath: 'File.ts', type: 'file' }],
      post
    );
    droppedFilesService.fromPaths.mockReturnValue(pending.promise);

    const dropping = service.handleDroppedPaths(['c:/repo/file.ts'], post);
    service.removeContextFile('C:/REPO/FILE.ts', post);
    pending.resolve([{ path: 'c:/repo/file.ts', relativePath: 'File.ts', type: 'file' }]);
    await dropping;

    expect(service.getContextFiles()).toEqual([]);
    expect(droppedFilesService.removeOwnedFiles).toHaveBeenCalledWith(['c:/repo/file.ts']);
  });

  it('skips posting when an incoming file is unchanged after normalization', () => {
    const { service, onContextFilesChanged, post } = createService();

    service.postDroppedFiles(
      asPostDroppedFilesInput([
        {
          path: '/repo/a.ts',
          relativePath: 'a.ts',
          type: 'file',
          lineRanges: [{ startLine: 1, endLine: 3 }],
        },
      ]),
      post
    );

    post.mockClear();
    onContextFilesChanged.mockClear();

    service.postDroppedFiles(
      asPostDroppedFilesInput([
        {
          path: '/repo/a.ts',
          relativePath: 'a.ts',
          type: 'file',
          lineRanges: [
            { startLine: 1, endLine: 2 },
            { startLine: 3, endLine: 3 },
          ],
        },
      ]),
      post
    );

    expect(post).not.toHaveBeenCalled();
    expect(onContextFilesChanged).not.toHaveBeenCalled();
    expect(service.getContextFiles()).toEqual([
      {
        path: '/repo/a.ts',
        relativePath: 'a.ts',
        type: 'file',
        lineRanges: [{ startLine: 1, endLine: 3 }],
      },
    ]);
  });

  it('removes a context file and posts the removal event', () => {
    const { service, droppedFilesService, onContextFilesChanged, post } = createService();

    service.postDroppedFiles([{ path: '/repo/a.ts', relativePath: 'a.ts', type: 'file' }], post);

    post.mockClear();
    onContextFilesChanged.mockClear();

    service.removeContextFile('/repo/a.ts', post);

    expect(service.getContextFiles()).toEqual([]);
    expect(droppedFilesService.removeOwnedFile).toHaveBeenCalledWith('/repo/a.ts');
    expect(post).toHaveBeenCalledWith({ type: 'files/removed', payload: { path: '/repo/a.ts' } });
    expect(onContextFilesChanged).toHaveBeenCalledOnce();
  });

  it('cleans up owned content files when context is cleared', () => {
    const { service, droppedFilesService, post } = createService();
    service.postDroppedFiles(
      [
        { path: '/tmp/drop-a.ts', relativePath: 'a.ts', type: 'file' },
        { path: '/repo/b.ts', relativePath: 'b.ts', type: 'file' },
      ],
      post
    );

    service.clearContextFiles();

    expect(service.getContextFiles()).toEqual([]);
    expect(droppedFilesService.removeOwnedFiles).toHaveBeenCalledWith([
      '/tmp/drop-a.ts',
      '/repo/b.ts',
    ]);
  });
});
