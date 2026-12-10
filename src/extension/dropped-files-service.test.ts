/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-module-mocking, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- These tests exercise VS Code file-drop boundaries with partial URI and document fixtures. */
import fsPromises, { access, readFile, stat } from 'fs/promises';
import { syncBuiltinESMExports } from 'module';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_DROPPED_CONTENT_TOTAL_BYTES } from '../shared/dropped-content-policy';

const loggerMock = vi.hoisted(() => ({
  warn: vi.fn(),
}));

const vscodeMock = vi.hoisted(() => ({
  Uri: {
    file: vi.fn((fsPath: string) => ({ fsPath })),
  },
  workspace: {
    asRelativePath: vi.fn(),
    fs: {
      stat: vi.fn(),
    },
    getWorkspaceFolder: vi.fn(),
    workspaceFolders: [] as Array<{ name: string; uri: { fsPath: string } }>,
  },
  FileType: {
    Directory: 2,
  },
}));

vi.mock('./logger', () => ({ logger: loggerMock }));
vi.mock('vscode', () => vscodeMock);

import { DroppedFilesService } from './dropped-files-service';
import { SidebarProviderContextFiles } from './sidebar-provider-context-files';

let services: DroppedFilesService[] = [];

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function missingFileError() {
  return Object.assign(new Error('Missing owner marker'), { code: 'ENOENT' });
}

/** The awaited step settles within a few ticks, so poll tightly instead of idling for 50 ms. */
function waitFor(check: () => void | Promise<void>) {
  return vi.waitFor(check, { interval: 1 });
}

