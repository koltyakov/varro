import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, open, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LocalImages } from './local-images';
import { ImageThumbnails } from './thumbnails/image-thumbnails';
import { THUMBNAIL_MAX_INPUT_BYTES } from './thumbnails/protocol';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jV1kAAAAASUVORK5CYII=',
  'base64'
);
const roots: string[] = [];
const services: LocalImages[] = [];

async function fixture(bytes = png) {
  const root = await mkdtemp(join(tmpdir(), 'varro-local-images-'));
  roots.push(root);
  const path = join(root, 'image.png');
  await writeFile(path, bytes);
  const resolvePath = vi.fn(async () => ({
    path,
    relativePath: 'image.png',
    type: 'file' as const,
  }));
  const convert = vi.fn(async () => 'data:image/webp;base64,AAAA');
  const images = new LocalImages({ resolvePath }, new ImageThumbnails({ convert }));
  services.push(images);
  return { root, path, images, resolvePath, convert };
}

afterEach(async () => {
  for (const service of services.splice(0)) service.dispose();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('LocalImages', () => {
  it('reads only the canonical authorized file and sends a bounded thumbnail', async () => {
    const { root, path, images, resolvePath, convert } = await fixture();
    const signal = new AbortController().signal;
    expect(await images.load('image.png', root, signal)).toEqual({
      url: 'data:image/webp;base64,AAAA',
      path,
      mime: 'image/webp',
    });
    expect(resolvePath).toHaveBeenCalledWith('image.png', {
      restrictToWorkspace: true,
      workspaceDirectory: root,
      allowSiblingWorkspaceFolders: true,
    });
    expect(convert).toHaveBeenCalledWith(png, 'png', expect.any(AbortSignal));
    await images.load('image.png', root, signal);
    expect(convert).toHaveBeenCalledOnce();
  });

  it('returns the original raster only when explicitly requested', async () => {
    const { root, path, images, convert } = await fixture();
    expect(await images.load(path, root, new AbortController().signal, true)).toEqual({
      url: `data:image/png;base64,${png.toString('base64')}`,
      path,
      mime: 'image/png',
    });
    expect(convert).not.toHaveBeenCalled();
  });

  it('does not read a path rejected by workspace resolution', async () => {
    const resolvePath = vi.fn(async () => null);
    const images = new LocalImages({ resolvePath });
    services.push(images);
    await expect(
      images.load('/outside/image.png', '/workspace', new AbortController().signal)
    ).rejects.toThrow('not in an open workspace');
  });

  it('loads images from a temp folder outside the workspace', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'varro-local-temp-')));
    roots.push(root);
    const path = join(root, 'shot.png');
    await writeFile(path, png);
    const resolvePath = vi.fn(async () => null);
    const images = new LocalImages({ resolvePath }, undefined, [root]);
    services.push(images);
    expect(await images.load(path, '/workspace', new AbortController().signal, true)).toEqual({
      url: `data:image/png;base64,${png.toString('base64')}`,
      path,
      mime: 'image/png',
    });
  });

  it('rejects temp symlinks that escape the temp folder and relative temp paths', async () => {
    const temp = await realpath(await mkdtemp(join(tmpdir(), 'varro-local-temp-')));
    const outside = await realpath(await mkdtemp(join(tmpdir(), 'varro-local-outside-')));
    roots.push(temp, outside);
    await writeFile(join(outside, 'secret.png'), png);
    await symlink(
      outside,
      join(temp, 'linked-folder'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    await writeFile(join(temp, 'shot.png'), png);
    const resolvePath = vi.fn(async () => null);
    const images = new LocalImages({ resolvePath }, undefined, [temp]);
    services.push(images);
    const signal = new AbortController().signal;
    await expect(
      images.load(join(temp, 'linked-folder', 'secret.png'), '/workspace', signal, true)
    ).rejects.toThrow('not in an open workspace');
    const workingDirectory = process.cwd();
    process.chdir(temp);
    try {
      await expect(images.load('shot.png', '/workspace', signal, true)).rejects.toThrow(
        'not in an open workspace'
      );
    } finally {
      process.chdir(workingDirectory);
    }
    await expect(
      images.load(join(temp, 'shot.png'), '/workspace', signal, true)
    ).resolves.toMatchObject({ path: join(temp, 'shot.png') });
  });

  it('rejects network share paths before resolving them', async () => {
    const resolvePath = vi.fn(async () => null);
    const images = new LocalImages({ resolvePath });
    services.push(images);
    await expect(
      images.load(
        '\\\\attacker.example\\share\\image.png',
        '/workspace',
        new AbortController().signal
      )
    ).rejects.toThrow('not in an open workspace');
    expect(resolvePath).not.toHaveBeenCalled();
  });

  it('rejects oversized files before allocation or conversion', async () => {
    const { root, path, images, convert } = await fixture();
    const file = await open(path, 'r+');
    try {
      await file.truncate(THUMBNAIL_MAX_INPUT_BYTES + 1);
    } finally {
      await file.close();
    }
    await expect(images.load(path, root, new AbortController().signal)).rejects.toThrow(
      'size limit'
    );
    expect(convert).not.toHaveBeenCalled();
  });

  it('rejects a final symlink instead of following an unverified replacement', async (context) => {
    const { root, path, images } = await fixture();
    await rm(path);
    await writeFile(join(root, 'replacement.png'), png);
    try {
      await symlink(join(root, 'replacement.png'), path);
    } catch (error) {
      if (
        process.platform === 'win32' &&
        error instanceof Error &&
        'code' in error &&
        (error.code === 'EPERM' || error.code === 'EACCES')
      )
        context.skip('File symlinks require Windows Developer Mode or symlink privilege');
      throw error;
    }
    await expect(images.load(path, root, new AbortController().signal)).rejects.toThrow();
  });

  it.each([false, true])(
    'returns SVG for an image element when original is %s',
    async (original) => {
      const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
      const { root, path, images, convert } = await fixture(svg);
      expect(await images.load(path, root, new AbortController().signal, original)).toEqual({
        url: `data:image/svg+xml;base64,${svg.toString('base64')}`,
        path,
        mime: 'image/svg+xml',
      });
      expect(convert).not.toHaveBeenCalled();
    }
  );

  it('rejects non-image file contents, including original requests', async () => {
    const { root, path, images, convert } = await fixture(Buffer.from('<html></html>'));
    await expect(images.load(path, root, new AbortController().signal, true)).rejects.toThrow(
      'not a supported image'
    );
    expect(convert).not.toHaveBeenCalled();
  });

  it('aborts before touching files', async () => {
    const { root, path, images, resolvePath } = await fixture();
    const controller = new AbortController();
    controller.abort();
    await expect(images.load(path, root, controller.signal)).rejects.toThrow();
    expect(resolvePath).not.toHaveBeenCalled();
  });
});
