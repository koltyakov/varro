import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { OpenCodePathAliases } from './opencode-path-aliases';

// Windows keeps directory spellings unchanged; see OpenCodePathAliases.enabled.
describe.skipIf(process.platform === 'win32')('OpenCodePathAliases', () => {
  let root: string;
  let physical: string;
  let logical: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'varro-path-aliases-')));
    physical = join(root, 'data', 'Project');
    logical = join(root, 'home', 'Project');
    await mkdir(physical, { recursive: true });
    await mkdir(join(root, 'home'));
    await symlink(physical, logical, 'dir');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('sends physical directories and restores the editor spelling in server data', () => {
    const aliases = new OpenCodePathAliases();

    expect(aliases.toServerDirectory(`${logical}/`)).toBe(physical);
    expect(aliases.toServerDirectory(join(logical, 'missing'))).toBe(join(physical, 'missing'));
    expect(
      aliases.fromServer({
        sessions: [{ directory: physical, files: [join(physical, 'src', 'a.ts')] }],
        sibling: `${physical}-other`,
        output: `${physical}\n${physical}/src`,
        title: 'unchanged',
      })
    ).toEqual({
      sessions: [{ directory: logical, files: [join(logical, 'src', 'a.ts')] }],
      sibling: `${physical}-other`,
      output: `${physical}\n${physical}/src`,
      title: 'unchanged',
    });
  });

  it('restores the editor spelling of stored directories only while aliasing is enabled', () => {
    const aliases = new OpenCodePathAliases();
    expect(aliases.fromServerDirectory(join(physical, 'sub'))).toBe(join(physical, 'sub'));
    aliases.toServerDirectory(logical);

    expect(aliases.fromServerDirectory(physical)).toBe(logical);
    expect(aliases.fromServerDirectory(join(physical, 'sub'))).toBe(join(logical, 'sub'));
    expect(aliases.fromServerDirectory(`${physical}-other`)).toBe(`${physical}-other`);

    let enabled = true;
    const attachOnly = new OpenCodePathAliases(() => enabled);
    attachOnly.toServerDirectory(logical);
    enabled = false;
    expect(attachOnly.fromServerDirectory(physical)).toBe(physical);
  });

  it('rewrites request directories in query parameters and bodies', () => {
    const aliases = new OpenCodePathAliases();
    const query = `?location%5Bdirectory%5D=${encodeURIComponent(logical)}&limit=5`;

    const path = new URL(aliases.toServerRequestPath(`/api/session${query}`), 'http://localhost');

    expect(path.searchParams.get('location[directory]')).toBe(physical);
    expect(path.searchParams.get('limit')).toBe('5');
    expect(aliases.toServerRequestPath('/api/session?limit=5')).toBe('/api/session?limit=5');
    expect(
      aliases.toServer({ location: { directory: logical }, path: join(logical, 'README.md') })
    ).toEqual({ location: { directory: physical }, path: join(physical, 'README.md') });
  });

  it('keeps values unchanged without a symlinked directory', () => {
    const aliases = new OpenCodePathAliases();
    const data = { directory: physical };

    expect(aliases.toServerDirectory(physical)).toBe(physical);
    expect(aliases.toServerDirectory('/missing/varro/workspace')).toBe('/missing/varro/workspace');
    expect(aliases.fromServer(data)).toBe(data);
  });

  it('preserves exact paths when aliasing is disabled', () => {
    let enabled = false;
    const aliases = new OpenCodePathAliases(() => enabled);

    expect(aliases.toServerDirectory(logical)).toBe(logical);
    enabled = true;
    expect(aliases.toServerDirectory(logical)).toBe(physical);
    enabled = false;
    expect(aliases.fromServer({ directory: physical })).toEqual({ directory: physical });
  });

  it('reports saved spellings under the open folder whichever path opened it', () => {
    const known = [
      { saved: logical, physical },
      { saved: '/elsewhere/link', physical: '/elsewhere/real' },
    ];
    for (const opened of [logical, physical]) {
      const aliases = new OpenCodePathAliases();

      aliases.replaceSavedDirectories(known);

      expect(aliases.savedDirectories(opened)).toEqual([logical]);
      expect(
        aliases.fromServer([{ directory: logical }, { directory: join(physical, 'sub') }])
      ).toEqual([{ directory: opened }, { directory: join(opened, 'sub') }]);
      // Other projects keep the path they were saved under.
      expect(aliases.fromServer({ directory: '/elsewhere/link' })).toEqual({
        directory: '/elsewhere/link',
      });
    }
  });

  it('keeps the real path of an open folder after a request names its saved spelling', () => {
    const aliases = new OpenCodePathAliases();
    aliases.replaceSavedDirectories([{ saved: logical, physical }]);
    aliases.savedDirectories(physical);

    expect(aliases.toServerDirectory(logical)).toBe(physical);
    expect(aliases.fromServer({ directory: physical })).toEqual({ directory: physical });
  });

  it('uses the symlinked path of an open folder whose real parent is also open', () => {
    const aliases = new OpenCodePathAliases(
      () => true,
      (directory) => directory === logical
    );
    aliases.replaceSavedDirectories([{ saved: logical, physical }]);
    aliases.savedDirectories(join(root, 'data'));

    expect(aliases.toServerDirectory(logical)).toBe(physical);
    expect(aliases.fromServer({ directory: physical })).toEqual({ directory: logical });
  });

  it('uses the symlinked path of a folder opened after its path was resolved', () => {
    let open = false;
    const aliases = new OpenCodePathAliases(
      () => true,
      () => open
    );
    aliases.replaceSavedDirectories([{ saved: logical, physical }]);
    aliases.savedDirectories(physical);
    aliases.toServerDirectory(logical);
    expect(aliases.fromServer({ directory: physical })).toEqual({ directory: physical });

    open = true;
    aliases.toServerDirectory(logical);
    expect(aliases.fromServer({ directory: physical })).toEqual({ directory: logical });
  });

  it('prefers a loaded location over a database read that started before it', () => {
    const aliases = new OpenCodePathAliases();
    const startedAt = aliases.loadedReadCount;
    aliases.replaceLoadedDirectories([{ saved: logical, physical }]);
    aliases.replaceSavedDirectories([{ saved: logical, physical: '/previous/target' }], startedAt);
    expect(aliases.savedDirectories(physical)).toEqual([logical]);

    // A later read sees the new target of a link that was moved since.
    aliases.replaceSavedDirectories([{ saved: logical, physical: '/next/target' }]);
    expect(aliases.savedDirectories(physical)).toEqual([]);
  });

  it('stops matching a link that was removed or now points elsewhere', () => {
    const aliases = new OpenCodePathAliases();
    aliases.replaceSavedDirectories([{ saved: logical, physical }]);
    expect(aliases.savedDirectories(physical)).toEqual([logical]);

    aliases.replaceSavedDirectories([{ saved: logical, physical: '/elsewhere/real' }]);
    expect(aliases.savedDirectories(physical)).toEqual([]);
    expect(aliases.fromServer({ directory: logical })).toEqual({ directory: logical });

    // Loaded locations are resolved on every snapshot, so they correct an older database read.
    aliases.replaceLoadedDirectories([{ saved: logical, physical }]);
    expect(aliases.savedDirectories(physical)).toEqual([logical]);
    aliases.replaceLoadedDirectories([{ saved: logical, physical: logical }]);
    expect(aliases.savedDirectories(physical)).toEqual([]);
  });

  it('keeps a loaded spelling after an older database read and a failed lookup', () => {
    const aliases = new OpenCodePathAliases();
    aliases.replaceLoadedDirectories([{ saved: logical, physical }]);
    aliases.replaceSavedDirectories([]);
    aliases.replaceLoadedDirectories([{ saved: logical, physical: null }]);

    expect(aliases.savedDirectories(physical)).toEqual([logical]);
    aliases.replaceLoadedDirectories([]);
    expect(aliases.savedDirectories(physical)).toEqual([]);
  });

  it('finds the open folder after any number of other saved spellings', () => {
    const aliases = new OpenCodePathAliases();
    aliases.replaceSavedDirectories([
      ...Array.from({ length: 300 }, (_, index) => ({
        saved: join(logical, `sub-${index}`),
        physical: join(physical, `sub-${index}`),
      })),
      { saved: logical, physical },
    ]);

    expect(aliases.savedDirectories(physical)).toEqual([logical]);
  });

  it('keeps permission resources as OpenCode compares them', () => {
    const aliases = new OpenCodePathAliases();
    aliases.replaceSavedDirectories([{ saved: logical, physical }]);
    aliases.savedDirectories(physical);
    const request = { resources: [join(logical, 'a.ts')], save: [join(logical, '*')] };

    expect(aliases.fromServer(request)).toBe(request);
  });

  it('ignores saved spellings while aliasing is disabled', () => {
    const aliases = new OpenCodePathAliases(() => false);

    aliases.replaceSavedDirectories([{ saved: logical, physical }]);
    expect(aliases.savedDirectories(physical)).toEqual([]);
    expect(aliases.fromServer({ directory: logical })).toEqual({ directory: logical });
  });
});