describe('DroppedFilesService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    services = [];
    vscodeMock.workspace.asRelativePath.mockReset();
    vscodeMock.workspace.workspaceFolders = [];
  });

  afterEach(async () => {
    await Promise.allSettled(services.map((service) => service.dispose()));
    services = [];
    vi.useRealTimers();
  });

  it('writes dropped files with restricted permissions in a private temp directory', async () => {
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never);
    services.push(service);

    const files = await service.fromContent([
      { name: '../secret.txt', content: Buffer.from('hello').toString('base64'), size: 5 },
    ]);

    expect(files).toHaveLength(1);
    expect(files[0]?.relativePath).toBe('secret.txt');

    const droppedPath = files[0]!.path;
    expect(droppedPath).toMatch(/[\\/]varro-drops[\\/]drop-[^\\/]+[\\/].+-secret\.txt$/);

    const droppedStat = await stat(droppedPath);
    expect(droppedStat.isFile()).toBe(true);
    if (process.platform !== 'win32') {
      expect(droppedStat.mode & 0o777).toBe(0o600);
    }
  });

  it.each(['clear', 'remove'] as const)(
    'keeps a sent HAR readable after composer %s and deletes it with its last session',
    async (cleanup) => {
      const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never);
      services.push(service);
      const context = new SidebarProviderContextFiles(service);
      const content = '{"log":{"entries":[]}}';
      await context.handleDroppedContent(
        [
          {
            name: 'health.har',
            content: Buffer.from(content).toString('base64'),
            size: Buffer.byteLength(content),
          },
        ],
        () => {}
      );
      const path = context.getContextFiles()[0]!.path;

      if (cleanup === 'clear') context.clearContextFiles('session-1');
      else context.removeContextFile(path, () => {}, 'session-1');
      await service.removeOwnedFiles([path]);

      expect(context.getContextFiles()).toEqual([]);
      expect(await readFile(path, 'utf8')).toBe(content);
      service.retainOwnedFile(path, 'session-2');
      await service.removeSessionOwnedFiles(['session-1']);
      expect(await readFile(path, 'utf8')).toBe(content);
      await service.removeSessionOwnedFiles(['session-2']);
      await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  );

  it('preserves non-ASCII dropped filenames for display', async () => {
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never);
    services.push(service);

    const files = await service.fromContent([
      {
        name: '../Релиз начинается с улыбки.mp3',
        content: Buffer.from('audio').toString('base64'),
        size: 5,
      },
    ]);

    expect(files).toHaveLength(1);
    expect(files[0]?.relativePath).toBe('Релиз начинается с улыбки.mp3');
    expect(files[0]?.path).toMatch(/[\\/]varro-drops[\\/]drop-[^\\/]+[\\/].+-\.mp3$/);
  });

  it('attaches a copied external folder with nested files and empty directories', async () => {
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never);
    services.push(service);
    const context = new SidebarProviderContextFiles(service);
    const post = vi.fn();
    await context.handleDroppedContent(
      [{ name: 'nested/note.txt', content: Buffer.from('hello').toString('base64'), size: 5 }],
      post,
      { name: 'External folder', directories: ['nested', 'empty'] }
    );
    const [folder] = context.getContextFiles();
    expect(folder).toMatchObject({ relativePath: 'External folder', type: 'directory' });
    expect(await readFile(join(folder!.path, 'nested/note.txt'), 'utf8')).toBe('hello');
    expect((await stat(join(folder!.path, 'empty'))).isDirectory()).toBe(true);
    if (process.platform !== 'win32') {
      expect((await stat(folder!.path)).mode & 0o777).toBe(0o700);
      expect((await stat(join(folder!.path, 'nested/note.txt'))).mode & 0o777).toBe(0o600);
    }
    context.clearContextFiles('session-1');
    await service.removeOwnedFile(folder!.path);
    expect(await readFile(join(folder!.path, 'nested/note.txt'), 'utf8')).toBe('hello');
    await service.removeSessionOwnedFiles(['session-1']);
    await expect(access(folder!.path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('creates and removes an empty external folder', async () => {
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never);
    services.push(service);
    const [folder] = await service.fromContent([], {
      directory: { name: 'empty', directories: [] },
    });
    expect((await stat(folder!.path)).isDirectory()).toBe(true);
    expect(await service.removeOwnedFile(folder!.path)).toBe(true);
    await expect(access(folder!.path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['../outside', '/absolute', 'C:\\outside'])(
    'rejects unsafe copied folder paths: %s',
    async (name) => {
      const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never);
      services.push(service);
      await expect(
        service.fromContent([{ name, content: 'QQ==', size: 1 }], {
          directory: { name: 'root', directories: [] },
        })
      ).resolves.toEqual([]);
    }
  );

  it('does not attach a partial folder when one file has invalid content', async () => {
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never);
    services.push(service);
    await expect(
      service.fromContent(
        [
          { name: 'ok.txt', content: 'QQ==', size: 1 },
          { name: 'invalid.txt', content: '!!!!', size: 1 },
        ],
        { directory: { name: 'root', directories: [] } }
      )
    ).resolves.toEqual([]);
  });

  it('writes the actual host owner marker and removes its directory on dispose', async () => {
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never);
    services.push(service);
    const createdAfter = Date.now();

    const files = await service.fromContent([
      { name: 'note.txt', content: Buffer.from('hello').toString('base64'), size: 5 },
    ]);
    const dropsDir = dirname(files[0]!.path);
    const marker = JSON.parse(
      await readFile(join(dropsDir, '.varro-owner.json'), 'utf8')
    ) as Record<string, unknown>;

    expect(marker).toEqual({
      version: 1,
      pid: process.pid,
      createdAt: expect.any(Number),
    });
    expect(marker.createdAt).toEqual(expect.any(Number));
    expect(marker.createdAt as number).toBeGreaterThanOrEqual(createdAfter);
    expect(marker.createdAt as number).toBeLessThanOrEqual(Date.now());

    await service.dispose();

    await expect(access(dropsDir)).rejects.toBeDefined();
  });

  it('keeps absolute dropped files outside the workspace', async () => {
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never);
    services.push(service);
    const externalPath = '/tmp/varro-drop.txt';
    const externalUri = { fsPath: externalPath };

    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(undefined);
    vscodeMock.Uri.file.mockReturnValueOnce(externalUri);

    const files = await service.fromPaths([externalPath]);

    expect(files).toEqual([
      {
        path: externalPath,
        relativePath: 'varro-drop.txt',
        type: 'file',
      },
    ]);
  });

  it('resolves relative dropped paths against the preferred workspace folder', async () => {
    const service = new DroppedFilesService({ context: { workspacePath: '/repo/beta' } } as never);
    services.push(service);

    const alphaFolder = { name: 'alpha', uri: { fsPath: '/repo/alpha' } };
    const betaFolder = { name: 'beta', uri: { fsPath: '/repo/beta' } };
    const notePath = join('/repo/beta', 'src/note.txt');
    vscodeMock.workspace.workspaceFolders = [alphaFolder, betaFolder];
    vscodeMock.workspace.fs.stat.mockImplementation(async (uri: { fsPath: string }) => {
      if (uri.fsPath === notePath) {
        return { type: 0 };
      }
      throw new Error(`Missing path: ${uri.fsPath}`);
    });
    vscodeMock.workspace.getWorkspaceFolder.mockImplementation((uri: { fsPath: string }) => {
      const fsPath = uri.fsPath.replace(/\\/g, '/');
      if (fsPath.startsWith('/repo/alpha')) return alphaFolder;
      if (fsPath.startsWith('/repo/beta')) return betaFolder;
      return undefined;
    });
    vscodeMock.workspace.asRelativePath.mockReturnValue('src/note.txt');

    const files = await service.fromPaths(['.\\src\\note.txt//']);

    expect(files).toEqual([
      {
        path: notePath,
        relativePath: 'beta/src/note.txt',
        type: 'file',
      },
    ]);
  });

  it('accepts relative paths under a directory whose name starts with two dots', async () => {
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never);
    services.push(service);
    const folder = { name: 'repo', uri: { fsPath: '/repo' } };
    const filePath = join('/repo', '..config/file.txt');
    vscodeMock.workspace.workspaceFolders = [folder];
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(folder);
    vscodeMock.workspace.asRelativePath.mockReturnValue('..config/file.txt');

    await expect(service.fromPaths(['..config/file.txt'])).resolves.toEqual([
      { path: filePath, relativePath: '..config/file.txt', type: 'file' },
    ]);
  });

  it('deduplicates absolute paths and preserves directory drops', async () => {
    const service = new DroppedFilesService({ context: { workspacePath: '/repo/alpha' } } as never);
    services.push(service);

    const alphaFolder = { name: 'alpha', uri: { fsPath: '/repo/alpha' } };
    const directoryPath = '/repo/alpha/docs';
    vscodeMock.workspace.workspaceFolders = [alphaFolder];
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: vscodeMock.FileType.Directory });
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(alphaFolder);
    vscodeMock.workspace.asRelativePath.mockReturnValue('docs');

    const files = await service.fromPaths([directoryPath, directoryPath]);

    expect(files).toEqual([
      {
        path: directoryPath,
        relativePath: 'docs',
        type: 'directory',
      },
    ]);
    expect(vscodeMock.workspace.fs.stat).toHaveBeenCalledOnce();
  });

  it('ignores blank and workspace-escaping relative paths', async () => {
    const service = new DroppedFilesService({ context: { workspacePath: '/repo/alpha' } } as never);
    services.push(service);

    const alphaFolder = { name: 'alpha', uri: { fsPath: '/repo/alpha' } };
    vscodeMock.workspace.workspaceFolders = [alphaFolder];
    vscodeMock.workspace.fs.stat.mockResolvedValue({ type: 0 });
    vscodeMock.workspace.getWorkspaceFolder.mockImplementation((uri: { fsPath: string }) => {
      if (uri.fsPath.startsWith('/repo/alpha/../')) return undefined;
      return alphaFolder;
    });

    const files = await service.fromPaths(['   ', '../secrets.txt']);

    expect(files).toEqual([]);
    expect(loggerMock.warn).toHaveBeenCalledWith('Ignoring dropped path    : Path does not exist');
    expect(loggerMock.warn).toHaveBeenCalledWith(
      'Ignoring dropped path ../secrets.txt: Path does not exist'
    );
  });

  it('tries workspace candidates in order and reuses the successful stat', async () => {
    const service = new DroppedFilesService({ context: { workspacePath: '/repo/beta' } } as never);
    services.push(service);
    const alpha = { name: 'alpha', uri: { fsPath: '/repo/alpha' } };
    const beta = { name: 'beta', uri: { fsPath: '/repo/beta' } };
    vscodeMock.workspace.workspaceFolders = [alpha, beta];
    vscodeMock.workspace.fs.stat.mockReset();
    vscodeMock.workspace.fs.stat
      .mockRejectedValueOnce(new Error('Permission denied'))
      .mockResolvedValueOnce({ type: vscodeMock.FileType.Directory })
      .mockRejectedValue(new Error('Unexpected repeated stat'));
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(alpha);
    vscodeMock.workspace.asRelativePath.mockReturnValue('docs');

    await expect(service.fromPaths(['docs'])).resolves.toEqual([
      { path: join('/repo/alpha', 'docs'), relativePath: 'alpha/docs', type: 'directory' },
    ]);
    expect(vscodeMock.workspace.fs.stat.mock.calls).toEqual([
      [{ fsPath: join('/repo/beta', 'docs') }],
      [{ fsPath: join('/repo/alpha', 'docs') }],
    ]);
    expect(loggerMock.warn).not.toHaveBeenCalled();
  });

  it('rejects oversized dropped content before decoding base64', async () => {
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never);
    services.push(service);
    const bufferFromSpy = vi.spyOn(Buffer, 'from');

    try {
      const files = await service.fromContent([
        { name: 'huge.bin', content: 'AAAA', size: 11 * 1024 * 1024 },
      ]);

      expect(files).toEqual([]);
      expect(bufferFromSpy).not.toHaveBeenCalled();
      expect(loggerMock.warn).toHaveBeenCalledWith(
        'Ignoring dropped file huge.bin: file is larger than 10485760 bytes'
      );
    } finally {
      bufferFromSpy.mockRestore();
    }
  });

  it('rejects dropped content beyond the aggregate raw-byte limit', async () => {
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never);
    services.push(service);
    const bufferFromSpy = vi.spyOn(Buffer, 'from');

    try {
      const files = await service.fromContent(
        Array.from({ length: 6 }, (_, index) => ({
          name: `part-${index}.bin`,
          content: 'YQ==',
          size: 10 * 1024 * 1024,
        }))
      );

      expect(files).toEqual([]);
      expect(bufferFromSpy).not.toHaveBeenCalled();
      expect(loggerMock.warn).toHaveBeenCalledWith(
        'Ignoring dropped file part-5.bin: aggregate content is larger than 52428800 bytes'
      );
    } finally {
      bufferFromSpy.mockRestore();
    }
  });

  it('uses a single temp directory creation for concurrent content drops', async () => {
    const creation = createDeferred<string>();
    const create = vi.fn(() => creation.promise);
    const remove = vi.fn(async () => {});
    const write = vi.fn(async () => {});
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never, {
      create,
      remove,
      write,
    });
    services.push(service);

    // A premature second attempt reaches `create` only after the drops-root mkdir. Settle that
    // mkdir at once, so the fake clock alone decides whether such an attempt can start.
    const mkdirSpy = vi.spyOn(fsPromises, 'mkdir').mockResolvedValue(undefined);
    syncBuiltinESMExports();
    vi.useFakeTimers();
    try {
      const first = service.fromContent([{ name: 'first.txt', content: 'YQ==', size: 1 }]);
      const second = service.fromContent([{ name: 'second.txt', content: 'Yg==', size: 1 }]);
      await waitFor(() => expect(create).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(50);
      creation.resolve('/tmp/varro-drops/drop-single-flight');
      await Promise.all([first, second]);

      expect(create).toHaveBeenCalledOnce();
    } finally {
      mkdirSpy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('removes a temp directory if dispose races its creation', async () => {
    const creation = createDeferred<string>();
    const dropsDir = '/tmp/varro-drops/drop-dispose-race';
    const create = vi.fn(() => creation.promise);
    const remove = vi.fn(async () => {});
    const write = vi.fn(async () => {});
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never, {
      create,
      remove,
      write,
    });
    services.push(service);

    const pendingFiles = service.fromContent([{ name: 'race.txt', content: 'cmFjZQ==', size: 4 }]);
    await waitFor(() => expect(create).toHaveBeenCalledOnce());
    const pendingDispose = service.dispose();
    creation.resolve(dropsDir);

    await expect(pendingFiles).resolves.toEqual([]);
    await pendingDispose;
    expect(remove).toHaveBeenCalledWith(dropsDir, { recursive: true, force: true });
  });

  it('waits for active content writes before removing the temp directory', async () => {
    const dropsDir = '/tmp/varro-drops/drop-active-write';
    const contentWrite = createDeferred<void>();
    const create = vi.fn(async () => dropsDir);
    const remove = vi.fn(async () => {});
    const write = vi.fn((path: string) =>
      path.endsWith('.varro-owner.json') ? Promise.resolve() : contentWrite.promise
    );
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never, {
      create,
      remove,
      write,
    });
    services.push(service);

    // A fake clock holds the write past any premature cut-off, before and after dispose.
    vi.useFakeTimers();
    const pendingFiles = service.fromContent([{ name: 'race.txt', content: 'cmFjZQ==', size: 4 }]);
    await waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(50);
    const pendingDispose = service.dispose();
    await vi.advanceTimersByTimeAsync(50);

    try {
      expect(remove).not.toHaveBeenCalledWith(dropsDir, { recursive: true, force: true });
    } finally {
      // Release the write even if the check fails, so teardown's dispose does not wait on it.
      contentWrite.resolve();
      await pendingFiles;
      await pendingDispose;
    }

    expect(remove).toHaveBeenCalledWith(dropsDir, { recursive: true, force: true });
  });

  it('enforces the live owned-content cap and releases bytes after removal', async () => {
    const dropsDir = join(tmpdir(), 'varro-drops', 'drop-owned-cap');
    const create = vi.fn(async () => dropsDir);
    const remove = vi.fn(async () => {});
    const write = vi.fn(async () => {});
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never, {
      create,
      remove,
      write,
    });
    services.push(service);
    const ownedPath = join(dropsDir, 'part-0.bin');
    const owned = service as unknown as {
      ownedContentFiles: Map<string, { queuedPdf: boolean; size: number }>;
      ownedContentBytes: number;
    };
    owned.ownedContentFiles.set(ownedPath, {
      queuedPdf: false,
      size: MAX_DROPPED_CONTENT_TOTAL_BYTES,
    });
    owned.ownedContentBytes = MAX_DROPPED_CONTENT_TOTAL_BYTES;

    await expect(
      service.fromContent([{ name: 'blocked.txt', content: 'YQ==', size: 1 }])
    ).resolves.toEqual([]);
    expect(write).toHaveBeenCalledTimes(1);

    await expect(service.removeOwnedFile(ownedPath)).resolves.toBe(true);
    await expect(
      service.fromContent([{ name: 'accepted.txt', content: 'YQ==', size: 1 }])
    ).resolves.toHaveLength(1);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('bounds concurrent owned-content removals', async () => {
    let activeRemovals = 0;
    let peakRemovals = 0;
    const remove = vi.fn(async () => {
      activeRemovals += 1;
      peakRemovals = Math.max(peakRemovals, activeRemovals);
      await Promise.resolve();
      activeRemovals -= 1;
    });
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never, {
      create: vi.fn(async () => '/tmp/varro-drops/drop-removal-cap'),
      remove,
      write: vi.fn(async () => {}),
    });
    services.push(service);
    const owned = service as unknown as {
      ownedContentFiles: Map<string, { queuedPdf: boolean; size: number }>;
      ownedContentBytes: number;
    };
    const paths = Array.from({ length: 40 }, (_, index) => `/tmp/owned-${index}.bin`);
    for (const path of paths) owned.ownedContentFiles.set(path, { queuedPdf: false, size: 1 });
    owned.ownedContentBytes = paths.length;

    await Promise.all([
      service.removeOwnedFiles(paths.slice(0, paths.length / 2)),
      service.removeOwnedFiles(paths.slice(paths.length / 2)),
    ]);

    expect(peakRemovals).toBeLessThanOrEqual(8);
    expect(owned.ownedContentFiles.size).toBe(0);
  });

  it('tracks queued PDF ownership without a separate path backlog', async () => {
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never, {
      create: vi.fn(async () => '/tmp/varro-drops/drop-pdf-tracking'),
      remove: vi.fn(async () => {}),
      write: vi.fn(async () => {}),
    });
    services.push(service);
    const files = await service.fromContent([
      { name: 'queued.pdf', content: 'YQ==', size: 1 },
      { name: 'other.txt', content: 'Yg==', size: 1 },
    ]);

    service.markQueuedPdf(files[0]!.path);

    expect([...service.ownedQueuedPdfPaths()]).toEqual([files[0]!.path]);
  });

  it('retains a sent image until the deferred removal window expires', async () => {
    vi.useFakeTimers();
    const dropsDir = '/tmp/varro-drops/drop-deferred-image';
    const remove = vi.fn(async () => {});
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never, {
      create: vi.fn(async () => dropsDir),
      remove,
      write: vi.fn(async () => {}),
    });
    services.push(service);
    const [image] = await service.fromContent([{ name: 'image.png', content: 'YQ==', size: 1 }]);

    service.deferOwnedFileRemoval(image!.path);
    service.markQueuedPdf(image!.path);
    expect([...service.ownedQueuedPdfPaths()]).toEqual([]);
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000 - 1);
    expect(remove).not.toHaveBeenCalledWith(image!.path, { force: true });

    await vi.advanceTimersByTimeAsync(1);
    expect(remove).toHaveBeenCalledWith(image!.path, { force: true });
  });

  it('removes temporary images owned only by deleted sessions', async () => {
    vi.useFakeTimers();
    const remove = vi.fn(async () => {});
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never, {
      create: vi.fn(async () => '/tmp/varro-drops/drop-session-images'),
      remove,
      write: vi.fn(async () => {}),
    });
    services.push(service);
    const [first, shared] = await service.fromContent([
      { name: 'first.png', content: 'YQ==', size: 1 },
      { name: 'shared.png', content: 'Yg==', size: 1 },
    ]);

    service.deferOwnedFileRemoval(first!.path, 'session-1');
    service.deferOwnedFileRemoval(shared!.path, 'session-1');
    service.deferOwnedFileRemoval(shared!.path, 'session-2');
    await service.removeSessionOwnedFiles(['session-1']);

    expect(remove).toHaveBeenCalledWith(first!.path, { force: true });
    expect(remove).not.toHaveBeenCalledWith(shared!.path, { force: true });

    await service.removeSessionOwnedFiles(['session-2']);
    expect(remove).toHaveBeenCalledWith(shared!.path, { force: true });
  });

  it('sweeps stale matching drop directories with absent owner markers on first use', async () => {
    const dropsRoot = join(tmpdir(), 'varro-drops');
    const dropsDir = join(dropsRoot, 'drop-current');
    const staleDir = join(dropsRoot, 'drop-stale123');
    const freshDir = join(dropsRoot, 'drop-fresh123');
    const foreignDir = join(dropsRoot, 'other-stale');
    const create = vi.fn(async () => dropsDir);
    const remove = vi.fn(async () => {});
    const write = vi.fn(async () => {});
    const read = vi.fn(async () => {
      throw missingFileError();
    });
    const list = vi.fn(async () => [
      { name: 'drop-stale123', isDirectory: () => true },
      { name: 'drop-fresh123', isDirectory: () => true },
      { name: 'other-stale', isDirectory: () => true },
      { name: 'drop-file123', isDirectory: () => false },
    ]);
    const readStat = vi.fn(async (path: string) => ({
      mtimeMs: path === staleDir ? Date.now() - 2 * 24 * 60 * 60 * 1000 : Date.now(),
    }));
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never, {
      create,
      remove,
      write,
      read,
      list,
      stat: readStat,
    });
    services.push(service);

    await service.fromContent([{ name: 'note.txt', content: 'YQ==', size: 1 }]);
    await service.fromContent([{ name: 'note-2.txt', content: 'Yg==', size: 1 }]);

    expect(list).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith(staleDir, { recursive: true, force: true });
    expect(remove).not.toHaveBeenCalledWith(freshDir, expect.anything());
    expect(remove).not.toHaveBeenCalledWith(foreignDir, expect.anything());
  });

  it('preserves a stale drop directory owned by a live extension host', async () => {
    const dropsRoot = join(tmpdir(), 'varro-drops');
    const liveDir = join(dropsRoot, 'drop-live123');
    const createdAt = Date.now() - 2 * 24 * 60 * 60 * 1000;
    const create = vi.fn(async () => join(dropsRoot, 'drop-current'));
    const remove = vi.fn(async () => {});
    const write = vi.fn(async () => {});
    const read = vi.fn(async () => JSON.stringify({ version: 1, pid: 4_242, createdAt }));
    const isProcessAlive = vi.fn(() => true);
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never, {
      create,
      remove,
      write,
      read,
      list: vi.fn(async () => [{ name: 'drop-live123', isDirectory: () => true }]),
      stat: vi.fn(async () => ({ mtimeMs: createdAt })),
      isProcessAlive,
    });
    services.push(service);

    await service.fromContent([{ name: 'note.txt', content: 'YQ==', size: 1 }]);

    expect(isProcessAlive).toHaveBeenCalledWith(4_242);
    expect(remove).not.toHaveBeenCalledWith(liveDir, expect.anything());
  });

  it('removes a stale drop directory owned by a dead extension host', async () => {
    const dropsRoot = join(tmpdir(), 'varro-drops');
    const deadDir = join(dropsRoot, 'drop-dead123');
    const createdAt = Date.now() - 2 * 24 * 60 * 60 * 1000;
    const create = vi.fn(async () => join(dropsRoot, 'drop-current'));
    const remove = vi.fn(async () => {});
    const write = vi.fn(async () => {});
    const read = vi.fn(async () => JSON.stringify({ version: 1, pid: 4_243, createdAt }));
    const isProcessAlive = vi.fn(() => false);
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never, {
      create,
      remove,
      write,
      read,
      list: vi.fn(async () => [{ name: 'drop-dead123', isDirectory: () => true }]),
      stat: vi.fn(async () => ({ mtimeMs: createdAt })),
      isProcessAlive,
    });
    services.push(service);

    await service.fromContent([{ name: 'note.txt', content: 'YQ==', size: 1 }]);

    expect(isProcessAlive).toHaveBeenCalledWith(4_243);
    expect(remove).toHaveBeenCalledWith(deadDir, { recursive: true, force: true });
  });

  it('preserves stale drop directories with malformed owner markers', async () => {
    const dropsRoot = join(tmpdir(), 'varro-drops');
    const malformedDir = join(dropsRoot, 'drop-malformed123');
    const oldTimestamp = Date.now() - 2 * 24 * 60 * 60 * 1000;
    const create = vi.fn(async () => join(dropsRoot, 'drop-current'));
    const remove = vi.fn(async () => {});
    const write = vi.fn(async () => {});
    const isProcessAlive = vi.fn(() => false);
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never, {
      create,
      remove,
      write,
      read: vi.fn(async () => '{not-json'),
      list: vi.fn(async () => [{ name: 'drop-malformed123', isDirectory: () => true }]),
      stat: vi.fn(async () => ({ mtimeMs: oldTimestamp })),
      isProcessAlive,
    });
    services.push(service);

    await service.fromContent([{ name: 'note.txt', content: 'YQ==', size: 1 }]);

    expect(isProcessAlive).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalledWith(malformedDir, expect.anything());
  });

  it('bounds concurrent path stat work for large drops', async () => {
    const service = new DroppedFilesService({ context: { workspacePath: '/repo' } } as never);
    services.push(service);
    const folder = { name: 'repo', uri: { fsPath: '/repo' } };
    let activeStats = 0;
    let maxActiveStats = 0;

    vscodeMock.workspace.workspaceFolders = [folder];
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue(folder);
    vscodeMock.workspace.asRelativePath.mockImplementation((uri: { fsPath: string }) =>
      uri.fsPath.replace('/repo/', '')
    );
    vscodeMock.workspace.fs.stat.mockImplementation(async () => {
      activeStats += 1;
      maxActiveStats = Math.max(maxActiveStats, activeStats);
      await Promise.resolve();
      activeStats -= 1;
      return { type: 0 };
    });

    const files = await service.fromPaths(
      Array.from({ length: 24 }, (_, index) => `/repo/file-${index}.txt`)
    );

    expect(files).toHaveLength(24);
    expect(maxActiveStats).toBeLessThanOrEqual(8);
  });
});
